import { MedusaError } from '@medusajs/framework/utils'
import { parseCommandResult } from '../command-result'

const serverRefs = { orderId: 'order_123', displayId: '123', totalMinor: 1200 }
const warnings = [
  { code: 'total_mismatch', expectedMinor: 1100, serverMinor: 1200 },
  { code: 'insufficient_stock', variantId: 'variant_123', quantity: 1 },
]
const applied = { id: 'command_123', status: 'applied', serverRefs, warnings }
const rejected = { id: 'command_123', status: 'rejected', error: { code: 'invalid', message: '' } }

it('keeps released only on a stored refusal', () => {
  expect(parseCommandResult({ ...rejected, released: true })).toEqual({ ...rejected, released: true })
  for (const status of ['applied', 'duplicate']) {
    expect(parseCommandResult({ ...applied, status, released: true })).toEqual({ ...applied, status })
  }
})

it.each([false, 'true', 1, null])('drops released=%j on a refusal', released => {
  expect(parseCommandResult({ ...rejected, released })).toEqual(rejected)
})

it('keeps a stored register_session_unknown warning and drops its unknown keys', () => {
  const warning = { code: 'register_session_unknown', sessionId: 'x'.repeat(36) }
  expect(parseCommandResult({ ...applied, warnings: [{ ...warning, extra: true }] }))
    .toEqual({ ...applied, warnings: [warning] })
})

it.each(['', 'x'.repeat(37), 7, undefined])('refuses a stored register_session_unknown with sessionId %j', sessionId => {
  expect(() => parseCommandResult({ ...applied, warnings: [{ code: 'register_session_unknown', sessionId }] })).toThrow(
    expect.objectContaining({ type: MedusaError.Types.INVALID_DATA, message: 'Invalid warnings[0].sessionId' }))
})

it('keeps a stored customer_ignored warning and drops its unknown keys', () => {
  const warning = { code: 'customer_ignored', customerId: 'cus_unknown' }
  expect(parseCommandResult({ ...applied, warnings: [{ ...warning, extra: true }] }))
    .toEqual({ ...applied, warnings: [warning] })
})

it.each(['', 'x'.repeat(65), 7, undefined])('refuses a stored customer_ignored with customerId %j', customerId => {
  expect(() => parseCommandResult({ ...applied, warnings: [{ code: 'customer_ignored', customerId }] })).toThrow(
    expect.objectContaining({ type: MedusaError.Types.INVALID_DATA, message: 'Invalid warnings[0].customerId' }))
})

it('keeps a stored figures_mismatch warning with its fields in order and drops unknown keys', () => {
  const fields = [
    { field: 'subtotalMinor', tillMinor: 841, serverMinor: 840 },
    { field: 'taxMinor', tillMinor: 159, serverMinor: 160 },
    { field: 'discountMinor', tillMinor: 100, serverMinor: 99 },
  ]
  const warning = { code: 'figures_mismatch', fields }
  const stored = { ...warning, extra: true, fields: fields.map(entry => ({ ...entry, extra: true })) }
  expect(parseCommandResult({ ...applied, warnings: [stored] })).toEqual({ ...applied, warnings: [warning] })
  expect(stored.fields.every(entry => entry.extra)).toBe(true)
})

it.each([
  ['empty fields', [], 'fields'],
  ['an unknown field name', [{ field: 'totalMinor', tillMinor: 1, serverMinor: 2 }], 'fields[0].field'],
  ['a repeated field', [{ field: 'taxMinor', tillMinor: 1, serverMinor: 2 }, { field: 'taxMinor', tillMinor: 3, serverMinor: 4 }], 'fields[1].field'],
  ['a non-integer tillMinor', [{ field: 'taxMinor', tillMinor: 1.5, serverMinor: 2 }], 'fields[0].tillMinor'],
  ['equal values', [{ field: 'taxMinor', tillMinor: 1, serverMinor: 1 }], 'fields[0].serverMinor'],
])('refuses a stored figures_mismatch with %s', (_name, fields, path) => {
  expect(() => parseCommandResult({ ...applied, warnings: [{ code: 'figures_mismatch', fields }] })).toThrow(
    expect.objectContaining({ type: MedusaError.Types.INVALID_DATA, message: `Invalid warnings[0].${path}` }))
})

it.each([applied, rejected, { id: 'command_123', status: 'duplicate', serverRefs }])(
  'parses a valid $status result', value => {
    expect(parseCommandResult(value)).toEqual(value)
  }
)

it('accepts absent optional fields and an empty displayId', () => {
  expect(parseCommandResult({ id: 'c', status: 'duplicate' })).toEqual({ id: 'c', status: 'duplicate' })
  expect(parseCommandResult({ ...applied, serverRefs: { ...serverRefs, displayId: '' } }).serverRefs?.displayId).toBe('')
  const { displayId, ...refs } = serverRefs
  expect(parseCommandResult({ ...applied, serverRefs: refs }).serverRefs).toEqual(refs)
})

it.each([
  ['result', null],
  ['result', []],
  ['result', 'text'],
  ['id', { ...applied, id: '' }],
  ['id', { ...applied, id: 1 }],
  ['status', { ...applied, status: 'in_progress' }],
  ['serverRefs', { ...applied, serverRefs: undefined }],
  ['serverRefs', { ...applied, serverRefs: null }],
  ['serverRefs', { ...applied, serverRefs: [] }],
  ['serverRefs.orderId', { ...applied, serverRefs: { totalMinor: 1 } }],
  ['serverRefs.orderId', { ...applied, serverRefs: { ...serverRefs, orderId: '' } }],
  ['serverRefs.displayId', { ...applied, serverRefs: { ...serverRefs, displayId: 1 } }],
  ['serverRefs.totalMinor', { ...applied, serverRefs: { ...serverRefs, totalMinor: 1.5 } }],
  ['serverRefs.totalMinor', { ...applied, serverRefs: { ...serverRefs, totalMinor: Number.MAX_SAFE_INTEGER + 1 } }],
  ['warnings', { ...applied, warnings: {} }],
  ['warnings[0]', { ...applied, warnings: [null] }],
  ['warnings[0]', { ...applied, warnings: [[]] }],
  ['warnings[0].code', { ...applied, warnings: [{ code: 'unknown' }] }],
  ['warnings[0].expectedMinor', { ...applied, warnings: [{ ...warnings[0], expectedMinor: 1.5 }] }],
  ['warnings[0].serverMinor', { ...applied, warnings: [{ ...warnings[0], serverMinor: '1' }] }],
  ['warnings[0].variantId', { ...applied, warnings: [{ ...warnings[1], variantId: '' }] }],
  ['warnings[0].quantity', { ...applied, warnings: [{ ...warnings[1], quantity: 1.5 }] }],
  ['warnings[0].quantity', { ...applied, warnings: [{ ...warnings[1], quantity: 0 }] }],
  ['error', { ...rejected, error: undefined }],
  ['error', { ...rejected, error: null }],
  ['error', { ...rejected, error: [] }],
  ['error.code', { ...rejected, error: { code: '', message: '' } }],
  ['error.message', { ...rejected, error: { code: 'invalid', message: 1 } }],
])('rejects an invalid %s', (field, value) => {
  expect(() => parseCommandResult(value)).toThrow(expect.objectContaining({
    type: MedusaError.Types.INVALID_DATA, message: expect.stringContaining(field as string),
  }))
})

it('names the first bad field', () => {
  expect(() => parseCommandResult({ id: '', status: 'unknown' })).toThrow('Invalid id')
})

it('parses a register applied result without serverRefs and keeps register', () => {
  const register = { session: { id: 's', status: 'open' }, counters: { lastClosureNumber: 0 } }
  const value = { id: 'c', status: 'applied', register }
  expect(parseCommandResult(value)).toEqual(value)
  expect(parseCommandResult(value)).toHaveProperty('register', register)
})

it('keeps error.data on a rejected result', () => {
  const data = { sessionId: 's', counters: { lastClosureNumber: 1 } }
  const value = { ...rejected, error: { ...rejected.error, data } }
  expect(parseCommandResult(value)).toEqual(value)
})

it('refuses applied with neither serverRefs nor register', () => {
  expect(() => parseCommandResult({ id: 'c', status: 'applied' })).toThrow('Invalid serverRefs: required for applied')
})

it.each([null, [], 'text', 1, new Date()])('refuses non-object error.data and register: %s', value => {
  expect(() => parseCommandResult({ ...rejected, error: { ...rejected.error, data: value } })).toThrow('Invalid error.data')
  expect(() => parseCommandResult({ ...applied, register: value })).toThrow('Invalid register')
})

it('drops unknown keys at every level without mutating the input', () => {
  const value = {
    ...applied, extra: true,
    serverRefs: { ...serverRefs, extra: true },
    warnings: warnings.map(warning => ({ ...warning, extra: true })),
    error: { ...rejected.error, extra: true },
  }
  expect(parseCommandResult(value)).toEqual({ ...applied, error: rejected.error })
  expect(value.serverRefs.extra).toBe(true)
  expect(value.warnings.every(warning => warning.extra)).toBe(true)
})

describe('order.refund applied result (ADR-080)', () => {
  const refund = { totalMinor: 5000, byMethod: { card: 3000, cash: 2000 }, refunds: [
    { id: 'tref_1:0', paymentId: 'pay-card', totalMinor: 3000, state: 'succeeded' },
    { id: 'tref_1:1', paymentId: 'order_1:1', totalMinor: 2000, state: 'succeeded' },
  ] }

  it('accepts an applied result carrying refund instead of serverRefs and drops unknown keys', () => {
    const value = { id: 'c', status: 'applied', refund: { ...refund, extra: 1, refunds: refund.refunds.map(entry => ({ ...entry, extra: 1 })) } }
    expect(parseCommandResult(value)).toEqual({ id: 'c', status: 'applied', refund })
    expect(parseCommandResult({ id: 'c', status: 'duplicate', refund })).toEqual({ id: 'c', status: 'duplicate', refund })
  })

  it('accepts an empty refunds only for a stock-only return: total 0 and no byMethod keys (TallyUI#1331, #546)', () => {
    const stockOnly = { totalMinor: 0, byMethod: {}, refunds: [] }
    expect(parseCommandResult({ id: 'c', status: 'applied', refund: stockOnly })).toEqual({ id: 'c', status: 'applied', refund: stockOnly })
    expect(() => parseCommandResult({ id: 'c', status: 'applied', refund: { ...stockOnly, byMethod: { cash: 0 } } })).toThrow('Invalid refund.refunds')
  })

  it('accepts ownPaymentMinor alone or alongside till tenders and preserves its presence', () => {
    const paid = { totalMinor: 1000, refunds: [{ ...refund.refunds[0], totalMinor: 1000 }] }
    for (const breakdown of [
      { byMethod: {}, ownPaymentMinor: 1000 },
      { byMethod: { cash: 400 }, ownPaymentMinor: 600 },
      { byMethod: { cash: 1000 } },
      { byMethod: { cash: 1000 }, ownPaymentMinor: 0 },
    ]) {
      const value = { id: 'c', status: 'applied', refund: { ...paid, ...breakdown } }
      expect(parseCommandResult(value)).toStrictEqual(value)
    }
  })

  it.each([
    [null, 'Invalid refund'],
    [{ ...refund, totalMinor: -1 }, 'Invalid refund.totalMinor'],
    [{ ...refund, totalMinor: 1.5 }, 'Invalid refund.totalMinor'],
    [{ ...refund, byMethod: [] }, 'Invalid refund.byMethod'],
    [{ ...refund, byMethod: { card: '3000', cash: 2000 } }, 'Invalid refund.byMethod.card'],
    [{ ...refund, byMethod: { card: 3000 } }, 'Invalid refund.byMethod: expected to sum to totalMinor'],
    [{ ...refund, ownPaymentMinor: -1 }, 'Invalid refund.ownPaymentMinor'],
    [{ ...refund, ownPaymentMinor: 1.5 }, 'Invalid refund.ownPaymentMinor'],
    [{ ...refund, ownPaymentMinor: '1000' }, 'Invalid refund.ownPaymentMinor'],
    [{ ...refund, totalMinor: 1000, byMethod: {}, ownPaymentMinor: 900 }, 'Invalid refund.byMethod: expected to sum to totalMinor'],
    [{ ...refund, totalMinor: 1000, byMethod: {} }, 'Invalid refund.byMethod: expected to sum to totalMinor'],
    [{ ...refund, refunds: [] }, 'Invalid refund.refunds'],
    [{ ...refund, refunds: [null] }, 'Invalid refund.refunds[0]'],
    [{ ...refund, refunds: [{ ...refund.refunds[0], paymentId: '' }, refund.refunds[1]] }, 'Invalid refund.refunds[0].paymentId'],
    [{ ...refund, refunds: [{ ...refund.refunds[0], state: 1 }, refund.refunds[1]] }, 'Invalid refund.refunds[0].state'],
    [{ ...refund, refunds: [{ ...refund.refunds[0], totalMinor: 2999 }, refund.refunds[1]] }, 'Invalid refund.refunds: expected to sum to totalMinor'],
  ])('refuses a bad refund: %j', (value, message) => {
    expect(() => parseCommandResult({ id: 'c', status: 'applied', refund: value })).toThrow(message)
  })
})

describe('capture warnings', () => {
  const ids = { clientPaymentId: 'c'.repeat(64), paymentIntentId: 'p'.repeat(255) }
  const failed = { code: 'payment_capture_failed', ...ids, holdReleased: false }
  const uncertain = { code: 'payment_capture_uncertain', ...ids }
  const refused = (warning: unknown, key: string) => expect(() => parseCommandResult({ ...applied, warnings: [warning] })).toThrow(
    expect.objectContaining({ type: MedusaError.Types.INVALID_DATA, message: `Invalid warnings[0].${key}` }))

  it('keeps payment_capture_uncertain and payment_capture_failed with only their named fields', () => {
    expect(parseCommandResult({ ...applied, warnings: [{ ...uncertain, holdReleased: true, extra: 1 }, { ...failed, extra: 1 }] }))
      .toStrictEqual({ ...applied, warnings: [uncertain, failed] })
    const released = { ...failed, holdReleased: true }
    expect(parseCommandResult({ ...applied, warnings: [released] })).toStrictEqual({ ...applied, warnings: [released] })
  })

  it.each([
    ['clientPaymentId', undefined], ['clientPaymentId', ''], ['clientPaymentId', 'c'.repeat(65)], ['clientPaymentId', 7],
    ['paymentIntentId', undefined], ['paymentIntentId', ''], ['paymentIntentId', 'p'.repeat(256)], ['paymentIntentId', 7],
  ])('refuses either warning with %s %j', (key, value) => {
    refused({ ...uncertain, [key]: value }, key)
    refused({ ...failed, [key]: value }, key)
  })

  it.each([undefined, 'true', 1, null])('refuses payment_capture_failed with holdReleased %j', holdReleased => {
    refused({ ...failed, holdReleased }, 'holdReleased')
  })
})
