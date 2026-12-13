import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import type { CommandResult } from '@tallyui/core' with { 'resolution-mode': 'import' }
import exclusive from '../../src/workflows/tally-order-create/__fixtures__/order-create-coupon-envelopes-stacked-2026-12-13/exclusive-stacked-capped.json'
import inclusive from '../../src/workflows/tally-order-create/__fixtures__/order-create-coupon-envelopes-stacked-2026-12-13/inclusive-stacked-mixed.json'
import { currencyDecimals, majorToMinor } from '../../src/workflows/tally-order-create/money'
import { seed } from './seed'

jest.setTimeout(180000)

medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app'),
  testSuite: ({ api, getContainer }) => {
    let container: MedusaContainer
    let data: Awaited<ReturnType<typeof seed>>
    let headers: Record<string, string>
    beforeAll(async () => {
      container = getContainer()
      data = await seed(container)
      const email = 'order-stacked-admin@example.com', password = 'integration-test-password'
      const user = await container.resolve(Modules.USER).createUsers({ email })
      const auth = container.resolve(Modules.AUTH)
      const { authIdentity, error } = await auth.register('emailpass', { body: { email, password } })
      expect(error).toBeUndefined()
      await auth.updateAuthIdentities({ id: authIdentity!.id, app_metadata: { user_id: user.id } })
      const login = await api.post('/auth/user/emailpass', { email, password })
      expect(login.status).toBe(200)
      headers = { Authorization: `Bearer ${login.data.token}`, 'X-Tally-Protocol': '1' }
    })

    async function prepareSale(fixture: typeof exclusive | typeof inclusive) {
      const sale = structuredClone(fixture), payload = sale.payload
      sale.id = randomUUID()
      sale.createdAt = payload.createdAt = new Date().toISOString()
      payload.clientOrderId = randomUUID()
      payload.payments[0].clientPaymentId = randomUUID()
      for (const [index, line] of payload.lines.entries()) {
        const oldId = line.clientLineId
        line.clientLineId = payload.display.lines[index].clientLineId = randomUUID()
        line.variantId = data.variantA
        for (const coupon of payload.coupons) {
          coupon.lines.find(share => share.clientLineId === oldId)!.clientLineId = line.clientLineId
        }
      }
      if (fixture === exclusive) {
        expect(payload.totalMinor).toBe(0)
        await container.resolve(Modules.INVENTORY).adjustInventory(data.inventoryA, data.berlinId, 30)
      }
      return sale
    }

    it.each([
      { name: 'F1: caps the rounded percentage coupon at each line’s remaining net', fixture: exclusive, values: [200, 100], amounts: [6667, 3333, 6667, 3333, 6666, 3334] },
      { name: 'F2: converts the net coupon to gross before stacking', fixture: inclusive, values: [1, 1], amounts: [100, 119] },
    ])('$name', async ({ fixture, values, amounts }) => {
      const sale = await prepareSale(fixture), payload = sale.payload
      const promotions = container.resolve(Modules.PROMOTION)
      for (const [index, code] of ['a', 'b'].entries()) {
        const promotion = await promotions.createPromotions({
          code: `stack-${code}-${randomUUID()}`, type: 'standard', status: 'active', limit: 5,
          is_tax_inclusive: fixture === inclusive && code === 'a',
          application_method: { value: values[index], target_type: 'items', allocation: 'across',
            ...(fixture === exclusive && code === 'b' ? { type: 'percentage' as const } : { type: 'fixed' as const, currency_code: 'eur' }) },
        })
        const coupon = payload.coupons.find(row => row.code === code)!
        coupon.code = payload.display.coupons.find(row => row.code === code)!.code = promotion.code!
        coupon.couponId = promotion.id
      }

      const response = await api.post('/tally/v1/commands', { commands: [sale] }, { headers })
      expect(response.status).toBe(200)
      expect(response.data.results).toHaveLength(1)
      const result: CommandResult = response.data.results[0]
      if (result.status !== 'applied') throw new Error(JSON.stringify(result))
      expect(result).toMatchObject({ id: sale.id, status: 'applied', serverRefs: { totalMinor: payload.totalMinor } })
      expect(result).not.toHaveProperty('warnings')
      const { data: [order] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({
        entity: 'order', filters: { id: result.serverRefs!.orderId as string }, fields: ['total', 'items.metadata', 'items.adjustments.*'],
      })
      const decimals = currencyDecimals(payload.currency)
      expect(majorToMinor(order.total, decimals)).toBe(payload.payments[0].amountMinor)
      expect(order.items).toHaveLength(fixture === exclusive ? 3 : 1)
      // Both F1 adjustments are stored net; both F2 adjustments are stored gross, including coupon b.
      for (const [lineIndex, line] of payload.lines.entries()) {
        const item = order.items.find(row => row.metadata?.tally_line_uuid === line.clientLineId)!
        const adjustments = item.adjustments!.filter(adjustment => adjustment.promotion_id)
        expect(adjustments).toHaveLength(2)
        for (const [index, coupon] of payload.coupons.entries()) {
          const adjustment = adjustments.find(row => row.promotion_id === coupon.couponId)!
          expect(adjustment).toMatchObject({ code: coupon.code, is_tax_inclusive: payload.pricesIncludeTax })
          expect(majorToMinor(String(adjustment.amount), decimals)).toBe(amounts[2 * lineIndex + index])
        }
        if (fixture === exclusive) {
          expect(adjustments.reduce((sum, row) => sum + majorToMinor(String(row.amount), decimals), 0)).toBeLessThanOrEqual(10000)
        }
      }
      for (const coupon of payload.coupons) {
        expect((await promotions.retrievePromotion(coupon.couponId)).used).toBe(1)
      }
    })

    it('F3: rejects the second code for the same promotion without creating an order or using the promotion', async () => {
      const sale = await prepareSale(exclusive), payload = sale.payload
      const promotions = container.resolve(Modules.PROMOTION)
      const promotion = await promotions.createPromotions({
        code: `stack-duplicate-${randomUUID()}`, type: 'standard', status: 'active', limit: 5, is_tax_inclusive: false,
        application_method: { type: 'fixed', value: 200, currency_code: 'eur', target_type: 'items', allocation: 'across' },
      })
      const duplicateCode = promotion.code!.toUpperCase()
      for (const coupon of payload.coupons) {
        const display = payload.display.coupons.find(row => row.code === coupon.code)!
        coupon.code = display.code = coupon.code === 'a' ? promotion.code! : duplicateCode
        coupon.couponId = promotion.id
      }

      const response = await api.post('/tally/v1/commands', { commands: [sale] }, { headers })
      expect(response.status).toBe(200)
      expect(response.data.results).toEqual([{ id: sale.id, status: 'rejected', error: {
        code: 'coupon_invalid', message: 'This coupon is already on this sale.',
        data: { couponCode: duplicateCode, storeCode: 'not_applicable' },
      } }])
      expect(await container.resolve(ContainerRegistrationKeys.PG_CONNECTION)('order')
        .whereRaw("metadata->>'tally_client_id' = ?", [payload.clientOrderId])).toHaveLength(0)
      expect((await promotions.retrievePromotion(promotion.id)).used).toBe(0)
    })
  },
})
