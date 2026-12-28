import type { OrderCreatePayload } from '@tallyui/core' with { 'resolution-mode': 'import' }
import { StripeTerminalError, StripeUnavailableError } from '../../../modules/tally-terminal/stripe-terminal'
import { captureFailureDecision, checkTerminalLegs, pairTerminalLegs, receivedAsExpected, stripeFailureReason, type TerminalLeg } from '../terminal-legs'

const payload = (payments: OrderCreatePayload['payments'], extra: Partial<OrderCreatePayload> = {}) =>
  ({ currency: 'EUR', totalMinor: 1000, payments, ...extra }) as OrderCreatePayload
const card = (id: string, amountMinor: number, extra: Record<string, unknown> = {}) =>
  ({ clientPaymentId: id, method: 'external', amountMinor, reference: `pi_${id}`, ...extra }) as OrderCreatePayload['payments'][number]
const row = (id: string, amount: number, extra: Record<string, unknown> = {}) => ({
  id: `row_${id}`, client_payment_id: id, payment_intent_id: `pi_${id}`, amount_minor: String(amount), currency_code: 'eur',
  state: 'authorized', order_id: null, capture_state: 'none', ...extra,
}) as unknown as TerminalLeg['row']
const check = (payments: OrderCreatePayload['payments'], rows: TerminalLeg['row'][], live?: string, extra?: Partial<OrderCreatePayload>) => {
  const p = payload(payments, extra)
  return checkTerminalLegs(p, pairTerminalLegs(p, rows), live)
}

describe('pairTerminalLegs', () => {
  it('pairs only payments with a terminal row', () => {
    const p = payload([{ clientPaymentId: 'cash', method: 'cash', amountMinor: 400 }, card('a', 600)])
    expect(pairTerminalLegs(p, [row('a', 600)]).map(leg => leg.payment.clientPaymentId)).toEqual(['a'])
  })
})

describe('checkTerminalLegs', () => {
  it('passes a leg matching its collect', () => {
    expect(check([card('a', 1000)], [row('a', 1000)])).toBeNull()
  })
  it.each([
    ['amount', card('a', 900), 'amountMinor 900'],
    ['reference', card('a', 1000, { reference: 'pi_other' }), 'reference'],
    ['method', card('a', 1000, { method: 'card' }), 'method'],
  ])('refuses a leg whose %s differs, naming the clientPaymentId', (_, payment, text) => {
    const result = check([payment], [row('a', 1000)])
    expect(result).toMatchObject({ code: 'invalid_payload' })
    expect(result!.message).toContain('clientPaymentId=a')
    expect(result!.message).toContain(text)
  })
  it('refuses a leg in another currency, case-insensitively matching otherwise', () => {
    expect(check([card('a', 1000)], [row('a', 1000, { currency_code: 'usd' })])).toMatchObject({ code: 'invalid_payload' })
    expect(check([card('a', 1000)], [row('a', 1000, { currency_code: 'EUR' })])).toBeNull()
  })
  it('refuses a leg recorded on another order, passes one recorded on this order', () => {
    const recorded = row('a', 1000, { state: 'recorded', order_id: 'order_1' })
    expect(check([card('a', 1000)], [recorded])).toMatchObject({ code: 'invalid_payload' })
    expect(check([card('a', 1000)], [recorded], 'order_2')).toMatchObject({ code: 'invalid_payload' })
    expect(check([card('a', 1000)], [recorded], 'order_1')).toBeNull()
  })
  it('refuses card legs above the exact total, after cash rounding', () => {
    expect(check([card('a', 1000)], [row('a', 1000)], undefined, { totalMinor: 1000, cashRoundings: [{ paymentId: 'c', minor: 2 }] } as Partial<OrderCreatePayload>))
      .toMatchObject({ code: 'invalid_payload' })
    expect(check([card('a', 600), card('b', 500)], [row('a', 600), row('b', 500)])).toMatchObject({ code: 'invalid_payload' })
  })
  it('refuses the same card leg twice', () => {
    expect(check([card('a', 400), card('a', 400)], [row('a', 400)])).toMatchObject({ code: 'invalid_payload' })
  })
  it.each(['declined', 'cancelled'])('answers payment_not_authorized for a %s leg', state => {
    expect(check([card('a', 1000)], [row('a', 1000, { state })])).toEqual({
      code: 'payment_not_authorized', message: expect.any(String), data: { clientPaymentId: 'a', state },
    })
  })
  it('lets a pending leg through to the PaymentIntent check', () => {
    expect(check([card('a', 1000)], [row('a', 1000, { state: 'pending' })])).toBeNull()
  })
})

describe('receivedAsExpected', () => {
  it.each([
    ['eur', '10', 1000, 1000, true], ['eur', '10', 1000, 600, false], ['eur', '10', 600, 600, false], ['eur', '6', 1000, 600, false],
    ['eur', '10', 1000, undefined, false], ['jpy', '1000', 1000, 1000, true], ['jpy', '1000', 1000, 999, false],
    ['kwd', '1.234', 1234, 1234, true], ['kwd', '1.234', 1234, 1230, false],
  ])('%s %s in Medusa, %s on the leg, %s received: %s', (currency_code, value, amount_minor, amount_received, expected) => {
    const warn = jest.fn()
    const args = [{ resolve: () => ({ warn }) }, { client_payment_id: 'a', amount_minor }, { raw_amount: { value }, currency_code },
      { id: 'pi_a', amount_received }] as unknown as Parameters<typeof receivedAsExpected>
    expect(receivedAsExpected(...args)).toBe(expected)
    expect(warn).toHaveBeenCalledTimes(expected ? 0 : 1)
  })
})

describe('stripeFailureReason', () => {
  it.each([
    [new StripeTerminalError('api_key_expired', 401, 'Expired API Key provided: sk_test_***1234'), 'Stripe refused (api_key_expired)'],
    [new StripeUnavailableError('Stripe GET /v1/x failed: timeout'), 'Stripe did not answer'],
    [new Error('terminal setup: no key'), 'terminal setup: no key'],
  ])('%s', (error, reason) => {
    expect(stripeFailureReason(error)).toBe(reason)
  })
})

describe('captureFailureDecision', () => {
  it.each([
    [null, 'uncertain'], ['requires_capture', 'uncertain'], ['succeeded', 'uncertain'],
    ['processing', 'uncertain'], ['canceled', 'released'], ['requires_payment_method', 'cancel'],
  ])('a PaymentIntent %s after a failed capture is %s', (status, decision) => {
    expect(captureFailureDecision(status)).toBe(decision)
  })
})
