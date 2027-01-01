import { extraAfterUndone, unpaidMinor } from '../extra-after-undone'

describe('unpaidMinor', () => {
  const item = (value: string, sold = value) => ({ id: 'item', quantity: 1, raw_total: { value }, raw_tax_total: { value: '0' }, raw_unit_price: { value: sold } })
  it.each<[string, ReturnType<typeof item>[], string[], string[], string[], number, string]>([
    ['what remains of a product, less the payment still kept', [item('4', '10')], ['1'], ['3'], ['1'], 2, '300'],
    ['the full product less all payments', [item('4', '5')], ['1'], ['3'], ['2'], 2, '300'],
    ['refunding the payment for shipping leaves nothing unpaid', [], ['4.76'], ['4.76'], ['4.76'], 2, '0'],
    ['a payment above the price leaves nothing unpaid', [item('1')], [], ['2'], [], 2, '0'],
    ['fractions add up before comparison', [item('1.004'), item('1.004')], ['0.003', '0.003'], ['0.004', '0.004'], [], 2, '200.6'],
    ['no decimals', [], ['4.76'], ['2'], [], 0, '2.76'],
    ['three decimals', [item('0.0105')], [], ['0.01'], [], 3, '0.5'],
  ])('%s', (_, items, shipping, captures, refunds, decimals, amount) => {
    expect(unpaidMinor(items, shipping, captures, refunds, decimals).toString()).toBe(amount)
  })
})

const before = new Date('2026-01-02T09:00:00Z'), failedAt = '2026-01-02T10:00:00.000Z', after = new Date('2026-01-02T11:00:00Z')
const row = (adjustment: number, start: Date | null, totalMinor = adjustment, undoneAt?: string) => ({
  adjustment_minor: String(adjustment), money_started_at: start, total_minor: totalMinor, shipping_minor: 0, medusa_refund_id: start && 'single',
  medusa_refunds: [{ paymentId: 'pay', totalMinor, startedAt: start && start.toISOString(), refundId: start && 'part', failedAt: undoneAt }],
})
const undone = row(0, before, 1000, failedAt)
const second = row(0, after, 1000, '2026-01-02T12:00:00.000Z')
const admin = (created_at: Date, id = 'admin', amountMinor = 524) => ({ created_at, id, amountMinor })
const unpaid = "Something added to this order in Medusa Admin isn't paid yet. "
const atMost = (amount: string, other?: string) => `${unpaid}Until it is, the till can pay back at most ${amount} besides returned goods and the sale's own shipping.`
  + (other ? ` Pay that back at the till first. By the till's count another ${other} of the undone card refund is still open after that. If the customer doesn't have to pay for what was added, a manager can then refund the ${other} in Medusa Admin, once: open the order and choose Refund in the payment's own menu.` : '')
const nothing = (open: string) => `${unpaid}Collect that first. By the till's count ${open} of the undone card refund is still open, and the till can pay it back then. If the customer doesn't have to pay for what was added, a manager can refund up to ${open} in Medusa Admin instead, once: open the order and choose Refund in the payment's own menu.`
const paidBack = `${unpaid}By the till's count the undone card refund has already been paid back, or a refund of it is still waiting. Check the order's refunds in Medusa Admin and at the till before anything is collected or paid.`
/** `balance` is what the order owes the customer, in minor units. */
const answer = (extraMinor: number, balance: number, { rows = [undone], pendingMinor = 0, unbookedMajor = '0', unpaidMinor = 476,
  adminRepaid = [] as ReturnType<typeof admin>[], decimals = 2 } = {}) =>
  extraAfterUndone({ rows, extraMinor, owedMinor: -balance, pendingMinor, unbookedMajor, unpaidMinor, adminRepaid, decimals })

describe('extraAfterUndone', () => {
  it.each<[string, number, number, string | null, Parameters<typeof answer>[2]?]>([
    ['at the limit', 524, 524, null],
    ['above the limit', 525, 524, atMost('5.24', '4.76')],
    ['nothing extra', 0, 0, null],
    ['a deduction', -300, 0, null],
    ['nothing undone', 1000, 0, null, { rows: [row(100, after)] }],
    ['the addition is paid', 1200, 0, null, { unpaidMinor: 0 }],
    ['less than half a cent unpaid', 1001, 0, null, { unpaidMinor: 0.499 }],
    ['half a cent unpaid', 1001, 0, atMost('10.00'), { unpaidMinor: 0.5 }],
    ['less than half a cent unrepaid', 1, 0, null, { rows: [row(0, before, 0.499, failedAt)] }],
    ['half a cent unrepaid', 1, 0, nothing('0.01'), { rows: [row(0, before, 0.5, failedAt)] }],
    ['less than half a cent above', 601, 600.501, null],
    ['half a cent above', 601, 600.5, null],
    ['just over half a cent above', 601, 600.499, atMost('6.00', '4.00')],
    ['less than half a cent left', 1, 0.4, nothing('10.00'), { unpaidMinor: 1000 }],
    ['the addition exceeds the undone money', 300, -176, nothing('3.00'), { rows: [row(0, before, 300, failedAt)] }],
    ['the order owes more', 1100, 1024, atMost('10.24')],
    ['the order owes less', 600, 100, atMost('5.24', '4.76')],
    ['an earlier repayment used the limit', 100, 0, nothing('4.76'), { rows: [undone, row(524, after)] }],
    ['all undone money was repaid', 100, 0, null, { rows: [undone, row(1000, after)] }],
    ['a repayment at the same time comes first', 600, 0, atMost('5.24', '4.76'), { rows: [undone, row(1000, new Date(failedAt))] }],
    ['a repayment still waiting comes last', 400, 524, atMost('3.24', '4.76'), { rows: [row(200, null), undone], pendingMinor: 200 }],
    ['goodwill before the undoing', 600, 0, atMost('5.24', '4.76'), { rows: [undone, row(2000, before)] }],
    ['goodwill between two undoings', 1000, 0, atMost('5.24', '4.76'), { rows: [second, row(2000, after), undone] }],
    ['two undoings add up', 1600, 0, atMost('15.24', '4.76'), { rows: [second, undone] }],
    ['a deduction repays nothing', 600, 0, atMost('5.24', '4.76'), { rows: [undone, row(-100, after, 900)] }],
    ['returned goods with goodwill', 500, 0, atMost('3.24', '4.76'), { rows: [undone, row(200, after, 1200)] }],
    ["the sale's own shipping alone", 600, 0, atMost('5.24', '4.76'), { rows: [undone, { ...row(0, after, 500), shipping_minor: 500 }] }],
    ['an undone repayment', 525, 0, atMost('5.24', '4.76'), { rows: [undone, row(524, after, 524, '2026-01-02T12:00:00.000Z')] }],
    ['Admin refund before', 600, 0, atMost('5.24', '4.76'), { adminRepaid: [admin(before)] }],
    ['Admin refund at the same time', 600, 0, atMost('5.24', '4.76'), { adminRepaid: [admin(new Date(failedAt))] }],
    ['Admin refund after', 524, 0, nothing('4.76'), { adminRepaid: [admin(after)] }],
    ['Admin paid all of it back', 100, 0, paidBack, { adminRepaid: [admin(after, 'admin', 1000)] }],
    ['Admin paid back more than was undone', 100, 0, paidBack, { adminRepaid: [admin(after, 'admin', 1200)] }],
    ['the rest is waiting at the till', 100, 0, paidBack, { rows: [undone, row(476, null)], pendingMinor: 476, adminRepaid: [admin(after)] }],
    ['Admin paid the added amount first', 524, 48, atMost('0.48', '4.76'), { adminRepaid: [admin(after, 'admin', 476)] }],
    ['the till paid a part and Admin the rest', 476, 0, paidBack, { rows: [undone, row(524, after)], adminRepaid: [admin(after, 'admin', 476)] }],
    ['less than half a cent open', 1, 0, paidBack, { adminRepaid: [admin(after, 'admin', 999.501)] }],
    ['Admin refunds since the first undoing', 1000, 0, atMost('8.00', '4.76'), { rows: [second, undone], adminRepaid: [admin(after), admin(after, 'more', 200)] }],
    ['a refund already on a part', 600, 0, atMost('5.24', '4.76'), { adminRepaid: [admin(after, 'part')] }],
    ['a refund already on a row', 600, 0, atMost('5.24', '4.76'), { adminRepaid: [admin(after, 'single')] }],
    ['no decimals, nothing extra left', 100, 0, nothing('476'), { decimals: 0, rows: [undone, row(524, after)] }],
    ['three decimals, nothing extra left', 100, 0, nothing('0.476'), { decimals: 3, rows: [undone, row(524, after)] }],
    ['no decimals, an earlier refund still due', 1000, 800, atMost('600', '400'), { decimals: 0, pendingMinor: 200 }],
    ['three decimals, 0.1 already paid back', 1000, 800, atMost('0.700', '0.300'), { decimals: 3, unbookedMajor: '0.1' }],
  ])('%s', (_, extraMinor, balance, message, more = {}) => {
    expect(answer(extraMinor, balance, more)).toBe(message)
  })
})
