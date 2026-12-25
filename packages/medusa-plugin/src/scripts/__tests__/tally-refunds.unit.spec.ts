import type { ExecArgs } from '@medusajs/framework/types'
import { baselineOrderRefund, listParkedRefunds } from '../../workflows/tally-order-refund/admin'
import { applyStripe } from '../../workflows/tally-order-refund/apply-stripe'
import { refundFailed } from '../../workflows/tally-order-refund/refund-failed'
import { unbaselineOrderRefund } from '../../workflows/tally-order-refund/unbaseline'
import tallyRefunds, { parkedRefundLine } from '../tally-refunds'

jest.mock('../../workflows/tally-order-refund/admin', () => ({ baselineOrderRefund: jest.fn(), listParkedRefunds: jest.fn() }))
jest.mock('../../workflows/tally-order-refund/unbaseline', () => ({ unbaselineOrderRefund: jest.fn() }))
jest.mock('../../workflows/tally-order-refund/apply-stripe', () => ({ applyStripe: jest.fn() }))
jest.mock('../../workflows/tally-order-refund/refund-failed', () => ({ refundFailed: jest.fn() }))

it.each<[string[] | undefined, string]>([
  [undefined, ''],
  [['re_1'], ". Stripe's own record of which refund this was is no longer available, so check the Stripe Dashboard for re_1."],
  [['re_1', 're_2'], ". Stripe's own record of which refund this was is no longer available, so check the Stripe Dashboard for re_1, re_2."],
])('logs the refund-failed line with unproven %j', async (unproven, suffix) => {
  const info = jest.fn()
  const payment = () => ({ where: () => ({ first: async () => ({ currency_code: 'eur' }) }) })
  const args = { args: ['refund-failed', 'cmd_1'], container: { resolve: (key: string) => key === 'logger' ? { info } : payment } } as unknown as ExecArgs
  jest.mocked(refundFailed).mockResolvedValueOnce({ orderId: 'order_1', refundId: 'ref_1', paymentId: 'pay_1', amountMinor: 400,
    correctionId: 'corr_1', ...(unproven && { unproven }) })
  await tallyRefunds(args)
  expect(info.mock.calls).toEqual([[`tally refund failed: order order_1, Medusa refund ref_1 undone, 4.00 eur, correction corr_1${suffix}`]])
})

describe('parkedRefundLine', () => {
  const row = { id: 'refund_1', command_id: 'cmd_1', order_id: 'order_1', display_id: 12, session_id: 'session_1',
    session_status: 'open', closure_filed: false, total_minor: '1000', currency_code: 'eur', step: 'issue',
    reason: 'amount_mismatch', updated_at: '2026-11-30T09:00:00.000Z' }

  it('prints signed cash rounding immediately after the total', () => {
    expect(parkedRefundLine({ ...row, cash_rounding_minor: '2' })).toContain(', 10.00 eur, cash rounding 0.02 eur, step ')
    expect(parkedRefundLine({ ...row, cash_rounding_minor: '-2' })).toContain(', 10.00 eur, cash rounding -0.02 eur, step ')
  })

  it('leaves the line unchanged for zero rounding', () => {
    expect(parkedRefundLine({ ...row, cash_rounding_minor: '0' })).toBe('refund refund_1, command cmd_1, order order_1 (#12), session session_1 (open, closure filed: false), 10.00 eur, step issue, reason amount_mismatch, updated_at 2026-11-30T09:00:00.000Z')
  })
})

it('U1 lists interrupted refunds with the plain resume command for each', async () => {
  const info = jest.fn(), args = { args: ['list'], container: { resolve: () => ({ info }) } } as unknown as ExecArgs
  const updated_at = new Date('2026-12-01T10:00:00Z')
  jest.mocked(listParkedRefunds).mockResolvedValueOnce({ parked: [], moved: [], pendingCredits: [], mismatches: [], interrupted: [
    { command_id: 'cmd_1', order_id: 'order_1', display_id: 12, id: 'ref_1', updated_at },
    { command_id: 'cmd_2', order_id: 'order_2', display_id: 13, id: 'ref_2', updated_at },
  ] })
  await tallyRefunds(args)
  expect(info.mock.calls).toEqual([['no parked refunds'], ['interrupted refunds'],
    ['command cmd_1, order order_1 (#12), refund ref_1; run tally-ledger-resolve cmd_1 resume'],
    ['command cmd_2, order order_2 (#13), refund ref_2; run tally-ledger-resolve cmd_2 resume'], ['moved refunds']])
})

it('U2 omits the interrupted section when there are no interrupted refunds', async () => {
  const info = jest.fn(), args = { args: ['list'], container: { resolve: () => ({ info }) } } as unknown as ExecArgs
  jest.mocked(listParkedRefunds).mockResolvedValueOnce({ parked: [], interrupted: [], moved: [], pendingCredits: [], mismatches: [] })
  await tallyRefunds(args)
  expect(info.mock.calls).toEqual([['no parked refunds'], ['moved refunds']])
})

it('lists a refund mismatch after moves, with both figures in major units', async () => {
  const info = jest.fn(), args = { args: ['list'], container: { resolve: () => ({ info }) } } as unknown as ExecArgs
  jest.mocked(listParkedRefunds).mockResolvedValueOnce({ parked: [], interrupted: [], moved: [], pendingCredits: [], mismatches: [{
    order_id: 'order_1', display_id: 12, currency_code: 'kwd', paymentId: 'pay_1', paymentIntentId: 'pi_1',
    kind: 'stripe_less', stripeMinor: 250, medusaMinor: 1000, at: '2026-12-16T12:00:00.000Z',
  }] })
  await tallyRefunds(args)
  expect(info.mock.calls.flat()).toEqual(['no parked refunds', 'moved refunds', 'refund mismatches',
    'order order_1 (#12), payment pay_1, PaymentIntent pi_1, stripe_less, Stripe 0.250 kwd, Medusa 1.000 kwd, at 2026-12-16T12:00:00.000Z'])
})

it('omits the refund mismatches header when there are no mismatches', async () => {
  const info = jest.fn(), args = { args: ['list'], container: { resolve: () => ({ info }) } } as unknown as ExecArgs
  jest.mocked(listParkedRefunds).mockResolvedValueOnce({ parked: [], interrupted: [], moved: [], pendingCredits: [], mismatches: [] })
  await tallyRefunds(args)
  expect(info.mock.calls).toEqual([['no parked refunds'], ['moved refunds']])
})

it('lists the resolution and its time at the end of the mismatch line', async () => {
  const info = jest.fn(), args = { args: ['list'], container: { resolve: () => ({ info }) } } as unknown as ExecArgs
  jest.mocked(listParkedRefunds).mockResolvedValueOnce({ parked: [], interrupted: [], moved: [], pendingCredits: [], mismatches: [{ currency_code: 'eur', paymentId: 'pay_1',
    stripeMinor: 0, medusaMinor: 400, at: '2026-12-01', resolved: 'refund_failed', resolvedAt: '2026-12-02' }] })
  await tallyRefunds(args)
  expect(info.mock.calls.at(-1)?.[0]).toMatch(/, at 2026-12-01, resolved refund_failed at 2026-12-02$/)
})

it('lists a pending credit line after moves with its resume command', async () => {
  const info = jest.fn(), args = { args: ['list'], container: { resolve: () => ({ info }) } } as unknown as ExecArgs
  jest.mocked(listParkedRefunds).mockResolvedValueOnce({ parked: [], interrupted: [], moved: [], mismatches: [], pendingCredits: [
    { order_id: 'order_1', display_id: 12, refund_id: 'ref_1', stripe_refund_id: 're_1', amount: '6', currency_code: 'eur', transaction_count: 1 },
  ] })
  await tallyRefunds(args)
  expect(info.mock.calls).toEqual([['no parked refunds'], ['moved refunds'], ['pending credit lines'],
    ['order order_1 (#12), Medusa refund ref_1, credit line 6 eur pending; run tally-refunds apply-stripe re_1 again']])
})

it('lists a pending credit line with two live transactions as a manual correction, not a rerun', async () => {
  const info = jest.fn(), args = { args: ['list'], container: { resolve: () => ({ info }) } } as unknown as ExecArgs
  jest.mocked(listParkedRefunds).mockResolvedValueOnce({ parked: [], interrupted: [], moved: [], mismatches: [], pendingCredits: [
    { order_id: 'order_1', display_id: 12, refund_id: 'ref_1', stripe_refund_id: 're_1', amount: '6', currency_code: 'eur', transaction_count: 2 },
  ] })
  await tallyRefunds(args)
  expect(info.mock.calls).toEqual([['no parked refunds'], ['moved refunds'], ['pending credit lines'],
    ['order order_1 (#12), Medusa refund ref_1, credit line 6 eur pending; 2 live order transactions, needs a manual correction; see the operator docs']])
})

it.each([
  [['refund-failed']], [['apply-stripe']], [['apply-stripe', '-flag']], [['apply-stripe', 're_1', 'extra']],
  [['unbaseline']], [['unbaseline', 'cmd', 'ref']], [['unbaseline', 'cmd', 'ref', 'Pat']],
  [['unbaseline', '-cmd', 'ref', 'Pat', 'why']], [['unbaseline', 'cmd', '-ref', 'Pat', 'why']],
  [['unbaseline', 'cmd', 'ref', '-Pat', 'why']], [['unbaseline', 'cmd', 'ref', 'Pat', 'why', '-flag']],
])('U10 prints usage for %j', async argv => {
  const args = { args: argv, container: { resolve: () => ({}) } } as unknown as ExecArgs
  await expect(tallyRefunds(args)).rejects.toThrow('Usage: tally-refunds.js list | baseline <orderId> <medusaRefundId> [hand-made] <reason words...> | refund-failed <commandId> | apply-stripe <stripeRefundId> | unbaseline <commandId> <medusaRefundId> <who> <reason words...>; nothing written')
  expect(applyStripe).not.toHaveBeenCalled()
  expect(unbaselineOrderRefund).not.toHaveBeenCalled()
})

it('dispatches apply-stripe and logs the refund in major units', async () => {
  const info = jest.fn(), args = { args: ['apply-stripe', 're_1'], container: { resolve: () => ({ info }) } } as unknown as ExecArgs
  jest.mocked(applyStripe).mockResolvedValueOnce({ orderId: 'order_1', paymentId: 'pay_1', refundId: 'ref_1', amountMinor: 600, currencyCode: 'eur' })
  await tallyRefunds(args)
  expect(applyStripe).toHaveBeenCalledWith(args.container, 're_1')
  expect(info).toHaveBeenCalledWith('tally refund applied from Stripe: order order_1, Medusa refund ref_1, 6.00 eur, Stripe refund re_1')
})

it('U10 dispatches numeric arguments and a quoted name, then logs the exact apply command', async () => {
  const info = jest.fn(), args = { args: ['unbaseline', 12, 34, 'Pat Lee', 'wrong', 56], container: { resolve: () => ({ info }) } } as unknown as ExecArgs
  jest.mocked(unbaselineOrderRefund).mockResolvedValueOnce({ orderId: 'order_1', refundId: '34' })
  await tallyRefunds(args)
  expect(unbaselineOrderRefund).toHaveBeenCalledWith(args.container, { commandId: '12', medusaRefundId: '34', who: 'Pat Lee', reason: 'wrong 56' })
  expect(info.mock.calls).toEqual([['tally-ledger-resolve.js 12 apply 34']])
})

it('C1 shows how to undo a hand-made baseline matching a parked refund', async () => {
  const info = jest.fn(), args = { args: ['baseline', 'order_1', 'ref_1', 'hand-made', 'why'], container: { resolve: () => ({ info }) } } as unknown as ExecArgs
  jest.mocked(baselineOrderRefund).mockResolvedValueOnce('cmd_1')
  await tallyRefunds(args)
  expect(info).toHaveBeenCalledWith('tally-refunds.js unbaseline cmd_1 ref_1 <who> <reason words...>')
})
