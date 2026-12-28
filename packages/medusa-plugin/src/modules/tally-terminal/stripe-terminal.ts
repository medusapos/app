// The plugin's narrow Stripe Terminal client (ADR 0027 section 1): the reader calls the payment provider interface has
// no place for, plus PaymentIntent retrieval, GET /v1/refunds and GET /v1/events. It never creates, captures, cancels or refunds a PaymentIntent;
// that all goes through Medusa's payment module. `fetch` rather than the `stripe` SDK, whose hoisted copy differs
// between stores (ADR 0027 R5).

export const STRIPE_API_BASE = 'https://api.stripe.com'
// The API version of the payment-stripe provider's SDK (stripe@15.12 cjs/apiVersion.js), so both clients speak the same
// version (ADR 0027 R5).
export const STRIPE_API_VERSION = '2024-04-10'
// A Stripe call that has not answered in this long counts as Stripe being unreachable; the driver retries.
const STRIPE_TIMEOUT_MS = 20_000
// Stripe's largest page; a Terminal location with more readers than this is not a till setup we support.
const READER_PAGE_LIMIT = 100

export class StripeTerminalError extends Error {
  constructor(readonly code: string, readonly statusCode: number, message: string, readonly declineCode?: string) {
    super(message)
    this.name = 'StripeTerminalError'
  }
}

/** Stripe did not answer, or answered a 5xx or 429: the outcome of the call is unknown. */
export class StripeUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'StripeUnavailableError'
  }
}

export type ReaderAction = {
  type: string; status: 'in_progress' | 'succeeded' | 'failed'; failure_code?: string | null; failure_message?: string | null
  process_payment_intent?: { payment_intent: string | { id: string } } | null
}
export type StripeReader = { id: string; label?: string | null; location?: string | null; status?: string | null; action?: ReaderAction | null }
export type StripePaymentIntent = {
  id: string; status: string; amount: number; amount_capturable?: number; amount_received?: number; currency: string
  last_payment_error?: { code?: string | null; decline_code?: string | null; message?: string | null } | null
}
export type StripeRefund = {
  id: string; amount: number; currency: string; status: string; payment_intent: string | null; created: number
}
export type StripeEvent = {
  id: string; type: string; created: number; data: { object: { id: string } }
  request: { idempotency_key: string | null } | null
}

/** The PaymentIntent id a reader action is processing, if any. */
export function actionIntentId(action: ReaderAction | null | undefined): string | undefined {
  const intent = action?.process_payment_intent?.payment_intent
  return typeof intent === 'string' ? intent : intent?.id
}

export function stripeTerminal(apiKey: string) {
  async function call<T>(method: 'GET' | 'POST', path: string, params: Record<string, string> = {}): Promise<T> {
    const form = new URLSearchParams(params).toString()
    const url = `${STRIPE_API_BASE}${path}${method === 'GET' && form ? `?${form}` : ''}`
    let response: Response
    try {
      response = await globalThis.fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${apiKey}`, 'Stripe-Version': STRIPE_API_VERSION,
          ...(method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
        },
        ...(method === 'POST' ? { body: form } : {}),
        signal: AbortSignal.timeout(STRIPE_TIMEOUT_MS),
      })
    } catch (error) {
      throw new StripeUnavailableError(`Stripe ${method} ${path} failed: ${(error as Error).message}`)
    }
    let body: { error?: { code?: string; decline_code?: string; message?: string; type?: string } } & Record<string, unknown>
    try {
      body = await response.json()
    } catch {
      throw new StripeUnavailableError(`Stripe ${method} ${path} answered ${response.status} without JSON`)
    }
    if (response.status >= 500 || response.status === 429) {
      throw new StripeUnavailableError(`Stripe ${method} ${path} answered ${response.status}`)
    }
    if (!response.ok || body.error) {
      const error = body.error ?? {}
      throw new StripeTerminalError(error.code ?? error.type ?? 'stripe_error', response.status,
        error.message ?? `Stripe ${method} ${path} answered ${response.status}`, error.decline_code)
    }
    return body as T
  }
  const reader = (id: string) => `/v1/terminal/readers/${encodeURIComponent(id)}`
  return {
    async listReaders(locationId: string): Promise<StripeReader[]> {
      const page = await call<{ data: StripeReader[] }>('GET', '/v1/terminal/readers',
        { location: locationId, limit: String(READER_PAGE_LIMIT) })
      return page.data
    },
    retrieveReader: (id: string) => call<StripeReader>('GET', reader(id)),
    processPaymentIntent: (readerId: string, paymentIntentId: string) =>
      call<StripeReader>('POST', `${reader(readerId)}/process_payment_intent`, { payment_intent: paymentIntentId }),
    cancelAction: (readerId: string) => call<StripeReader>('POST', `${reader(readerId)}/cancel_action`),
    retrievePaymentIntent: (id: string) => call<StripePaymentIntent>('GET', `/v1/payment_intents/${encodeURIComponent(id)}`),
    retrieveRefund: (id: string) => call<StripeRefund>('GET', '/v1/refunds/' + encodeURIComponent(id)),
    listRefunds(filters: { payment_intent?: string; 'created[gte]'?: number; starting_after?: string } = {}) {
      const params: Record<string, string> = { limit: '100' }
      if (filters.payment_intent !== undefined) params.payment_intent = filters.payment_intent
      if (filters['created[gte]'] !== undefined) params['created[gte]'] = String(filters['created[gte]'])
      if (filters.starting_after !== undefined) params.starting_after = filters.starting_after
      return call<{ data: StripeRefund[]; has_more: boolean }>('GET', '/v1/refunds', params)
    },
    listRefundEvents(filters: { 'created[gte]': number; 'created[lte]': number; starting_after?: string }) {
      const params: Record<string, string> = { type: 'refund.created', limit: '100',
        'created[gte]': String(filters['created[gte]']), 'created[lte]': String(filters['created[lte]']) }
      if (filters.starting_after !== undefined) params.starting_after = filters.starting_after
      return call<{ data: StripeEvent[]; has_more: boolean }>('GET', '/v1/events', params)
    },
    /** Stripe's test helper that taps a card on a simulated reader; refused outside test mode. */
    presentPaymentMethod(readerId: string, cardNumber: string) {
      if (!apiKey.startsWith('sk_test_') && !apiKey.startsWith('rk_test_')) {
        throw new Error('presentPaymentMethod needs a Stripe test-mode key')
      }
      return call<StripeReader>('POST', `/v1/test_helpers/terminal/readers/${encodeURIComponent(readerId)}/present_payment_method`,
        { type: 'card_present', 'card_present[number]': cardNumber })
    },
  }
}

export type StripeTerminal = ReturnType<typeof stripeTerminal>
