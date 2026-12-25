import type { MedusaContainer } from '@medusajs/framework/types'
import type { Knex } from '@medusajs/framework/mikro-orm/knex'
import { ContainerRegistrationKeys } from '@medusajs/framework/utils'
import { TALLY_REGISTER_MODULE } from '../../modules/tally-register'
import type TallyRegisterModuleService from '../../modules/tally-register/service'
import type { HeldPayment } from '../../modules/tally-register/types'

type Payment = { method: string; amountMinor: number; sessionId?: string; clientPaymentId?: string }
export type FigureOrder = { session?: string | null; payments: Payment[] }
type FiguresInput = NonNullable<Awaited<ReturnType<TallyRegisterModuleService['figuresInput']>>>
type PaymentSelection = { sessionIds: string[]; closed: boolean; claimed: Set<string>; held?: HeldPayment[] }

// Closed candidates have already been selected by orderIds. A payment with no session then follows the order.
export function selectSessionPayments(orders: FigureOrder[], selection: PaymentSelection) {
  const { sessionIds, closed, claimed } = selection
  const held = (selection.held ?? []).filter(payment => !claimed.has(payment.clientPaymentId))
  const named = new Set(held.map(payment => payment.clientPaymentId))
  let count = 0
  const selected = orders.map(order => {
    const sale = closed || (order.session != null && sessionIds.includes(order.session))
    if (sale) count++
    const payments = Array.isArray(order.payments) ? order.payments.filter(payment => {
      if (!payment || (payment.clientPaymentId !== undefined && (claimed.has(payment.clientPaymentId) || named.has(payment.clientPaymentId)))) return false
      return typeof payment.sessionId === 'string' && payment.sessionId.length ? sessionIds.includes(payment.sessionId) : sale
    }) : []
    return { payments }
  })
  return { count, orders: [...selected, { payments: held }] }
}

// A POS sale stays a received fact after an admin archives or cancels it, so reconciliation never changes after the fact.
const ORDER_STATUSES_COUNTED = ['completed', 'archived', 'canceled']

// An order row the server's figures count. A rejected sale was never placed. `p` is a table alias prefix such as 'counted.'.
function countedRow(query: Knex.QueryBuilder, p = '') {
  return query.whereNull(`${p}deleted_at`).where(`${p}is_draft_order`, false).whereIn(`${p}status`, ORDER_STATUSES_COUNTED)
    .whereRaw(`${p}metadata->>'tally_rejected' is distinct from 'true'`)
}

// An order row the server refused: received, never placed.
function refusedRow(query: Knex.QueryBuilder, p = '') {
  return query.whereNull(`${p}deleted_at`).where(`${p}is_draft_order`, false).whereRaw(`${p}metadata->>'tally_rejected' = 'true'`)
}

export function deriveSessionFigures(input: {
  countedFloatMinor: number
  orders: FigureOrder[]
  selection?: PaymentSelection
  movements: { id: string; type: 'paid_in' | 'paid_out' | 'no_sale' | 'void'; amountMinor: number; voids: string | null }[]
  // ADR-080 decision 6: the session's applied refunds, as @tallyui/core 4.1.0 deriveSessionFigures takes them.
  refunds?: { byMethod: Record<string, number> }[]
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
      expected[method] = (expected[method] ?? 0) - amount
      refundsTotalMinor += amount
    }
  }
  return { expected: { ...expected }, salesCount: count, ...(input.refunds !== undefined ? { refundsTotalMinor } : {}) }
}

export function deriveVariance(counted: Record<string, number>, expected: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(counted).map(([key, value]) => [key, value - (expected[key] ?? 0)]))
}

function sessionOrders(query: Knex.QueryBuilder, input: FiguresInput) {
  query.select(query.client.raw("metadata->'tally_payments' as payments, metadata->>'tally_session_id' as session"))
    .whereRaw("metadata->'tally_payments' is not null")
  return input.closure ? query.whereRaw("metadata->>'tally_client_id' = any(?)", [input.closure.orderIds])
    : query.where(group => group.whereRaw("metadata->>'tally_session_id' = any(?)", [input.sessionIds])
      .orWhereRaw("metadata->'tally_payments' @> any(?::jsonb[])", [input.sessionIds.map(sessionId => JSON.stringify([{ sessionId }]))]))
}

async function paymentSelection(knex: Knex, input: FiguresInput, orders: FigureOrder[], held?: HeldPayment[]): Promise<PaymentSelection> {
  const ids = new Set(held?.map(payment => payment.clientPaymentId))
  for (const order of orders) if (Array.isArray(order.payments)) for (const payment of order.payments) {
    if (typeof payment?.clientPaymentId === 'string') ids.add(payment.clientPaymentId)
  }
  const claimed = ids.size ? await knex('tally_register_closure').crossJoin(knex.raw('jsonb_array_elements(held_payments) payment'))
    .whereNot('session_id', input.sessionIds[0]).whereRaw("payment->>'clientPaymentId' = any(?)", [[...ids]])
    .select(knex.raw("payment->>'clientPaymentId' as id")) : []
  return { sessionIds: input.sessionIds, closed: !!input.closure, claimed: new Set(claimed.map(row => row.id)), held }
}

export async function loadSessionFigures(container: MedusaContainer, sessionId: string, held?: HeldPayment[]) {
  const service = container.resolve<TallyRegisterModuleService>(TALLY_REGISTER_MODULE)
  const input = await service.figuresInput(sessionId)
  if (!input) return null
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const orders = await sessionOrders(countedRow(knex('order')), input).orderBy('created_at', 'asc')
  const movements = input.closure
    ? input.movements.filter(row => row.type === 'void' || input.closure!.movementIds.includes(row.id))
    : input.movements
  // A refund counts in the session that made it (ADR 0026 decision 6); passed only when there is one, so a session
  // without refunds keeps today's figures exactly.
  // Non-till refunds store by_method {}, so own-payment money lowers no expected figure and is not in refundsTotalMinor (TallyUI 6.18.0 deriveSessionFigures, #1914).
  const refunds = await knex('tally_refund').select('by_method as byMethod').where('status', 'applied')
    .whereRaw('session_id = any(?)', [input.sessionIds]).orderBy('created_at', 'asc')
  const figures = deriveSessionFigures({ countedFloatMinor: input.countedFloatMinor, orders, movements,
    selection: await paymentSelection(knex, input, orders, input.closure?.heldPayments ?? held),
    ...(refunds.length ? { refunds } : {}) })
  return { ...figures, ...(input.closure ? { variance: deriveVariance(input.closure.counted, figures.expected) } : {}) }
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
