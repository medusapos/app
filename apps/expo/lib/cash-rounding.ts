import { minorUnitDigits, type PaymentRounding, type ServerCapabilities, type StoreSettings as PricingSettings } from '@tallyui/core';
import type { StoreSettings } from './store-settings';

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

// The refund form's cash step (#769): the increment of this till's region, since the cash is handed over here now.
export function refundCashIncrementMinor(
  capabilities: ServerCapabilities | undefined,
  settings: StoreSettings | null,
  pricing: PricingSettings | null,
  orderCurrency: string,
): number | undefined {
  if (!settings || !pricing || pricing.currency.toLowerCase() !== orderCurrency.toLowerCase()) return undefined;
  const region = settings.regions?.find((entry) => entry.id === pricing.pricingContext?.region_id);
  return tillCashRounding(capabilities, region?.cashRoundingIncrement, pricing.currency)?.incrementMinor;
}
