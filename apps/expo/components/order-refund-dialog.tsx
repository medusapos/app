import { useEffect, useRef, useState } from 'react';
import { View } from 'react-native';
import { Button, Dialog, DialogBody, DialogContent, DialogFooter, DialogTitle, Label, Notice, RefundNeedsAdminNotice, Switch, Text, Textarea } from '@tallyui/components';
import { formatMoney, type StoreOrder } from '@tallyui/core';
import {
  RefundAnswerPendingError, releaseRefund, submitOrderRefund, type OrderRefundOutcome, type PosOrder, type PosRefund, type PosRefundCollection,
} from '@tallyui/pos';
import { paymentLabel } from '../lib/order-detail';
import { ownPaymentTitle, REFUND_REASON_MAX } from '../lib/refund';
import { useRegister } from '../lib/register-context';
import { useStoreOffline } from './offline-mark';
import { useReleaseApproval } from './release-approval';

export const REFUND_IN_PROGRESS = 'This refund is still in progress. Try again in a moment.';
export const REFUND_NOT_SAVED = 'This till could not save the refund, so it may or may not have gone through. Try again here before you refund it any other way.';
export const ORDER_BEING_CHANGED = 'This order is being changed in Medusa Admin. Finish or cancel that there, then refund it here.';

/** This till's refund records for one store order, live from `pos_refunds`. */
export function useRefundRecords(refunds: PosRefundCollection | undefined, orderId: string | undefined): PosRefund[] | null {
  const [records, setRecords] = useState<{ refunds: PosRefundCollection; orderId: string; list: PosRefund[] } | null>(null);
  useEffect(() => {
    if (!refunds || !orderId) return;
    const subscription = refunds.find({ selector: { orderId } }).$.subscribe((docs) => setRecords({ refunds, orderId, list: docs.map((doc) => doc.toJSON() as PosRefund) }));
    return () => subscription.unsubscribe();
  }, [refunds, orderId]);
  return records && records.refunds === refunds && records.orderId === orderId ? records.list : null;
}

/** How many of this till's `pos_refunds` the store has applied, live. */
export function useAppliedRefundCount(refunds: PosRefundCollection | undefined): number {
  const [count, setCount] = useState(0);
  useEffect(() => {
    if (!refunds) return;
    const subscription = refunds.count({ selector: { status: 'applied' } }).$.subscribe(setCount);
    return () => subscription.unsubscribe();
  }, [refunds]);
  return refunds ? count : 0;
}

export function outcomeMessage(outcome: Exclude<OrderRefundOutcome, { kind: 'applied' | 'needs_admin' }>): string {
  switch (outcome.kind) {
    // TallyUI exports no cashier text for refund codes, so the store's own message shows.
    case 'rejected': {
      const { code, message, data } = outcome.error;
      const platformMessage = code === 'platform_error' ? data?.platformMessage : undefined;
      if (typeof platformMessage !== 'string' || !platformMessage) return message;
      // Medusa has no code for this refusal, only its text.
      return platformMessage.includes('already has an existing active order change') ? ORDER_BEING_CHANGED : platformMessage;
    }
    // An unknown answer leaves the envelope available for retry.
    case 'unknown': return outcome.reason === 'status_409'
      // The store answered `in_progress`: it still holds this refund.
      ? "The store is still working on this refund. Wait two minutes, then retry here. If this message stays, ask a manager to sign in on this till and retry it here. Don't refund the customer another way meanwhile."
      : "The store did not answer. The refund may have gone through. Retry here to check the same refund. If there is still no answer, ask a manager to check the order in the store admin. If they find no refund there, retry here again. Don't refund the customer another way until this till shows how the refund ended.";
    case 'refused': return `The store refused the refund (${outcome.reason}). Try again.`;
    case 'unauthorized': return 'Sign in again, then try again.';
    case 'refunded_since': return outcome.message;
  }
}

/**
 * Resume an unanswered refund (ADR 0026) on its original envelope. A rejection ends this attempt.
 */
export function OrderRefundDialog({ order, tenders, refunds, resume, ownPayment, pluginContract, onApplied, onClose, notice }: {
  order: StoreOrder; tenders: PosOrder['payments']; refunds: PosRefundCollection; resume: PosRefund; onClose: () => void;
  onApplied: (record: PosRefund) => void;
  ownPayment?: boolean; // a web order's refund, which goes to the order's own payment
  pluginContract?: number; // the store's, which decides how that payment is named
  /** Shown as the first error message: why a refund form handed this refund over unanswered. */
  notice?: string;
}) {
  const { commandTransport, register, boundRegisterId } = useRegister();
  const online = !useStoreOffline();
  const { approve, dialog } = useReleaseApproval(online);
  const { lines, shippingMinor, totalMinor, destination, reason } = resume.envelope.payload;
  const restock = lines.every((line) => line.restock);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState(notice ?? '');
  const [needsAdmin, setNeedsAdmin] = useState<{ reason: string; message: string } | null>(() => {
    if (resume.error?.code !== 'needs_admin') return null;
    const storedReason = resume.error.data?.reason;
    return { reason: typeof storedReason === 'string' ? storedReason : 'admin_check', message: resume.error.message };
  });
  const [rejected, setRejected] = useState(false);
  const inFlight = useRef(false);
  const label = destination === 'cash' ? 'Cash' : ownPayment ? ownPaymentTitle(order, pluginContract)
    : [...new Set(tenders.filter((tender) => tender.method !== 'cash').map((tender) => paymentLabel(tender.method)))].join(', ') || 'Cash';
  const money = (amount: number) => formatMoney({ amount, currency: order.currency }) ?? '';

  async function confirm() {
    if (inFlight.current || !online) return;
    inFlight.current = true;
    setPending(true);
    setMessage('');
    try {
      const { outcome, record } = await submitOrderRefund({ refunds, transport: commandTransport(), envelope: resume.envelope });
      if (outcome.kind === 'applied') { onApplied(record); return onClose(); }
      if (outcome.kind === 'needs_admin') return setNeedsAdmin({ reason: outcome.reason, message: outcome.message });
      if (outcome.kind === 'rejected') {
        setRejected(true);
        setNeedsAdmin(null);
      }
      setMessage(outcomeMessage(outcome));
    } catch (error) {
      if (error instanceof RefundAnswerPendingError) return setMessage(REFUND_IN_PROGRESS);
      console.warn('Could not save the refund:', error);
      setMessage(REFUND_NOT_SAVED);
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  const hold = !online ? 'Refunds need a connection' : null;
  return <><Dialog open onOpenChange={(next) => { if (!next && !pending) onClose(); }}><DialogContent testID="order-refund-dialog" className="gap-4">
    <DialogTitle>{`Refund order ${order.reference}`}</DialogTitle>
    {/* Only this part scrolls: in a low window the error and the buttons under it stay on screen. */}
    <DialogBody testID="order-refund-body" keyboardShouldPersistTaps="handled">
      <View className="gap-1">
        {lines.map((line) => <View key={line.orderLineId} className="flex-row items-start justify-between gap-2">
          <Text className="min-w-0 shrink text-sm text-foreground">{order.lines.find((entry) => entry.id === line.orderLineId)?.name ?? ''}</Text>
          <Text className="shrink-0 text-sm text-foreground">{`× ${line.quantity}`}</Text>
        </View>)}
        {shippingMinor > 0 ? <View className="flex-row justify-between">
          <Text className="text-sm text-foreground">Shipping</Text><Text className="text-sm text-foreground">{money(shippingMinor)}</Text>
        </View> : null}
      </View>
      <Text testID="order-refund-total" className="font-semibold text-foreground">{`Refund ${money(totalMinor)}`}</Text>
      <Text testID="order-refund-destination" className="text-sm text-muted-foreground">{`To ${label}`}</Text>
      <View className="flex-row items-center justify-between">
        <Label nativeID="order-refund-restock-label">Restock</Label>
        <Switch size="sm" testID="order-refund-restock" aria-labelledby="order-refund-restock-label" checked={restock} disabled />
      </View>
      <Textarea testID="order-refund-reason" value={reason} editable={false} placeholder="Reason"
        accessibilityLabel="Reason" maxLength={REFUND_REASON_MAX} />
      {hold ? <Notice tone="info" title={hold} testID="order-refund-hold" /> : null}
      {needsAdmin ? <>
        <Text>No other refund of this order can be made until this one is finished or released.</Text>
        <RefundNeedsAdminNotice {...needsAdmin} onCheckAgain={confirm} release={{
          refundId: resume.id, amount: money(totalMinor), orderReference: order.reference, approve,
          onRelease: async (input) => {
            const result = await releaseRefund({ ...input, refunds, id: resume.id, commandId: resume.commandId,
              sessionId: register.session?.status === 'open' ? register.session.id : undefined,
              registerId: boundRegisterId ?? undefined, currency: order.currency });
            if (result.released) onClose();
            return result;
          },
        }} />
      </> : null}
    </DialogBody>
    {message ? <Notice tone="bad" title={message} testID="order-refund-error" /> : null}
    <DialogFooter>
      <Button variant="outline" testID="order-refund-cancel" disabled={pending} onPress={onClose}><Text>Cancel</Text></Button>
      {!needsAdmin && !rejected && <Button variant="destructive" testID="order-refund-confirm" disabled={pending || !!hold} onPress={() => { void confirm(); }}>
        <Text>Process Refund</Text>
      </Button>}
    </DialogFooter>
  </DialogContent></Dialog>{dialog}</>;
}
