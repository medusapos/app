import {
  answerForIntent, collectDecision, configFailureAnswer, findClosure, heldAmountMinor, parseCollectRequest, parseRef, readerAllowed, readerListFailure,
  refusalForReaderError, type TerminalRowView,
} from '../contract'
import {
  StripeTerminalError, StripeUnavailableError, type ReaderAction, type StripePaymentIntent,
} from '../stripe-terminal'

const ID = '0b7c6a3e-8f43-4d9b-a2f1-3c5e7d9b1a20'
const pi = (status: string, extra: Partial<StripePaymentIntent> = {}): StripePaymentIntent =>
  ({ id: 'pi_1', status, amount: 1234, currency: 'eur', ...extra })
const action = (status: ReaderAction['status'], failure_code: string | null = null, intent = 'pi_1'): ReaderAction =>
  ({ type: 'process_payment_intent', status, failure_code, process_payment_intent: { payment_intent: intent } })
const row = (extra: Partial<TerminalRowView> = {}): TerminalRowView =>
  ({ amount_minor: '1234', currency_code: 'eur', reader_id: 'tmr_A', payment_intent_id: 'pi_1', state: 'pending', ...extra })
const request = { clientPaymentId: ID, amountMinor: 1234, currency: 'eur', readerId: 'tmr_A' }

describe('findClosure', () => {
  it('creates a closed row when none exists', () => expect(findClosure(undefined)).toBe('create'))
  it('closes an open row without a PaymentIntent', () => expect(findClosure({ payment_intent_id: null, closed_at: null })).toBe('close'))
  it('leaves a closed row without a PaymentIntent alone', () => expect(findClosure({ payment_intent_id: null, closed_at: new Date() })).toBe('closed'))
  it.each([null, new Date()])('settles a PaymentIntent regardless of closed_at (%s)', closed_at => {
    expect(findClosure({ payment_intent_id: 'pi_1', closed_at })).toBe('settle')
  })
})

describe('parseCollectRequest', () => {
  it('accepts a well-formed body and lower-cases the currency', () => {
    expect(parseCollectRequest({ ...request, currency: 'EUR', paymentIntentId: 'pi_1' }))
      .toEqual({ ...request, paymentIntentId: 'pi_1' })
  })
  it.each([
    ['a non-UUID id', { clientPaymentId: 'leg-1' }],
    ['a zero amount', { amountMinor: 0 }],
    ['a fractional amount', { amountMinor: 12.5 }],
    ['an amount as a string', { amountMinor: '1234' }],
    ['a currency that is not three letters', { currency: 'euro' }],
    ['an empty reader', { readerId: '' }],
    ['a paymentIntentId that is not a string', { paymentIntentId: 7 }],
  ])('refuses %s', (_name, change) => {
    expect(parseCollectRequest({ ...request, ...change })).toBeNull()
  })
  it('refuses a missing body', () => expect(parseCollectRequest(undefined)).toBeNull())
})

describe('parseRef', () => {
  it('needs both ids', () => {
    expect(parseRef({ clientPaymentId: ID, paymentIntentId: 'pi_1' })).toEqual({ clientPaymentId: ID, paymentIntentId: 'pi_1' })
    expect(parseRef({ clientPaymentId: ID })).toBeNull()
    expect(parseRef({ clientPaymentId: 'x', paymentIntentId: 'pi_1' })).toBeNull()
  })
})

describe('refusalForReaderError', () => {
  it.each([
    ['terminal_reader_offline', 'reader_offline'],
    ['terminal_reader_hardware_fault', 'reader_offline'],
    ['terminal_reader_busy', 'reader_busy'],
    ['resource_missing', 'unknown_reader'],
    ['terminal_reader_invalid_location_for_payment', 'store_configuration'],
  ])('%s is the no-hold refusal %s', (code, refusal) => expect(refusalForReaderError(code)).toBe(refusal))
  it('terminal_reader_timeout answers pending, not a refusal', () => expect(refusalForReaderError('terminal_reader_timeout')).toBeNull())
  it('an unmapped code has no answer', () => expect(refusalForReaderError('intent_invalid_state')).toBeUndefined())
})

describe('heldAmountMinor', () => {
  it.each([
    [{ amount: 1234, amount_capturable: 1234 }, 1234],
    [{ amount: 1234, amount_capturable: 1000 }, 1000],
    [{ amount: 1234 }, 1234],
    [{ amount: 1234, amount_capturable: 0 }, 1234],
  ])('reports the held amount for %j', (intent, expected) => {
    expect(heldAmountMinor(intent)).toBe(expected)
  })
})

describe('answerForIntent', () => {
  it('requires_capture is authorized', () => expect(answerForIntent(pi('requires_capture'), null)).toEqual({ kind: 'state', state: 'authorized' }))
  it('canceled is cancelled, or declined for a row this route declined', () => {
    expect(answerForIntent(pi('canceled'), null)).toEqual({ kind: 'state', state: 'cancelled' })
    const declined = pi('canceled', { last_payment_error: { code: 'card_declined', decline_code: 'insufficient_funds' } })
    expect(answerForIntent(declined, null, 'declined')).toEqual({ kind: 'state', state: 'declined', failureReason: 'insufficient_funds' })
  })
  it('succeeded is already_captured', () => expect(answerForIntent(pi('succeeded'), null)).toEqual({ kind: 'refusal', code: 'already_captured' }))
  it('waiting for a card is pending', () => {
    expect(answerForIntent(pi('requires_payment_method'), action('in_progress'))).toEqual({ kind: 'state', state: 'pending' })
    expect(answerForIntent(pi('processing'), null)).toEqual({ kind: 'state', state: 'pending' })
  })
  it('a decline cancels the PaymentIntent and names the decline code', () => {
    const declined = pi('requires_payment_method', { last_payment_error: { code: 'card_declined', decline_code: 'insufficient_funds' } })
    expect(answerForIntent(declined, action('failed', 'card_declined')))
      .toEqual({ kind: 'state', state: 'declined', failureReason: 'insufficient_funds', cancel: true })
  })
  it('a failed action without a decline code names the failure code', () => {
    expect(answerForIntent(pi('requires_payment_method'), action('failed', 'card_read_timed_out')))
      .toEqual({ kind: 'state', state: 'declined', failureReason: 'card_read_timed_out', cancel: true })
  })
  it('customer_canceled cancels and answers cancelled', () => {
    expect(answerForIntent(pi('requires_payment_method'), action('failed', 'customer_canceled')))
      .toEqual({ kind: 'state', state: 'cancelled', cancel: true })
  })
  it('connection_error reads the PaymentIntent again', () => {
    expect(answerForIntent(pi('requires_payment_method'), action('failed', 'connection_error'))).toEqual({ kind: 'reread' })
  })
  it("ignores a failed action for another PaymentIntent", () => {
    expect(answerForIntent(pi('requires_payment_method'), action('failed', 'card_declined', 'pi_other')))
      .toEqual({ kind: 'state', state: 'pending' })
  })
})

describe('collectDecision', () => {
  it('no row: new, or unknown_payment when the till names a PaymentIntent', () => {
    expect(collectDecision(null, request)).toBe('new')
    expect(collectDecision(null, { ...request, paymentIntentId: 'pi_1' })).toBe('unknown_payment')
  })
  it('the same leg again is a retry, with or without its PaymentIntent', () => {
    expect(collectDecision(row(), request)).toBe('retry')
    expect(collectDecision(row(), { ...request, paymentIntentId: 'pi_1' })).toBe('retry')
  })
  it.each([
    ['amount', { amountMinor: 1235 }],
    ['currency', { currency: 'usd' }],
    ['reader', { readerId: 'tmr_B' }],
    ['PaymentIntent', { paymentIntentId: 'pi_2' }],
  ])('another %s is client_payment_id_reused', (_field, change) => {
    expect(collectDecision(row(), { ...request, ...change })).toBe('reused')
  })
  it('a recorded leg is recorded', () => expect(collectDecision(row({ state: 'recorded' }), request)).toBe('recorded'))
})

describe('readerAllowed', () => {
  const base = { providerId: 'pp_stripe_terminal', locationId: 'tml_test' }
  it('readerIds limits the readers', () => {
    expect(readerAllowed({ ...base, readerIds: ['tmr_A'] }, 'tmr_A')).toBe(true)
    expect(readerAllowed({ ...base, readerIds: ['tmr_A'] }, 'tmr_C')).toBe(false)
  })
  it('without readerIds, any reader at the location', () => {
    expect(readerAllowed(base, 'tmr_C', ['tmr_C'])).toBe(true)
    expect(readerAllowed(base, 'tmr_D', ['tmr_C'])).toBe(false)
    expect(readerAllowed(base, 'tmr_C')).toBe(false)
  })
  it('lockToDefault refuses other readers', () => {
    const locked = { ...base, readerIds: ['tmr_A', 'tmr_B'], defaultReaderId: 'tmr_A', lockToDefault: true }
    expect(readerAllowed(locked, 'tmr_A')).toBe(true)
    expect(readerAllowed(locked, 'tmr_B')).toBe(false)
    expect(readerAllowed({ ...base, lockToDefault: true, defaultReaderId: 'tmr_A' }, 'tmr_C', ['tmr_A', 'tmr_C'])).toBe(false)
    expect(readerAllowed({ ...base, lockToDefault: true }, 'tmr_A', ['tmr_A'])).toBe(false)
  })
})

describe('configFailureAnswer', () => {
  it('broken config with a live leg is retryable', () => {
    for (const state of ['pending', 'authorized'] as const) {
      expect(configFailureAnswer(row({ state }))).toEqual({ code: 'store_unavailable', retryable: true, paymentIntentId: 'pi_1' })
    }
  })
  it.each([
    ['a cancelled leg', row({ state: 'cancelled' })],
    ['a declined leg', row({ state: 'declined' })],
    ['a recorded leg', row({ state: 'recorded' })],
    ['a leg with no PaymentIntent yet', row({ payment_intent_id: null })],
    ['no leg', undefined],
  ])('%s is store_configuration', (_name, leg) => {
    expect(configFailureAnswer(leg)).toEqual({ code: 'store_configuration' })
  })
})

describe('readerListFailure', () => {
  it('listReaders error at collect is store_configuration', () => {
    expect(readerListFailure(new StripeTerminalError('resource_missing', 404, 'No such location'))
    ).toEqual({ code: 'store_configuration', stripeCode: 'resource_missing' })
  })
  it('Stripe not answering is store_unavailable, retryable', () => {
    expect(readerListFailure(new StripeUnavailableError('fetch failed'))).toEqual({ code: 'store_unavailable', retryable: true })
  })
  it('any other error has no answer', () => expect(readerListFailure(new Error('boom'))).toBeUndefined())
})
