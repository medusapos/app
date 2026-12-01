// Records a parity matrix from @tallyui/pos 6.5.0 for the till's coupon arithmetic (#781 rung 9b):
// node record.mjs > matrix.json
// Seeded, deterministic cases: EUR, one tax mode per sale, 1-3 lines with quantities 1-3 and rates from RATES,
// optional percentage or fixed line discounts and an optional order discount, then one or two store-priced coupons
// with per-line amounts. Each case keeps the inputs the plugin knows at order time (unit price, quantity, rate,
// tax mode, the store's per-line coupon amounts), the till's gross discount per line (`grossDiscountMinor`, which
// the wire does not carry on tax-inclusive lines), and the envelope's lines and coupons as the till sent them.
const root = new URL('../../../../../../../apps/expo/node_modules/@tallyui/pos/dist/index.js', import.meta.url).href
const { createOrderBuilder, finalizeOrder, toOrderCreateEnvelope, couponPricingBasis } = await import(root)

const RATES = [190000, 250000, 70000, 77000, 210000, 50000, 0]
let seed = 781
const rand = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n }

function record(spec) {
  const b = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: spec.inclusive, getTaxRatePpm: () => 0 } })
  const ids = spec.lines.map((line, i) => b.addLine({ productId: `p${i}`, variantId: `VARIANT${i}`, name: `Item ${i}`,
    unitPrice: { amount: line.unitPriceMinor, currency: 'EUR' }, quantity: line.quantity, taxRates: [{ ratePpm: line.rate }] }))
  spec.lines.forEach((line, i) => { if (line.discount) b.applyLineDiscount(ids[i], line.discount) })
  if (spec.orderDiscount) b.applyOrderDiscount(spec.orderDiscount)
  const codes = spec.coupons.map(coupon => coupon.code)
  b.setCoupons(codes, { kind: 'store-priced', basis: couponPricingBasis(b.getSnapshot()),
    priced: new Map(spec.coupons.map(coupon => [coupon.code, { couponId: `PROMO-${coupon.code}`,
      lines: coupon.amounts.flatMap((amountMinor, i) => amountMinor > 0 ? [{ lineId: ids[i], amountMinor }] : []) }])) })
  const snapshot = b.getSnapshot()
  b.addPayment({ method: 'cash', amountMinor: snapshot.totalMinor })
  const order = finalizeOrder(b.getSnapshot(), { capabilities: { orderCreate: 9 } })
  const envelope = toOrderCreateEnvelope(order, 'dev', 1, { maxVersion: 9 })
  // finalizeOrder gives lines new ids; the wire's order is the builder's, so map by index.
  const wireId = envelope.payload.lines.map(line => line.clientLineId)
  return {
    name: spec.name, inclusive: spec.inclusive,
    lines: spec.lines.map((line, i) => ({ clientLineId: wireId[i], unitPriceMinor: line.unitPriceMinor, quantity: line.quantity,
      ratePpm: line.rate, grossDiscountMinor: order.lines[i].discountMinor })),
    // The store's per-line amounts in the order the till was given them (the till's fallback line is the first).
    priced: spec.coupons.map(coupon => ({ code: coupon.code, lines: coupon.amounts.flatMap((amountMinor, i) => amountMinor > 0 ? [{ lineId: wireId[i], amountMinor }] : []) })),
    version: envelope.version,
    wire: { lines: envelope.payload.lines.map(line => ({ clientLineId: line.clientLineId, discountMinor: line.discountMinor ?? 0 })),
      coupons: envelope.payload.coupons },
  }
}

const cases = []
for (let n = 0; n < 240; n++) {
  const inclusive = n % 4 !== 3
  const count = 1 + rand(3)
  const lines = Array.from({ length: count }, () => {
    const unitPriceMinor = 1 + rand(5000), quantity = 1 + rand(3), rate = RATES[rand(RATES.length)]
    const kind = rand(4)
    const discount = kind === 0 ? undefined : kind === 1 ? { type: 'percentage', value: 1 + rand(60) }
      : { type: 'fixed', value: 1 + rand(Math.max(1, Math.floor(unitPriceMinor * quantity / 2))) }
    return { unitPriceMinor, quantity, rate, ...(discount ? { discount } : {}) }
  })
  const orderDiscount = rand(5) === 0 ? { type: 'percentage', value: 1 + rand(20) } : undefined
  const coupons = Array.from({ length: rand(4) === 0 ? 2 : 1 }, (_, k) => ({ code: k ? 'd' : 'c',
    amounts: lines.map(line => rand(3) === 0 ? 0 : 1 + rand(Math.max(1, Math.floor(line.unitPriceMinor * line.quantity / 4)))) }))
  if (coupons.every(coupon => coupon.amounts.every(amount => amount === 0))) coupons[0].amounts[0] = 1
  cases.push(record({ name: `seeded-${n}`, inclusive, lines, ...(orderDiscount ? { orderDiscount } : {}), coupons }))
}
console.log(`[\n${cases.map(entry => JSON.stringify(entry)).join(",\n")}\n]`)
