import type { MedusaContainer } from '@medusajs/framework/types'
import type { Knex } from '@medusajs/framework/mikro-orm/knex'
import { ContainerRegistrationKeys } from '@medusajs/framework/utils'
import { TALLY_REGISTER_MODULE } from '../../modules/tally-register'
import type TallyRegisterModuleService from '../../modules/tally-register/service'
import { countedRow, deriveRejected, earlierSales, type FigureOrder, type FiguresInput, heldUntil, includedAtClose, namesUnheld,
  paymentSelection, refundInExpected, refusedRow, selectSessionPayments, sessionOrders, sessionRefunds, unlistedMovements } from './figures'

/** `closureNumber`: another closure names it first, so its money belongs to that one and the totals leave the row out. */
type Row = { orderId: string; createdAt: string; state: 'not_listed' | 'unfinished' | 'counted_elsewhere'; closureNumber?: number }
type SaleRow = Row & { clientOrderId?: string; displayId?: string }
type RefundRow = Row & { clientRefundId: string }
type Totalled<R> = { more?: true; count: number; byMethod: Record<string, number>; rows: (R & { byMethod: Record<string, number> })[] }
export type Unlisted = {
  sales: Totalled<SaleRow>; refunds: Totalled<RefundRow>
  movements: { more?: true; count: number; rows: { id: string; type: 'paid_in' | 'paid_out'; amountMinor: number }[] }
}
type ClosedInput = FiguresInput & { closure: NonNullable<FiguresInput['closure']> }
type OrderRow = FigureOrder & { id: string; display_id: number | null; created_at: Date; included: boolean; own: boolean; finished: boolean }
type StoredRefund = { key: string; session: string | null; held: boolean; counted: boolean; order_id: string; status: string; by_method: Record<string, number>; created_at: Date }

// The totals cover this many of the newest rows, and the lists hold this many. One row more is read, to say that there are more.
const TOTALLED = 1000, SHOWN = 50
// A payment without a session follows its sale, so another closure that counts the sale counts the payment too (see paymentSelection).
const FOLLOWS_SALE = '$[*] ? (@.type() == "object" && (!exists(@.sessionId) || @.sessionId.type() != "string" || @.sessionId == ""))'

/** The number of the closure that counts each sale or refund: the first stored one that names it, or that of the reopened session holding it. */
async function countedIn(knex: Knex, column: 'order_ids' | 'refund_ids', sessionId: string, rows: { key: string; session?: string | null; held?: boolean }[]) {
  if (!rows.length) return new Map<string, number>()
  const held = rows.filter(row => row.held)
  const { rows: found } = await knex.raw(`select distinct on (key) key, number from (
      select named as key, number, created_at from tally_register_closure cross join jsonb_array_elements_text(${column}) named
        where session_id <> ? and named = any(?)
      union all select h.key, c.number, c.created_at from unnest(?::text[], ?::text[]) h(key, session)
        left join tally_register_session_alias a on a.id = h.session join tally_register_closure c on c.session_id = coalesce(a.session_id, h.session)
    ) counting order by key, created_at`, [sessionId, rows.map(row => row.key), held.map(row => row.key), held.map(row => row.session!)])
  return new Map<string, number>(found.map(row => [row.key, row.number]))
}

/** The listed sales, and the ones received before the last reopening, that a closure stored earlier names. */
async function namedEarlier(knex: Knex, { closure, sessionIds, lastResume }: ClosedInput): Promise<string[]> {
  const listed = await earlierSales(knex, sessionIds[0]).whereRaw('sale_id = any(?)', [closure.orderIds]).pluck('sale_id')
  if (!lastResume) return listed
  const received = await earlierSales(knex, sessionIds[0]).select('sale_id').intersect(knex('order').select(knex.raw("metadata->>'tally_client_id'"))
    .whereRaw("metadata->>'tally_session_id' = any(?) and created_at < ?::timestamptz", [sessionIds, lastResume]))
  return [...listed, ...received.map(row => row.sale_id)]
}

async function readOrders(knex: Knex, input: ClosedInput): Promise<OrderRow[]> {
  const { closure, sessionIds, lastResume } = input
  const read = (query: Knex.QueryBuilder) => sessionOrders(query, input, false).select('display_id', 'created_at',
    knex.raw("(metadata->>'tally_session_id' = any(?)) is true as own", [sessionIds]), { included: knex.raw(includedAtClose, [closure.orderIds, lastResume]) })
  const missing = knex.raw(`(own or ${namesUnheld('payments')})`, [sessionIds, (closure.heldPayments ?? []).map(payment => payment.clientPaymentId)])
  const finished = knex.from(read(countedRow(knex('order'))).as('sale')).select('sale.*', knex.raw('true as finished'))
    .whereRaw('case when included then (held or client = any(?)) and jsonb_path_exists(payments, ?::jsonpath) else ? end',
      [await namedEarlier(knex, input), FOLLOWS_SALE, missing])
  const settled = knex('order as done').select(knex.raw('1')).whereRaw("done.metadata->>'tally_client_id' = sale.metadata->>'tally_client_id'")
    .where(done => done.where(row => countedRow(row, 'done.')).orWhere(row => refusedRow(row, 'done.')))
  const unfinished = knex.from(read(knex('order as sale').whereNull('sale.deleted_at').whereNot(row => countedRow(row, 'sale.'))
    .whereNot(row => refusedRow(row, 'sale.')).whereNotExists(settled)).as('sale'))
    .select(knex.raw('distinct on (coalesce(client, id)) sale.*, false as finished'))
    // The till's own figures hold every sale the closure names, finished in the store or not.
    .whereRaw(closure.storeFigures ? '(listed or ?)' : '(not listed and ?)', [missing])
    .orderByRaw('coalesce(client, id), created_at desc, id desc')
  return knex.from(finished.unionAll([unfinished], true).as('sale'))
    .orderBy([{ column: 'created_at', order: 'desc' }, { column: 'id', order: 'desc' }]).limit(TOTALLED + 1)
}

type Found<R> = { row: R; payments: FigureOrder['payments'] }
function totalled<R extends Row>(found: Found<R>[], more: boolean): Totalled<R> {
  return { ...(more ? { more } : {}), ...deriveRejected(found.filter(({ row }) => row.closureNumber === undefined)),
    rows: found.slice(0, SHOWN).map(({ row, payments }) => ({ ...row, byMethod: deriveRejected([{ payments }]).byMethod })) }
}

async function unlistedSales(knex: Knex, input: ClosedInput) {
  const read = await readOrders(knex, input), orders = read.slice(0, TOTALLED)
  const selection = await paymentSelection(knex, input, orders, input.closure)
  const counting = await countedIn(knex, 'order_ids', input.sessionIds[0], orders.flatMap(order => order.client == null ? [] : [{ ...order, key: order.client }]))
  // Another closure counts the sale, unless this one does or will once the sale is finished: the first stored closure has it.
  const counted = (order: OrderRow) => order.client != null && counting.has(order.client) && !(order.included && !order.claimedSale)
  // What this session's figures would add for each sale if nothing else counted it, and what they would add beside the closure that does.
  const [whole, rest] = [() => false, counted].map(claimed =>
    selectSessionPayments(orders.map(order => ({ ...order, claimedSale: claimed(order) })), selection).orders)
  return totalled(orders.flatMap((order, index): Found<SaleRow>[] => {
    if (order.finished && order.included && !order.claimedSale) return []
    const here: FigureOrder['payments'] = rest[index].payments, follows = whole[index].payments.filter(payment => !here.includes(payment))
    // Another closure that names the sale leaves out a payment that names this session, so that money is still missing here,
    // unless this closure counts it. An unfinished sale without any payment has nothing that could follow it.
    const elsewhere = counted(order) && (order.finished ? order.included || !here.length : !here.length && follows.length > 0)
    const payments = elsewhere ? follows : here
    // Nothing of this sale is missing: this closure left its payments out, another one holds them, or they name another session.
    if (!payments.length && Array.isArray(order.payments) && order.payments.length) return []
    return [{ payments, row: { orderId: order.id, clientOrderId: order.client ?? undefined, displayId: order.display_id?.toString(), createdAt: order.created_at.toISOString(),
      state: !order.finished ? 'unfinished' : elsewhere ? 'counted_elsewhere' : 'not_listed', closureNumber: elsewhere ? counting.get(order.client!) : undefined } }]
  }), read.length > TOTALLED)
}

async function unlistedRefunds(knex: Knex, input: ClosedInput) {
  // This closure counts the refund, or will once it is finished.
  const counted = refundInExpected(knex, input)
  const read: StoredRefund[] = await sessionRefunds(knex, input).whereRaw("(r.status <> 'applied' or (?) is not true)", [counted])
    // The till's own figures hold every refund the closure names, finished in the store or not.
    .whereRaw("(r.status = 'applied' or r.client_refund_id <> all(?))", [input.closure.storeFigures ? [] : input.closure.refundIds ?? []])
    .select('r.client_refund_id as key', 'r.session_id as session', 'r.order_id', 'r.status', 'r.by_method', 'r.created_at', { counted },
      knex.raw(`(r.created_at < ${heldUntil('r.session_id')}) is true as held`, [input.sessionIds[0]]))
    .orderBy([{ column: 'r.created_at', order: 'desc' }, { column: 'r.client_refund_id', order: 'desc' }]).limit(TOTALLED + 1)
  const refunds = read.slice(0, TOTALLED), counting = await countedIn(knex, 'refund_ids', input.sessionIds[0], refunds)
  return totalled(refunds.map((refund): Found<RefundRow> => {
    const finished = refund.status === 'applied', closureNumber = refund.counted ? undefined : counting.get(refund.key)
    return { payments: Object.entries(refund.by_method ?? {}).map(([method, amountMinor]) => ({ method, amountMinor })).filter(line => line.amountMinor >= 0),
      row: { clientRefundId: refund.key, orderId: refund.order_id, createdAt: refund.created_at.toISOString(),
        state: !finished ? 'unfinished' : closureNumber !== undefined ? 'counted_elsewhere' : 'not_listed', closureNumber } }
  }), read.length > TOTALLED)
}

/** What a stored closure doesn't count of its session, worked out from the orders, refunds and movements as they are now (#1986). */
export async function loadUnlisted(container: MedusaContainer, sessionId: string): Promise<Unlisted | null> {
  const input = await container.resolve<TallyRegisterModuleService>(TALLY_REGISTER_MODULE).figuresInput(sessionId)
  if (!input?.closure) return null
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION), closed = { ...input, closure: input.closure }
  const missing = new Map(unlistedMovements(input.movements, input.closure).map(row => [row.id, row]))
  const newest: string[] = await knex('tally_register_movement').whereRaw('id = any(?)', [[...missing.keys()]])
    .orderBy([{ column: 'created_at', order: 'desc' }, { column: 'id', order: 'desc' }]).limit(TOTALLED + 1).pluck('id')
  return { sales: await unlistedSales(knex, closed), refunds: await unlistedRefunds(knex, closed),
    movements: { ...(newest.length > TOTALLED ? { more: true as const } : {}), count: Math.min(newest.length, TOTALLED),
      rows: newest.slice(0, SHOWN).map(id => ({ id, type: missing.get(id)!.type as 'paid_in', amountMinor: missing.get(id)!.amountMinor })) } }
}
