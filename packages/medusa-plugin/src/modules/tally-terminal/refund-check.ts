import type { StripeTerminal } from './stripe-terminal'

// Ruling (b): a pending refund counts as fine. Failed or canceled refunds moved no money.
export const REFUND_COUNTED_STATUSES = ['succeeded', 'pending', 'requires_action']

export async function stripeRefundedMinor(stripe: Pick<StripeTerminal, 'listRefunds'>, paymentIntentId: string, settledBeforeMs = Infinity): Promise<number | null> {
  try {
    const { data, has_more } = await stripe.listRefunds({ payment_intent: paymentIntentId })
    if (has_more) return null
    let total = 0
    for (const refund of data) {
      if (refund.payment_intent !== paymentIntentId || refund.created * 1000 > settledBeforeMs) return null
      if (REFUND_COUNTED_STATUSES.includes(refund.status)) total += refund.amount
    }
    return total
  } catch {
    return null
  }
}

export function compareRefunds(stripeMinor: number | null, medusaMinor: number): 'match' | 'unknown' | 'stripe_more' | 'stripe_less' {
  if (stripeMinor === null) return 'unknown'
  if (stripeMinor === medusaMinor) return 'match'
  return stripeMinor > medusaMinor ? 'stripe_more' : 'stripe_less'
}
