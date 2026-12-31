import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys } from '@medusajs/framework/utils'
import { parseCommandResult } from '../../modules/tally-ledger/command-result'
import { majorToMinor, minorToMajor } from '../tally-order-create/money'
import { loadRefundOrder, probe, recordedRefundsMinor, refundCreditLines, takeOrderLock, type RefundRow } from './execute'
import { CLOCK_SKEW_MS, otherTillRepayments, plainReturn } from './money-not-sent'
import { goodsReturned, moneyStarted, ownReturns, REQUESTED_ONLY } from './goods-returned'
import { cancelUnreceivedReturn, unitsBack } from './workflow'

const TILL_MESSAGE = 'A manager ended this refund in the store. Nothing was paid or returned for it. If the customer is still owed money, start a new refund.'

/**
 * Ends a parked refund that moved nothing (#1985), so its units and money are free again. It pays nothing, receives nothing and
 * reads no provider: `runSteps` commits the start of the money before it calls one, so a refund without a start never reached it.
 */
export async function endRefund(container: MedusaContainer, commandId: string, who: string, reason: string, otherMoney = false): Promise<string> {
  const db = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  return db.transaction(async trx => {
    const initial = await trx('tally_refund').where({ command_id: commandId }).first('order_id')
    if (!initial) throw new Error(`Command ${commandId} has no parked refund; nothing written`)
    const orderId: string = initial.order_id
    if (!await takeOrderLock(trx, orderId)) throw new Error(`A refund of order ${orderId} is in progress; try again`)
    // A resume claims both rows before it asks for the order lock, so they stay locked until the end is written.
    const command = await trx('tally_command').where({ id: commandId }).forUpdate().first()
    const row: (RefundRow & { created_at: Date; adjustment_minor: string | number }) | undefined = await trx('tally_refund').where({ order_id: orderId, command_id: commandId }).forUpdate().first()
    if (row?.status !== 'needs_admin' || command?.type !== 'order.refund' || command.status !== 'needs_admin')
      throw new Error(`Command ${commandId} changed: it is not an order.refund parked needs_admin; nothing written`)
    const run = `tally-ledger-resolve ${commandId}`
    const refuse = (why: string, next: string) => new Error(`Refund ${row.id} can't be ended: ${why}. ${next} Nothing written.`)
    if (row.received_at) throw refuse('its goods are already recorded', `If the customer is still owed this refund, run ${run} resume: it pays. If Medusa already shows its money, run ${run} apply <medusaRefundId>.`)
    if (moneyStarted(row))
      throw refuse('its money has started or been recorded', `Run ${run} resume. If Medusa shows its money, run ${run} apply <medusaRefundId>; if only Stripe does, run ${run} adopt-stripe <re_id> <who>.`)

    const own = await trx('return').where({ order_id: orderId }).where(found => found.where({ id: row.return_id })
      .orWhere(tagged => tagged.whereNull('deleted_at').whereRaw("metadata->>'tally_refund_id' = ?", [row.id])))
    for (const found of own) {
      const { back, total } = await unitsBack(trx, found.id, row.lines)
      if (back) throw refuse(`its own return ${found.id} brought back ${back} of its ${total} units`, back === total ? `Run ${run} resume: it pays, or ${run} receive: it only records the goods.`
        : found.deleted_at ? 'That return was deleted: leave this refund parked and settle the rest in Medusa Admin.'
        : `Receive the rest in Medusa Admin, then run ${run} resume. If the rest does not come back, leave this refund parked and settle the rest in Medusa Admin.`)
    }

    const order = await loadRefundOrder(container, orderId)
    if (!order) throw new Error(`Order ${orderId} of refund ${row.id} is missing; nothing written`)
    // A return already marked `other` still explains money Medusa Admin paid for it.
    const outside = (await goodsReturned(container, order, row, true)).outside.filter(goods => !own.some(found => found.id === goods.id))
    const unrecorded: string[] = []
    for (const payment of order.payments) {
      const extraMinor = payment.refundedMinor - await recordedRefundsMinor(trx, order, payment.id)
      if (extraMinor > 0) unrecorded.push(`Medusa shows ${minorToMajor(extraMinor, order.decimals)} refunded on payment ${payment.id} that no till refund or baseline records`)
    }
    if (unrecorded.length && !outside.length) throw refuse(unrecorded.join('; '),
      `If that is this refund's money, in exactly its amount on that payment,${row.lines.length ? ' and its goods came back,' : ''} record it: ${row.lines.length ? `run ${run} receive, or run ${run} return <returnId> same when a return in Medusa already has them, then run ` : 'run '}${run} apply <medusaRefundId>. If it is not, run tally-refunds baseline ${orderId} <medusaRefundId> hand-made <reason>, then ${run} end <who> other-money <reason>. If it is this refund's money in another amount, ${row.lines.length ? 'its goods did not come back, or neither command can' : "or receive can't"} record the goods, leave this refund parked.`)

    const credits = await refundCreditLines(trx, row.id)
    const others = await trx('tally_refund').where({ order_id: orderId }).whereNot({ id: row.id })
    const { metadata } = await trx('order').where({ id: orderId }).first('metadata')
    const tillRepayments = otherTillRepayments(others, row.created_at.getTime())
    const refundIds = (other: RefundRow) => [other.medusa_refund_id, ...other.medusa_refunds.map(part => part.refundId)]
    const coveredIds = new Set([...others.filter(plainReturn), ...tillRepayments].flatMap(refundIds))
    const baselineIds = (metadata?.tally_refund_baselines ?? []).map((entry: { refundId: string }) => entry.refundId)
    const refunds = await trx('refund').whereIn('id', [...baselineIds, ...others.flatMap(refundIds)].filter(id => !coveredIds.has(id)))
      .whereNull('deleted_at').where('created_at', '>=', new Date(row.created_at.getTime() - CLOCK_SKEW_MS)).select('id', 'amount')
      .orderBy('created_at').orderBy('id')
    const recordedMoney = [
      ...credits.map(credit => `Credit line ${credit.id} (${minorToMajor(majorToMinor(credit.amount, order.decimals), order.decimals)}) was added to this order`),
      ...tillRepayments.map(other =>
        `Till refund ${other.id} (${minorToMajor(Number(other.total_minor) + Number(other.cash_rounding_minor ?? 0), order.decimals)}, ${other.status}) is not a plain goods return`),
      ...refunds.map(refund =>
        `Medusa refund ${refund.id} (${minorToMajor(majorToMinor(refund.amount, order.decimals), order.decimals)}) was recorded on this order after this refund began`),
    ]
    const hits = [...recordedMoney, ...unrecorded]
    const plain = plainReturn(row)
    const open = own.filter(found => !found.deleted_at && !found.canceled_at && found.status !== 'canceled').map(found => found.id)
    // Medusa put these units back into stock itself (#1987), so a return would add them a second time.
    const putBack = outside.filter(goods => goods.status === 'fulfillment'
      && !goods.notes?.some(note => note.returnId === goods.id && note.refundId === row.id && note.goods === 'other')).map(goods => goods.id)
    if (hits.length && !otherMoney) throw refuse(hits.join('; '), plain && putBack.length
      ? `If that money was for this refund, don't return units again that were part of cancelled fulfillment ${putBack.join(' and ')}: Medusa put them back into stock when it was cancelled. If all of this refund's units are part of another fulfillment that still stands, run ${putBack.map(id => `${run} return ${id} other`).join(' and ')}, then ${run} end <who> <reason> again. If not, the till could pay them again: leave this refund parked, or settle only this refund's units in Medusa Admin. Return those that are part of another fulfillment that still stands, without a refund, unless a return other than this refund's own${ownReturns(open)} already holds them (if Medusa refuses, cancel this refund's own return${ownReturns(open)} there first). ${REQUESTED_ONLY} Take the others off the order with an order edit, unless one already did. After an order edit, later refunds of this order may have to go through Medusa Admin too. Once that is done, or if the money was for something else, run ${run} end <who> other-money <reason>.`
      : plain ? `If that money was for this refund, make sure first that a return in Medusa other than this refund's own${ownReturns(open)} holds its goods, or the till could pay it again: if there is none, return them in Medusa Admin without a refund (if Medusa refuses, cancel this refund's own return${ownReturns(open)} there first), or leave this refund parked. ${REQUESTED_ONLY} Then, or if the money was for something else, run ${run} end <who> other-money <reason>.`
      : `If that money was for this refund, leave this refund parked: once it is ended, the till could pay it again. If it was for something else, run ${run} end <who> other-money <reason>.`)

    const cancelled: string[] = []
    for (const found of own) if (open.includes(found.id)) {
      await probe(trx, orderId)
      await cancelUnreceivedReturn(container, found.id).catch((error: Error) => {
        throw new Error(`Refund ${row.id} stays parked: Medusa did not cancel its return ${found.id}: ${error.message}`)
      })
      cancelled.push(found.id)
    }
    await probe(trx, orderId)
    const result = parseCommandResult({ id: commandId, status: 'rejected', released: true, error: { code: 'platform_error', message: TILL_MESSAGE,
      data: { platformCode: 'TALLY_ADMIN_REJECTED', platformMessage: TILL_MESSAGE, orderId } } })
    const audit = { ...command.needs_admin_reason, ended: { who, reason, at: new Date().toISOString(), refund: row, ...(hits.length ? { otherMoney: hits } : {}) } }
    const removed = await trx('tally_refund').where({ id: row.id, status: 'needs_admin' }).delete()
    const written = await trx('tally_command').where({ id: commandId, status: 'needs_admin' }).update({ status: 'rejected',
      result: JSON.stringify(result), needs_admin_reason: JSON.stringify(audit), updated_at: trx.fn.now() })
    if (removed !== 1 || written !== 1) throw new Error(`Command ${commandId} changed while ending refund ${row.id}; the refund was not ended`)
    return [`Refund ${row.id} (command ${commandId}) of order ${orderId} ended by ${who}: ${reason}.`, 'This command moved no money and no stock.',
      ...cancelled.map(id => `Its own return ${id} was cancelled in Medusa.`), ...recordedMoney.map(text => `${text}.`),
      ...unrecorded.map(text => `${text}; this command left it as it is.`),
      ...(unrecorded.length ? [`Until that money is recorded, the till may refuse further refunds of this order: run tally-refunds baseline ${orderId} <medusaRefundId> hand-made <reason>.`] : []),
      ...(row.lines.length ? [putBack.length
        ? `If the customer was already paid for these goods, settle only this refund's units in Medusa Admin before anyone refunds them again. Medusa put the units of cancelled fulfillment ${putBack.join(' and ')} back into stock when it was cancelled: don't return those, take this refund's units among them off the order with an order edit, unless one already did. Return those that are part of another fulfillment that still stands, without a refund, unless a return in Medusa already holds them. ${REQUESTED_ONLY}`
        : `If the customer was already paid for these goods and no return in Medusa holds them, return them in Medusa Admin without a refund before anyone refunds them again. ${REQUESTED_ONLY}`] : []),
      ...(plain ? [] : ["If the customer was already paid for its shipping or adjustment, don't refund that again."]),
      'A refund in Medusa Admin on a card payment sends the money again.'].join(' ')
  })
}
