import type { IPaymentModuleService, MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, MathBN, Modules } from '@medusajs/framework/utils'
import { capturePaymentWorkflow } from '@medusajs/medusa/core-flows'
import type { CommandResult, OrderCreatePayload } from '@tallyui/core' with { 'resolution-mode': 'import' }
import { TALLY_LEDGER_MODULE } from '../../modules/tally-ledger'
import type TallyLedgerModuleService from '../../modules/tally-ledger/service'
import { TALLY_TERMINAL_MODULE } from '../../modules/tally-terminal'
import { paymentModuleConfig, stripeRegistration, terminalConfig } from '../../modules/tally-terminal/config'
import type TallyTerminalModuleService from '../../modules/tally-terminal/service'
import type { TallyTerminalPaymentRecord } from '../../modules/tally-terminal/service'
import { StripeTerminalError, StripeUnavailableError, stripeTerminal, type StripePaymentIntent, type StripeTerminal } from '../../modules/tally-terminal/stripe-terminal'
import { medusaSumMinor } from '../tally-order-refund/price'
import { exactTotalMinor } from './cash-rounding'
import { currencyDecimals, minorToMajor } from './money'

// order.create's card legs on a Stripe smart reader (ADR 0027 section 4). A payment is a terminal leg when its
// clientPaymentId has a tally_terminal_payment row; every other payment is untouched.

type Row = TallyTerminalPaymentRecord
type Payment = OrderCreatePayload['payments'][number]
type Rejection = NonNullable<CommandResult['error']>
type Warning = NonNullable<CommandResult['warnings']>[number]
export type TerminalLeg = { payment: Payment; row: Row }
/** What the order workflow and resume need: the legs' rows and collections, and the card total in minor units. */
export type PreparedLegs = { legs: Array<{ rowId: string; paymentCollectionId: string }>; terminalMinor: number }

const records = (container: MedusaContainer) => container.resolve<TallyTerminalModuleService>(TALLY_TERMINAL_MODULE)
const invalid = (clientPaymentId: string, problem: string): Rejection =>
  ({ code: 'invalid_payload', message: `payments[clientPaymentId=${clientPaymentId}]: ${problem}` })
// TallyUI/tallyui#2091 names this code; until then it is outside TU's union, like coupon_invalid (execute.ts).
const notAuthorized = (clientPaymentId: string, state: string): Rejection => ({
  code: 'payment_not_authorized', message: `The card payment ${clientPaymentId} is not authorized (${state}).`,
  data: { clientPaymentId, state },
} as Rejection)

/** Pairs each payment with its terminal row; payments without a row are not terminal legs. */
export function pairTerminalLegs(payload: Pick<OrderCreatePayload, 'payments'>, rows: Row[]): TerminalLeg[] {
  return payload.payments.flatMap(payment => {
    const row = rows.find(row => row.client_payment_id === payment.clientPaymentId)
    return row ? [{ payment, row }] : []
  })
}

/**
 * The plan checks (ADR 0027 section 4), before any write and before any Stripe call: each leg must match its collect,
 * belong to no other live order and not be declined or cancelled, and the legs together must not exceed the exact total.
 * `liveOrderId` is this clientOrderId's live order, if any.
 */
export function checkTerminalLegs(payload: Pick<OrderCreatePayload, 'totalMinor' | 'cashRoundings' | 'currency'>,
  legs: TerminalLeg[], liveOrderId: string | undefined): Rejection | null {
  for (const { payment, row } of legs) {
    const id = payment.clientPaymentId
    if (legs.filter(leg => leg.payment.clientPaymentId === id).length > 1) return invalid(id, 'the card payment appears twice')
    if (payment.method !== 'external') return invalid(id, `a card payment's method must be external, not ${payment.method}`)
    if (payment.reference !== row.payment_intent_id) return invalid(id, 'reference differs from the collected PaymentIntent')
    if (payment.amountMinor !== Number(row.amount_minor)) {
      return invalid(id, `amountMinor ${payment.amountMinor} differs from the collected ${Number(row.amount_minor)}`)
    }
    if (row.currency_code.toLowerCase() !== payload.currency.toLowerCase()) {
      return invalid(id, `the card payment is in ${row.currency_code.toUpperCase()}, the order in ${payload.currency.toUpperCase()}`)
    }
    if (row.state === 'recorded' && (!liveOrderId || row.order_id !== liveOrderId)) {
      return invalid(id, 'the card payment is recorded on another order')
    }
  }
  const terminalMinor = legs.reduce((sum, leg) => sum + leg.payment.amountMinor, 0)
  if (terminalMinor > exactTotalMinor(payload)) {
    return { code: 'invalid_payload', message: `payments: card payments ${terminalMinor} exceed the order total ${exactTotalMinor(payload)}` }
  }
  const dead = legs.find(leg => leg.row.state === 'declined' || leg.row.state === 'cancelled')
  return dead ? notAuthorized(dead.payment.clientPaymentId, dead.row.state) : null
}

/**
 * What a failed capture means, from the PaymentIntent re-read after it (`null`: Stripe did not answer). The
 * provider hides Stripe's error class, so the PaymentIntent's state is the evidence. A hold that may still be captured
 * is never cancelled: `uncertain`. `processing` is a capture Stripe may still finish, so it is uncertain too and the
 * sweeper retries it. A cancelled one is released; any other state is cancelled through the module.
 */
export function captureFailureDecision(piStatus: string | null): 'uncertain' | 'released' | 'cancel' {
  if (piStatus === null || piStatus === 'requires_capture' || piStatus === 'succeeded' || piStatus === 'processing') return 'uncertain'
  return piStatus === 'canceled' ? 'released' : 'cancel'
}

/** The terminal rows of the payload's payments. */
export async function terminalRowsFor(container: MedusaContainer, payload: Pick<OrderCreatePayload, 'payments'>): Promise<Row[]> {
  const ids = payload.payments.map(payment => payment.clientPaymentId)
  // An app without the terminal module (a bare test app) has no terminal rows: order.create is unchanged.
  if (!container.hasRegistration(TALLY_TERMINAL_MODULE)) return []
  return ids.length ? await records(container).listTallyTerminalPayments({ client_payment_id: ids }) as Row[] : []
}

/** The fetch client, built as the terminal routes build it (terminal-service.ts `context()`). */
export function stripeFor(container: MedusaContainer): StripeTerminal {
  const config = terminalConfig(container, container.resolve<TallyLedgerModuleService>(TALLY_LEDGER_MODULE).getPluginOptions())
  // A broken setup with a live hold is transient: the hold is kept until the store fixes it.
  if (!config.ok) throw new Error(`terminal setup: ${config.problem}`)
  return stripeTerminal(config.apiKey)
}

export function stripeForProvider(container: MedusaContainer, providerId: string): StripeTerminal {
  const config = paymentModuleConfig(container.resolve(ContainerRegistrationKeys.CONFIG_MODULE).modules)
  const apiKey = stripeRegistration(providerId, config)?.options?.apiKey
  if (typeof apiKey !== 'string' || !apiKey) throw new Error(`No Stripe API key for ${providerId}`)
  return stripeTerminal(apiKey)
}

/**
 * The plan checks, then for every leg not yet recorded on `liveOrderId`: the PaymentIntent must hold exactly the leg
 * (a pending row whose hold is in becomes authorized), and the session is authorized once (ADR 0027 R1). A
 * StripeUnavailableError propagates, so execute answers transient; nothing here cancels.
 */
export async function prepareTerminalLegs(container: MedusaContainer, payload: OrderCreatePayload, legs: TerminalLeg[],
  liveOrderId: string | undefined): Promise<PreparedLegs | { error: Rejection }> {
  const rejection = checkTerminalLegs(payload, legs, liveOrderId)
  if (rejection) return { error: rejection }
  const open = legs.filter(leg => leg.row.state !== 'recorded')
  const stripe = open.length ? stripeFor(container) : null
  const payment = container.resolve<IPaymentModuleService>(Modules.PAYMENT)
  for (const { payment: leg, row } of open) {
    const pi = await stripe!.retrievePaymentIntent(row.payment_intent_id!)
    if (pi.status !== 'requires_capture' || pi.amount_capturable !== leg.amountMinor) {
      return { error: notAuthorized(leg.clientPaymentId, pi.status) }
    }
    if (row.state === 'pending') await records(container).updateTallyTerminalPayments({ selector: { id: row.id }, data: { state: 'authorized' } })
    const [session] = await payment.listPaymentSessions({ id: row.payment_session_id! })
    if (session.authorized_at) continue
    try {
      await payment.authorizePaymentSession(session.id, {})
    } catch (error) {
      const now = await stripe!.retrievePaymentIntent(pi.id)
      if (now.status === 'canceled') return { error: notAuthorized(leg.clientPaymentId, now.status) }
      throw error
    }
  }
  return {
    legs: legs.map(({ row }) => ({ rowId: row.id, paymentCollectionId: row.payment_collection_id! })),
    terminalMinor: legs.reduce((sum, leg) => sum + leg.payment.amountMinor, 0),
  }
}

/** Links the collections to the order, skipping links that exist; answers the ones it created. */
export async function linkTerminalCollections(container: MedusaContainer, orderId: string, collectionIds: string[]): Promise<string[]> {
  if (!collectionIds.length) return []
  const { data: links } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({
    entity: 'order_payment_collection', fields: ['payment_collection_id'], filters: { order_id: orderId },
  })
  const created = collectionIds.filter(id => !links.some(link => link.payment_collection_id === id))
  if (created.length) await container.resolve(ContainerRegistrationKeys.LINK).create(created.map(payment_collection_id => ({
    [Modules.ORDER]: { order_id: orderId }, [Modules.PAYMENT]: { payment_collection_id },
  })))
  return created
}

export async function unlinkTerminalCollections(container: MedusaContainer, orderId: string, collectionIds: string[]) {
  if (collectionIds.length) await container.resolve(ContainerRegistrationKeys.LINK).dismiss(collectionIds.map(payment_collection_id => ({
    [Modules.ORDER]: { order_id: orderId }, [Modules.PAYMENT]: { payment_collection_id },
  })))
}

/** Marks the rows recorded on the order, skipping rows already recorded there; answers the ids it changed. */
export async function recordTerminalLegs(container: MedusaContainer, orderId: string, rowIds: string[]): Promise<string[]> {
  if (!rowIds.length) return []
  const rows = await records(container).listTallyTerminalPayments({ id: rowIds })
  const changed = rows.filter(row => row.state !== 'recorded' || row.order_id !== orderId).map(row => row.id)
  if (changed.length) await records(container).updateTallyTerminalPayments({ selector: { id: changed }, data: { state: 'recorded', order_id: orderId } })
  return changed
}

/** The record step's compensation: the legs are held again, on no order. Never cancels. */
export async function unrecordTerminalLegs(container: MedusaContainer, rowIds: string[]) {
  if (rowIds.length) await records(container).updateTallyTerminalPayments({ selector: { id: rowIds }, data: { state: 'authorized', order_id: null } })
}

/** Whether Stripe received exactly what the leg and Medusa's payment expect; warns when not, for a person to look. */
export function receivedAsExpected(container: MedusaContainer, row: Pick<Row, 'client_payment_id' | 'amount_minor'>,
  payment: { raw_amount?: unknown; currency_code: string }, pi: StripePaymentIntent): boolean {
  const medusaMinor = medusaSumMinor(currencyDecimals(payment.currency_code), [(payment.raw_amount as { value: string }).value])
  if (pi.amount_received === Number(row.amount_minor) && pi.amount_received === medusaMinor) return true
  container.resolve(ContainerRegistrationKeys.LOGGER).warn(`tally terminal sweep: ${row.client_payment_id} (${pi.id}): received ${pi.amount_received}, expected ${row.amount_minor} on the leg and ${medusaMinor} in Medusa. A person must check this payment.`)
  return false
}

/** Why a call to Stripe failed, for the log. Stripe's messages name reader paths and keys, so only its code is given. */
export function stripeFailureReason(error: unknown): string {
  return error instanceof StripeTerminalError ? `Stripe refused (${error.code})`
    : error instanceof StripeUnavailableError ? 'Stripe did not answer' : (error as Error).message
}

// A capture that is still running must not lose its row: Medusa makes the row, then asks Stripe. Stripe's client gives up
// well before 10 minutes, so an older row without its capture recorded belongs to a capture that was interrupted.
export const INTERRUPTED_CAPTURE_MS = 10 * 60 * 1000

const isYoung = (capture: { created_at?: unknown }) => Date.now() - new Date(capture.created_at as Date).getTime() <= INTERRUPTED_CAPTURE_MS

/**
 * What Medusa has of a card payment, read afresh. `young`: one of its capture rows without an order transaction may belong
 * to a capture that is still running. `booked`: at least one has its order transaction. `onTop`: none of it is booked, and
 * with it the order would get more than its full amount. That is the larger of two figures: the till's own exact total,
 * without its cash rounding, and the highest `current_order_total` of the order's versions from the second on (the present
 * one is too low after a return). The first version doesn't count: it holds the price before a coupon, and lacks the tax
 * of a sale priced without tax. Nor does `original_order_total`: it is only the total before the latest change, which in
 * the second version is that first price again. Without either figure nothing is on top.
 */
export async function medusaRecord(container: MedusaContainer, orderId: string, paymentId: string) {
  // The order's money is read first: a capture that ends between these reads is then seen as booked, not as money on top.
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const versions: { version: number; totals: Record<string, any> }[] = await knex('order_summary')
    .where({ order_id: orderId }).whereNull('deleted_at').orderBy('version', 'desc').select('version', 'totals')
  const settlement = (await knex('order').where({ id: orderId }).first('metadata'))?.metadata?.tally_pos_totals?.settlement
  const payment = await container.resolve<IPaymentModuleService>(Modules.PAYMENT).retrievePayment(paymentId, { relations: ['captures'] })
  const captures = payment.captures ?? []
  const booked = captures.length ? await container.resolve(Modules.ORDER).listOrderTransactions(
    { reference: 'capture', reference_id: captures.map(capture => capture.id) }, { take: null }) : []
  const missing = captures.filter(capture => !booked.some(transaction => transaction.reference_id === capture.id))
  const money = (totals: Record<string, any>, key: string) => totals[`raw_${key}`]?.value ?? totals[key] ?? 0
  const decimals = currencyDecimals(payment.currency_code)
  const figures = versions.filter(({ version }) => version > 1).map(({ totals }) => money(totals, 'current_order_total'))
  const till = [settlement?.totalMinor, settlement?.cashRoundingMinor ?? 0]
  if (till.every(Number.isSafeInteger)) figures.push(minorToMajor(till[0] - till[1], decimals))
  const after = MathBN.add(versions.length ? money(versions[0].totals, 'transaction_total') : 0, (payment as { raw_amount?: any }).raw_amount.value)
  return { captured: !!payment.captured_at, young: missing.some(isYoung), booked: booked.length > 0,
    onTop: figures.length > 0 && !booked.length && MathBN.gt(after, MathBN.add(MathBN.max(...figures), MathBN.convert(`0.5e-${decimals}`))) }
}

/**
 * The log line for a payment that waits for a person. The order may have room for it by now, so the line says what the
 * store found then. What to do depends on `status`, what Stripe says of the payment in this look, not on the stored mark.
 */
function needsPersonLine(row: Row, status: string): string {
  const subject = `the card payment ${row.client_payment_id} (${row.payment_intent_id})`
  const command = (action: 'record' | 'end') => `\`tally-terminal-resolve.js ${row.client_payment_id} ${action} <your name>\``
  const found = 'the order already had its full amount when the store found this payment'
  const givenBack = 'also because the other payment was given back and the customer kept the goods'
  return `tally terminal: order ${row.order_id}: ` + (status === 'succeeded'
    ? `Stripe has already taken the money of ${subject}, but ${found}, so nothing is recorded. A person must check. If the customer paid twice and both payments still stand, or if the goods came back and the other payment was given back, refund the card payment at Stripe yourself, nothing refunds it for you, then run ${command('end')}. If the order was marked as paid for this card payment and still is, run ${command('end')}. If the card payment belongs on the order, ${givenBack}, run ${command('record')}.`
    : status === 'requires_capture'
      ? `Stripe holds ${subject} but has not taken it, and ${found}, so nothing is captured. A person must check. If the customer paid another way and that payment still stands, or if the goods came back and the other payment was given back, run ${command('end')}, the hold then runs out by itself. If the order was marked as paid for this card payment and still is, capture it in the Stripe Dashboard first, then run ${command('end')}. To take this money, ${givenBack}, run ${command('record')}, which charges the customer's card.`
      : `Stripe has not taken the money of ${subject} and shows it as ${status}, and ${found}. A person must check. Run ${command('record')}: while Stripe has no money for this payment, that charges nothing and closes the payment. If the order was marked as paid for this card payment and still is, the customer still owes the money.`)
}

/** Removes the payment's capture rows when every one was left over by an interrupted capture, and logs `what`; otherwise removes none. */
async function clearInterruptedCaptures(container: MedusaContainer, paymentId: string, paymentIntentId: string, what: string) {
  const service = container.resolve<IPaymentModuleService>(Modules.PAYMENT)
  const payment = await service.retrievePayment(paymentId, { relations: ['captures'] })
  const captures = payment.captures ?? []
  if (!captures.length || payment.captured_at || payment.canceled_at) return
  if (captures.some(isYoung)) return
  const ids = captures.map(capture => capture.id)
  const booked = await container.resolve(Modules.ORDER).listOrderTransactions({ reference: 'capture', reference_id: ids })
  if (booked.length) return
  await service.deleteCaptures(ids)
  container.resolve(ContainerRegistrationKeys.LOGGER).warn(`tally terminal: ${paymentIntentId}: ${what}`)
}

/**
 * Records in Medusa a payment that Stripe has received in full. The caller has proven that in this look (the PaymentIntent
 * is `succeeded` and `receivedAsExpected`) and holds the payment's leg lock until this ends; this takes no lock itself.
 * It runs the workflow also when Medusa has the capture: Medusa then only adds the order transaction if it is missing.
 */
export async function recordReceivedPayment(container: MedusaContainer, paymentId: string, paymentIntentId: string): Promise<void> {
  try {
    await clearInterruptedCaptures(container, paymentId, paymentIntentId,
      'Medusa did not finish recording a capture that Stripe received. The interrupted capture is recorded again.')
    await capturePaymentWorkflow(container).run({ input: { payment_id: paymentId } })
  } catch (error) {
    const reason = String((error as Error)?.message ?? error).replace(/\.$/, '')
    throw new Error(`Stripe received this payment in full, but Medusa did not record it (${reason}). The store tries again. If this line keeps coming, a person must check this payment.`)
  }
}

/**
 * The capture phase (ADR 0027 section 4): captures each of the order's legs marked none or uncertain, once, through
 * core-flows (idempotent on a captured payment). A failed capture never fails the order; it answers a warning.
 * A leg already marked failed is not tried again or read at Stripe: only its warning is given, so the till doesn't
 * count that payment as taken.
 * `rowIds` are the legs' tally_terminal_payment ids; each row is re-read, so the caller holds the legs' locks.
 * A second look (`secondLook`, or an uncertain row) at the other legs reads the PaymentIntent first, also when Medusa already has the
 * capture: Medusa's provider answers a payment Stripe already took as captured in full, whatever was received. A first
 * capture sends no such read.
 * A second look compares the order's money with its full amount (`medusaRecord`) before it records a payment. A payment
 * that would come on top is not recorded: the row stays uncertain with `needs_person` set, and a person decides with
 * tally-terminal-resolve. Money that is booked after that comparison isn't seen. A second look also leaves a payment alone that Medusa has as
 * captured without its order transaction, until INTERRUPTED_CAPTURE_MS has passed: a capture in Medusa Admin takes no leg
 * lock and may be about to add that transaction itself.
 * `confirmed` is the PaymentIntent, just read, of the one payment a person chose to record: it is not read again, and may
 * come on top. The row keeps its `needs_person` whenever it stays uncertain.
 * Once a person was asked, no look records or captures the payment, whatever room the order has by then, until Medusa has
 * the payment or the hold is cancelled at Stripe.
 */
export async function captureTerminalLegs(container: MedusaContainer, orderId: string, rowIds: string[], secondLook = false,
  confirmed?: StripePaymentIntent): Promise<Warning[]> {
  if (!rowIds.length) return []
  const rows = (await records(container).listTallyTerminalPayments({ id: rowIds })).filter(row =>
    row.state === 'recorded' && row.order_id === orderId &&
    (row.capture_state === 'none' || row.capture_state === 'uncertain' || row.capture_state === 'failed'))
  const payment = container.resolve<IPaymentModuleService>(Modules.PAYMENT)
  const warnings: Warning[] = []
  for (const row of rows) {
    const ids = { clientPaymentId: row.client_payment_id, paymentIntentId: row.payment_intent_id! }
    if (row.capture_state === 'failed') {
      warnings.push({ code: 'payment_capture_failed', ...ids, holdReleased: row.hold_released === true })
      continue
    }
    // A person was asked about this payment. Only a final state ends that; every uncertain outcome keeps it.
    const waits = row.capture_state === 'uncertain' ? row.needs_person : null
    const set = (capture_state: 'captured' | 'failed' | 'uncertain', hold_released?: boolean, needs_person = capture_state === 'uncertain' ? waits : null) =>
      records(container).updateTallyTerminalPayments({ selector: { id: row.id }, data: { capture_state, needs_person, ...(hold_released === undefined ? {} : { hold_released }) } })
    const [found] = await payment.listPayments({ payment_session_id: row.payment_session_id! })
    if (!found) throw new Error(`terminal leg ${row.client_payment_id}: no payment for session ${row.payment_session_id}`)
    let received = false, held = false
    if (secondLook || row.capture_state === 'uncertain') {
      let pi: StripePaymentIntent | null = confirmed ?? null
      try {
        pi ??= await stripeFor(container).retrievePaymentIntent(row.payment_intent_id!)
      } catch (error) {
        container.resolve(ContainerRegistrationKeys.LOGGER).warn(`tally order.create: ${row.payment_intent_id} could not be checked, nothing is recorded: ${stripeFailureReason(error)}`)
      }
      if (!pi || ((found.captured_at || pi.status === 'succeeded') && !receivedAsExpected(container, row, found, pi))) {
        await set('uncertain')
        warnings.push({ code: 'payment_capture_uncertain', ...ids })
        continue
      }
      received = pi.status === 'succeeded'
      held = pi.status === 'requires_capture'
      const { captured, young, booked, onTop } = await medusaRecord(container, orderId, found.id)
      const needs = received ? 'received' : waits ?? (held ? 'held' : null)
      // A waiting payment is left alone whatever room the order has, until it is booked there or Stripe has let the hold go.
      const leave = waits ? !(received ? booked : pi.status === 'canceled') : onTop
      if (leave && needs && !confirmed) {
        await set('uncertain', undefined, needs)
        container.resolve(ContainerRegistrationKeys.LOGGER).warn(needsPersonLine(row, pi.status))
        warnings.push({ code: 'payment_capture_uncertain', ...ids })
        continue
      }
      if (young && (captured || confirmed)) {
        if (!confirmed) await set('uncertain')
        warnings.push({ code: 'payment_capture_uncertain', ...ids })
        continue
      }
    }
    try {
      if (received) await recordReceivedPayment(container, found.id, row.payment_intent_id!)
      else if (!found.captured_at) {
        // Medusa counts a leftover capture row as captured and would refuse the payment at every look.
        if (held) await clearInterruptedCaptures(container, found.id, row.payment_intent_id!,
          'Medusa did not finish a capture that never reached Stripe. The payment is captured again.')
        await capturePaymentWorkflow(container).run({ input: { payment_id: found.id } })
      }
      await set('captured')
      continue
    } catch (error) {
      container.resolve(ContainerRegistrationKeys.LOGGER).warn(`tally order.create: capture of ${row.payment_intent_id} failed: ${(error as Error).message}`)
    }
    const stripe = stripeFor(container)
    const decision = captureFailureDecision((await reread(stripe, row.payment_intent_id!))?.status ?? null)
    if (decision === 'uncertain') {
      await set('uncertain')
      warnings.push({ code: 'payment_capture_uncertain', ...ids })
      continue
    }
    if (decision === 'cancel') {
      await payment.cancelPayment(found.id).catch((error: Error) => container.resolve(ContainerRegistrationKeys.LOGGER)
        .warn(`tally order.create: cancel of ${row.payment_intent_id} after a failed capture failed: ${error.message}`))
    }
    const holdReleased = decision === 'released' || (await reread(stripe, row.payment_intent_id!))?.status === 'canceled'
    await set('failed', holdReleased)
    warnings.push({ code: 'payment_capture_failed', ...ids, holdReleased })
  }
  return warnings
}

// Any failed read is treated as Stripe not answering: the hold's fate is unknown.
const reread = (stripe: StripeTerminal, id: string): Promise<StripePaymentIntent | null> =>
  stripe.retrievePaymentIntent(id).catch(() => null)
