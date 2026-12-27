type RepaymentRow = {
  id: string; created_at: Date; lines: unknown[]; shipping_minor: string | number; adjustment_minor: string | number
  medusa_refunds: { refundId: string | null }[]; medusa_refund_id: string | null
}

// Allow for clock differences between Stripe and the database.
export const CLOCK_SKEW_MS = 60_000
export const plainReturn = (row: RepaymentRow) => row.lines.length > 0 && Number(row.shipping_minor) === 0 && Number(row.adjustment_minor) === 0

// Cash may already have changed hands even when Medusa has no refund.
export function otherTillRepayments<T extends RepaymentRow>(others: T[], opened: number): T[] {
  return others.filter(row => row.created_at.getTime() >= opened - CLOCK_SKEW_MS && !plainReturn(row))
}

export function possibleRepayment(input: {
  own: RepaymentRow; others: RepaymentRow[]
  refunds: { id: string; created_at: Date }[]
  failedAtMs: number[]
}): string | null {
  const { own, others, refunds, failedAtMs } = input
  // A resume can clear the money start, but the row still dates the debt.
  const opened = Math.min(own.created_at.getTime(), ...failedAtMs)
  if (failedAtMs.length && !plainReturn(own)) return 'a card refund on this order failed and this refund is not a plain goods return'

  const recorded = new Set([own, ...others.filter(plainReturn)].flatMap(row =>
    [row.medusa_refund_id, ...row.medusa_refunds.map(part => part.refundId)]))
  for (const refund of refunds) {
    if (refund.created_at.getTime() >= opened - CLOCK_SKEW_MS && !recorded.has(refund.id))
      return `Medusa refund ${refund.id} was recorded after a refund on this order went unpaid`
  }
  const [row] = otherTillRepayments(others, opened)
  return row ? `till refund ${row.id} is not a plain goods return and was made after a refund on this order went unpaid` : null
}
