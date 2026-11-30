import { parkedRefundLine } from '../tally-refunds'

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
