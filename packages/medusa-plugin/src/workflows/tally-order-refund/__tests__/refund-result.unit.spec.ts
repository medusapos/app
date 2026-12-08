import { parseCommandResult } from '../../../modules/tally-ledger/command-result'
import { refundResult } from '../execute'

const row = { id: 'refund_1', total_minor: 1000, cash_rounding_minor: 0, by_method: {},
  refunds: [{ paymentId: 'pay_1', method: 'card', totalMinor: 1000 }] }

describe('refundResult', () => {
  it('reports the full refund as own payment when there is no till tender', () => {
    const result = refundResult('command_1', row)
    expect(result.refund?.byMethod).toEqual({})
    expect(result.refund).toHaveProperty('ownPaymentMinor', 1000)
    expect(parseCommandResult(result)).toEqual(result)
  })

  it('omits own payment for a refund split across till tenders', () => {
    const result = refundResult('command_1', { ...row, by_method: { card: 600, cash: 400 },
      refunds: [{ paymentId: 'pay_1', method: 'card', totalMinor: 600 }, { paymentId: 'pay_2', method: 'cash', totalMinor: 400 }] })
    expect(result.refund).not.toHaveProperty('ownPaymentMinor')
  })

  it('includes cash rounding in the till total without reporting own payment', () => {
    const result = refundResult('command_1', { ...row, total_minor: 998, cash_rounding_minor: 2, by_method: { cash: 1000 },
      refunds: [{ paymentId: 'pay_1', method: 'cash', totalMinor: 1000 }] })
    expect(result.refund?.totalMinor).toBe(1000)
    expect(result.refund).not.toHaveProperty('ownPaymentMinor')
  })

  it('leaves a till shortfall for the validator to reject', () => {
    const result = refundResult('command_1', { ...row, by_method: { cash: 900 },
      refunds: [{ paymentId: 'pay_1', method: 'cash', totalMinor: 1000 }] })
    expect(result.refund).not.toHaveProperty('ownPaymentMinor')
    expect(() => parseCommandResult(result)).toThrow('Invalid refund.byMethod: expected to sum to totalMinor')
  })

  it('omits own payment for a stock-only return', () => {
    const result = refundResult('command_1', { ...row, total_minor: 0, refunds: [] })
    expect(result.refund).not.toHaveProperty('ownPaymentMinor')
    expect(parseCommandResult(result)).toEqual(result)
  })
})
