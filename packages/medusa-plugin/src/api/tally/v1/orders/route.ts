import type { MedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { ContainerRegistrationKeys } from '@medusajs/framework/utils'
import type { StoreOrderPage } from '@tallyui/core' with { 'resolution-mode': 'import' }
import { TALLY_LEDGER_MODULE } from '../../../../modules/tally-ledger'
import type TallyLedgerModuleService from '../../../../modules/tally-ledger/service'
import { saleChannelId } from '../../../../workflows/tally-order-create/sale-region'
import { modifiedAfterMoneyIds, ORDER_FIELDS, ORDERS_SEARCH_MAX_ORDER_IDS, orderFilters, orderPage,
  parseOrderSearch, parseOrdersQuery, refundLinesById, refundRoundingsById, roundingOnlyByOrder, wordSearchOrderIds, type OrderRow } from './list'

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
  const db = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  let cashierOrderIds: string[] | undefined
  if (parsed.query.cashierId !== undefined) {
    const user = parsed.query.cashierId && await db('user').where('id', parsed.query.cashierId).whereNull('deleted_at').first('email')
    if (!user) return res.json({ orders: [], hasMore: false, total: 0 } satisfies StoreOrderPage)
    const [{ count }] = await db('user').whereNull('deleted_at').whereRaw('lower(email) = lower(?)', [user.email]).count('* as count')
    if (Number(count) !== 1) return res.json({ orders: [], hasMore: false, total: 0 } satisfies StoreOrderPage)
    const candidates = db('order').whereNull('deleted_at').where('is_draft_order', false)
    if (scope !== 'all') candidates.where('sales_channel_id', scope.salesChannelId)
    cashierOrderIds = await candidates.whereRaw("lower(metadata->>'tally_cashier_ref') = lower(?)", [user.email])
      .orderBy('created_at', 'desc').limit(ORDERS_SEARCH_MAX_ORDER_IDS).pluck('id')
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
    const { words, displayId } = parseOrderSearch(search)
    const ids = search.startsWith('#') && displayId !== undefined
      ? []
      : await wordSearchOrderIds(req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION), words, scope)
    if (ids.length || displayId !== undefined) {
      const searches = [orderFilters(parsed.query, scope, moneyIds)]
      if (/^\d+$/.test(search)) {
        const base = orderFilters({ ...parsed.query, search: undefined }, scope, moneyIds)
        if (base) searches.push({ ...base, q: search })
      }
      for (const filters of searches) {
        if (!filters) continue
        const matches = await query.graph({
          entity: 'order', fields: ['id'], filters,
          pagination: { take: ORDERS_SEARCH_MAX_ORDER_IDS, order: { created_at: 'DESC', id: 'DESC' } },
        })
        ids.push(...matches.data.map(order => order.id))
      }
      union = [...new Set(ids)]
    }
  }
  const filters = orderFilters(parsed.query, scope, moneyIds, union, cashierOrderIds)
  if (!filters) return res.json({ orders: [], hasMore: false, total: 0 } satisfies StoreOrderPage)
  const { page, perPage } = parsed.query
  const { data, metadata } = await query.graph({
    entity: 'order', fields: ORDER_FIELDS, filters,
    pagination: { skip: (page - 1) * perPage, take: perPage, order: { created_at: 'DESC', id: 'DESC' } },
  })
  const orders = data as unknown as OrderRow[]
  const refs = [...new Set(orders.flatMap(order => {
    const ref = order.metadata?.tally_cashier_ref
    return typeof ref === 'string' && ref ? [ref] : []
  }))]
  const { rows: users } = refs.length ? await db.raw<{ rows: { ref: string; id: string }[] }>(`
    select r.ref, min(u.id) as id from unnest(?::text[]) as r(ref)
    join "user" as u on lower(u.email) = lower(r.ref) and u.deleted_at is null
    group by r.ref having count(*) = 1
  `, [refs]) : { rows: [] }
  const cashierIds = new Map<string, string>(users.map(user => [user.ref, user.id]))
  const ids = orders.flatMap(order => order.payment_collections?.flatMap(collection => collection?.payments?.flatMap(payment =>
    payment?.refunds?.flatMap(refund => refund ? [refund.id] : []) ?? []) ?? []) ?? [])
  const rows = ids.length ? await req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)('tally_refund')
    .whereIn('medusa_refund_id', ids).whereNull('deleted_at').select('medusa_refund_id', 'lines', 'cash_rounding_minor') : []
  const unlinked = orders.length ? await req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)('tally_refund')
    .whereIn('order_id', orders.map(order => order.id)).whereNull('medusa_refund_id').whereNull('deleted_at')
    .select('id', 'order_id', 'status', 'lines', 'cash_rounding_minor', 'created_at', 'medusa_refund_id') : []
  return res.json(orderPage(orders, metadata?.count ?? 0, parsed.query,
    refundLinesById(rows), refundRoundingsById(rows), roundingOnlyByOrder(unlinked), cashierIds) satisfies StoreOrderPage)
}
