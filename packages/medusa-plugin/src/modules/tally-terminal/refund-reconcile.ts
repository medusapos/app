import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys } from '@medusajs/framework/utils'
import { currencyDecimals } from '../../workflows/tally-order-create/money'
import { stripeFor, stripeForProvider } from '../../workflows/tally-order-create/terminal-legs'
import { medusaSumMinor } from '../../workflows/tally-order-refund/price'
import { compareRefunds, stripeRefundedMinor } from './refund-check'
import { isStripeFamilyProvider } from './webhook-guard'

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
  // A payment with capture rows of which none has its order transaction never reached the order, so a refund made at Stripe
  // isn't missing there. A refund made in Medusa is still compared: Medusa counts it, also when it failed at Stripe.
  const rows = await knex('tally_terminal_payment').distinctOn('payment_intent_id').select('payment_intent_id', 'order_id', 'payment_session_id')
    .whereIn('payment_intent_id', [...ids]).where({ state: 'recorded' }).whereNotNull('order_id').whereNull('deleted_at')
    .whereRaw(`not exists (select 1 from payment p join capture c on c.payment_id = p.id and c.deleted_at is null
      left join order_transaction t on t.reference = 'capture' and t.reference_id = c.id and t.deleted_at is null
      where p.payment_session_id = tally_terminal_payment.payment_session_id and p.deleted_at is null
        and not exists (select 1 from refund r where r.payment_id = p.id and r.deleted_at is null)
      group by p.id having count(t.id) = 0)`).orderBy('payment_intent_id')
  await reconcileCandidates(container, rows, now, () => stripe)
}

export function refundNoteToAppend(notes: unknown[], figures: {
  paymentId: string; paymentIntentId: string; stripeMinor: number; medusaMinor: number; kind: 'match' | 'stripe_more' | 'stripe_less'
}, at: Date): object | null {
  const { paymentId, stripeMinor, medusaMinor, paymentIntentId, kind } = figures
  let latest: Record<string, unknown> | undefined
  for (const note of notes) {
    if (note && typeof note === 'object' && 'paymentId' in note && note.paymentId === paymentId) latest = note as Record<string, unknown>
  }
  if (kind === 'match') {
    if (!latest || latest.kind === 'match') return null
    // A resolved note is done with: the same figures after it are a new mismatch.
  } else if (latest?.kind === kind && !('resolved' in latest) && latest.stripeMinor === stripeMinor && latest.medusaMinor === medusaMinor) return null
  return { paymentId, stripeMinor, medusaMinor, paymentIntentId, kind, at }
}

type Candidate = { order_id: string; payment_intent_id: string | null; payment_session_id?: string; payment_id?: string }
async function reconcileCandidates<T extends Candidate>(container: MedusaContainer, rows: T[], now: Date, client: (row: T) => ReturnType<typeof stripeFor>) {
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION), logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const settledBefore = now.getTime() - SETTLE_MS
  for (const row of rotateRefundCandidates(rows, now)) {
    const { payment_intent_id: paymentIntentId, order_id: orderId, payment_session_id, payment_id } = row
    try {
      if (!paymentIntentId) throw new Error('Missing PaymentIntent')
      const stripeMinor = await stripeRefundedMinor(client(row), paymentIntentId, settledBefore)
      const filters = payment_id ? { id: payment_id, canceled_at: null } : { payment_session_id, canceled_at: null }
      const { data: [payment] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'payment',
        fields: ['id', 'currency_code', 'refunds.raw_amount', 'refunds.created_at'], filters })
      if (!payment) continue
      const refunds = payment.refunds ?? []
      if (refunds.some(refund => new Date(refund!.created_at).getTime() > settledBefore)) continue
      const decimals = currencyDecimals(payment.currency_code)
      const medusaMinor = medusaSumMinor(decimals, refunds.map(refund => (refund!.raw_amount as unknown as { value: string }).value))
      const kind = compareRefunds(stripeMinor, medusaMinor)
      if (kind === 'unknown' || stripeMinor === null) continue
      const paymentId = payment.id
      const current = await knex('order').where({ id: orderId }).first('metadata')
      if (refundNoteToAppend(current?.metadata?.tally_refund_mismatches ?? [], { paymentId, paymentIntentId, stripeMinor, medusaMinor, kind }, now) === null) continue
      const noted = await knex.transaction(async trx => {
        const { rows: [lock] } = await trx.raw("select pg_try_advisory_xact_lock(hashtext('tally_refund'), hashtext(?)) as locked", [orderId])
        if (!lock.locked) return false
        const order = await trx('order').where({ id: orderId }).forUpdate().first('metadata')
        if (!order) return false
        // A refund may have been recorded or undone since the read above. Then the next sweep compares again.
        const live = await trx('refund').where({ payment_id: paymentId }).whereNull('deleted_at').select('raw_amount')
        if (medusaSumMinor(decimals, live.map(refund => refund.raw_amount.value)) !== medusaMinor) return false
        const note = refundNoteToAppend(order.metadata?.tally_refund_mismatches ?? [], { paymentId, paymentIntentId, stripeMinor, medusaMinor, kind }, now)
        if (!note) return false
        const count = await trx('order').where({ id: orderId })
          .update({ metadata: trx.raw(`jsonb_set(coalesce(metadata, '{}'::jsonb), '{tally_refund_mismatches}',
            coalesce(metadata->'tally_refund_mismatches', '[]'::jsonb) || ?::jsonb)`, [JSON.stringify([note])]) })
        if (!count || kind === 'match') return false
        await trx('tally_refund').where({ order_id: orderId }).whereNull('stripe_mismatch_at')
          .whereRaw('medusa_refunds @> ?::jsonb', [JSON.stringify([{ paymentId }])]).update({ stripe_mismatch_at: now })
        return count
      })
      if (noted) logger.warn(`tally refund sweep: ${orderId} payment ${paymentId} PaymentIntent ${paymentIntentId}: ${kind}, Stripe ${stripeMinor}, Medusa ${medusaMinor}`)
    } catch (error) { logger.warn(`tally refund sweep: ${paymentIntentId ?? payment_id} skipped: ${(error as { code?: string })?.code ?? 'read_or_write_failed'}`) }
  }
}

export async function reconcileWebStripeRefunds(container: MedusaContainer, now = new Date()): Promise<void> {
  try {
    const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    const { rows } = await knex.raw<{ rows: (Candidate & { provider_id: string })[] }>(`
      select distinct on (p.id) r.order_id, p.id as payment_id, p.provider_id, p.data->>'id' as payment_intent_id
      from tally_refund r cross join lateral jsonb_array_elements(r.medusa_refunds) part
      join payment p on p.id = part->>'paymentId'
      where r.deleted_at is null and r.created_at between ? and ? and p.canceled_at is null
        and not exists (select 1 from tally_terminal_payment t where t.payment_session_id = p.payment_session_id and t.deleted_at is null)
      order by p.id`, [new Date(now.getTime() - 30 * 86400_000), now])
    await reconcileCandidates(container, rows.filter(row => isStripeFamilyProvider(row.provider_id)), now, row => stripeForProvider(container, row.provider_id))
  } catch { container.resolve(ContainerRegistrationKeys.LOGGER).warn('tally refund sweep: web refunds unavailable') }
}
