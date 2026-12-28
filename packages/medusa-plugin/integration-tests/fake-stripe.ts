// An in-memory Stripe for the http suites (ADR 0027 section 6). jest.config.js maps every `require('stripe')` here,
// so the payment-stripe provider's nested SDK copy gets this class, and the specs point the plugin's fetch client at
// `fakeStripeFetch`. It rejects what Stripe rejects: a fake that accepts more than Stripe hides real failures.

import { randomUUID } from 'node:crypto'
import type { StripeRefund } from '../src/modules/tally-terminal/stripe-terminal'

type LastPaymentError = { code: string; decline_code?: string; message: string }
export type FakePaymentIntent = {
  id: string; object: 'payment_intent'; amount: number; amount_capturable: number; amount_received: number
  currency: string; status: string; capture_method: string; payment_method_types: string[]
  metadata: Record<string, string>; last_payment_error: LastPaymentError | null
}
type ReaderAction = {
  type: 'process_payment_intent'; status: 'in_progress' | 'succeeded' | 'failed'
  failure_code: string | null; failure_message: string | null; process_payment_intent: { payment_intent: string }
}
export type FakeReader = {
  id: string; object: 'terminal.reader'; label: string; location: string; status: 'online' | 'offline'
  device_type: string; action: ReaderAction | null
}

type CaptureFailure = { kind: 'network' } | { kind: 'refused'; intentStatus: string }
type IntentCreateHook = (paymentIntentId: string) => Promise<void> | void
type IntentCancelHook = (paymentIntentId: string) => Promise<void> | void
type RefundEvent = 'missing' | 'duplicate' | 'keyless'
type EventsRead = 'normal' | 401 | 403 | 500 | 'network'

const state = {
  intents: new Map<string, FakePaymentIntent>(),
  nextIntentCreate: undefined as IntentCreateHook | undefined,
  nextIntentCancel: undefined as IntentCancelHook | undefined,
  refunds: new Map<string, StripeRefund & { object: 'refund' }>(),
  refundKeys: new Map<string, string>(),
  refundRequests: new Map<string, { id: string; amount?: number }>(),
  refundEvents: new Map<string, RefundEvent>(),
  eventsReads: [] as EventsRead[],
  loseRefund: false,
  readers: new Map<string, FakeReader>(),
  // Readers mid-authorization: cancel_action answers terminal_reader_busy.
  authorizing: new Set<string>(),
  idempotency: new Map<string, string>(),
  failures: [] as Array<{ path: string; code: string; paymentIntent?: string }>,
  // Paths whose next request is applied and then answers with a network failure (the response is lost).
  lost: [] as string[],
  // The SDK's next captures fail: `network` before applying, `refused` after the PaymentIntent moved to `intentStatus`.
  captureFailures: [] as CaptureFailure[],
  // The SDK's next paymentIntents.cancel fails with a connection error before applying.
  failIntentCancel: false,
  // The next fetch read of a PaymentIntent waits for its release, then answers the state at release time.
  heldReads: [] as Array<{ id: string; reached: () => void; released: Promise<void> }>,
  counters: { paymentIntentsCreated: 0, processCalls: 0, cancelActionCalls: 0, intentCancels: 0, captures: 0, refunds: 0 },
  sequence: 0,
}

export class FakeStripeError extends Error {
  type: string; code: string | undefined; decline_code?: string; statusCode: number
  raw: Record<string, unknown>; payment_intent?: FakePaymentIntent
  constructor(code: string | undefined, message: string, statusCode = 400, paymentIntent?: FakePaymentIntent) {
    super(message)
    this.type = 'StripeInvalidRequestError'
    this.code = code
    this.statusCode = statusCode
    this.payment_intent = paymentIntent
    this.raw = { code, message, type: 'invalid_request_error', payment_intent: paymentIntent }
  }
}

const copy = <T>(value: T): T => structuredClone(value)
const nextId = (prefix: string) => `${prefix}_fake${++state.sequence}`

function intent(id: string): FakePaymentIntent {
  const found = state.intents.get(id)
  if (!found) throw new FakeStripeError('resource_missing', `No such payment_intent: '${id}'`, 404)
  return found
}

function takeFailure(path: string, paymentIntent: string | null): string | undefined {
  const index = state.failures.findIndex(failure => path.endsWith(failure.path) && (!failure.paymentIntent || failure.paymentIntent === paymentIntent))
  if (index < 0) return undefined
  return state.failures.splice(index, 1)[0].code
}

function storeRefund(paymentIntentId: string, amount: number,
  options: { status?: string; created?: number; currency?: string; idempotencyKey?: string } = {}) {
  const refund = { id: nextId('re'), object: 'refund' as const, amount, currency: options.currency ?? intent(paymentIntentId).currency,
    status: options.status ?? 'succeeded', payment_intent: paymentIntentId, created: options.created ?? Math.floor(Date.now() / 1000) }
  state.refunds.set(refund.id, refund)
  state.refundKeys.set(refund.id, options.idempotencyKey ?? randomUUID())
  return copy(refund)
}

// The SDK surface `@medusajs/payment-stripe` (dist/core/stripe-base.js) reaches on the payment session paths.
export default class Stripe {
  constructor(readonly apiKey: string) {}

  paymentIntents = {
    create: async (params: Record<string, any>, options?: { idempotencyKey?: string }) => {
      const key = options?.idempotencyKey
      if (key && state.idempotency.has(key)) return copy(intent(state.idempotency.get(key)!))
      if (params.automatic_payment_methods?.enabled && params.payment_method_types?.length) {
        throw new FakeStripeError(undefined,
          'You cannot enable `automatic_payment_methods` and specify `payment_method_types`.')
      }
      if (!Number.isSafeInteger(params.amount) || params.amount < 1) {
        throw new FakeStripeError('parameter_invalid_integer', 'Invalid amount')
      }
      const created: FakePaymentIntent = {
        id: nextId('pi'), object: 'payment_intent', amount: params.amount, amount_capturable: 0, amount_received: 0,
        currency: String(params.currency).toLowerCase(), status: 'requires_payment_method',
        capture_method: params.capture_method ?? 'automatic', payment_method_types: params.payment_method_types ?? ['card'],
        metadata: { ...(params.metadata ?? {}) }, last_payment_error: null,
      }
      state.intents.set(created.id, created)
      state.counters.paymentIntentsCreated++
      if (key) state.idempotency.set(key, created.id)
      const hook = state.nextIntentCreate
      state.nextIntentCreate = undefined
      if (hook) await hook(created.id)
      return copy(created)
    },
    retrieve: async (id: string) => copy(intent(id)),
    update: async (id: string, params: Record<string, any>) => {
      const found = intent(id)
      if (found.status !== 'requires_payment_method') {
        throw new FakeStripeError('payment_intent_unexpected_state', 'This PaymentIntent cannot be updated', 400, copy(found))
      }
      if (params.amount !== undefined) found.amount = params.amount
      return copy(found)
    },
    cancel: async (id: string) => {
      const hook = state.nextIntentCancel
      state.nextIntentCancel = undefined
      if (hook) await hook(id)
      if (state.failIntentCancel) {
        state.failIntentCancel = false
        throw Object.assign(new Error('An error occurred with our connection to Stripe.'), { type: 'StripeConnectionError' })
      }
      const found = intent(id)
      // Stripe cancels a processing PaymentIntent only in rare cases; the fake always refuses it.
      if (found.status === 'canceled' || found.status === 'succeeded' || found.status === 'processing') {
        throw new FakeStripeError('payment_intent_unexpected_state',
          `You cannot cancel this PaymentIntent because it has a status of ${found.status}.`, 400, copy(found))
      }
      found.status = 'canceled'
      found.amount_capturable = 0
      state.counters.intentCancels++
      return copy(found)
    },
    capture: async (id: string) => {
      const found = intent(id)
      const failure = state.captureFailures.shift()
      if (failure?.kind === 'network') {
        throw Object.assign(new Error('An error occurred with our connection to Stripe.'), { type: 'StripeConnectionError' })
      }
      if (failure) setStatus(found, failure.intentStatus)
      if (found.status !== 'requires_capture') {
        throw new FakeStripeError('payment_intent_unexpected_state',
          `This PaymentIntent could not be captured because it has a status of ${found.status}.`, 400, copy(found))
      }
      found.status = 'succeeded'
      found.amount_received = found.amount_capturable
      found.amount_capturable = 0
      state.counters.captures++
      return copy(found)
    },
  }

  refunds = {
    create: async (params: { payment_intent: string; amount?: number }, options?: { idempotencyKey?: string }) => {
      const key = options?.idempotencyKey
      const prior = key === undefined ? undefined : state.refundRequests.get(key)
      if (prior) {
        const refund = state.refunds.get(prior.id)!
        if (refund.payment_intent !== params.payment_intent || prior.amount !== params.amount) {
          throw new FakeStripeError('idempotency_error', 'The same idempotency key was used with different parameters')
        }
        return copy(refund)
      }
      const found = intent(params.payment_intent)
      if (found.status !== 'succeeded') throw new FakeStripeError('charge_not_captured', 'This charge has not been captured')
      let left = found.amount_received
      for (const refund of state.refunds.values()) {
        if (refund.payment_intent === found.id && ['succeeded', 'pending', 'requires_action'].includes(refund.status)) left -= refund.amount
      }
      if (left <= 0) throw new FakeStripeError('charge_already_refunded', 'This charge has already been refunded')
      const amount = params.amount ?? left
      if (amount > left) throw new FakeStripeError(undefined, `Refund amount (${amount}) is greater than unrefunded amount on charge (${left})`)
      const refund = storeRefund(found.id, amount, { idempotencyKey: key })
      if (key !== undefined) state.refundRequests.set(key, { id: refund.id, amount: params.amount })
      state.counters.refunds++
      if (state.loseRefund) {
        state.loseRefund = false
        throw Object.assign(new Error('An error occurred with our connection to Stripe.'), { type: 'StripeConnectionError' })
      }
      return refund
    },
  }
}

function setStatus(pi: FakePaymentIntent, status: string) {
  pi.status = status
  pi.amount_capturable = status === 'requires_capture' ? pi.amount : 0
  if (status === 'succeeded' && !pi.amount_received) pi.amount_received = pi.amount
}

function present(readerId: string, cardNumber: string) {
  const reader = state.readers.get(readerId)
  if (!reader) throw new FakeStripeError('resource_missing', `No such terminal.reader: '${readerId}'`, 404)
  const action = reader.action
  if (!action || action.status !== 'in_progress') {
    throw new FakeStripeError('terminal_reader_action_unsupported', 'The reader has no payment to present a card to')
  }
  const pi = intent(action.process_payment_intent.payment_intent)
  if (pi.status !== 'requires_payment_method') {
    throw new FakeStripeError('intent_invalid_state', `PaymentIntent has a status of ${pi.status}`, 400)
  }
  if (cardNumber === '4242424242424242') {
    pi.status = 'requires_capture'
    pi.amount_capturable = pi.amount
    pi.last_payment_error = null
    action.status = 'succeeded'
    return
  }
  if (cardNumber === '4000000000009995') {
    pi.last_payment_error = { code: 'card_declined', decline_code: 'insufficient_funds', message: 'Your card has insufficient funds.' }
    action.status = 'failed'
    action.failure_code = 'card_declined'
    action.failure_message = 'Your card has insufficient funds.'
    return
  }
  throw new FakeStripeError('parameter_invalid', `The fake does not know test card ${cardNumber}`)
}

function readerFor(id: string) {
  const reader = state.readers.get(id)
  if (!reader) throw new FakeStripeError('resource_missing', `No such terminal.reader: '${id}'`, 404)
  return reader
}

function rest(method: string, path: string, query: URLSearchParams, form: URLSearchParams): unknown {
  if (method === 'GET' && path === '/v1/events') {
    const read = state.eventsReads.shift()
    if (read === 'network') throw new TypeError('fetch failed')
    if (read === 401) throw new FakeStripeError('authentication_error', 'Invalid API key', 401)
    if (read === 403) throw new FakeStripeError('permission_denied', 'The API key cannot read Events', 403)
    if (read === 500) throw new FakeStripeError('server_error', 'Internal server error', 500)
    const type = query.get('type')
    if (!type) throw new FakeStripeError('parameter_missing', 'Missing required param: type.')
    const since = Math.max(Number(query.get('created[gte]')), Math.floor(Date.now() / 1000) - 30 * 86400)
    const until = Number(query.get('created[lte]') ?? Infinity)
    const after = query.get('starting_after'), limit = Number(query.get('limit') ?? 10)
    const events = [...state.refunds.values()].reverse().sort((left, right) => right.created - left.created).flatMap(({ id, created }) => {
      const mode = state.refundEvents.get(id)
      if (type !== 'refund.created' || created < since || created > until || mode === 'missing') return []
      const event = { id: `evt_${id}`, type, created, data: { object: { id } },
        request: { id: `req_${id}`, idempotency_key: mode === 'keyless' ? null : state.refundKeys.get(id) } }
      return mode === 'duplicate' ? [event, { ...event, id: `evt_${id}_duplicate` }] : [event]
    })
    const start = after === null ? 0 : events.findIndex(event => event.id === after) + 1
    return { object: 'list', data: events.slice(start, start + limit), has_more: events.length > start + limit, url: path }
  }
  const refundId = /^\/v1\/refunds\/([^/]+)$/.exec(path)?.[1]
  if (method === 'GET' && refundId) {
    const refund = state.refunds.get(decodeURIComponent(refundId))
    if (!refund) throw new FakeStripeError('resource_missing', `No such refund: '${refundId}'`, 404)
    return copy(refund)
  }
  if (method === 'GET' && path === '/v1/refunds') {
    const paymentIntent = query.get('payment_intent')
    const since = query.get('created[gte]')
    const after = query.get('starting_after')
    const limit = Number(query.get('limit') ?? 10)
    const refunds = [...state.refunds.values()].reverse().sort((left, right) => right.created - left.created)
    const start = after === null ? 0 : refunds.findIndex(refund => refund.id === after) + 1
    const matches = refunds.slice(start).filter(refund => (paymentIntent === null || refund.payment_intent === paymentIntent)
      && (since === null || refund.created >= Number(since)))
    return { object: 'list', data: matches.slice(0, limit), has_more: matches.length > limit, url: path }
  }
  if (method === 'GET' && path === '/v1/terminal/readers') {
    const location = query.get('location')
    const data = [...state.readers.values()].filter(reader => !location || reader.location === location)
    return { object: 'list', data: copy(data), has_more: false, url: '/v1/terminal/readers' }
  }
  let match = /^\/v1\/terminal\/readers\/([^/]+)$/.exec(path)
  if (method === 'GET' && match) return copy(readerFor(match[1]))
  match = /^\/v1\/terminal\/readers\/([^/]+)\/process_payment_intent$/.exec(path)
  if (method === 'POST' && match) {
    const reader = readerFor(match[1])
    if (reader.status === 'offline') throw new FakeStripeError('terminal_reader_offline', 'Reader is offline')
    if (state.authorizing.has(reader.id) || reader.action?.status === 'in_progress') {
      throw new FakeStripeError('terminal_reader_busy', 'Reader is busy')
    }
    const pi = intent(form.get('payment_intent') ?? '')
    if (pi.status !== 'requires_payment_method') {
      throw new FakeStripeError('intent_invalid_state', `PaymentIntent has a status of ${pi.status}`)
    }
    // A reader takes only a card_present PaymentIntent, and the till's holds are manual capture (ADR 0027 section 1).
    // Stripe refuses a PaymentIntent the reader cannot process with intent_invalid_state (ADR 0027, Stripe facts).
    if (!pi.payment_method_types.includes('card_present') || pi.capture_method !== 'manual') {
      throw new FakeStripeError('intent_invalid_state',
        'This PaymentIntent cannot be processed on a reader: it needs card_present and manual capture.')
    }
    state.counters.processCalls++
    reader.action = { type: 'process_payment_intent', status: 'in_progress', failure_code: null, failure_message: null,
      process_payment_intent: { payment_intent: pi.id } }
    return copy(reader)
  }
  match = /^\/v1\/terminal\/readers\/([^/]+)\/cancel_action$/.exec(path)
  if (method === 'POST' && match) {
    const reader = readerFor(match[1])
    if (reader.status === 'offline') throw new FakeStripeError('terminal_reader_offline', 'Reader is offline')
    if (state.authorizing.has(reader.id)) throw new FakeStripeError('terminal_reader_busy', 'Reader is busy')
    state.counters.cancelActionCalls++
    reader.action = null
    return copy(reader)
  }
  match = /^\/v1\/payment_intents\/([^/]+)$/.exec(path)
  if (method === 'GET' && match) return copy(intent(match[1]))
  match = /^\/v1\/test_helpers\/terminal\/readers\/([^/]+)\/present_payment_method$/.exec(path)
  if (method === 'POST' && match) {
    present(match[1], form.get('card_present[number]') ?? '')
    return copy(readerFor(match[1]))
  }
  throw new FakeStripeError('resource_missing', `Unrecognized request URL (${method}: ${path})`, 404)
}

/** A fetch for `https://api.stripe.com` that answers from the fake; specs route only that origin here. */
export async function fakeStripeFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input.toString() : input.url)
  const method = (init?.method ?? 'GET').toUpperCase()
  const headers = new Headers(init?.headers)
  if (!/^Bearer \S+$/.test(headers.get('authorization') ?? '')) {
    return Response.json({ error: { type: 'invalid_request_error', message: 'No API key provided.' } }, { status: 401 })
  }
  const heldIndex = method === 'GET' ? state.heldReads.findIndex(held => url.pathname === `/v1/payment_intents/${held.id}`) : -1
  if (heldIndex >= 0) {
    const [held] = state.heldReads.splice(heldIndex, 1)
    held.reached()
    await held.released
  }
  const failure = takeFailure(url.pathname, url.searchParams.get('payment_intent'))
  if (failure === 'network') throw new TypeError('fetch failed')
  const lostIndex = state.lost.findIndex(lost => url.pathname.endsWith(lost))
  const lose = lostIndex >= 0 && state.lost.splice(lostIndex, 1).length > 0
  try {
    if (failure) throw new FakeStripeError(failure, `Injected ${failure}`, failure === 'server_error' ? 500 : failure === 'resource_missing' ? 404 : 400)
    const body = rest(method, url.pathname, url.searchParams, new URLSearchParams(typeof init?.body === 'string' ? init.body : ''))
    if (lose) throw new TypeError('fetch failed')
    return Response.json(body)
  } catch (error) {
    if (!(error instanceof FakeStripeError)) throw error
    if (lose) throw new TypeError('fetch failed')
    return Response.json({ error: { code: error.code, decline_code: error.decline_code, message: error.message,
      type: 'invalid_request_error' } }, { status: error.statusCode })
  }
}

/** Replaces `globalThis.fetch` so Stripe's origin goes to the fake and every other URL passes through; returns the restore. */
export function installFakeStripeFetch(): () => void {
  const original = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const href = typeof input === 'string' || input instanceof URL ? input.toString() : input.url
    return href.startsWith('https://api.stripe.com/') ? fakeStripeFetch(input, init) : original(input, init)
  }) as typeof fetch
  return () => { globalThis.fetch = original }
}

export const fakeStripe = {
  onNextIntentCreate(fn: IntentCreateHook) { state.nextIntentCreate = fn },
  onNextIntentCancel(fn: IntentCancelHook) { state.nextIntentCancel = fn },
  addReader(id: string, options: { location: string; status?: 'online' | 'offline'; label?: string }) {
    state.readers.set(id, { id, object: 'terminal.reader', label: options.label ?? id, location: options.location,
      status: options.status ?? 'online', device_type: 'simulated_wisepos_e', action: null })
  },
  setReaderStatus(id: string, status: 'online' | 'offline') { readerFor(id).status = status },
  /** Marks a reader as mid-authorization (cancel_action answers terminal_reader_busy) or clears it. */
  setAuthorizing(id: string, authorizing: boolean) {
    if (authorizing) state.authorizing.add(id)
    else state.authorizing.delete(id)
  },
  present(readerId: string, cardNumber: string) { present(readerId, cardNumber) },
  partialAuthorize(paymentIntentId: string, amountCapturable: number) {
    intent(paymentIntentId).amount_capturable = amountCapturable
  },
  /** The next request whose path ends with `path` fails with `code`; `network` makes the fetch reject. */
  failNext(path: string, code: string, paymentIntent?: string) { state.failures.push({ path, code, paymentIntent }) },
  /** The next request whose path ends with `path` is applied (state and counters move), then the fetch rejects. */
  loseNextResponse(path: string) { state.lost.push(path) },
  failNextCapture(failure: CaptureFailure) { state.captureFailures.push(failure) },
  /** The SDK's next paymentIntents.cancel throws a connection error without applying. */
  failNextIntentCancel() { state.failIntentCancel = true },
  /** The next fetch GET of PaymentIntent `id` resolves `reached`, then waits for `release()` before it reads it. */
  holdNextIntentRead(id: string): { reached: Promise<void>; release(): void } {
    let reached!: () => void
    let release!: () => void
    const reachedPromise = new Promise<void>(resolve => { reached = resolve })
    state.heldReads.push({ id, reached, released: new Promise<void>(resolve => { release = resolve }) })
    return { reached: reachedPromise, release }
  },
  /** Moves a PaymentIntent to `status`, as Stripe does when an authorization expires or a capture is processing. */
  setIntentStatus(id: string, status: string) { setStatus(intent(id), status) },
  setAmountReceived(id: string, amount: number) { intent(id).amount_received = amount },
  intent(id: string) { return copy(intent(id)) },
  intents() { return [...state.intents.values()].map(copy) },
  addDashboardRefund: storeRefund,
  refundKey(refundId: string) { return state.refundKeys.get(refundId)! },
  setRefundEvent(refundId: string, event: RefundEvent) { state.refundEvents.set(refundId, event) },
  scriptEventsReads(...reads: EventsRead[]) { state.eventsReads.push(...reads) },
  loseNextRefund() { state.loseRefund = true },
  setRefundStatus(id: string, status: string) { state.refunds.get(id)!.status = status },
  setRefundCreated(id: string, created: number) { state.refunds.get(id)!.created = created },
  refunds() { return [...state.refunds.values()].map(copy) },
  reader(id: string) { return copy(readerFor(id)) },
  get counters() { return { ...state.counters } },
  reset() {
    state.intents.clear()
    state.nextIntentCreate = undefined
    state.nextIntentCancel = undefined
    state.refunds.clear()
    state.refundKeys.clear()
    state.refundRequests.clear()
    state.refundEvents.clear()
    state.eventsReads = []
    state.loseRefund = false
    state.readers.clear()
    state.authorizing.clear()
    state.idempotency.clear()
    state.failures = []
    state.lost = []
    state.captureFailures = []
    state.failIntentCancel = false
    state.heldReads = []
    state.counters = { paymentIntentsCreated: 0, processCalls: 0, cancelActionCalls: 0, intentCancels: 0, captures: 0, refunds: 0 }
  },
}
