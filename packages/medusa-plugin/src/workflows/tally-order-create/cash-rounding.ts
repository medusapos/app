import type { OrderCreatePayload } from '@tallyui/core' with { 'resolution-mode': 'import' }
import type { Rejection } from './plan'

// WCPOS v2 cash gateway rounding_increment; the desk ruled on 29 Nov 2026 that the region must opt in.
export const CASH_ROUNDING_INCREMENTS: readonly string[] = ['0.05', '0.10', '0.25', '0.50', '1', '5', '10']

export function cashRoundingIncrementMinor(value: unknown, decimals: number): number | null {
  if (typeof value !== 'string' || !CASH_ROUNDING_INCREMENTS.includes(value)) return null
  const minor = Number(value) * 10 ** decimals
  return Number.isInteger(minor) && minor >= 2 ? minor : null
}

export function cashRoundingMinor(payload: { cashRoundings?: ReadonlyArray<{ minor: number }> }): number {
  return payload.cashRoundings?.reduce((sum, entry) => sum + entry.minor, 0) ?? 0
}

export function exactTotalMinor(payload: Pick<OrderCreatePayload, 'totalMinor' | 'cashRoundings'>): number {
  return payload.totalMinor - cashRoundingMinor(payload)
}

export function cashRoundingError(payload: OrderCreatePayload, increment: number | null): Rejection | null {
  if (increment === null) return { code: 'store_configuration', message: "the store's region offers no cash rounding" }
  const paymentIds = new Set(payload.payments.map(payment => payment.clientPaymentId))
  const seen = new Set<string>()
  for (const [index, { paymentId, minor }] of payload.cashRoundings!.entries()) {
    const path = `Invalid cashRoundings[${index}]`
    if (!paymentIds.has(paymentId)) return { code: 'cash_rounding_invalid', message: `${path}.paymentId: no matching payment` }
    if (seen.has(paymentId)) return { code: 'cash_rounding_invalid', message: `${path}.paymentId: repeated payment` }
    if (Math.abs(minor) >= increment) return { code: 'store_configuration',
      message: `${path}.minor: magnitude must be less than the region's increment of ${increment}` }
    seen.add(paymentId)
  }
  if (Math.abs(cashRoundingMinor(payload)) >= increment) return { code: 'store_configuration',
    message: `Invalid cashRoundings: sum magnitude must be less than the region's increment of ${increment}` }
  return exactTotalMinor(payload) < 0 ? { code: 'cash_rounding_invalid', message: 'Invalid cashRoundings: exact total is negative' } : null
}
