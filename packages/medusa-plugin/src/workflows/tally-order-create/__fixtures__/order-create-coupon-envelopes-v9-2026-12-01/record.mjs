// Records @tallyui/pos 6.5.0 order.create version 9 envelopes (coupons[].lines, #781 rung 9):
// node record.mjs [nodiscount] [exclusive] [twolines] [discount=<minor>] [split=<a>,<b>] > <file>.json
// EUR at 19%; one line of 1190 gross (1000 net), 10% off unless nodiscount (discount=<minor> takes that fixed amount
// off instead); twolines adds a second line of 595 (500 net) without a discount. The store prices coupon "c" at 1.00
// on every line, in the line's own tax mode, or at split's amounts per line (#781 rung 9b: an uneven `across` split).
const root = new URL('../../../../../../../apps/expo/node_modules/@tallyui/pos/dist/index.js', import.meta.url).href
const { createOrderBuilder, finalizeOrder, toOrderCreateEnvelope, couponPricingBasis } = await import(root)

const args = process.argv.slice(2)
const discount = !args.includes('nodiscount'), exclusive = args.includes('exclusive')
const b = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: !exclusive, getTaxRatePpm: () => 190000 } })
const id = b.addLine({ productId: 'p', variantId: 'VARIANT', name: 'Item', unitPrice: { amount: exclusive ? 1000 : 1190, currency: 'EUR' } })
const ids = [id]
if (args.includes('twolines')) ids.push(b.addLine({ productId: 'q', variantId: 'VARIANT2', name: 'Other', unitPrice: { amount: exclusive ? 500 : 595, currency: 'EUR' } }))
const fixed = args.find(arg => arg.startsWith('discount='))?.slice(9)
const split = args.find(arg => arg.startsWith('split='))?.slice(6).split(',').map(Number)
if (discount) b.applyLineDiscount(id, fixed ? { type: 'fixed', value: Number(fixed) } : { type: 'percentage', value: 10 })
b.setCoupons(['c'], { kind: 'store-priced', basis: couponPricingBasis(b.getSnapshot()),
  priced: new Map([['c', { couponId: 'PROMO', lines: ids.map((lineId, i) => ({ lineId, amountMinor: split?.[i] ?? 100 })) }]]) })
b.addPayment({ method: 'cash', amountMinor: b.getSnapshot().totalMinor })
console.log(JSON.stringify(toOrderCreateEnvelope(finalizeOrder(b.getSnapshot(), { capabilities: { orderCreate: 9 } }), 'dev', 1, { maxVersion: 9 }), null, 2))
