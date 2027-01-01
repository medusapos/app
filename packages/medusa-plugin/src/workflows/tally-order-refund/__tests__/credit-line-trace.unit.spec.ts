import { refundCreditLineAmount, smallCreditMinor } from '../credit-line-trace'

it.each<[string, number, string]>([
  ['0', 2, '0'],
  ['0.01', 2, '1'],
  ['0.0079', 2, '0.79'],
  ['0.010001', 2, '0'],
  ['0.02', 2, '0'],
  ['5', 2, '0'],
  ['-0.01', 2, '-1'],
  ['-0.02', 2, '0'],
  ['0.01', 0, '0.01'],
  ['1', 0, '0'],
  ['2', 0, '0'],
  ['0.001', 3, '1'],
  ['0.002', 3, '2'],
  ['0.01', 3, '10'],
  ['0.011', 3, '0'],
  ['-0.01', 3, '-10'],
  ['-0.011', 3, '0'],
])('Q53: smallCreditMinor(%s, %s) returns %s', (creditMajor, decimals, expected) => {
  expect(smallCreditMinor(creditMajor, decimals).toString()).toBe(expected)
})

it.each([
  [2, 2, '2'],
  [1, 5, '1'],
  [0, 4, '0'],
  [-1, 3, '0'],
  ['3.9627', '5.15', '3.9627'],
  [3, 1, '1'],
])('refundCreditLineAmount(%s, %s) returns %s', (pdAfter, amount, expected) => {
  expect(refundCreditLineAmount(pdAfter, amount).toString()).toBe(expected)
})
