import type { OrderCreateCoupon, OrderCreatePayload } from '@tallyui/core' with { 'resolution-mode': 'import' }
import inclusive from '../../tally-order-create/__fixtures__/order-create-coupon-envelopes-2026-11-12/inclusive-coupon.json'
import repro from '../../tally-order-create/__fixtures__/order-create-coupon-envelopes-2026-11-12/inclusive-line-discount-coupon.json'
import v9Repro from '../../tally-order-create/__fixtures__/order-create-coupon-envelopes-v9-2026-12-01/inclusive-line-discount-coupon.json'
import ambiguous from '../../tally-order-create/__fixtures__/order-create-coupon-envelopes-v9-2026-12-01/inclusive-ambiguous-discount-coupon.json'
import type { MedusaContainer } from '@medusajs/framework/types'
import { buildCouponContext, withLineNets, type CouponContext } from '../coupon-context'
import type { CouponPriced, CouponPricing } from '../price-coupons'
import { chooseCouponWrites, couponAmountError, couponBaseAttempts, orderCouponSale, type OrderCouponError } from '../order-coupons'

it('refuses the 3.19.0 repro, a coupon beside a tax-inclusive line discount (990 vs 971)', () => {
  expect(orderCouponSale(repro.payload as OrderCreatePayload, repro.version)).toEqual({ ok: false, error: {
    code: 'coupon_invalid', message: "This coupon can't be combined with a discount on a tax-inclusive item yet.",
    data: { couponCode: 'c', storeCode: 'not_applicable' },
  } })
})

it('row 7: keeps the guard when the inclusive discounted sale is sent as v8', () => {
  expect(orderCouponSale(v9Repro.payload as OrderCreatePayload, 8)).toEqual({ ok: false, error: {
    code: 'coupon_invalid', message: "This coupon can't be combined with a discount on a tax-inclusive item yet.",
    data: { couponCode: 'c', storeCode: 'not_applicable' },
  } })
  expect(basesFor(v9Repro.payload as OrderCreatePayload)).toEqual({ ok: true, bases: [[1071]] })
})

it('builds the sale from the 3.19.0 inclusive coupon envelope', () => {
  expect(orderCouponSale(inclusive.payload as OrderCreatePayload, inclusive.version)).toEqual({ ok: true, sale: {
    currency: 'EUR', lines: [{ lineId: inclusive.payload.lines[0].clientLineId,
      variantId: 'VARIANT', quantity: 1, taxInclusive: true, netMinor: 1190 }],
  } })
})

it("nets an exclusive line's discount and carries the location and customer", () => {
  const payload = structuredClone(inclusive.payload) as OrderCreatePayload
  Object.assign(payload, { pricesIncludeTax: false, locationId: 'sloc_1', customer: { customerId: 'cus_1' } })
  Object.assign(payload.lines[0], { unitPriceMinor: 500, quantity: 2, discountMinor: 100 })
  payload.lines.push({ clientLineId: 'custom-1', custom: { name: 'Gift wrap', taxStatus: 'taxable' }, quantity: 1, unitPriceMinor: 300 })
  expect(orderCouponSale(payload, inclusive.version)).toEqual({ ok: true, sale: {
    currency: 'EUR', locationId: 'sloc_1', customerId: 'cus_1', lines: [
      { lineId: payload.lines[0].clientLineId, variantId: 'VARIANT', quantity: 2, taxInclusive: false, netMinor: 900 },
      { lineId: 'custom-1', quantity: 1, taxInclusive: false, netMinor: 300 },
    ],
  } })
})

it('leaves an exclusive discounted line beside a coupon alone in an inclusive order', () => {
  const payload = structuredClone(repro.payload) as OrderCreatePayload
  payload.lines[0].taxInclusive = false
  expect(orderCouponSale(payload, repro.version)).toEqual({ ok: true, sale: {
    currency: 'EUR', lines: [{ lineId: payload.lines[0].clientLineId,
      variantId: 'VARIANT', quantity: 1, taxInclusive: false, netMinor: 1190 - 84 }],
  } })
})

it('refuses an inclusive discounted line beside a coupon in an exclusive order', () => {
  const payload = structuredClone(repro.payload) as OrderCreatePayload
  payload.pricesIncludeTax = false
  payload.lines[0].taxInclusive = true
  expect(orderCouponSale(payload, repro.version)).toEqual({ ok: false, error: {
    code: 'coupon_invalid', message: "This coupon can't be combined with a discount on a tax-inclusive item yet.",
    data: { couponCode: 'c', storeCode: 'not_applicable' },
  } })
})

it("row 15: couponAmountError compares in the lines' own mode and refuses mixed modes", () => {
  const line = { lineId: 'line-1', quantity: 1, taxInclusive: true, netMinor: 1190, taxRatePpm: 190000 }
  const exclusive = { ...line, taxInclusive: false }
  const coupon: OrderCreateCoupon = { code: 'c', couponId: 'PROMO', discountMinor: 84, discountTaxMinor: 16 }
  const netCoupon = { ...coupon, discountMinor: 100, discountTaxMinor: 19 }
  const pricing: CouponPriced = { code: 'c', ok: true, couponId: 'PROMO', promotionCode: 'c',
    lines: [{ lineId: 'line-1', amountMinor: 100 }], actions: [] }
  const changed = { ...pricing, lines: [{ lineId: 'line-1', amountMinor: 119 }] }
  const mismatch: OrderCouponError = { code: 'coupon_invalid', message: "This coupon's amount has changed since it was applied.",
    data: { couponCode: 'c', storeCode: 'amount_mismatch' } }
  const cases: Array<{ coupon: OrderCreateCoupon; pricing: CouponPricing; lines: CouponContext['lines']; error: OrderCouponError | null }> = [
    { coupon, pricing, lines: [line], error: null },
    { coupon, pricing: changed, lines: [line], error: mismatch },
    { coupon: netCoupon, pricing, lines: [exclusive], error: null },
    { coupon: netCoupon, pricing: changed, lines: [exclusive], error: mismatch },
    { coupon, pricing: { ...pricing, couponId: 'promo_other' }, lines: [line], error: {
      code: 'coupon_invalid', message: "This coupon code isn't known to the store.",
      data: { couponCode: 'c', storeCode: 'not_found' },
    } },
    { coupon, pricing: { ...pricing, lines: [...pricing.lines, { lineId: 'line-2', amountMinor: 1 }] },
      lines: [line, { ...exclusive, lineId: 'line-2' }], error: {
        code: 'coupon_invalid', message: "This coupon can't be used at the till yet",
        data: { couponCode: 'c', storeCode: 'not_applicable' },
      } },
    { coupon, pricing: { code: 'c', ok: false, storeCode: 'limit_reached', message: 'This coupon has been used up.' },
      lines: [line], error: { code: 'coupon_invalid', message: 'This coupon has been used up.',
        data: { couponCode: 'c', storeCode: 'limit_reached' } } },
  ]
  for (const test of cases) expect(couponAmountError(test.coupon, test.pricing, test.lines)).toEqual(test.error)
})

it('row 8: exclusive discounted lines have known bases; moving one tax minor names the first line', () => {
  const lines = ['line-1', 'line-2'].map(lineId => ({ lineId, quantity: 1, taxInclusive: false, netMinor: 900, taxRatePpm: 190000 }))
  const payload = { ...v9Repro.payload, lines: lines.map(line => ({ ...v9Repro.payload.lines[0], clientLineId: line.lineId,
    unitPriceMinor: 1000, discountMinor: 100, taxInclusive: false })) } as OrderCreatePayload
  expect(basesFor(payload)).toEqual({ ok: true, bases: [[900, 900]] })
  const shares = lines.map(line => ({ clientLineId: line.lineId, discountMinor: 100, discountTaxMinor: 19 }))
  const coupon = { code: 'c', couponId: 'PROMO', discountMinor: 200, discountTaxMinor: 38, lines: shares }
  const pricing: CouponPriced = { code: 'c', ok: true, couponId: 'PROMO', promotionCode: 'c', actions: [],
    lines: lines.map(line => ({ lineId: line.lineId, amountMinor: 100 })) }
  const moved = [{ ...shares[0], discountMinor: 101 }, { ...shares[1], discountMinor: 99 }]
  const mismatch = { code: 'coupon_invalid', message: "This coupon's amount has changed since it was applied.",
    data: { couponCode: 'c', storeCode: 'amount_mismatch', clientLineId: 'line-1' } }
  expect(couponAmountError(coupon, pricing, lines)).toBeNull()
  const taxMoved = [{ ...shares[0], discountTaxMinor: 18 }, { ...shares[1], discountTaxMinor: 20 }]
  expect(couponAmountError({ ...coupon, lines: taxMoved }, pricing, lines)).toEqual(mismatch)
  expect(couponAmountError({ ...coupon, lines: [...shares].reverse() }, pricing, lines)).toEqual(mismatch)
  expect(couponAmountError({ ...coupon, lines: moved }, pricing, lines)).toEqual(mismatch)
  expect(couponAmountError({ ...coupon, lines: [{ ...shares[0], discountMinor: 200, discountTaxMinor: 38 }] }, pricing, lines)).toEqual(mismatch)
  const gross = { ...pricing, lines: lines.map(line => ({ lineId: line.lineId, amountMinor: 119 })) }
  expect(couponAmountError({ ...coupon, lines: moved }, gross, lines.map(line => ({ ...line, taxInclusive: true })))).toEqual(mismatch)
})

function basesFor(payload: OrderCreatePayload) {
  const result = orderCouponSale(payload, 9)
  if (!result.ok) throw new Error(result.error.message)
  return couponBaseAttempts(payload, result.sale.lines.map(line => ({ ...line, taxRatePpm: 190000 })))
}

const payload = ambiguous.payload as OrderCreatePayload, coupons = payload.coupons!
const lineId = payload.lines[0].clientLineId
const lines = [{ lineId, quantity: 1, netMinor: 1190, taxInclusive: true, taxRatePpm: 190000 }]
const pricing: CouponPriced = { ok: true, code: 'c', couponId: 'PROMO', promotionCode: 'c',
  lines: [{ lineId, amountMinor: 100 }], actions: [{ action: 'addItemAdjustment', item_id: lineId, code: 'c', amount: 1 }] }
const accepted = { ok: true, writes: [{ couponCode: 'c', promotionId: 'PROMO', promotionCode: 'c',
  lines: [{ lineId, amountMinor: 100, taxInclusive: true }], actions: [{ ...pricing.actions[0], amount: '1' }] }] }
const mismatch = { ok: false, error: { code: 'coupon_invalid', message: "This coupon's amount has changed since it was applied.",
  data: { couponCode: 'c', storeCode: 'amount_mismatch', clientLineId: lineId } } }
const refused: CouponPricing = { ok: false, code: 'c', storeCode: 'not_active', message: "This coupon isn't active right now." }

function choose(first: CouponPricing, second: CouponPricing) {
  return chooseCouponWrites(coupons, lines, [{ bases: [1187], pricings: [first] }, { bases: [1186], pricings: [second] }])
}

it('row 9: an unreachable inclusive net discount names the line', () => {
  expect(basesFor({ ...payload, lines: [{ ...payload.lines[0], discountMinor: 1100 }] })).toEqual(mismatch)
})

it('row 10: five ambiguous lines exceed 16 attempts and name the first ambiguous line', () => {
  const ambiguousLines = Array.from({ length: 5 }, (_, index) => ({ ...payload.lines[0], clientLineId: `amb-${index}` }))
  expect(basesFor({ ...payload, lines: ambiguousLines.slice(0, 2) })).toEqual({ ok: true,
    bases: [[1187, 1187], [1187, 1186], [1186, 1187], [1186, 1186]] })
  const atCap = basesFor({ ...payload, lines: ambiguousLines.slice(0, 4) })
  expect(atCap.ok && atCap.bases.length).toBe(16)
  expect(basesFor({ ...payload, lines: [{ ...payload.lines[0], discountMinor: 0 }, ...ambiguousLines] })).toEqual({ ok: false, error: {
    code: 'coupon_invalid', message: "This coupon can't be combined with discounts on this many tax-inclusive items yet.",
    data: { couponCode: 'c', storeCode: 'not_applicable', clientLineId: 'amb-0' },
  } })
})

it('row 11: two matching bases with different action amounts refuse the ambiguous line', () => {
  expect(choose(pricing, { ...pricing, actions: [{ ...pricing.actions[0], amount: '0.99' }] })).toEqual(mismatch)
})

it('row 12: two matches with identical writes return the first writes', () => {
  expect(choose(pricing, { ...pricing, actions: [{ ...pricing.actions[0], amount: '1.00' }] })).toEqual(accepted)
})

it('row 13: a second matching attempt succeeds after a pricing refusal', () => {
  expect(choose(refused, pricing)).toEqual(accepted)
})

it('row 14: when neither matches, return the first refusal', () => {
  const wrongTotal = { ...pricing, lines: [{ lineId, amountMinor: 99 }] }
  expect(choose(wrongTotal, refused)).toEqual(mismatch)
  expect(choose(refused, wrongTotal)).toEqual({ ok: false, error: { code: 'coupon_invalid', message: refused.message,
    data: { couponCode: 'c', storeCode: refused.storeCode } } })
})

it('row 16: the second coupon shares use the base remaining after the first coupon', () => {
  const lines = ['first', 'second'].map(lineId => ({ lineId, taxInclusive: false, quantity: 1, netMinor: 50, taxRatePpm: 100000 }))
  const coupons = lines.map(({ lineId }) => ({ code: lineId, couponId: lineId, discountMinor: 50, discountTaxMinor: 5,
    lines: [{ clientLineId: lineId, discountMinor: 50, discountTaxMinor: 5 }] }))
  const pricings = coupons.map((coupon, index) => ({ ...pricing, code: coupon.code, couponId: coupon.couponId, actions: [],
    lines: index ? [{ lineId: 'first', amountMinor: 20 }, { lineId: 'second', amountMinor: 30 }] : [{ lineId: 'first', amountMinor: 50 }] }))
  expect(chooseCouponWrites(coupons, lines, [{ bases: [50, 50], pricings }]).ok).toBe(true)
  expect(couponAmountError(coupons[1], pricings[1], lines)?.data).toEqual({ couponCode: 'second', storeCode: 'amount_mismatch', clientLineId: 'first' })
})

it('withLineNets reproduces buildCouponContext subtotals and original totals at 19% without changing the source', () => {
  const context: CouponContext = { currency: 'eur', decimals: 2, lines: [lines[0], { ...lines[0], lineId: 'exclusive', taxInclusive: false }],
    compute: { currency_code: 'eur', items: [lineId, 'exclusive'].map(id => ({ id, quantity: 1, subtotal: 0, original_total: 0,
      is_discountable: true, adjustments: [] })) } }
  const updated = withLineNets(context, new Map([[lineId, 1071], ['exclusive', 900]]))
  expect(updated.lines.map(line => line.netMinor)).toEqual([1071, 900])
  expect(updated.compute.items!.map(item => [String(item.subtotal), String(item.original_total)])).toEqual([['9', '10.71'], ['9.00', '10.71']])
  expect(context.lines.map(line => line.netMinor)).toEqual([1190, 1190])
  expect(context.compute.items!.map(item => [item.subtotal, item.original_total])).toEqual([[0, 0], [0, 0]])
})

it('withLineNets on a built context equals buildCouponContext built on the new nets', async () => {
  const container = { resolve: () => ({ graph: async () => ({ data: [] }) }) } as unknown as MedusaContainer
  const sale = (inclusiveNet: number, exclusiveNet: number) => ({ currency: 'EUR', lines: [
    { lineId, quantity: 1, taxInclusive: true, netMinor: inclusiveNet, taxRatePpm: 190000 },
    { lineId: 'exclusive', quantity: 2, taxInclusive: false, netMinor: exclusiveNet, taxRatePpm: 190000 }] })
  const built = await buildCouponContext(container, {}, sale(1190, 1000))
  expect(withLineNets(built, new Map([[lineId, 1071], ['exclusive', 900]]))).toEqual(await buildCouponContext(container, {}, sale(1071, 900)))
  expect(withLineNets(built, new Map([[lineId, 1071]]))).toEqual(await buildCouponContext(container, {}, sale(1071, 1000)))
})

it('refuses repeated, one-sided or reordered v9 shares as amount_mismatch without throwing', () => {
  const two = [lines[0], { ...lines[0], lineId: 'other' }]
  const priced: CouponPriced = { ...pricing, lines: [{ lineId, amountMinor: 50 }, { lineId: 'other', amountMinor: 50 }] }
  const coupon = { ...coupons[0], discountMinor: 84, discountTaxMinor: 16, lines: [
    { clientLineId: lineId, discountMinor: 42, discountTaxMinor: 8 }, { clientLineId: 'other', discountMinor: 42, discountTaxMinor: 8 }] }
  expect(couponAmountError(coupon, priced, two)).toBeNull()
  const named = (clientLineId?: string) => ({ ...mismatch.error, data: { couponCode: 'c', storeCode: 'amount_mismatch',
    ...(clientLineId ? { clientLineId } : {}) } })
  const [first, second] = coupon.lines
  expect(couponAmountError({ ...coupon, lines: [first, first, second] }, priced, two)).toEqual(named(lineId))
  expect(couponAmountError({ ...coupon, lines: [first, second, second] }, priced, two)).toEqual(named('other'))
  expect(couponAmountError({ ...coupon, lines: [second, first] }, priced, two)).toEqual(named(lineId))
  expect(couponAmountError({ ...coupon, lines: [first, second, { ...first, clientLineId: 'unknown' }] }, priced, two)).toEqual(named())
  expect(couponAmountError({ ...coupon, lines: [{ ...first, clientLineId: 'unknown' }, second] }, priced, two)).toEqual(named(lineId))
})

it('refuses a non-zero v9 coupon the store priced on no line as amount_mismatch without throwing', () => {
  const none: CouponPriced = { ...pricing, lines: [] }
  expect(couponAmountError({ ...coupons[0], lines: [] }, none, lines)).toEqual({ ...mismatch.error,
    data: { couponCode: 'c', storeCode: 'amount_mismatch' } })
  expect(couponAmountError({ ...coupons[0], discountMinor: 0, discountTaxMinor: 0, lines: [] }, none, lines)).toBeNull()
  expect(chooseCouponWrites(coupons, lines, [{ bases: [1187], pricings: [pricing] },
    { bases: [1187], pricings: [{ ...pricing, actions: [] }] }])).toEqual({ ok: false, error: { ...mismatch.error,
    data: { couponCode: 'c', storeCode: 'amount_mismatch' } } })
})
