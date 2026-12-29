import type { MedusaContainer } from '@medusajs/framework/types'
import type { Knex } from '@medusajs/framework/mikro-orm/knex'
import { ContainerRegistrationKeys } from '@medusajs/framework/utils'
import { TALLY_REGISTER_MODULE } from '../../modules/tally-register'
import type TallyRegisterModuleService from '../../modules/tally-register/service'
import type { HeldPayment, RegisterClosureSubmitV8Payload } from '../../modules/tally-register/types'

type Payment = { method: string; amountMinor: number; sessionId?: string; clientPaymentId?: string }
export type FigureOrder = { id?: string; client?: string | null; listed?: boolean; claimedSale?: boolean; held?: boolean; session?: string | null; payments: Payment[] }
export type ClosureLists = Pick<RegisterClosureSubmitV8Payload, 'orderIds' | 'movementIds' | 'heldPayments' | 'refundIds' | 'leftOut'>
/** `storeFigures`: the closure's stored expected figures are the store's, not the till's own. It never changes a figure. */
export type FiguresInput = { sessionIds: string[]; lastResume: string | null; closure?: ClosureLists & { storeFigures?: boolean } | null }
type PaymentSelection = { sessionIds: string[]; closed: boolean; claimed: Set<string>; held?: HeldPayment[]
  /** The closure's leftOut: sales not counted (only listed ones), and the payments recorded from the store's own reader, each with its order's id. */
  leftOut?: { orders: Set<string>; payments: Map<string, string | null> } }

export function selectSessionPayments(orders: FigureOrder[], selection: PaymentSelection) {
  const { sessionIds, closed, claimed } = selection
  const held = (selection.held ?? []).filter(payment => !claimed.has(payment.clientPaymentId))
  const named = new Set(held.map(payment => payment.clientPaymentId))
  // Cash is never left out: a till must not lower its expected cash without a manager.
  // A reader payment recorded on another order says nothing about this one; a held payment may have no order here yet.
  const leftOut = (payment: Payment, order?: FigureOrder) => payment.method !== 'cash' && payment.clientPaymentId !== undefined
    && !!selection.leftOut?.payments.has(payment.clientPaymentId) && (!order || selection.leftOut.payments.get(payment.clientPaymentId) === order.id)
  let count = 0
  const selected = orders.map(order => {
    const sale = !order.claimedSale && ((order.listed ?? closed) || (order.session != null && sessionIds.includes(order.session)))
    // Leaving a sale out changes the count only; its payments below follow their own rule.
    if (sale && !(order.listed && order.client != null && selection.leftOut?.orders.has(order.client))) count++
    const payments = Array.isArray(order.payments) ? order.payments.filter(payment => {
      if (!payment || (payment.clientPaymentId !== undefined && (claimed.has(payment.clientPaymentId) || named.has(payment.clientPaymentId))) || leftOut(payment, order)) return false
      return typeof payment.sessionId === 'string' && payment.sessionId.length ? sessionIds.includes(payment.sessionId) : sale
    }) : []
    return { payments }
  })
  return { count, orders: [...selected, { payments: held.filter(payment => !leftOut(payment)) }] }
}

// A POS sale stays a received fact after an admin archives or cancels it, so reconciliation never changes after the fact.
const ORDER_STATUSES_COUNTED = ['completed', 'archived', 'canceled']

// An order row the server's figures count. A rejected sale was never placed. `p` is a table alias prefix such as 'counted.'.
export function countedRow(query: Knex.QueryBuilder, p = '') {
  return query.whereNull(`${p}deleted_at`).where(`${p}is_draft_order`, false).whereIn(`${p}status`, ORDER_STATUSES_COUNTED)
    .whereRaw(`${p}metadata->>'tally_rejected' is distinct from 'true'`)
}

// An order row the server refused: received, never placed.
export function refusedRow(query: Knex.QueryBuilder, p = '') {
  return query.whereNull(`${p}deleted_at`).where(`${p}is_draft_order`, false).whereRaw(`${p}metadata->>'tally_rejected' is not distinct from 'true'`)
}

export function deriveSessionFigures(input: {
  countedFloatMinor: number
  orders: FigureOrder[]
  selection?: PaymentSelection
  movements: { id: string; type: 'paid_in' | 'paid_out' | 'no_sale' | 'void'; amountMinor: number; voids: string | null }[]
  // A refund can affect the drawer and the period independently (ADR 0026 decision 6).
  refunds?: { byMethod: Record<string, number>; inExpected?: boolean; inPeriod?: boolean }[]
}): { expected: Record<string, number>; salesCount: number; refundsTotalMinor?: number } {
  const { orders, count } = input.selection ? selectSessionPayments(input.orders, input.selection) : { orders: input.orders, count: input.orders.length }
  const expected: Record<string, number> = Object.assign(Object.create(null), { cash: input.countedFloatMinor })
  // tally_payments is order metadata an admin could edit, and a malformed row must never make register commands transient.
  for (const order of orders) {
    if (!Array.isArray(order.payments)) continue
    for (const payment of order.payments) {
      if (typeof payment?.method !== 'string' || !payment.method.length || !Number.isSafeInteger(payment.amountMinor)) continue
      expected[payment.method] = (expected[payment.method] ?? 0) + payment.amountMinor
    }
  }
  const voided = new Set(input.movements.filter(row => row.type === 'void').map(row => row.voids))
  for (const row of input.movements) {
    if (row.type === 'void' || voided.has(row.id)) continue
    if (row.type === 'paid_in') expected.cash += row.amountMinor
    if (row.type === 'paid_out') expected.cash -= row.amountMinor
  }
  // A method may go below 0; refundsTotalMinor only when refunds is passed, so other callers keep today's result.
  let refundsTotalMinor = 0
  for (const refund of input.refunds ?? []) {
    const byMethod = refund?.byMethod
    if (typeof byMethod !== 'object' || byMethod === null
      || (Object.getPrototypeOf(byMethod) !== Object.prototype && Object.getPrototypeOf(byMethod) !== null)) continue
    for (const [method, amount] of Object.entries(byMethod)) {
      if (!method.length || !Number.isSafeInteger(amount) || amount < 0) continue
      if (refund.inExpected !== false) expected[method] = (expected[method] ?? 0) - amount
      if (refund.inPeriod !== false) refundsTotalMinor += amount
    }
  }
  return { expected: { ...expected }, salesCount: count, ...(input.refunds !== undefined ? { refundsTotalMinor } : {}) }
}

export function deriveVariance(counted: Record<string, number>, expected: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(counted).map(([key, value]) => [key, value - (expected[key] ?? 0)]))
}

const listedOrder = "(metadata->>'tally_client_id' = any(?)) is true"
export const includedAtClose = `(${listedOrder} or (created_at < ?::timestamptz) is true)`

// The last reopening of the session a sale or refund carries, once that session's closure is stored before the bound one (every stored
// closure is before one that isn't). What was received before it belongs to that closure, listed or not.
// No look at when a refund was finished: resume, apply and adopt-stripe refuse once its session has a closure, and move gives it to an
// open session unless Medusa's refund is already recorded (#1494). A closure's created_at is taken before it waits for the session lock,
// so comparing the two could count a refund twice.
export const heldUntil = (session: string) => `(select max(a.created_at) from tally_register_closure c join tally_register_session_alias a on a.session_id = c.session_id
  where c.session_id = coalesce((select session_id from tally_register_session_alias where id = ${session}), ${session})
    and c.created_at < coalesce((select created_at from tally_register_closure where session_id = ?), 'infinity'))`

export function sessionOrders(query: Knex.QueryBuilder, input: FiguresInput, onlyIncluded = true) {
  const listed = query.client.raw(listedOrder, [input.closure?.orderIds ?? []])
  if (input.closure) query.select(query.client.raw(`metadata->>'tally_client_id' as client,
    (created_at < ${heldUntil("metadata->>'tally_session_id'")}) is true as held`, [input.sessionIds[0]]))
  query.select('id', query.client.raw("metadata->'tally_payments' as payments, metadata->>'tally_session_id' as session"), { listed })
    .whereRaw("metadata->'tally_payments' is not null")
  // The reopened till only lists the rows it still knows about.
  if (input.closure && onlyIncluded) query.whereRaw(includedAtClose, [input.closure.orderIds, input.lastResume])
  return query.where(group => group.where(listed).orWhereRaw("metadata->>'tally_session_id' = any(?)", [input.sessionIds])
    .orWhereRaw("metadata->'tally_payments' @> any(?::jsonb[])", [input.sessionIds.map(sessionId => JSON.stringify([{ sessionId }]))]))
}

function includesMovement(closure: ClosureLists, row: { id: string; beforeResume: boolean }) {
  return row.beforeResume || closure.movementIds.includes(row.id)
}

// The sales in the closures stored before this session's, or in every closure when it has none yet.
export const earlierSales = (knex: Knex, sessionId: string) => knex('tally_register_closure').crossJoin(knex.raw('jsonb_array_elements_text(order_ids) sale_id'))
  .whereRaw("created_at < coalesce((select created_at from tally_register_closure where session_id = ?), 'infinity')", [sessionId])

export async function paymentSelection(knex: Knex, input: FiguresInput, orders: FigureOrder[],
  { heldPayments: held, leftOut }: Pick<ClosureLists, 'heldPayments' | 'leftOut'> = {}): Promise<PaymentSelection> {
  const candidates = input.closure ? orders.filter((order): order is FigureOrder & { client: string } => order.client != null && Array.isArray(order.payments)
    && order.payments.some(p => p && typeof p === 'object' && !Array.isArray(p) && (typeof p.sessionId !== 'string' || !p.sessionId))) : []
  if (candidates.length) {
    const claimedSales = new Set(await earlierSales(knex, input.sessionIds[0])
      .whereRaw('sale_id = any(?)', [candidates.map(order => order.client)]).pluck('sale_id'))
    for (const order of candidates) order.claimedSale = order.held || claimedSales.has(order.client)
  }
  const ids = new Set(held?.map(payment => payment.clientPaymentId))
  for (const order of orders) if (Array.isArray(order.payments)) for (const payment of order.payments) {
    if (typeof payment?.clientPaymentId === 'string') ids.add(payment.clientPaymentId)
  }
  const claimed = ids.size ? await knex('tally_register_closure').crossJoin(knex.raw('jsonb_array_elements(held_payments) payment'))
    .whereNot('session_id', input.sessionIds[0]).whereRaw("payment->>'clientPaymentId' = any(?)", [[...ids]])
    .select(knex.raw("payment->>'clientPaymentId' as id")) : []
  const onReader = leftOut?.paymentIds.length ? await knex('tally_terminal_payment').whereNull('deleted_at').where('state', 'recorded')
    .whereRaw('client_payment_id = any(?)', [leftOut.paymentIds]).select('client_payment_id', 'order_id') : []
  return { sessionIds: input.sessionIds, closed: !!input.closure, claimed: new Set(claimed.map(row => row.id)), held,
    ...(leftOut ? { leftOut: { orders: new Set(leftOut.orderIds), payments: new Map(onReader.map(row => [row.client_payment_id, row.order_id])) } } : {}) }
}

export const sessionRefunds = (knex: Knex, input: FiguresInput) => knex('tally_refund as r').where(group => group
  .whereRaw('r.session_id = any(?)', [input.sessionIds]).orWhereRaw('r.client_refund_id = any(?)', [input.closure?.refundIds ?? []]))

// Whether an applied refund belongs to this session's expected.
export function refundInExpected(knex: Knex, { closure, sessionIds, lastResume }: FiguresInput) {
  const ids = closure?.refundIds
  return knex.raw(`(? or r.client_refund_id = any(?) or (r.session_id = any(?) and r.created_at < ?::timestamptz) is true)
      and (? or not exists (select from tally_register_closure c where c.session_id <> ? and c.refund_ids @> jsonb_build_array(r.client_refund_id)
        and (r.session_id = any(?) and r.created_at < ?::timestamptz and c.created_at > (select created_at from tally_register_closure where session_id = ?)) is not true))
      and (r.created_at < ${heldUntil('r.session_id')}) is not true`,
  [ids === undefined, ids ?? [], sessionIds, lastResume, !closure, sessionIds[0], sessionIds, lastResume, sessionIds[0], sessionIds[0]])
}

type Movement = Parameters<typeof deriveSessionFigures>[0]['movements'][number] & { beforeResume: boolean }
// The pay-ins and pay-outs a closure doesn't count. A voided one moved no money.
export function unlistedMovements(movements: Movement[], closure: ClosureLists) {
  const voided = new Set(movements.filter(row => row.type === 'void').map(row => row.voids))
  return movements.filter(row => (row.type === 'paid_in' || row.type === 'paid_out') && !includesMovement(closure, row) && !voided.has(row.id))
}

// A payment that names one of these sessions and isn't one of these held payments.
export const namesUnheld = (payments: string) => `exists (select from jsonb_array_elements(case
    when jsonb_typeof(${payments}) = 'array' then ${payments} else '[]'::jsonb end) p
    where p->>'sessionId' = any(?) and (p->>'clientPaymentId' = any(?)) is not true)`

/** What a closure uses for its held payments: the counted orders' own record, unless the stated amount covers it. A larger stated amount
 * stands, because the drawer held that money before the sale was finished for less. */
export async function recordedHeldPayments(container: MedusaContainer, held: HeldPayment[]): Promise<HeldPayment[]> {
  if (!held.length) return held
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const orders: { payments: Payment[] }[] = await countedRow(knex('order')).select(knex.raw("metadata->'tally_payments' as payments"))
    .whereRaw("metadata->'tally_payments' @> any(?::jsonb[])", [held.map(({ clientPaymentId }) => JSON.stringify([{ clientPaymentId }]))])
    .orderBy(['created_at', 'id'])
  const payments = orders.flatMap(order => order.payments).filter(payment =>
    typeof payment?.method === 'string' && payment.method.length && Number.isSafeInteger(payment.amountMinor))
  return held.flatMap(stated => {
    const recorded = payments.filter(payment => payment.clientPaymentId === stated.clientPaymentId)
    const covered = recorded.every(payment => payment.method === stated.method)
      && recorded.reduce((sum, payment) => sum + payment.amountMinor, 0) <= stated.amountMinor
    return covered ? [stated] : recorded.map(({ method, amountMinor }) => ({ clientPaymentId: stated.clientPaymentId, method, amountMinor }))
  })
}

export async function loadSessionFigures(container: MedusaContainer, sessionId: string, submitted?: ClosureLists) {
  const service = container.resolve<TallyRegisterModuleService>(TALLY_REGISTER_MODULE)
  const input = await service.figuresInput(sessionId)
  if (!input) return null
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const closure = input.closure ?? submitted
  const selection = { ...input, closure }
  const orders = await sessionOrders(countedRow(knex('order')), selection).orderBy('created_at', 'asc')
  const movements = closure
    ? input.movements.filter(row => row.type === 'void' || includesMovement(closure, row))
    : input.movements
  // Only applied till methods count. Period totals always follow the refund's own session.
  const refunds = await sessionRefunds(knex, selection).where('status', 'applied').select('by_method as byMethod',
    knex.raw('r.session_id = any(?) as "inPeriod"', [input.sessionIds]), { inExpected: refundInExpected(knex, selection) }).orderBy('created_at', 'asc')
  const payments = await paymentSelection(knex, selection, orders, closure ?? undefined)
  if (!input.closure && payments.held) {
    payments.held = await recordedHeldPayments(container, payments.held.filter(payment => !payments.claimed.has(payment.clientPaymentId)))
  }
  const figures = deriveSessionFigures({ countedFloatMinor: input.countedFloatMinor, orders, movements, selection: payments,
    ...(refunds.length ? { refunds } : {}) })
  return { ...figures, ...(input.closure ? { variance: deriveVariance(input.closure.counted, figures.expected) } : {}),
    ...(!input.closure && payments.held ? { heldPayments: payments.held } : {}) }
}

export async function warnUnlisted(container: MedusaContainer, sessionId: string) {
  const input = await container.resolve<TallyRegisterModuleService>(TALLY_REGISTER_MODULE).figuresInput(sessionId)
  if (!input?.closure) return
  const { closure, sessionIds } = input
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const prefix = `Closure for session ${sessionId} omitted`
  const omitted = countedRow(knex('order')).select('id', knex.raw('count(*) over () as total'))
    .whereRaw("metadata->'tally_payments' is not null").whereNot(knex.raw(includedAtClose, [closure.orderIds, input.lastResume]))
    .orderBy('id').limit(20)
  const own = knex.raw("(metadata->>'tally_session_id' = any(?)) is true", [sessionIds])
  const rows = await omitted.clone().where(own)
  if (rows.length) logger.warn(`${prefix} ${rows[0].total} session order(s): ${rows.map(row => row.id).join(', ')}`)
  const ids = unlistedMovements(input.movements, closure).map(row => row.id).sort()
  if (ids.length) logger.warn(`${prefix} ${ids.length} cash movement(s): ${ids.slice(0, 20).join(', ')}`)
  const other = await omitted.whereNot(own).whereRaw(namesUnheld("metadata->'tally_payments'"),
  [sessionIds, (closure.heldPayments ?? []).map(payment => payment.clientPaymentId)])
  if (other.length) logger.warn(`${prefix} payments on ${other[0].total} other order(s): ${other.map(row => row.id).join(', ')}`)
}

/** Whether the server's figures have accounted for every client id: a counted order or a refused one. An in-flight or stuck draft is not held, so the till's figures decide. */
export async function holdsEveryOrder(container: MedusaContainer, clientIds: string[]): Promise<boolean> {
  const ids = [...new Set(clientIds)]
  if (!ids.length) return true
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const [row] = await knex('order').select(knex.raw("count(distinct metadata->>'tally_client_id')::int as held"))
    .whereRaw("metadata->>'tally_client_id' = any(?)", [ids]).where(held => held.where(row => countedRow(row)).orWhere(row => refusedRow(row)))
  return Number(row?.held) === ids.length
}

export function deriveRejected(orders: { payments: { method: string; amountMinor: number }[] }[]): { count: number; byMethod: Record<string, number> } {
  const byMethod: Record<string, number> = Object.create(null)
  for (const order of orders) {
    if (!Array.isArray(order.payments)) continue
    for (const payment of order.payments) {
      if (typeof payment?.method !== 'string' || !payment.method.length || !Number.isSafeInteger(payment.amountMinor)) continue
      byMethod[payment.method] = (byMethod[payment.method] ?? 0) + payment.amountMinor
    }
  }
  return { count: orders.length, byMethod: { ...byMethod } }
}

export async function loadSessionRejected(container: MedusaContainer, sessionId: string): Promise<{ count: number; byMethod: Record<string, number> } | null> {
  const service = container.resolve<TallyRegisterModuleService>(TALLY_REGISTER_MODULE)
  const input = await service.figuresInput(sessionId)
  if (!input) return null
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const query = refusedRow(knex('order as rejected'), 'rejected.')
    .whereNotExists(countedRow(knex('order as counted').select(knex.raw('1')), 'counted.')
      .whereRaw("counted.metadata->>'tally_client_id' = rejected.metadata->>'tally_client_id'"))
  const candidates = await sessionOrders(query, input)
  const { orders, count } = selectSessionPayments(candidates, await paymentSelection(knex, input, candidates))
  return { count, byMethod: deriveRejected(orders).byMethod }
}
