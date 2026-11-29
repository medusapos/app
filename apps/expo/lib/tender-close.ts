import { countsTowardPaid, type Order } from '@tallyui/pos';

// Mirrors @tallyui/components 5.11.0 cancelLegs and heldTillLeg (#744); remove once TallyUI can open its cancel view from outside.
export function takenToCancelMinor(order: Order): number {
  return order.payments.filter(leg => countsTowardPaid(leg) && leg.takenAt !== undefined
    && !leg.locked && !leg.reopened && !order.afterClose?.payments.some(payment => payment.id === leg.id))
    .reduce((sum, leg) => sum + leg.amountMinor, 0);
}
