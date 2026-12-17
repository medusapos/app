import type {
  ServerTerminalCollectRequest, ServerTerminalRef, ServerTerminalRefusalCode, ServerTerminalState,
} from '@tallyui/core' with { 'resolution-mode': 'import' }
import type { TerminalOptions } from './config'
import type { TallyTerminalPaymentRecord } from './service'
import {
  actionIntentId, StripeTerminalError, StripeUnavailableError, type ReaderAction, type StripePaymentIntent,
} from './stripe-terminal'

// The pure parts of ADR 0027 section 2: the request shapes, the Stripe → contract mapping and the record decisions.

export type TerminalRowState = 'pending' | 'authorized' | 'declined' | 'cancelled' | 'recorded'
export type TerminalRowView = {
  amount_minor: number | string; currency_code: string; reader_id: string; payment_intent_id: string | null; state: TerminalRowState
}

export function findClosure(row: Pick<TallyTerminalPaymentRecord, 'payment_intent_id' | 'closed_at'> | undefined): 'create' | 'close' | 'closed' | 'settle' {
  if (!row) return 'create'
  if (row.payment_intent_id) return 'settle'
  return row.closed_at ? 'closed' : 'close'
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const isClientPaymentId = (value: unknown): value is string => typeof value === 'string' && UUID.test(value)
const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 255

/** The amount Stripe can capture, smaller than `amount` after a partial authorization.
 * The plugin never requests partial authorization, so this equals the leg amount. Before enabling it, change order.create
 * (`terminal-legs.ts`): it refuses a leg whose amount differs from the row's `amount_minor` or from `amount_capturable`. */
export function heldAmountMinor(pi: { amount: number; amount_capturable?: number }): number {
  const capturable = pi.amount_capturable ?? 0
  return Number.isSafeInteger(capturable) && capturable > 0 ? capturable : pi.amount
}

/** A well-formed collect body, currency lower-cased, or null (`invalid_payload`). */
export function parseCollectRequest(body: unknown): ServerTerminalCollectRequest | null {
  if (!body || typeof body !== 'object') return null
  const { clientPaymentId, amountMinor, currency, readerId, paymentIntentId } = body as Record<string, unknown>
  if (!isClientPaymentId(clientPaymentId)) return null
  if (typeof amountMinor !== 'number' || !Number.isSafeInteger(amountMinor) || amountMinor < 1) return null
  if (typeof currency !== 'string' || !/^[a-z]{3}$/i.test(currency)) return null
  if (!nonEmpty(readerId)) return null
  if (paymentIntentId !== undefined && paymentIntentId !== null && !nonEmpty(paymentIntentId)) return null
  return { clientPaymentId, amountMinor, currency: currency.toLowerCase(), readerId,
    ...(typeof paymentIntentId === 'string' ? { paymentIntentId } : {}) }
}

/** A well-formed `{clientPaymentId, paymentIntentId}` from a body or a query, or null (`invalid_payload`). */
export function parseRef(input: unknown): ServerTerminalRef | null {
  if (!input || typeof input !== 'object') return null
  const { clientPaymentId, paymentIntentId } = input as Record<string, unknown>
  if (!isClientPaymentId(clientPaymentId) || !nonEmpty(paymentIntentId)) return null
  return { clientPaymentId, paymentIntentId }
}

/**
 * The refusal for a Stripe error from `process_payment_intent` (ADR 0027 section 2, step 5). Every refusal here is in
 * TallyUI's NO_HOLD_REFUSALS, so the caller cancels the PaymentIntent before answering it. `null`: the reader may have
 * got the command after all (`terminal_reader_timeout`), so the answer is pending. `undefined`: no mapping; the
 * outcome is unknown and the route answers a 500, which the driver retries.
 */
export function refusalForReaderError(code: string): ServerTerminalRefusalCode | null | undefined {
  switch (code) {
    case 'terminal_reader_offline':
    case 'terminal_reader_hardware_fault':
      return 'reader_offline'
    case 'terminal_reader_busy':
      return 'reader_busy'
    case 'resource_missing':
      return 'unknown_reader'
    case 'terminal_reader_invalid_location_for_payment':
      return 'store_configuration'
    case 'terminal_reader_timeout':
      return null
    default:
      return undefined
  }
}

export type IntentDecision =
  | { kind: 'state'; state: ServerTerminalState; failureReason?: string | null; cancel?: boolean }
  | { kind: 'refusal'; code: ServerTerminalRefusalCode }
  // The reader lost its connection: read the PaymentIntent again before deciding.
  | { kind: 'reread' }

/**
 * The answer for a leg's PaymentIntent (ADR 0027 section 2, status). The PaymentIntent is the truth; the reader's action
 * for it is only a hint. `cancel`: the PaymentIntent must be cancelled through the payment module before answering.
 * A row this route already declined keeps answering `declined` once its PaymentIntent is cancelled.
 */
export function answerForIntent(pi: StripePaymentIntent, readerAction: ReaderAction | null | undefined,
  rowState?: TerminalRowState): IntentDecision {
  const reason = pi.last_payment_error?.decline_code ?? pi.last_payment_error?.code ?? null
  switch (pi.status) {
    case 'requires_capture': return { kind: 'state', state: 'authorized' }
    case 'canceled':
      return rowState === 'declined' ? { kind: 'state', state: 'declined', failureReason: reason } : { kind: 'state', state: 'cancelled' }
    case 'succeeded': return { kind: 'refusal', code: 'already_captured' }
    case 'requires_payment_method': {
      const action = readerAction && actionIntentId(readerAction) === pi.id ? readerAction : null
      const failed = action?.status === 'failed'
      if (!failed && !pi.last_payment_error) return { kind: 'state', state: 'pending' }
      const failureCode = (failed ? action?.failure_code : null) ?? pi.last_payment_error?.code ?? null
      if (failureCode === 'customer_canceled') return { kind: 'state', state: 'cancelled', cancel: true }
      if (failureCode === 'connection_error') return { kind: 'reread' }
      return { kind: 'state', state: 'declined', failureReason: pi.last_payment_error?.decline_code ?? failureCode, cancel: true }
    }
    default: return { kind: 'state', state: 'pending' }
  }
}

export type CollectDecision = 'new' | 'retry' | 'reused' | 'recorded' | 'unknown_payment'

/** What a collect does with the leg's row, if any (ADR 0027 section 2, collect steps 2-4). */
export function collectDecision(row: TerminalRowView | null, request: ServerTerminalCollectRequest): CollectDecision {
  if (!row) return request.paymentIntentId ? 'unknown_payment' : 'new'
  if (Number(row.amount_minor) !== request.amountMinor || row.currency_code !== request.currency.toLowerCase()
    || row.reader_id !== request.readerId
    || (request.paymentIntentId !== undefined && request.paymentIntentId !== row.payment_intent_id)) return 'reused'
  if (row.state === 'recorded') return 'recorded'
  return 'retry'
}

/**
 * Whether a till may use `readerId` (ADR 0027 amendment A3): with `lockToDefault` only the store's default reader, else
 * any reader in `readerIds`, else any reader at the Terminal location (`locationReaderIds`).
 */
export function readerAllowed(options: TerminalOptions, readerId: string, locationReaderIds?: readonly string[]): boolean {
  if (options.readerIds && !options.readerIds.includes(readerId)) return false
  if (options.lockToDefault) return !!options.defaultReaderId && readerId === options.defaultReaderId
  if (options.readerIds) return true
  return locationReaderIds?.includes(readerId) ?? false
}

/**
 * The answer when the store's terminal setup is broken (ADR 0027 PR 1 review, F5). `store_configuration` proves no hold,
 * so it may only answer a leg with no live PaymentIntent. A leg whose PaymentIntent may hold money answers the
 * retryable `store_unavailable` with that PaymentIntent, so the till keeps the leg held until the store is fixed.
 */
export function configFailureAnswer(row: Pick<TerminalRowView, 'payment_intent_id' | 'state'> | null | undefined):
  { code: 'store_unavailable'; retryable: true; paymentIntentId: string } | { code: 'store_configuration' } {
  if (row?.payment_intent_id && !['cancelled', 'declined', 'recorded'].includes(row.state)) {
    return { code: 'store_unavailable', retryable: true, paymentIntentId: row.payment_intent_id }
  }
  return { code: 'store_configuration' }
}

/**
 * Collect's answer when Stripe's reader list fails (review F7). It runs before the row or the PaymentIntent exists, so a
 * Stripe refusal is the no-hold `store_configuration`; Stripe not answering is the retryable `store_unavailable`.
 * `undefined`: not a Stripe error; the caller rethrows it.
 */
export function readerListFailure(error: unknown):
  { code: 'store_unavailable'; retryable: true } | { code: 'store_configuration'; stripeCode: string } | undefined {
  if (error instanceof StripeUnavailableError) return { code: 'store_unavailable', retryable: true }
  if (error instanceof StripeTerminalError) return { code: 'store_configuration', stripeCode: error.code }
  return undefined
}
