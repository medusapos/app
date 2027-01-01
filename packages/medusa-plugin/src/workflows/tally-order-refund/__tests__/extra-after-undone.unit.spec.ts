import type { RefundRow } from '../execute'
import { extraAfterUndone } from '../extra-after-undone'

const earlier = new Date('2026-01-02T08:00:00Z'), before = new Date('2026-01-02T09:00:00Z'), failedAt = '2026-01-02T10:00:00.000Z', after = new Date('2026-01-02T11:00:00Z')
const row = (totalMinor: number, goodsMinor: number, startedAt: Date | null, undoneAt?: string) => ({ total_minor: String(totalMinor), money_started_at: startedAt,
  lines: goodsMinor ? [{ orderLineId: 'line', quantity: 1, restock: true, netMinor: goodsMinor - 160, taxMinor: 160 }] : [],
  medusa_refunds: [{ paymentId: 'pay', totalMinor, startedAt: startedAt && startedAt.toISOString(), refundId: startedAt && 'ref', ...(undoneAt && { failedAt: undoneAt }) }],
}) as unknown as RefundRow
// One unit of 10.00 was refunded to the card, and that refund failed and was undone.
const undone = row(1000, 1000, before, failedAt)
const unpaid = "Something added to this order in Medusa Admin isn't paid yet. "
const atMost = (amount: string) => `${unpaid}Until that is settled there, this order can pay back at most ${amount} besides returned goods.`
const nothing = `${unpaid}Settle that in Medusa Admin first, then refund an extra amount here.`
/** `balance` is what the order owes the customer, in minor units. */
const answer = (extraMinor: number, balance: number, { rows = [] as RefundRow[], first = [undone], pendingMinor = 0, unbookedMajor = '0', uncapturedMinor = 0, decimals = 2 } = {}) =>
  extraAfterUndone({ rows: [...first, ...rows], extraMinor, owedMinor: -balance, pendingMinor, unbookedMajor, uncapturedMinor, decimals })

describe('extraAfterUndone', () => {
  it.each<[string, number, number, string | null, Parameters<typeof answer>[2]?]>([
    ['1/2 10.00 of 6.00', 1000, 600, atMost('6.00')],
    ['3/9 6.00 of 6.00', 600, 600, null],
    ['4 1.00 after 6.00 was repaid', 100, 0, nothing, { rows: [row(600, 0, after)] }],
    ['5/6 goods alone', 0, 600, null],
    ['7 goods with a deduction', -300, 600, null],
    ['8 2.00 of 6.00', 200, 600, null],
    ["10 the sale's shipping 5.00 of 6.00", 500, 600, null],
    ['11 4.00 after 2.00 was repaid', 400, 400, null, { rows: [row(200, 0, after)] }],
    ['11 4.01 after 2.00 was repaid', 401, 400, atMost('4.00'), { rows: [row(200, 0, after)] }],
    ['12 the addition is paid', 1000, 1000, null],
    ['13 the addition is paid, with goodwill', 1200, 1000, null],
    ['14 the addition is more than the undone money', 1000, -200, nothing],
    ['17 the undone money is repaid', 100, -400, null, { rows: [row(1000, 0, after)] }],
    ['17 the repayment still waits', 100, 600, null, { rows: [row(1000, 0, null)], pendingMinor: 1000 }],
    ['18 no undone refund', 100, -400, null, { first: [row(1000, 1000, before)] }],
    ['19 another refund waits with 6.00', 100, 600, nothing, { rows: [row(600, 0, null)], pendingMinor: 600 }],
    ['19 a repayment of 6.00 is not in the balance yet', 100, 600, nothing, { rows: [row(600, 0, after)], unbookedMajor: '6' }],
    ['20 the repayment failed and was undone too', 600, 600, null, { rows: [row(600, 0, after, '2026-01-02T12:00:00.000Z')] }],
    ['20 more than that', 601, 600, atMost('6.00'), { rows: [row(600, 0, after, '2026-01-02T12:00:00.000Z')] }],
    ['b1 6.00 of 6.00, a card payment of 5.00 never captured', 600, 600, null, { uncapturedMinor: 500 }],
    ['b1 6.01 of 6.00, a card payment of 5.00 never captured', 601, 600, atMost('6.00'), { uncapturedMinor: 500 }],
    ['b2 the addition is paid, the card payment of 5.00 is not', 1000, 1000, null, { uncapturedMinor: 500 }],
    ['b3 4.00 of 3.00, nothing unpaid was added', 400, 300, null, { first: [row(400, 400, before, failedAt)], uncapturedMinor: 500 }],
    ['b4 1.00 of -1.00', 100, -100, nothing, { first: [row(400, 400, before, failedAt)], uncapturedMinor: 500 }],
    ['b5 6.01 of 6.00, goods of 3.00 refunded before', 601, 600, atMost('6.00'), { rows: [row(300, 300, new Date('2026-01-02T08:00:00Z'))], uncapturedMinor: 500 }],
    ['b6 1.00 of -20.00, nothing unpaid was added', 100, -2000, null, { rows: [row(1000, 1000, after)], uncapturedMinor: 5000 }],
    ['b7 1.00 of -24.00', 100, -2400, nothing, { rows: [row(1000, 1000, after)], uncapturedMinor: 5000 }],
    ['b8 8.00 of 8.00, 2.00 of goodwill undone too', 800, 800, null, { first: [row(1200, 1000, before, failedAt)], uncapturedMinor: 500 }],
    ['b8 8.01 of 8.00, 2.00 of goodwill undone too', 801, 800, atMost('8.00'), { first: [row(1200, 1000, before, failedAt)], uncapturedMinor: 500 }],
    ['b9 6.01 of 6.00, 12.00 repaid, then 10.00 undone again', 601, 600, atMost('6.00'), { rows: [row(1200, 0, after), row(1000, 1000, new Date('2026-01-02T11:30:00Z'), '2026-01-02T12:00:00.000Z')] }],
    ['c1 11.00 of 11.00, 5.00 deducted from a refund before', 1100, 1100, null, { first: [row(500, 1000, earlier), undone] }],
    ['c1 11.01 of 11.00, 5.00 deducted from a refund before', 1101, 1100, atMost('11.00'), { first: [row(500, 1000, earlier), undone] }],
    ['c2 16.00 of 15.00, 5.00 deducted before, nothing unpaid was added', 1600, 1500, null, { first: [row(500, 1000, earlier), undone] }],
    ['c3 6.01 of 6.00, 1.00 deducted before, less than the 5.00 never captured', 601, 600, atMost('6.00'), { first: [row(900, 1000, earlier), undone], uncapturedMinor: 500 }],
    ['c4 7.01 of 7.00, 6.00 deducted before, more than the 5.00 never captured', 701, 700, atMost('7.00'), { first: [row(400, 1000, earlier), undone], uncapturedMinor: 500 }],
    ['c5 12.00 of 11.00, 6.00 deducted before, nothing unpaid was added', 1200, 1100, null, { first: [row(400, 1000, earlier), undone], uncapturedMinor: 500 }],
    ['c6 6.01 of 6.00, a refund with 1.00 deducted undone', 601, 600, atMost('6.00'), { first: [row(900, 1000, before, failedAt)] }],
    ['c7 7.01 of 7.00, 1.00 deducted after the undoing', 701, 700, atMost('7.00'), { rows: [row(900, 1000, after)] }],
    ['c7/17 1.00 deducted after the undone money was repaid takes nothing off that', 100, -300, null, { rows: [row(1000, 0, after), row(900, 1000, new Date('2026-01-02T12:00:00Z'))] }],
    ['8.00 of 10.00, 3.00 still waits, nothing unpaid was added', 800, 1000, null, { rows: [row(300, 0, null)], pendingMinor: 300 }],
    ['22 6.00 of 6.004', 600, 600.4, null],
    ['22 6.01 of 6.004', 601, 600.4, atMost('6.00')],
    ['22 6.00 of 5.995', 600, 599.5, null],
    ['less than half a cent is left', 1, 0.4, nothing],
    ['goodwill from before the undoing repaid nothing', 1000, 600, atMost('6.00'), { rows: [row(1000, 0, before)] }],
    ['a unit refunded after the undoing repaid nothing; its goodwill did', 601, 400, atMost('4.00'), { rows: [row(1200, 1000, after)] }],
    ['no decimals', 1000, 600, atMost('600'), { decimals: 0 }],
    ['three decimals, 0.1 not in the balance yet', 1000, 600, atMost('0.500'), { decimals: 3, unbookedMajor: '0.1' }],
  ])('%s', (_, extraMinor, balance, message, more = {}) => {
    expect(answer(extraMinor, balance, more)).toBe(message)
  })
})
