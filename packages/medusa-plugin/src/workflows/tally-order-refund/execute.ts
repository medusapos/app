import { randomUUID } from 'node:crypto'
import type { Knex } from '@medusajs/framework/mikro-orm/knex'
import type { BigNumberInput, MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, MathBN, MedusaError, generateEntityId } from '@medusajs/framework/utils'
import type { CommandEnvelope } from '@tallyui/core' with { 'resolution-mode': 'import' }
import { TALLY_LEDGER_MODULE } from '../../modules/tally-ledger'
import { CLAIM_LEASE_SECONDS, type default as TallyLedgerModuleService } from '../../modules/tally-ledger/service'
import { parseCommandResult, type CommandResult } from '../../modules/tally-ledger/command-result'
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
import { extraAfterUndone, unpaidMinor } from './extra-after-undone'
import { asSoldSplit, returnedQuantity, type SoldItem } from './as-sold'
import { placeRounding, refundRoundingRefusal, ROUNDING_UNPAYABLE_MESSAGE, storedCashRoundings, takeRoundingFromReaders, type CashRounding, type RefundPayloadWithRounding } from './cash-rounding'
import { medusaSumMinor, priceRefund, refundMoneyMinor, takesEveryLine, type PricedLine, type RefundableLine } from './price'
import { givenBack, splitRefund, type SplitEntry, type TillTender } from './split'
import { beginReturn, cancelOrphanReturn, cancelReturn, findOrphanReturns, findOwnOpenReturn, moneyStep, receiveStep,
  requestedReturnUnits, requestReturn, unitsBack } from './workflow'
import { advisedRow, CHECK_PAID, goodsReturned, ownReturns, REQUESTED_ONLY, restIncludes, settleInAdmin } from './goods-returned'
import { orderCredit, orderPendingDifference, smallCreditMinor, unbookedRefunds } from './credit-line-trace'
import { moveOrderRefund } from './admin'
import { TALLY_TERMINAL_MODULE } from '../../modules/tally-terminal'
import { checkResumeRefunds, compareRefunds, stripeRefundStatuses } from '../../modules/tally-terminal/refund-check'
import { stripeFor } from '../tally-order-create/terminal-legs'
import { possibleRepayment } from './money-not-sent'
import { isStripeFamilyProvider } from '../../modules/tally-terminal/webhook-guard'
import { planMoney, terminalEntriesUnchanged, type MoneyEntry, type RefundPayment } from './money-plan'
import { paymentsOfSale, soldWithOrder } from './sold-with'
import { roundingOnly, roundingRows } from './rounding-only'
import { deductedMinor, orderStoreCredit, type OpenFigures, type OrderStoreCredit } from './store-credit'

type Raw = { value: string }
export type RefundRow = { id: string; client_refund_id: string; command_id: string; order_id: string; session_id: string
  status: 'in_progress' | 'applied' | 'needs_admin'; lines: PricedLine[]; shipping_minor: string | number; adjustment_minor: string | number
  cash_rounding_minor: string | number; medusa_refunds: MoneyEntry[]
  total_minor: string | number; reason: string; by_method: Record<string, number>; refunds: SplitEntry[]
  return_id: string | null; received_at: Date | null; medusa_refund_id: string | null; money_started_at: Date | null }
type Run = { outcome: ExecuteOutcome; keepClaim: boolean; insertRefused?: boolean }
// A first attempt rolled back before its return leaves no row to count.
export const COUNTED_REFUND_STATUSES = ['in_progress', 'applied', 'needs_admin'] as const
// Admin refunds before the first till refund of a non-till order cannot be till money: no till refund of it exists yet.
const PRE_TILL_REFUND_REASON = 'Admin refund before the first till refund of this order'
/** The per-order refund lock (ADR 0026 decision 2), held to the end of `trx`. Re-entrant: the holder taking it again gets true. */
export const takeOrderLock = async (trx: Knex.Transaction, orderId: string): Promise<boolean> =>
  (await trx.raw("select pg_try_advisory_xact_lock(hashtext('tally_refund'), hashtext(?)) as locked", [orderId])).rows[0].locked
/** #573: the lock lives on trx's backend; once that dies a retry can take it, so the run stops before its next write. */
class LockLost extends Error {}
export const probe = async (trx: Knex.Transaction, orderId: string) => { if (!await takeOrderLock(trx, orderId).catch((error: Error) => {
  throw new LockLost(`order lock lost: ${error.message}`) })) throw new LockLost(`order lock lost: order ${orderId}`) }
const moneyUnconfirmedMessage = "An earlier attempt at this refund may still be running: wait a few minutes, then look at the order's refunds in Medusa. A till sale is paid through Medusa's manual payment, so Medusa only records a refund and sends no money; the till hands the money back. If Medusa shows this refund, use tally-ledger-resolve apply <medusaRefundId>. If it does not, use tally-ledger-resolve resume money-not-sent to record it. Do this before the register session closes: until then the session's expected figures leave this refund out, so the count will not match (cash shows short by the refund's cash part)."
const cardMoneyUnconfirmedMessage = "The card part goes back to the card through Stripe; the till hands nothing back for it. Check the PaymentIntent's refunds in the Stripe Dashboard and the order's refunds in Medusa. If Medusa shows this refund, use tally-ledger-resolve apply <medusaRefundId>. Use resume money-not-sent only when neither Stripe nor Medusa shows it. If Stripe shows the refund but Medusa does not, use tally-ledger-resolve adopt-stripe <re_id> <your name> to record that refund without sending money. Do not refund it again in Medusa Admin or use money-not-sent. Do this before the register session closes."
const webCardMoneyUnconfirmedMessage = "This refund goes back to the customer's payment method through Stripe; the till hands nothing back. Check the PaymentIntent's refunds in the Stripe Dashboard and the order's refunds in Medusa. If Medusa shows this refund, use tally-ledger-resolve apply <medusaRefundId>. If neither shows it, check whether the customer was paid another way, and work out what they are still owed before anyone pays them. Only if they are still owed all of it, refund it in Medusa Admin, then apply that refund: resume money-not-sent is refused for a Stripe payment the till did not take. If Stripe shows the refund but Medusa does not, do not refund it again in Medusa Admin; leave the refund parked and see medusapos/app#1491."
// A web order's units the customer has not received. Medusa's own guard is quantity <= fulfilled - return requested, so once
// one unit is received (or dismissed) it accepts a return beyond the fulfilled units: the plugin's not_fulfilled check is the guard.
const NOT_FULFILLED_MESSAGE = "This order's items haven't been handed over yet, so the till can't take them back. Refund it in Medusa Admin."
// The till shows this to whoever sends the command, also to a manager.
const FORBIDDEN_FINAL_MESSAGE = 'The login that sent this refund may not refund. Nothing was paid back. A manager must make the refund again.'
const PARK_UNRECORDED_MESSAGE = "This refund was parked, but the park did not reach the ledger. Check the order's Medusa refunds, then use tally-ledger-resolve resume or apply."
const sessionClosedMessage = (id: string) =>
  `session_closed: refund ${id} did not finish before its register session closed; this run moved no money and no stock. Do not pay the customer yet: they may already have this money. Compare the payment provider's own records with the order's refunds in Medusa, check whether the customer was paid another way, and work out what they are still owed. If Medusa shows this refund, or they are still owed all of it, use tally-ledger-resolve move to take it to an open session. If a part of it is already recorded, move is refused: see medusapos/app#1494.`

/** What a refund needs of a Medusa order, in minor units. */
export interface RefundOrder {
  otherChannel: boolean
  salesChannelId?: string
  cashRoundings: CashRounding[]
  id: string; state?: string; tillId?: string; decimals: number; locationId?: string; tenders: TillTender[]
  lines: (RefundableLine & { fulfilledQuantity: number })[]; linesMoneyMinor: number | null; shippingMinor: number; payment: RefundPayment | null
  linesMoneyExactMajor: string | null
  chargeCount: number
  payments: RefundPayment[]; terminalTenderIds: string[]
  /** The payments that paid the sale: the money a refund is priced against and paid from. `payments` is every live one. */
  salePayments: RefundPayment[]
  /** Every payment of the sale is a reader payment whose capture failed for good, also when it was cancelled after that; one still being checked is not. */
  cardPaymentsFailed: boolean
  shippingAddedLater: boolean
  /** A till sale has something added later that isn't paid; never set with an exchange or a claim on the order. */
  addedUnpaid?: { product: boolean; shipping: boolean; raised: boolean }
  storeCredit?: OrderStoreCredit
  /** What the customer owes, what remains unpaid on additions, and refunds of the sale's payments. */
  addedLaterBalance?: { owedMinor: BigNumberInput; unpaidMinor: BigNumberInput
    adminRepaid: { id: string; amountMinor: BigNumberInput; created_at: Date | string }[] }
}

const rejected = (id: string, code: string, message: string, data?: Record<string, unknown>): ExecuteOutcome =>
  ({ kind: 'result', result: { id, status: 'rejected', error: { code, message, ...(data ? { data } : {}) } } as CommandResult })
const alreadyRefunded = (id: string, clientRefundId: string, refundId: string) =>
  rejected(id, 'invalid_payload', `clientRefundId: ${clientRefundId} is already refund ${refundId}`)

export async function loadRefundOrder(container: MedusaContainer, orderId: string): Promise<RefundOrder | null> {
  const { data: [order] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'order', fields: [
    'id', 'sales_channel_id', 'status', 'is_draft_order', 'currency_code', 'metadata', 'total', 'items.id', 'items.quantity', 'items.raw_total',
    'items.raw_tax_total', 'items.metadata', 'shipping_methods.id', 'shipping_methods.created_at', 'shipping_methods.raw_total', 'fulfillments.location_id', 'fulfillments.canceled_at',
    'payment_collections.payments.id', 'payment_collections.payments.created_at', 'payment_collections.payments.provider_id', 'payment_collections.payments.raw_amount', 'payment_collections.payments.canceled_at',
    'payment_collections.payments.payment_session_id', 'payment_collections.payments.captures.raw_amount', 'payment_collections.payments.refunds.raw_amount', 'items.detail.return_requested_quantity',
    'payment_collections.payments.refunds.id', 'payment_collections.payments.refunds.created_at',
    'items.detail.return_received_quantity', 'items.detail.return_dismissed_quantity', 'items.detail.fulfilled_quantity', 'items.raw_unit_price',
    'items.is_tax_inclusive', 'items.tax_lines.rate', 'items.adjustments.raw_amount', 'items.adjustments.is_tax_inclusive',
  ], filters: { id: orderId } })
  if (!order) return null
  const decimals = currencyDecimals(order.currency_code)
  const metadata = (order.metadata ?? {}) as Record<string, unknown>
  const fulfillment = (order.fulfillments ?? []).find(candidate => candidate && candidate.canceled_at == null)
  const tillId = typeof metadata.tally_client_id === 'string' && metadata.tally_client_id.length ? metadata.tally_client_id : undefined
  let locationId = fulfillment?.location_id ?? undefined, otherChannel = false
  if (!tillId) {
    const options = container.resolve<TallyLedgerModuleService>(TALLY_LEDGER_MODULE).getPluginOptions(), query = container.resolve(ContainerRegistrationKeys.QUERY)
    const channelId = await saleChannelId(query, options)
    otherChannel = !order.sales_channel_id || order.sales_channel_id !== channelId
    if (otherChannel) {
      const { data: [channel] } = await query.graph({ entity: 'sales_channels', fields: ['stock_locations.id'], filters: { id: channelId ?? [] } })
      const locations = channel?.stock_locations ?? []
      locationId = options.locationId == null ? locations[0]?.id : locations.find(location => location?.id === options.locationId)?.id
    }
  }
  const tenders = tillId && Array.isArray(metadata.tally_payments) ? metadata.tally_payments as Record<string, unknown>[] : []
  const live = (order.payment_collections ?? []).flatMap(collection => collection?.payments ?? []).filter((payment): payment is NonNullable<typeof payment> => !!payment && payment.canceled_at == null)
  // The payment session tells which payments the card reader took. Only a row recorded for this order gives its payment a tender to refund.
  const readerRows = tillId && container.hasRegistration(TALLY_TERMINAL_MODULE) ? await container.resolve(ContainerRegistrationKeys.PG_CONNECTION)('tally_terminal_payment')
    .where(row => row.where({ order_id: orderId, state: 'recorded' }).orWhereIn('payment_session_id', live.map(payment => payment.payment_session_id)))
    .whereNull('deleted_at').select('client_payment_id', 'payment_session_id', 'order_id', 'state', 'capture_state') : []
  const rows = readerRows.filter(row => row.order_id === orderId && row.state === 'recorded')
  const payments = live.map(payment => ({
    id: payment.id, createdAt: payment.created_at as Date | string, providerId: payment.provider_id, terminalClientPaymentId: rows.find(row => row.payment_session_id && row.payment_session_id === payment.payment_session_id)?.client_payment_id,
    amountMinor: medusaSumMinor(decimals, [(payment.raw_amount as unknown as Raw).value]),
    capturedMinor: medusaSumMinor(decimals, (payment.captures ?? []).map(capture => (capture?.raw_amount as unknown as Raw).value)),
    refundedMinor: medusaSumMinor(decimals, (payment.refunds ?? []).map(refund => (refund?.raw_amount as unknown as Raw).value)),
  }))
  const terminalTenderIds: string[] = rows.map(row => row.client_payment_id)
  const cashRoundings = tillId ? storedCashRoundings(metadata) : []
  const salePayments = paymentsOfSale(payments, { atTill: !!tillId, roundingMinor: cashRoundings.reduce((sum, entry) => sum + entry.minor, 0),
    reader: readerRows.map(row => ({ tenderId: row.client_payment_id, paymentId: live.find(payment => row.payment_session_id && row.payment_session_id === payment.payment_session_id)?.id })),
    tenders: Array.isArray(metadata.tally_payments) ? tenders.map(tender => ({ id: tender.clientPaymentId ?? tender.id, amountMinor: tender.amountMinor })) : null })
  const payment = (tillId ? salePayments.find(candidate => candidate.providerId === SYSTEM_PROVIDER_ID) : salePayments[0]) ?? null
  // Medusa copies a shipping method's row to each new order version, so its lowest version is the one that added it.
  const methods = (order.shipping_methods ?? []).filter(method => method !== null)
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const versions: { shipping_method_id: string; first: number; ofReturn: boolean; swapped: boolean }[] = methods.length ? await knex('order_shipping').where({ order_id: order.id })
    .whereIn('shipping_method_id', methods.map(method => method.id)).whereNull('deleted_at').groupBy('shipping_method_id')
    .select('shipping_method_id', knex.raw('bool_or(coalesce(return_id, exchange_id, claim_id) is not null) as "ofReturn"'),
      knex.raw('(exists (select 1 from order_exchange where order_id = :id) or exists (select 1 from order_claim where order_id = :id)) as swapped', { id: order.id })).min('version as first') : []
  const soldMethods = methods.filter(method => soldWithOrder({ id: method.id, createdAt: method.created_at as Date | string },
    versions.find(row => row.shipping_method_id === method.id), { atTill: !!tillId, payment }))
  // A product's lowest version is the one that added it too. The goods of an exchange or a claim, also a cancelled one, are never marked.
  const firstItems: { item_id: string; version: number; quantity: string; unit_price: string }[] = tillId ? await knex('order_item as i').join('order_line_item as l', 'l.id', 'i.item_id')
    .where({ 'i.order_id': order.id }).whereNull('i.deleted_at')
    .whereNotExists(knex('order_exchange').where({ order_id: order.id })).whereNotExists(knex('order_claim').where({ order_id: order.id }))
    .distinctOn('i.item_id').orderBy('i.item_id').orderBy('i.version')
    .select('i.item_id', 'i.version', 'i.quantity', knex.raw('coalesce(i.unit_price, l.unit_price) as unit_price')) : []
  const later = firstItems.filter(row => row.version > 1).map(row => row.item_id)
  const raised = firstItems.some(row => row.version === 1 && order.items?.some(item => item?.id === row.item_id
    && (MathBN.gt(item.quantity, row.quantity) || MathBN.gt((item.raw_unit_price as unknown as Raw)?.value ?? row.unit_price, row.unit_price))))
  const addedMethods = versions.filter(row => row.first > 1 && !row.ofReturn && !row.swapped)
  const shippingLater = !!tillId && addedMethods.length > 0
  const owedMinor = later.length || shippingLater || raised ? MathBN.mult(await orderPendingDifference(knex, order.id) ?? 0, 10 ** decimals) : 0
  const lines = (order.items ?? []).filter(item => item !== null).filter(item => !item.metadata?.tally_fee_uuid).map(item => ({
    id: item.id, quantity: Number(item.quantity), returnedQuantity: returnedQuantity(item),
    fulfilledQuantity: Number(item.detail?.fulfilled_quantity ?? 0), ...asSoldSplit(item as unknown as SoldItem, decimals),
  }))
  // A credit of at most 0.01 in the order's currency isn't something the customer still has to pay.
  const adjustedMinor = MathBN.gte(owedMinor, 0.5)
    ? MathBN.sub(owedMinor, smallCreditMinor(await orderCredit(knex, order.id), decimals)) : owedMinor
  // The sale's own card money that was never captured is owed for the sale, not for what was added.
  const uncapturedMinor = rows.reduce((sum, row) => sum + Math.max(0, Number(tenders.find(tender => (tender.clientPaymentId ?? tender.id) === row.client_payment_id)?.amountMinor ?? 0)
    - (payments.find(part => part.terminalClientPaymentId === row.client_payment_id)?.capturedMinor ?? 0)), 0)
  // A refund can't settle more than what's open. Limit the rounding allowance to less than 1.5 minor units.
  const figure = MathBN.gte(adjustedMinor, 0.5) && MathBN.lt(adjustedMinor, 1.5) ? roundingOnly({
    ...await roundingRows(knex, order.id, container.hasRegistration(TALLY_TERMINAL_MODULE)),
    decimals, tillId, firstItems, lines, cashRoundings, uncapturedMinor, salePayments,
    items: (order.items ?? []).flatMap(item => item ? [{ id: item.id, price: (item.raw_unit_price as unknown as Raw)?.value,
      requested: Number(item.detail?.return_requested_quantity ?? 0), discount: !!item.adjustments?.length,
      fee: item.metadata?.tally_fee_uuid ? (item.raw_total as unknown as Raw).value : undefined }] : []),
    shipping: versions.map(row => ({ ...row, total: (methods.find(method => method.id === row.shipping_method_id)!.raw_total as unknown as Raw).value })),
    payments: (order.payment_collections ?? []).flatMap(collection => collection?.payments ?? []).flatMap(part => part ? [{
      id: part.id, amount: (part.raw_amount as unknown as Raw).value,
      captures: (part.captures ?? []).map(entry => (entry!.raw_amount as unknown as Raw).value),
      refunds: (part.refunds ?? []).map(entry => (entry!.raw_amount as unknown as Raw).value),
    }] : []),
  }) : null
  const balance = figure ?? adjustedMinor
  // While the customer still owes at least half a minor unit on the order, a refund would settle that debt too, so no line is marked.
  // Less than that is no debt: a fully paid order can keep a remainder far below a cent.
  const addedLater = MathBN.gte(balance, 0.5) ? [] : later
  const addedUnpaid = MathBN.gte(MathBN.sub(balance, uncapturedMinor), 0.5) ? { product: later.length > 0, shipping: shippingLater, raised } : undefined
  let addedLaterBalance: RefundOrder['addedLaterBalance']
  if (later.length || shippingLater) {
    const saleIds = new Set(salePayments.map(part => part.id))
    const other = live.filter(part => !saleIds.has(part.id))
    addedLaterBalance = { owedMinor,
      unpaidMinor: unpaidMinor((order.items ?? []).filter(item => item && later.includes(item.id)) as unknown as SoldItem[],
        methods.filter(method => addedMethods.some(row => row.shipping_method_id === method.id)).map(method => (method.raw_total as unknown as Raw).value),
        other.flatMap(part => (part.captures ?? []).map(capture => (capture?.raw_amount as unknown as Raw).value)),
        other.flatMap(part => (part.refunds ?? []).map(refund => (refund?.raw_amount as unknown as Raw).value)), decimals),
      adminRepaid: live.filter(part => saleIds.has(part.id)).flatMap(part => (part.refunds ?? []).flatMap(refund => refund ? [{
        id: refund.id, created_at: refund.created_at, amountMinor: MathBN.mult((refund.raw_amount as unknown as Raw).value, 10 ** decimals),
      }] : [])),
    }
  }
  return {
    id: order.id, decimals, tillId, salesChannelId: order.sales_channel_id ?? undefined,
    cashRoundings,
    state: order.is_draft_order ? 'draft' : order.status === 'draft' || order.status === 'canceled' ? order.status : undefined,
    locationId, otherChannel,
    // The till's own payment id is clientPaymentId (order.create's payload).
    tenders: tenders.map(tender => {
      const id = tender.clientPaymentId ?? tender.id, card = payments.find(candidate => candidate.terminalClientPaymentId && candidate.terminalClientPaymentId === id)
      return { ...tender, id, ...(card ? { capMinor: card.capturedMinor - card.refundedMinor } : {}) } as TillTender
    }),
    lines: lines.map(line => ({ ...line, grossMajor: line.grossMajor ?? minorToMajor(line.netMinor + line.taxMinor, decimals),
      ...(addedLater.includes(line.id) && { addedLater: true }) })),
    ...refundMoneyMinor(decimals, salePayments.length ? minorToMajor(tillId ? salePayments.reduce((sum, item) => sum + item.amountMinor, 0) : payment!.amountMinor, decimals) : null,
      soldMethods.map(method => (method.raw_total as unknown as Raw).value),
      (order.items ?? []).filter(item => item?.metadata?.tally_fee_uuid).map(item => (item!.raw_total as unknown as Raw).value)),
    // A cancelled payment is not in salePayments, but its reader row is still there (#2253).
    cardPaymentsFailed: salePayments.length ? salePayments.every(part => rows.find(row => row.client_payment_id === part.terminalClientPaymentId)?.capture_state === 'failed')
      : rows.length > 0 && rows.every(row => row.capture_state === 'failed'),
    payment, payments, salePayments, terminalTenderIds, shippingAddedLater: soldMethods.length < methods.length, addedUnpaid,
    ...(addedLaterBalance && { addedLaterBalance }),
    storeCredit: tillId ? undefined : await orderStoreCredit(knex, order.id, decimals, order.items ?? []),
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
export async function recordedRefundsMinor(db: Knex, order: Pick<RefundOrder, 'id' | 'decimals'>, paymentId: string,
  prospectiveRefundIds: string[] = []): Promise<number> {
  const entries = db('tally_refund').crossJoin(db.raw('jsonb_array_elements(medusa_refunds) as entry')).where({ order_id: order.id }).whereRaw("entry->>'refundId' is not null")
    .whereRaw("entry->>'failedAt' is null")
  const [{ sum }] = await entries.clone().whereRaw("entry->>'paymentId' = ?", [paymentId]).select(db.raw("sum((entry->>'totalMinor')::bigint) as sum"))
  const { metadata } = await db('order').where({ id: order.id }).first('metadata')
  const baselineIds = (metadata?.tally_refund_baselines ?? []).map((entry: { refundId: string }) => entry.refundId)
  const baselines = await db('refund').where({ payment_id: paymentId }).whereNull('deleted_at')
    .whereIn('id', [...new Set([...baselineIds, ...prospectiveRefundIds])])
    .whereNotIn('id', entries.select(db.raw("entry->>'refundId'"))).select('raw_amount')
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

export interface RefundRefusalOutcome { ok: false; code: string; message: string; data?: Record<string, unknown> }

// A refusal's advice for a refund that never began; a begun one could be paid twice by it, so its parked text leaves it out.
const REFUND_IN_ADMIN = ' Refund it in Medusa Admin.'

/** The order.refund order checks that need no session or lock (the refund command and the refund quote). */
export function orderRefundRefusal(order: RefundOrder, payload: RefundPayloadWithRounding): RefundRefusalOutcome | null {
  if (order.state) return { ok: false, code: 'order_state', message: `This order is ${order.state}.`, data: { state: order.state } }
  const refused = refusedPayment(order)
  if (refused) return { ok: false, code: 'order_state', message: `This sale was paid through ${refused.providerId}, which the till can't refund.${REFUND_IN_ADMIN}`, data: { paymentProvider: refused.providerId } }
  if (!order.tillId && payload.destination !== 'original_method') return { ok: false, code: 'order_state',
    message: 'This order was not paid at a till, so its refund goes back to its own payment, not to cash.', data: { reason: 'own_payment_only' } }
  if (order.otherChannel) {
    if (payload.lines.length && !order.locationId) return { ok: false, code: 'order_state', message: `This order was taken on another sales channel and the till's channel has no stock location, so the till can't take its items back.${REFUND_IN_ADMIN}`, data: { reason: 'no_stock_location' } }
  }
  return null
}

export type RefundPricing = RefundRefusalOutcome | { ok: true; lines: PricedLine[]; totalMinor: number; roundingMinor: number
  refunds: SplitEntry[]; byMethod: Record<string, number>; medusaRefunds: MoneyEntry[]; open?: OpenFigures }

/** The order.refund command's session check, eligibility checks and pricing, up to its refund row insert (the refund command and the refund quote).
 * With writeBaselines false, pricing counts new Admin refund baselines in memory without writing them to the order. */
export async function refundEligibilityAndPrice(container: MedusaContainer, trx: Knex, order: RefundOrder,
  payload: RefundPayloadWithRounding & Partial<OpenFigures>, session: { id: string; register_id: string; status: string }, takesMoney: boolean,
  options: { writeBaselines: boolean }): Promise<RefundPricing> {
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  if (!takesMoney || session.status !== 'open' || session.register_id !== payload.registerId) {
    return { ok: false, code: 'no_open_session', message: 'This refund needs an open session of its register.', data: { sessionId: payload.sessionId } }
  }
  // Every refund of the order already started counts, so a refund still running or parked is never priced twice. The
  // order is read again under the lock, so its refunded money includes a refund that finished while this one waited.
  const earlier = await trx('tally_refund').where({ order_id: order.id }).whereIn('status', COUNTED_REFUND_STATUSES)
    .select('command_id', 'lines', 'shipping_minor', 'adjustment_minor', 'refunds', 'total_minor', 'medusa_refund_id', 'money_started_at', 'cash_rounding_minor',
      'return_id', 'received_at', 'medusa_refunds') as RefundRow[]
  // Earlier rows' units not yet in Medusa's returned quantity (no return, or its request change not confirmed) are not
  // free either. A request confirmed between reads over-refuses. An Admin cancel or failed-confirm undo can under-count;
  // no money moves then because a cancelled row never finishes.
  const requested = order.tillId ? new Map<string, Map<string, number>>() : await requestedReturnUnits(container,
    earlier.filter(entry => entry.return_id && !entry.received_at).map(entry => entry.return_id!))
  const current = await loadRefundOrder(container, order.id) ?? order
  const credit = current.storeCredit
  if (!credit && (payload.openStoreCreditMinor || payload.openPaymentMinor)) return { ok: false, code: 'order_state',
    message: 'This order was not partly paid with store credit, so nothing stays open on it. Load the order again, then refund.', data: { state: 'no_store_credit' } }
  const roundingMinor = payload.cashRoundingMinor ?? 0
  const roundingRefusal = (lines: RefundableLine[]) => refundRoundingRefusal({ requestedMinor: roundingMinor, storedMinor: current.cashRoundings.reduce((sum, entry) => sum + entry.minor, 0),
    emptiesLines: takesEveryLine(lines, earlier, payload.lines),
    earlierRoundingMinor: earlier.reduce((sum, entry) => sum + Number(entry.cash_rounding_minor), 0) })
  // A refusal over all lines falls only when the sold lines alone pass and pricing ends with those (#2227).
  const refusal = roundingRefusal(current.lines)
  const refused = refusal && { ok: false as const, code: refusal.code, message: refusal.message, data: refusal.data }
  if (refused && roundingRefusal(current.lines.filter(line => !line.addedLater))) return refused
  // An authorisation alone cannot fund a refund; refuse before writing the baseline or starting a return.
  if (!current.tillId && current.payment && current.payment.capturedMinor <= 0) {
    return { ok: false, code: 'nothing_to_refund', message: "This order's payment has no captured money to refund." }
  }
  let prospectiveRefundIds: string[] = []
  if (!current.tillId && !earlier.length && current.payment) {
    const { metadata } = await knex('order').where({ id: order.id }).first('metadata')
    const known = new Set((metadata?.tally_refund_baselines ?? []).map((entry: { refundId: string }) => entry.refundId))
    const refunds = await knex('refund').where({ payment_id: current.payment.id }).whereNull('deleted_at')
      .select('id', 'raw_amount', knex.raw('exists (select 1 from tally_refund where medusa_refund_id = refund.id) as till_money'))
    const baselines = refunds.filter(refund => !refund.till_money && !known.has(refund.id)).map(refund => ({
      refundId: refund.id, amountMinor: medusaSumMinor(current.decimals, [refund.raw_amount.value]),
      at: new Date().toISOString(), reason: PRE_TILL_REFUND_REASON,
    }))
    prospectiveRefundIds = baselines.map(entry => entry.refundId)
    if (options.writeBaselines && baselines.length) await knex('order').where({ id: order.id }).update({ metadata: knex.raw(`jsonb_set(coalesce(metadata, '{}'::jsonb),
      '{tally_refund_baselines}', coalesce(metadata->'tally_refund_baselines', '[]'::jsonb) || ?::jsonb)`, [JSON.stringify(baselines)]) })
  }
  const funding = current.salePayments
  const base = funding.reduce((sum, part) => sum + (current.tillId && part.providerId === SYSTEM_PROVIDER_ID ? part.amountMinor : part.capturedMinor), 0)
  const pending = earlier.flatMap(entry => rowPlan(entry, current)).filter(entry => !entry.refundId)
  let outsideRefundsMinor = 0
  for (const part of funding) outsideRefundsMinor += Math.max(0, part.refundedMinor - await recordedRefundsMinor(trx, order, part.id, prospectiveRefundIds))
  const price = priceRefund({ lines: current.lines, linesMoneyMinor: current.linesMoneyMinor, shippingMinor: current.shippingMinor,
    shippingAddedLater: current.shippingAddedLater, addedUnpaid: current.addedUnpaid,
    cardPaymentsFailed: current.cardPaymentsFailed,
    paidLater: current.payments.some(part => !funding.some(own => own.id === part.id) && part.capturedMinor > part.refundedMinor),
    linesMoneyExactMajor: current.linesMoneyExactMajor,
    chargeCount: current.chargeCount,
    decimals: current.decimals,
    earlier: earlier.map(entry => ({ lines: entry.lines, shippingMinor: Number(entry.shipping_minor), medusaRefundId: entry.medusa_refund_id,
      totalMinor: Number(entry.total_minor) })),
    paidMinor: current.tillId && funding.length ? base : current.payment?.amountMinor ?? null, outsideRefundsMinor,
    unrecorded: earlier.flatMap(entry => rowPlan(entry, current).filter(part => part.startedAt && !part.refundId)
      .map(part => ({ commandId: entry.command_id, totalMinor: part.totalMinor }))),
    // Medusa refuses refunds above the captured amount on the order's own payment.
    refundableMoneyMinor: funding.length ? base - funding.reduce((sum, part) => sum + part.refundedMinor, 0) - pending.reduce((sum, part) => sum + part.totalMinor, 0) : null,
    storeCredit: credit && { ...credit, deductedMinor: deductedMinor(earlier.map(entry => entry.adjustment_minor)),
      requestedInAdmin: Object.entries(credit.requested).some(([lineId, units]) => units > [...requested.values()].reduce((sum, own) => sum + (own.get(lineId) ?? 0), 0)) },
    request: { ...payload, totalMinor: payload.totalMinor - roundingMinor } })
  if (refused && !price.soldLinesOnly) return refused
  if (price.ok === false) {
    const { code, message, data } = price.error
    // The till's totals include the rounding that pricing excludes.
    return { ok: false, code, message, data: code === 'amount_mismatch' && roundingMinor !== 0
      ? { ...data, expectedMinor: Number(data!.expectedMinor) + roundingMinor, serverMinor: Number(data!.serverMinor) + roundingMinor } : data }
  }
  // After the capture check and pricing, so their sentences win. A till sale is fulfilled at create.
  const unreflected = (lineId: string) => earlier.filter(entry => !entry.received_at).reduce((sum, entry) => sum + Math.max(0,
    (entry.lines ?? []).filter(line => line.orderLineId === lineId).reduce((units, line) => units + line.quantity, 0)
      - (entry.return_id ? requested.get(entry.return_id)?.get(lineId) ?? 0 : 0)), 0)
  const unfulfilled = (line: PricedLine) => { const held = current.lines.find(entry => entry.id === line.orderLineId)
    return line.quantity > (held ? held.fulfilledQuantity - held.returnedQuantity - unreflected(line.orderLineId) : 0) }
  if (!current.tillId && price.lines.some(unfulfilled)) {
    return { ok: false, code: 'order_state', message: NOT_FULFILLED_MESSAGE, data: { reason: 'not_fulfilled' } }
  }
  const extraMinor = price.totalMinor - price.lines.reduce((sum, line) => sum + line.netMinor + line.taxMinor, 0)
  if (extraMinor > 0 && !current.tillId) {
    const pendingDifference = await orderPendingDifference(trx, current.id) ?? 0
    const heldMinor = pending.reduce((sum, entry) => sum + (entry.paymentId === current.payment?.id ? entry.totalMinor : 0), 0)
    const owed = MathBN.max(0, MathBN.sub(MathBN.sub(0, pendingDifference), minorToMajor(heldMinor, current.decimals)))
    const credit = MathBN.sub(minorToMajor(extraMinor, current.decimals), owed)
    if (MathBN.gt(credit, 0)) return { ok: false, code: 'order_state', message: "This refund is more than the order owes, so Medusa would record the difference as store credit. Refund shipping or an extra amount on this order in Medusa Admin.", data: { reason: 'credit_line' } }
  }
  let refunds: SplitEntry[], byMethod: Record<string, number>, medusa_refunds: MoneyEntry[]
  if (current.tillId) {
    const system = current.payment
    // The system payment holds the cents cash rounding wrote off, so a reader can give that much less when they are all still there.
    const systemLeftMinor = (system ? system.amountMinor - system.refundedMinor : 0)
      - pending.reduce((sum, part) => sum + (part.paymentId === system?.id ? part.totalMinor : 0), 0)
    if (payload.destination === 'cash' && current.salePayments.some(part => part.terminalClientPaymentId) && price.totalMinor > systemLeftMinor) return { ok: false, code: 'order_state', message: 'Refund the card part to the card.', data: { reason: 'card_part_to_card' } }
    const tenders = current.tenders.map(tender => {
      if (tender.capMinor === undefined) return tender
      const payment = current.payments.find(part => part.terminalClientPaymentId === tender.id)
      const held = pending.reduce((sum, entry) => sum + (entry.paymentId === payment?.id ? entry.totalMinor : 0), 0)
      return { ...tender, capMinor: Math.max(0, tender.capMinor - held) }
    })
    let split = splitRefund({ orderId: order.id, tenders, earlier: givenBack(earlier, current.payments),
      totalMinor: price.totalMinor, destination: payload.destination,
      ...(system && tenders.some(tender => tender.capMinor !== undefined) && { otherLeftMinor: Math.max(0, systemLeftMinor) }) }).refunds
    const place = () => placeRounding({ orderId: order.id, refunds: split, roundings: current.cashRoundings, roundingMinor, terminalTenderIds: current.terminalTenderIds })
    let placement = place()
    if (placement.ok === false && placement.error.data?.reason === 'cash_rounding_unpayable') {
      const taken = takeRoundingFromReaders({ orderId: order.id, refunds: split, roundingMinor, terminalTenderIds: current.terminalTenderIds, systemLeftMinor })
      if (taken) {
        split = taken
        placement = place()
      }
    }
    if (placement.ok === false) return { ok: false, code: placement.error.code, message: placement.error.message, data: placement.error.data }
    if (!terminalEntriesUnchanged(split, placement.refunds, current.terminalTenderIds)) return { ok: false, code: 'order_state', message: ROUNDING_UNPAYABLE_MESSAGE, data: { reason: 'cash_rounding_unpayable' } }
    try { medusa_refunds = planMoney({ ...current, payments: current.salePayments, split, systemPaymentId: system?.id ?? null, totalMinor: price.totalMinor }) }
    catch (error) { return { ok: false, code: 'order_state', message: error.message, data: { reason: 'card_payment_missing' } } }
    refunds = placement.refunds
    byMethod = placement.byMethod
    // Last, so every other refusal keeps its own sentence.
    const asked = extraMinor - payload.shippingMinor
    if (asked > 0 && current.addedLaterBalance && earlier.some(entry => entry.medusa_refunds?.some(part => part.failedAt))) {
      const message = extraAfterUndone({ rows: earlier, extraMinor: asked, ...current.addedLaterBalance, decimals: current.decimals,
        pendingMinor: pending.reduce((sum, entry) => sum + entry.totalMinor, 0), unbookedMajor: await unbookedRefunds(trx, current.id) })
      if (message) return { ok: false, code: 'order_state', message, data: { reason: 'added_not_paid' } }
    }
  } else {
    refunds = price.totalMinor > 0 ? [{ paymentId: current.payment!.id, method: current.payment!.providerId, totalMinor: price.totalMinor }] : []
    byMethod = {}
    medusa_refunds = refunds.map(({ paymentId, totalMinor }) => ({ paymentId, totalMinor, startedAt: null, refundId: null }))
  }
  return { ok: true, lines: price.lines, totalMinor: price.totalMinor, roundingMinor, refunds, byMethod, medusaRefunds: medusa_refunds, open: price.open }
}

/**
 * Runs a refund under the per-order lock and the session row lock (ADR 0026 decisions 2 and 6), held to the end so no
 * other refund of the order and no close of the session interleaves. With a payload it starts or resumes that
 * clientRefundId; without one (the resolve script) it resumes the command's own row.
 * #543 window 2: a started run's command row survives a lease takeover (a till retry that finds the order locked and the
 * command's refund row begun keeps it); only the lock holder writes the outcome, by command id, so its result still lands.
 */
async function runLocked(container: MedusaContainer, ctx: { id: string; claimToken: string; actorId?: string; recordOnly?: boolean
  order: RefundOrder | null; refusal?: RefundRefusalOutcome | null; payload?: RefundPayloadWithRounding; row?: RefundRow; moneyNotSent?: boolean }, existing?: Knex.Transaction): Promise<Run> {
  const { id, claimToken, order, payload } = ctx
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const ledger = container.resolve<TallyLedgerModuleService>(TALLY_LEDGER_MODULE)
  const busy: Run = { outcome: { kind: 'in_progress', id }, keepClaim: false }
  const run = async (trx: Knex.Transaction): Promise<Run> => {
    if (!await takeOrderLock(trx, order?.id ?? payload!.orderId)) {
      // Read without the lock: the row is inserted outside the transaction, so a started run's row is visible.
      const started = ctx.recordOnly || payload && await trx('tally_refund').where({ command_id: id }).first('id')
      return started ? { ...busy, keepClaim: true } : busy
    }
    try {
      await ledger.assertClaim(id, claimToken)
    } catch (error) {
      if (MedusaError.isMedusaError(error) && error.type === MedusaError.Types.CONFLICT) return busy
      throw error
    }
    if (ctx.refusal || !order) {
      const row = await trx('tally_refund').where({ command_id: id }).orWhere({ client_refund_id: payload!.clientRefundId }).first('command_id')
      if (row) return { ...busy, keepClaim: row.command_id === id }
      const outcome = ctx.refusal ? rejected(id, ctx.refusal.code, ctx.refusal.message, ctx.refusal.data)
        : rejected(id, 'not_till_order', 'This order was not taken at a till.')
      return { outcome, keepClaim: false }
    }
    let row: RefundRow | undefined = await trx('tally_refund').where(payload ? { client_refund_id: payload.clientRefundId } : { command_id: id }).first()
    if (ctx.recordOnly && (row?.command_id !== id || row.status !== 'applied')) return { ...busy, keepClaim: true }
    const sessionId = row ? row.session_id : payload!.sessionId
    const { rows: [session] } = await trx.raw(`select id, register_id, status from tally_register_session where id = coalesce(
      (select id from tally_register_session where id = ?), (select session_id from tally_register_session_alias where id = ?)) for update`,
    [sessionId, sessionId])
    if (payload && row && row.command_id !== id) {
      // Amendment 3: an applied clientRefundId under a new command is reconciled by the till; one still running is in progress.
      if (row.status !== 'applied') return busy
      return { outcome: alreadyRefunded(id, payload.clientRefundId, row.id), keepClaim: false }
    }
    // A crash between parks can leave the command running after the refund was parked.
    if (row?.status === 'needs_admin' && row.command_id === id) {
      return parkRefund(container, { id, row, trx }, 'park', PARK_UNRECORDED_MESSAGE, 'park_unrecorded')
    }
    if (row?.status === 'needs_admin') return busy
    if (row?.status === 'applied') {
      const result = refundResult(id, row)
      if (await takeOrderLock(trx, order.id)) await ledger.completeByCommand(id, result)
      return { outcome: { kind: 'result', result }, keepClaim: true }
    }
    const takesMoney = await sessionTakesMoney(session, async (sql, params) => (await trx.raw(sql, params)).rows)
    if (row && !takesMoney) return parkRefund(container, { id, row, trx }, 'session', sessionClosedMessage(row.id), 'session_closed')
    const continuing = !!row
    if (!row && payload) {
      const priced = await refundEligibilityAndPrice(container, trx, order, payload, session, takesMoney, { writeBaselines: true })
      if (priced.ok === false) return { outcome: rejected(id, priced.code, priced.message, priced.data), keepClaim: false }
      const fields = { id: generateEntityId(undefined, 'tref'), client_refund_id: payload.clientRefundId, command_id: id,
        order_id: order.id, session_id: session.id, status: 'in_progress' as const, lines: priced.lines,
        shipping_minor: payload.shippingMinor, adjustment_minor: payload.adjustmentMinor, total_minor: priced.totalMinor,
        cash_rounding_minor: priced.roundingMinor, reason: payload.reason, by_method: priced.byMethod, refunds: priced.refunds, medusa_refunds: priced.medusaRefunds }
      // Outside the transaction: the row must outlive a rollback once Medusa has been written to.
      const record = { ...fields, lines: JSON.stringify(fields.lines), by_method: JSON.stringify(fields.by_method),
        refunds: JSON.stringify(fields.refunds), medusa_refunds: JSON.stringify(priced.medusaRefunds) }
      const values = Object.values(record)
      const inserted = await knex.raw(`insert into tally_refund (??) select ${values.map(() => '?').join(', ')}
        from tally_command where id = ? and status = 'in_progress' and claim_token = ?
        and not exists (select 1 from tally_refund where command_id = tally_command.id) for update`,
      [Object.keys(record), ...values, id, claimToken])
      if (!inserted.rowCount) return { ...busy, insertRefused: true }
      row = { ...fields, return_id: null, received_at: null, medusa_refund_id: null, money_started_at: null }
    }
    if (!row) throw new Error(`No refund row for command ${id}`)
    return runSteps(container, { ...ctx, order, row, trx, continuing })
  }
  return existing ? run(existing) : knex.transaction(run)
}

async function parkRefund(container: MedusaContainer, { id, row, trx }: { id: string; row: RefundRow; trx: Knex.Transaction },
  step: string, message: string, reason?: 'refund_unrecorded' | 'session_closed' | 'park_unrecorded' | 'money_unconfirmed' | 'goods_returned' | 'payment_provider'): Promise<Run> {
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

export const rowPlan = (row: RefundRow, order: RefundOrder): MoneyEntry[] => row.medusa_refunds.length || !Number(row.total_minor) ? row.medusa_refunds :
  [{ paymentId: order.payment!.id, totalMinor: Number(row.total_minor), startedAt: row.money_started_at?.toISOString() ?? null, refundId: row.medusa_refund_id }]
const resumePayments = (row: RefundRow, order: RefundOrder) => row.status === 'applied' ? [] :
  order.payments.filter(payment => payment.terminalClientPaymentId &&
    rowPlan(row, order).some(entry => entry.paymentId === payment.id && !entry.refundId))
const refusedPayment = (order: RefundOrder) => order.salePayments.find(part => part.providerId !== SYSTEM_PROVIDER_ID && !part.terminalClientPaymentId &&
  (order.tillId || !isStripeFamilyProvider(part.providerId)))

// Never tell an operator to pay again in Admin if the refund was paid or its money step started.
async function paymentRefusalMessageForResume(db: Knex, row: RefundRow, order: RefundOrder, moneyNotSent = false) {
  const refused = refusedPayment(order)
  if (!refused || row.status === 'applied') return
  const legacy = !row.medusa_refunds.length && Number(row.total_minor) > 0
  const unknownPayment = legacy && !order.payment
  if (unknownPayment) {
    if (row.money_started_at || row.medusa_refund_id) throw new Error(`Refund ${row.id}: this refund began before the plugin recorded which payment it is for, ` +
      "and that payment is no longer one the plugin refunds through. Its money may already have been sent. " +
      "Check the payment provider's own records and the order's refunds in Medusa before anyone pays the customer. Moved no money.")
  }
  const plan = unknownPayment ? [] : rowPlan(row, order)
  if (!unknownPayment && plan.every(entry => entry.refundId)) return
  if (plan.some(entry => entry.startedAt && !entry.refundId)) {
    if (moneyNotSent) throw new Error(`Refund ${row.id}: this sale has a payment through ${refused.providerId}, so the plugin cannot send this refund again. ` +
      "Check the payment provider's own records and the order's refunds in Medusa. If Medusa shows the refund, use tally-ledger-resolve apply <medusaRefundId>. " +
      "If only the provider shows it, do not refund it again. For a card payment taken at the till, record it with tally-ledger-resolve adopt-stripe <stripeRefundId> <who>. " +
      "If neither shows it, check whether the customer was paid another way, and work out what they are still owed before anyone pays them. Moved no money; nothing written")
    return
  }
  const recorded = plan.filter(entry => entry.refundId)
  const { rows: [session] } = await db.raw(`select id, status from tally_register_session where id = coalesce(
    (select id from tally_register_session where id = ?), (select session_id from tally_register_session_alias where id = ?))`, [row.session_id, row.session_id])
  const closed = !await sessionTakesMoney(session, async (sql, params) => (await db.raw(sql, params)).rows)
  const outside: string[] = []
  for (const payment of order.payments) {
    const counted = await recordedRefundsMinor(db, order, payment.id)
    if (payment.refundedMinor > counted) outside.push(`refund_unrecorded: Medusa shows more refunded on payment ${payment.id} than the till recorded.`)
  }
  if (!outside.length && closed && !recorded.length) return { step: 'session', reason: 'session_closed' as const, message:
    `session_closed: refund ${row.id} did not finish before its register session closed. Do not pay the customer yet. Use tally-ledger-resolve move first to take this refund to an open session.` }
  const message = (outside.length ? outside.join(' ') + ' Do not refund it again. ' : '') +
    `The plugin cannot send this refund, because it cannot refund payment ${refused.id} (provider ${refused.providerId}) of this sale. ` +
    "The customer may already have all or part of this money. Compare the payment provider's own records for every payment of this sale with the order's refunds in Medusa, and work out what the customer is still owed before anyone pays them. " +
    (recorded.length ? `Already recorded for this refund: ${recorded.map(entry => `Medusa refund ${entry.refundId} on payment ${entry.paymentId}`).join(', ')}. ` : '') +
    (closed && !outside.length ? 'The register session has closed, so no command can record the rest. See medusapos/app#1494. ' : '') +
    (row.lines.length && !row.received_at && !unknownPayment ? `The returned goods are not recorded yet: run tally-ledger-resolve ${row.command_id} receive first. ` : '') +
    "What can be recorded, and how: see payment_provider in the plugin's README."
  if (outside.length) return { step: 'payment', reason: 'refund_unrecorded' as const, message }
  return closed ? { step: 'session', reason: 'session_closed' as const, message } : { step: 'payment', reason: 'payment_provider' as const, message }
}

/**
 * Parks a begun refund that was interrupted and whose order the till can't refund any more, so a manager can finish or end it.
 * It moves no money and no stock. A run that is still going holds the order lock or a fresh claim; then nothing is written.
 */
async function parkRefusedRefund(container: MedusaContainer, id: string, payload: RefundPayloadWithRounding) {
  const { orderId } = payload
  const ledger = container.resolve<TallyLedgerModuleService>(TALLY_LEDGER_MODULE)
  await container.resolve(ContainerRegistrationKeys.PG_CONNECTION).transaction(async trx => {
    if (!await takeOrderLock(trx, orderId)) return
    if (!await ledger.takeOverStaleClaim(id)) return
    // The refund may have finished, or the order may be refundable again, since the first read.
    const row: RefundRow | undefined = await trx('tally_refund').where({ command_id: id, order_id: orderId }).first()
    const order = await loadRefundOrder(container, orderId)
    const refusal = order && orderRefundRefusal(order, payload)
    if (!row || row.status === 'applied' || !order || !refusal) return
    const ctx = { id, row, trx }
    if (row.status === 'needs_admin') return parkRefund(container, ctx, 'park', PARK_UNRECORDED_MESSAGE, 'park_unrecorded')
    let unconfirmedMoney = row.medusa_refunds.length ? row.medusa_refunds.some(part => part.startedAt && !part.refundId)
      : !!row.money_started_at && !row.medusa_refund_id
    const payment = await paymentRefusalMessageForResume(trx, row, order).catch(() => { unconfirmedMoney = true })
    if (payment) return parkRefund(container, ctx, payment.step, payment.message, payment.reason)
    return parkRefund(container, ctx, 'order', `Refund ${row.id} began, was interrupted, and its order can't be refunded at the till any more: ${refusal.message.replace(REFUND_IN_ADMIN, '')} ` +
      "Look at the order's refunds in Medusa Admin first: cancelling an order there refunds its payments. " +
      "A card payment is paid back by its provider, and that can fail, so compare the amount there; for a manual payment it is only a record. Do not pay the customer until this refund is settled. " +
      `Run tally-ledger-resolve ${id} resume: it finishes the refund, or says what stops it. ` +
      `If it can't be finished, or nothing of it is owed any more, run tally-ledger-resolve ${id} end <who> <reason>. After that, pay by hand only what the customer is still owed. ` +
      "If neither command can settle it, read about interrupted refunds in the plugin's README before anyone pays the customer.",
    unconfirmedMoney ? 'money_unconfirmed' : undefined)
  })
}

async function repaymentRefusal(container: MedusaContainer, trx: Knex.Transaction, order: RefundOrder, refundId: string): Promise<string | null> {
  const own = await trx('tally_refund').where({ id: refundId }).first()
  const payments = (await loadRefundOrder(container, order.id))!.payments
  const cards = payments.filter(part => part.terminalClientPaymentId)
  const others = await trx('tally_refund').where({ order_id: order.id }).whereNot({ id: refundId })
  const refunds = await trx('refund').whereIn('payment_id', payments.map(part => part.id)).whereNull('deleted_at').select('id', 'created_at')
  // A failure and a repayment can cancel out in the totals, even on another card.
  const failedAtMs: number[] = []
  for (const card of cards) {
    const terminal = await trx('tally_terminal_payment').where({ client_payment_id: card.terminalClientPaymentId })
      .whereNull('deleted_at').first('payment_intent_id')
    let stripe
    try {
      stripe = terminal?.payment_intent_id ? await stripeRefundStatuses(stripeFor(container), terminal.payment_intent_id) : null
    } catch { stripe = null }
    const comparison = compareRefunds(stripe?.countedMinor ?? null, card.refundedMinor)
    if (!stripe || comparison === 'unknown') return `Refund ${refundId}: Stripe could not be read for payment ${card.id}; it stays parked`
    if (comparison !== 'match') return `Refund ${refundId}: Stripe shows ${stripe.countedMinor} refunded on payment ${card.id}, Medusa ${card.refundedMinor}; check both in Medusa Admin and the Stripe dashboard; it stays parked`
    for (const failure of stripe.failed) failedAtMs.push(failure.created * 1000)
  }
  const reason = possibleRepayment({ own, others, refunds, failedAtMs })
  if (!reason) return null
  const unpaid = rowPlan(own, order).filter(part => !part.refundId)
  const amount = unpaid.reduce((sum, part) => sum + part.totalMinor, 0)
  return `Refund ${refundId}: ${reason}, so the customer may already have this money. Work out what they are still owed. If it is all ${amount} of this refund, refund it in Medusa Admin and use tally-ledger-resolve apply <medusaRefundId>; if it is less, it needs a manual correction, see the operator docs`
}

/** Why the goods steps ended early. `refused`: Medusa refused a new return and none is left open; `failed`: any other error. */
export type GoodsStop = { step: 'return' | 'receive'; message: string; reason?: 'refund_unrecorded' | 'goods_returned'; refused?: Error; failed?: Error }

/**
 * Returns and receives a refund's goods in Medusa, for a refund run and for `receive`. The caller holds the order lock and
 * decides about the refund's row and command: this only writes `return_id` and `received_at`. Null when nothing is left to do.
 */
export async function returnGoods(container: MedusaContainer, ctx: { id: string; actorId?: string; order: RefundOrder; row: RefundRow
  trx: Knex.Transaction; continuing: boolean }, beforeReceive?: () => Promise<string | null>): Promise<GoodsStop | null> {
  const { id, actorId, order, row } = ctx
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const write = (fields: Record<string, unknown>) => knex('tally_refund').where({ id: row.id }).update({ ...fields, updated_at: knex.fn.now() })
  const stop = (step: GoodsStop['step'], message: string, reason?: GoodsStop['reason']): GoodsStop => ({ step, message, reason })
  const lines = row.lines.map(({ orderLineId, quantity, restock }) => ({ orderLineId, quantity, restock }))
  // Every unit is already back on the refund's own return: only `received_at` is missing, and nothing may be received again.
  let allBack = false
  const checkGoods = async (step: 'return' | 'receive') => {
    if (!ctx.continuing || row.received_at) return
    await probe(ctx.trx, order.id)
    const own = row.return_id && await knex('return').where({ id: row.return_id }).first('status', 'deleted_at', 'canceled_at')
    const ownStatus = own?.status
    const canceled = own?.canceled_at || ownStatus === 'canceled'
    const { back, total } = own ? await unitsBack(knex, row.return_id!, lines) : { back: 0, total: 0 }
    allBack = back > 0 && back === total && !canceled
    if (allBack) return
    if (own?.deleted_at && back) return stop('receive', `Return ${row.return_id} of this refund was deleted in Medusa after ${back} of its ${total} units came back. This run moved no money and no stock. The rest can no longer be received on it, and no command can record this refund: leave it parked and settle the rest in Medusa Admin.${restIncludes(row)}`, 'goods_returned')
    const advised = await advisedRow(knex, row), stays = advised !== row
    if (ownStatus === 'received' && !own.deleted_at) {
      return stop('receive', `Return ${row.return_id} of this refund was finished in Medusa with fewer units than this refund has. This run moved no money and no stock. ${stays ? `Leave this refund parked and settle the rest in Medusa Admin.${restIncludes(row)}` : `Run tally-ledger-resolve ${id} end <who> <reason>. If the customer is still owed money, start a new refund on the till after it.`}`, 'goods_returned')
    }
    if (!own?.deleted_at && (ownStatus === 'partially_received' || (back && ownStatus !== 'canceled'))) {
      const next = stays ? `${back} of its ${total} units are back. If the customer brings the rest, receive it in Medusa and run tally-ledger-resolve ${id} resume. If not, leave this refund parked and settle the rest in Medusa Admin.${restIncludes(row)}`
        : `If the customer brought its units, receive them in Medusa and run tally-ledger-resolve ${id} resume. If not, run tally-ledger-resolve ${id} end <who> <reason>, and if the customer is still owed money, start a new refund on the till after it.`
      return stop('receive', `Return ${row.return_id} of this refund is partly received in Medusa. This run moved no money and no stock. ${next}`, 'goods_returned')
    }
    const fresh = await loadRefundOrder(container, order.id)
    if (!fresh) throw new Error(`Order ${order.id} of refund ${row.id} is missing`)
    const { outside, noRoom } = await goodsReturned(container, fresh, row)
    if (!outside.length && !noRoom.length) {
      if (row.return_id && (!own || own.deleted_at || canceled))
        return stop('return', `Return ${row.return_id} is ${!own || own.deleted_at ? 'missing' : 'canceled'}. This run moved no money and no stock. Run tally-ledger-resolve ${id} receive: it begins a new return, records the goods and pays nothing. If the customer is still owed this refund, run tally-ledger-resolve ${id} resume after it.`)
      return
    }
    const messages = outside.map(r => {
      if (r.status === 'edit') return `Order edit ${r.id} took units of this refund's lines off the order.`
      if (r.status === 'fulfillment') return `Fulfillment ${r.id} with units of this refund's lines was cancelled.`
      if (r.owner) return `Return ${r.id} belongs to till refund ${r.owner.id} (command ${r.owner.command_id}).`
      const status = r.deleted ? 'deleted in Medusa after units came back on it'
        : r.status === 'received' ? 'received' : r.status === 'partially_received' ? 'partly received' : 'requested'
      const kind = r.exchange_id ? 'Exchange return' : r.claim_id ? 'Claim return' : 'Return'
      let message = `${kind} ${r.id} is ${status}.` + (r.partial ? " It holds only part of this refund's units." : '')
      if (kind === 'Return' && (r.deleted || r.status !== 'received') && r.hasReceipts) {
        if (!r.short) message += ' Enough units for this refund were already received on it. Do not receive them again.'
        else if (!r.deleted && !r.partial) message += ` Receive only those still missing in Medusa. If they did not come back, do not use same: ${settleInAdmin(advised, id, CHECK_PAID)}`
      }
      return message
    })
    for (const line of noRoom) messages.push(`Order line ${line.orderLineId} has ${line.left} ${line.left === 1 ? 'unit' : 'units'} left.`)
    messages.push('This run moved no money and no stock.')
    const end = stays ? 'leave this refund parked' : `run tally-ledger-resolve ${id} end <who> <reason>`, settleRest = settleInAdmin(advised, id, '', true)
    if (own && !own.deleted_at && !canceled) messages.push(`Leave this refund's return ${row.return_id} open and do not receive it.`)
    // `same` takes a return that still misses units only once they are received.
    const missing = (r: typeof outside[number]) => r.short && !r.deleted && !r.partial && r.hasReceipts
    const noOther = noRoom.length > 0 || outside.some(r => r.exchange_id || r.claim_id)
    // Medusa already put a cancelled fulfillment's units back into stock: a return only requested for them must not be received too (#2212).
    const keepOut = (r: typeof outside[number]) => !outside.some(other => other.status === 'fulfillment') || r.owner || r.partial || r.hasReceipts || r.exchange_id || r.claim_id || ['edit', 'fulfillment', 'received', 'partially_received'].includes(r.status) ? ''
      : `Do not receive ${r.id} in Medusa unless all its units are part of another fulfillment that still stands; if they are not, cancel it${noOther ? `, run tally-ledger-resolve ${id} resume and follow its directions instead of these` : ' before you follow the directions above'}. If it stays and holds this refund's goods, receive it, then use tally-ledger-resolve ${id} return ${r.id} same.`
    const putBack = outside.filter(r => r.status === 'fulfillment')
    const open = [...(own && !own.deleted_at && !canceled ? [row.return_id!] : []), ...outside.filter(r => r.tag === row.id && !r.deleted && !r.hasReceipts).map(r => r.id)]
    // An own return that already received units holds them, and Medusa refuses to cancel it (#2239).
    const received = outside.filter(r => r.tag === row.id && r.hasReceipts).map(r => r.id).join(' and ')
    const holds = received && !open.length ? `another return already holds them, or this refund's own return ${received} already received them`
      : `a return other than this refund's own${ownReturns(open)} already holds them${received && `, and unless this refund's own return ${received} already received them`}`
    const capital = (text: string) => text[0].toUpperCase() + text.slice(1)
    // Units of a fulfillment that still stands are not back in stock, whatever else is listed (#2239).
    const settleStanding = `never run resume or receive for this refund: Medusa already put the units of the cancelled ${putBack.length > 1 ? 'ones' : 'one'} back into stock. If some of this refund's units are part of another fulfillment that still stands, return only those, in Medusa Admin and without a refund, unless ${holds}.${open.length ? ` If Medusa refuses, cancel this refund's own return${ownReturns(open)} there first.` : ''} ${REQUESTED_ONLY} ${capital(settleRest)}`
    if (noOther) {
      let alternative = false
      for (const r of outside) {
        if (r.owner) {
          messages.push(`If that refund already covers this refund's goods, never run resume for this one: ${end}.`)
          alternative = true
        } else if (keepOut(r)) {
          messages.push(keepOut(r))
          alternative = true
        } else if (!r.partial && !r.exchange_id && !r.claim_id && r.status !== 'edit' && r.status !== 'fulfillment') {
          if (!r.hasReceipts && r.status !== 'received' && r.status !== 'partially_received') messages.push(`Receive ${r.id} in Medusa first, or cancel it and run tally-ledger-resolve ${id} resume.`)
          messages.push(`${missing(r) ? 'Once the missing units are received and' : 'If'} return ${r.id} holds this refund's goods, use tally-ledger-resolve ${id} return ${r.id} same.`)
          alternative = true
        }
      }
      // A return to keep out of stock comes first: the next run gives the direction for the standing units.
      const last = putBack.length && !outside.some(r => keepOut(r)) ? settleStanding : settleRest
      messages.push((alternative ? `If not, ${last}` : capital(last)) + restIncludes(row))
    } else {
      const settles = outside.find(r => r.status === 'edit' || r.status === 'fulfillment' || (r.partial && !r.owner))
      for (const r of outside) {
        const command = `tally-ledger-resolve ${id} return ${r.id}`
        if (r.status === 'edit') messages.push(`If those are the goods the customer brought back, never run resume for this refund: ${settleRest} If not, use ${command} other.`)
        else if (r.status === 'fulfillment') messages.push(...(r === putBack[0] ? [`If all of this refund's units are part of another fulfillment that still stands, use ${putBack.map(({ id: other }) => `tally-ledger-resolve ${id} return ${other} other`).join(' and ')}. If not, ${settleStanding}`] : []))
        else if (r.owner) messages.push(`If that refund already covers this refund's goods, never run resume for this one: ${end}. If this refund is for different units, use ${command} other.`)
        else if (r.partial) messages.push(`If none of them are this refund's goods, use ${command} other. If some are, use neither command and never run resume: ${settleRest}`)
        else if (keepOut(r)) messages.push(`${keepOut(r)} If it stays and holds different units, use ${command} other.`)
        else {
          if (!r.hasReceipts && r.status !== 'received' && r.status !== 'partially_received') messages.push(`Receive ${r.id} in Medusa first, or cancel it.`)
          messages.push(`${missing(r) && r.status !== 'received' ? 'Once the missing units are received and' : 'If'} these are this refund's goods, use ${command} same. If they are different units, use ${command} other.`)
        }
        if (r === settles) messages[messages.length - 1] += restIncludes(row)
      }
      const after = outside.some(r => r.status === 'fulfillment') ? 'Once other is noted for everything listed,' : outside.some(r => r.deleted || (r.hasReceipts && r.status !== 'received'))
        ? "If all the listed returns hold different goods, follow the directions above for each one, then" : 'After all listed returns are marked other or cancelled,'
      messages.push(`${after} run tally-ledger-resolve ${id} resume, or tally-ledger-resolve ${id} receive if the customer was already paid: it records the goods and pays nothing.`)
    }
    return stop(step, messages.join(' '), 'goods_returned')
  }
  let step: GoodsStop['step'] = 'return'
  try {
    let begun = false
    if (lines.length && !row.return_id) {
      const parked = await checkGoods('return')
      if (parked) return parked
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
            return stop('return', `orphan return ${orphanId} could not be cancelled: ${error.message}`)
          }
        }
        await probe(ctx.trx, order.id)
      }
      try {
        returnId ??= await beginReturn(container, { orderId: order.id, locationId: order.locationId, actorId, note: row.reason,
          refundRowId: row.id })
      } catch (error) {
        if (error instanceof LockLost) throw error
        return { ...stop('return', error.message), refused: error }
      }
      // Recorded at once, so a resume reuses this return and never begins a second one.
      await probe(ctx.trx, order.id)
      await write({ return_id: returnId })
      row.return_id = returnId
      begun = true
    }
    if (lines.length && !row.received_at) {
      if (!begun) {
        const parked = await checkGoods('receive')
        if (parked) return parked
      }
      await probe(ctx.trx, order.id)
      try {
        if (!allBack) await requestReturn(container, { returnId: row.return_id!, lines, actorId })
      } catch (error) {
        await probe(ctx.trx, order.id)
        if (!begun) throw error
        try {
          await cancelReturn(container, row.return_id!)
        } catch (cancelError) {
          // A return that could not be cancelled is left for an admin; a resume reuses it.
          return stop('return', `${error.message} (return ${row.return_id} left open: ${cancelError.message})`)
        }
        return { ...stop('return', error.message), refused: error }
      }
    }
    step = 'receive'
    if (lines.length && !row.received_at) {
      const parked = await checkGoods('receive')
      if (parked) return parked
      const message = await beforeReceive?.()
      if (message) return stop(step, message, 'refund_unrecorded')
      await probe(ctx.trx, order.id)
      if (!allBack) await receiveStep(container, { returnId: row.return_id!, lines, actorId })
      await write({ received_at: new Date() })
    }
    return null
  } catch (error) {
    if (error instanceof LockLost) throw error
    return { ...stop(step, error.message), failed: error }
  }
}

export function refundCreditLines(db: Knex, refundId: string) {
  return db('order_credit_line as c').join('tally_refund as f', 'f.order_id', 'c.order_id')
    .where('f.id', refundId).whereNull('c.deleted_at').where('c.amount', '<', 0)
    // Later order versions copy the line with a new id and created_at, preserving its original version.
    .whereRaw("coalesce(c.metadata->>'created_in_version', c.version::text) = c.version::text")
    .whereRaw("c.created_at >= f.created_at - interval '5 minutes'").orderBy('c.id').select('c.id', 'c.amount')
}

const unconfirmed = (order: RefundOrder, entry: MoneyEntry) => order.payments.some(part => part.id === entry.paymentId &&
    part.terminalClientPaymentId) ? cardMoneyUnconfirmedMessage
    : !order.tillId && order.payments.some(part => part.id === entry.paymentId && isStripeFamilyProvider(part.providerId))
      ? webCardMoneyUnconfirmedMessage : moneyUnconfirmedMessage

export function partialRefundMessage(commandId: string, order: RefundOrder, plan: MoneyEntry[]): string {
  const recorded = plan.filter(part => part.refundId), open = plan.filter(part => !part.refundId)
  const sentences = [
    `Already recorded for this refund: ${recorded.map(part => `Medusa refund ${part.refundId} on payment ${part.paymentId}`).join(', ')}.`,
    `${open.length} of its ${plan.length} payments ${open.length === 1 ? 'is' : 'are'} not recorded yet: ${open.map(part => part.paymentId).join(', ')}.`,
    ...open.filter(part => part.startedAt).map(part => `The refund on payment ${part.paymentId} was already started. ${unconfirmed(order, part)}`),
    `If Medusa already shows this refund's money on ${open.length === 1 ? 'that payment' : 'one of those payments'}, record it with tally-ledger-resolve ${commandId} apply <medusaRefundId>.`,
  ]
  const unstarted = open.filter(part => !part.startedAt)
  if (unstarted.length) {
    sentences.push('If the customer already got any of the rest another way, for example in cash from the drawer or by bank transfer, do not run resume; leave this refund parked.')
    const manual = unstarted.find(part => order.payment?.providerId === SYSTEM_PROVIDER_ID && part.paymentId === order.payment.id)
    if (manual) sentences.push(`The one exception is cash the till already handed over for payment ${manual.paymentId}: that is Medusa's manual payment, so resume only records its refund and sends no money.`)
    sentences.push(`Otherwise run tally-ledger-resolve ${commandId} resume before the register session closes: it pays or records what is still open, or says what to check first.`)
  }
  return sentences.join(' ')
}

async function runSteps(container: MedusaContainer, ctx: { id: string; claimToken: string; actorId?: string; order: RefundOrder
  row: RefundRow; trx: Knex.Transaction; continuing: boolean; moneyNotSent?: boolean }): Promise<Run> {
  const { id, claimToken, actorId, order, row } = ctx
  const plan = rowPlan(row, order)
  if (ctx.moneyNotSent) {
    // Keep the old start in the database until payment so a crash or another park still requires the check.
    const entry = plan.find(part => part.startedAt && !part.refundId)
    if (entry) entry.startedAt = null
    if (!plan.some(part => part.refundId)) row.money_started_at = null
  }
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const ledger = container.resolve<TallyLedgerModuleService>(TALLY_LEDGER_MODULE)
  const write = (fields: Record<string, unknown>) => knex('tally_refund').where({ id: row.id }).update({ ...fields, updated_at: knex.fn.now() })
  const park = (step: string, message: string, reason?: 'refund_unrecorded' | 'money_unconfirmed' | 'goods_returned') => parkRefund(container, ctx, step, message, reason)
  // Only a first attempt can give up its row and claim after a refused or cancelled return.
  const undo = async (error: Error): Promise<Run> => {
    await probe(ctx.trx, order.id)
    if (ctx.continuing) {
      if (row.return_id) await write({ return_id: null })
      return park('return', `Medusa would not start the return: ${error.message}. This run moved no money and no stock. Confirm or cancel an open order edit. Cancel an open return, claim or exchange of the same goods, do not receive it; finish or cancel one of other goods. Then run tally-ledger-resolve ${id} resume. If the same goods were already returned in Medusa, resume stops and names that return; it does not return or refund them again.`)
    }
    await knex('tally_refund').where({ id: row.id }).delete()
    return { outcome: failedOutcome(container, id, error), keepClaim: false }
  }
  // Never refund twice: Medusa must show no more refunded on the payment than the rows that recorded a refund. Checked before
  // the receive, so stock never moves when the money won't, and again before the money, for a resume past the receive.
  const unrecorded = async (paymentId: string) => {
    const payment = (await loadRefundOrder(container, order.id))?.payments.find(part => part.id === paymentId)
    if (!payment) throw new Error(`Order ${order.id} has no payment to refund`)
    const recorded = await recordedRefundsMinor(knex, order, paymentId)
    return payment.refundedMinor > recorded ? `refund_unrecorded: payment ${paymentId} shows ${payment.refundedMinor} refunded, tally_refund records ${recorded}` : null
  }
  let step = 'return'
  try {
    const stopped = await returnGoods(container, ctx, async () => {
      for (const entry of plan) {
        const message = await unrecorded(entry.paymentId)
        if (message) return message
      }
      return null
    })
    if (stopped) {
      step = stopped.step
      if (stopped.refused) return await undo(stopped.refused)
      if (stopped.failed) throw stopped.failed
      return await park(step, stopped.message, stopped.reason)
    }
    step = 'refund'
    // Both apply and unbaseline followed by apply need the goods received before we park for a possible repayment.
    if (ctx.continuing && !ctx.moneyNotSent) {
      const next = plan.find(part => !part.refundId)
      if (next && !next.startedAt && !await unrecorded(next.paymentId)) {
        const refusal = await repaymentRefusal(container, ctx.trx, order, row.id)
        if (refusal) return await park(step, refusal)
      }
    }
    // #546: a stock-only return moves no money.
    for (const entry of plan) {
      if (entry.refundId) continue
      const message = await unrecorded(entry.paymentId)
      if (message) return await park(step, message, 'refund_unrecorded')
      if (entry.startedAt) return await park(step, unconfirmed(order, entry), 'money_unconfirmed')
      await probe(ctx.trx, order.id)
      if (ctx.continuing) {
        const [credit] = await refundCreditLines(knex, row.id)
        const goods = row.lines.reduce((sum, line) => sum + line.netMinor + line.taxMinor, 0)
        const paid = plan.reduce((sum, part) => sum + (part.refundId ? part.totalMinor : 0), 0)
        const paymentMessage = paid > 0 ? `${minorToMajor(paid, order.decimals)} of this refund is already paid. This payment was not made.` : 'This run moved no money.'
        if (credit) return await park(step, `Credit line ${credit.id} was added to this order after the refund began, so the customer may already have this money. ${paymentMessage} If they do, leave this refund parked. If they don't, refund it on payment ${entry.paymentId} in Medusa Admin and use tally-ledger-resolve ${id} apply <medusaRefundId>.`)
        const left = plan.reduce((sum, part) => sum + (part.refundId ? 0 : part.totalMinor), 0)
        const need = Math.max(0, Math.min(left, goods - paid))
        const pendingDifference = need > 0 ? await orderPendingDifference(knex, order.id) : null
        if (pendingDifference != null) {
          const shown = MathBN.sub(0, pendingDifference), missing = await unbookedRefunds(knex, order.id)
          const owed = MathBN.sub(shown, missing), unbooked = MathBN.gt(missing, 0)
          const needMajor = minorToMajor(need, order.decimals)
          const tolerance = minorToMajor(row.lines.length + 1, order.decimals)
          if (MathBN.gt(MathBN.sub(needMajor, owed), tolerance)) {
            const balance = (amount: typeof owed) => MathBN.lt(amount, 0) ? `that the customer owes ${MathBN.abs(amount).toFixed(order.decimals)}`
              : `${amount.toFixed(order.decimals)} owed to the customer`
            const partMajor = minorToMajor(entry.totalMinor, order.decimals), apply = `tally-ledger-resolve ${id} apply <medusaRefundId>`
            const resume = `run tally-ledger-resolve ${id} resume`, settle = 'settle it there and leave this refund parked; later refunds of this order then also go through Medusa Admin.'
            const right = 'The right balance is the value of the returned goods, less the refunds already made for them, less any charge on this order that the customer has not paid, such as a return fee or added goods. Medusa can show another one when a refund was for goodwill or shipping, or when it booked a refund with a wrong amount or not at all.'
            if (!unbooked) return await park(step, `Medusa shows ${balance(shown)} on this order, but this refund still has ${needMajor} to pay for returned goods. ${paymentMessage} Look in Medusa Admin at what else changed on the order. ${right} If Medusa's amount is right, ${settle} If the customer should still get the full ${partMajor}, refund it on payment ${entry.paymentId} in Medusa Admin and use ${apply}. If you corrected the order, ${resume}.`)
            // Whether the missing refunds were for goods is not recorded, so the message gives both balances and when each is right (#1994).
            const done = plan.some(part => part !== entry && !part.refundId) ? `Then ${resume} for the rest of this refund. The rest can stop again; then follow that message. The till shows this refund as done when every part is paid.` : 'The till then shows this refund as done.'
            const shownFirst = balance(shown).replace(/^t/, 'T')
            return await park(step, `Medusa shows ${balance(shown)} on this order, and this refund still has ${needMajor} to pay for returned goods. Refunds already made on this order's payments are missing from that balance, ${MathBN.convert(missing).toFixed(order.decimals)} in all. With them taken off it would show ${balance(owed)}. That is right if the missing ones were for returned goods and there is no credit line for them. ${shownFirst} is right if they are missing in full, and were for goodwill or shipping with no credit line for them, or for returned goods with a credit line for the whole amount. Both need every other refund on this order to be for returned goods and booked with the amount paid. If neither fits, work it out. ${right} ${paymentMessage} Look in Medusa Admin first at the refunds on payment ${entry.paymentId}, at what they were for, and at what else changed on the order. If this refund is not there yet and the customer should still get the full ${partMajor}, refund that amount on payment ${entry.paymentId} in Medusa Admin and use ${apply}. If Medusa Admin shows an error, look at the payment again before you try once more, because the refund can be there. Do this before the register session of this refund is closed. ${done} If the customer should get less, ${settle} If you corrected a charge on the order, ${resume}.`)
          }
        }
      }
      entry.startedAt = new Date().toISOString()
      await write({ medusa_refunds: JSON.stringify(plan), money_started_at: row.money_started_at ??= new Date(entry.startedAt) })
      // Check the lock before paying, then record the refund id before probing for the next entry or applied.
      await probe(ctx.trx, order.id)
      const refundId = await moneyStep(container, { paymentId: entry.paymentId, amount: minorToMajor(entry.totalMinor, order.decimals), note: row.reason, actorId })
      await write({ medusa_refunds: JSON.stringify(plan.map(part => part === entry ? { ...part, refundId } : part)), ...(plan.length === 1 && { medusa_refund_id: refundId }) })
      entry.refundId = refundId
    }
    await probe(ctx.trx, order.id)
    await write({ status: 'applied', medusa_refund_id: plan.at(-1)?.refundId ?? null })
  } catch (error) {
    if (error instanceof LockLost) throw error
    // A moneyStep throw leaves the intent set: money_unconfirmed, never a guess that it failed.
    const intent = plan.find(part => part.startedAt && !part.refundId)
    if (intent) return park(step, `${error.message}. ${unconfirmed(order, intent)}`, 'money_unconfirmed')
    return park(step, error.message)
  }
  const result = refundResult(id, row)
  if (await takeOrderLock(ctx.trx, order.id)) await ledger.completeByCommand(id, result)
  return { outcome: { kind: 'result', result }, keepClaim: true }
}

async function releaseRefundClaim(container: MedusaContainer, id: string, token: string) {
  try {
    await container.resolve(ContainerRegistrationKeys.PG_CONNECTION).transaction(async trx => {
      const claim = trx('tally_command').where({ id, claim_token: token, status: 'in_progress' })
      if (!await claim.clone().forUpdate().first('id')) return
      // An insert holding the command lock may have committed while we waited. Read it in a fresh statement.
      const row = await trx('tally_refund').where({ command_id: id }).first('id')
      if (row) await claim.update({ updated_at: trx.raw('now() - make_interval(secs => ?)', [CLAIM_LEASE_SECONDS + 1]) })
      else await claim.del()
    })
  } catch (error) {
    container.resolve(ContainerRegistrationKeys.LOGGER).error(`Could not release command ${id}.`, error)
  }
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
    const recordOnly = !await mayApproveVariance(container, actorId)
    const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    const lookup = knex('tally_refund').where({ command_id: id }).orWhere({ client_refund_id: payload.clientRefundId })
      .first('id', 'command_id', 'status')
    let prior = recordOnly ? await lookup : undefined
    if (recordOnly && !prior) {
      const owner = await knex('tally_command').where({ id }).first('status', 'type')
      if (owner?.status === 'in_progress' && owner.type === command.type) return { kind: 'in_progress', id }
      if (owner && owner.status !== 'in_progress') prior = await lookup
      if (owner && !prior) return rejected(id, 'forbidden', 'Only a manager may refund a sale.')
    }
    // #1992: nobody began this refund, so the refusal closes the command. An earlier copy that arrives later then pays nothing.
    const closing = recordOnly && !prior
    const order = !recordOnly || prior?.status === 'applied' ? await loadRefundOrder(container, payload.orderId) : null
    const refusal = order && orderRefundRefusal(order, payload)
    const row = prior ?? (!closing && (!order || refusal) && await lookup)
    if (row && (!order || refusal || row.command_id !== id || row.status !== 'applied')) {
      if (row.command_id !== id) {
        return order && row.status === 'applied' ? alreadyRefunded(id, payload.clientRefundId, row.id) : { kind: 'in_progress', id }
      }
      if (!await knex('tally_command').where({ id }).first('id')) {
        const ledger = container.resolve<TallyLedgerModuleService>(TALLY_LEDGER_MODULE)
        try {
          await ledger.claim({ id, type: command.type, fingerprint: commandFingerprint(command) })
        } catch (error) {
          if (!MedusaError.isMedusaError(error) || error.type !== MedusaError.Types.CONFLICT) throw error
        }
      }
      // The answer for a parked command replaces this one in the reply.
      if (!recordOnly && refusal) await parkRefusedRefund(container, id, payload)
      return { kind: 'in_progress', id }
    }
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
    let insertRefused = false
    try {
      // Another command may have recorded this refund before the claim. Holding the claim, no other copy of this one can.
      if (closing && await lookup) return { kind: 'in_progress', id }
      const run = await knex.transaction(async (trx): Promise<Run> => {
        const run: Run = closing ? { outcome: rejected(id, 'forbidden', FORBIDDEN_FINAL_MESSAGE), keepClaim: false }
          : await runLocked(container, { id, claimToken: claim.claimToken, actorId, order, payload, refusal, recordOnly }, trx)
        insertRefused = !!run.insertRefused
        const { outcome } = run
        if (run.keepClaim || outcome.kind !== 'result' || outcome.result.status !== 'rejected') return run
        // A reused clientRefundId belongs to the other command, even when its refund has finished.
        if (outcome.result.error?.code === 'invalid_payload') return run
        if (await trx('tally_refund').where({ command_id: id }).first('id')) {
          return { outcome: { kind: 'in_progress', id }, keepClaim: true }
        }
        const result: CommandResult = { ...outcome.result, released: true }
        try {
          await ledger.complete(id, claim.claimToken, result)
          return { outcome: { kind: 'result', result }, keepClaim: true }
        } catch (error) {
          container.resolve(ContainerRegistrationKeys.LOGGER).error(`Could not store refund refusal for command ${id}.`, error)
          // An older till ends the refund on any refusal, so one that could not be stored is never given.
          if (closing) throw error
          return run
        }
      })
      keepClaim = run.keepClaim
      return run.outcome
    } catch (error) {
      // The independent insert saw the claim was lost even if the order connection died before commit.
      if (insertRefused) return { kind: 'in_progress', id }
      throw error
    } finally {
      if (!keepClaim) await releaseRefundClaim(container, id, claim.claimToken)
    }
  } catch (error) {
    return { kind: 'transient', id, message: error.message }
  }
}

export async function resumeInterruptedRefund(container: MedusaContainer, commandId: string): Promise<ExecuteOutcome> {
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const ledger = container.resolve<TallyLedgerModuleService>(TALLY_LEDGER_MODULE)
  const initial = await knex('tally_refund').where({ command_id: commandId }).first('order_id')
  if (!initial) throw new Error(`Command ${commandId} has no refund row: it never began. The till's next retry starts it once a login that may refund is signed in; nothing written`)
  return knex.transaction(async trx => {
    if (!await takeOrderLock(trx, initial.order_id)) throw new Error(`A refund of order ${initial.order_id} is in progress; try again`)
    const claimToken = await ledger.takeOverStaleClaim(commandId)
    if (!claimToken) throw new Error(`Command ${commandId} is still running or started under two minutes ago; try again in two minutes; nothing written`)
    const row: RefundRow = await trx('tally_refund').where({ command_id: commandId }).first()
    const order = await loadRefundOrder(container, row.order_id)
    if (!order) throw new Error(`Order ${row.order_id} of refund ${row.id} is missing`)
    const refusal = await paymentRefusalMessageForResume(trx, row, order)
    if (refusal) {
      await probe(trx, order.id)
      await knex('tally_refund').where({ id: row.id }).update({ status: 'needs_admin', updated_at: knex.fn.now() })
      await ledger.markNeedsAdmin(commandId, claimToken, { orderId: row.order_id, clientRefundId: row.client_refund_id,
        refundId: row.id, ...refusal })
      throw new Error(`Refund ${row.id}: ${refusal.message} Moved no money and no stock; it stays parked (${refusal.reason})`)
    }
    // If the check throws, the new token stays in_progress. Another resume can take it over after the lease.
    await checkResumeRefunds(container, row.id, resumePayments(row, order))
    const { outcome, keepClaim } = await runLocked(container, { id: commandId, claimToken, order, row }, trx)
    if (!keepClaim) {
      await releaseRefundClaim(container, commandId, claimToken)
      const message = outcome.kind === 'result' ? outcome.result.error?.message ?? outcome.result.status
        : outcome.kind === 'transient' ? outcome.message : outcome.kind
      throw new Error(`Refund ${row.id}: ${message}; nothing moved`)
    }
    return outcome
  })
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
    if (!row.medusa_refunds.length && Number(row.total_minor) > 0 && !order.payment) throw new Error(`Refund ${row.id}: this refund began before the plugin recorded which payment it is for, and the sale has no manual payment it could be for, so no Medusa refund can be recorded for it. Compare the payment provider's own records with the order's refunds in Medusa; nothing written`)
    if (row.lines.length && row.received_at === null) throw new Error(`Refund ${row.id} has not been received; run tally-ledger-resolve ${commandId} receive first, or return <returnId> same if its goods were returned in Medusa Admin`)
    if (!medusaRefundId || !order.payments.length) throw new Error('Usage: apply <medusaRefundId> (a refund on the order\'s payment)')
    if (row.medusa_refund_id && row.medusa_refund_id !== medusaRefundId) {
      throw new Error(`Refund ${row.id} already records Medusa refund ${row.medusa_refund_id}; use resume; nothing written`)
    }
    const refund = await knex('refund').where({ id: medusaRefundId }).whereIn('payment_id', rowPlan(row, order).map(part => part.paymentId)).whereNull('deleted_at').first('payment_id', 'raw_amount')
    if (!refund) throw new Error(`Refund ${medusaRefundId} is not a refund of order ${order.id}'s payment; nothing written`)
    const minor = medusaSumMinor(order.decimals, [refund.raw_amount.value])
    const result = refundResult(commandId, row)
    const sessionClosed = await knex.transaction(async trx => {
      const { rows: [{ locked }] } = await trx.raw("select pg_try_advisory_xact_lock(hashtext('tally_refund'), hashtext(?)) as locked", [order.id])
      if (!locked) throw new Error(`A refund of order ${order.id} is in progress; try again`)
      const { rows: [session] } = await trx.raw(`select id, register_id, status from tally_register_session where id = coalesce(
        (select id from tally_register_session where id = ?), (select session_id from tally_register_session_alias where id = ?)) for update`,
      [row.session_id, row.session_id])
      const other = await trx('tally_refund').whereRaw('(medusa_refund_id = ? or medusa_refunds @> ?::jsonb)', [medusaRefundId, JSON.stringify([{ refundId: medusaRefundId }])]).whereNot({ id: row.id }).first('id')
      if (other) throw new Error(`Refund ${medusaRefundId} is already recorded by refund ${other.id}; nothing written`)
      // A baseline already counts this money outside the till, so it cannot settle the parked refund too.
      const { metadata } = await trx('order').where({ id: order.id }).first('metadata')
      if ((metadata?.tally_refund_baselines ?? []).some((entry: { refundId: string }) => entry.refundId === medusaRefundId))
        throw new Error(`Refund ${medusaRefundId} is baselined on order ${order.id}, so it already counts as a refund made outside the till; nothing written`)
      const fresh = await trx('tally_refund').where({ id: row.id, status: 'needs_admin' }).first()
      if (!fresh) throw new Error(`Command ${commandId} changed while resolving; nothing written`)
      const plan = rowPlan(fresh, order), entry = plan.find(part => part.paymentId === refund.payment_id)!
      if (entry.refundId && entry.refundId !== medusaRefundId) throw new Error(`Refund ${row.id} already records Medusa refund ${entry.refundId}; use resume; nothing written`)
      if (minor !== entry.totalMinor) throw new Error(`Refund ${medusaRefundId} is ${minor}, refund ${row.id} is ${entry.totalMinor}; nothing written`)
      if (!await sessionTakesMoney(session, async (sql, params) => (await trx.raw(sql, params)).rows)) {
        await trx('tally_command').where({ id: commandId, status: 'needs_admin' }).update({ needs_admin_reason: JSON.stringify({
          orderId: row.order_id, clientRefundId: row.client_refund_id, refundId: row.id,
          step: 'session', reason: 'session_closed', message: sessionClosedMessage(row.id),
        }), updated_at: trx.fn.now() })
        return true
      }
      entry.refundId = medusaRefundId
      const open = plan.filter(part => !part.refundId).length
      const rows = await trx('tally_refund').where({ id: row.id, status: 'needs_admin' }).update({ medusa_refunds: JSON.stringify(plan), updated_at: trx.fn.now(),
        ...(open ? {} : { status: 'applied', medusa_refund_id: plan[plan.length - 1].refundId }) })
      if (rows !== 1) throw new Error(`Command ${commandId} changed while resolving; nothing written`)
      if (open) {
        const message = partialRefundMessage(commandId, order, plan)
        const commands = await trx('tally_command').where({ id: commandId, status: 'needs_admin' }).update({
          needs_admin_reason: trx.raw("jsonb_set(needs_admin_reason, '{message}', to_jsonb(?::text))", [message]), updated_at: trx.fn.now() })
        if (commands !== 1) throw new Error(`Command ${commandId} changed while resolving; nothing written`)
        return message
      }
      const commands = await trx('tally_command').where({ id: commandId, status: 'needs_admin' }).update({ status: 'applied',
        result: JSON.stringify(parseCommandResult(result)), needs_admin_reason: null, updated_at: trx.fn.now() })
      if (commands !== 1) throw new Error(`Command ${commandId} changed while resolving; nothing written`)
    })
    if (typeof sessionClosed === 'string') throw new Error(`Recorded ${medusaRefundId} on payment ${refund.payment_id}; run tally-ledger-resolve resume to finish the rest. Read this first: ${sessionClosed}`)
    if (sessionClosed) throw new Error(`Refund ${row.id}'s register session is closed; moved no money and no stock; it stays parked (session_closed)`)
    return { kind: 'result', result }
  }
  const refusal = await paymentRefusalMessageForResume(knex, row, order, moneyNotSent)
  if (refusal) {
    await knex('tally_command').where({ id: commandId, status: 'needs_admin' }).update({ needs_admin_reason: JSON.stringify({ orderId: row.order_id,
      clientRefundId: row.client_refund_id, refundId: row.id, ...refusal }), updated_at: knex.fn.now() })
    throw new Error(`Refund ${row.id}: ${refusal.message} Moved no money and no stock; it stays parked (${refusal.reason})`)
  }
  if (moneyNotSent && !order.tillId) {
    const unsent = rowPlan(row, order).find(entry => !entry.refundId && order.payments.some(part => part.id === entry.paymentId && isStripeFamilyProvider(part.providerId)))
    if (unsent) throw new Error(`Refund ${row.id}: payment ${unsent.paymentId} is a Stripe payment the till did not take, so the plugin cannot read its Stripe refunds. Check the PaymentIntent in the Stripe Dashboard and the order's refunds in Medusa: if Medusa shows the refund, use tally-ledger-resolve apply <medusaRefundId>; if neither shows it, check whether the customer was paid another way, and work out what they are still owed before anyone pays them. Only if they are still owed all of it, refund it in Medusa Admin, then apply that refund. Moved no money; it stays parked`)
  }
  await checkResumeRefunds(container, row.id, resumePayments(row, order))
  const claimToken = randomUUID()
  const claimAndRun = async (trx?: Knex.Transaction, clearStart?: () => Promise<void>) => {
    const taken = await knex('tally_command').where({ id: commandId, status: 'needs_admin' })
      .update({ status: 'in_progress', claim_token: claimToken, needs_admin_reason: null, updated_at: knex.fn.now() })
    if (taken !== 1) throw new Error(`Command ${commandId} changed while resolving; nothing written`)
    await clearStart?.()
    await knex('tally_refund').where({ id: row.id }).update({ status: 'in_progress', updated_at: knex.fn.now() })
    return runLocked(container, { id: commandId, claimToken, order, row: { ...row, status: 'in_progress' }, moneyNotSent }, trx)
  }
  const run = moneyNotSent ? await knex.transaction(async trx => {
    if (!await takeOrderLock(trx, order.id)) throw new Error(`A refund of order ${order.id} is in progress; try again`)
    if ((await trx('tally_command').where({ id: commandId }).first('needs_admin_reason'))?.needs_admin_reason?.reason !== 'money_unconfirmed') {
      throw new Error(`Refund ${row.id} is not parked money_unconfirmed; resume money-not-sent is only for that. Use tally-ledger-resolve resume, or apply <medusaRefundId>; nothing written`)
    }
    const own = await trx('tally_refund').where({ id: row.id }).first()
    const plan = rowPlan(own, order), entry = plan.find(part => part.startedAt && !part.refundId)
    const payments = (await loadRefundOrder(container, order.id))?.payments
    const payment = payments?.find(part => part.id === entry?.paymentId)
    if (!entry || !payment || payment.refundedMinor > await recordedRefundsMinor(trx, order, payment.id)) {
      throw new Error(`Refund ${row.id}: Medusa shows a refund this row has not recorded; check it and use tally-ledger-resolve apply <medusaRefundId>; nothing written`)
    }
    const refusal = await repaymentRefusal(container, trx, order, row.id)
    if (refusal) throw new Error(`${refusal}; nothing written`)
    return claimAndRun(trx, async () => {
      if (payments!.some(part => part.terminalClientPaymentId)) return
      // Clear the start even if the session closed: move runs the repayment check again before it pays.
      entry.startedAt = null
      await knex('tally_refund').where({ id: row.id }).update({
        medusa_refunds: JSON.stringify(plan), ...(!plan.some(part => part.refundId) && { money_started_at: null }), updated_at: knex.fn.now()
      })
    })
  }) : await claimAndRun()
  if (!run.keepClaim) {
    const ledger = container.resolve<TallyLedgerModuleService>(TALLY_LEDGER_MODULE)
    const parked = await knex('tally_refund').where({ id: row.id }).update({ status: 'needs_admin', updated_at: knex.fn.now() })
    if (!parked) throw new Error(`Refund ${row.id} is missing while parking command ${commandId}`)
    await ledger.markNeedsAdmin(commandId, claimToken, { orderId: row.order_id, clientRefundId: row.client_refund_id,
      refundId: row.id, step: 'resume', message: 'The order was busy; resume again' })
    throw new Error(`A refund of order ${order.id} is in progress; try again`)
  }
  return run.outcome
}
