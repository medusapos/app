import { restIncludes } from '../goods-returned'

const row = { money_started_at: null, medusa_refund_id: null, medusa_refunds: [{ startedAt: null, refundId: null }] } as unknown as Parameters<typeof restIncludes>[0]

it('says what the rest includes while no money of the refund has started', () => {
  expect(restIncludes(row)).toMatch(/^ The rest includes this refund's amount for the units that came back/)
})

it.each([
  ['the refund began to pay', { money_started_at: new Date() }],
  ['Medusa holds its refund', { medusa_refund_id: 'ref_1' }],
  ['one part began to pay', { medusa_refunds: [{ startedAt: null, refundId: null }, { startedAt: '2026-01-01T10:00:00Z', refundId: null }] }],
  ['one part was paid', { medusa_refunds: [{ startedAt: null, refundId: 'ref_1' }] }],
])('says nothing about it once %s', (_, started) => {
  expect(restIncludes({ ...row, ...started } as typeof row)).toBe('')
})
