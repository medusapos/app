import { useEffect, useRef, useState, type ReactNode } from 'react';
import { formatMoney, type ServerCapabilities, type StoreOrder, type StoreOrderRefund } from '@tallyui/core';
import { mintUuid, type PosOrder, type PosRefund, type PosRefundCollection } from '@tallyui/pos';
import { PARTIAL_REFUND_PLUGIN_CONTRACT } from '../lib/plugin-contract';
import { refundFormInput, refundQuoteOffered, refundVersion, type RefundFormInput } from '../lib/refund';
import { useSession } from '../lib/session-context';
import { useNetworkOnline } from '../lib/use-network-online';
import { OrderRefundDialog, useRefundRecords } from './order-refund-dialog';
import { OrderRefundModal } from './order-refund-modal';
import { RefundProcessedToast, refundProcessedText, useRefundProcessedToast } from './refund-processed-toast';

export const refundAmount = (record: PosRefund) => record.result?.totalMinor ?? record.envelope.payload.totalMinor;
// The refund on Medusa's exact basis: the store refunds exact money and the plugin keeps the cash rounding apart
// (ADR-094), while the till's total counts it.
export const exactRefundMinor = (record: PosRefund) => refundAmount(record) - (record.envelope.payload.cashRoundingMinor ?? 0);
// A refund's lines as a multiset of orderLineId × quantity, in a fixed order; restock and net/tax play no part.
const lineKey = (lines: readonly { orderLineId: string; quantity: number }[]) =>
  JSON.stringify(lines.filter((line) => line.quantity > 0).map((line) => [line.orderLineId, line.quantity]).sort());

/**
 * This till's applied refunds the store's copy does not carry yet. The applied result ids are the plugin's own
 * (`<tally refund id>:<n>`), never the store's refund ids, so a refund is matched by what it refunded. A record with
 * lines takes the first free store refund with equal lines, else the first lineless one of its exact amount (every Admin
 * refund is lineless); a record without lines takes the first of its exact amount. Each store refund matches one record
 * at most, in the records' creation order. A zero exact refund (stock or rounding only) creates no store refund.
 */
export function unlandedRefunds(records: readonly PosRefund[], storeRefunds: readonly StoreOrderRefund[]): PosRefund[] {
  const free = storeRefunds.map((refund) => ({ key: lineKey(refund.lines ?? []), amountMinor: refund.amountMinor }));
  return [...records].filter((record) => record.status === 'applied')
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .filter((record) => {
      const exact = exactRefundMinor(record);
      if (exact === 0) return false;
      const key = lineKey(record.envelope.payload.lines);
      // Equal lines first. Else (connector-medusa drops a store refund's lines it cannot attach) the store's exact amount
      // must equal the record's exact amount, never its rounded one.
      const keyed = key === '[]' ? -1 : free.findIndex((refund) => refund.key === key);
      const match = keyed >= 0 ? keyed : free.findIndex((refund) =>
        (key === '[]' || refund.key === '[]') && refund.amountMinor === exact);
      if (match < 0) return true;
      free.splice(match, 1);
      return false;
    });
}

// ADR 0026, #569: the store refunds a till's sale from plugin contract 7 on.
export const refundsOffered = (capabilities?: ServerCapabilities) =>
  (capabilities?.orderRefund ?? 0) >= 1 && (capabilities?.pluginContract ?? 0) >= PARTIAL_REFUND_PLUGIN_CONTRACT;

/** Runs `run` each time the connection comes back while mounted, never for coming up online. */
export function useOnReconnect(run: () => void) {
  const online = useNetworkOnline();
  const wasOnline = useRef(online);
  useEffect(() => {
    const returned = online && !wasOnline.current;
    wasOnline.current = online;
    if (returned) run();
  }, [online]);
}

/**
 * Refund (ADR 0026, #569) for a sheet: the form, the resume of a refund sent without a final answer, and the hold while
 * this till's applied refunds have not landed on the store's copy. `tenders` undefined offers nothing. `overlays` go
 * beside the sheet's Dialog, as user-sheet's SwitchConfirm: a dialog inside DialogContent never shows on web.
 * Refund `details` that failed are read again when the connection returns, but never under an open form.
 */
export function useOrderRefundFlow({ storeOrder, refunds, tenders, cashRoundings, resetKey, roundingUnknown, ownPayment, details, onRetryDetails }: {
  storeOrder?: StoreOrder | null; refunds?: PosRefundCollection; tenders?: PosOrder['payments'];
  cashRoundings?: PosOrder['cashRoundings']; resetKey?: string; roundingUnknown?: boolean; ownPayment?: boolean;
  details?: 'loading' | 'failed'; onRetryDetails?: () => void;
}): { onRefund?: () => void; refundedMinor: number | null; pendingRefunds: PosRefund[]; refusal?: Extract<RefundFormInput, { offered: false }>['reason']; overlays: ReactNode } {
  const { session } = useSession();
  const toast = useRefundProcessedToast();
  const onApplied = (record: PosRefund) => {
    if (storeOrder) toast.show(refundProcessedText(formatMoney({ amount: refundAmount(record), currency: storeOrder.currency }) ?? ''));
  };
  // What is open over the sheet: the refund form, or the dialog that resends a refund sent without a final answer.
  const [refunding, setRefunding] = useState<null | string | PosRefund>(null);
  // The destination choice the form opened with. A till's tender kinds can arrive or go away under an open form, and must
  // not move the money's destination under the cashier.
  const [openedWith, setOpenedWith] = useState<Extract<RefundFormInput, { offered: true }>['originalMethod']>();
  // Why the form handed its refund to the resume dialog.
  const [handoff, setHandoff] = useState('');
  useEffect(() => { setRefunding(null); setHandoff(''); }, [resetKey]);
  const records = useRefundRecords(refunds, storeOrder?.id ?? undefined);
  const resume = records?.find((record) => record.status === 'pending' || record.status === 'unsent') ?? null;
  const capabilities = session?.capabilities;
  const gate = !!tenders && !!storeOrder && records !== null && refundsOffered(capabilities);
  const input = gate && tenders && storeOrder ? refundFormInput(storeOrder, tenders,
    { refundVersion: refundVersion(capabilities), cashRoundings, roundingUnknown, ownPayment,
      quote: refundQuoteOffered(capabilities), pluginContract: capabilities?.pluginContract }) : null;
  // Until the store's copy carries each applied refund, the form would read stale remaining quantities: no new refund starts.
  const unlanded = unlandedRefunds(records ?? [], storeOrder?.refunds ?? []);
  const canRefund = gate && !resume && unlanded.length === 0 && !!input?.offered;
  const canResume = gate && !!resume;
  // A refund sent without a final answer opens again on its own envelope when its sale does; never over the open form,
  // whose own send is pending until it answers.
  useEffect(() => { if (canResume && resume) setRefunding((open) => open ?? resume); }, [resetKey, resume?.id, canResume]);
  const refundedParts = [...(storeOrder?.refunds.map((refund) => refund.amountMinor) ?? []), ...unlanded.map(exactRefundMinor)];
  const refundedMinor = refundedParts.length ? refundedParts.reduce((total, amount) => total + amount, 0) : null;
  const formOpen = typeof refunding === 'string' && tenders && storeOrder && refunds && input?.offered;
  useOnReconnect(() => { if (details === 'failed' && !formOpen) onRetryDetails?.(); });
  const overlays = <>
    {formOpen ? <OrderRefundModal order={storeOrder} clientRefundId={refunding}
      tenders={tenders} refunds={refunds} input={{ ...input, originalMethod: openedWith }} onApplied={onApplied} onClose={() => setRefunding(null)}
      onUnanswered={(message, record) => { setHandoff(message); setRefunding(record); }} /> : null}
    {refunding && typeof refunding === 'object' && tenders && storeOrder && refunds && records !== null ? <OrderRefundDialog key={refunding.id} order={storeOrder}
      tenders={tenders} refunds={refunds} resume={refunding} ownPayment={ownPayment} pluginContract={capabilities?.pluginContract} notice={handoff || undefined} onApplied={onApplied}
      onClose={() => { setRefunding(null); setHandoff(''); }} /> : null}
    {toast.text ? <RefundProcessedToast text={toast.text} /> : null}
  </>;
  const openForm = () => {
    setOpenedWith(input?.offered ? input.originalMethod : undefined);
    setRefunding(mintUuid());
  };
  return { onRefund: canRefund ? openForm : undefined, refundedMinor, pendingRefunds: unlanded,
    refusal: gate && !resume && unlanded.length === 0 && input && !input.offered ? input.reason : undefined, overlays };
}
