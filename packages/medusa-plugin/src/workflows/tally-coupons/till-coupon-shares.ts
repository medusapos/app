const microsPerMinor = 1_000_000n

// Mirrors pos taxMicros, including its signed inclusive-tax rounding.
export function tillTaxMicros(amountMinor: number, ratePpm: number, inclusive: boolean): bigint {
  if (!Number.isSafeInteger(amountMinor) || !Number.isSafeInteger(ratePpm) || ratePpm < 0) {
    throw new RangeError('Amount must be a safe integer and rate a non-negative safe integer')
  }
  const tax = BigInt(amountMinor) * BigInt(ratePpm)
  if (!inclusive) return tax
  const denominator = microsPerMinor + BigInt(ratePpm)
  const sign = tax < 0n ? -1n : 1n
  return sign * ((sign * tax * microsPerMinor + denominator / 2n) / denominator)
}

// Mirrors pos roundMicrosToMinor using the default half-away-from-zero mode.
export function roundMicrosToMinor(micros: bigint): number {
  const sign = micros < 0n ? -1n : 1n
  const minor = Number(sign * ((sign * micros + microsPerMinor / 2n) / microsPerMinor))
  if (!Number.isSafeInteger(minor)) throw new RangeError('Rounded amount must be a safe integer')
  return minor
}

// Mirrors pos netDiscountMinor for a tax-inclusive, non-WooCommerce line.
export function tillNetDiscountMinor(grossMinor: number, grossDiscountMinor: number, ratePpm: number): number {
  if (grossDiscountMinor === 0) return 0
  return roundMicrosToMinor(BigInt(grossDiscountMinor) * microsPerMinor - tillTaxMicros(grossMinor, ratePpm, true)
    + tillTaxMicros(grossMinor - grossDiscountMinor, ratePpm, true))
}

// Two rounded taxes differ from the exact tax drop by at most one micro. With M = 1e6,
// |N - D*M/(M+r)| <= 0.500001. Scale back to gross units, then widen the floored
// centre +/- floored radius by one on each side to cover their fractional parts.
// Inverts pos netDiscountMinor by checking the widened window exactly.
export function grossDiscountCandidates(grossMinor: number, netDiscountMinor: number, ratePpm: number): number[] {
  if (netDiscountMinor <= 0) return []
  const denominator = microsPerMinor + BigInt(ratePpm)
  const centre = BigInt(netDiscountMinor) * denominator / microsPerMinor
  const radius = 500_001n * denominator / (microsPerMinor * microsPerMinor)
  const first = Math.max(1, Number(centre - radius - 1n))
  const last = Math.min(grossMinor, Number(centre + radius + 1n))
  const candidates: number[] = []
  for (let discount = first; discount <= last; discount++) {
    if (tillNetDiscountMinor(grossMinor, discount, ratePpm) === netDiscountMinor) candidates.push(discount)
  }
  return candidates
}

function apportion(weights: bigint[], totalMinor: number, fallbackIndex: number): number[] {
  if (!Number.isSafeInteger(totalMinor) || totalMinor < 0) throw new RangeError('Total must be a safe integer >= 0')
  if (totalMinor === 0) return weights.map(() => 0)
  const positive = weights.map(weight => weight < 0n ? 0n : weight)
  const sum = positive.reduce((total, weight) => total + weight, 0n)
  if (sum === 0n) return weights.map((_, index) => index === fallbackIndex ? totalMinor : 0)
  const products = positive.map(weight => weight * BigInt(totalMinor))
  const shares = products.map(product => Number(product / sum))
  const ranked = products.map((product, index) => ({ index, remainder: product % sum }))
    .sort((left, right) => left.remainder === right.remainder ? left.index - right.index : left.remainder > right.remainder ? -1 : 1)
  const leftover = totalMinor - shares.reduce((total, share) => total + share, 0)
  for (let rank = 0; rank < leftover; rank++) shares[ranked[rank].index]++
  return shares
}

type PricedLine = { lineId: string; amountMinor: number }

// Mirrors the pos coupon block's recalculateLine, exTaxMicros and apportionLargestRemainders.
export function tillCouponShares(input: {
  lines: Array<{ lineId: string; baseMinor: number; ratePpm: number; taxInclusive: boolean }>
  earlier: PricedLine[][]; priced: PricedLine[]; discountMinor: number; discountTaxMinor: number
}): Array<{ clientLineId: string; discountMinor: number; discountTaxMinor: number }> {
  const { lines, earlier, priced, discountMinor, discountTaxMinor } = input
  const fallbackId = priced.find(entry => lines.some(line => line.lineId === entry.lineId))?.lineId
  const fallbackIndex = lines.findIndex(line => line.lineId === fallbackId)
  if (fallbackIndex === -1) return []
  const previous = earlier.flat()
  const weights = lines.map(({ lineId, baseMinor, ratePpm, taxInclusive }) => {
    const taken = (entries: PricedLine[], initial: number) => entries.reduce((total, entry) =>
      entry.lineId === lineId ? total + entry.amountMinor : total, initial)
    const remaining = (amount: number) => baseMinor - Math.max(0, Math.min(amount, baseMinor))
    const prior = taken(previous, 0)
    const before = remaining(prior), after = remaining(taken(priced, prior))
    const tax = tillTaxMicros(before, ratePpm, taxInclusive) - tillTaxMicros(after, ratePpm, taxInclusive)
    return { tax, exTax: BigInt(before - after) * microsPerMinor - (taxInclusive ? tax : 0n) }
  })
  const discounts = apportion(weights.map(weight => weight.exTax), discountMinor, fallbackIndex)
  const taxes = apportion(weights.map(weight => weight.tax), discountTaxMinor, fallbackIndex)
  return lines.flatMap(({ lineId }, index) => discounts[index] || taxes[index]
    ? [{ clientLineId: lineId, discountMinor: discounts[index], discountTaxMinor: taxes[index] }] : [])
}
