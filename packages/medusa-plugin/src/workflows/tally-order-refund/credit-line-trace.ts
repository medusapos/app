import type { Knex } from '@medusajs/framework/mikro-orm/knex'
import type { BigNumberInput } from '@medusajs/framework/types'
import { MathBN } from '@medusajs/framework/utils'
import type { MoneyEntry } from './money-plan'

export async function orderPendingDifference(db: Knex, orderId: string): Promise<BigNumberInput | null | undefined> {
  const { totals } = await db('order_summary').where({ order_id: orderId }).whereNull('deleted_at').orderBy('version', 'desc').first('totals')
  return totals.raw_pending_difference?.value ?? totals.pending_difference
}

export async function orderCredit(db: Knex, orderId: string): Promise<string> {
  const { rows } = await db.raw(`select coalesce(sum((c.raw_amount->>'value')::numeric), 0)::text as credit
    from order_credit_line c join "order" o on o.id = c.order_id and o.version = c.version
    where c.order_id = ? and c.deleted_at is null`, [orderId])
  return rows[0].credit
}

export function smallCreditMinor(creditMajor: string, decimals: number): ReturnType<typeof MathBN.convert> {
  const creditMinor = MathBN.mult(creditMajor, MathBN.exp(10, decimals))
  return MathBN.lte(MathBN.abs(creditMajor), 0.01) ? creditMinor : MathBN.convert(0)
}

/** What refunds on the order's payments still lack on the order, in major units: Medusa records the refund first and lowers the
 * balance in a second step, which can fail (#1994). Amounts are compared per refund, because the next refund on the same payment
 * books a missing one with its own amount. One booked too high never makes up for another. */
export async function unbookedRefunds(db: Knex, orderId: string): Promise<BigNumberInput> {
  const { rows } = await db.raw(`select coalesce(sum(greatest((r.raw_amount->>'value')::numeric + coalesce((
      select sum((t.raw_amount->>'value')::numeric) from order_transaction t
      where t.order_id = c.order_id and t.reference = 'refund' and t.reference_id = r.id and t.deleted_at is null), 0), 0)), 0)::text as missing
    from order_payment_collection c join payment p on p.payment_collection_id = c.payment_collection_id join refund r on r.payment_id = p.id
    where c.order_id = ? and c.deleted_at is null and p.deleted_at is null and r.deleted_at is null`, [orderId])
  return rows[0].missing
}

export function refundCreditLineAmount(pendingDifferenceAfter: BigNumberInput, refundAmount: BigNumberInput): ReturnType<typeof MathBN.convert> {
  const pendingBefore = MathBN.sub(pendingDifferenceAfter, refundAmount)
  return MathBN.lt(pendingBefore, 0) ? MathBN.max(0, MathBN.add(refundAmount, pendingBefore)) : MathBN.convert(refundAmount)
}

export async function untracedCreditLine(db: Knex, orderId: string): Promise<boolean> {
  const lines = await db('order_credit_line').where({ order_id: orderId }).whereNull('deleted_at')
    .select('metadata', 'reference', 'reference_id', 'amount')
  if (!lines.length) return false

  // Medusa copies each line into later versions, preserving its original change version.
  const groups = new Map<number, typeof lines>()
  for (const line of lines) {
    const version = Number(line.metadata?.created_in_version)
    if (!Number.isInteger(version) || version <= 0) return true
    const group = groups.get(version) ?? []
    group.push(line)
    groups.set(version, group)
  }

  const refunds = await db('tally_refund').where({ order_id: orderId }).select('medusa_refunds')
  const collectionIds = new Set(await db('order_payment_collection').where({ order_id: orderId }).whereNull('deleted_at')
    .pluck('payment_collection_id'))
  for (const [version, group] of groups) {
    const changes = await db('order_change').where({ order_id: orderId, version }).whereNull('deleted_at')
      .whereNotIn('status', ['canceled', 'declined']).select('id', 'change_type', 'status')
    // Fail safe: any second live change at this version (an update_order too) refuses.
    if (changes.length !== 1 || changes[0].change_type !== 'credit_line' || changes[0].status !== 'confirmed') return true
    const actions = await db('order_change_action').where({ order_change_id: changes[0].id }).whereNull('deleted_at')
      .select('action', 'reference', 'reference_id', 'amount')
    const [action] = actions
    if (actions.length !== 1 || action.action !== 'CREDIT_LINE_ADD' || action.reference !== 'payment_collection') return true
    if (group.some(line => line.reference !== 'payment_collection' || line.reference_id !== action.reference_id || !MathBN.eq(line.amount, action.amount))) return true

    // The last refund leg precedes the change. A previous undo may have soft-deleted it.
    const previous = { order_id: orderId, version: version - 1 }
    const tx = await db('order_transaction').where({ ...previous, reference: 'refund' })
      .orderBy('created_at', 'desc').orderBy('id', 'desc').first('reference_id', 'amount', 'deleted_at')
    if (!tx?.reference_id || !refunds.some(row => Array.isArray(row.medusa_refunds) && row.medusa_refunds.some(
      (entry: MoneyEntry) => entry?.refundId === tx.reference_id && (!tx.deleted_at || entry.failedAt)
    ))) return true
    const payment = await db('refund as r').join('payment as p', 'p.id', 'r.payment_id')
      .where({ 'r.id': tx.reference_id }).first('p.payment_collection_id')
    // Medusa books the line against the order's first payment collection.
    if (!payment || !collectionIds.has(action.reference_id) || !collectionIds.has(payment.payment_collection_id)) return true

    const summaries = await db('order_summary').where(previous).whereNull('deleted_at').select('totals')
    if (summaries.length !== 1) return true
    const { totals } = summaries[0]
    const pd = totals?.raw_pending_difference?.value ?? totals?.pending_difference
    if (pd == null || !MathBN.convert(pd).isFinite() || !MathBN.gt(action.amount, 0)) return true
    if (!MathBN.eq(action.amount, refundCreditLineAmount(pd, MathBN.mult(tx.amount, -1)))) return true
  }
  return false
}
