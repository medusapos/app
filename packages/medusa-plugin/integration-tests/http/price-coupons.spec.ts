import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { AddItemAdjustmentAction, IPromotionModuleService, MedusaContainer } from '@medusajs/framework/types'
import { MathBN, Modules } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import { buildCouponContext, type CouponSale } from '../../src/workflows/tally-coupons/coupon-context'
import { priceCoupons } from '../../src/workflows/tally-coupons/price-coupons'
import { seed } from './seed'

jest.setTimeout(180000)

medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app'),
  testSuite: ({ getContainer }) => {
    let container: MedusaContainer
    let promotions: IPromotionModuleService
    let data: Awaited<ReturnType<typeof seed>>
    let sale: CouponSale
    beforeAll(async () => {
      container = getContainer()
      promotions = container.resolve(Modules.PROMOTION)
      data = await seed(container)
    })
    beforeEach(() => {
      sale = { currency: 'EUR', lines: [{
        lineId: 'line-a', variantId: data.variantA, quantity: 1,
        taxInclusive: false, netMinor: 1000, taxRatePpm: 190000,
      }] }
    })

    it('prices a fixed coupon on an exclusive line and matches the stored code case-insensitively', async () => {
      const promotion = await promotions.createPromotions({
        code: 'COUPON-FIXED', type: 'standard', status: 'active', is_tax_inclusive: false,
        application_method: { type: 'fixed', target_type: 'items', allocation: 'across', value: 1, currency_code: 'eur' },
      })
      const context = await buildCouponContext(container, {}, sale)
      const actions = await promotions.computeActions(['COUPON-FIXED'], context.compute, { prevent_auto_promotions: true })
      const result = await priceCoupons(container, context, ['coupon-fixed'])
      expect(result).toEqual([{
        code: 'coupon-fixed', ok: true, couponId: promotion.id, promotionCode: 'COUPON-FIXED',
        lines: [{ lineId: 'line-a', amountMinor: 100 }], actions,
      }])
      expect(actions).toEqual([expect.objectContaining({
        action: 'addItemAdjustment', item_id: 'line-a', code: 'COUPON-FIXED', is_tax_inclusive: false,
      })])
      expect(Number((await promotions.retrievePromotion(promotion.id)).used)).toBe(0)
    })

    it('D1–D3: prices only the first input resolving to a promotion', async () => {
      const code = 'coupon-duplicate', upper = code.toUpperCase()
      const promotion = await promotions.createPromotions({
        code, type: 'standard', status: 'active', is_tax_inclusive: false,
        application_method: { type: 'fixed', target_type: 'items', allocation: 'across', value: 1, currency_code: 'eur' },
      })
      const context = await buildCouponContext(container, {}, sale)
      for (const [first, second] of [[code, upper], [code, code], [upper, code]]) {
        expect(await priceCoupons(container, context, [first, second])).toMatchObject([
          { code: first, ok: true, couponId: promotion.id, promotionCode: code, lines: [{ lineId: 'line-a', amountMinor: 100 }] },
          { code: second, ok: false, storeCode: 'not_applicable', message: 'This coupon is already on this sale.' },
        ])
      }
    })

    it.each([
      ['C1', 'fixed', 'items', false, 1000, [34, 33, 33]],
      ['C2', 'fixed', 'order', false, 1000, [34, 33, 33]],
      ['C3', 'percentage', 'items', false, 1005, [101, 101, 100]],
      ['C4', 'fixed', 'items', true, 1190, [40, 40, 39]],
    ] as const)('%s: rounds one %s coupon across three %s-target lines (inclusive: %s)', async (code, type, target, taxInclusive, netMinor, expected) => {
      await promotions.createPromotions({
        code, type: 'standard', status: 'active', is_tax_inclusive: false,
        application_method: { type, target_type: target, allocation: 'across',
          ...(type === 'fixed' ? { value: 1, currency_code: 'eur' } : { value: 10 }) },
      })
      sale.lines = ['line-a', 'line-b', 'line-c'].map(lineId => ({ ...sale.lines[0], lineId, taxInclusive, netMinor }))
      const context = await buildCouponContext(container, {}, sale)
      expect(await priceCoupons(container, context, [code])).toMatchObject([{
        ok: true, lines: sale.lines.map(({ lineId }, index) => ({ lineId, amountMinor: expected[index] })),
      }])
    })

    it('S1/S2: caps stacked coupons at each line value regardless of input order', async () => {
      const codes = ['stack-fixed-200', 'stack-percent-100']
      await promotions.createPromotions({
        code: codes[0], type: 'standard', status: 'active', is_tax_inclusive: false,
        application_method: { type: 'fixed', target_type: 'items', allocation: 'across', value: 200, currency_code: 'eur' },
      })
      await promotions.createPromotions({
        code: codes[1], type: 'standard', status: 'active', is_tax_inclusive: false,
        application_method: { type: 'percentage', target_type: 'items', allocation: 'across', value: 100 },
      })
      sale.lines = ['line-a', 'line-b', 'line-c'].map(lineId => ({ ...sale.lines[0], lineId, netMinor: 10000 }))
      const context = await buildCouponContext(container, {}, sale)
      const [fixed, percentage] = await priceCoupons(container, context, codes)
      expect([fixed.ok, percentage.ok]).toEqual([true, true])
      if (!fixed.ok || !percentage.ok) return
      expect(fixed.lines.reduce((sum, line) => sum + line.amountMinor, 0)).toBe(20000)
      const totals = sale.lines.map(({ lineId }) => [...fixed.lines, ...percentage.lines]
        .reduce((sum, line) => sum + (line.lineId === lineId ? line.amountMinor : 0), 0))
      for (const total of totals) expect(total).toBeLessThanOrEqual(10000)
      expect([29999, 30000]).toContain(totals.reduce((sum, total) => sum + total, 0))
      expect(await priceCoupons(container, context, [...codes].reverse())).toMatchObject([
        { code: percentage.code, ok: true, lines: percentage.lines },
        { code: fixed.code, ok: true, lines: fixed.lines },
      ])
    })

    it('splits a percentage coupon across two exclusive lines', async () => {
      await promotions.createPromotions({
        code: 'coupon-split', type: 'standard', status: 'active', is_tax_inclusive: false,
        application_method: { type: 'percentage', target_type: 'items', allocation: 'across', value: 10 },
      })
      sale.lines.push({ ...sale.lines[0], lineId: 'line-b', variantId: data.variantB, netMinor: 500 })
      const context = await buildCouponContext(container, {}, sale)
      expect(await priceCoupons(container, context, ['coupon-split'])).toMatchObject([{
        code: 'coupon-split', ok: true,
        lines: [{ lineId: 'line-a', amountMinor: 100 }, { lineId: 'line-b', amountMinor: 50 }],
      }])
    })

    it('splits an order-target percentage coupon across two exclusive lines', async () => {
      await promotions.createPromotions({
        code: 'order-percent', type: 'standard', status: 'active', is_tax_inclusive: false,
        application_method: { type: 'percentage', target_type: 'order', allocation: 'across', value: 10 },
      })
      sale.lines.push({ ...sale.lines[0], lineId: 'line-b', variantId: data.variantB, netMinor: 500 })
      const context = await buildCouponContext(container, {}, sale)
      expect(await priceCoupons(container, context, ['order-percent'])).toMatchObject([{
        code: 'order-percent', ok: true, lines: [{ lineId: 'line-a', amountMinor: 100 }, { lineId: 'line-b', amountMinor: 50 }],
      }])
    })

    it('splits an order-target fixed coupon in proportion across two exclusive lines', async () => {
      await promotions.createPromotions({
        code: 'order-fixed', type: 'standard', status: 'active', is_tax_inclusive: false,
        application_method: { type: 'fixed', target_type: 'order', allocation: 'across', value: 1.5, currency_code: 'eur' },
      })
      sale.lines.push({ ...sale.lines[0], lineId: 'line-b', variantId: data.variantB, netMinor: 500 })
      const context = await buildCouponContext(container, {}, sale)
      expect(await priceCoupons(container, context, ['order-fixed'])).toMatchObject([{
        code: 'order-fixed', ok: true, lines: [{ lineId: 'line-a', amountMinor: 100 }, { lineId: 'line-b', amountMinor: 50 }],
      }])
    })

    it('takes an each-allocated order-target fixed coupon off every line, as Medusa does', async () => {
      await promotions.createPromotions({
        code: 'order-each', type: 'standard', status: 'active', is_tax_inclusive: false,
        application_method: { type: 'fixed', target_type: 'order', allocation: 'each', value: 1, max_quantity: 1, currency_code: 'eur' },
      })
      sale.lines.push({ ...sale.lines[0], lineId: 'line-b', variantId: data.variantB, netMinor: 500 })
      const context = await buildCouponContext(container, {}, sale)
      expect(await priceCoupons(container, context, ['order-each'])).toMatchObject([{
        code: 'order-each', ok: true, lines: [{ lineId: 'line-a', amountMinor: 100 }, { lineId: 'line-b', amountMinor: 100 }],
      }])
    })

    it("prices a tax-exclusive order-target promotion on a tax-inclusive line in the line's own mode", async () => {
      await promotions.createPromotions({
        code: 'order-net-to-gross', type: 'standard', status: 'active', is_tax_inclusive: false,
        application_method: { type: 'percentage', target_type: 'order', allocation: 'across', value: 10 },
      })
      sale.lines[0].taxInclusive = true
      sale.lines[0].netMinor = 1190
      const context = await buildCouponContext(container, {}, sale)
      expect(await priceCoupons(container, context, ['order-net-to-gross'])).toMatchObject([{
        code: 'order-net-to-gross', ok: true, lines: [{ lineId: 'line-a', amountMinor: 119 }],
        actions: [{ action: 'addItemAdjustment', item_id: 'line-a', is_tax_inclusive: false }],
      }])
    })

    it("prices a tax-inclusive order-target promotion on a tax-exclusive line in the line's own mode", async () => {
      await promotions.createPromotions({
        code: 'order-gross-to-net', type: 'standard', status: 'active', is_tax_inclusive: true,
        application_method: { type: 'fixed', target_type: 'order', allocation: 'across', value: 1.19, currency_code: 'eur' },
      })
      const context = await buildCouponContext(container, {}, sale)
      expect(await priceCoupons(container, context, ['order-gross-to-net'])).toMatchObject([{
        code: 'order-gross-to-net', ok: true, lines: [{ lineId: 'line-a', amountMinor: 100 }],
        actions: [{ action: 'addItemAdjustment', item_id: 'line-a', is_tax_inclusive: true }],
      }])
    })

    it('prices an order-target coupon stacked with an items coupon', async () => {
      await promotions.createPromotions([
        { code: 'stack-order', type: 'standard', status: 'active', is_tax_inclusive: false,
          application_method: { type: 'fixed', target_type: 'order', allocation: 'across', value: 1, currency_code: 'eur' } },
        { code: 'stack-items', type: 'standard', status: 'active', is_tax_inclusive: false,
          application_method: { type: 'percentage', target_type: 'items', allocation: 'across', value: 10 } },
      ])
      const context = await buildCouponContext(container, {}, sale)
      const codes = ['stack-order', 'stack-items']
      const priced = await priceCoupons(container, context, codes)
      expect(priced).toHaveLength(codes.length)
      expect(Object.fromEntries(priced.map(result => [result.code, result.ok && result.lines]))).toEqual({
        'stack-order': [{ lineId: 'line-a', amountMinor: 100 }],
        'stack-items': [{ lineId: 'line-a', amountMinor: 100 }],
      })
    })

    it("prices a tax-exclusive promotion on a tax-inclusive line in the line's own mode", async () => {
      await promotions.createPromotions({
        code: 'coupon-net-to-gross', type: 'standard', status: 'active', is_tax_inclusive: false,
        application_method: { type: 'percentage', target_type: 'items', allocation: 'across', value: 10 },
      })
      sale.lines[0].taxInclusive = true
      sale.lines[0].netMinor = 1190
      const context = await buildCouponContext(container, {}, sale)
      expect(await priceCoupons(container, context, ['coupon-net-to-gross'])).toMatchObject([{
        code: 'coupon-net-to-gross', ok: true, lines: [{ lineId: 'line-a', amountMinor: 119 }],
        actions: [{ action: 'addItemAdjustment', item_id: 'line-a', is_tax_inclusive: false }],
      }])
    })

    it("takes the store's rate at the location when the line gives none", async () => {
      await promotions.createPromotions({
        code: 'coupon-store-rate', type: 'standard', status: 'active', is_tax_inclusive: false,
        application_method: { type: 'fixed', target_type: 'items', allocation: 'across', value: 1, currency_code: 'eur' },
      })
      sale.locationId = data.berlinId
      sale.lines[0].taxInclusive = true
      sale.lines[0].netMinor = 1190
      delete sale.lines[0].taxRatePpm
      const context = await buildCouponContext(container, {}, sale)
      expect(await priceCoupons(container, context, ['coupon-store-rate'])).toMatchObject([{
        code: 'coupon-store-rate', ok: true, lines: [{ lineId: 'line-a', amountMinor: 119 }],
      }])
      expect(context.lines[0].taxRatePpm).toBe(190000)
    })

    it('takes the Danish rate for a stock location in Denmark', async () => {
      const location = await container.resolve(Modules.STOCK_LOCATION).createStockLocations({
        name: 'Copenhagen',
        address: { address_1: 'Strøget 1', city: 'København', country_code: 'dk', postal_code: '1160' },
      })
      await promotions.createPromotions({
        code: 'coupon-danish-rate', type: 'standard', status: 'active', is_tax_inclusive: false,
        application_method: { type: 'fixed', target_type: 'items', allocation: 'across', value: 1, currency_code: 'eur' },
      })
      sale.locationId = location.id
      sale.lines[0].taxInclusive = true
      sale.lines[0].netMinor = 1250
      delete sale.lines[0].taxRatePpm
      const context = await buildCouponContext(container, {}, sale)
      expect(await priceCoupons(container, context, ['coupon-danish-rate'])).toMatchObject([{
        code: 'coupon-danish-rate', ok: true, lines: [{ lineId: 'line-a', amountMinor: 125 }],
      }])
      expect(context.lines[0].taxRatePpm).toBe(250000)
    })

    it("keeps a rate the line gives over the store's", async () => {
      await promotions.createPromotions({
        code: 'coupon-given-rate', type: 'standard', status: 'active', is_tax_inclusive: false,
        application_method: { type: 'percentage', target_type: 'items', allocation: 'across', value: 10 },
      })
      sale.locationId = data.berlinId
      sale.lines[0].taxInclusive = true
      sale.lines[0].netMinor = 1250
      sale.lines[0].taxRatePpm = 250000
      const context = await buildCouponContext(container, {}, sale)
      expect(await priceCoupons(container, context, ['coupon-given-rate'])).toMatchObject([{
        code: 'coupon-given-rate', ok: true, lines: [{ lineId: 'line-a', amountMinor: 125 }],
      }])
      expect(context.lines[0].taxRatePpm).toBe(250000)
    })

    it("gives a custom line the location's default rate", async () => {
      sale.locationId = data.berlinId
      sale.lines[0].taxInclusive = true
      sale.lines[0].netMinor = 1190
      delete sale.lines[0].variantId
      delete sale.lines[0].taxRatePpm
      const context = await buildCouponContext(container, {}, sale)
      expect(context.lines[0].taxRatePpm).toBe(190000)
    })

    it("prices a tax-inclusive promotion on a tax-exclusive line in the line's own mode", async () => {
      await promotions.createPromotions({
        code: 'coupon-gross-to-net', type: 'standard', status: 'active', is_tax_inclusive: true,
        application_method: { type: 'fixed', target_type: 'items', allocation: 'across', value: 1.19, currency_code: 'eur' },
      })
      const context = await buildCouponContext(container, {}, sale)
      expect(await priceCoupons(container, context, ['coupon-gross-to-net'])).toMatchObject([{
        code: 'coupon-gross-to-net', ok: true, lines: [{ lineId: 'line-a', amountMinor: 100 }],
        actions: [{ action: 'addItemAdjustment', item_id: 'line-a', is_tax_inclusive: true }],
      }])
    })

    it('refuses an unknown code with not_found', async () => {
      const context = await buildCouponContext(container, {}, sale)
      expect(await priceCoupons(container, context, ['coupon-unknown'])).toEqual([{
        code: 'coupon-unknown', ok: false, storeCode: 'not_found', message: "This coupon code isn't known to the store.",
      }])
    })

    it('refuses drafts, an ended and an unstarted campaign with not_active, and says expired only for an active coupon that ended', async () => {
      await promotions.createPromotions({
        code: 'coupon-draft', type: 'standard', status: 'draft',
        application_method: { type: 'fixed', target_type: 'items', allocation: 'across', value: 1, currency_code: 'eur' },
      })
      const [campaign] = await promotions.createCampaigns([{
        name: 'Ended coupon campaign', campaign_identifier: 'coupon-ended-campaign',
        starts_at: new Date(Date.now() - 172800000), ends_at: new Date(Date.now() - 86400000),
      }])
      const [upcoming] = await promotions.createCampaigns([{
        name: 'Upcoming coupon campaign', campaign_identifier: 'coupon-upcoming-campaign',
        starts_at: new Date(Date.now() + 86400000), ends_at: new Date(Date.now() + 172800000),
      }])
      await promotions.createPromotions({
        code: 'coupon-ended', type: 'standard', status: 'active', campaign_id: campaign.id,
        application_method: { type: 'fixed', target_type: 'items', allocation: 'across', value: 1, currency_code: 'eur' },
      })
      await promotions.createPromotions({
        code: 'coupon-draft-ended', type: 'standard', status: 'draft', campaign_id: campaign.id,
        application_method: { type: 'fixed', target_type: 'items', allocation: 'across', value: 1, currency_code: 'eur' },
      })
      await promotions.createPromotions({
        code: 'coupon-upcoming', type: 'standard', status: 'active', campaign_id: upcoming.id,
        application_method: { type: 'fixed', target_type: 'items', allocation: 'across', value: 1, currency_code: 'eur' },
      })
      const context = await buildCouponContext(container, {}, sale)
      expect(await priceCoupons(container, context, ['coupon-draft', 'coupon-ended', 'coupon-draft-ended', 'coupon-upcoming'])).toEqual([
        { code: 'coupon-draft', ok: false, storeCode: 'not_active', message: "This coupon isn't active right now." },
        { code: 'coupon-ended', ok: false, storeCode: 'not_active', message: 'This coupon has expired.' },
        { code: 'coupon-draft-ended', ok: false, storeCode: 'not_active', message: "This coupon isn't active right now." },
        { code: 'coupon-upcoming', ok: false, storeCode: 'not_active', message: "This coupon isn't active right now." },
      ])
    })

    const buyOneGetOne = { buy: 1, max: 1, value: 100, fixed: false, taxInclusive: false, quantity: 1,
      netMinor: 1000, secondLineMinor: 500, stacked: false, lineId: 'line-b', amountMinor: 500 }
    it.each([
      { ...buyOneGetOne, name: 'B1: buy 1 get 1 free discounts the cheaper line' },
      { ...buyOneGetOne, name: 'B2: buy 2 get 1 free on one line of three units', buy: 2,
        quantity: 3, netMinor: 3000, secondLineMinor: 0, lineId: 'line-a', amountMinor: 1000 },
      { ...buyOneGetOne, name: 'B3: buy 2 get 1 with only two units is not applicable', buy: 2,
        quantity: 2, netMinor: 2000, secondLineMinor: 0, amountMinor: 0 },
      { ...buyOneGetOne, name: 'B4: buy 1 get 1 free on tax-inclusive lines frees the gross line',
        taxInclusive: true, netMinor: 1190, secondLineMinor: 595, amountMinor: 595 },
      { ...buyOneGetOne, name: 'B5: buy 1 get 1 half price', value: 50, amountMinor: 250 },
      { ...buyOneGetOne, name: 'B6: a fixed buyget value is taken as net, as Medusa does', fixed: true, value: 2, amountMinor: 200 },
      { ...buyOneGetOne, name: 'B7: max_quantity 2 frees two of four units', max: 2,
        quantity: 4, netMinor: 4000, secondLineMinor: 0, lineId: 'line-a', amountMinor: 2000 },
      { ...buyOneGetOne, name: 'B8: buyget stacked with a percentage coupon leaves the free line alone', stacked: true },
    ])('$name', async ({ name, buy, max, value, fixed, taxInclusive, quantity, netMinor, secondLineMinor, stacked, lineId, amountMinor }) => {
      const code = name.split(':')[0]
      const variant = await container.resolve(Modules.PRODUCT).retrieveProductVariant(data.variantA)
      const rules = [{ attribute: 'items.product.id', operator: 'in' as const, values: [variant.product_id!] }]
      await promotions.createPromotions({
        code, type: 'buyget', status: 'active', is_tax_inclusive: fixed,
        application_method: { target_type: 'items', allocation: 'each', value,
          ...(fixed ? { type: 'fixed' as const, currency_code: 'eur' } : { type: 'percentage' as const }),
          max_quantity: max, buy_rules_min_quantity: buy, apply_to_quantity: 1, buy_rules: rules, target_rules: rules,
        },
      })
      sale.lines[0] = { ...sale.lines[0], quantity, netMinor, taxInclusive }
      if (secondLineMinor) sale.lines.push({ ...sale.lines[0], lineId: 'line-b', netMinor: secondLineMinor })
      const codes = [code]
      if (stacked) {
        const percentage = await promotions.createPromotions({
          code: 'B8-PERCENT', type: 'standard', status: 'active',
          application_method: { type: 'percentage', target_type: 'items', allocation: 'across', value: 10 },
        })
        codes.push(percentage.code!)
      }
      const context = await buildCouponContext(container, {}, sale)
      expect(await priceCoupons(container, context, codes)).toMatchObject([
        amountMinor ? { code, ok: true, lines: [{ lineId, amountMinor }] }
          : { code, ok: false, storeCode: 'not_applicable', message: "This coupon doesn't apply to this sale." },
        ...(stacked ? [{ code: 'B8-PERCENT', ok: true, lines: [{ lineId: 'line-a', amountMinor: 100 }] }] : []),
      ])
    })

    it('B8r: a percentage coupon typed before a buyget gets the same amounts', async () => {
      const code = `B8r-${randomUUID()}`
      const variant = await container.resolve(Modules.PRODUCT).retrieveProductVariant(data.variantA)
      const rules = [{ attribute: 'items.product.id', operator: 'in' as const, values: [variant.product_id!] }]
      await promotions.createPromotions({
        code, type: 'buyget', status: 'active', is_tax_inclusive: false, limit: 5,
        application_method: { type: 'percentage', target_type: 'items', allocation: 'each', value: 100,
          max_quantity: 1, buy_rules_min_quantity: 1, apply_to_quantity: 1, buy_rules: rules, target_rules: rules },
      })
      await promotions.createPromotions({
        code: 'B8r-PERCENT', type: 'standard', status: 'active',
        application_method: { type: 'percentage', target_type: 'items', allocation: 'across', value: 10 },
      })
      sale.lines.push({ ...sale.lines[0], lineId: 'line-b', netMinor: 500 })
      const context = await buildCouponContext(container, {}, sale)
      expect(await priceCoupons(container, context, ['B8r-PERCENT', code])).toMatchObject([
        { code: 'B8r-PERCENT', ok: true, lines: [{ lineId: 'line-a', amountMinor: 100 }] },
        { code, ok: true, lines: [{ lineId: 'line-b', amountMinor: 500 }] },
      ])
    })

    it('refuses shipping-method promotions with the till-yet message', async () => {
      const code = 'coupon-shipping_methods'
      await promotions.createPromotions({
        code, type: 'standard', status: 'active',
        application_method: { type: 'fixed', target_type: 'shipping_methods', allocation: 'across', value: 1, currency_code: 'eur' },
      })
      const context = await buildCouponContext(container, {}, sale)
      expect(await priceCoupons(container, context, [code])).toEqual([{
        code, ok: false, storeCode: 'not_applicable', message: "This coupon can't be used at the till yet",
      }])
    })

    it('refuses a promotion whose rules do not match with not_applicable', async () => {
      const group = await container.resolve(Modules.CUSTOMER).createCustomerGroups({ name: 'Coupon excluded group' })
      await promotions.createPromotions({
        code: 'coupon-wrong-group', type: 'standard', status: 'active',
        rules: [{ attribute: 'customer.groups.id', operator: 'in', values: [group.id] }],
        application_method: { type: 'fixed', target_type: 'items', allocation: 'across', value: 1, currency_code: 'eur' },
      })
      await promotions.createPromotions({
        code: 'coupon-wrong-currency', type: 'standard', status: 'active',
        application_method: { type: 'fixed', target_type: 'items', allocation: 'across', value: 1, currency_code: 'usd' },
      })
      const context = await buildCouponContext(container, {}, sale)
      const codes = ['coupon-wrong-group', 'coupon-wrong-currency']
      expect(await priceCoupons(container, context, codes)).toEqual(codes.map(code => ({
        code, ok: false, storeCode: 'not_applicable', message: "This coupon doesn't apply to this sale.",
      })))
    })

    it('refuses a used-up limit with limit_reached', async () => {
      const promotion = await promotions.createPromotions({
        code: 'coupon-limit', type: 'standard', status: 'active', limit: 1,
        application_method: { type: 'fixed', target_type: 'items', allocation: 'across', value: 1, currency_code: 'eur' },
      })
      await promotions.registerUsage([{ code: 'coupon-limit', amount: 1 }], { customer_id: null, customer_email: null })
      const context = await buildCouponContext(container, {}, sale)
      expect(await priceCoupons(container, context, ['coupon-limit'])).toEqual([{
        code: 'coupon-limit', ok: false, storeCode: 'limit_reached', message: 'This coupon has been used up.',
      }])
      expect(Number((await promotions.retrievePromotion(promotion.id)).used)).toBe(1)
    })

    it('refuses an exceeded spend budget with budget_exceeded', async () => {
      const [campaign] = await promotions.createCampaigns([{
        name: 'Coupon spend budget', campaign_identifier: 'coupon-budget-campaign',
        budget: { type: 'spend', limit: 0.5, currency_code: 'eur' },
      }])
      await promotions.createPromotions({
        code: 'coupon-budget', type: 'standard', status: 'active', campaign_id: campaign.id,
        application_method: { type: 'fixed', target_type: 'items', allocation: 'across', value: 1, currency_code: 'eur' },
      })
      const context = await buildCouponContext(container, {}, sale)
      expect(await priceCoupons(container, context, ['coupon-budget'])).toEqual([{
        code: 'coupon-budget', ok: false, storeCode: 'budget_exceeded', message: "This coupon's budget has run out.",
      }])
      const after = await promotions.retrieveCampaign(campaign.id, { relations: ['budget'] })
      expect(Number(after.budget!.used)).toBe(0)
    })

    describe('campaign budget across coupon actions', () => {
      async function campaignWithCodes(type: 'spend' | 'usage', limit: number | null, values: number[], used = 0,
        lineCount = 2, methods: 'fixed' | 'percentage' | ('fixed' | 'percentage')[] = 'fixed') {
        const [campaign] = await promotions.createCampaigns([{
          name: 'Shared coupon budget', campaign_identifier: randomUUID(), budget: { type, limit, used, currency_code: 'eur' },
        }])
        const codes = values.map((_, index) => `${['X', 'Y', 'Z'][index]}-${randomUUID()}`)
        for (const [index, code] of codes.entries()) {
          const method = Array.isArray(methods) ? methods[index] : methods
          await promotions.createPromotions({
            code, type: 'standard', status: 'active', campaign_id: campaign.id,
            application_method: { type: method, target_type: 'items', allocation: 'across', value: values[index],
              ...(method === 'fixed' ? { currency_code: 'eur' } : {}) },
          })
        }
        if (lineCount >= 2) sale.lines.push({ ...sale.lines[0], lineId: 'line-b', variantId: data.variantB })
        if (lineCount === 3) sale.lines.push({ ...sale.lines[0], lineId: 'line-c' })
        const context = await buildCouponContext(container, {}, sale)
        return { campaign, codes, context }
      }

      async function rawActions(code: string, context: Awaited<ReturnType<typeof buildCouponContext>>, count = 2) {
        const actions = await promotions.computeActions([code], context.compute, { prevent_auto_promotions: true })
        expect(actions).toHaveLength(count)
        expect(actions.map(action => action.action)).toEqual(Array(count).fill('addItemAdjustment'))
        return actions.filter((action): action is AddItemAdjustmentAction => action.action === 'addItemAdjustment')
      }

      function register(code: string, actions: AddItemAdjustmentAction[]) {
        return promotions.registerUsage(actions.map(action => ({ action: 'addItemAdjustment', code, amount: MathBN.convert(action.amount).toString() })),
          { customer_id: null, customer_email: null })
      }

      function registerPriced(result: Awaited<ReturnType<typeof priceCoupons>>[number]) {
        if (!result.ok) throw new Error(JSON.stringify(result))
        return register(result.promotionCode, result.actions)
      }

      it('reprices the kept code when Medusa refuses another code but adjusts one of its lines', async () => {
        const codeA = `A-${randomUUID()}`, codeB = `B-${randomUUID()}`
        const [campaign] = await promotions.createCampaigns([{
          name: 'Partial coupon budget', campaign_identifier: randomUUID(), budget: { type: 'spend', limit: 10, used: 0, currency_code: 'eur' },
        }])
        await promotions.createPromotions({
          code: codeA, type: 'standard', status: 'active',
          application_method: { type: 'percentage', target_type: 'items', allocation: 'across', value: 10 },
        })
        await promotions.createPromotions({
          code: codeB, type: 'standard', status: 'active', campaign_id: campaign.id,
          application_method: { type: 'percentage', target_type: 'items', allocation: 'across', value: 60 },
        })
        sale.lines[0].netMinor = 2000
        sale.lines.push({ ...sale.lines[0], lineId: 'line-b', variantId: data.variantB, netMinor: 500 })
        const context = await buildCouponContext(container, {}, sale)
        const actions = await promotions.computeActions([codeA, codeB], context.compute, { prevent_auto_promotions: true })
        expect(actions.filter(action => action.code === codeB)).toEqual(expect.arrayContaining([
          expect.objectContaining({ action: 'campaignBudgetExceeded' }),
          expect.objectContaining({ action: 'addItemAdjustment', item_id: 'line-b' }),
        ]))
        const [alone] = await priceCoupons(container, context, [codeA])
        if (!alone.ok) throw new Error(JSON.stringify(alone))
        expect(alone.lines).toEqual([{ lineId: 'line-a', amountMinor: 200 }, { lineId: 'line-b', amountMinor: 50 }])
        expect(await priceCoupons(container, context, [codeA, codeB])).toMatchObject([
          { code: codeA, ok: true, lines: alone.lines }, { code: codeB, ok: false, storeCode: 'budget_exceeded' },
        ])
      })

      it.each(['first', 'last'])('keeps both discounts when a used-up coupon is %s', async position => {
        const codeA = `A-${randomUUID()}`, codeB = `B-${randomUUID()}`, codeC = `C-${randomUUID()}`
        const [campaign] = await promotions.createCampaigns([{
          name: 'Coupon spend budget', campaign_identifier: randomUUID(), budget: { type: 'spend', limit: 1.5, used: 0, currency_code: 'eur' },
        }])
        await promotions.createPromotions({
          code: codeA, type: 'standard', status: 'active', campaign_id: campaign.id,
          application_method: { type: 'percentage', target_type: 'items', allocation: 'across', value: 10 },
        })
        await promotions.createPromotions({
          code: codeB, type: 'standard', status: 'active',
          application_method: { type: 'percentage', target_type: 'items', allocation: 'across', value: 60 },
        })
        await promotions.createPromotions({
          code: codeC, type: 'standard', status: 'active', limit: 1,
          application_method: { type: 'fixed', target_type: 'items', allocation: 'across', value: 1, currency_code: 'eur' },
        })
        const usage = [{ action: 'addItemAdjustment', code: codeC, amount: 1 }]
        await promotions.registerUsage(usage, { customer_id: null, customer_email: null })
        const context = await buildCouponContext(container, {}, { currency: 'EUR', lines: [{
          lineId: 'line-a', variantId: data.variantA, quantity: 1, netMinor: 2000, taxInclusive: false, taxRatePpm: 190000,
        }] })
        const codes = position === 'first' ? [codeC, codeA, codeB] : [codeA, codeB, codeC]
        const actions = await promotions.computeActions(codes, context.compute, { prevent_auto_promotions: true })
        expect(actions).toContainEqual(expect.objectContaining({ code: codeC, action: 'promotionLimitExceeded' }))
        const kept = await priceCoupons(container, context, [codeA, codeB])
        expect(kept).toMatchObject([
          { code: codeA, ok: true, lines: [{ lineId: 'line-a', amountMinor: 80 }] },
          { code: codeB, ok: true, lines: [{ lineId: 'line-a', amountMinor: 1200 }] },
        ])
        const refused = { code: codeC, ok: false, storeCode: 'limit_reached', message: 'This coupon has been used up.' }
        expect(await priceCoupons(container, context, codes)).toEqual(position === 'first' ? [refused, ...kept] : [...kept, refused])
      })

      it.each(['kept', 'refused'])('reprices a kept buyget after a refusal with no adjustment (%s code first)', async first => {
        const kept = `Z-${randomUUID()}`, refused = `0-${randomUUID()}`
        const variant = await container.resolve(Modules.PRODUCT).retrieveProductVariant(data.variantA)
        const rules = [{ attribute: 'items.product.id', operator: 'in' as const, values: [variant.product_id!] }]
        const [campaign] = await promotions.createCampaigns([{
          name: 'Buyget budget', campaign_identifier: randomUUID(), budget: { type: 'spend', limit: 5, used: 0, currency_code: 'eur' },
        }])
        for (const [code, maxQuantity] of [[refused, 1], [kept, 2]] as const) {
          await promotions.createPromotions({
            code, type: 'buyget', status: 'active', is_tax_inclusive: false,
            ...(code === refused ? { campaign_id: campaign.id } : {}),
            application_method: {
              type: 'percentage', target_type: 'items', allocation: 'each', value: 100, max_quantity: maxQuantity,
              buy_rules_min_quantity: 1, apply_to_quantity: 1, buy_rules: rules, target_rules: rules,
            },
          })
        }
        const context = await buildCouponContext(container, {}, { currency: 'EUR', lines: [{
          lineId: 'line-a', variantId: data.variantA, quantity: 4, netMinor: 4000, taxInclusive: false, taxRatePpm: 190000,
        }] })
        const codes = first === 'kept' ? [kept, refused] : [refused, kept]
        const actions = await promotions.computeActions(codes, context.compute, { prevent_auto_promotions: true })
        const refusedActions = actions.filter(action => action.code === refused)
        expect(refusedActions).toContainEqual(expect.objectContaining({ action: 'campaignBudgetExceeded' }))
        expect(refusedActions).not.toContainEqual(expect.objectContaining({ action: 'addItemAdjustment' }))
        const [alone] = await priceCoupons(container, context, [kept])
        if (!alone.ok) throw new Error(JSON.stringify(alone))
        expect(alone.lines).toEqual([{ lineId: 'line-a', amountMinor: 2000 }])
        expect(await priceCoupons(container, context, codes)).toMatchObject(codes.map(code => code === kept
          ? { code, ok: true, lines: alone.lines }
          : { code, ok: false, storeCode: 'budget_exceeded' }))
      })

      it.each([5, 10])('refuses a %i coupon when three spend actions round past its limit', async value => {
        const { codes, context } = await campaignWithCodes('spend', value, [value], 0, 3)
        expect(await priceCoupons(container, context, codes)).toMatchObject([
          { code: codes[0], ok: false, storeCode: 'budget_exceeded' },
        ])
        await expect(register(codes[0], await rawActions(codes[0], context, 3))).rejects.toThrow('Promotion usage exceeds the budget limit.')
      })

      it('carries registered rounded spend into a second three-line sale', async () => {
        const { codes, context } = await campaignWithCodes('spend', 20, [10, 10], 0, 3)
        const [first] = await priceCoupons(container, context, [codes[0]])
        expect(first).toMatchObject({ code: codes[0], ok: true })
        await registerPriced(first)
        expect(await priceCoupons(container, context, [codes[1]])).toMatchObject([
          { code: codes[1], ok: false, storeCode: 'budget_exceeded' },
        ])
        await expect(register(codes[1], await rawActions(codes[1], context, 3))).rejects.toThrow('Promotion usage exceeds the budget limit.')
      })

      it('carries rounded spend into the second three-line coupon', async () => {
        const { codes, context } = await campaignWithCodes('spend', 10, [5, 5], 0, 3)
        const priced = await priceCoupons(container, context, codes)
        const [alone] = await priceCoupons(container, context, [codes[0]])
        if (!alone.ok) throw new Error(JSON.stringify(alone))
        expect(priced).toMatchObject([
          { code: codes[0], ok: true, lines: alone.lines }, { code: codes[1], ok: false, storeCode: 'budget_exceeded' },
        ])
        const secondActions = await rawActions(codes[1], context, 3)
        await registerPriced(priced[0])
        await expect(register(codes[1], secondActions)).rejects.toThrow('Promotion usage exceeds the budget limit.')
      })

      it('accepts three-line coupons whose rounded spend fits exactly', async () => {
        const { campaign, codes, context } = await campaignWithCodes('spend', 10, [3, 7], 0, 3)
        const priced = await priceCoupons(container, context, codes)
        expect(priced).toMatchObject(codes.map(code => ({ code, ok: true })))
        for (const result of priced) await registerPriced(result)
        expect(Number((await promotions.retrieveCampaign(campaign.id, { relations: ['budget'] })).budget!.used)).toBe(10)
      })

      it.each([10, 60])('prices the kept %i%% coupon without the refused coupon', async first => {
        sale.lines[0].netMinor = 2000
        const { codes, context } = await campaignWithCodes('spend', 12.5, [10, 60], 0, 1, 'percentage')
        if (first === 60) codes.reverse()
        const priced = await priceCoupons(container, context, codes)
        const [alone] = await priceCoupons(container, context, [codes[0]])
        if (!alone.ok) throw new Error(JSON.stringify(alone))
        expect(alone.lines).toEqual([{ lineId: 'line-a', amountMinor: first === 10 ? 200 : 1200 }])
        expect(priced).toMatchObject([
          { code: codes[0], ok: true, lines: alone.lines }, { code: codes[1], ok: false, storeCode: 'budget_exceeded' },
        ])
        await registerPriced(priced[0])
      })

      it('reprices the earlier kept coupon when a later coupon is accepted', async () => {
        sale.lines[0].netMinor = 2000
        const { codes, context } = await campaignWithCodes('spend', 13, [10, 60, 5], 0, 1, ['percentage', 'percentage', 'fixed'])
        const priced = await priceCoupons(container, context, codes)
        const [first, second] = await priceCoupons(container, context, codes.slice(0, 2))
        if (!first.ok || !second.ok) throw new Error(JSON.stringify([first, second]))
        expect(first.lines).toEqual([{ lineId: 'line-a', amountMinor: 80 }])
        expect(second.lines).toEqual([{ lineId: 'line-a', amountMinor: 1200 }])
        expect(priced).toMatchObject([
          { code: codes[0], ok: true, lines: first.lines },
          { code: codes[1], ok: true, lines: second.lines },
          { code: codes[2], ok: false, storeCode: 'budget_exceeded' },
        ])
        await registerPriced(priced[0])
        await registerPriced(priced[1])
      })

      it.each([
        { used: 0, value: 10, fits: true }, { used: 0, value: 10.01, fits: false },
        { used: 3, value: 7, fits: true }, { used: 3, value: 7.01, fits: false },
      ])('checks both actions of a $value coupon with $used already spent out of 10', async ({ used, value, fits }) => {
        const { campaign, codes, context } = await campaignWithCodes('spend', 10, [value], used)
        const [code] = codes
        const [result] = await priceCoupons(container, context, codes)
        if (fits) {
          expect(result).toMatchObject({ code, ok: true, actions: [
            { action: 'addItemAdjustment' }, { action: 'addItemAdjustment' },
          ] })
          await registerPriced(result)
          expect(Number((await promotions.retrieveCampaign(campaign.id, { relations: ['budget'] })).budget!.used)).toBe(10)
        } else {
          expect(result).toEqual({ code, ok: false, storeCode: 'budget_exceeded', message: "This coupon's budget has run out." })
          await expect(register(code, await rawActions(code, context))).rejects.toThrow('Promotion usage exceeds the budget limit.')
        }
      })

      it.each(['X first', 'Y first'])('reserves spend in input order: %s', async order => {
        const { codes, context } = await campaignWithCodes('spend', 10, [6, 6])
        if (order === 'Y first') codes.reverse()
        const priced = await priceCoupons(container, context, codes)
        expect(priced).toMatchObject([
          { code: codes[0], ok: true }, { code: codes[1], ok: false, storeCode: 'budget_exceeded' },
        ])
        const secondActions = await rawActions(codes[1], context)
        await registerPriced(priced[0])
        await expect(register(codes[1], secondActions)).rejects.toThrow('Promotion usage exceeds the budget limit.')
      })

      it('leaves the refused middle code’s budget available to a later code', async () => {
        const { campaign, codes, context } = await campaignWithCodes('spend', 10, [6, 6, 4])
        const priced = await priceCoupons(container, context, codes)
        expect(priced).toMatchObject([
          { code: codes[0], ok: true }, { code: codes[1], ok: false, storeCode: 'budget_exceeded' }, { code: codes[2], ok: true },
        ])
        await registerPriced(priced[0])
        await registerPriced(priced[2])
        expect(Number((await promotions.retrieveCampaign(campaign.id, { relations: ['budget'] })).budget!.used)).toBe(10)
      })

      it.each([1, 2])('charges usage once per code, not per action, with limit %i', async limit => {
        const { campaign, codes, context } = await campaignWithCodes('usage', limit, [2, 2])
        const priced = await priceCoupons(container, context, codes)
        expect(priced).toMatchObject([
          { code: codes[0], ok: true }, limit === 1 ? { code: codes[1], ok: false, storeCode: 'budget_exceeded' } : { code: codes[1], ok: true },
        ])
        const secondActions = await rawActions(codes[1], context)
        await registerPriced(priced[0])
        if (limit === 1) await expect(register(codes[1], secondActions)).rejects.toThrow('Promotion usage exceeds the budget limit.')
        else await registerPriced(priced[1])
        expect(Number((await promotions.retrieveCampaign(campaign.id, { relations: ['budget'] })).budget!.used)).toBe(limit)
      })

      it('prices both large coupons on an unlimited spend budget', async () => {
        sale.lines[0].netMinor = 1000000
        const { campaign, codes, context } = await campaignWithCodes('spend', null, [5000, 6000])
        const priced = await priceCoupons(container, context, codes)
        expect(priced).toMatchObject(codes.map(code => ({ code, ok: true })))
        for (const result of priced) await registerPriced(result)
        expect(Number((await promotions.retrieveCampaign(campaign.id, { relations: ['budget'] })).budget!.used)).toBe(11000)
      })
    })

    it("buildCouponContext resolves the seed's region, channel and country, the customer's groups, and the product", async () => {
      const customers = container.resolve(Modules.CUSTOMER)
      const customer = await customers.createCustomers({ email: 'coupon-context@example.com' })
      const group = await customers.createCustomerGroups({ name: 'Coupon context group' })
      await customers.addCustomerToGroup({ customer_id: customer.id, customer_group_id: group.id })
      sale.customerId = customer.id
      sale.lines[0].taxInclusive = true
      sale.lines[0].netMinor = 1190
      const context = await buildCouponContext(container, {}, sale)
      expect(context).toMatchObject({ currency: 'eur', decimals: 2, lines: sale.lines, compute: {
        currency_code: 'eur', region: { id: data.regionId }, sales_channel_id: data.channelId,
        shipping_address: { country_code: 'de' }, email: customer.email,
        customer: { id: customer.id, groups: expect.arrayContaining([{ id: group.id }]) },
      } })
      const variant = await container.resolve(Modules.PRODUCT).retrieveProductVariant(data.variantA, { relations: ['product'] })
      const item = context.compute.items![0]
      expect(item).toMatchObject({
        id: 'line-a', quantity: 1, is_discountable: true, product: { id: variant.product!.id }, adjustments: [],
      })
      expect(Number(item.subtotal)).toBe(10)
      expect(Number(item.original_total)).toBe(11.9)
    })

    it("prices against the customer's group when the rule matches", async () => {
      const customers = container.resolve(Modules.CUSTOMER)
      const customer = await customers.createCustomers({ email: 'coupon-group-match@example.com' })
      const group = await customers.createCustomerGroups({ name: 'Coupon matching group' })
      await customers.addCustomerToGroup({ customer_id: customer.id, customer_group_id: group.id })
      sale.customerId = customer.id
      const promotion = await promotions.createPromotions({
        code: 'coupon-matching-group', type: 'standard', status: 'active', is_tax_inclusive: false,
        rules: [{ attribute: 'customer.groups.id', operator: 'in', values: [group.id] }],
        application_method: { type: 'fixed', target_type: 'items', allocation: 'across', value: 1, currency_code: 'eur' },
      })
      const context = await buildCouponContext(container, {}, sale)
      expect(await priceCoupons(container, context, ['coupon-matching-group'])).toMatchObject([{
        code: 'coupon-matching-group', ok: true, couponId: promotion.id, promotionCode: 'coupon-matching-group',
        lines: [{ lineId: 'line-a', amountMinor: 100 }],
      }])
    })
  },
})
