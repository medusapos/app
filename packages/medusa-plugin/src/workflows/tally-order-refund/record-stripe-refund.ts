// Plan and record a Stripe refund in Medusa within the caller's transaction.
// Both callers hold the order refund lock while planning and writing.
import type { Knex } from '@medusajs/framework/mikro-orm/knex'
import { BigNumber, generateEntityId, MathBN, trimZeros } from '@medusajs/framework/utils'
import { currencyDecimals, minorToMajor } from '../tally-order-create/money'
import { pendingCreditLineOn } from './credit-line-pending'

export type StripeRefundPlan = {
  orderId: string; amountMinor: number; currencyCode: string; amount: string
  order: { version: number; metadata: Record<string, any> | null; status: string }
  summary: { id: string; totals: Record<string, any> }
  credit: string | ReturnType<typeof MathBN.max>
  needsCredit: boolean
}

export async function planStripeRefund(trx: Knex, input: {
  orderId: string; amountMinor: number; currencyCode: string
  command: { name: string; rerun: string }
  refuse: (message: string) => never
}): Promise<StripeRefundPlan> {
  const { orderId, amountMinor, currencyCode, command, refuse } = input
  const amount = minorToMajor(amountMinor, currencyDecimals(currencyCode))
  const order = await trx('order').where({ id: orderId }).forUpdate().first('version', 'metadata', 'status')
  const version = order.version
  const summary = await trx('order_summary').where({ order_id: orderId, version }).whereNull('deleted_at').forUpdate().first('id', 'totals')
  if (!summary) return refuse(`Order ${orderId} has no summary for version ${version}`)
  const totals = summary.totals, pending = totals.raw_pending_difference?.value ?? totals.pending_difference ?? 0
  const credit = MathBN.lt(pending, 0) ? MathBN.max(0, MathBN.add(amount, pending)) : amount
  const blocked = await pendingCreditLineOn(trx, orderId)
  if (blocked) return refuse(`Order ${orderId} has a credit line pending from Stripe refund ${blocked.stripe_refund_id}; run tally-refunds apply-stripe ${blocked.stripe_refund_id} again first`)
  const needsCredit = MathBN.gt(credit, 0)
  // @ts-ignore Medusa 2.25.9 measurement: type only
  if (needsCredit && MathBN.gt(pending, 0)) return refuse(`Order ${orderId} is not fully paid (pending difference ${trimZeros(new BigNumber(pending).raw.value)}); ${command.name} adds a credit line only on a fully paid order. It needs a manual correction; see the operator docs`)
  if (needsCredit && order.status === 'canceled') return refuse(`Order ${orderId} is canceled; ${command.name} cannot add a credit line to it. It needs a manual correction; see the operator docs`)
  if (needsCredit && await trx('order_change').where({ order_id: orderId }).whereNull('deleted_at').whereIn('status', ['pending', 'requested']).first('id'))
    return refuse(`Order ${orderId} has an order change in progress; finish or cancel it, then run ${command.rerun} again`)
  return { orderId, amountMinor, currencyCode, amount, order, summary, credit, needsCredit }
}

export async function writeStripeRefund(trx: Knex, plan: StripeRefundPlan, input: {
  paymentId: string; collectionId: string; stripeRefundId: string
  note: string; metadata: Record<string, unknown>
  // A baseline marks a refund as not the till's, so each caller must say whether to write one.
  baselineReason: string | null
  resolved: string
  now: Date
}): Promise<{ refundId: string; needsCredit: boolean }> {
  const { orderId, amountMinor, currencyCode, amount, order, summary, credit, needsCredit } = plan
  const { paymentId, collectionId, stripeRefundId, now } = input
  const version = order.version, totals = summary.totals
  const refundId = generateEntityId(undefined, 'ref')
  const storedAmount = trimZeros(amount)
  await trx('refund').insert({ id: refundId, payment_id: paymentId, amount: storedAmount, raw_amount: { value: storedAmount, precision: 20 },
    // @ts-ignore Medusa 2.25.9 measurement: type only
    note: input.note, metadata: { stripe_refund_id: stripeRefundId, ...input.metadata, ...(needsCredit && { tally_credit_line: { status: 'pending', amount: trimZeros(new BigNumber(credit).raw.value) } }) }, created_by: null, refund_reason_id: null })
  const { rows: [sum] } = await trx.raw(`select coalesce(sum(r.amount), 0)::text as value from refund r join payment p on p.id = r.payment_id
      where p.payment_collection_id = ? and p.deleted_at is null and r.deleted_at is null`, [collectionId])
  const refundedAmount = trimZeros(sum.value)
  await trx('payment_collection').where({ id: collectionId }).update({ refunded_amount: refundedAmount, raw_refunded_amount: { value: refundedAmount, precision: 20 } })
  await trx('order_transaction').insert({ id: generateEntityId(undefined, 'ordtrx'), order_id: orderId, version, amount: `-${storedAmount}`,
    raw_amount: { value: `-${storedAmount}`, precision: 20 }, currency_code: currencyCode, reference: 'refund', reference_id: refundId })
  for (const key of ['refunded_total', 'transaction_total', 'pending_difference']) {
    const op = key === 'transaction_total' ? MathBN.sub : MathBN.add
    const total = new BigNumber(op(totals[`raw_${key}`]?.value ?? totals[key], amount))
    totals[key] = total.toJSON()
    // @ts-ignore Medusa 2.25.9 measurement: type only
    totals[`raw_${key}`] = { ...total.raw, value: trimZeros(total.raw.value) }
  }
  await trx('order_summary').where({ id: summary.id }).update({ totals })
  const at = now.toISOString(), metadata = order.metadata ?? {}
  if (input.baselineReason !== null) (metadata.tally_refund_baselines ??= []).push({ refundId, amountMinor, at, reason: input.baselineReason, stripeRefundId })
  for (const note of metadata.tally_refund_mismatches ?? []) {
    if (note.paymentId === paymentId && !('resolved' in note)) Object.assign(note, { resolved: input.resolved, resolvedAt: at })
  }
  await trx('order').where({ id: orderId }).update({ metadata })
  return { refundId, needsCredit }
}
