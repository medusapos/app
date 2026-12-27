import type { Knex } from '@medusajs/framework/mikro-orm/knex'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, MathBN } from '@medusajs/framework/utils'
import { parseCommandResult } from '../../modules/tally-ledger/command-result'
import { sessionTakesMoney } from '../../modules/tally-register/session-open'
import { REFUND_COUNTED_STATUSES, refundWithinWindowOfStart, stripeRefundStatuses } from '../../modules/tally-terminal/refund-check'
import { refundIdempotencyKey } from '../../modules/tally-terminal/refund-event'
import { isStripeFamilyProvider } from '../../modules/tally-terminal/webhook-guard'
import { currencyDecimals, minorToMajor } from '../tally-order-create/money'
import { stripeFor } from '../tally-order-create/terminal-legs'
import { settleCreditLine } from './apply-stripe'
import { loadRefundOrder, partialRefundMessage, refundResult, rowPlan, type RefundRow } from './execute'
import { medusaSumMinor } from './price'
import { planStripeRefund, writeStripeRefund } from './record-stripe-refund'

export async function adoptStripeRefund(container: MedusaContainer, input: {
  commandId: string; stripeRefundId: string; who: string; now?: Date
}): Promise<{
  orderId: string; paymentId: string; refundId: string; amountMinor: number; currencyCode: string
  partial: boolean; message?: string; creditLine?: { id: string; amountMinor: number }
}> {
  const { commandId, stripeRefundId, now = new Date() } = input, by = input.who?.trim()
  const refuse = (message: string): never => { throw new Error(`Command ${commandId}, Stripe refund ${stripeRefundId}: ${message}; nothing written`) }
  if (!by || by.length > 64 || /[\p{Cc}\u2028\u2029]/u.test(input.who))
    return refuse('Give your name in 1 to 64 characters without control characters or line breaks')
  const rerun = `tally-ledger-resolve ${commandId} adopt-stripe ${stripeRefundId} ${by}`
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const parked = async (db: Knex) => {
    const command = await db('tally_command').where({ id: commandId }).first('type', 'status')
    const row: RefundRow | undefined = await db('tally_refund').where({ command_id: commandId }).first()
    if (command?.type !== 'order.refund' || command.status !== 'needs_admin' || row?.status !== 'needs_admin')
      return refuse('This is not a parked order.refund; check the command with tally-refunds list')
    if (row.lines.length && !row.received_at) return refuse(`Refund ${row.id} has not been received, so the store never sent a refund to Stripe for it and there is nothing to adopt. A refund made only in Stripe can't be recorded yet; see payment_provider in the plugin's README`)
    const order = await loadRefundOrder(container, row.order_id)
    if (!order) return refuse(`Order ${row.order_id} of refund ${row.id} is missing; check Medusa Admin`)
    const plan = rowPlan(row, order), started = plan.filter(part => part.startedAt && !part.refundId)
    const cards = started.filter(part => order.payments.some(p => p.id === part.paymentId && p.terminalClientPaymentId))
    if (!cards.length) {
      const web = started.find(part => order.payments.some(p => p.id === part.paymentId && isStripeFamilyProvider(p.providerId)))
      if (web) return refuse(`The till cannot settle a web order's card refund yet (payment ${web.paymentId}); see medusapos/app#1491`)
      return refuse(`Refund ${row.id} has no started, unrecorded till card entry; check the order in Medusa Admin`)
    }
    return { row, order, plan, cards }
  }
  const initial = await parked(knex), { order_id: orderId, session_id: sessionId } = initial.row
  const stripe = await Promise.resolve().then(() => stripeFor(container)).catch(() => null)
  const re = await stripe?.retrieveRefund(stripeRefundId).catch(() => null)
  if (!stripe || !re || re.id !== stripeRefundId || !Number.isSafeInteger(re.amount) || re.amount <= 0 || !Number.isSafeInteger(re.created)
    || typeof re.currency !== 'string' || typeof re.status !== 'string' || typeof re.payment_intent !== 'string')
    return refuse('Stripe could not be read; check the refund id and try again')
  if (re.status === 'pending' || re.status === 'requires_action') return refuse(`Still ${re.status}; run ${rerun} again after it succeeds`)
  if (re.status !== 'succeeded') return refuse(`The refund is ${re.status}, not succeeded; check the Stripe Dashboard`)

  const pi = re.payment_intent, amountMinor = re.amount
  const recorded = await knex('tally_terminal_payment as t').join('payment as p', 'p.payment_session_id', 't.payment_session_id')
    .where({ 't.payment_intent_id': pi, 't.state': 'recorded' }).whereNotNull('t.order_id').whereNull('t.deleted_at').whereNull('p.deleted_at')
    .distinct('t.order_id', 'p.id', 'p.currency_code')
  if (recorded.length !== 1 || recorded[0].order_id !== orderId)
    return refuse(`PaymentIntent ${pi} must have exactly one recorded till payment on order ${orderId}; check the PaymentIntent`)
  const { id: paymentId, currency_code: currencyCode } = recorded[0]
  const match = ({ row, cards }: typeof initial) => {
    const entry = cards.find(part => part.paymentId === paymentId)
    if (!entry) return refuse(`Payment ${paymentId} of ${pi} does not match refund ${row.id}; check the Stripe refund id`)
    if (entry.totalMinor !== amountMinor) return refuse(`Stripe shows ${amountMinor}, refund ${row.id} has ${entry.totalMinor} on payment ${paymentId}; check the Stripe refund id`)
    if (re.currency.toLowerCase() !== currencyCode.toLowerCase())
      return refuse(`Stripe shows ${re.currency}, payment ${paymentId} is in ${currencyCode}; check the Stripe refund id`)
    if (!refundWithinWindowOfStart(re.created, entry.startedAt!)) return refuse(`Created outside -60 s/+5 min of refund ${row.id} starting at ${entry.startedAt}; check the Stripe refund id`)
    return entry
  }
  match(initial)
  const counted = async () => {
    const list = await stripeRefundStatuses(stripe, pi)
    if (!list || list.refunds.some(refund => !refund.id || typeof refund.id !== 'string'))
      return refuse(`Stripe could not be read for PaymentIntent ${pi}; try again`)
    return { total: list.countedMinor, refunds: list.refunds.filter(refund => REFUND_COUNTED_STATUSES.includes(refund.status)) }
  }
  const keys = new Map<string, string | null>()
  for (const refund of (await counted()).refunds) keys.set(refund.id, await refundIdempotencyKey(stripe, refund))

  const { needsCredit, ...outcome } = await knex.transaction(async trx => {
    const { rows: [lock] } = await trx.raw("select pg_try_advisory_xact_lock(hashtext('tally_refund'), hashtext(?)) as locked", [orderId])
    if (!lock.locked) return refuse(`Order ${orderId} is busy with another refund; try again`)
    const { rows: [session] } = await trx.raw(`select id, register_id, status from tally_register_session where id = coalesce(
      (select id from tally_register_session where id = ?), (select session_id from tally_register_session_alias where id = ?)) for update`,
    [sessionId, sessionId])
    if (!await sessionTakesMoney(session, async (sql, params) => (await trx.raw(sql, params)).rows))
      return refuse(`Session ${sessionId} cannot take money. Run tally-ledger-resolve ${commandId} move. The move is kept although resume stops because Stripe and Medusa still differ. Then run ${rerun} again`)
    const fresh = await parked(trx), { row, order, plan } = fresh
    if (row.id !== initial.row.id || row.order_id !== orderId || row.session_id !== sessionId)
      return refuse(`Refund ${initial.row.id} changed while resolving; try again`)
    const entry = match(fresh)
    const payment = await trx('payment').where({ id: paymentId }).whereNull('deleted_at').forUpdate().first('currency_code', 'payment_collection_id')
    if (!payment || payment.currency_code !== currencyCode) return refuse(`Payment ${paymentId} changed; try again`)
    const link = await trx('order_payment_collection').where({ order_id: orderId, payment_collection_id: payment.payment_collection_id }).whereNull('deleted_at').first('order_id')
    if (!link) return refuse(`Payment ${paymentId} is not on order ${orderId}; check Medusa Admin`)
    const { total, refunds } = await counted()
    const changed = refunds.find(refund => !keys.has(refund.id))
    if (changed) return refuse(`Refunds on PaymentIntent ${pi} changed (${changed.id}); try again`)
    if (!refunds.some(r => r.id === re.id && r.status === 'succeeded' && r.amountMinor === amountMinor && r.created === re.created))
      return refuse(`No longer listed as succeeded on PaymentIntent ${pi}; check the Stripe Dashboard`)

    const prior = await trx('refund').whereRaw("metadata->>'stripe_refund_id' = ?", [re.id]).first('id')
    if (prior) return refuse(`Already recorded as Medusa refund ${prior.id}; check Medusa Admin`)
    const idempotencyKey = keys.get(re.id)
    if (!idempotencyKey) return refuse('Stripe cannot prove the idempotency key. The refund may be more than 30 days old, the event missing or the API key without read access to Events. Check Stripe Events and access')
    if (!/^ref_.+/.test(idempotencyKey)) return refuse(`Medusa did not make this refund; use tally-refunds apply-stripe ${re.id}`)
    const existing = await trx('refund').where({ id: idempotencyKey }).first('deleted_at')
    if (existing?.deleted_at) return refuse(`Medusa refund ${idempotencyKey} was deleted; it needs a manual correction`)
    if (existing) return refuse(`Medusa records ${idempotencyKey} or its first call is still running; use tally-ledger-resolve ${commandId} apply ${idempotencyKey}`)
    const others: RefundRow[] = await trx('tally_refund').where({ order_id: orderId }).whereIn('status', ['in_progress', 'needs_admin']).whereNot({ id: row.id })
    const other = others.find(candidate => rowPlan(candidate, order).some(part => part.paymentId === paymentId && !part.refundId &&
      part.totalMinor === amountMinor && part.startedAt && refundWithinWindowOfStart(re.created, part.startedAt)))
    if (other) return refuse(`Refund ${other.id} of command ${other.command_id} could also have sent ${amountMinor} on payment ${paymentId}; check both refunds manually`)

    // Once a charge is fully refunded Stripe answers "already refunded". Medusa's provider takes that for success,
    // leaving an Admin refund with a Medusa row that moved no money. Every live refund needs its own Stripe refund.
    const live = await trx('refund').where({ payment_id: paymentId }).whereNull('deleted_at').select('id', 'raw_amount', 'metadata')
    const decimals = currencyDecimals(currencyCode), used = new Set<string>()
    for (const refund of live) {
      const amount = medusaSumMinor(decimals, [refund.raw_amount.value])
      const paid = refunds.find(r => !used.has(r.id) && r.amountMinor === amount &&
        (refund.metadata?.stripe_refund_id === r.id || keys.get(r.id) === refund.id))
      if (!paid) {
        if (refunds.some(r => r.amountMinor === amount && !keys.get(r.id) && now.getTime() - r.created * 1000 > 30 * 86400_000))
          return refuse(`On ${paymentId}, this payment has an older refund that Stripe no longer proves (more than 30 days); check ${refund.id} manually`)
        if (amount === amountMinor) return refuse(`Medusa refund ${refund.id} may be this refund's own record; use tally-ledger-resolve ${commandId} apply ${refund.id}`)
        return refuse(`Medusa refund ${refund.id} has no matching Stripe refund on payment ${paymentId}; correct it manually`)
      }
      used.add(paid.id)
    }
    const transactions = await trx('order_transaction').where({ reference: 'refund' }).whereNull('deleted_at')
      .whereIn('reference_id', live.map(refund => refund.id)).select('order_id', 'reference_id', 'amount')
    for (const refund of live) {
      const rows = transactions.filter(t => t.reference_id === refund.id)
      if (rows.length !== 1 || rows[0].order_id !== orderId || !MathBN.lt(rows[0].amount, 0) ||
        !MathBN.eq(rows[0].amount, MathBN.mult(-1, refund.raw_amount.value)))
        return refuse(`Medusa refund ${refund.id} needs exactly one negative transaction of its amount on order ${orderId}; correct it manually`)
    }
    const left = refunds.filter(r => r.amountMinor === amountMinor && !used.has(r.id))
    const unknown = left.find(r => !keys.get(r.id))
    if (unknown) return refuse(`Stripe refund ${unknown.id} on ${pi} has no readable key; check Stripe Events`)
    const outside = left.find(r => !keys.get(r.id)!.startsWith('ref_'))
    if (outside) return refuse(`Another refund of ${amountMinor} on ${pi} was made outside Medusa; run tally-refunds apply-stripe ${outside.id} first`)
    if (left.length !== 1 || left[0].id !== re.id)
      return refuse(`Cannot distinguish the unrecorded refunds of ${amountMinor} on ${pi}: ${left.map(r => r.id).join(', ')}; check them manually`)
    const medusa = medusaSumMinor(decimals, live.map(refund => refund.raw_amount.value))
    const captures = await trx('capture').where({ payment_id: paymentId }).whereNull('deleted_at').select('raw_amount')
    const captured = medusaSumMinor(decimals, captures.map(capture => capture.raw_amount.value))
    if (medusa + amountMinor > total || medusa + amountMinor > captured)
      return refuse(`Refund of ${amountMinor} does not fit payment ${paymentId}: Medusa refunded ${medusa}, Stripe counted ${total}, captured ${captured}; check both records`)

    const recording = await planStripeRefund(trx, {
      orderId, amountMinor, currencyCode, refuse, command: { name: 'adopt-stripe', rerun }
    })
    const logger = container.resolve(ContainerRegistrationKeys.LOGGER), amount = `${minorToMajor(amountMinor, decimals)} ${currencyCode}`
    logger.info(`Stripe refund ${re.id}, ${amount}, created ${new Date(re.created * 1000).toISOString()}, idempotency key ${idempotencyKey}`)
    logger.info(`Parked command ${commandId}, refund ${row.id}, payment ${paymentId}, ${amount}, startedAt ${entry.startedAt}`)
    const at = now.toISOString(), reason = row.reason
    const note = [reason, `Recorded from Stripe refund ${re.id} by ${by} on ${at.slice(0, 10)}`].filter(Boolean).join('\n')
    const { refundId, needsCredit } = await writeStripeRefund(trx, recording, {
      paymentId, collectionId: payment.payment_collection_id, stripeRefundId, note, baselineReason: null, resolved: 'adopt_stripe', now,
      metadata: { source: 'till_adopted', tally_adopted: { commandId, tallyRefundId: row.id, by, at, idempotencyKey, reason } }
    })
    entry.refundId = refundId
    const partial = plan.some(part => !part.refundId)
    const rows = await trx('tally_refund').where({ id: row.id, status: 'needs_admin' }).update({
      medusa_refunds: JSON.stringify(plan), updated_at: trx.fn.now(),
      ...(partial ? {} : { status: 'applied', medusa_refund_id: plan[plan.length - 1].refundId })
    })
    if (rows !== 1) return refuse(`Refund ${row.id} changed while resolving; try again`)
    const message = partial ? partialRefundMessage(commandId, order, plan) : undefined
    const commands = await trx('tally_command').where({ id: commandId, status: 'needs_admin' }).update(message ? {
      needs_admin_reason: trx.raw("jsonb_set(needs_admin_reason, '{message}', to_jsonb(?::text))", [message]), updated_at: trx.fn.now()
    } : {
      status: 'applied', result: JSON.stringify(parseCommandResult(refundResult(commandId, row))), needs_admin_reason: null, updated_at: trx.fn.now()
    })
    if (commands !== 1) return refuse('The command changed while resolving; try again')
    return { orderId, paymentId, refundId, amountMinor, currencyCode, partial, needsCredit, ...(message && { message }) }
  })
  if (!needsCredit) return outcome
  const creditLine = await settleCreditLine(container, orderId, outcome.refundId, currencyCode).catch(error => {
    const pending = `Medusa refund ${outcome.refundId} is recorded; credit line pending, run tally-refunds apply-stripe ${stripeRefundId}: ${error.message}`
    if (outcome.partial) throw new Error(`${pending}${pending.endsWith('.') ? '' : '.'} The refund is still parked. Read this before you run resume: ${outcome.message}`)
    throw new Error(pending)
  })
  return { ...outcome, creditLine }
}
