import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys } from '@medusajs/framework/utils'
import { loadRefundOrder, probe, returnGoods, takeOrderLock, type RefundRow } from './execute'
import { unitsBack } from './workflow'

/**
 * Records a parked refund's returned goods in Medusa and stops (#1972): no money, no claim. Whatever happens, the refund's
 * row and command stay parked, because an operator may already have paid the customer by hand.
 */
export async function receiveRefundGoods(container: MedusaContainer, commandId: string): Promise<string> {
  const db = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  return db.transaction(async trx => {
    const initial = await trx('tally_refund').where({ command_id: commandId }).first('order_id')
    if (!initial) throw new Error(`Command ${commandId} has no parked refund; nothing written`)
    const orderId: string = initial.order_id
    if (!await takeOrderLock(trx, orderId)) throw new Error(`A refund of order ${orderId} is in progress; try again`)
    const row: RefundRow | undefined = await trx('tally_refund').where({ order_id: orderId, command_id: commandId }).first()
    const command = await trx('tally_command').where({ id: commandId }).first()
    if (row?.status !== 'needs_admin' || command?.type !== 'order.refund' || command.status !== 'needs_admin')
      throw new Error(`Command ${commandId} is not an order.refund parked needs_admin; nothing written`)
    if (row.received_at) throw new Error(`Refund ${row.id}'s goods are already recorded; nothing written`)
    if (!row.lines.length) throw new Error(`Refund ${row.id} has no goods; nothing written`)
    const order = await loadRefundOrder(container, orderId)
    if (!order) throw new Error(`Order ${orderId} of refund ${row.id} is missing; nothing written`)

    // Outside the transaction, like the goods steps' own writes: Medusa has changed by then, whatever happens to this connection.
    const explain = (fields: { step: string; message: string; reason?: string }) => db('tally_command').where({ id: commandId, status: 'needs_admin' })
      .update({ needs_admin_reason: { ...command.needs_admin_reason, ...fields }, updated_at: db.fn.now() })
    if (row.return_id) {
      const own = await db('return').where({ id: row.return_id }).first('status', 'canceled_at', 'deleted_at')
      // Let go of it exactly when it is missing, deleted or cancelled and none of the refund's units came back on it.
      if (!own || ((own.deleted_at || own.canceled_at || own.status === 'canceled') && !(await unitsBack(db, row.return_id, row.lines)).back)) {
        await probe(trx, orderId)
        await db('tally_refund').where({ id: row.id }).update({ return_id: null, updated_at: db.fn.now() })
        row.return_id = null
      }
    }
    const stopped = await returnGoods(container, { id: commandId, order, row, trx, continuing: true })
    if (stopped?.reason) {
      await explain({ step: stopped.step, message: stopped.message, reason: stopped.reason })
      return stopped.message
    }
    if (stopped) {
      if (stopped.refused && row.return_id) {
        await probe(trx, orderId)
        await db('tally_refund').where({ id: row.id }).update({ return_id: null, updated_at: db.fn.now() })
      }
      throw new Error(`Refund ${row.id}: Medusa did not record its goods: ${stopped.message}. This command moved no money; the refund stays parked. If an order edit is open, confirm or cancel it; if a return, claim or exchange was started and never finished, cancel it. ${stopped.refused ? 'Cancel an open return, claim or exchange of the same goods, do not receive it. ' : ''}Then run tally-ledger-resolve ${commandId} receive again`)
    }
    const message = `Goods recorded from return ${row.return_id} for refund ${row.id}. This command moved no money. If the customer is still owed this refund, run tally-ledger-resolve ${commandId} resume: it pays. If Medusa already shows this refund's money, run tally-ledger-resolve ${commandId} apply <medusaRefundId>. If the customer was already paid another way, run neither: leave this refund parked; a manager can end it on the till that made it.`
    await explain({ step: 'refund', message, ...(command.needs_admin_reason?.reason === 'goods_returned' && { reason: undefined }) })
    return message
  })
}
