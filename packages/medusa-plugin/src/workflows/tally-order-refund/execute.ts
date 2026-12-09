import { randomUUID } from 'node:crypto'
import type { Knex } from '@medusajs/framework/mikro-orm/knex'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, MedusaError, generateEntityId } from '@medusajs/framework/utils'
import type { CommandEnvelope, CommandResult } from '@tallyui/core' with { 'resolution-mode': 'import' }
import { TALLY_LEDGER_MODULE } from '../../modules/tally-ledger'
import type TallyLedgerModuleService from '../../modules/tally-ledger/service'
import { parseCommandResult } from '../../modules/tally-ledger/command-result'
import { sessionTakesMoney } from '../../modules/tally-register/session-open'
import { mayApproveVariance } from '../../policies/manager'
import type { ExecuteOutcome } from '../tally-order-create/execute'
import { commandFingerprint } from '../tally-order-create/fingerprint'
import { SYSTEM_PROVIDER_ID } from '../tally-order-create/resume'
import { saleChannelId } from '../tally-order-create/sale-region'
import { currencyDecimals, minorToMajor } from '../tally-order-create/money'
import { envelopeErrors, MAX_PAYLOAD_ERRORS } from '../tally-order-create/payload-shape'
import { clientTimeStageErrors } from '../client-time'
import { refundPayloadErrors } from './payload-shape'
import { asSoldSplit, returnedQuantity, type SoldItem } from './as-sold'
import { placeRounding, refundRoundingRefusal, storedCashRoundings, type CashRounding, type RefundPayloadWithRounding } from './cash-rounding'
import { medusaSumMinor, priceRefund, refundMoneyMinor, takesEveryLine, type PricedLine, type RefundableLine } from './price'
import { splitRefund, type SplitEntry, type TillTender } from './split'
import { beginReturn, cancelOrphanReturn, cancelReturn, findOrphanReturns, findOwnOpenReturn, moneyStep, receiveStep,
  requestedReturnUnits, requestReturn } from './workflow'
import { moveOrderRefund } from './admin'

type Raw = { value: string }
type RefundRow = { id: string; client_refund_id: string; command_id: string; order_id: string; session_id: string
  status: 'in_progress' | 'applied' | 'needs_admin'; lines: PricedLine[]; shipping_minor: string | number
  cash_rounding_minor: string | number
  total_minor: string | number; reason: string; by_method: Record<string, number>; refunds: SplitEntry[]
  return_id: string | null; received_at: Date | null; medusa_refund_id: string | null; money_started_at: Date | null }
type Run = { outcome: ExecuteOutcome; keepClaim: boolean }
// A refund that failed before its money left no row (undo deletes it), so it is never counted.
const COUNTED_REFUND_STATUSES = ['in_progress', 'applied', 'needs_admin'] as const
// Admin refunds before the first till refund of a non-till order cannot be till money: no till refund of it exists yet.
const PRE_TILL_REFUND_REASON = 'Admin refund before the first till refund of this order'
/** The per-order refund lock (ADR 0026 decision 2), held to the end of `trx`. Re-entrant: the holder taking it again gets true. */
const takeOrderLock = async (trx: Knex.Transaction, orderId: string): Promise<boolean> =>
  (await trx.raw("select pg_try_advisory_xact_lock(hashtext('tally_refund'), hashtext(?)) as locked", [orderId])).rows[0].locked
/** #573: the lock lives on trx's backend; once that dies a retry can take it, so the run stops before its next write. */
class LockLost extends Error {}
const probe = async (trx: Knex.Transaction, orderId: string) => { if (!await takeOrderLock(trx, orderId).catch((error: Error) => {
  throw new LockLost(`order lock lost: ${error.message}`) })) throw new LockLost(`order lock lost: order ${orderId}`) }
const moneyUnconfirmedMessage = "An earlier attempt at this refund may still be running: wait a few minutes, then look at the order's refunds in Medusa. A till sale is paid through Medusa's manual payment, so Medusa only records a refund and sends no money; the till hands the money back. If Medusa shows this refund, use tally-ledger-resolve apply <medusaRefundId>. If it does not, use tally-ledger-resolve resume money-not-sent to record it. Do this before the register session closes: until then the session's expected figures leave this refund out, so the count will not match (cash shows short by the refund's cash part)."
const providerResumeMessage = (providerId: string) =>
  `This sale's payment uses provider ${providerId}, not Medusa's manual payment, so a refund through Medusa would go to that provider and could pay twice. Refund it in Medusa Admin, then use tally-ledger-resolve apply <medusaRefundId>. See medusapos/app#576.`
// A web order's units the customer has not received. Medusa's own guard is quantity <= fulfilled - return requested, so once
// one unit is received (or dismissed) it accepts a return beyond the fulfilled units: the plugin's not_fulfilled check is the guard.
const NOT_FULFILLED_MESSAGE = "This order's items haven't been handed over yet, so the till can't take them back. Refund it in Medusa Admin."
const sessionClosedMessage = (id: string) =>
  `session_closed: refund ${id} did not finish before its register session closed; this run moved no money and no stock. Check the order's refunds in Medusa Admin and finish it there.`

/** What a refund needs of a Medusa order, in minor units. */
export interface RefundOrder {
  salesChannelId?: string
  cashRoundings: CashRounding[]
  id: string; state?: string; tillId?: string; decimals: number; locationId?: string; tenders: TillTender[]
  lines: (RefundableLine & { fulfilledQuantity: number })[]; linesMoneyMinor: number | null; shippingMinor: number; payment: { id: string; providerId: string; amountMinor: number; capturedMinor: number; refundedMinor: number } | null
}

const rejected = (id: string, code: string, message: string, data?: Record<string, unknown>): ExecuteOutcome =>
  ({ kind: 'result', result: { id, status: 'rejected', error: { code, message, ...(data ? { data } : {}) } } as CommandResult })

export async function loadRefundOrder(container: MedusaContainer, orderId: string): Promise<RefundOrder | null> {
  const { data: [order] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'order', fields: [
    'id', 'sales_channel_id', 'status', 'is_draft_order', 'currency_code', 'metadata', 'total', 'items.id', 'items.quantity', 'items.raw_total',
    'items.raw_tax_total', 'items.metadata', 'shipping_methods.raw_total', 'fulfillments.location_id', 'fulfillments.canceled_at',
    'payment_collections.payments.id', 'payment_collections.payments.provider_id', 'payment_collections.payments.raw_amount', 'payment_collections.payments.canceled_at',
    'payment_collections.payments.captures.raw_amount', 'payment_collections.payments.refunds.raw_amount', 'items.detail.return_requested_quantity',
    'items.detail.return_received_quantity', 'items.detail.return_dismissed_quantity', 'items.detail.fulfilled_quantity', 'items.raw_unit_price',
    'items.is_tax_inclusive', 'items.tax_lines.rate', 'items.adjustments.raw_amount', 'items.adjustments.is_tax_inclusive',
  ], filters: { id: orderId } })
  if (!order) return null
  const decimals = currencyDecimals(order.currency_code)
  const metadata = (order.metadata ?? {}) as Record<string, unknown>
  const payment = (order.payment_collections ?? []).flatMap(collection => collection?.payments ?? [])
    .find(candidate => candidate && candidate.canceled_at == null)
  const fulfillment = (order.fulfillments ?? []).find(candidate => candidate && candidate.canceled_at == null)
  const tillId = typeof metadata.tally_client_id === 'string' && metadata.tally_client_id.length ? metadata.tally_client_id : undefined
  const tenders = tillId && Array.isArray(metadata.tally_payments) ? metadata.tally_payments as Record<string, unknown>[] : []
  return {
    id: order.id, decimals, tillId, salesChannelId: order.sales_channel_id ?? undefined,
    cashRoundings: tillId ? storedCashRoundings(metadata) : [],
    state: order.is_draft_order ? 'draft' : order.status === 'draft' || order.status === 'canceled' ? order.status : undefined,
    locationId: fulfillment?.location_id ?? undefined,
    // The till's own payment id is clientPaymentId (order.create's payload).
    tenders: tenders.map(tender => ({ ...tender, id: tender.clientPaymentId ?? tender.id }) as TillTender),
    lines: (order.items ?? []).filter(item => item !== null).filter(item => !item.metadata?.tally_fee_uuid).map(item => ({ id: item.id, quantity: Number(item.quantity),
      returnedQuantity: returnedQuantity(item), fulfilledQuantity: Number(item.detail?.fulfilled_quantity ?? 0),
      ...asSoldSplit(item as unknown as SoldItem, decimals) })),
    ...refundMoneyMinor(decimals, payment ? (payment.raw_amount as unknown as Raw).value : null,
      (order.shipping_methods ?? []).map(method => (method?.raw_total as unknown as Raw).value),
      (order.items ?? []).filter(item => item?.metadata?.tally_fee_uuid).map(item => (item!.raw_total as unknown as Raw).value)),
    payment: payment ? { id: payment.id, providerId: payment.provider_id, amountMinor: medusaSumMinor(decimals, [(payment.raw_amount as unknown as Raw).value]),
      // Medusa's system provider only authorises; capture rows record what was actually paid.
      capturedMinor: medusaSumMinor(decimals, (payment.captures ?? []).map(capture => (capture?.raw_amount as unknown as Raw).value)),
      refundedMinor: medusaSumMinor(decimals, (payment.refunds ?? []).map(refund => (refund?.raw_amount as unknown as Raw).value)) } : null,
  }
}

export function refundResult(id: string, row: Pick<RefundRow, 'id' | 'total_minor' | 'cash_rounding_minor' | 'by_method' | 'refunds'>): CommandResult {
  const totalMinor = Number(row.total_minor) + Number(row.cash_rounding_minor ?? 0)
  // Only a row with no till tender reports a refund to its own payment (TallyUI #1914).
  return { id, status: 'applied', refund: { totalMinor, byMethod: row.by_method,
    ...(Object.keys(row.by_method).length === 0 && totalMinor > 0 ? { ownPaymentMinor: totalMinor } : {}),
    refunds: row.refunds.map((entry, n) => ({ id: `${row.id}:${n}`, paymentId: entry.paymentId, totalMinor: entry.totalMinor, state: 'succeeded' })) },
  } as CommandResult
}

/** Medusa refunds the plugin records (rows with their refund, live baselines): one figure for the up-front refusal and the parks (#547). */
export async function recordedRefundsMinor(db: Knex, order: Pick<RefundOrder, 'id' | 'decimals'>, paymentId: string): Promise<number> {
  const [{ sum }] = await db('tally_refund').where({ order_id: order.id }).whereNotNull('medusa_refund_id').sum({ sum: 'total_minor' })
  const { metadata } = await db('order').where({ id: order.id }).first('metadata')
  const baselines = await db('refund').where({ payment_id: paymentId }).whereNull('deleted_at')
    .whereIn('id', (metadata?.tally_refund_baselines ?? []).map((entry: { refundId: string }) => entry.refundId))
    .whereNotIn('id', db('tally_refund').whereNotNull('medusa_refund_id').select('medusa_refund_id')).select('raw_amount')
  return Number(sum ?? 0) + medusaSumMinor(order.decimals, baselines.map(refund => refund.raw_amount.value))
}

/** ADR-038's refusal for a failure that left nothing in Medusa: platform_error for Medusa's own errors, internal_error for a
 *  plugin bug; anything else stays transient. */
function failedOutcome(container: MedusaContainer, id: string, error: Error): ExecuteOutcome {
  if (MedusaError.isMedusaError(error)) {
    return rejected(id, 'platform_error', `${error.type}: ${error.message}`, { platformCode: error.type, platformMessage: error.message })
  }
  if (!(error instanceof TypeError || error instanceof RangeError)) return { kind: 'transient', id, message: error.message }
  const correlationId = randomUUID()
  container.resolve(ContainerRegistrationKeys.LOGGER).error(`tally order.refund ${id} internal error ${correlationId}: ${error.stack}`)
  return rejected(id, 'internal_error', `Internal error (ref ${correlationId})`, { correlationId })
}

/**
 * Runs a refund under the per-order lock and the session row lock (ADR 0026 decisions 2 and 6), held to the end so no
 * other refund of the order and no close of the session interleaves. With a payload it starts or resumes that
 * clientRefundId; without one (the resolve script) it resumes the command's own row.
 * #543 window 2: a started run's command row survives a lease takeover (a till retry that finds the order locked and the
 * command's refund row begun keeps it); only the lock holder writes the outcome, by command id, so its result still lands.
 */
async function runLocked(container: MedusaContainer, ctx: { id: string; claimToken: string; actorId?: string
  order: RefundOrder; payload?: RefundPayloadWithRounding; row?: RefundRow }): Promise<Run> {
  const { id, claimToken, order, payload } = ctx
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const ledger = container.resolve<TallyLedgerModuleService>(TALLY_LEDGER_MODULE)
  const busy: Run = { outcome: { kind: 'in_progress', id }, keepClaim: false }
  return knex.transaction(async trx => {
    if (!await takeOrderLock(trx, order.id)) {
      // Read without the lock: the row is inserted outside the transaction, so a started run's row is visible.
      const started = payload && await trx('tally_refund').where({ command_id: id }).first('id')
      return started ? { ...busy, keepClaim: true } : busy
    }
    try {
      await ledger.assertClaim(id, claimToken)
    } catch (error) {
      if (MedusaError.isMedusaError(error) && error.type === MedusaError.Types.CONFLICT) return busy
      throw error
    }
    let row: RefundRow | undefined = await trx('tally_refund').where(payload ? { client_refund_id: payload.clientRefundId } : { command_id: id }).first()
    const sessionId = row ? row.session_id : payload!.sessionId
    const { rows: [session] } = await trx.raw(`select id, register_id, status from tally_register_session where id = coalesce(
      (select id from tally_register_session where id = ?), (select session_id from tally_register_session_alias where id = ?)) for update`,
    [sessionId, sessionId])
    if (payload && row && row.command_id !== id) {
      // Amendment 3: an applied clientRefundId under a new command is reconciled by the till; one still running is in progress.
      if (row.status !== 'applied') return busy
      return { outcome: rejected(id, 'invalid_payload', `clientRefundId: ${payload.clientRefundId} is already refund ${row.id}`), keepClaim: false }
    }
    // A parked row whose command park never landed (a takeover before the row insert, or a crash between the two parks) is
    // parked again by command id. No money step runs here: it returns before sessionTakesMoney, pricing, the insert and runSteps.
    if (row?.status === 'needs_admin' && row.command_id === id) {
      return parkRefund(container, { id, row, trx }, 'park', "This refund was parked, but the park did not reach the ledger. Check the order's Medusa refunds, then use tally-ledger-resolve resume or apply.", 'park_unrecorded')
    }
    if (row?.status === 'needs_admin') return busy
    if (row?.status === 'applied') {
      const result = refundResult(id, row)
      if (await takeOrderLock(trx, order.id)) await ledger.completeByCommand(id, result)
      return { outcome: { kind: 'result', result }, keepClaim: true }
    }
    const takesMoney = await sessionTakesMoney(session, async (sql, params) => (await trx.raw(sql, params)).rows)
    if (row && !takesMoney) return parkRefund(container, { id, row, trx }, 'session', sessionClosedMessage(row.id), 'session_closed')
    if (!row && payload) {
      if (!takesMoney || session.status !== 'open' || session.register_id !== payload.registerId) {
        return { outcome: rejected(id, 'no_open_session', 'This refund needs an open session of its register.', { sessionId: payload.sessionId }), keepClaim: false }
      }
      // Every refund of the order already started counts, so a refund still running or parked is never priced twice. The
      // order is read again under the lock, so its refunded money includes a refund that finished while this one waited.
      const earlier = await trx('tally_refund').where({ order_id: order.id }).whereIn('status', COUNTED_REFUND_STATUSES)
        .select('command_id', 'lines', 'shipping_minor', 'refunds', 'total_minor', 'medusa_refund_id', 'money_started_at', 'cash_rounding_minor',
          'return_id', 'received_at') as RefundRow[]
      // Earlier rows' units not yet in Medusa's returned quantity (no return, or its request change not confirmed) are not
      // free either. Read before the order: a request confirmed between the two reads over-refuses, never under-counts.
      const requested = order.tillId ? new Map<string, Map<string, number>>() : await requestedReturnUnits(container,
        earlier.filter(entry => entry.return_id && !entry.received_at).map(entry => entry.return_id!))
      const current = await loadRefundOrder(container, order.id) ?? order
      const roundingMinor = payload.cashRoundingMinor ?? 0
      const refusal = refundRoundingRefusal({ requestedMinor: roundingMinor, storedMinor: current.cashRoundings.reduce((sum, entry) => sum + entry.minor, 0),
        emptiesLines: takesEveryLine(current.lines, earlier, payload.lines),
        earlierRoundingMinor: earlier.reduce((sum, entry) => sum + Number(entry.cash_rounding_minor), 0) })
      if (refusal) return { outcome: rejected(id, refusal.code, refusal.message, refusal.data), keepClaim: false }
      // An authorisation alone cannot fund a refund; refuse before writing the baseline or starting a return.
      if (!current.tillId && current.payment && current.payment.capturedMinor <= 0) {
        return { outcome: rejected(id, 'nothing_to_refund', "This order's payment has no captured money to refund."), keepClaim: false }
      }
      if (!current.tillId && !earlier.length && current.payment) {
        const { metadata } = await knex('order').where({ id: order.id }).first('metadata')
        const known = new Set((metadata?.tally_refund_baselines ?? []).map((entry: { refundId: string }) => entry.refundId))
        const refunds = await knex('refund').where({ payment_id: current.payment.id }).whereNull('deleted_at')
          .select('id', 'raw_amount', knex.raw('exists (select 1 from tally_refund where medusa_refund_id = refund.id) as till_money'))
        const baselines = refunds.filter(refund => !refund.till_money && !known.has(refund.id)).map(refund => ({
          refundId: refund.id, amountMinor: medusaSumMinor(current.decimals, [refund.raw_amount.value]),
          at: new Date().toISOString(), reason: PRE_TILL_REFUND_REASON,
        }))
        if (baselines.length) await knex('order').where({ id: order.id }).update({ metadata: knex.raw(`jsonb_set(coalesce(metadata, '{}'::jsonb),
          '{tally_refund_baselines}', coalesce(metadata->'tally_refund_baselines', '[]'::jsonb) || ?::jsonb)`, [JSON.stringify(baselines)]) })
      }
      const recorded = current.payment ? await recordedRefundsMinor(trx, order, current.payment.id) : 0
      const price = priceRefund({ lines: current.lines, linesMoneyMinor: current.linesMoneyMinor, shippingMinor: current.shippingMinor,
        earlier: earlier.map(entry => ({ lines: entry.lines, shippingMinor: Number(entry.shipping_minor), medusaRefundId: entry.medusa_refund_id,
          totalMinor: Number(entry.total_minor) })),
        paidMinor: current.payment?.amountMinor ?? null,
        outsideRefundsMinor: current.payment ? Math.max(0, current.payment.refundedMinor - recorded) : 0,
        unrecorded: earlier.filter(entry => entry.medusa_refund_id === null && entry.money_started_at !== null && Number(entry.total_minor) > 0)
          .map(entry => ({ commandId: entry.command_id, totalMinor: Number(entry.total_minor) })),
        // Medusa refuses refunds above the captured amount on the order's own payment.
        refundableMoneyMinor: current.payment ? (current.tillId ? current.payment.amountMinor : current.payment.capturedMinor) - current.payment.refundedMinor
          - earlier.filter(entry => entry.medusa_refund_id === null).reduce((sum, entry) => sum + Number(entry.total_minor), 0) : null,
        request: { ...payload, totalMinor: payload.totalMinor - roundingMinor } })
      if (price.ok === false) {
        const { code, message, data } = price.error
        // The till's totals include the rounding that pricing excludes.
        return { outcome: rejected(id, code, message, code === 'amount_mismatch' && roundingMinor !== 0
          ? { ...data, expectedMinor: Number(data!.expectedMinor) + roundingMinor, serverMinor: Number(data!.serverMinor) + roundingMinor } : data), keepClaim: false }
      }
      // After the capture check and pricing, so their sentences win. A till sale is fulfilled at create.
      const unreflected = (lineId: string) => earlier.filter(entry => !entry.received_at).reduce((sum, entry) => sum + Math.max(0,
        (entry.lines ?? []).filter(line => line.orderLineId === lineId).reduce((units, line) => units + line.quantity, 0)
          - (entry.return_id ? requested.get(entry.return_id)?.get(lineId) ?? 0 : 0)), 0)
      const unfulfilled = (line: PricedLine) => { const held = current.lines.find(entry => entry.id === line.orderLineId)
        return line.quantity > (held ? held.fulfilledQuantity - held.returnedQuantity - unreflected(line.orderLineId) : 0) }
      if (!current.tillId && price.lines.some(unfulfilled)) {
        return { outcome: rejected(id, 'order_state', NOT_FULFILLED_MESSAGE, { reason: 'not_fulfilled' }), keepClaim: false }
      }
      let refunds: SplitEntry[], byMethod: Record<string, number>
      if (current.tillId) {
        const split = splitRefund({ orderId: order.id, tenders: order.tenders, earlier: earlier.flatMap(entry => entry.refunds),
          totalMinor: price.totalMinor, destination: payload.destination })
        const placement = placeRounding({ orderId: order.id, refunds: split.refunds, roundings: current.cashRoundings, roundingMinor })
        if (placement.ok === false) return { outcome: rejected(id, placement.error.code, placement.error.message, placement.error.data), keepClaim: false }
        refunds = placement.refunds
        byMethod = placement.byMethod
      } else {
        refunds = price.totalMinor > 0 ? [{ paymentId: current.payment!.id, method: current.payment!.providerId, totalMinor: price.totalMinor }] : []
        byMethod = {}
      }
      const fields = { id: generateEntityId(undefined, 'tref'), client_refund_id: payload.clientRefundId, command_id: id,
        order_id: order.id, session_id: session.id, status: 'in_progress' as const, lines: price.lines,
        shipping_minor: payload.shippingMinor, adjustment_minor: payload.adjustmentMinor, total_minor: price.totalMinor,
        cash_rounding_minor: roundingMinor, reason: payload.reason, by_method: byMethod, refunds }
      // Outside the transaction: the row must outlive a rollback once Medusa has been written to.
      await knex('tally_refund').insert({ ...fields, lines: JSON.stringify(fields.lines), by_method: JSON.stringify(fields.by_method),
        refunds: JSON.stringify(fields.refunds) })
      row = { ...fields, return_id: null, received_at: null, medusa_refund_id: null, money_started_at: null }
    }
    if (!row) throw new Error(`No refund row for command ${id}`)
    return runSteps(container, { ...ctx, row, trx })
  })
}

async function parkRefund(container: MedusaContainer, { id, row, trx }: { id: string; row: RefundRow; trx: Knex.Transaction },
  step: string, message: string, reason?: 'refund_unrecorded' | 'session_closed' | 'park_unrecorded' | 'money_unconfirmed'): Promise<Run> {
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const ledger = container.resolve<TallyLedgerModuleService>(TALLY_LEDGER_MODULE)
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  await probe(trx, row.order_id)
  await knex('tally_refund').where({ id: row.id }).update({ status: 'needs_admin', updated_at: knex.fn.now() })
  const parked = await takeOrderLock(trx, row.order_id) && await ledger.markNeedsAdminByCommand(id, { orderId: row.order_id,
    clientRefundId: row.client_refund_id, refundId: row.id, step, message, ...(reason ? { reason } : {}) })
  if (parked) logger.error(`tally order.refund needs admin: command ${id}, refund ${row.id}, step ${step}: ${message}`)
  else logger.warn(`tally order.refund: claim lost while parking command ${id} (refund ${row.id}, step ${step}: ${message})`)
  return { outcome: { kind: 'in_progress', id }, keepClaim: true }
}

async function runSteps(container: MedusaContainer, ctx: { id: string; claimToken: string; actorId?: string; order: RefundOrder
  row: RefundRow; trx: Knex.Transaction }): Promise<Run> {
  const { id, claimToken, actorId, order, row } = ctx
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const ledger = container.resolve<TallyLedgerModuleService>(TALLY_LEDGER_MODULE)
  const write = (fields: Record<string, unknown>) => knex('tally_refund').where({ id: row.id }).update({ ...fields, updated_at: knex.fn.now() })
  const park = (step: string, message: string, reason?: 'refund_unrecorded' | 'money_unconfirmed') => parkRefund(container, ctx, step, message, reason)
  const lines = row.lines.map(({ orderLineId, quantity, restock }) => ({ orderLineId, quantity, restock }))
  // A failure before anything is in Medusa (or after the begun return was cancelled) leaves no row and no claim.
  const undo = async (error: Error): Promise<Run> => {
    await probe(ctx.trx, order.id)
    await knex('tally_refund').where({ id: row.id }).delete()
    return { outcome: failedOutcome(container, id, error), keepClaim: false }
  }
  // Never refund twice: Medusa must show no more refunded on the payment than the rows that recorded a refund. Checked before
  // the receive, so stock never moves when the money won't, and again before the money, for a resume past the receive.
  const unrecorded = async (): Promise<{ paymentId: string; message: string | null }> => {
    const fresh = await loadRefundOrder(container, order.id)
    if (!fresh?.payment) throw new Error(`Order ${order.id} has no payment to refund`)
    const recorded = await recordedRefundsMinor(knex, order, fresh.payment.id)
    return { paymentId: fresh.payment.id, message: fresh.payment.refundedMinor > recorded
      ? `refund_unrecorded: payment ${fresh.payment.id} shows ${fresh.payment.refundedMinor} refunded, tally_refund records ${recorded}` : null }
  }
  let step = 'return'
  try {
    let begun = false
    if (lines.length && !row.return_id) {
      if (!order.locationId) throw new MedusaError(MedusaError.Types.INVALID_DATA, `Order ${order.id} has no stock location`)
      // A run that died between the begin and the record left its tagged return open: record that one, never a second.
      await probe(ctx.trx, order.id)
      let returnId = await findOwnOpenReturn(container, { orderId: order.id, refundRowId: row.id })
      // A death inside the begin left an orphan the request cannot run on: cancel it, so Admin never shows it open.
      if (!returnId) {
        await probe(ctx.trx, order.id)
        for (const orphanId of await findOrphanReturns(container, { orderId: order.id, refundRowId: row.id })) {
          await probe(ctx.trx, order.id)
          try {
            await cancelOrphanReturn(container, { returnId: orphanId, actorId })
          } catch (error) {
            if (error instanceof LockLost) throw error
            return await park('return', `orphan return ${orphanId} could not be cancelled: ${error.message}`)
          }
        }
        await probe(ctx.trx, order.id)
      }
      try {
        returnId ??= await beginReturn(container, { orderId: order.id, locationId: order.locationId, actorId, note: row.reason,
          refundRowId: row.id })
      } catch (error) {
        if (error instanceof LockLost) throw error
        return await undo(error)
      }
      // Recorded at once, so a resume reuses this return and never begins a second one.
      await probe(ctx.trx, order.id)
      await write({ return_id: returnId })
      row.return_id = returnId
      begun = true
    }
    if (lines.length && !row.received_at) {
      await probe(ctx.trx, order.id)
      try {
        await requestReturn(container, { returnId: row.return_id!, lines, actorId })
      } catch (error) {
        await probe(ctx.trx, order.id)
        if (!begun) throw error
        try {
          await cancelReturn(container, row.return_id!)
        } catch (cancelError) {
          // A return that could not be cancelled is left for an admin; a resume reuses it.
          return await park('return', `${error.message} (return ${row.return_id} left open: ${cancelError.message})`)
        }
        return await undo(error)
      }
    }
    step = 'receive'
    if (lines.length && !row.received_at) {
      const check = await unrecorded()
      if (check.message) return await park(step, check.message, 'refund_unrecorded')
      await probe(ctx.trx, order.id)
      await receiveStep(container, { returnId: row.return_id!, lines, actorId })
      await write({ received_at: new Date() })
    }
    step = 'refund'
    // #546: a stock-only return moves no money.
    if (!row.medusa_refund_id && Number(row.total_minor) > 0) {
      const check = await unrecorded()
      if (check.message) return await park(step, check.message, 'refund_unrecorded')
      if (row.money_started_at) return await park(step, moneyUnconfirmedMessage, 'money_unconfirmed')
      await probe(ctx.trx, order.id)
      await write({ money_started_at: row.money_started_at = new Date() })
      // Lock lost after the probe above: a retry read the marker still null, so paying here would pay twice.
      await probe(ctx.trx, order.id)
      const medusaRefundId = await moneyStep(container, { paymentId: check.paymentId,
        amount: minorToMajor(Number(row.total_minor), order.decimals), note: row.reason, actorId })
      await write({ medusa_refund_id: row.medusa_refund_id = medusaRefundId })
    }
    await probe(ctx.trx, order.id)
    await write({ status: 'applied' })
  } catch (error) {
    if (error instanceof LockLost) throw error
    // A moneyStep throw leaves the intent set: money_unconfirmed, never a guess that it failed.
    if (row.money_started_at && !row.medusa_refund_id) return park(step, `${error.message}. ${moneyUnconfirmedMessage}`, 'money_unconfirmed')
    return park(step, error.message)
  }
  const result = refundResult(id, row)
  if (await takeOrderLock(ctx.trx, order.id)) await ledger.completeByCommand(id, result)
  return { outcome: { kind: 'result', result }, keepClaim: true }
}

/** order.refund v1 (ADR-080, ADR 0026): shape, manager, order checks, claim, then the locked run. */
export async function executeOrderRefund(container: MedusaContainer, command: CommandEnvelope<unknown>, upperBound: number,
  actorId?: string): Promise<ExecuteOutcome> {
  const { id } = command
  const payload = command.payload as RefundPayloadWithRounding
  const errors = [...envelopeErrors(command), ...refundPayloadErrors(payload, command.version)].slice(0, MAX_PAYLOAD_ERRORS)
  if (errors.length) return rejected(id, 'invalid_payload', errors.join('; '))
  const timeErrors = clientTimeStageErrors(command, upperBound)
  if (timeErrors.length) return rejected(id, 'invalid_payload', timeErrors.join('; '))
  try {
    if (!await mayApproveVariance(container, actorId)) return rejected(id, 'forbidden', 'Only a manager may refund a sale.')
    const order = await loadRefundOrder(container, payload.orderId)
    if (!order) return rejected(id, 'not_till_order', 'This order was not taken at a till.')
    if (!order.tillId) {
      const options = container.resolve<TallyLedgerModuleService>(TALLY_LEDGER_MODULE).getPluginOptions()
      if (!order.salesChannelId || order.salesChannelId !== await saleChannelId(container.resolve(ContainerRegistrationKeys.QUERY), options)) {
        return rejected(id, 'not_till_order', 'This order was taken on another sales channel, so this till cannot refund it.')
      }
    }
    if (order.state) return rejected(id, 'order_state', `This order is ${order.state}.`, { state: order.state })
    if (order.payment && order.payment.providerId !== SYSTEM_PROVIDER_ID) return rejected(id, 'order_state', `This sale was paid through ${order.payment.providerId}, not the till's manual payment, so the till cannot refund it. Refund it in Medusa Admin.`, { paymentProvider: order.payment.providerId })
    if (!order.tillId && payload.destination !== 'original_method') return rejected(id, 'order_state',
      'This order was not paid at a till, so its refund goes back to its own payment, not to cash.', { reason: 'own_payment_only' })
    const ledger = container.resolve<TallyLedgerModuleService>(TALLY_LEDGER_MODULE)
    const fingerprint = commandFingerprint(command)
    let claim: Awaited<ReturnType<TallyLedgerModuleService['claim']>>
    try {
      claim = await ledger.claim({ id, type: command.type, fingerprint })
    } catch (error) {
      if (MedusaError.isMedusaError(error) && error.type === MedusaError.Types.CONFLICT) return { kind: 'in_progress', id }
      throw error
    }
    if (!claim.claimed) {
      if (claim.command.fingerprint !== fingerprint) return rejected(id, 'idempotency_mismatch', `Command ${id} was already used for a different payload.`)
      if (claim.command.status === 'in_progress' || claim.command.status === 'needs_admin') return { kind: 'in_progress', id }
      const result = parseCommandResult(claim.command.result)
      return { kind: 'result', result: claim.command.status === 'applied' ? { ...result, status: 'duplicate' } : result }
    }
    let keepClaim = false
    try {
      const run = await runLocked(container, { id, claimToken: claim.claimToken, actorId, order, payload })
      keepClaim = run.keepClaim
      return run.outcome
    } finally {
      if (!keepClaim) {
        await ledger.release(id, claim.claimToken).catch((error: Error) =>
          container.resolve(ContainerRegistrationKeys.LOGGER).error(`Could not release command ${id}.`, error))
      }
    }
  } catch (error) {
    return { kind: 'transient', id, message: error.message }
  }
}

/**
 * The resolve script's order.refund actions (ADR 0026 decision 2), for a command parked needs_admin: `resume` runs the
 * missing steps (the never-twice check included), `apply` records the admin's own Medusa refund, `move` changes session first. There is no reject.
 */
export async function resolveOrderRefund(container: MedusaContainer, commandId: string, action: string,
  medusaRefundId?: string, moneyNotSent = false): Promise<ExecuteOutcome> {
  if (action === 'move') return moveOrderRefund(container, commandId, medusaRefundId)
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const row: RefundRow | undefined = await knex('tally_refund').where({ command_id: commandId }).first()
  if (!row) throw new Error(`Command ${commandId} has no refund row`)
  if (action !== 'resume' && action !== 'apply') {
    throw new Error(`Refund ${row.id} cannot be rejected${row.return_id ? `: its return ${row.return_id} has moved stock` : ''}; use resume or apply`)
  }
  const order = await loadRefundOrder(container, row.order_id)
  if (!order) throw new Error(`Order ${row.order_id} of refund ${row.id} is missing`)
  if (action === 'apply') {
    if (row.lines.length && row.received_at === null) throw new Error(`Refund ${row.id} has not been received; use resume`)
    if (!medusaRefundId || !order.payment) throw new Error('Usage: apply <medusaRefundId> (a refund on the order\'s payment)')
    if (row.medusa_refund_id && row.medusa_refund_id !== medusaRefundId) {
      throw new Error(`Refund ${row.id} already records Medusa refund ${row.medusa_refund_id}; use resume; nothing written`)
    }
    const refund = await knex('refund').where({ id: medusaRefundId, payment_id: order.payment.id }).whereNull('deleted_at').first('id', 'raw_amount')
    if (!refund) throw new Error(`Refund ${medusaRefundId} is not a refund of order ${order.id}'s payment; nothing written`)
    const minor = medusaSumMinor(order.decimals, [refund.raw_amount.value])
    if (minor !== Number(row.total_minor)) throw new Error(`Refund ${medusaRefundId} is ${minor}, refund ${row.id} is ${row.total_minor}; nothing written`)
    const result = refundResult(commandId, row)
    const sessionClosed = await knex.transaction(async trx => {
      const { rows: [{ locked }] } = await trx.raw("select pg_try_advisory_xact_lock(hashtext('tally_refund'), hashtext(?)) as locked", [order.id])
      if (!locked) throw new Error(`A refund of order ${order.id} is in progress; try again`)
      const { rows: [session] } = await trx.raw(`select id, register_id, status from tally_register_session where id = coalesce(
        (select id from tally_register_session where id = ?), (select session_id from tally_register_session_alias where id = ?)) for update`,
      [row.session_id, row.session_id])
      const other = await trx('tally_refund').where({ medusa_refund_id: medusaRefundId }).whereNot({ id: row.id }).first('id')
      if (other) throw new Error(`Refund ${medusaRefundId} is already recorded by refund ${other.id}; nothing written`)
      if (!await sessionTakesMoney(session, async (sql, params) => (await trx.raw(sql, params)).rows)) {
        await trx('tally_command').where({ id: commandId, status: 'needs_admin' }).update({ needs_admin_reason: JSON.stringify({
          orderId: row.order_id, clientRefundId: row.client_refund_id, refundId: row.id,
          step: 'session', reason: 'session_closed', message: sessionClosedMessage(row.id),
        }), updated_at: trx.fn.now() })
        return true
      }
      const rows = await trx('tally_refund').where({ id: row.id, status: 'needs_admin' })
        .update({ status: 'applied', medusa_refund_id: medusaRefundId, updated_at: trx.fn.now() })
      const commands = await trx('tally_command').where({ id: commandId, status: 'needs_admin' }).update({ status: 'applied',
        result: JSON.stringify(parseCommandResult(result)), needs_admin_reason: null, updated_at: trx.fn.now() })
      if (rows !== 1 || commands !== 1) throw new Error(`Command ${commandId} changed while resolving; nothing written`)
    })
    if (sessionClosed) throw new Error(`Refund ${row.id}'s register session is closed; moved no money and no stock; it stays parked (session_closed)`)
    return { kind: 'result', result }
  }
  if (order.payment && order.payment.providerId !== SYSTEM_PROVIDER_ID) {
    const message = providerResumeMessage(order.payment.providerId)
    await knex('tally_command').where({ id: commandId, status: 'needs_admin' }).update({ needs_admin_reason: JSON.stringify({ orderId: row.order_id,
      clientRefundId: row.client_refund_id, refundId: row.id, step: 'payment', reason: 'payment_provider', message }), updated_at: knex.fn.now() })
    throw new Error(`Refund ${row.id}: ${message} Moved no money and no stock; it stays parked (payment_provider)`)
  }
  if (moneyNotSent && (await knex('tally_command').where({ id: commandId }).first('needs_admin_reason'))?.needs_admin_reason?.reason !== 'money_unconfirmed') {
    throw new Error(`Refund ${row.id} is not parked money_unconfirmed; resume money-not-sent is only for that. Use tally-ledger-resolve resume, or apply <medusaRefundId>; nothing written`)
  }
  if (moneyNotSent) await knex.transaction(async trx => {
    if (!await takeOrderLock(trx, order.id)) throw new Error(`A refund of order ${order.id} is in progress; try again`)
    const payment = (await loadRefundOrder(container, order.id))?.payment
    if (payment && payment.refundedMinor > await recordedRefundsMinor(trx, order, payment.id)) {
      throw new Error(`Refund ${row.id}: Medusa shows a refund this row has not recorded; check it and use tally-ledger-resolve apply <medusaRefundId>; nothing written`)
    }
    await trx('tally_refund').where({ id: row.id }).update({ money_started_at: null, updated_at: trx.fn.now() })
  })
  const claimToken = randomUUID()
  const taken = await knex('tally_command').where({ id: commandId, status: 'needs_admin' })
    .update({ status: 'in_progress', claim_token: claimToken, needs_admin_reason: null, updated_at: knex.fn.now() })
  if (taken !== 1) throw new Error(`Command ${commandId} changed while resolving; nothing written`)
  await knex('tally_refund').where({ id: row.id }).update({ status: 'in_progress', updated_at: knex.fn.now() })
  const run = await runLocked(container, { id: commandId, claimToken, order, row: { ...row, status: 'in_progress' } })
  if (!run.keepClaim) {
    const ledger = container.resolve<TallyLedgerModuleService>(TALLY_LEDGER_MODULE)
    await knex('tally_refund').where({ id: row.id }).update({ status: 'needs_admin', updated_at: knex.fn.now() })
    await ledger.markNeedsAdmin(commandId, claimToken, { orderId: row.order_id, clientRefundId: row.client_refund_id,
      refundId: row.id, step: 'resume', message: 'The order was busy; resume again' })
    throw new Error(`A refund of order ${order.id} is in progress; try again`)
  }
  return run.outcome
}
