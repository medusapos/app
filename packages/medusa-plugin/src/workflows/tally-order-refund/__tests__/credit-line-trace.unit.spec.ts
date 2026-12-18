import { refundCreditLineAmount } from '../credit-line-trace'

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
