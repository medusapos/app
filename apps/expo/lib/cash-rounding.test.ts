import { expect, it } from 'vitest';
import type { StoreSettings as PricingSettings } from '@tallyui/core';
import { cashRoundingFor, refundCashIncrementMinor, tillCashRounding } from './cash-rounding';
import type { StoreSettings } from './store-settings';

it.each([
  ['0.05', 5], ['0.10', 10], ['0.25', 25], ['0.50', 50], ['1', 100], ['5', 500], ['10', 1000],
])('EUR increment %s gives %i minor units', (increment, incrementMinor) => {
  expect(cashRoundingFor(increment, 'EUR')).toEqual({ incrementMinor, mode: 'nearest' });
});

it.each(['0.05', '0.10', '0.25', '0.50', '1'])('JPY rejects increment %s below two minor units', (increment) => {
  expect(cashRoundingFor(increment, 'JPY')).toBeNull();
});

it.each(['5', '10'])('JPY rounds to %s whole yen', (increment) => {
  expect(cashRoundingFor(increment, 'JPY')).toEqual({ incrementMinor: Number(increment), mode: 'nearest' });
});

it.each([undefined, '', '0.07', '0.1', '0.5', 0.05, null, {}])('rejects unlisted increment %j', (increment) => {
  expect(cashRoundingFor(increment, 'EUR')).toBeNull();
});

it.each([
  [undefined, '0.05', 'EUR', null],
  [{ orderCreate: 1 }, '0.05', 'EUR', null],
  [{ orderCreate: 1, cashRounding: false }, '0.05', 'EUR', null],
  [{ orderCreate: 1, cashRounding: true }, '0.05', 'EUR', { incrementMinor: 5, mode: 'nearest' }],
  [{ orderCreate: 1, cashRounding: true }, '0.07', 'EUR', null],
  [{ orderCreate: 1, cashRounding: true }, '1', 'JPY', null],
] as const)('till capabilities %j, increment %s %s give %j', (capabilities, increment, currency, expected) => {
  expect(tillCashRounding(capabilities, increment, currency)).toEqual(expected);
});

const tillSettings: StoreSettings = {
  storeName: 'Store', currency: 'eur', location: { id: 'sloc_1', name: 'Shop', countryCode: 'de' },
  regions: [{ id: 'reg_eu', name: 'Europe', cashRoundingIncrement: '0.05' }, { id: 'reg_off', name: 'Off', cashRoundingIncrement: '0.07' },
    { id: 'reg_none', name: 'None' }],
};
const tillPricing = (regionId: string, currency = 'EUR'): PricingSettings =>
  ({ currency, pricesIncludeTax: true, taxRatesPpm: { default: 190000 }, pricingContext: { region_id: regionId } });
const declared = { orderCreate: 1, cashRounding: true } as const;

it.each([
  ['the store declares cashRounding and the region rounds to 0.05', declared, tillSettings, tillPricing('reg_eu'), 'EUR', 5],
  ['the till currency matches the sale currency in another case', declared, tillSettings, tillPricing('reg_eu', 'EUR'), 'eur', 5],
  ['the capabilities are absent', undefined, tillSettings, tillPricing('reg_eu'), 'EUR', undefined],
  ['the store does not declare cashRounding', { orderCreate: 1, cashRounding: false }, tillSettings, tillPricing('reg_eu'), 'EUR', undefined],
  ['the region has no increment', declared, tillSettings, tillPricing('reg_none'), 'EUR', undefined],
  ['the region increment is off the list', declared, tillSettings, tillPricing('reg_off'), 'EUR', undefined],
  ['no region matches the till', declared, tillSettings, tillPricing('reg_other'), 'EUR', undefined],
  ['the till currency differs from the sale currency', declared, tillSettings, tillPricing('reg_eu'), 'USD', undefined],
  ['no settings are cached', declared, null, tillPricing('reg_eu'), 'EUR', undefined],
  ['no pricing is cached', declared, tillSettings, null, 'EUR', undefined],
] as const)('refund cash increment when %s', (_case, capabilities, settings, pricing, orderCurrency, expected) => {
  expect(refundCashIncrementMinor(capabilities, settings, pricing, orderCurrency)).toBe(expected);
});
