import type { MedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { ContainerRegistrationKeys } from '@medusajs/framework/utils'
import { z } from '@medusajs/framework/zod'
import { TALLY_LEDGER_MODULE } from '../../../../modules/tally-ledger'
import type TallyLedgerModuleService from '../../../../modules/tally-ledger/service'
import { saleChannelId } from '../../../../workflows/tally-order-create/sale-region'

const id = z.string().min(1).max(255)
const payment = z.object({ orderId: id, clientOrderId: id, clientPaymentId: id }).strict()
const body = z.object({ payments: z.array(payment).min(1).max(50) }).strict()
type Recorded = {
  order_id: string; client_order_id: unknown; client_payment_id: string; capture_state: string; hold_released: boolean | null
}

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  const parsed = body.safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ code: 'invalid_payload', message: parsed.error.message })

  const pairs = new Map<string, { clientOrderId: string; clientPaymentId: string; orderId: string | null }>()
  for (const entry of parsed.data.payments) {
    const key = JSON.stringify([entry.clientOrderId, entry.clientPaymentId])
    const prior = pairs.get(key)
    if (!prior) pairs.set(key, entry)
    else if (prior.orderId !== entry.orderId) prior.orderId = null // Conflicting store ids cannot both match.
  }
  const options = req.scope.resolve<TallyLedgerModuleService>(TALLY_LEDGER_MODULE).getPluginOptions()
  const channel = await saleChannelId(req.scope.resolve(ContainerRegistrationKeys.QUERY), options)
  let rows: Recorded[] = []
  if (channel) {
    const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    const ids = [...pairs.values()].map(entry => entry.clientPaymentId).filter(id => !id.includes('\0'))
    rows = (await knex.raw<{ rows: Recorded[] }>(`
      select p.order_id, o.metadata->'tally_client_id' as client_order_id, p.client_payment_id, p.capture_state, p.hold_released
      from tally_terminal_payment p join "order" o on o.id = p.order_id
      where p.client_payment_id = any(?::text[]) and p.state = 'recorded' and o.sales_channel_id = ?
        and p.deleted_at is null and o.deleted_at is null`, [ids, channel])).rows
  }
  return res.json({ payments: [...pairs.values()].map(({ orderId, clientOrderId, clientPaymentId }) => {
    const row = rows.find(r => r.client_payment_id === clientPaymentId && r.order_id === orderId && r.client_order_id === clientOrderId)
    const ids = { clientOrderId, clientPaymentId }
    if (row?.capture_state === 'failed') return { ...ids, state: 'failed', holdReleased: row.hold_released === true }
    return { ...ids, state: row?.capture_state === 'captured' ? 'captured' : 'unknown' }
  }) })
}
