import { useRef, useState, type JSX } from 'react';
import { View } from 'react-native';
import { Dialog, DialogContent, DialogTitle, RefundForm, useT, type RefundFormValue } from '@tallyui/components';
import type { OrderRefundEnvelope, StoreOrder } from '@tallyui/core';
import {
  getDeviceId, mintUuid, RefundAnswerPendingError, refundSelectionKey, submitOrderRefund, type PosOrder, type PosRefundCollection, type PosRefundTax,
} from '@tallyui/pos';
import { refundCashIncrementMinor } from '../lib/cash-rounding';
import { ownPaymentRemainderPlan, quoteTaxOf, REFUND_REASON_MAX, refundEmptiesLines, refundRequest, type RefundFormInput } from '../lib/refund';
import { useRefundQuote } from '../lib/refund-quote';
import { useRegister } from '../lib/register-context';
import { defaultStorage, REGISTER_ID_KEY } from '../lib/session';
import { useSession } from '../lib/session-context';
import { loadCachedPricing, loadCachedSettings } from '../lib/store-settings';
import { useOverlayStep } from '../lib/use-address-step';
import { useStoreOffline } from './offline-mark';
import { outcomeMessage, REFUND_IN_PROGRESS, REFUND_NOT_SAVED } from './order-refund-dialog';
import { PanelClose } from './panel-close';

const NOT_READY = 'Open the register to refund';
export const REFUND_FIGURE_CHANGED = "The store's figure changed. Check the new figure and confirm again.";

/**
 * A partial refund (#569) uses TallyUI's RefundForm in a right-hand panel as in v2. The form prices, this sends.
 * Each opening has one refund id (ADR-080 Amendment 3). Each confirm builds a new command from the form's current
 * values. Only a rejection keeps the panel open for another. The sheet resumes an unanswered refund on its own envelope.
 */
export function OrderRefundModal({ order, refunds, input, clientRefundId, onApplied, onClose, onUnanswered }: {
  order: StoreOrder; tenders: PosOrder['payments']; refunds: PosRefundCollection;
  input: Extract<RefundFormInput, { offered: true }>;
  clientRefundId: string;
  onApplied: (record: import('@tallyui/pos').PosRefund) => void;
  onClose: () => void;
  /** The refund was sent without a final answer; the sheet resumes it on its own envelope. */
  onUnanswered: (message: string, record: import('@tallyui/pos').PosRefund) => void;
}): JSX.Element {
  const t = useT();
  const { register, boundRegisterId, commandTransport } = useRegister();
  const online = !useStoreOffline();
  const { session } = useSession();
  const [held] = useState(() => ({
    settings: session ? loadCachedSettings(defaultStorage(), session.baseUrl) : null,
    pricing: session ? loadCachedPricing(defaultStorage(), session.baseUrl) : null,
  }));
  const [message, setMessage] = useState('');
  const inFlight = useRef(false);
  const sessionId = register.session?.status === 'open' ? register.session.id : null;
  const ready = !!sessionId && !!boundRegisterId;
  const staleTotal = useRef<{ key: string; totalMinor: number } | null>(null);
  const { quote, onSelectionChange, onRetry } = useRefundQuote({
    session, orderId: order.id, resetKey: clientRefundId, taxOf: quoteTaxOf(input, order),
    base: input.quote && ready ? { clientRefundId, clientOrderId: order.clientOrderId, registerId: boundRegisterId, sessionId } : null,
  });

  async function confirm(value: RefundFormValue, extra: { tax?: PosRefundTax }) {
    if (inFlight.current) return;
    if (!sessionId || !boundRegisterId) return setMessage(NOT_READY);
    if (value.reason.trim().length > REFUND_REASON_MAX) return setMessage(`Keep the reason to ${REFUND_REASON_MAX} characters.`);
    const request = refundRequest(value, input);
    // The plugin puts the remainder on one line's net; omit the inaccurate rate net so the Z flags it partial (TallyUI#2029).
    const tax = !input.quote && !input.ownPayment && input.remainderShareMinor !== 0 && refundEmptiesLines(value, input) ? undefined : extra.tax;
    const createdAt = new Date().toISOString();
    const envelope: OrderRefundEnvelope = { id: mintUuid(), type: 'order.refund', version: input.refundVersion, createdAt,
      deviceId: getDeviceId(defaultStorage(), REGISTER_ID_KEY), attempt: 1,
      payload: { clientRefundId, orderId: order.id, clientOrderId: order.clientOrderId, lines: request.lines,
        shippingMinor: request.shippingMinor, adjustmentMinor: request.adjustmentMinor, totalMinor: request.totalMinor,
        ...(input.refundVersion === 2 && request.cashRoundingMinor ? { cashRoundingMinor: request.cashRoundingMinor } : {}),
        destination: request.destination, reason: request.reason.trim(), registerId: boundRegisterId, sessionId, createdAt } };
    inFlight.current = true;
    setMessage('');
    try {
      const { outcome, record } = await submitOrderRefund({ refunds, transport: commandTransport(), envelope, ...(tax ? { tax } : {}) });
      if (outcome.kind === 'applied') { onApplied(record); return onClose(); }
      // A rejection is final for its command; the next confirm sends a new one for the same refund.
      if (outcome.kind === 'rejected') {
        if (input.quote && outcome.error.code === 'amount_mismatch') {
          const key = refundSelectionKey({ ...value, cashRoundingMinor: value.cashRoundingMinor ?? 0 });
          if (staleTotal.current?.key === key && staleTotal.current.totalMinor === value.totalMinor) return setMessage(outcomeMessage(outcome));
          staleTotal.current = { key, totalMinor: value.totalMinor };
          setMessage(REFUND_FIGURE_CHANGED);
          return onRetry();
        }
        return setMessage(outcomeMessage(outcome));
      }
      onUnanswered(outcome.kind === 'needs_admin' ? '' : outcomeMessage(outcome), record);
    } catch (error) {
      if (error instanceof RefundAnswerPendingError) return onUnanswered(REFUND_IN_PROGRESS, error.record);
      console.warn('Could not save the refund:', error);
      setMessage(REFUND_NOT_SAVED);
    } finally {
      inFlight.current = false;
    }
  }

  const error = !ready ? NOT_READY : message || undefined;
  const plan = ownPaymentRemainderPlan(input.remainderShareMinor);
  function dismiss() {
    if (inFlight.current) return false;
    onClose();
    return true;
  }
  // As in v2, the browser's Back closes the form and shows the order it was opened from.
  useOverlayStep(dismiss);

  return <Dialog open onOpenChange={(next) => { if (!next) dismiss(); }}>
    <DialogContent side="right" testID="refund-modal" className="max-w-[640px] flex-col overflow-hidden">
      <View className="pr-6">
        <DialogTitle>{t('refund_modal.title', { reference: order.reference })}</DialogTitle>
      </View>
      <PanelClose testID="refund-modal-dismiss" label={t('refund_modal.close_panel')} />
      <RefundForm onCancel={dismiss} layout="dialog"
        // An undefined quote enables local pricing, including before the first selection arrives.
        {...(input.quote ? { quote: quote ?? { status: 'loading' as const, selectionKey: '' }, onSelectionChange, onRetry } : {})}
        lines={input.lines} refunds={input.refunds} orderTotalMinor={input.orderTotalMinor} refundedMinor={input.refundedMinor}
        // ADR-097: since @tallyui 6.33.0 (TallyUI#2417) lines and shipping carry Medusa's per-line tax rows, so a refund records
        // its tax by rate; a line without rows falls back to the order's single rate.
        orderTaxLines={order.taxLines} shippingLines={order.shipping}
        // The unit price as the sale was priced, as in v2; it follows the order, not the store's setting of today.
        priceTax={order.pricesIncludeTax === false ? 'excl' : 'incl'}
        refundableShippingMinor={input.refundableShippingMinor} originalMethod={input.originalMethod}
        refundVersion={input.refundVersion}
        cashRoundingMinor={input.ownPayment ? (input.lines.length ? order.cashRoundingMinor ?? 0 : 0) : input.remainderShareMinor + input.saleRoundingMinor}
        // TallyUI#2026: the own-payment form shows and sends the store's remainder share on the emptying refund (desk Q1, 2026-12-09).
        {...(input.ownPayment && plan.kind === 'form' ? { remainderShareMinor: plan.remainderShareMinor } : {})}
        cashIncrementMinor={refundCashIncrementMinor(session?.capabilities, held.settings, held.pricing, order.currency)}
        currency={order.currency} orderReference={order.reference}
        online={online} error={error} onConfirm={confirm} />
    </DialogContent>
  </Dialog>;
}
