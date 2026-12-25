import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys } from '@medusajs/framework/utils'
import { loadRefundOrder, type RefundOrder, type RefundRow } from './execute'
import { cancelUnreceivedReturn, requestedReturnUnits } from './workflow'

// Node and database clocks can differ when a return is confirmed near the start of the refund.
const CLOCK_SKEW_MINUTES = 5

export async function goodsReturned(container: MedusaContainer, order: RefundOrder, row: RefundRow) {
  const db = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const { rows: outside }: { rows: { id: string; status: string; exchange_id: string | null; claim_id: string | null }[] } =
    await db.raw(`select r.id, r.status, r.exchange_id, r.claim_id
      from "return" r join "order" o on o.id = r.order_id join tally_refund f on f.id = ?
      where r.order_id = ? and r.deleted_at is null and r.canceled_at is null and r.status <> 'canceled'
        and r.id is distinct from f.return_id
        and not exists (select 1 from tally_refund tagged where tagged.id = r.metadata->>'tally_refund_id')
        and exists (select 1 from order_change c where c.return_id = r.id and c.deleted_at is null
          and c.change_type in ('return_request', 'exchange', 'claim') and c.status = 'confirmed'
          and (c.confirmed_at is null or c.confirmed_at >= f.created_at - ? * interval '1 minute'))
        and not exists (select 1 from jsonb_array_elements(o.metadata->'tally_refund_returns') note
          where note->>'refundId' = f.id and note->>'returnId' = r.id and note->>'goods' = 'other')
        and exists (select 1 from return_item i where i.return_id = r.id and i.deleted_at is null
          and i.item_id = any(?::text[]) group by i.item_id having sum(i.quantity) > coalesce((
            select sum((line->>'quantity')::numeric) from tally_refund other, jsonb_array_elements(other.lines) line
            where other.id <> f.id and other.return_id = r.id and line->>'orderLineId' = i.item_id
          ), 0))
      order by r.id`, [row.id, order.id, CLOCK_SKEW_MINUTES, row.lines.map(line => line.orderLineId)])
  const own = row.return_id ? (await requestedReturnUnits(container, [row.return_id])).get(row.return_id) : undefined
  const noRoom = row.lines.flatMap(({ orderLineId, quantity }) => {
    const line = order.lines.find(candidate => candidate.id === orderLineId)
    const left = line ? line.quantity - line.returnedQuantity + (own?.get(orderLineId) ?? 0) : 0
    return left < quantity ? [{ orderLineId, left: Math.max(0, left) }] : []
  })
  return { outside, noRoom }
}

export async function recordRefundReturn(container: MedusaContainer, commandId: string, returnId: string, goods: 'same' | 'other') {
  const db = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  return db.transaction(async trx => {
    const initial = await trx('tally_refund').where({ command_id: commandId }).first('order_id')
    if (!initial) throw new Error(`Command ${commandId} has no parked refund; nothing written`)
    const orderId = initial.order_id
    const { rows: [{ locked }] } = await trx.raw("select pg_try_advisory_xact_lock(hashtext('tally_refund'), hashtext(?)) as locked", [orderId])
    if (!locked) throw new Error(`A refund of order ${orderId} is in progress; try again`)
    const row: RefundRow | undefined = await trx('tally_refund').where({ order_id: orderId, command_id: commandId }).first()
    const command = await trx('tally_command').where({ id: commandId }).first()
    if (row?.status !== 'needs_admin' || command?.type !== 'order.refund' || command.status !== 'needs_admin')
      throw new Error(`Command ${commandId} is not an order.refund parked needs_admin; nothing written`)
    if (row.received_at) throw new Error(`Refund ${row.id}'s goods are already recorded; nothing written`)
    if (!row.lines.length) throw new Error(`Refund ${row.id} has no goods; nothing written`)
    if (row.money_started_at || row.medusa_refund_id || row.medusa_refunds.some(part => part.startedAt || part.refundId))
      throw new Error(`Refund ${row.id}'s money has started or been recorded; nothing written`)

    // A till row pointing at R began it unless its same-goods entry records taking it over from Admin.
    const { rows: [r] } = await trx.raw(`select r.status, r.exchange_id, r.claim_id from "return" r join "order" o on o.id = r.order_id
      where r.id = ? and r.order_id = ? and r.deleted_at is null and r.canceled_at is null and r.status <> 'canceled'
        and exists (select 1 from order_change c where c.return_id = r.id and c.deleted_at is null
          and c.change_type in ('return_request', 'exchange', 'claim') and c.status = 'confirmed')
        and not exists (select 1 from tally_refund f where f.id = r.metadata->>'tally_refund_id'
          or (f.return_id = r.id and not exists (select 1 from jsonb_array_elements(o.metadata->'tally_refund_returns') n
            where n->>'refundId' = f.id and n->>'returnId' = r.id and n->>'goods' = 'same')))`, [returnId, orderId])
    if (!r) throw new Error(`Return ${returnId} is not a live, confirmed Admin return of order ${orderId}; nothing written`)
    const resume = `tally-ledger-resolve ${commandId} resume`
    let next = `Run ${resume}.`
    let warning: string
    if (goods === 'same') {
      if (r.exchange_id || r.claim_id) throw new Error(`Return ${returnId} belongs to an exchange or claim; nothing written`)
      if (r.status !== 'received') throw new Error(`Receive return ${returnId} in Medusa first; nothing written`)
      const { rows: units } = await trx.raw(`select i.item_id, sum(i.received_quantity) - coalesce((
        select sum((line->>'quantity')::numeric) from tally_refund other, jsonb_array_elements(other.lines) line
        where other.return_id = ? and other.id <> ? and line->>'orderLineId' = i.item_id
      ), 0) as available from return_item i where i.return_id = ? and i.deleted_at is null group by i.item_id`, [returnId, row.id, returnId])
      for (const line of row.lines) {
        const available = units.find((item: { item_id: string }) => item.item_id === line.orderLineId)?.available
        if (Number(available ?? 0) < line.quantity) throw new Error(`Return ${returnId} has too few received units of ${line.orderLineId}; nothing written`)
      }
      const own = await trx('return').where({ order_id: orderId }).whereNull('deleted_at').whereNull('canceled_at')
        .whereIn('status', ['open', 'requested']).where(builder => builder.where({ id: row.return_id }).orWhereRaw("metadata->>'tally_refund_id' = ?", [row.id]))
      for (const prior of own) await cancelUnreceivedReturn(container, prior.id)
      await trx('tally_refund').where({ id: row.id }).update({ return_id: returnId, received_at: trx.fn.now(), updated_at: trx.fn.now() })
      next = `Run ${resume}, or tally-ledger-resolve ${commandId} apply <medusaRefundId> if Medusa already shows this refund's money.`
      warning = 'Before you resume, check that the customer was not already paid another way.'
    } else {
      const order = await loadRefundOrder(container, orderId)
      if (!order) throw new Error(`Order ${orderId} of refund ${row.id} is missing`)
      const { noRoom } = await goodsReturned(container, order, row)
      if (noRoom.length) throw new Error(`Order line ${noRoom[0].orderLineId} has ${noRoom[0].left} units left; this refund's units do not fit; nothing written`)
      const count = row.lines.reduce((sum, line) => sum + line.quantity, 0)
      warning = count === 1 ? 'Resume will return one more unit and pay for it. Use other only when the customer brought back a second unit.'
        : `Resume will return ${count} more units and pay for them. Use other only when the customer brought back ${count} other units.`
    }

    const note = { refundId: row.id, returnId, goods }
    await trx('order').where({ id: orderId }).whereRaw("not (coalesce(metadata->'tally_refund_returns', '[]'::jsonb) @> ?::jsonb)", [JSON.stringify([note])])
      .update({ metadata: trx.raw(`jsonb_set(coalesce(metadata, '{}'::jsonb), '{tally_refund_returns}',
        coalesce(metadata->'tally_refund_returns', '[]'::jsonb) || ?::jsonb)`, [JSON.stringify([{ ...note, at: new Date().toISOString() }])]) })
    const decision = goods === 'same' ? `Goods recorded from return ${returnId}` : `Return ${returnId} recorded as other goods`
    const report = `${decision} for refund ${row.id}. This command moved no money and no stock. ${next}`
    const reason = command.needs_admin_reason
    if (reason?.reason === 'goods_returned') await trx('tally_command').where({ id: commandId }).update({
      needs_admin_reason: { ...reason, ...(goods === 'same' && { step: 'refund' }), message: goods === 'same' ? report : next }, updated_at: trx.fn.now(),
    })
    return `${report} ${warning}`
  })
}
