import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys } from '@medusajs/framework/utils'
import type { RefundOrder, RefundRow } from './execute'
import { requestedReturnUnits } from './workflow'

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
