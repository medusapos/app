import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys } from '@medusajs/framework/utils'
import { parseCommandResult } from '../../modules/tally-ledger/command-result'
import { majorToMinor, minorToMajor } from '../tally-order-create/money'
import { loadRefundOrder, probe, recordedRefundsMinor, refundCreditLines, takeOrderLock, type RefundRow } from './execute'
import { otherTillRepayments } from './money-not-sent'
import { goodsReturned } from './goods-returned'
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
    const row: (RefundRow & { created_at: Date }) | undefined = await trx('tally_refund').where({ order_id: orderId, command_id: commandId }).forUpdate().first()
    if (row?.status !== 'needs_admin' || command?.type !== 'order.refund' || command.status !== 'needs_admin')
      throw new Error(`Command ${commandId} changed: it is not an order.refund parked needs_admin; nothing written`)
    const run = `tally-ledger-resolve ${commandId}`
    const refuse = (why: string, next: string) => new Error(`Refund ${row.id} can't be ended: ${why}. ${next} Nothing written.`)
    if (row.received_at) throw refuse('its goods are already recorded', `If the customer is still owed this refund, run ${run} resume: it pays. If Medusa already shows its money, run ${run} apply <medusaRefundId>.`)
    if (row.money_started_at || row.medusa_refund_id || row.medusa_refunds.some(part => part.startedAt || part.refundId))
      throw refuse('its money has started or been recorded', `Run ${run} resume. If Medusa shows its money, run ${run} apply <medusaRefundId>; if only Stripe does, run ${run} adopt-stripe <re_id> <who>.`)

    const own = await trx('return').where({ order_id: orderId }).where(found => found.where({ id: row.return_id })
      .orWhere(tagged => tagged.whereNull('deleted_at').whereRaw("metadata->>'tally_refund_id' = ?", [row.id])))
    for (const found of own) {
      const { back, total } = await unitsBack(trx, found.id, row.lines)
      if (back) throw refuse(`its own return ${found.id} brought back ${back} of its ${total} units`, back === total ? `Run ${run} resume: it pays, or ${run} receive: it only records the goods.`
        : found.deleted_at ? 'That return was deleted: leave this refund parked and settle the rest in Medusa Admin.'
        : `Receive the rest in Medusa Admin, then run ${run} resume. If nothing is missing, leave this refund parked and settle the rest in Medusa Admin.`)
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
      `If that is this refund's money, record it: ${row.lines.length ? `run ${run} receive, then ` : 'run '}${run} apply <medusaRefundId>. If it is not, run tally-refunds baseline ${orderId} <medusaRefundId> hand-made <reason>, then ${run} end again. If receive can't record the goods, leave this refund parked.`)

    const credits = await refundCreditLines(trx, row.id)
    const others = await trx('tally_refund').where({ order_id: orderId }).whereNot({ id: row.id })
    const creditAndTillMoney = [
      ...credits.map(credit => `Credit line ${credit.id} (${minorToMajor(majorToMinor(credit.amount, order.decimals), order.decimals)}) was added to this order`),
      ...otherTillRepayments(others, row.created_at.getTime()).map(other =>
        `Till refund ${other.id} (${minorToMajor(Number(other.total_minor) + Number(other.cash_rounding_minor ?? 0), order.decimals)}) is not a plain goods return`),
    ]
    const hits = order.tillId ? creditAndTillMoney : [...creditAndTillMoney, ...unrecorded]
    if (hits.length && !otherMoney) throw refuse(hits.join('; '),
      `If that money was for this refund and no return in Medusa holds its goods, leave this refund parked: once it is ended, the till could pay it again. Otherwise run ${run} end <who> other-money <reason>.`)

    const cancelled: string[] = []
    for (const found of own) if (!found.deleted_at && !found.canceled_at && found.status !== 'canceled') {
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
      ...cancelled.map(id => `Its own return ${id} was cancelled in Medusa.`), ...unrecorded.map(text => `${text}; this command left it as it is.`),
      ...creditAndTillMoney.map(text => `${text}.`),
      ...(unrecorded.length && (order.tillId || others.length) ? [`Until that money is recorded, the till refuses further refunds of this order: run tally-refunds baseline ${orderId} <medusaRefundId> hand-made <reason>.`] : []),
      row.lines.length ? 'If the customer was paid for it in another way, make a return of these goods with its refund in Medusa Admin before anyone refunds them again. A refund without a return does not stop the till from paying them again.'
        : 'If the customer was paid for it in another way, record that payment in Medusa Admin as a refund.'].join(' ')
  })
}
