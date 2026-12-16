import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys } from '@medusajs/framework/utils'
import { currencyDecimals } from '../../workflows/tally-order-create/money'
import { stripeFor } from '../../workflows/tally-order-create/terminal-legs'
import { medusaSumMinor } from '../../workflows/tally-order-refund/price'
import { compareRefunds, stripeRefundedMinor } from './refund-check'

const MAX_REFUND_PAGES = 5 // Bound recent-refund discovery calls per sweep.
const MAX_PAYMENTS_PER_SWEEP = 50 // Bound individual payment comparisons.
const SWEEP_SLOT_MS = 15 * 60_000 // Rotate the starting payment each scheduled sweep.
const SETTLE_MS = 10 * 60_000 // Medusa records a refund just after Stripe makes it; don't compare a fresh pair.

export function rotateRefundCandidates<T>(sorted: T[], now: Date): T[] {
  const start = Math.floor(now.getTime() / SWEEP_SLOT_MS) * MAX_PAYMENTS_PER_SWEEP % sorted.length
  return Array.from({ length: Math.min(sorted.length, MAX_PAYMENTS_PER_SWEEP) }, (_, index) => sorted[(start + index) % sorted.length])
}

export async function reconcileTerminalRefunds(container: MedusaContainer, now = new Date()) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const ids = new Set<string>()
  const settledBefore = now.getTime() - SETTLE_MS
  let stripe: ReturnType<typeof stripeFor>, starting_after: string | undefined
  try {
    stripe = stripeFor(container)
    for (let page = 1; page <= MAX_REFUND_PAGES; page++) {
      const { data, has_more } = await stripe.listRefunds({ 'created[gte]': Math.floor(now.getTime() / 1000) - 30 * 86400, starting_after })
      for (const refund of data) if (refund.payment_intent) ids.add(refund.payment_intent)
      if (!has_more) break
      starting_after = data[data.length - 1].id
      if (page === MAX_REFUND_PAGES) logger.warn('tally refund sweep: recent refund page cap reached')
    }
  } catch { logger.warn('tally refund sweep: recent refunds unavailable'); return }
  const rows = await knex('tally_terminal_payment').distinctOn('payment_intent_id').select('payment_intent_id', 'order_id', 'payment_session_id')
    .whereIn('payment_intent_id', [...ids]).where({ state: 'recorded' }).whereNotNull('order_id').whereNull('deleted_at').orderBy('payment_intent_id')
  for (const { payment_intent_id: paymentIntentId, order_id: orderId, payment_session_id } of rotateRefundCandidates(rows, now)) {
    try {
      const stripeMinor = await stripeRefundedMinor(stripe, paymentIntentId, settledBefore)
      const { data: [payment] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'payment',
        fields: ['id', 'currency_code', 'refunds.raw_amount', 'refunds.created_at'], filters: { payment_session_id, canceled_at: null } })
      if (!payment) continue
      const refunds = payment.refunds ?? []
      if (refunds.some(refund => new Date(refund!.created_at).getTime() > settledBefore)) continue
      const medusaMinor = medusaSumMinor(currencyDecimals(payment.currency_code), refunds.map(refund => (refund!.raw_amount as unknown as { value: string }).value))
      const kind = compareRefunds(stripeMinor, medusaMinor)
      if (kind === 'match' || kind === 'unknown') continue
      const paymentId = payment.id
      const noted = await knex.transaction(async trx => {
        const { rows: [lock] } = await trx.raw("select pg_try_advisory_xact_lock(hashtext('tally_refund'), hashtext(?)) as locked", [orderId])
        if (!lock.locked) return false
        const figures = { paymentId, stripeMinor, medusaMinor }
        const count = await trx('order').where({ id: orderId })
          .whereRaw("not (coalesce(metadata->'tally_refund_mismatches', '[]'::jsonb) @> ?::jsonb)", [JSON.stringify([figures])])
          .update({ metadata: trx.raw(`jsonb_set(coalesce(metadata, '{}'::jsonb), '{tally_refund_mismatches}',
            coalesce(metadata->'tally_refund_mismatches', '[]'::jsonb) || ?::jsonb)`, [JSON.stringify([{ ...figures, paymentIntentId, kind, at: now }])]) })
        await trx('tally_refund').where({ order_id: orderId }).whereNull('stripe_mismatch_at')
          .whereRaw('medusa_refunds @> ?::jsonb', [JSON.stringify([{ paymentId }])]).update({ stripe_mismatch_at: now })
        return count
      })
      if (noted) logger.warn(`tally refund sweep: ${orderId} payment ${paymentId} PaymentIntent ${paymentIntentId}: ${kind}, Stripe ${stripeMinor}, Medusa ${medusaMinor}`)
    } catch (error) { logger.warn(`tally refund sweep: ${paymentIntentId} skipped: ${(error as { code?: string })?.code ?? 'read_or_write_failed'}`) }
  }
}
