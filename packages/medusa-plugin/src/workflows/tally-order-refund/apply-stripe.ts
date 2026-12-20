import type { MedusaContainer } from '@medusajs/framework/types'
import { BigNumber, ContainerRegistrationKeys, generateEntityId, MathBN, Modules, trimZeros } from '@medusajs/framework/utils'
import { REFUND_COUNTED_STATUSES, refundWithinWindowOfRow, stripeRefundStatuses } from '../../modules/tally-terminal/refund-check'
import { currencyDecimals, majorToMinor, minorToMajor } from '../tally-order-create/money'
import { stripeFor } from '../tally-order-create/terminal-legs'
import { pendingCreditLineOn } from './credit-line-pending'
import { medusaSumMinor } from './price'

// @medusajs/core-flows registers this workflow but does not export it, so we run it by id.
// Registration depends on importing core-flows (via terminal-legs); credit-line-workflow.unit.spec.ts
// fails if a Medusa upgrade renames or drops it.
export const CREDIT_LINE_WORKFLOW_ID = 'create-order-refund-credit-lines'

export async function settleCreditLine(container: MedusaContainer, orderId: string, refundId: string, currencyCode: string): Promise<{ id: string; amountMinor: number }> {
  return container.resolve(ContainerRegistrationKeys.PG_CONNECTION).transaction(async trx => {
    const { rows: [lock] } = await trx.raw("select pg_try_advisory_xact_lock(hashtext('tally_refund'), hashtext(?)) as locked", [orderId])
    if (!lock.locked) throw new Error(`Order ${orderId} is busy with another refund`)
    const refund = trx('refund').where({ id: refundId }).whereNull('deleted_at'), metadata = (await refund.clone().first('metadata'))?.metadata
    const marker = metadata?.tally_credit_line
    if (!marker) throw new Error(`Refund ${refundId} has no tally_credit_line marker`)
    const amountMinor = majorToMinor(marker.amount, currencyDecimals(currencyCode))
    if (marker.status === 'done') return { id: marker.creditLineId as string, amountMinor }
    const lines = trx('order_credit_line').where({ order_id: orderId, reference: 'refund', reference_id: refundId }).whereNull('deleted_at')
      .where('version', trx('order').where({ id: orderId }).select('version')).select('id', 'amount')
    let found = await lines.clone()
    if (!found.length) {
      const order = await trx('order').where({ id: orderId }).first('status')
      if (order?.status === 'canceled') throw new Error(`Order ${orderId} is canceled; Medusa adds no credit line to a canceled order. It needs a manual correction; see the operator docs`)
      // A killed run leaves Medusa's change pending; only a change carrying this refund's id is ours to cancel.
      const changes = await trx('order_change').where({ order_id: orderId }).whereNull('deleted_at').whereIn('status', ['pending', 'requested']).select('id', 'change_type')
      if (changes.length === 1 && changes[0].change_type === 'credit_line') {
        const actions = await trx('order_change_action').where({ order_change_id: changes[0].id }).whereNull('deleted_at').select('action', 'reference', 'reference_id', 'amount')
        const [action] = actions
        if (actions.length === 1 && action.action === 'CREDIT_LINE_ADD' && action.reference === 'refund' && action.reference_id === refundId) {
          let actionMinor: number | undefined
          try { actionMinor = majorToMinor(action.amount, currencyDecimals(currencyCode)) } catch (error) { if (!(error instanceof RangeError)) throw error }
          if (actionMinor === amountMinor) await container.resolve(Modules.ORDER).cancelOrderChange(changes[0].id)
        }
      }
      if (await trx('order_change').where({ order_id: orderId }).whereNull('deleted_at').whereIn('status', ['pending', 'requested']).first('id'))
        throw new Error(`Order ${orderId} has an order change in progress; finish or cancel it`)
      await container.resolve(Modules.WORKFLOW_ENGINE).run(CREDIT_LINE_WORKFLOW_ID, { input: { order_id: orderId, amount: marker.amount, reference: 'refund', referenceId: refundId }, throwOnError: true })
      found = await lines
    }
    if (found.length !== 1 || majorToMinor(found[0].amount, currencyDecimals(currencyCode)) !== amountMinor) throw new Error(`Expected one credit line of ${marker.amount} for refund ${refundId}, found ${found.length}`)
    const id = found[0].id
    await refund.update({ metadata: { ...metadata, tally_credit_line: { status: 'done', amount: marker.amount, creditLineId: id } } })
    return { id, amountMinor }
  })
}

export async function applyStripe(container: MedusaContainer, stripeRefundId: string, now = new Date()): Promise<{
  orderId: string; paymentId: string; refundId: string; amountMinor: number; currencyCode: string
  creditLine?: { id: string; amountMinor: number }
}> {
  const refuse = (message: string): never => { throw new Error(`${message}; nothing written`) }
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const pending = await knex('refund as r')
    .whereNull('r.deleted_at').whereRaw("r.metadata->>'stripe_refund_id' = ? and r.metadata->'tally_credit_line'->>'status' = 'pending'", [stripeRefundId])
    .first('r.payment_id', 'r.id', 'r.amount')
  const pendingError = (error: unknown): never => {
    const cause = typeof (error as Error)?.message === 'string' ? (error as Error).message : JSON.stringify(error)
    throw new Error(`applied; credit line pending, run again: tally-refunds apply-stripe ${stripeRefundId}: ${cause}`)
  }
  if (pending) {
    const { payment_id: paymentId, id: refundId, amount } = pending
    const transactions = await knex('order_transaction').where({ reference: 'refund', reference_id: refundId }).whereNull('deleted_at').select('order_id', 'currency_code')
    if (transactions.length !== 1) pendingError(new Error(`Refund ${refundId} has ${transactions.length} live order transactions; it needs a manual correction; see the operator docs`))
    const { order_id: orderId, currency_code: currencyCode } = transactions[0]
    const creditLine = await settleCreditLine(container, orderId, refundId, currencyCode).catch(pendingError)
    return { orderId, paymentId, refundId, currencyCode, amountMinor: majorToMinor(amount, currencyDecimals(currencyCode)), creditLine }
  }
  const re = await Promise.resolve().then(() => stripeFor(container).retrieveRefund(stripeRefundId)).catch(() => null)
  if (!re || re.id !== stripeRefundId || !Number.isSafeInteger(re.amount) || re.amount <= 0 || typeof re.currency !== 'string'
    || typeof re.status !== 'string' || typeof re.payment_intent !== 'string') return refuse(`Stripe could not be read for refund ${stripeRefundId}`)
  if (re.status === 'pending' || re.status === 'requires_action') return refuse(`Stripe refund ${re.id} is still ${re.status}; run tally-refunds apply-stripe ${re.id} again after it succeeds`)
  if (re.status !== 'succeeded') return refuse(`Stripe refund ${re.id} is ${re.status}, not succeeded`)

  const pi = re.payment_intent
  const recorded = await knex('tally_terminal_payment as t').join('payment as p', 'p.payment_session_id', 't.payment_session_id')
    .where({ 't.payment_intent_id': pi, 't.state': 'recorded' }).whereNotNull('t.order_id').whereNull('t.deleted_at').whereNull('p.deleted_at').distinct('t.order_id', 'p.id')
  if (!recorded.length) return refuse(`PaymentIntent ${pi} is not a recorded till card payment`)
  if (recorded.length > 1) return refuse(`PaymentIntent ${pi} has more than one recorded till payment`)
  const { order_id: orderId, id: paymentId } = recorded[0], amountMinor = re.amount
  const { needsCredit, ...outcome } = await knex.transaction(async trx => {
    const { rows: [lock] } = await trx.raw("select pg_try_advisory_xact_lock(hashtext('tally_refund'), hashtext(?)) as locked", [orderId])
    if (!lock.locked) return refuse(`Order ${orderId} is busy with another refund; try again`)
    const payment = await trx('payment').where({ id: paymentId }).whereNull('deleted_at').forUpdate().first('currency_code', 'payment_collection_id')
    if (!payment) return refuse(`PaymentIntent ${pi} is not a recorded till card payment`)
    const link = await trx('order_payment_collection').where({ order_id: orderId, payment_collection_id: payment.payment_collection_id }).whereNull('deleted_at').first('order_id')
    if (!link) return refuse(`Payment ${paymentId} is not on order ${orderId}`)
    const currencyCode = payment.currency_code
    if (re.currency.toLowerCase() !== currencyCode.toLowerCase()) return refuse(`Stripe refund ${re.id} is in ${re.currency}, payment ${paymentId} in ${currencyCode}`)
    const refunds = trx('refund').where({ payment_id: paymentId }).whereNull('deleted_at')
    const prior = await refunds.clone().whereRaw("metadata->>'stripe_refund_id' = ?", [re.id]).first('id')
    if (prior) return refuse(`Stripe refund ${re.id} is already applied as ${prior.id}`)
    // The till may have sent this money without recording it. Older rows have no payment breakdown.
    const unrecorded = await trx('tally_refund').where({ order_id: orderId }).whereIn('status', ['in_progress', 'needs_admin'])
      .whereRaw("(medusa_refunds @> ?::jsonb or (medusa_refunds = '[]' and total_minor = ?))", [JSON.stringify([{ paymentId, refundId: null, totalMinor: amountMinor }]), amountMinor])
      .first('id', 'command_id')
    if (unrecorded) return refuse(`Refund ${unrecorded.id} of command ${unrecorded.command_id} has ${amountMinor} on payment ${paymentId} not recorded, and Stripe refund ${re.id} may be its money; settle that refund first, see the operator docs`)
    const stripe = await Promise.resolve().then(() => stripeRefundStatuses(stripeFor(container), pi)).catch(() => null)
    if (!stripe) return refuse(`Stripe could not be read for PaymentIntent ${pi}`)
    const decimals = currencyDecimals(currencyCode), amount = minorToMajor(amountMinor, decimals)
    const medusa = medusaSumMinor(decimals, (await refunds.select('raw_amount')).map(row => row.raw_amount.value))
    const captures = await trx('capture').where({ payment_id: paymentId }).whereNull('deleted_at').select('raw_amount')
    const captured = medusaSumMinor(decimals, captures.map(row => row.raw_amount.value))
    if (medusa + amountMinor > stripe.countedMinor || medusa + amountMinor > captured) {
      return refuse(`Stripe refund ${re.id} of ${amountMinor} does not fit: Medusa refunded ${medusa}, Stripe counted ${stripe.countedMinor}, captured ${captured}`)
    }
    const rows = await trx('refund').where({ payment_id: paymentId }).select('id', 'raw_amount', 'created_at', 'deleted_at', trx.raw("metadata->>'stripe_refund_id' as stripe_id"))
    const untagged = rows.filter(row => row.stripe_id === null && medusaSumMinor(decimals, [row.raw_amount.value]) === amountMinor)
    const listed = stripe.refunds.filter(refund => refund.amountMinor === amountMinor)
    if (listed.some(refund => typeof refund.id !== 'string')) return refuse(`Stripe could not be read for PaymentIntent ${pi}`)
    const nearby = untagged.filter(row => refundWithinWindowOfRow(re.created, row.created_at)).map(row => row.id).sort()
    if (nearby.length) return refuse(`Stripe refund ${re.id} of ${amountMinor} is within -60 s/+120 s of Medusa refund ${nearby.join(', ')} of the same amount and may be its own Stripe refund; this command cannot tell them apart. It needs a manual correction; see the operator docs`)
    const unapplied = listed.filter(refund => REFUND_COUNTED_STATUSES.includes(refund.status) && !rows.some(row => row.stripe_id === refund.id))
    const liveUntagged = untagged.filter(row => row.deleted_at === null)
    if (unapplied.length <= liveUntagged.length) return refuse(`Stripe shows ${unapplied.length} refunds of ${amountMinor} on PaymentIntent ${pi} not applied by this command, Medusa records ${liveUntagged.length}; Stripe refund ${re.id} may be one Medusa already recorded. It needs a manual correction; see the operator docs`)
    if (!unapplied.some(refund => refund.id === re.id)) return refuse(`Stripe refund ${re.id} is not among the Stripe refunds of ${amountMinor} on PaymentIntent ${pi} that Medusa has not recorded. It needs a manual correction; see the operator docs`)
    const order = await trx('order').where({ id: orderId }).forUpdate().first('version', 'metadata', 'status')
    const version = order.version
    const summary = await trx('order_summary').where({ order_id: orderId, version }).whereNull('deleted_at').forUpdate().first('id', 'totals')
    if (!summary) return refuse(`Order ${orderId} has no summary for version ${version}`)
    const totals = summary.totals, pending = totals.raw_pending_difference?.value ?? totals.pending_difference ?? 0
    const credit = MathBN.lt(pending, 0) ? MathBN.max(0, MathBN.add(amount, pending)) : amount
    const blocked = await pendingCreditLineOn(trx, orderId)
    if (blocked) return refuse(`Order ${orderId} has a credit line pending from Stripe refund ${blocked.stripe_refund_id}; run tally-refunds apply-stripe ${blocked.stripe_refund_id} again first`)
    const needsCredit = MathBN.gt(credit, 0)
    if (needsCredit && MathBN.gt(pending, 0)) return refuse(`Order ${orderId} is not fully paid (pending difference ${trimZeros(new BigNumber(pending).raw.value)}); apply-stripe adds a credit line only on a fully paid order. It needs a manual correction; see the operator docs`)
    if (needsCredit && order.status === 'canceled') return refuse(`Order ${orderId} is canceled; apply-stripe cannot add a credit line to it. It needs a manual correction; see the operator docs`)
    if (needsCredit && await trx('order_change').where({ order_id: orderId }).whereNull('deleted_at').whereIn('status', ['pending', 'requested']).first('id'))
      return refuse(`Order ${orderId} has an order change in progress; finish or cancel it, then run tally-refunds apply-stripe ${stripeRefundId} again`)

    const refundId = generateEntityId(undefined, 'ref'), reason = `Stripe refund ${re.id} applied by tally-refunds`
    const storedAmount = trimZeros(amount)
    await trx('refund').insert({ id: refundId, payment_id: paymentId, amount: storedAmount, raw_amount: { value: storedAmount, precision: 20 },
      note: reason, metadata: { stripe_refund_id: re.id, source: 'stripe_dashboard', ...(needsCredit && { tally_credit_line: { status: 'pending', amount: trimZeros(new BigNumber(credit).raw.value) } }) }, created_by: null, refund_reason_id: null })
    const collectionId = payment.payment_collection_id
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
      totals[`raw_${key}`] = { ...total.raw, value: trimZeros(total.raw.value) }
    }
    await trx('order_summary').where({ id: summary.id }).update({ totals })
    const at = now.toISOString(), metadata = order.metadata ?? {}
    ;(metadata.tally_refund_baselines ??= []).push({ refundId, amountMinor, at, reason, stripeRefundId })
    for (const note of metadata.tally_refund_mismatches ?? []) {
      if (note.paymentId === paymentId && !('resolved' in note)) Object.assign(note, { resolved: 'apply_stripe', resolvedAt: at })
    }
    await trx('order').where({ id: orderId }).update({ metadata })
    return { orderId, paymentId, refundId, amountMinor, currencyCode, needsCredit }
  })
  if (!needsCredit) return outcome
  const creditLine = await settleCreditLine(container, orderId, outcome.refundId, outcome.currencyCode).catch(pendingError)
  return { ...outcome, creditLine }
}
