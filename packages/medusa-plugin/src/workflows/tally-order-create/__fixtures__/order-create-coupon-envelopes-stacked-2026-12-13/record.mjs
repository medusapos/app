const root = new URL('../../../../../../../apps/expo/node_modules/@tallyui/pos/dist/index.js', import.meta.url).href
const { createOrderBuilder, finalizeOrder, toOrderCreateEnvelope, couponPricingBasis } = await import(root)

const inclusive = process.argv[2] === 'inclusive'
const b = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: inclusive, getTaxRatePpm: () => 190000 } })
const lineIds = Array.from({ length: inclusive ? 1 : 3 }, () => b.addLine({
  productId: 'p', variantId: 'VARIANT', name: 'Item', separate: true, quantity: inclusive ? 1 : 10,
  unitPrice: { amount: inclusive ? 1190 : 1000, currency: 'EUR' },
}))
b.setCoupons(['a', 'b'], { kind: 'store-priced', basis: couponPricingBasis(b.getSnapshot()), priced: new Map([
  ['a', { couponId: 'PROMO-a', lines: lineIds.map((lineId, index) => ({ lineId, amountMinor: inclusive ? 100 : [6667, 6667, 6666][index] })) }],
  ['b', { couponId: 'PROMO-b', lines: lineIds.map((lineId, index) => ({ lineId, amountMinor: inclusive ? 119 : [3333, 3333, 3334][index] })) }],
]) })
b.addPayment({ method: 'cash', amountMinor: b.getSnapshot().totalMinor })
console.log(JSON.stringify(toOrderCreateEnvelope(finalizeOrder(b.getSnapshot(), { capabilities: { orderCreate: 12 } }), 'dev', 1, { maxVersion: 12 }), null, 2))
