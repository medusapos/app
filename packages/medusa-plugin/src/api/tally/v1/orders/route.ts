import type { MedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { ContainerRegistrationKeys } from '@medusajs/framework/utils'
import type { StoreOrderPage } from '@tallyui/core' with { 'resolution-mode': 'import' }
import { TALLY_LEDGER_MODULE } from '../../../../modules/tally-ledger'
import type TallyLedgerModuleService from '../../../../modules/tally-ledger/service'
import { saleChannelId } from '../../../../workflows/tally-order-create/sale-region'
import { itemSearchOrderIds, modifiedAfterMoneyIds, ORDER_FIELDS, ORDERS_SEARCH_MAX_ORDER_IDS, orderFilters, orderPage,
  parseOrdersQuery, refundLinesById, refundRoundingsById, roundingOnlyByOrder, type OrderRow } from './list'

/** The till's channel orders (allChannels=true lists every channel), newest first, as TallyUI's StoreOrderPage (read-only). */
export async function GET(req: MedusaRequest, res: MedusaResponse) {
  const parsed = parseOrdersQuery(req.query)
  if (!parsed.ok) return res.status(400).json(parsed.error)
  const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)
  let scope: { salesChannelId: string } | 'all' = 'all'
  if (!parsed.query.allChannels) {
    const options = req.scope.resolve<TallyLedgerModuleService>(TALLY_LEDGER_MODULE).getPluginOptions()
    const channelId = await saleChannelId(query, options)
    if (!channelId) return res.json({ orders: [], hasMore: false, total: 0 } satisfies StoreOrderPage)
    scope = { salesChannelId: channelId }
  }
  const { modifiedAfter, dateRange } = parsed.query
  let moneyIds: string[] = []
  if (modifiedAfter) {
    const { ids, error } = await modifiedAfterMoneyIds(req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION), modifiedAfter, dateRange?.before, scope)
    if (error) return res.status(400).json(error)
    moneyIds = ids
  }
  const search = parsed.query.search?.trim()
  let union: string[] | undefined
  if (search) {
    const itemIds = await itemSearchOrderIds(req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION), search, scope)
    if (itemIds.length) {
      const own = orderFilters(parsed.query, scope, moneyIds)
      const matches = own ? await query.graph({
        entity: 'order', fields: ['id'], filters: own,
        pagination: { take: ORDERS_SEARCH_MAX_ORDER_IDS, order: { created_at: 'DESC', id: 'DESC' } },
      }) : null
      const ownIds = matches ? matches.data.map(order => order.id) : []
      union = [...new Set([...ownIds, ...itemIds])]
    }
  }
  const filters = orderFilters(parsed.query, scope, moneyIds, union)
  if (!filters) return res.json({ orders: [], hasMore: false, total: 0 } satisfies StoreOrderPage)
  const { page, perPage } = parsed.query
  const { data, metadata } = await query.graph({
    entity: 'order', fields: ORDER_FIELDS, filters,
    pagination: { skip: (page - 1) * perPage, take: perPage, order: { created_at: 'DESC', id: 'DESC' } },
  })
  const orders = data as unknown as OrderRow[]
  const ids = orders.flatMap(order => order.payment_collections?.flatMap(collection => collection?.payments?.flatMap(payment =>
    payment?.refunds?.flatMap(refund => refund ? [refund.id] : []) ?? []) ?? []) ?? [])
  const rows = ids.length ? await req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)('tally_refund')
    .whereIn('medusa_refund_id', ids).whereNull('deleted_at').select('medusa_refund_id', 'lines', 'cash_rounding_minor') : []
  const unlinked = orders.length ? await req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)('tally_refund')
    .whereIn('order_id', orders.map(order => order.id)).whereNull('medusa_refund_id').whereNull('deleted_at')
    .select('id', 'order_id', 'status', 'lines', 'cash_rounding_minor', 'created_at', 'medusa_refund_id') : []
  return res.json(orderPage(orders, metadata?.count ?? 0, parsed.query,
    refundLinesById(rows), refundRoundingsById(rows), roundingOnlyByOrder(unlinked)) satisfies StoreOrderPage)
}
