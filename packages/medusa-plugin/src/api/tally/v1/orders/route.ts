import type { MedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { ContainerRegistrationKeys } from '@medusajs/framework/utils'
import type { StoreOrderPage } from '@tallyui/core' with { 'resolution-mode': 'import' }
import { TALLY_LEDGER_MODULE } from '../../../../modules/tally-ledger'
import type TallyLedgerModuleService from '../../../../modules/tally-ledger/service'
import { saleChannelId } from '../../../../workflows/tally-order-create/sale-region'
import { MODIFIED_AFTER_MAX_ORDER_IDS, modifiedAfterCapError, ORDER_FIELDS, orderFilters, orderPage, parseOrdersQuery, refundLinesById, refundRoundingsById, roundingOnlyByOrder, type OrderRow } from './list'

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
    const candidates = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)('order as ord')
      .whereNull('ord.deleted_at').where('ord.is_draft_order', false).where('ord.updated_at', '<', modifiedAfter)
    if (scope !== 'all') candidates.where('ord.sales_channel_id', scope.salesChannelId)
    if (dateRange?.before) candidates.where('ord.created_at', '<', dateRange.before)
    moneyIds = await candidates.whereRaw(`(exists (
      select 1 from order_payment_collection as link
      join payment as pay on pay.payment_collection_id = link.payment_collection_id and pay.deleted_at is null
      where link.order_id = ord.id and link.deleted_at is null and (
        (pay.captured_at >= :instant and pay.canceled_at is null) or pay.canceled_at >= :instant
        or exists (select 1 from refund where refund.payment_id = pay.id and refund.deleted_at is null
          and refund.created_at >= :instant)
      )
    ) or exists (
      select 1 from tally_refund as till where till.order_id = ord.id
      and (till.created_at >= :instant or till.updated_at >= :instant or till.deleted_at >= :instant)
    ))`, { instant: modifiedAfter }).limit(MODIFIED_AFTER_MAX_ORDER_IDS + 1).pluck('ord.id')
    const error = modifiedAfterCapError(moneyIds, MODIFIED_AFTER_MAX_ORDER_IDS)
    if (error) return res.status(400).json(error)
  }
  const filters = orderFilters(parsed.query, scope, moneyIds)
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
