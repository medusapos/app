import assert from 'node:assert/strict'
import matrix from '../__fixtures__/till-coupon-shares-2026-12-01/matrix.json'
import { grossDiscountCandidates, roundMicrosToMinor, tillCouponShares, tillNetDiscountMinor, tillTaxMicros } from '../till-coupon-shares'

it.each([50000, 70000, 77000, 190000, 200000, 210000, 250000])('bounds tax rounding and recovers every gross discount at %i ppm', rate => {
  const numerator = rate * 1_000_000, denominator = 1_000_000 + rate
  let divisor = numerator, remainder = denominator
  while (remainder) [divisor, remainder] = [remainder, divisor % remainder]
  const period = denominator / divisor, scaledTax = BigInt(numerator / divisor), bound = BigInt(period)

  // Shifting by a period adds an integer tax in micros, leaving the rounding error unchanged.
  // These residue pairs prove the bound for the listed rates over all G, not just a sample.
  for (let gross = period; gross < 2 * period; gross++) {
    const taxBefore = tillTaxMicros(gross, rate, true)
    for (let discount = 1; discount <= period; discount++) {
      const drop = taxBefore - tillTaxMicros(gross - discount, rate, true)
      const error = bound * drop - BigInt(discount) * scaledTax
      assert.ok(-bound <= error && error <= bound)
      const net = tillNetDiscountMinor(gross, discount, rate)
      const candidates = grossDiscountCandidates(gross, net, rate)
      assert.ok(candidates.includes(discount))
      assert.ok(candidates.length <= 3)
      for (const candidate of candidates) assert.equal(tillNetDiscountMinor(gross, candidate, rate), net)
    }
  }
})

it('rounds inclusive tax to the nearest micro symmetrically for negative amounts', () => {
  expect(tillTaxMicros(1, 200_000, true)).toBe(166_667n) // 1_000_000 / 6 = 166_666 + 4/6, rounds up
  expect(tillTaxMicros(2, 200_000, true)).toBe(333_333n) // 2_000_000 / 6 = 333_333 + 2/6, rounds down
  expect(tillTaxMicros(-1, 200_000, true)).toBe(-166_667n) // -1_000_000 / 6 = -(166_666 + 4/6), rounds away from zero
})

it('recovers both gross discounts for a net of 3 at 19%', () => {
  expect(tillNetDiscountMinor(1190, 3, 190000)).toBe(3)
  expect(tillNetDiscountMinor(1190, 4, 190000)).toBe(3)
  expect(grossDiscountCandidates(1190, 3, 190000)).toEqual([3, 4])
})

it('rounds half micros-per-minor away from zero and excludes impossible discounts', () => {
  expect(roundMicrosToMinor(500_000n)).toBe(1)
  expect(roundMicrosToMinor(-500_000n)).toBe(-1)
  expect(tillNetDiscountMinor(2, 0, 190000)).toBe(0)
  for (const net of [-1, 0, 3]) expect(grossDiscountCandidates(2, net, 190000)).toEqual([])
})

it('matches the line discounts and coupon shares recorded from @tallyui/pos 6.5.0', () => {
  let casesChecked = 0, couponsChecked = 0
  for (const sale of matrix) {
    const lines = sale.lines.map(line => {
      const gross = line.unitPriceMinor * line.quantity
      if (line.grossDiscountMinor > 0) {
        const net = sale.wire.lines.find(wire => wire.clientLineId === line.clientLineId)!.discountMinor
        if (sale.inclusive) {
          expect(tillNetDiscountMinor(gross, line.grossDiscountMinor, line.ratePpm)).toBe(net)
          expect(grossDiscountCandidates(gross, net, line.ratePpm)).toContain(line.grossDiscountMinor)
        } else {
          expect(net).toBe(line.grossDiscountMinor)
        }
      }
      return { lineId: line.clientLineId, baseMinor: gross - line.grossDiscountMinor, ratePpm: line.ratePpm, taxInclusive: sale.inclusive }
    })
    sale.wire.coupons.forEach((coupon, index) => {
      const shares = tillCouponShares({ lines, earlier: sale.priced.slice(0, index).map(entry => entry.lines),
        priced: sale.priced[index].lines, discountMinor: coupon.discountMinor, discountTaxMinor: coupon.discountTaxMinor })
      expect(shares).toStrictEqual(coupon.lines)
      couponsChecked++
    })
    casesChecked++
  }
  expect(casesChecked).toBe(240)
  expect(couponsChecked).toBe(300)
})

const lines = ['first', 'second'].map(lineId => ({ lineId, baseMinor: 50, ratePpm: 100000, taxInclusive: false }))
const priced = [{ lineId: 'second', amountMinor: 30 }, { lineId: 'first', amountMinor: 50 }]

it('uses the first priced entry, not sale order, when all weights are zero', () => {
  const earlier = [lines.map(({ lineId, baseMinor }) => ({ lineId, amountMinor: baseMinor }))]
  expect(tillCouponShares({ lines, earlier, priced, discountMinor: 7, discountTaxMinor: 1 })).toEqual([
    { clientLineId: 'second', discountMinor: 7, discountTaxMinor: 1 },
  ])
})

it('drops all shares when both totals are zero', () => {
  expect(tillCouponShares({ lines, earlier: [], priced, discountMinor: 0, discountTaxMinor: 0 })).toEqual([])
})

it('caps a priced entry at the remaining base before computing either weight', () => {
  const earlier = [[{ lineId: 'first', amountMinor: 40 }]]
  expect(tillCouponShares({ lines, earlier, priced, discountMinor: 40, discountTaxMinor: 4 })).toEqual([
    { clientLineId: 'first', discountMinor: 10, discountTaxMinor: 1 },
    { clientLineId: 'second', discountMinor: 30, discountTaxMinor: 3 },
  ])
})
