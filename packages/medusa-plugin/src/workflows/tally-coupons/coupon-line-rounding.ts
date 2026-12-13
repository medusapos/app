import { MathBN } from '@medusajs/framework/utils'
import { majorToMinor } from '../tally-order-create/money'

// Round the converted coupon total once. From each line's floor, award the remaining units
// one apiece by descending remainder, breaking ties in action order and skipping capped lines.
export function roundCouponLines(lines: { amount: string; netMinor: number }[], decimals: number): number[] {
  const total = lines.reduce((sum, line) => sum.plus(line.amount), MathBN.convert(0))
  const target = majorToMinor(total.toString(), decimals)
  const ranked = lines.map(({ amount, netMinor }, index) => {
    const exact = MathBN.convert(amount).shiftedBy(decimals)
    const remainder = exact.modulo(1)
    return { index, remainder, floor: Math.min(exact.minus(remainder).toNumber(), netMinor) }
  })
  const amounts = ranked.map(line => line.floor)
  let remaining = target - amounts.reduce((sum, amount) => sum + amount, 0)
  ranked.sort((left, right) => right.remainder.comparedTo(left.remainder)! || left.index - right.index)
  for (const { index } of ranked) {
    if (!remaining) break
    if (amounts[index] < lines[index].netMinor) {
      amounts[index]++
      remaining--
    }
  }
  return amounts
}
