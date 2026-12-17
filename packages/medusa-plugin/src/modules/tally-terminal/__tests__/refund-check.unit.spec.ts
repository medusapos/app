import type { MedusaContainer } from '@medusajs/framework/types'
import { stripeFor } from '../../../workflows/tally-order-create/terminal-legs'
import { checkResumeRefunds, compareRefunds, stripeRefundedMinor, stripeRefundStatuses } from '../refund-check'
import { stripeTerminal, StripeTerminalError, StripeUnavailableError } from '../stripe-terminal'

jest.mock('../../../workflows/tally-order-create/terminal-legs', () => ({ stripeFor: jest.fn() }))

const stripe = stripeTerminal('sk_test_x')
const paymentIntent = 'pi_till'
const refund = (amount: number, status: string) => ({
  id: `re_${status}`, amount, status, payment_intent: paymentIntent, currency: 'usd', created: 100,
})

afterEach(() => jest.restoreAllMocks())

describe('stripeRefundStatuses', () => {
  it('separates counted money from each failed or canceled amount', async () => {
    const data = [refund(20, 'succeeded'), refund(3, 'pending'), refund(2, 'requires_action'), refund(4, 'failed'), refund(4, 'canceled')]
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ data, has_more: false }))
    expect(await stripeRefundStatuses(stripe, paymentIntent)).toEqual({ countedMinor: 25, failed: [{ amountMinor: 4, created: 100 }, { amountMinor: 4, created: 100 }],
      refunds: data.map(({ id, amount, created, status }) => ({ id, amountMinor: amount, created, status })) })
  })

  it.each([
    { data: [refund(-1, 'failed')], has_more: false }, { data: [refund(1, 'failed')], has_more: true },
  ])('refuses a malformed or incomplete page: %j', async page => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(page))
    expect(await stripeRefundStatuses(stripe, paymentIntent)).toBeNull()
  })

  it('returns null when the read throws', async () => {
    jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
    expect(await stripeRefundStatuses(stripe, paymentIntent)).toBeNull()
  })
})

it('lists refunds with a pinned GET, supplying only the requested filters', async () => {
  const page = { data: [refund(500, 'succeeded')], has_more: false }
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(page))
  expect(await stripe.listRefunds({ payment_intent: paymentIntent })).toEqual(page)
  const [input, init] = fetch.mock.calls[0]
  const url = new URL(String(input))
  expect(url.origin + url.pathname).toBe('https://api.stripe.com/v1/refunds')
  expect(Object.fromEntries(url.searchParams)).toEqual({ payment_intent: paymentIntent, limit: '100' })
  expect(init?.method).toBe('GET')
  expect(new Headers(init?.headers).get('Stripe-Version')).toBe('2024-04-10')

  await stripe.listRefunds({ 'created[gte]': 123, starting_after: 're_cursor' })
  expect(Object.fromEntries(new URL(String(fetch.mock.calls[1][0])).searchParams)).toEqual({
    'created[gte]': '123', starting_after: 're_cursor', limit: '100',
  })
})

it('totals succeeded, pending and requires_action refunds, but not failed or canceled ones', async () => {
  const data = [refund(500, 'succeeded'), refund(200, 'pending'), refund(50, 'requires_action'),
    refund(300, 'failed'), refund(100, 'canceled')]
  const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ data, has_more: false }))
  expect(await stripeRefundedMinor(stripe, paymentIntent)).toBe(750)
  expect(new URL(String(fetch.mock.calls[0][0])).searchParams.get('payment_intent')).toBe(paymentIntent)
})

it('returns zero for a complete empty page', async () => {
  jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ data: [], has_more: false }))
  expect(await stripeRefundedMinor(stripe, paymentIntent)).toBe(0)
})

it('returns unknown on a network failure', async () => {
  jest.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'))
  expect(await stripeRefundedMinor(stripe, paymentIntent)).toBeNull()
})

it.each([500, 429, 400])('returns unknown on HTTP %i', async status => {
  jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ error: { code: 'stripe_error' } }, { status }))
  expect(await stripeRefundedMinor(stripe, paymentIntent)).toBeNull()
})

it('returns unknown rather than a partial total when there are more refunds', async () => {
  jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ data: [refund(500, 'succeeded')], has_more: true }))
  expect(await stripeRefundedMinor(stripe, paymentIntent)).toBeNull()
})

it.each([
  { field: 'amount', value: undefined },
  { field: 'amount', value: '400' },
  { field: 'amount', value: 1.5 },
  { field: 'amount', value: -1 },
  { field: 'status', value: undefined },
  { field: 'created', value: undefined },
])('returns unknown for refund $field set to $value', async ({ field, value }) => {
  const data = [{ ...refund(400, 'succeeded'), [field]: value }]
  jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ data, has_more: false }))
  expect(await stripeRefundedMinor(stripe, paymentIntent)).toBeNull()
})

it.each([{ data: '', has_more: false }, { data: [] }])('returns unknown for malformed refund page %j', async page => {
  jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(page))
  expect(await stripeRefundedMinor(stripe, paymentIntent)).toBeNull()
})

it('returns unknown if even an uncounted refund belongs to another PaymentIntent', async () => {
  const data = [refund(500, 'succeeded'), { ...refund(100, 'failed'), payment_intent: 'pi_other' }]
  jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ data, has_more: false }))
  expect(await stripeRefundedMinor(stripe, paymentIntent)).toBeNull()
})

it('distinguishes Stripe errors from network failures when listing refunds', async () => {
  const error = { code: 'resource_missing', type: 'invalid_request_error', message: 'No such refund' }
  jest.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ error }, { status: 404 }))
    .mockRejectedValueOnce(new TypeError('fetch failed'))
  await expect(stripe.listRefunds()).rejects.toBeInstanceOf(StripeTerminalError)
  await expect(stripe.listRefunds()).rejects.toBeInstanceOf(StripeUnavailableError)
})

it('compares known minor-unit totals and never treats an unknown total as a mismatch', () => {
  expect(compareRefunds(null, 0)).toBe('unknown')
  expect(compareRefunds(null, 500)).toBe('unknown')
  expect(compareRefunds(500, 500)).toBe('match')
  expect(compareRefunds(501, 500)).toBe('stripe_more')
  expect(compareRefunds(499, 500)).toBe('stripe_less')
})

it('treats a NaN Stripe total as unknown', () => {
  expect(compareRefunds(NaN, 400)).toBe('unknown')
})

describe('checkResumeRefunds', () => {
  const payment = { id: 'pay_card', terminalClientPaymentId: 'card', refundedMinor: 400 }
  const query = { where: jest.fn().mockReturnThis(), whereNull: jest.fn().mockReturnThis(), first: jest.fn() }
  const container = { resolve: () => () => query } as unknown as MedusaContainer
  const unknown = new Error('Refund parked: Stripe could not be read for payment pay_card; it stays parked; nothing written')
  beforeEach(() => {
    jest.mocked(stripeFor).mockReset().mockReturnValue(stripe)
    query.first.mockResolvedValue({ payment_intent_id: paymentIntent })
  })

  it('does not contact Stripe without pending card payments', async () => {
    await expect(checkResumeRefunds(container, 'parked', [])).resolves.toBeUndefined()
    expect(stripeFor).not.toHaveBeenCalled()
  })

  it.each(['network', 'terminal setup', 'missing intent'])('stays parked on unknown: %s', async cause => {
    if (cause === 'missing intent') query.first.mockResolvedValueOnce(undefined)
    if (cause === 'terminal setup') jest.mocked(stripeFor).mockImplementationOnce(() => { throw new Error('not set up') })
    jest.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'))
    await expect(checkResumeRefunds(container, 'parked', [payment])).rejects.toThrow(unknown)
  })

  it.each([401, 399])('stays parked when Stripe shows %i and Medusa shows 400', async stripeMinor => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ data: [refund(stripeMinor, 'succeeded')], has_more: false }))
    await expect(checkResumeRefunds(container, 'parked', [payment])).rejects.toThrow(new Error(
      `Refund parked: Stripe shows ${stripeMinor} refunded on payment pay_card, Medusa 400; check both in Medusa Admin and the Stripe dashboard; it stays parked; nothing written`))
  })

  it('allows resume when Stripe and Medusa agree', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ data: [refund(400, 'succeeded')], has_more: false }))
    await expect(checkResumeRefunds(container, 'parked', [payment])).resolves.toBeUndefined()
  })
})
