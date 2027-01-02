import { randomUUID } from 'node:crypto'
import type { MedusaContainer } from '@medusajs/framework/types'
import { BigNumber, ContainerRegistrationKeys, generateEntityId, MathBN, trimZeros } from '@medusajs/framework/utils'
import { refundWithinWindowOfRow, stripeRefundStatuses } from '../../modules/tally-terminal/refund-check'
import { refundIdempotencyKey } from '../../modules/tally-terminal/refund-event'
import { StripeTerminalError } from '../../modules/tally-terminal/stripe-terminal'
import { isStripeFamilyProvider } from '../../modules/tally-terminal/webhook-guard'
import { currencyDecimals, minorToMajor } from '../tally-order-create/money'
import { stripeFor, stripeForProvider } from '../tally-order-create/terminal-legs'
import { pendingCreditLineOn } from './credit-line-pending'
import { untracedCreditLine } from './credit-line-trace'
import type { MoneyEntry } from './money-plan'
import { medusaSumMinor } from './price'
import type { SplitEntry } from './split'

// Stripe keeps Events for 30 days. Allow one more day so a record that may just have expired still refuses.
const REFUND_RECORD_WINDOW_MS = 31 * 24 * 60 * 60 * 1000

export async function refundFailed(container: MedusaContainer, commandId: string, now = new Date()): Promise<{
  orderId: string; refundId: string; paymentId: string; amountMinor: number; correctionId: string | null
  unproven?: string[]
}> {
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const refuse = (message: string): never => { throw new Error(`${message}; nothing written`) }
  return knex.transaction(async trx => {
    const command = () => trx('tally_refund').where({ command_id: commandId }).first()
    const initial = await command()
    if (!initial) return refuse(`Refund command ${commandId} not found`)
    const orderId = initial.order_id
    const { rows: [lock] } = await trx.raw("select pg_try_advisory_xact_lock(hashtext('tally_refund'), hashtext(?)) as locked", [orderId])
    if (!lock.locked) return refuse(`Order ${orderId} is busy with another refund; try again`)
    const row = await command()
    if (row?.status !== 'applied' || !row.stripe_mismatch_at) return refuse(`Refund command ${commandId} is not an applied refund flagged for a Stripe mismatch`)
    const entries: MoneyEntry[] = row.medusa_refunds
    const active = entries.filter(entry => entry.refundId && !entry.failedAt)
    const cards = (await trx('payment as p').leftJoin('tally_terminal_payment as t', 'p.payment_session_id', 't.payment_session_id')
      .whereIn('p.id', entries.map(entry => entry.paymentId)).whereNull('t.deleted_at').where(query => query.whereNull('t.id').orWhere('t.state', 'recorded'))
      .select('p.id', 'p.provider_id', 't.id as terminal_id', 't.client_payment_id', 't.payment_intent_id')).filter(card => card.terminal_id !== null || isStripeFamilyProvider(card.provider_id))
    const candidates = active.flatMap(entry => cards.filter(card => card.id === entry.paymentId).map(card => ({ entry, card })))
    const prior = entries.find(entry => entry.failedAt)
    const web = candidates.length ? candidates.every(({ card }) => card.terminal_id === null) : cards.some(card => card.terminal_id === null && card.id === prior?.paymentId)
    const session = web ? null : await trx('tally_register_session').where({ id: row.session_id }).first('status')
    if (session?.status === 'open' || session?.status === 'counting') return refuse(`Session ${row.session_id} is still open; run tally-refunds refund-failed ${commandId} again after it closes`)
    if (!web && session?.status !== 'closed') return refuse(`Session ${row.session_id} is ${session?.status ?? 'missing'}`)
    const closure = web ? null : await trx('tally_register_closure').where({ session_id: row.session_id }).whereNull('deleted_at').forUpdate().first('id')
    if (!web && !closure) return refuse(`Session ${row.session_id} has no filed closure`)
    if (await untracedCreditLine(trx, orderId)) return refuse(`Order ${orderId} has a live credit line; this command cannot undo the refund without leaving the store credit behind. It needs a manual correction; see the operator docs`)

    if (!candidates.length && prior) return refuse(`Refund command ${commandId} already undone at ${prior.failedAt}`)
    if (candidates.length !== 1) return refuse(`Refund command ${commandId} has ${candidates.length} recorded till card entries; expected one`)
    const tenderKeys = web ? Object.keys(row.by_method) : []
    if (tenderKeys.length) return refuse(`Refund command ${commandId} moved till tender (${tenderKeys.join(', ')}) but its payment has no till card record; it needs a manual correction`)
    const [{ entry, card }] = candidates, { paymentId, totalMinor: amountMinor } = entry, refundId = entry.refundId!
    const methods = new Set(web ? [] : (row.refunds as SplitEntry[]).filter(part => part.paymentId === card.client_payment_id).map(part => part.method))
    if (!web && methods.size !== 1) return refuse(`Cannot identify one tender method for card ${card.client_payment_id}`)
    const payment = await trx('payment').where({ id: paymentId }).forUpdate().first()
    const pi = web ? payment.data?.id : card.payment_intent_id
    const client = web && (typeof pi !== 'string' || !pi) ? null : await Promise.resolve().then(() => web ? stripeForProvider(container, payment.provider_id) : stripeFor(container)).catch(() => null)
    const stripe = client && await stripeRefundStatuses(client, pi)
    if (!stripe || !client) return refuse(`Stripe could not be read for PaymentIntent ${pi}`)
    const sameAmount = stripe.refunds.filter(refund => refund.amountMinor === amountMinor)
    const failedRefunds = sameAmount.filter(refund => refund.status === 'failed' || refund.status === 'canceled'), failed = failedRefunds.length
    const { rows: [history] } = await trx.raw(`select count(*) as undone, coalesce(array_agg(entry->>'refundId'), '{}') as refund_ids from tally_refund cross join lateral jsonb_array_elements(medusa_refunds) as entry
      where entry @> ?::jsonb and entry->>'failedAt' is not null`, [JSON.stringify({ paymentId, totalMinor: amountMinor })])
    const refunds = await trx('refund').where({ payment_id: paymentId }).whereNull('deleted_at').select('id', 'raw_amount', 'created_at', 'metadata').orderBy('created_at').orderBy('id')
    const decimals = currencyDecimals(payment.currency_code), medusa = medusaSumMinor(decimals, refunds.map(refund => refund.raw_amount.value))
    const figures = `PaymentIntent ${pi}: ${failed} failed or canceled of ${amountMinor}, ${history.undone} already undone, Stripe counted ${stripe.countedMinor}, Medusa refunded ${medusa}`
    if (!failed) return refuse(`No failed refund of ${amountMinor}; ${figures}`)
    if (failed <= Number(history.undone)) return refuse(`No unused failed refund; ${figures}`)
    if (stripe.countedMinor > medusa - amountMinor) return refuse(`Stripe counted more than Medusa minus ${amountMinor}; ${figures}`)

    const target = refunds.find(refund => refund.id === refundId)
    if (!target) return refuse(`Refund ${refundId} is not live on payment ${paymentId}`)
    // A nearby failure may belong to another refund even when the amount matches.
    const stripeId = target.metadata?.stripe_refund_id
    if (stripeId != null) {
      const status = stripe.refunds.find(refund => refund.id === stripeId)?.status
      if (status !== 'failed' && status !== 'canceled') return refuse(`Medusa refund ${refundId} is Stripe refund ${stripeId}, which is ${status ?? `not listed on PaymentIntent ${pi}`}, not failed or canceled`)
    }
    const matches = failedRefunds.filter(refund => refundWithinWindowOfRow(refund.created, target.created_at))
    if (!matches.length) return refuse(`No failed refund of ${amountMinor} within -60 s/+120 s of Medusa refund ${refundId} created ${target.created_at.toISOString()}; ${figures}`)
    const live = [target, ...refunds.filter(refund => refund.id !== refundId && medusaSumMinor(decimals, [refund.raw_amount.value]) === amountMinor)]
    const deleted = await trx('refund').where({ payment_id: paymentId }).whereIn('id', history.refund_ids).whereNotNull('deleted_at').select('id', 'created_at')
    let cluster = [target], used: typeof deleted = [], failures = matches
    const limit = live.length + deleted.length + failedRefunds.length
    for (let pass = 0; pass < limit; pass++) {
      const size = cluster.length + used.length + failures.length
      cluster = live.filter(refund => failures.some(failure => refundWithinWindowOfRow(failure.created, refund.created_at)))
      used = deleted.filter(refund => failures.some(failure => refundWithinWindowOfRow(failure.created, refund.created_at)))
      const members = [...cluster, ...used]
      failures = failedRefunds.filter(failure => members.some(refund => refundWithinWindowOfRow(failure.created, refund.created_at)))
      if (cluster.length + used.length + failures.length === size) break
    }
    const unused = failures.length - used.length
    if (cluster.length + used.length > failures.length) {
      const members = cluster.map(refund => `${refund.id} (${refund.created_at.toISOString()})`).join(', ')
      const undone = used.length ? ` with already undone ${used.map(refund => `${refund.id} (${refund.created_at.toISOString()})`).join(', ')}` : ''
      return refuse(`Medusa refunds ${members}${undone} cannot be told apart by this command: ${cluster.length} live refunds of ${amountMinor} within -60 s/+120 s share ${unused} unused failed Stripe refunds; ${figures}`)
    }

    let unproven: string[] | undefined
    if (stripeId == null) {
      const own: typeof sameAmount = []
      const otherKeys = new Map<string, string>()
      let failedRead = false
      const events: Pick<typeof client, 'listRefundEvents'> = {
        async listRefundEvents(filters) {
          try {
            return await client.listRefundEvents(filters)
          } catch (error) {
            if (!(error instanceof StripeTerminalError && error.statusCode === 403)) failedRead = true
            throw error
          }
        },
      }
      for (const refund of sameAmount) {
        const key = await refundIdempotencyKey(events, refund)
        if (key === refundId) own.push(refund)
        else if (key !== null) otherKeys.set(refund.id, key)
      }
      const paid = own.find(refund => refund.status !== 'failed' && refund.status !== 'canceled')
      if (paid) return refuse(`Stripe links Medusa refund ${refundId} to Stripe refund ${paid.id}, which is ${paid.status}`)
      if (failedRead) return refuse(`Stripe's record of the refunds could not be read. Run the command again; ${figures}`)
      if (!own.length) {
        const unreadable = matches.filter(refund => !otherKeys.has(refund.id))
        if (!unreadable.length) {
          const others = matches.map(refund => `${refund.id} (request ${otherKeys.get(refund.id)})`).join(', ')
          return refuse(`Every failed Stripe refund near Medusa refund ${refundId} belongs to another refund: ${others}. Refund ${refundId} may have reached the customer. Check the Stripe Dashboard; ${figures}`)
        }
        if (unreadable.some(refund => now.getTime() - refund.created * 1000 < REFUND_RECORD_WINDOW_MS)) {
          return refuse(`Stripe's record of which refund is Medusa refund ${refundId} could not be read. Stripe keeps it for 30 days. Give the plugin's Stripe key read access to Events and run the command again. If the key already has that access, check the Stripe Dashboard; ${figures}`)
        }
        const explained = refunds.filter(refund => {
          const otherId = refund.metadata?.stripe_refund_id
          if (refund.id === refundId || otherId == null) return false
          const other = stripe.refunds.find(item => item.id === otherId)
          return !other || other.status === 'failed' || other.status === 'canceled'
        })
        const explainedMinor = medusaSumMinor(decimals, explained.map(refund => refund.raw_amount.value))
        if (stripe.countedMinor > medusa - explainedMinor - amountMinor) {
          return refuse(`Other tagged Medusa refunds explain ${explainedMinor} minor units of the difference. Refund ${refundId} may have reached the customer. Check the Stripe Dashboard; ${figures}`)
        }
        unproven = unreadable.map(refund => refund.id)
      }
    }

    const transactions = await trx('order_transaction').where({ order_id: orderId, reference: 'refund', reference_id: refundId }).whereNull('deleted_at').forUpdate().select('id', 'amount')
    if (!transactions.length) return refuse(`Refund ${refundId} has no live order transaction; it needs a manual correction; see the operator docs`)
    if (transactions.length > 1) return refuse(`Refund ${refundId} has ${transactions.length} live order transactions; it needs a manual correction; see the operator docs`)
    const amount = minorToMajor(amountMinor, decimals)
    if (!MathBN.eq(transactions[0].amount, `-${amount}`)) {
      return refuse(`Refund ${refundId}'s order transaction is ${transactions[0].amount}, not -${trimZeros(amount)}; it needs a manual correction; see the operator docs`)
    }
    const blocked = await pendingCreditLineOn(trx, orderId)
    if (blocked) return refuse(`Order ${orderId} has a credit line pending from Stripe refund ${blocked.stripe_refund_id}; run tally-refunds apply-stripe ${blocked.stripe_refund_id} again first`)
    if (!await trx('refund').where({ id: refundId, payment_id: paymentId }).whereNull('deleted_at').update({ deleted_at: trx.fn.now() })) return refuse(`Refund ${refundId} is not live on payment ${paymentId}`)
    const collectionId = payment.payment_collection_id
    const { rows: [sum] } = await trx.raw(`select coalesce(sum(r.amount), 0)::text as value from refund r join payment p on p.id = r.payment_id
      where p.payment_collection_id = ? and p.deleted_at is null and r.deleted_at is null`, [collectionId])
    const refundedAmount = trimZeros(sum.value)
    await trx('payment_collection').where({ id: collectionId }).update({ refunded_amount: refundedAmount, raw_refunded_amount: { value: refundedAmount, precision: 20 } })
    const order = await trx('order').where({ id: orderId }).forUpdate().first('version', 'metadata')
    const version = order.version
    await trx('order_transaction').where({ id: transactions[0].id }).update({ deleted_at: trx.fn.now() })
    const summary = await trx('order_summary').where({ order_id: orderId, version }).whereNull('deleted_at').forUpdate().first('id', 'totals')
    if (!summary) return refuse(`Order ${orderId} has no summary for version ${version}`)
    const totals = summary.totals
    for (const key of ['refunded_total', 'transaction_total', 'pending_difference']) {
      const op = key === 'transaction_total' ? MathBN.add : MathBN.sub
      const total = new BigNumber(op(totals[`raw_${key}`]?.value ?? totals[key], amount))
      totals[key] = total.toJSON()
      // @ts-ignore Medusa 2.25.9 measurement: type only
      totals[`raw_${key}`] = { ...total.raw, value: trimZeros(total.raw.value) }
    }
    await trx('order_summary').where({ id: summary.id }).update({ totals })
    entry.failedAt = now.toISOString()
    await trx('tally_refund').where({ id: row.id }).update({ medusa_refunds: JSON.stringify(entries) })
    const correctionId = web ? null : `refund_failed:${refundId}:${paymentId}`, closureId = closure?.id
    const corrections = trx('tally_register_closure_correction').where({ closure_id: closureId })
    if (!web && !await corrections.clone().where({ correction_id: correctionId }).first('id')) {
      const [{ sequence }] = await corrections.select(trx.raw('coalesce(max(sequence), 0) + 1 as sequence'))
      await trx('tally_register_closure_correction').insert({ id: `rcor_${randomUUID()}`, closure_id: closureId, sequence, correction_id: correctionId,
        type: 'late_refund', actor_id: 'system', actor_name: 'System', reason: `Card refund ${refundId} failed at Stripe; refund undone in Medusa`,
        figures: { expected_delta: { [[...methods][0]]: amountMinor }, refunds_delta: -amountMinor } })
    }
    for (const note of order.metadata?.tally_refund_mismatches ?? []) {
      if (note.paymentId === paymentId && !('resolved' in note)) Object.assign(note, { resolved: 'refund_failed', resolvedAt: entry.failedAt })
    }
    await trx('order').where({ id: orderId }).update({ metadata: order.metadata })
    return { orderId, refundId, paymentId, amountMinor, correctionId, ...(unproven && { unproven }) }
  })
}
