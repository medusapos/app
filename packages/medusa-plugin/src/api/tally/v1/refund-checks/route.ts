import type { MedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { ContainerRegistrationKeys } from '@medusajs/framework/utils'
import { TALLY_LEDGER_MODULE } from '../../../../modules/tally-ledger'
import type TallyLedgerModuleService from '../../../../modules/tally-ledger/service'
import { currencyDecimals } from '../../../../workflows/tally-order-create/money'
import { saleChannelId } from '../../../../workflows/tally-order-create/sale-region'
import { medusaSumMinor } from '../../../../workflows/tally-order-refund/price'

type Entry = { paymentId: string; kind: 'stripe_more' | 'stripe_less' | 'match'; stripeMinor: number; medusaMinor: number; at: string }
type Order = { id: string; display_id: number; currency_code: string; entries: unknown[] }

/** Read-only rows for the till channel's open checks from the 15-minute refund sweep.
 * Stripe's figure is as of `checkedAt` and Medusa's is now. */
export async function GET(req: MedusaRequest, res: MedusaResponse) {
  const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)
  const options = req.scope.resolve<TallyLedgerModuleService>(TALLY_LEDGER_MODULE).getPluginOptions()
  const channelId = await saleChannelId(query, options)
  if (!channelId) return res.json({ checks: [] })

  const knex = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const { rows } = await knex.raw<{ rows: Order[] }>(`
    select id, display_id, currency_code, metadata->'tally_refund_mismatches' as entries
    from "order" where sales_channel_id = ? and deleted_at is null
      and jsonb_typeof(metadata->'tally_refund_mismatches') = 'array'`, [channelId])
  const candidates = rows.flatMap(order => {
    const latest = new Map<string, Entry>()
    for (const entry of order.entries) {
      if (entry && typeof entry === 'object' && 'paymentId' in entry && typeof entry.paymentId === 'string') {
        const { at, kind, stripeMinor, medusaMinor } = entry as Entry
        if (typeof at !== 'string' || (kind !== 'stripe_more' && kind !== 'stripe_less' && kind !== 'match')) continue
        if (!Number.isFinite(stripeMinor) || !Number.isFinite(medusaMinor)) continue
        latest.set(entry.paymentId, entry as Entry)
      }
    }
    return [...latest.values()].filter(entry => entry.kind === 'stripe_more' || entry.kind === 'stripe_less')
      .map(({ paymentId, kind, stripeMinor, medusaMinor, at }) => ({
        orderId: order.id, reference: String(order.display_id), paymentId, kind, stripeMinor, medusaMinor,
        currency: order.currency_code, checkedAt: at,
      }))
  })
  if (!candidates.length) return res.json({ checks: [] })

  const { data } = await query.graph({
    entity: 'payment', fields: ['id', 'currency_code', 'refunds.raw_amount'], filters: { id: candidates.map(row => row.paymentId), canceled_at: null },
  })
  const totals = new Map<string, number>()
  for (const payment of data) {
    const amounts = (payment.refunds ?? []).map(refund => (refund!.raw_amount as unknown as { value: string }).value)
    totals.set(payment.id, medusaSumMinor(currencyDecimals(payment.currency_code), amounts))
  }
  const checks = candidates.flatMap(row => {
    const medusaMinor = totals.get(row.paymentId)
    if (medusaMinor === undefined || medusaMinor === row.stripeMinor) return []
    return [{ ...row, medusaMinor, kind: row.stripeMinor > medusaMinor ? 'stripe_more' : 'stripe_less' }]
  })
    .sort((a, b) => b.checkedAt.localeCompare(a.checkedAt))
  return res.json({ checks })
}
