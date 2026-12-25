import type {
  ListOrdersQuery, OrderFilterField, PaymentMethodKind, StoreOrder, StoreOrderCharge, StoreOrderLine, StoreOrderPage, StoreOrderPayment, StoreOrderRefund, StoreOrderRefundLine,
} from '@tallyui/core' with { 'resolution-mode': 'import' }
import { MathBN } from '@medusajs/framework/utils'
import type { Knex } from '@medusajs/framework/mikro-orm/knex'
import { currencyDecimals, majorToMinor } from '../../../../workflows/tally-order-create/money'
import { asSoldSplit, returnedQuantity, type SoldItem } from '../../../../workflows/tally-order-refund/as-sold'
import { storedCashRoundings } from '../../../../workflows/tally-order-refund/cash-rounding'

export const ORDERS_DEFAULT_PER_PAGE = 25
// Core's ListOrdersQuery caps perPage at 100; it also bounds one query.graph read of whole orders with their relations.
export const ORDERS_MAX_PER_PAGE = 100
// connector-medusa sends at most 100 per call (REFUND_LINES_IDS_MAX); this bounds one query.graph id filter.
export const ORDERS_MAX_IDS = 100
// Each id becomes one $in bind; keep the plan manageable and well below Postgres's 65535-bind limit.
export const MODIFIED_AFTER_MAX_ORDER_IDS = 5000
// One search keeps the newest matches up to this limit for each set of ids in the union.
export const ORDERS_SEARCH_MAX_ORDER_IDS = 5000
// display_id is a Postgres integer. Larger numbers can still match other fields.
const MAX_DISPLAY_ID = 2147483647

export type OrdersQuery = ListOrdersQuery & { page: number; perPage: number; allChannels: boolean; ids?: string[] }
export type OrdersQueryError =
  | { code: 'unsupported_order_filter'; fields: OrderFilterField[] }
  | { code: 'invalid_query'; message: string }

const PARAMS = ['page', 'perPage', 'search', 'status', 'customerId', 'cashierId', 'registerId', 'after', 'before', 'modifiedAfter', 'allChannels', 'ids']
// Core's ORDER_FILTER_FIELDS order (the plugin imports core as types only); this route has no payment-method,
// store or created-via filter.
const UNSUPPORTED: readonly OrderFilterField[] = ['paymentMethod', 'storeId', 'createdVia']
// Core's assertOrderDateRange rule, kept here because the plugin imports core as types only.
const UTC_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z$/

function wholeNumber(value: unknown): number | undefined {
  return typeof value === 'string' && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : undefined
}

export function parseOrdersQuery(raw: Record<string, unknown>): { ok: true; query: OrdersQuery } | { ok: false; error: OrdersQueryError } {
  const fields = UNSUPPORTED.filter(field => raw[field] !== undefined)
  if (fields.length) return { ok: false, error: { code: 'unsupported_order_filter', fields } }
  const invalid = (message: string) => ({ ok: false as const, error: { code: 'invalid_query' as const, message } })
  const unknown = Object.keys(raw).filter(key => !PARAMS.includes(key))
  if (unknown.length) return invalid(`unknown parameters: ${unknown.join(', ')}`)
  // A repeated or bracketed parameter arrives as an array or object, never as a filter.
  const notString = PARAMS.filter(key => raw[key] !== undefined && typeof raw[key] !== 'string')
  if (notString.length) return invalid(`expected one string value for: ${notString.join(', ')}`)
  if (raw.allChannels !== undefined && raw.allChannels !== 'true' && raw.allChannels !== 'false') {
    return invalid('allChannels must be true or false')
  }
  const query: OrdersQuery = { page: 1, perPage: ORDERS_DEFAULT_PER_PAGE, allChannels: raw.allChannels === 'true' }
  if (typeof raw.ids === 'string') {
    const ids = raw.ids.split(',')
    if (ids.includes('') || ids.length > ORDERS_MAX_IDS) return invalid('ids must be 1 to 100 comma-separated order ids')
    query.ids = ids
  }
  if (raw.page !== undefined) {
    const page = wholeNumber(raw.page)
    if (page === undefined || page < 1) return invalid('page must be an integer >= 1')
    query.page = page
  }
  if (raw.perPage !== undefined) {
    const perPage = wholeNumber(raw.perPage)
    if (perPage === undefined) return invalid('perPage must be an integer')
    query.perPage = Math.min(ORDERS_MAX_PER_PAGE, Math.max(1, perPage))
  }
  if (!Number.isSafeInteger((query.page - 1) * query.perPage)) return invalid('page is too large')
  for (const key of ['search', 'status', 'customerId', 'cashierId', 'registerId'] as const) {
    if (raw[key] !== undefined) query[key] = raw[key] as string
  }
  const ends: Array<['after' | 'before', number]> = []
  for (const end of ['after', 'before', 'modifiedAfter'] as const) {
    const value = raw[end] as string | undefined
    if (value === undefined) continue
    const ms = UTC_INSTANT.test(value) ? Date.parse(value) : Number.NaN
    if (Number.isNaN(ms)) return invalid(`${end} must be an ISO 8601 UTC instant ending in Z`)
    if (end === 'modifiedAfter') {
      query.modifiedAfter = value
      continue
    }
    query.dateRange = { ...query.dateRange, [end]: value }
    ends.push([end, ms])
  }
  if (ends.length === 2 && ends[0][1] > ends[1][1]) return invalid('after is later than before')
  return { ok: true, query }
}

export function modifiedAfterCapError(ids: readonly string[], cap: number): OrdersQueryError | null {
  return ids.length > cap ? { code: 'invalid_query',
    message: `modifiedAfter reaches back too far: more than ${cap} orders had money changes since then; use a later instant` } : null
}

export async function modifiedAfterMoneyIds(db: Knex, instant: string, before: string | undefined, scope: { salesChannelId: string } | 'all', cap = MODIFIED_AFTER_MAX_ORDER_IDS) {
  const candidates = db('order as ord').whereNull('ord.deleted_at').where('ord.is_draft_order', false).where('ord.updated_at', '<', instant)
  if (scope !== 'all') candidates.where('ord.sales_channel_id', scope.salesChannelId)
  if (before) candidates.where('ord.created_at', '<', before)
  const ids: string[] = await candidates.whereRaw(`(exists (
    select 1 from order_payment_collection as link
    join payment as pay on pay.payment_collection_id = link.payment_collection_id and pay.deleted_at is null
    where link.order_id = ord.id and link.deleted_at is null and (
      (pay.captured_at >= :instant and pay.canceled_at is null) or pay.canceled_at >= :instant or pay.created_at >= :instant
      or exists (select 1 from refund where refund.payment_id = pay.id and refund.deleted_at is null
        and refund.created_at >= :instant)
    )
  ) or exists (
    select 1 from tally_refund as till where till.order_id = ord.id
    and (till.created_at >= :instant or till.updated_at >= :instant or till.deleted_at >= :instant)
  ))`, { instant }).limit(cap + 1).pluck('ord.id')
  const error = modifiedAfterCapError(ids, cap)
  return error ? { error } : { ids }
}

export function parseOrderSearch(search: string) {
  const term = search.trim()
  const digits = term.match(/^#?(\d+)$/)
  return { words: term.split(/\s+/).filter(Boolean).slice(0, 10), displayId: digits ? Number(digits[1]) : undefined }
}

export async function wordSearchOrderIds(db: Knex, words: string[], scope: { salesChannelId: string } | 'all', cap = ORDERS_SEARCH_MAX_ORDER_IDS): Promise<string[]> {
  if (!words.length) return []
  function matchesFolded(column: string) {
    return `(${column} ilike :folded or (octet_length(${column}) <> length(${column})
      and regexp_replace(normalize(${column}, NFD), '[\u0300-\u036f]', '', 'g') ilike :folded))`
  }
  const candidates = db('order as ord').whereNull('ord.deleted_at').where('ord.is_draft_order', false)
  if (scope !== 'all') candidates.where('ord.sales_channel_id', scope.salesChannelId)
  for (const word of words) {
    const escaped = word.replace(/[\\%_]/g, '\\$&')
    const matchesPhone = (column: string) => /^\d+$/.test(word)
      ? `(${column} ilike :pattern or regexp_replace(${column}, '[^0-9]', '', 'g') like :pattern)` : `${column} ilike :pattern`
    const displayId = wholeNumber(word.replace(/^#/, ''))
    const folded = word.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[\\%_]/g, '\\$&')
    candidates.whereRaw(`(ord.email ilike :pattern or ord.metadata->>'tally_client_id' ilike :suffix
      or ord.display_id = :displayId
      or ${matchesFolded(`ord.metadata->'tally_customer_shipping'->>'firstName'`)}
      or ${matchesFolded(`ord.metadata->'tally_customer_shipping'->>'lastName'`)}
      or ${matchesFolded(`ord.metadata->'tally_customer_shipping'->>'company'`)}
      or ${matchesPhone(`ord.metadata->'tally_customer_shipping'->>'phone'`)}
      or ${matchesFolded(`ord.metadata->'tally_customer_billing'->>'firstName'`)}
      or ${matchesFolded(`ord.metadata->'tally_customer_billing'->>'lastName'`)}
      or ${matchesFolded(`ord.metadata->'tally_customer_billing'->>'company'`)}
      or ${matchesPhone(`ord.metadata->'tally_customer_billing'->>'phone'`)}
      or exists (
        select 1 from customer as c where c.id = ord.customer_id and c.deleted_at is null
          and (${matchesFolded('c.first_name')} or ${matchesFolded('c.last_name')}
            or ${matchesFolded('c.company_name')} or c.email ilike :pattern)
      ) or exists (
        select 1 from order_address as a where a.id in (ord.billing_address_id, ord.shipping_address_id) and a.deleted_at is null
          and (${matchesFolded('a.first_name')} or ${matchesFolded('a.last_name')}
            or ${matchesFolded('a.company')} or ${matchesPhone('a.phone')})
      ) or exists (
        select 1 from order_item as item
        join order_line_item as line on line.id = item.item_id and line.deleted_at is null
        where item.order_id = ord.id and item.version = ord.version and item.deleted_at is null
          and line.metadata->'tally_fee_uuid' is null
          and (${matchesFolded('line.title')} or ${matchesFolded('line.product_title')}
            or line.variant_sku ilike :pattern or exists (
              select 1 from product_variant as v
              where v.id = line.variant_id and v.deleted_at is null and v.sku ilike :pattern
            ))
      ))`, {
      pattern: `%${escaped}%`, folded: `%${folded}%`, suffix: [...word].length >= 8 ? `%${escaped}` : null,
      displayId: displayId !== undefined && displayId <= MAX_DISPLAY_ID ? displayId : null,
    })
  }
  return candidates.orderBy('ord.created_at', 'desc').limit(cap).pluck('ord.id')
}

/** The query.graph filters for the till's sales channel, or null when the query can match no order. */
export function orderFilters(query: OrdersQuery, scope: { salesChannelId: string } | 'all', moneyIds: string[] = [],
  searchIds?: string[], cashierOrderIds?: string[]): Record<string, unknown> | null {
  // An empty filter value is set, and no order has an empty status, customer, cashier or register.
  if (query.status === '' || query.customerId === '' || query.cashierId === '' || query.registerId === '') return null
  const filters: Record<string, unknown> = { is_draft_order: false }
  if (query.ids) filters.id = query.ids
  if (query.modifiedAfter) filters.$or = [{ updated_at: { $gte: query.modifiedAfter } }, ...(moneyIds.length ? [{ id: moneyIds }] : [])]
  if (scope !== 'all') filters.sales_channel_id = scope.salesChannelId
  if (query.status !== undefined) filters.status = query.status
  if (query.customerId !== undefined) filters.customer_id = query.customerId === 'guest' ? null : query.customerId
  if (query.customerId === 'guest') filters.$and = [{ $or: [{ email: null }, { email: '' }] }]
  if (query.registerId !== undefined) filters.metadata = { tally_register_id: query.registerId }
  const { after, before } = query.dateRange ?? {}
  if (after !== undefined || before !== undefined) {
    filters.created_at = { ...(after !== undefined ? { $gte: after } : {}), ...(before !== undefined ? { $lt: before } : {}) }
  }
  const search = query.search?.trim()
  const { displayId } = parseOrderSearch(search ?? '')
  if (search && searchIds) {
    const ids = query.ids ? query.ids.filter(id => searchIds.includes(id)) : searchIds
    if (!ids.length) return null
    filters.id = ids
  } else if (displayId !== undefined) {
    if (displayId > MAX_DISPLAY_ID) return null
    filters.display_id = displayId
  } else if (search) {
    filters.q = search
  }
  if (cashierOrderIds) {
    const matches = new Set(cashierOrderIds)
    const ids = Array.isArray(filters.id) ? filters.id.filter(id => matches.has(id)) : cashierOrderIds
    if (!ids.length) return null
    filters.id = ids
  }
  return filters
}

/** Every field toStoreOrder reads, for one query.graph call. Selecting `total` makes the order module compute totals. */
export const ORDER_FIELDS = [
  'id', 'display_id', 'status', 'created_at', 'currency_code', 'email', 'customer_id', 'metadata',
  'raw_total', 'raw_tax_total', 'raw_discount_total', 'raw_discount_tax_total', 'total',
  'customer.id', 'customer.first_name', 'customer.last_name', 'customer.email',
  'items.id', 'items.title', 'items.product_id', 'items.variant_id', 'items.variant_sku', 'items.raw_quantity',
  'items.is_tax_inclusive', 'items.metadata', 'items.raw_total', 'items.raw_tax_total', 'items.raw_original_total',
  'items.raw_original_tax_total', 'items.tax_lines.rate', 'items.tax_lines.code', 'items.tax_lines.description',
  'items.adjustments.code', 'items.adjustments.raw_amount', 'items.adjustments.is_tax_inclusive',
  'items.quantity', 'items.raw_unit_price', 'items.detail.return_requested_quantity',
  'items.detail.return_received_quantity', 'items.detail.return_dismissed_quantity',
  'shipping_methods.name', 'shipping_methods.raw_total', 'shipping_methods.raw_tax_total', 'shipping_methods.tax_lines.rate',
  'shipping_methods.tax_lines.code', 'shipping_methods.tax_lines.description', 'shipping_methods.adjustments.code',
  'shipping_methods.adjustments.raw_amount', 'shipping_methods.adjustments.is_tax_inclusive',
  'payment_collections.payments.id', 'payment_collections.payments.provider_id', 'payment_collections.payments.raw_amount',
  'payment_collections.payments.captures.id',
  'payment_collections.payments.canceled_at', 'payment_collections.payments.refunds.id',
  'payment_collections.payments.refunds.raw_amount', 'payment_collections.payments.refunds.note',
  'payment_collections.payments.refunds.metadata',
  'payment_collections.payments.refunds.refund_reason.label',
]

type Raw = { value: string | number }
type TaxLineRow = { rate: string | number; code?: string | null; description?: string | null }
type AdjustmentRow = { code?: string | null; raw_amount: Raw; is_tax_inclusive?: boolean | null }
type ChargeRow = { raw_total: Raw; raw_tax_total: Raw; tax_lines?: Array<TaxLineRow | null> | null; adjustments?: Array<AdjustmentRow | null> | null }
type ItemRow = ChargeRow & Parameters<typeof returnedQuantity>[0] & {
  quantity?: number; raw_unit_price?: Raw | null
  id: string; title: string; product_id?: string | null; variant_id?: string | null; variant_sku?: string | null; raw_quantity: Raw
  is_tax_inclusive?: boolean | null; metadata?: Record<string, unknown> | null; raw_original_total: Raw; raw_original_tax_total: Raw
}
type PaymentRow = {
  id: string; provider_id: string; raw_amount: Raw; canceled_at?: string | Date | null
  captures?: Array<{ id?: string | null } | null> | null
  refunds?: Array<{ id: string; raw_amount: Raw; note?: string | null; refund_reason?: { label?: string | null } | null
    metadata?: { tally_adopted?: { reason: string } } | null } | null> | null
}
// TallyUI maps the contract 7 line fields as optional.
export type PluginStoreOrderLine = StoreOrderLine & { soldTotalMinor: number; soldTaxMinor: number; returnedQuantity: number; grossMajor?: string }
// Contract 11: the signed cash rounding the till handed back on top of `amountMinor` (#765)
// Contract 13 adds a separate refund with the tally_refund id when only cash rounding was handed back (#780).
export type PluginStoreOrderRefund = StoreOrderRefund & { cashRoundingMinor?: number }
// Contract 10 adds order cash rounding ahead of TallyUI's order type (TallyUI#1527).
// Contract 11 extends its refunds with their own cash rounding (#765).
export type PluginStoreOrder = Omit<StoreOrder, 'refunds'> & { cashRoundingMinor?: number; refunds: PluginStoreOrderRefund[] }
export type OrderRow = {
  id: string; display_id: number; status: string; created_at: string | Date; currency_code: string
  email?: string | null; customer_id?: string | null; metadata?: Record<string, unknown> | null
  raw_total: Raw; raw_tax_total: Raw; raw_discount_total: Raw; raw_discount_tax_total: Raw
  customer?: { id?: string | null; first_name?: string | null; last_name?: string | null; email?: string | null } | null
  items?: Array<ItemRow | null> | null
  shipping_methods?: Array<(ChargeRow & { name: string }) | null> | null
  payment_collections?: Array<{ payments?: Array<PaymentRow | null> | null } | null> | null
}

const present = <T>(rows: Array<T | null> | null | undefined): T[] => (rows ?? []).filter((row): row is T => row != null)
const nonEmpty = (value: unknown) => (typeof value === 'string' && value.length > 0 ? value : undefined)
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/
const TILL_KINDS: readonly PaymentMethodKind[] = ['cash', 'external']
const sumRate = (row: ChargeRow) => MathBN.sum(0, ...present(row.tax_lines).map(line => line.rate))

/** The tax such that net + tax is the gross rounded once: gross and tax are each rounded once, net is their difference. */
function split(gross: Raw | string, tax: Raw | string, decimals: number) {
  const grossMinor = majorToMinor(typeof gross === 'string' ? gross : gross.value, decimals)
  const taxMinor = majorToMinor(typeof tax === 'string' ? tax : tax.value, decimals)
  return { netMinor: grossMinor - taxMinor, taxMinor }
}

function charge(name: string, row: ChargeRow, decimals: number): StoreOrderCharge {
  const { netMinor, taxMinor } = split(row.raw_total, row.raw_tax_total, decimals)
  return { name, totalMinor: netMinor, taxMinor }
}

/** The till's payment kind when every payment the till recorded is of one kind. */
function tillKind(metadata: Record<string, unknown>): PaymentMethodKind | undefined {
  const payments = metadata.tally_payments
  if (!Array.isArray(payments) || payments.length === 0) return undefined
  const kinds = new Set(payments.map(payment => (payment as { method?: unknown } | null)?.method))
  const [kind] = kinds
  return kinds.size === 1 && TILL_KINDS.includes(kind as PaymentMethodKind) ? kind as PaymentMethodKind : undefined
}

export function refundLinesById(rows: Array<{ medusa_refund_id: string; lines: unknown }>): Map<string, StoreOrderRefundLine[]> {
  const byId = new Map<string, StoreOrderRefundLine[]>()
  for (const row of rows) {
    if (!Array.isArray(row.lines)) continue
    const lines = row.lines.filter(line => Number.isInteger(line?.quantity) && line.quantity > 0)
      .map(({ orderLineId, quantity, netMinor, taxMinor }) => ({ orderLineId, quantity, netMinor, taxMinor }))
    if (row.lines.length === 0 || lines.length) byId.set(row.medusa_refund_id, lines)
  }
  return byId
}

export function refundRoundingsById(rows: Array<{ medusa_refund_id: string; cash_rounding_minor: unknown }>): Map<string, number> {
  const byId = new Map<string, number>()
  for (const row of rows) {
    if (row.cash_rounding_minor == null) continue
    const rounding = Number(row.cash_rounding_minor)
    if (Number.isSafeInteger(rounding) && rounding !== 0) byId.set(row.medusa_refund_id, rounding)
  }
  return byId
}

export function roundingOnlyByOrder(rows: Array<{ id: string; order_id: string; medusa_refund_id: string | null; status: string;
  lines: unknown; cash_rounding_minor: string | number | null; created_at: Date | string }>) {
  const byOrder = new Map<string, PluginStoreOrderRefund[]>()
  for (const row of [...rows].sort((left, right) => +new Date(left.created_at) - +new Date(right.created_at) || left.id.localeCompare(right.id))) {
    const cashRoundingMinor = Number(row.cash_rounding_minor)
    if (row.status !== 'applied' || row.medusa_refund_id !== null || !Number.isSafeInteger(cashRoundingMinor) || !cashRoundingMinor) continue
    const lines = refundLinesById([{ medusa_refund_id: row.id, lines: row.lines }]).get(row.id)
    if (!lines) continue
    const entries = byOrder.get(row.order_id) ?? []
    entries.push({ id: row.id, amountMinor: 0, lines, cashRoundingMinor })
    byOrder.set(row.order_id, entries)
  }
  return byOrder
}

export function toStoreOrder(row: OrderRow, refundLines: ReadonlyMap<string, StoreOrderRefundLine[]> = new Map(),
  refundRoundings: ReadonlyMap<string, number> = new Map(), roundingOnly: ReadonlyMap<string, PluginStoreOrderRefund[]> = new Map(),
  cashierIds?: ReadonlyMap<string, string>): PluginStoreOrder {
  const decimals = currencyDecimals(row.currency_code)
  const metadata = row.metadata ?? {}
  const cashierRef = nonEmpty(metadata.tally_cashier_ref)
  const cashierId = cashierRef && cashierIds?.get(cashierRef)
  const cashRoundingMinor = storedCashRoundings(metadata).reduce((sum, entry) => sum + entry.minor, 0)
  const items = present(row.items)
  const shippingMethods = present(row.shipping_methods)
  const isFee = (item: ItemRow) => item.metadata?.tally_fee_uuid !== undefined
  const nonFeeItems = items.filter(item => !isFee(item))

  const customerId = nonEmpty(row.customer_id) ?? nonEmpty(row.customer?.id)
  const name = [row.customer?.first_name, row.customer?.last_name].filter(part => nonEmpty(part)).join(' ').trim()
  const email = nonEmpty(row.email) ?? nonEmpty(row.customer?.email)
  const tillCreatedAt = typeof metadata.tally_created_at === 'string' && ISO_INSTANT.test(metadata.tally_created_at)
    && !Number.isNaN(Date.parse(metadata.tally_created_at)) ? metadata.tally_created_at : undefined

  const taxes = new Map<string, { label: string; code?: string; ratePpm: number; amount: ReturnType<typeof MathBN.convert> }>()
  const coupons = new Map<string, { gross: ReturnType<typeof MathBN.convert>; tax: ReturnType<typeof MathBN.convert> }>()
  for (const charged of [...items, ...shippingMethods]) {
    const rates = sumRate(charged)
    // An item with several tax lines splits its tax by rate, as Medusa computes each line's tax on the same net amount.
    for (const line of present(charged.tax_lines)) {
      const code = nonEmpty(line.code)
      const key = `${code ?? ''}\u0000${line.rate}`
      const share = MathBN.eq(rates, 0) ? MathBN.convert(0) : MathBN.div(MathBN.mult(charged.raw_tax_total.value, line.rate), rates)
      const unnamed = code ?? `${Number(line.rate)}%`
      const label = nonEmpty(line.description) ?? unnamed
      const entry = taxes.get(key) ?? { label, ...(code ? { code } : {}),
        ratePpm: Math.round(Number(line.rate) * 10000), amount: MathBN.convert(0) }
      // Rates of two names are summed under neither name, but under what a rate without a name gets.
      taxes.set(key, { ...entry, label: entry.label === label ? label : unnamed, amount: MathBN.add(entry.amount, share) })
    }
    // Medusa's own split (calculateAdjustmentTotal): a tax-inclusive adjustment's amount is gross, and its tax is the part
    // above amount / (1 + rate); a tax-exclusive adjustment's amount is net, and its tax is amount × rate. The code's gross
    // and its tax are each summed exactly and rounded once; discountMinor is their difference.
    const rate = MathBN.div(rates, 100)
    for (const adjustment of present(charged.adjustments)) {
      const code = nonEmpty(adjustment.code)
      if (!code) continue
      const net = adjustment.is_tax_inclusive
        ? MathBN.div(adjustment.raw_amount.value, MathBN.add(1, rate)) : MathBN.convert(adjustment.raw_amount.value)
      const tax = MathBN.mult(net, rate)
      const entry = coupons.get(code) ?? { gross: MathBN.convert(0), tax: MathBN.convert(0) }
      coupons.set(code, { gross: MathBN.add(entry.gross, net, tax), tax: MathBN.add(entry.tax, tax) })
    }
  }

  const payments = present(row.payment_collections).flatMap(collection => present(collection.payments))
    .filter(payment => payment.canceled_at == null)
  const captured = payments.some(payment => present(payment.captures).length > 0)
  const totalMinor = majorToMinor(row.raw_total.value, decimals)
  const kind = payments.length === 1 ? tillKind(metadata) : undefined
  const refunds = payments.flatMap(payment => present(payment.refunds))
  const extra = roundingOnly.get(row.id) ?? []
  const ordered = new Map(items.filter(item => !isFee(item)).map(item => [item.id, Number(item.raw_quantity.value)]))
  const claimed = new Map<string, number>()
  for (const lines of [...refunds.map(refund => refundLines.get(refund.id)), ...extra.map(entry => entry.lines)]) {
    for (const { orderLineId, quantity } of lines ?? []) {
      claimed.set(orderLineId, (claimed.get(orderLineId) ?? 0) + quantity)
    }
  }
  const canAttach = [...claimed].every(([id, quantity]) => quantity <= (ordered.get(id) ?? 0))
  const discount = split(row.raw_discount_total, row.raw_discount_tax_total, decimals)

  return {
    id: row.id,
    reference: String(row.display_id),
    ...(cashierId ? { cashierId } : {}),
    ...(typeof metadata.tally_client_id === 'string' ? { clientOrderId: metadata.tally_client_id } : {}),
    status: row.status,
    placedAt: new Date(tillCreatedAt ?? row.created_at).toISOString(),
    currency: row.currency_code,
    pricesIncludeTax: nonFeeItems.length > 0 && nonFeeItems.every(item => item.is_tax_inclusive === true),
    customer: customerId || name || email
      ? { ...(customerId ? { id: customerId } : {}), ...(name ? { name } : {}), ...(email ? { email } : {}) } : null,
    lines: items.filter(item => !isFee(item)).map((item): PluginStoreOrderLine => {
      const before = split(item.raw_original_total, item.raw_original_tax_total, decimals)
      const after = split(item.raw_total, item.raw_tax_total, decimals)
      const sold = asSoldSplit(item as SoldItem, decimals)
      const clientLineId = nonEmpty(item.metadata?.tally_line_uuid)
      const productId = nonEmpty(item.product_id), variantId = nonEmpty(item.variant_id), sku = nonEmpty(item.variant_sku)
      return {
        id: item.id, ...(clientLineId ? { clientLineId } : {}), ...(productId ? { productId } : {}),
        ...(variantId ? { variantId } : {}), name: item.title, ...(sku ? { sku } : {}), quantity: Number(item.raw_quantity.value),
        subtotalMinor: before.netMinor, subtotalTaxMinor: before.taxMinor, totalMinor: after.netMinor, taxMinor: after.taxMinor,
        soldTotalMinor: sold.netMinor, soldTaxMinor: sold.taxMinor, returnedQuantity: returnedQuantity(item),
        ...(sold.grossMajor !== undefined ? { grossMajor: sold.grossMajor } : {}),
      }
    }),
    fees: items.filter(isFee).map(item => charge(item.title, item, decimals)),
    shipping: shippingMethods.map(method => charge(method.name, method, decimals)),
    coupons: [...coupons].map(([code, { gross, tax }]) => {
      const { netMinor, taxMinor } = split(gross.toFixed(), tax.toFixed(), decimals)
      return { code, discountMinor: netMinor, discountTaxMinor: taxMinor }
    }),
    taxLines: [...taxes.values()].map(({ amount, ...line }) => ({ ...line, amountMinor: majorToMinor(amount.toFixed(), decimals) })),
    discountMinor: discount.netMinor,
    discountTaxMinor: discount.taxMinor,
    taxMinor: majorToMinor(row.raw_tax_total.value, decimals),
    totalMinor,
    ...(cashRoundingMinor !== 0 ? { cashRoundingMinor } : {}),
    ...(totalMinor > 0 && !captured ? { needsPayment: true } : {}),
    // Medusa records no provider name, so title is left out.
    payments: payments.map((payment): StoreOrderPayment => ({
      method: payment.provider_id, ...(kind ? { kind } : {}), amountMinor: majorToMinor(payment.raw_amount.value, decimals),
    })),
    refunds: refunds.map(refund => {
      const adopted = refund.metadata?.tally_adopted
      const reason = adopted ? nonEmpty(adopted.reason) : nonEmpty(refund.note) ?? nonEmpty(refund.refund_reason?.label)
      const lines = canAttach && refundLines.get(refund.id)
      const rounding = refundRoundings.get(refund.id)
      return { id: refund.id, amountMinor: Math.abs(majorToMinor(refund.raw_amount.value, decimals)), ...(reason ? { reason } : {}),
        ...(lines ? { lines } : {}), ...(rounding ? { cashRoundingMinor: rounding } : {}) }
    }).concat(extra.map(({ lines, ...entry }) => canAttach ? { ...entry, lines } : entry)),
  }
}

export function orderPage(rows: OrderRow[], count: number, query: OrdersQuery, refundLines: ReadonlyMap<string, StoreOrderRefundLine[]> = new Map(),
  refundRoundings: ReadonlyMap<string, number> = new Map(), roundingOnly: ReadonlyMap<string, PluginStoreOrderRefund[]> = new Map(),
  cashierIds?: ReadonlyMap<string, string>): StoreOrderPage {
  const orders = rows.map(row => toStoreOrder(row, refundLines, refundRoundings, roundingOnly, cashierIds))
  return { orders, hasMore: (query.page - 1) * query.perPage + orders.length < count, total: count }
}
