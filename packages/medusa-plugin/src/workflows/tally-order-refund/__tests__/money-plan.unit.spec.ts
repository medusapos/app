import { planMoney, terminalEntriesUnchanged } from '../money-plan'

const payments = ['first', 'second'].map(id => ({ id: `pay-${id}`, providerId: 'pp_stripe_terminal', terminalClientPaymentId: id,
  amountMinor: 1000, capturedMinor: 1000, refundedMinor: 0 }))
const share = (paymentId: string, totalMinor: number) => ({ paymentId, totalMinor })
const entry = (paymentId: string, totalMinor: number) => ({ paymentId, totalMinor, startedAt: null, refundId: null })
const plan = (split: ReturnType<typeof share>[], systemPaymentId: string | null = 'system') => planMoney({ payments, split, systemPaymentId,
  terminalTenderIds: ['first', 'second', 'missing'], totalMinor: split.reduce((sum, part) => sum + part.totalMinor, 0) })

it('card only: one entry on the card payment', () => {
  expect(plan([share('first', 1000)], null)).toEqual([entry('pay-first', 1000)])
})
it('split: card first then system for the rest', () => {
  expect(plan([share('cash', 200), share('first', 600)])).toEqual([entry('pay-first', 600), entry('system', 200)])
})
it('two card legs keep split order', () => {
  expect(plan([share('second', 100), share('first', 400), share('second', 50)])).toEqual([entry('pay-second', 150), entry('pay-first', 400)])
})
it('zero entries left out', () => {
  expect(plan([share('first', 0), share('cash', 0)])).toEqual([])
})
it('cash only: one system entry', () => {
  expect(planMoney({ payments: [], terminalTenderIds: [], split: [share('cash', 700)], systemPaymentId: 'system', totalMinor: 700 })).toEqual([entry('system', 700)])
})
it('terminal tender without its payment throws', () => {
  expect(() => plan([share('missing', 1)])).toThrow('terminal tender missing has no live Medusa payment')
})
it('placement never changes a terminal entry', () => {
  const before = [share('first', 600), share('cash', 1)]
  expect(terminalEntriesUnchanged(before, [share('first', 599)], ['first'])).toBe(false)
  expect(terminalEntriesUnchanged(before, [share('cash', 1)], ['first'])).toBe(false)
  expect(terminalEntriesUnchanged(before, [share('first', 600)], ['first'])).toBe(true)
})
