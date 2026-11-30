import { expect, it } from 'vitest';
import { cashRoundingFor, tillCashRounding } from './cash-rounding';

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
