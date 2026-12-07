// Display only: the till change a sale shows. Nothing written or sent reads it.
import type { PaymentMethodDescriptor } from '@tallyui/core';
import { countsTowardPaid, lockedRefundDueMinor, payBackCuts, type PosOrderPayment, type SentOrder } from '@tallyui/pos';

type ChangeOrder = Pick<SentOrder, 'changeDueMinor' | 'totalMinor' | 'payments'> &
  Partial<Pick<SentOrder, 'paidMinor' | 'reopenedFor' | 'storeOrder' | 'afterClose'>>;

// Mirrors TallyUI's tillChangeMinor; drop this when TallyUI exports it. TallyUI's payBackCuts supplies the pay-back plan.
export function changeDueMinor(order: ChangeOrder, methods?: readonly PaymentMethodDescriptor[]): number {
  const tenderedChange = order.payments.reduce(
    (sum, leg) => sum + (!leg.locked && countsTowardPaid(leg) ? leg.changeMinor ?? 0 : 0), 0);
  if (methods && order.paidMinor !== undefined && payBackCuts({ ...order, paidMinor: order.paidMinor }, methods)?.length) return tenderedChange;
  return order.changeDueMinor - Math.min(order.changeDueMinor, lockedRefundDueMinor(order)) + tenderedChange;
}

// finalize.ts:388 includes the cut in change; build-receipt-data.ts:19,27 excludes it. Drop when TallyUI exports cutInChange.
export function legChangeShownMinor(leg: PosOrderPayment) {
  return leg.method === 'cash' && leg.paidBackKind === 'cash_returned' && leg.tenderedMinor !== undefined && leg.tenderedMinor > leg.amountMinor
    ? (leg.changeMinor ?? 0) - (leg.paidBackMinor ?? 0) : leg.changeMinor;
}
