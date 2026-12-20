import { possibleRepayment } from '../money-not-sent'

const now = Date.parse('2026-01-01T10:00:00Z')
const ago = (seconds: number) => new Date(now - seconds * 1000)
const own = { id: 'B', created_at: ago(0), lines: [{}], shipping_minor: '0', adjustment_minor: '0',
  medusa_refunds: [{ refundId: null }], medusa_refund_id: null }
const empty = { own, others: [], refunds: [], failedAtMs: [] }
const refund = (seconds = 0) => ({ id: 'ref_1', created_at: ago(seconds) })
const other = { ...own, id: 'A', medusa_refunds: [{ refundId: 'ref_1' }] }
const medusa = 'Medusa refund ref_1 was recorded after a refund on this order went unpaid'
const till = 'till refund A is not a plain goods return and was made after a refund on this order went unpaid'
const failed = 'a card refund on this order failed and this refund is not a plain goods return'

it('allows an empty order apart from B', () => {
  expect(possibleRepayment(empty)).toBeNull()
})

it('allows a plain B after a failure, including when A has a recorded part', () => {
  expect(possibleRepayment({ ...empty, failedAtMs: [now], others: [other], refunds: [refund()] })).toBeNull()
})

it.each([
  { name: 'no lines', change: { lines: [] } },
  { name: 'shipping', change: { shipping_minor: '100' } },
  { name: 'adjustment', change: { adjustment_minor: 100 } },
])('distinguishes a return with $name from a plain return', ({ change }) => {
  const b = { ...own, ...change }, a = { ...other, ...change }
  expect(possibleRepayment({ ...empty, own: b })).toBeNull()
  expect(possibleRepayment({ ...empty, own: b, failedAtMs: [now] })).toBe(failed)
  expect(possibleRepayment({ ...empty, others: [a], refunds: [refund()] })).toBe(medusa)
  expect(possibleRepayment({ ...empty, others: [a] })).toBe(till)
})

it('excludes B’s recorded part even if B is goodwill', () => {
  const b = { ...own, lines: [], adjustment_minor: '400', medusa_refunds: [{ refundId: 'ref_1' }, { refundId: null }] }
  expect(possibleRepayment({ ...empty, own: b, refunds: [refund()] })).toBeNull()
})

it('recognizes medusa_refund_id alone on B or a plain return with numeric zeroes', () => {
  const legacy = { ...other, medusa_refunds: [], medusa_refund_id: 'ref_1', shipping_minor: 0, adjustment_minor: 0 }
  expect(possibleRepayment({ ...empty, own: { ...legacy, id: 'B' }, refunds: [refund()] })).toBeNull()
  expect(possibleRepayment({ ...empty, others: [legacy], refunds: [refund()] })).toBeNull()
})

it('checks an unrelated refund even after a recorded part', () => {
  expect(possibleRepayment({ ...empty, others: [other], refunds: [refund(), { ...refund(), id: 'ref_2' }] }))
    .toBe('Medusa refund ref_2 was recorded after a refund on this order went unpaid')
})

it('N17 dates the debt from B’s row even if a resume started later', () => {
  const b = { ...own, created_at: ago(240), money_started_at: ago(0),
    medusa_refunds: [{ refundId: null, startedAt: ago(0).toISOString() }] }
  expect(possibleRepayment({ ...empty, own: b, refunds: [refund(120)], failedAtMs: [now] })).toBe(medusa)
})

it.each([59, 60, 61])('N18 includes the clock allowance up to 60 seconds (%i s)', seconds => {
  const reason = seconds <= 60 ? medusa : null
  expect(possibleRepayment({ ...empty, refunds: [refund(seconds)] })).toBe(reason)
  expect(possibleRepayment({ ...empty, refunds: [refund(300 + seconds)],
    failedAtMs: [now - 100_000, now - 300_000, now - 200_000] })).toBe(reason)
})

it('N22 a parked cash goodwill refund counts without a Medusa refund from the debt boundary onward', () => {
  const cash = { ...other, lines: [], adjustment_minor: '400', medusa_refunds: [{ refundId: null }] }
  expect(possibleRepayment({ ...empty, others: [cash] })).toBe(till)
  expect(possibleRepayment({ ...empty, others: [{ ...cash, created_at: ago(60) }] })).toBe(till)
  expect(possibleRepayment({ ...empty, others: [{ ...cash, created_at: ago(61) }] })).toBeNull()
})
