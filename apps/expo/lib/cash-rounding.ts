import { minorUnitDigits, type PaymentRounding, type ServerCapabilities } from '@tallyui/core';

// Must equal the list in packages/medusa-plugin/src/workflows/tally-order-create/cash-rounding.ts.
export const CASH_ROUNDING_INCREMENTS: readonly string[] = ['0.05', '0.10', '0.25', '0.50', '1', '5', '10'];

export function cashRoundingFor(increment: unknown, currency: string): PaymentRounding {
  if (typeof increment !== 'string' || !CASH_ROUNDING_INCREMENTS.includes(increment)) return null;
  const incrementMinor = Number(increment) * 10 ** minorUnitDigits(currency);
  return Number.isInteger(incrementMinor) && incrementMinor >= 2 ? { incrementMinor, mode: 'nearest' } : null;
}

// Offer rounding only when the store declares cashRounding, since older plugins refuse cashRoundings.
export function tillCashRounding(capabilities: ServerCapabilities | undefined, increment: unknown, currency: string): PaymentRounding {
  return capabilities?.cashRounding === true ? cashRoundingFor(increment, currency) : null;
}
