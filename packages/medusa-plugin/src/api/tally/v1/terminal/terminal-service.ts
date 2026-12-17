import type { IPaymentModuleService, MedusaContainer, PaymentSessionDTO } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils'
import type {
  ServerTerminalAnswer, ServerTerminalState,
} from '@tallyui/core' with { 'resolution-mode': 'import' }
import { TALLY_LEDGER_MODULE } from '../../../../modules/tally-ledger'
import type TallyLedgerModuleService from '../../../../modules/tally-ledger/service'
import { TALLY_TERMINAL_MODULE } from '../../../../modules/tally-terminal'
import { terminalConfig, type TerminalOptions } from '../../../../modules/tally-terminal/config'
import {
  answerForIntent, collectDecision, configFailureAnswer, findClosure, heldAmountMinor, isClientPaymentId, parseCollectRequest, parseRef,
  readerAllowed, readerListFailure, refusalForReaderError, type IntentDecision, type TerminalRowState,
} from '../../../../modules/tally-terminal/contract'
import { TerminalLegBusyError, withTerminalLegLocks } from '../../../../modules/tally-terminal/leg-lock'
import { readerSettings, withReaderSettings } from '../../../../modules/tally-terminal/reader-settings'
import type TallyTerminalModuleService from '../../../../modules/tally-terminal/service'
import type { TallyTerminalPaymentRecord } from '../../../../modules/tally-terminal/service'
import {
  actionIntentId, stripeTerminal, StripeTerminalError, StripeUnavailableError,
  type StripePaymentIntent, type StripeTerminal,
} from '../../../../modules/tally-terminal/stripe-terminal'
import { currencyDecimals, minorToMajor } from '../../../../workflows/tally-order-create/money'

// The till's card legs on a Stripe smart reader (ADR 0027 section 2). Every answer is TallyUI's ServerTerminalAnswer;
// the one code outside its union is `store_unavailable` (Stripe unreachable, retryable). Holds are created and
// cancelled only through Medusa's payment module; the fetch client reads PaymentIntents and drives the reader.

type Answer = ServerTerminalAnswer
type Row = TallyTerminalPaymentRecord
type Context = {
  container: MedusaContainer; options: TerminalOptions; stripe: StripeTerminal
  records: TallyTerminalModuleService; payment: IPaymentModuleService
}

const refuse = (code: string, extra: { message?: string; retryable?: boolean; paymentIntentId?: string | null } = {}): Answer => {
  const { paymentIntentId, ...rest } = extra
  return { ok: false, code, ...rest, ...(paymentIntentId ? { paymentIntentId } : {}) }
}
const answer = (paymentIntentId: string, state: ServerTerminalState, failureReason?: string | null, amountMinor?: number): Answer =>
  ({ ok: true, paymentIntentId, state, ...(failureReason !== undefined ? { failureReason } : {}), ...(amountMinor !== undefined ? { amountMinor } : {}) })

/** The store's terminal setup, or the `store_configuration` refusal when it has none or a broken one. */
function context(container: MedusaContainer): Context | Answer {
  const pluginOptions = container.resolve<TallyLedgerModuleService>(TALLY_LEDGER_MODULE).getPluginOptions()
  const config = terminalConfig(container, pluginOptions)
  if (!config.ok) return refuse('store_configuration', { message: config.problem })
  return {
    container, options: config.options, stripe: stripeTerminal(config.apiKey),
    records: container.resolve<TallyTerminalModuleService>(TALLY_TERMINAL_MODULE),
    payment: container.resolve<IPaymentModuleService>(Modules.PAYMENT),
  }
}
const isAnswer = (value: Context | Answer): value is Answer => 'ok' in value

// Stripe's own error messages can carry a masked key suffix, so no answer passes one on (review F6).
const STRIPE_SILENT = 'Stripe did not answer; try again.'
const LEG_CLOSED = 'This card payment was closed; start a new one.'

/**
 * A broken setup answers `store_configuration`, a no-hold code, only for a leg with no live PaymentIntent (review F5).
 * The terminal module resolves without the setup, so the leg's row is still read.
 */
async function brokenSetup(container: MedusaContainer, refusal: Answer, clientPaymentId: unknown): Promise<Answer> {
  if (!isClientPaymentId(clientPaymentId)) return refusal
  const records = container.resolve<TallyTerminalModuleService>(TALLY_TERMINAL_MODULE)
  const [row] = await records.listTallyTerminalPayments({ client_payment_id: clientPaymentId })
  const decision = configFailureAnswer(row as Row | undefined)
  if (decision.code === 'store_configuration') return refusal
  return refuse(decision.code, { retryable: true, paymentIntentId: decision.paymentIntentId,
    message: "The store's card reader setup is broken; this payment is kept until it is fixed." })
}

/** Runs `fn` under the leg's lock; a lock still held elsewhere after the wait is retryable (review F2). */
async function underLegLock(container: MedusaContainer, clientPaymentId: string, fn: () => Promise<Answer>): Promise<Answer> {
  try {
    return await withTerminalLegLocks(container, [clientPaymentId], fn)
  } catch (error) {
    if (!(error instanceof TerminalLegBusyError)) throw error
    return refuse('store_unavailable', { retryable: true, message: 'Another request is working on this payment; try again.' })
  }
}

async function findRow(ctx: Context, clientPaymentId: string): Promise<Row | undefined> {
  const [row] = await ctx.records.listTallyTerminalPayments({ client_payment_id: clientPaymentId })
  return row
}
async function update(ctx: Context, id: string, data: Partial<Omit<Row, 'id'>>): Promise<Row> {
  const [row] = await ctx.records.updateTallyTerminalPayments({ selector: { id }, data })
  return row as Row
}

// Stripe did not answer: the outcome is unknown, so the leg stays held and the driver retries (not a no-hold code).
async function orUnavailable(paymentIntentId: () => string | null | undefined, fn: () => Promise<Answer>): Promise<Answer> {
  try {
    return await fn()
  } catch (error) {
    if (!(error instanceof StripeUnavailableError)) throw error
    return refuse('store_unavailable', { retryable: true, paymentIntentId: paymentIntentId(), message: STRIPE_SILENT })
  }
}

/**
 * Cancels the leg's PaymentIntent through the payment module: `cancelPayment` when a Payment exists (something
 * authorized the session), else `deletePaymentSession`, which cancels the PaymentIntent and drops the session.
 */
async function cancelThroughModule(ctx: Context, row: Row): Promise<void> {
  if (!row.payment_session_id) return
  const [session] = await ctx.payment.listPaymentSessions({ id: row.payment_session_id }, { relations: ['payment'] })
  if (session) await cancelSession(ctx, session)
}

async function cancelSession(ctx: Context, session: PaymentSessionDTO): Promise<void> {
  if (session.payment) {
    if (!session.payment.canceled_at) await ctx.payment.cancelPayment(session.payment.id)
    return
  }
  await ctx.payment.deletePaymentSession(session.id)
}

// The reader's current action is only a hint for a PaymentIntent still waiting for a card.
async function decide(ctx: Context, row: Row, pi: StripePaymentIntent): Promise<IntentDecision> {
  const reader = pi.status === 'requires_payment_method'
    ? await ctx.stripe.retrieveReader(row.reader_id).catch(() => null) : null
  return answerForIntent(pi, reader?.action, row.state as TerminalRowState)
}

/** The status rules (ADR 0027 section 2). Never authorizes; may cancel a declined or customer-cancelled PaymentIntent. */
async function settle(ctx: Context, row: Row, known?: StripePaymentIntent): Promise<Answer> {
  const piId = row.payment_intent_id!
  if (row.state === 'recorded') return refuse('payment_recorded', { paymentIntentId: piId })
  let pi = known ?? await ctx.stripe.retrievePaymentIntent(piId)
  let decision = await decide(ctx, row, pi)
  if (decision.kind === 'reread') decision = await decide(ctx, row, pi = await ctx.stripe.retrievePaymentIntent(piId))
  if (decision.kind === 'reread') decision = { kind: 'state', state: 'pending' }
  if (decision.kind === 'refusal') return refuse(decision.code, { paymentIntentId: piId })
  if (decision.cancel) await cancelThroughModule(ctx, row)
  if (decision.state !== row.state) await update(ctx, row.id, { state: decision.state })
  return answer(piId, decision.state, decision.failureReason, decision.state === 'authorized' ? heldAmountMinor(pi) : undefined)
}

/**
 * Gives a new leg its payment collection, session and PaymentIntent, resuming whatever an earlier attempt created.
 * The PaymentIntent must carry exactly `amountMinor`; otherwise the currency's major↔minor round trip failed, the
 * session is cancelled and the answer is `store_configuration`.
 */
async function openIntent(ctx: Context, start: Row): Promise<Row | Answer> {
  let row = start
  const amount = minorToMajor(Number(row.amount_minor), currencyDecimals(row.currency_code))
  if (!row.payment_collection_id) {
    const [collection] = await ctx.payment.createPaymentCollections([{ currency_code: row.currency_code, amount }])
    row = await update(ctx, row.id, { payment_collection_id: collection.id })
  }
  const [existing] = await ctx.payment.listPaymentSessions({ payment_collection_id: row.payment_collection_id! })
  const session = existing ?? await ctx.payment.createPaymentSession(row.payment_collection_id!, {
    provider_id: ctx.options.providerId, currency_code: row.currency_code, amount,
    data: {
      payment_method_types: ['card_present'], capture_method: 'manual',
      metadata: { tally_client_payment_id: row.client_payment_id },
    },
  })
  const piId = session.data?.id
  if (typeof piId !== 'string' || !piId.startsWith('pi_')) {
    await ctx.payment.deletePaymentSession(session.id)
    throw new Error(`${ctx.options.providerId} answered a session without a PaymentIntent`)
  }
  row = await update(ctx, row.id, { payment_session_id: session.id, payment_intent_id: piId })
  if (Number(session.data.amount) !== Number(row.amount_minor)) {
    await cancelThroughModule(ctx, row)
    await update(ctx, row.id, { state: 'cancelled' })
    return refuse('store_configuration', {
      paymentIntentId: piId, message: `The card provider cannot take ${row.currency_code.toUpperCase()} amounts exactly.`,
    })
  }
  return row
}

/** Collect steps 2 (retry) and 4-5 (new): get the PaymentIntent onto the reader once, then answer its state. */
async function resume(ctx: Context, start: Row, retry: boolean): Promise<Answer> {
  let row = start
  return orUnavailable(() => row.payment_intent_id, async () => {
    if (!row.payment_intent_id) {
      const opened = await openIntent(ctx, row)
      if ('ok' in opened) return opened
      row = opened
    }
    row = await ctx.records.retrieveTallyTerminalPayment(row.id)
    const piId = row.payment_intent_id!
    if (row.closed_at) {
      await cancelThroughModule(ctx, row)
      return refuse('payment_cancelled', { paymentIntentId: piId, message: LEG_CLOSED })
    }
    if (row.state !== 'pending' || row.processed_at) return settle(ctx, row)
    if (retry) {
      // An earlier attempt may have reached Stripe without hearing back: never send the PaymentIntent twice.
      const pi = await ctx.stripe.retrievePaymentIntent(piId)
      if (pi.status !== 'requires_payment_method' || pi.last_payment_error) return settle(ctx, row, pi)
      const reader = await ctx.stripe.retrieveReader(row.reader_id).catch(error => {
        if (error instanceof StripeTerminalError) return null
        throw error
      })
      if (actionIntentId(reader?.action) === piId) {
        row = await update(ctx, row.id, { processed_at: new Date() })
        return settle(ctx, row, pi)
      }
    }
    try {
      await ctx.stripe.processPaymentIntent(row.reader_id, piId)
    } catch (error) {
      if (!(error instanceof StripeTerminalError)) throw error
      const refusal = refusalForReaderError(error.code)
      if (refusal === undefined) throw error
      if (refusal !== null) {
        // The reader never asked for the card: release the PaymentIntent before a no-hold refusal.
        await cancelThroughModule(ctx, row)
        await update(ctx, row.id, { state: 'cancelled' })
        return refuse(refusal, { paymentIntentId: piId, message: `The reader refused the payment (${error.code}).` })
      }
      // terminal_reader_timeout: the reader may have the PaymentIntent after all; status finds out.
    }
    row = await update(ctx, row.id, { processed_at: new Date() })
    return retry ? settle(ctx, row) : answer(piId, 'pending')
  })
}

async function sellsCurrency(container: MedusaContainer, currency: string): Promise<boolean> {
  const regions = await container.resolve(Modules.REGION).listRegions({ currency_code: currency }, { take: 1 })
  return regions.length > 0
}

/** `POST /tally/v1/terminal/collect`. */
export async function collectLeg(container: MedusaContainer, body: unknown): Promise<Answer> {
  const clientPaymentId = (body as { clientPaymentId?: unknown } | null | undefined)?.clientPaymentId
  const ctx = context(container)
  if (isAnswer(ctx)) return brokenSetup(container, ctx, clientPaymentId)
  if (!isClientPaymentId(clientPaymentId)) return refuse('invalid_payload', { message: 'clientPaymentId must be a UUID.' })
  return underLegLock(container, clientPaymentId, async () => {
    const row = await findRow(ctx, clientPaymentId)
    if (row?.closed_at) return refuse('payment_cancelled', { paymentIntentId: row.payment_intent_id, message: LEG_CLOSED })
    const request = parseCollectRequest(body)
    if (row) {
      // A malformed body for a known leg is not a no-hold refusal: the leg may hold money.
      const decision = request ? collectDecision(row, request) : 'reused'
      if (decision === 'reused') {
        return refuse('client_payment_id_reused', {
          paymentIntentId: row.payment_intent_id, message: 'This clientPaymentId belongs to another payment.',
        })
      }
      if (decision === 'recorded') return refuse('payment_recorded', { paymentIntentId: row.payment_intent_id })
      return resume(ctx, row, true)
    }
    if (!request) return refuse('invalid_payload', { message: 'The collect request is malformed.' })
    if (request.paymentIntentId) return refuse('unknown_payment', { message: 'The store has no record of this payment.' })
    if (!(await sellsCurrency(container, request.currency))) {
      return refuse('invalid_payload', { message: `The store sells nothing in ${request.currency.toUpperCase()}.` })
    }
    const settings = await readerSettings(container, ctx.options)
    if (!settings.ok) return refuse('store_configuration', { message: settings.problem })
    const options = withReaderSettings(ctx.options, settings.settings)
    let locationReaders: string[] | undefined
    if (!options.readerIds && !options.lockToDefault) {
      try {
        locationReaders = (await ctx.stripe.listReaders(ctx.options.locationId)).map(reader => reader.id)
      } catch (error) {
        const failure = readerListFailure(error)
        if (!failure) throw error
        if (failure.code === 'store_unavailable') return refuse(failure.code, { retryable: true, message: STRIPE_SILENT })
        return refuse(failure.code, { message: `Stripe did not list the readers (${failure.stripeCode}).` })
      }
    }
    if (!readerAllowed(options, request.readerId, locationReaders)) {
      return refuse('unknown_reader', { message: 'This reader is not one the store lets tills use.' })
    }
    const created = await ctx.records.createTallyTerminalPayments({
      client_payment_id: request.clientPaymentId, amount_minor: request.amountMinor, currency_code: request.currency,
      reader_id: request.readerId, state: 'pending',
    }) as Row
    return resume(ctx, created, false)
  })
}

/** `GET /tally/v1/terminal/status`. */
export async function legStatus(container: MedusaContainer, query: unknown): Promise<Answer> {
  const ctx = context(container)
  if (isAnswer(ctx)) return brokenSetup(container, ctx, (query as { clientPaymentId?: unknown } | null | undefined)?.clientPaymentId)
  const ref = parseRef(query)
  if (!ref) return refuse('invalid_payload', { message: 'clientPaymentId and paymentIntentId are required.' })
  return underLegLock(container, ref.clientPaymentId, async () => {
    const row = await findRow(ctx, ref.clientPaymentId)
    if (!row || row.payment_intent_id !== ref.paymentIntentId) return refuse('unknown_payment')
    return orUnavailable(() => row.payment_intent_id, () => settle(ctx, row))
  })
}

/** `GET /tally/v1/terminal/find`: look up a card leg by clientPaymentId alone. */
export async function legFind(container: MedusaContainer, query: unknown): Promise<Answer> {
  const ctx = context(container)
  const clientPaymentId = (query as { clientPaymentId?: unknown } | null | undefined)?.clientPaymentId
  if (isAnswer(ctx)) return brokenSetup(container, ctx, clientPaymentId)
  if (!isClientPaymentId(clientPaymentId)) return refuse('invalid_payload', { message: 'clientPaymentId must be a UUID.' })
  return underLegLock(container, clientPaymentId, async () => {
    const row = await findRow(ctx, clientPaymentId)
    const closure = findClosure(row)
    if (closure === 'create') {
      // Collect refuses closed rows before collectDecision; order.create rejects the reference before reading the placeholders.
      await ctx.records.createTallyTerminalPayments({ client_payment_id: clientPaymentId, amount_minor: 0,
        currency_code: '', reader_id: '', state: 'cancelled', closed_at: new Date() })
    } else if (row && closure === 'close') {
      if (row.payment_collection_id) {
        const sessions = await ctx.payment.listPaymentSessions({ payment_collection_id: row.payment_collection_id }, { relations: ['payment'], take: null })
        for (const session of sessions) await cancelSession(ctx, session)
      }
      const knex = ctx.container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      // One UPDATE re-checks payment_intent_id under Postgres's row lock so the close and collect's PaymentIntent write cannot both win (#1423).
      const updated = await knex('tally_terminal_payment')
        .where({ id: row.id }).whereNull('payment_intent_id').whereNull('deleted_at')
        .update({ state: 'cancelled', closed_at: knex.fn.now(), updated_at: knex.fn.now() })
      if (updated === 0) {
        const fresh = await findRow(ctx, clientPaymentId)
        if (fresh?.payment_intent_id) return orUnavailable(() => fresh.payment_intent_id, () => settle(ctx, fresh))
      }
    } else if (row && closure === 'settle') {
      return orUnavailable(() => row.payment_intent_id, () => settle(ctx, row))
    }
    return refuse('unknown_payment')
  })
}

/** `POST /tally/v1/terminal/cancel`: stop the reader if it shows this PaymentIntent, then cancel the hold. */
export async function cancelLeg(container: MedusaContainer, body: unknown): Promise<Answer> {
  const ctx = context(container)
  if (isAnswer(ctx)) return brokenSetup(container, ctx, (body as { clientPaymentId?: unknown } | null | undefined)?.clientPaymentId)
  const ref = parseRef(body)
  if (!ref) return refuse('invalid_payload', { message: 'clientPaymentId and paymentIntentId are required.' })
  return underLegLock(container, ref.clientPaymentId, async () => {
    const row = await findRow(ctx, ref.clientPaymentId)
    if (!row || row.payment_intent_id !== ref.paymentIntentId) return refuse('unknown_payment')
    const piId = row.payment_intent_id
    if (row.state === 'recorded') return refuse('payment_recorded', { paymentIntentId: piId })
    return orUnavailable(() => piId, async () => {
      let pi = await ctx.stripe.retrievePaymentIntent(piId)
      if (pi.status === 'succeeded') return refuse('already_captured', { paymentIntentId: piId })
      if (pi.status !== 'canceled') {
        const reader = await ctx.stripe.retrieveReader(row.reader_id).catch(error => {
          if (error instanceof StripeTerminalError) return null
          throw error
        })
        if (reader?.action?.status === 'in_progress' && actionIntentId(reader.action) === piId) {
          try {
            await ctx.stripe.cancelAction(row.reader_id)
          } catch (error) {
            if (!(error instanceof StripeTerminalError)) throw error
            // Mid-authorization: the card may be charged in a moment, so the driver reads status and tries again.
            if (error.code === 'terminal_reader_busy') return answer(piId, 'pending')
          }
        }
        await cancelThroughModule(ctx, row)
        pi = await ctx.stripe.retrievePaymentIntent(piId)
      }
      if (pi.status === 'canceled') {
        if (row.state !== 'cancelled' && row.state !== 'declined') await update(ctx, row.id, { state: 'cancelled' })
        return answer(piId, 'cancelled')
      }
      return settle(ctx, row, pi)
    })
  })
}

/** `GET /tally/v1/terminal/readers` (ADR 0027 section 3): the location's readers a till may use. */
export async function listTerminalReaders(container: MedusaContainer) {
  const ctx = context(container)
  if (isAnswer(ctx)) return ctx
  const settings = await readerSettings(container, ctx.options)
  if (!settings.ok) return refuse('store_configuration', { message: settings.problem })
  const { readerIds, defaultReaderId, lockToDefault } = withReaderSettings(ctx.options, settings.settings)
  let readers
  try {
    readers = await ctx.stripe.listReaders(ctx.options.locationId)
  } catch (error) {
    if (!(error instanceof StripeTerminalError) && !(error instanceof StripeUnavailableError)) throw error
    const code = error instanceof StripeTerminalError ? ` (${error.code})` : ''
    return refuse('store_configuration', { message: `Stripe did not list the readers${code}.` })
  }
  return {
    readers: readers.filter(reader => !readerIds || readerIds.includes(reader.id)).map(reader => ({
      id: reader.id, label: reader.label || reader.id, status: reader.status === 'online' ? 'online' : 'offline',
      default: reader.id === defaultReaderId,
    })),
    defaultReader: defaultReaderId ?? null,
    lockToDefault: !!lockToDefault,
  }
}
