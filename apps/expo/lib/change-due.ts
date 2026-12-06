// Display only: the till change a sale shows. Nothing written or sent reads it.
import type { PaymentMethodDescriptor } from '@tallyui/core';
import { countsTowardPaid, lockedRefundDueMinor, payBackDescriptor, planPayBack, type PayBackKind, type PosOrderPayment, type SentOrder } from '@tallyui/pos';

type ChangeOrder = Pick<SentOrder, 'changeDueMinor' | 'totalMinor' | 'payments'> &
  Partial<Pick<SentOrder, 'paidMinor' | 'reopenedFor' | 'storeOrder' | 'afterClose'>>;

// Mirrors TallyUI's unexported tillChangeMinor and tender-pane rows. Drop these when TallyUI exports them.
export function payBackCuts(order: ChangeOrder, methods: readonly PaymentMethodDescriptor[]): { kind: PayBackKind; amountMinor: number; title?: string }[] {
  if (order.reopenedFor !== 'unknown_variant' || order.storeOrder || order.afterClose || order.paidMinor === undefined || order.paidMinor <= order.totalMinor) return [];
  const plan = planPayBack(order.payments, order.paidMinor - order.totalMinor, methods);
  return 'cuts' in plan ? plan.cuts.map(({ kind, minor, paymentId }) => ({ kind, amountMinor: minor,
    ...(kind === 'terminal_refund_owed' ? { title: payBackDescriptor(methods, order.payments.find(leg => leg.id === paymentId)!)?.title?.trim() } : {}),
  })) : [];
}

export function changeDueMinor(order: ChangeOrder, methods?: readonly PaymentMethodDescriptor[]): number {
  const tenderedChange = order.payments.reduce(
    (sum, leg) => sum + (!leg.locked && countsTowardPaid(leg) ? leg.changeMinor ?? 0 : 0), 0);
  if (methods && payBackCuts(order, methods).length) return tenderedChange;
  return order.changeDueMinor - Math.min(order.changeDueMinor, lockedRefundDueMinor(order)) + tenderedChange;
}

// finalize.ts:388 includes the cut in change; build-receipt-data.ts:19,27 excludes it. Drop when TallyUI exports cutInChange.
export function legChangeShownMinor(leg: PosOrderPayment) {
  return leg.method === 'cash' && leg.paidBackKind === 'cash_returned' && leg.tenderedMinor !== undefined && leg.tenderedMinor > leg.amountMinor
    ? (leg.changeMinor ?? 0) - (leg.paidBackMinor ?? 0) : leg.changeMinor;
}
