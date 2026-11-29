import { CASH_ROUNDING_INCREMENTS, cashRoundingIncrementMinor, cashRoundingMinor, exactTotalMinor } from '../cash-rounding'

it('accepts exactly the seven WCPOS increments in EUR minor units', () => {
  expect(CASH_ROUNDING_INCREMENTS).toEqual(['0.05', '0.10', '0.25', '0.50', '1', '5', '10'])
  expect(CASH_ROUNDING_INCREMENTS.map(value => cashRoundingIncrementMinor(value, 2))).toEqual([5, 10, 25, 50, 100, 500, 1000])
})

it.each([undefined, '', '0.07', '0.1', '0.5', 0.05])('does not infer a region increment from %p', value => {
  expect(cashRoundingIncrementMinor(value, 2)).toBeNull()
})

it('requires at least two whole minor units in the sale currency', () => {
  expect(cashRoundingIncrementMinor('0.05', 0)).toBeNull()
  expect(cashRoundingIncrementMinor('1', 0)).toBeNull()
  expect(cashRoundingIncrementMinor('5', 0)).toBe(5)
  expect(cashRoundingIncrementMinor('0.05', 3)).toBe(50)
})

it.each([
  [undefined, 0, 1190], [[], 0, 1190], [[{ minor: -2 }], -2, 1192], [[{ minor: -1 }, { minor: 3 }], 2, 1188],
] as const)('subtracts the signed sum of %j from the till total', (cashRoundings, sum, exact) => {
  expect(cashRoundingMinor({ cashRoundings })).toBe(sum)
  expect(exactTotalMinor({ totalMinor: 1190, cashRoundings: cashRoundings?.map((entry, index) => ({ ...entry, paymentId: String(index) })) })).toBe(exact)
})
