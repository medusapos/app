import { MathBN } from '@medusajs/framework/utils'
import { majorToMinor } from '../../tally-order-create/money'
import { roundCouponLines } from '../coupon-line-rounding'

describe('C6: coupon line rounding', () => {
  it.each([
    { name: 'one minor across three lines breaks ties in action order', amounts: ['.003333', '.003333', '.003333'], expected: [1, 0, 0] },
    { name: 'the largest remainder wins even below float precision', amounts: ['.005', '.0050000000000000001'], expected: [0, 1] },
    { name: 'a capped line passes its unit to the next remainder', amounts: ['.019', '.014'], caps: [1, 2], expected: [1, 2] },
    { name: 'S4: a cap below the floor passes a unit to another line', amounts: ['.021', '.010'], caps: [1, 2], expected: [1, 2] },
    { name: 'all zero stays zero', amounts: ['0', '0'], expected: [0, 0] },
  ])('$name', ({ amounts, caps, expected }) => {
    const result = roundCouponLines(amounts.map((amount, index) => ({ amount, capMinor: caps?.[index] ?? 100 })), 2)
    expect(result).toEqual(expected)
    expect(result.reduce((sum, minor) => sum + minor, 0)).toBe(majorToMinor(MathBN.sum(...amounts).toString(), 2))
  })

  it.each([['2.5', 0], ['1.004', 2], ['1.005', 2], ['0.0005', 3]] as const)(
    'a single line of %s at exponent %i matches majorToMinor', (amount, decimals) => {
      expect(roundCouponLines([{ amount, capMinor: 1000 }], decimals)).toEqual([majorToMinor(amount, decimals)])
    },
  )
})
