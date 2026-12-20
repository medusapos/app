import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys } from '@medusajs/framework/utils'
import { stripeFor } from '../../workflows/tally-order-create/terminal-legs'
import type { RefundPayment } from '../../workflows/tally-order-refund/money-plan'
import type { StripeTerminal } from './stripe-terminal'

// Ruling (b): a pending refund counts as fine. Failed or canceled refunds moved no money.
export const REFUND_COUNTED_STATUSES = ['succeeded', 'pending', 'requires_action']

// Medusa calls Stripe in the same request just after inserting the row; no retry or queue creates the refund later.
// The 60 s before insertion allows for clock skew between the Medusa database and Stripe.
const REFUND_BEFORE_MS = 60_000, REFUND_AFTER_MS = 120_000
export function refundWithinWindowOfRow(createdSec: number, createdAt: Date): boolean {
  const delta = createdSec * 1000 - createdAt.getTime()
  return delta >= -REFUND_BEFORE_MS && delta <= REFUND_AFTER_MS
}

// Medusa's provider allows 80 s per call and one retry. This window is an extra guard; the event key is the proof.
const BEFORE_MS = 60_000, AFTER_MS = 5 * 60_000
export function refundWithinWindowOfStart(createdSec: number, startedAt: string): boolean {
  const delta = createdSec * 1000 - Date.parse(startedAt)
  return delta >= -BEFORE_MS && delta <= AFTER_MS
}

async function readStatuses(stripe: Pick<StripeTerminal, 'listRefunds'>, paymentIntentId: string, settledBeforeMs: number) {
  try {
    const { data, has_more } = await stripe.listRefunds({ payment_intent: paymentIntentId })
    if (!Array.isArray(data) || has_more !== false) return null
    let total = 0
    const failed: { amountMinor: number; created: number }[] = []
    for (const refund of data) {
      if (refund === null || typeof refund !== 'object') return null
      if (!Number.isSafeInteger(refund.amount) || refund.amount < 0) return null
      if (typeof refund.status !== 'string' || !Number.isFinite(refund.created)) return null
      if (refund.payment_intent !== paymentIntentId || refund.created * 1000 > settledBeforeMs) return null
      if (REFUND_COUNTED_STATUSES.includes(refund.status)) total += refund.amount
      if (refund.status === 'failed' || refund.status === 'canceled') failed.push({ amountMinor: refund.amount, created: refund.created })
    }
    return { countedMinor: total, failed, refunds: data.map(({ id, amount, created, status }) => ({ id, amountMinor: amount, created, status })) }
  } catch {
    return null
  }
}

export function stripeRefundStatuses(stripe: Pick<StripeTerminal, 'listRefunds'>, paymentIntentId: string) {
  return readStatuses(stripe, paymentIntentId, Infinity)
}

export async function stripeRefundedMinor(stripe: Pick<StripeTerminal, 'listRefunds'>, paymentIntentId: string, settledBeforeMs = Infinity): Promise<number | null> {
  return (await readStatuses(stripe, paymentIntentId, settledBeforeMs))?.countedMinor ?? null
}

export function compareRefunds(stripeMinor: number | null, medusaMinor: number): 'match' | 'unknown' | 'stripe_more' | 'stripe_less' {
  if (stripeMinor === null || !Number.isSafeInteger(stripeMinor)) return 'unknown'
  if (stripeMinor === medusaMinor) return 'match'
  return stripeMinor > medusaMinor ? 'stripe_more' : 'stripe_less'
}

export async function checkResumeRefunds(container: MedusaContainer, refundId: string,
  payments: Pick<RefundPayment, 'id' | 'terminalClientPaymentId' | 'refundedMinor'>[]) {
  for (const payment of payments) {
    const terminal = await container.resolve(ContainerRegistrationKeys.PG_CONNECTION)('tally_terminal_payment')
      .where({ client_payment_id: payment.terminalClientPaymentId }).whereNull('deleted_at').first('payment_intent_id')
    let stripeMinor: number | null
    try {
      stripeMinor = terminal?.payment_intent_id ? await stripeRefundedMinor(stripeFor(container), terminal.payment_intent_id) : null
    } catch { stripeMinor = null }
    const comparison = compareRefunds(stripeMinor, payment.refundedMinor)
    if (comparison === 'unknown') throw new Error(`Refund ${refundId}: Stripe could not be read for payment ${payment.id}; it stays parked; nothing written`)
    if (comparison !== 'match') throw new Error(`Refund ${refundId}: Stripe shows ${stripeMinor} refunded on payment ${payment.id}, Medusa ${payment.refundedMinor}; check both in Medusa Admin and the Stripe dashboard; it stays parked; nothing written`)
  }
}
