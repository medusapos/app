import type { ExecArgs } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils'
import { type FigureOrder, deriveRejected, loadSessionFigures, selectSessionPayments } from '../workflows/tally-register-command/figures'

// npx medusa exec <built path>/tally-ledger-backfill-rejected.js [apply | undo]
// One-off and idempotent: marks tally_rejected on the order each tally-ledger-resolve reject parked, for rejects made
// before that script marked the order itself. No other order is touched (see the plugin README).
// A manual script: no migration, job, subscriber or loader runs it. Without an argument it is a dry run that writes nothing;
// apply also writes tally_rejected_by: 'backfill', the undo record, and undo removes both keys. Each run logs the sessions' figures.
type ReceivedOrder = FigureOrder & { client: string | null; beforeResume: string[] }
type Order = ReceivedOrder & { id: string; session: string | null; command?: string; sessions: string[] }
type Figures = Awaited<ReturnType<typeof loadSessionFigures>>
const PREFIX = 'tally_ledger_backfill_rejected'

export default async function tallyLedgerBackfillRejected({ container, args }: ExecArgs) {
  const mode = args.length === 0 ? 'dry run' : args.length === 1 && ['apply', 'undo'].includes(args[0]) ? args[0] : null
  if (!mode) throw new Error('Usage: medusa exec tally-ledger-backfill-rejected.js [apply | undo] (no argument: a dry run)')
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const service = container.resolve(Modules.ORDER)
  const columns = ['id', knex.raw("metadata->>'tally_session_id' as session"), knex.raw("metadata->'tally_payments' as payments"),
    knex.raw("metadata->>'tally_client_id' as client"),
    knex.raw('array(select distinct session_id from tally_register_session_alias a where "order".created_at < a.created_at) as "beforeResume"')]
  const closures = await knex('tally_register_closure').select('session_id', 'order_ids', 'held_payments')
    .select(knex.raw('(dense_rank() over (order by created_at))::int as chronology'))
  const aliases = await knex('tally_register_session_alias').select('id', 'session_id')
  const claimed = new Set<string>(closures.flatMap(row => (row.held_payments ?? []).map(payment => payment.clientPaymentId)))
  const contribution = (order: ReceivedOrder, id: string) => {
    const closure = closures.find(row => row.session_id === id)
    const sessionIds = [id, ...aliases.filter(row => row.session_id === id).map(row => row.id)]
    // Marking an order never removes money the drawer named, including this closure's own held payments.
    const listed = !!closure?.order_ids.includes(order.client)
    const claimedSale = closure && Array.isArray(order.payments) && order.payments.some(p => p && typeof p === 'object' && !Array.isArray(p) && (typeof p.sessionId !== 'string' || !p.sessionId))
      && closures.some(row => row.chronology < closure.chronology && (row.order_ids.includes(order.client)
        || (order.beforeResume.includes(row.session_id) && (order.session === row.session_id || aliases.some(a => a.id === order.session && a.session_id === row.session_id)))))
    const candidates = !closure || listed || order.beforeResume.includes(id) ? [{ ...order, claimedSale }] : []
    const selected = selectSessionPayments(candidates, { sessionIds, closed: listed, claimed })
    return { count: selected.count, byMethod: deriveRejected(selected.orders).byMethod }
  }
  const sessionsOf = (order: ReceivedOrder) => {
    const payments = Array.isArray(order.payments) ? order.payments : []
    const ids = [order.session, ...payments.map(payment => payment?.sessionId)].filter((id): id is string => typeof id === 'string' && !!id)
    const candidates = new Set<string>([...ids.map(id => aliases.find(row => row.id === id)?.session_id ?? id),
      ...closures.filter(row => row.order_ids.includes(order.client)).map(row => row.session_id)])
    return [...candidates].filter(id => {
      if (closures.some(row => row.session_id === id && row.order_ids.includes(order.client))) return true
      const { count, byMethod } = contribution(order, id)
      return count > 0 || Object.keys(byMethod).length > 0
    })
  }
  if (mode === 'undo') {
    // Only orders apply marked: an order tally-ledger-resolve marked itself has no tally_rejected_by.
    const orders: Order[] = await knex('order').select(columns).whereNull('deleted_at')
      .whereRaw("metadata->>'tally_rejected_by' = 'backfill'").orderBy('id')
    const commands: { id: string; order_id: string }[] = await knex('tally_command').where({ type: 'order.create', status: 'rejected' }).whereNull('deleted_at')
      .select('id', knex.raw("result->'error'->'data'->>'orderId' as order_id"))
    for (const order of orders) order.sessions = sessionsOf(order)
    for (const order of orders) order.command = commands.find(row => row.order_id === order.id)?.id ?? 'none'
    const before = await figuresOf(container, orders)
    for (const { id } of orders) await service.updateOrders(id, { metadata: { tally_rejected: '', tally_rejected_by: '' } })
    report(logger, orders, before, await figuresOf(container, orders))
    logger.info(`${PREFIX} (undo): unmarked ${orders.length} order(s)`)
    return
  }
  const rows: { id: string; order_id: string | null }[] = await knex('tally_command')
    .select('id', knex.raw("result->'error'->'data'->>'orderId' as order_id")).where({ type: 'order.create', status: 'rejected' })
    .whereRaw("result->'error'->>'code' = 'platform_error'")
    .whereRaw("result->'error'->'data'->>'platformCode' = 'TALLY_ADMIN_REJECTED'")
    .whereNull('deleted_at')
  const marks = new Map<string, Order>()
  let already = 0, live = 0, missing = 0, unnamed = 0
  for (const { id, order_id: orderId } of rows) {
    // Never guess the order of a rejection that does not name one.
    if (orderId === null) { unnamed++; logger.warn(`${PREFIX}: skipped: no orderId (command ${id})`); continue }
    const order = await knex('order').where({ id: orderId }).whereNull('deleted_at')
      .first('status', knex.raw("metadata->>'tally_rejected' as rejected"), ...columns)
    if (!order) { missing++; continue }
    if (order.status !== 'canceled') {
      live++
      logger.warn(`tally_ledger_backfill_rejected: command ${id} is rejected but its order ${orderId} is ${order.status}; left unmarked`)
      continue
    }
    // The same test register figures use to skip a marked order.
    if (order.rejected === 'true' || marks.has(orderId)) { already++; continue }
    marks.set(orderId, { ...order, id: orderId, command: id, sessions: sessionsOf(order) })
  }
  const orders = [...marks.values()]
  const before = await figuresOf(container, orders)
  let after: Map<string, Figures>
  if (mode === 'apply') {
    // Only the marker keys, which the order module merges: this script does not hold the sale lock.
    for (const { id } of orders) await service.updateOrders(id, { metadata: { tally_rejected: true, tally_rejected_by: 'backfill' } })
    after = await figuresOf(container, orders)
  } else {
    // As if the marks were written: each marked order's payments and sale leave the figures of each session that counts it.
    after = new Map([...before].map(([session, figures]) => [session, figures &&
      { ...figures, expected: { ...figures.expected }, variance: figures.variance && { ...figures.variance } }]))
    for (const order of orders) for (const id of order.sessions) {
      const figures = after.get(id)
      if (!figures) continue
      const { count, byMethod } = contribution(order, id)
      figures.salesCount -= count
      for (const [method, amount] of Object.entries(byMethod)) {
        figures.expected[method] = (figures.expected[method] ?? 0) - amount
        // A variance is counted less expected, for the methods counted.
        if (figures.variance?.[method] !== undefined) figures.variance[method] += amount
      }
    }
  }
  report(logger, orders, before, after)
  logger.info(`${mode === 'apply' ? `${PREFIX}: marked` : `${PREFIX} (dry run): would mark`} ${orders.length} order(s), ` +
    `skipped ${already + live + missing + unnamed} (already marked ${already}, not canceled ${live}, missing ${missing}, no orderId ${unnamed})`)
}

// Per method, with the guard register figures use for a malformed tally_payments row.
function amounts(payments: unknown) {
  const sums: Record<string, number> = {}
  for (const payment of Array.isArray(payments) ? payments : []) {
    if (typeof payment?.method !== 'string' || !payment.method.length || !Number.isSafeInteger(payment.amountMinor)) continue
    sums[payment.method] = (sums[payment.method] ?? 0) + payment.amountMinor
  }
  return sums
}

async function figuresOf(container: ExecArgs['container'], orders: Order[]) {
  const sessions = [...new Set(orders.flatMap(order => order.sessions))]
  return new Map(await Promise.all(sessions.map(async id => [id, await loadSessionFigures(container, id)] as const)))
}

function report(logger: { info(line: string): void }, orders: Order[], before: Map<string, Figures>, after: Map<string, Figures>) {
  for (const order of orders.filter(order => order.command)) {
    const paid = Object.entries(amounts(order.payments)).map(([method, amount]) => `${method} ${amount}`).join(', ')
    logger.info(`${PREFIX}: command ${order.command}, order ${order.id}, session ${order.session ?? 'none'}: ${paid || 'no payments'}`)
  }
  for (const id of [...before.keys()].sort()) {
    const ids = orders.filter(order => order.sessions.includes(id)).map(order => order.id).join(', ')
    const [b, a] = [before.get(id), after.get(id)]
    if (!b || !a) { logger.info(`${PREFIX}: session ${id} (not found): orders ${ids}`); continue }
    const methods = [...new Set(['cash', ...Object.keys(b.expected).sort(), ...Object.keys(a.expected).sort()])]
    const expected = methods.map(method => `${method} ${b.expected[method] ?? 0} -> ${a.expected[method] ?? 0}`).join(', ')
    const variance = Object.keys(b.variance ?? {}).sort().map(method => `${method} ${b.variance?.[method]} -> ${a.variance?.[method] ?? 0}`)
    logger.info(`${PREFIX}: session ${id} (${b.variance ? 'closed' : 'open'}): expected ${expected}; ` +
      `salesCount ${b.salesCount} -> ${a.salesCount}; ${b.variance ? `variance ${variance.join(', ')}; ` : ''}orders ${ids}`)
  }
  const loose = orders.filter(order => !order.sessions.length).map(order => order.id)
  if (loose.length) logger.info(`${PREFIX}: no session: orders ${loose.join(', ')}`)
}
