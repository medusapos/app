import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { MedusaContainer, PromotionDTO } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import type { CommandEnvelope, CommandResult, OrderCreatePayload } from '@tallyui/core' with { 'resolution-mode': 'import' }
import { TALLY_LEDGER_MODULE } from '../../src/modules/tally-ledger'
import type TallyLedgerModuleService from '../../src/modules/tally-ledger/service'
import { currencyDecimals, majorToMinor } from '../../src/workflows/tally-order-create/money'
import exclusive from '../../src/workflows/tally-order-create/__fixtures__/order-create-coupon-envelopes-v9-2026-12-01/exclusive-coupon.json'
import exclusiveDiscount from '../../src/workflows/tally-order-create/__fixtures__/order-create-coupon-envelopes-v9-2026-12-01/exclusive-line-discount-coupon.json'
import exclusiveTwo from '../../src/workflows/tally-order-create/__fixtures__/order-create-coupon-envelopes-v9-2026-12-01/exclusive-two-lines-coupon.json'
import inclusive from '../../src/workflows/tally-order-create/__fixtures__/order-create-coupon-envelopes-v9-2026-12-01/inclusive-coupon.json'
import inclusiveAmbiguous from '../../src/workflows/tally-order-create/__fixtures__/order-create-coupon-envelopes-v9-2026-12-01/inclusive-ambiguous-discount-coupon.json'
import inclusiveDiscount from '../../src/workflows/tally-order-create/__fixtures__/order-create-coupon-envelopes-v9-2026-12-01/inclusive-line-discount-coupon.json'
import inclusiveTwo from '../../src/workflows/tally-order-create/__fixtures__/order-create-coupon-envelopes-v9-2026-12-01/inclusive-two-lines-coupon.json'
import inclusiveAcross from '../../src/workflows/tally-order-create/__fixtures__/order-create-coupon-envelopes-v9-2026-12-01/inclusive-two-lines-across-coupon.json'
import { seed } from './seed'

type Payload = OrderCreatePayload & { display: NonNullable<OrderCreatePayload['display']> }

jest.setTimeout(180000)

medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app'),
  testSuite: ({ api, getContainer }) => {
    let container: MedusaContainer
    let ledger: TallyLedgerModuleService
    let data: Awaited<ReturnType<typeof seed>>
    let headers: Record<string, string>
    beforeAll(async () => {
      container = getContainer()
      ledger = container.resolve(TALLY_LEDGER_MODULE)
      data = await seed(container)
      const email = 'order-v9-admin@example.com', password = 'integration-test-password'
      const user = await container.resolve(Modules.USER).createUsers({ email })
      const auth = container.resolve(Modules.AUTH)
      const { authIdentity, error } = await auth.register('emailpass', { body: { email, password } })
      expect(error).toBeUndefined()
      await auth.updateAuthIdentities({ id: authIdentity!.id, app_metadata: { user_id: user.id } })
      const login = await api.post('/auth/user/emailpass', { email, password })
      expect(login.status).toBe(200)
      headers = { Authorization: `Bearer ${login.data.token}`, 'X-Tally-Protocol': '1' }
    })

    function promotionFor(fixture: { payload: Pick<Payload, 'pricesIncludeTax' | 'lines'> }, allocation: 'each' | 'across' = fixture.payload.lines.length === 2 ? 'each' : 'across') {
      return container.resolve(Modules.PROMOTION).createPromotions({
        code: `coupon-v9-${randomUUID()}`, type: 'standard', status: 'active', is_tax_inclusive: fixture.payload.pricesIncludeTax, limit: 5,
        application_method: { type: 'fixed', target_type: 'items', value: 1, currency_code: 'eur',
          allocation, ...(allocation === 'each' ? { max_quantity: 1 } : {}) },
      })
    }

    function command(fixture: object, promotion: PromotionDTO) {
      const sale = structuredClone(fixture) as unknown as CommandEnvelope<Payload>
      const payload = sale.payload
      sale.id = randomUUID()
      sale.createdAt = payload.createdAt = new Date().toISOString()
      payload.clientOrderId = randomUUID()
      payload.payments[0].clientPaymentId = randomUUID()
      for (const [index, line] of payload.lines.entries()) {
        const oldId = line.clientLineId
        line.clientLineId = payload.display.lines[index].clientLineId = randomUUID()
        line.variantId = index === 0 ? data.variantA : data.variantB
        for (const coupon of payload.coupons!) for (const share of coupon.lines!) {
          if (share.clientLineId === oldId) share.clientLineId = line.clientLineId
        }
      }
      payload.coupons![0].code = payload.display.coupons![0].code = promotion.code!
      payload.coupons![0].couponId = promotion.id
      return sale
    }

    async function post(sale: CommandEnvelope<Payload>): Promise<CommandResult> {
      const response = await api.post('/tally/v1/commands', { commands: [sale] }, { headers, validateStatus: () => true })
      expect(response.status).toBe(200)
      expect(response.data.results).toHaveLength(1)
      return response.data.results[0]
    }

    function ordersFor(sale: CommandEnvelope<Payload>) {
      return container.resolve(ContainerRegistrationKeys.PG_CONNECTION)('order')
        .whereRaw("metadata->>'tally_client_id' = ?", [sale.payload.clientOrderId])
    }

    async function nothingStored(sale: CommandEnvelope<Payload>) {
      expect(await ledger.listTallyCommands({ id: sale.id })).toHaveLength(0)
      expect(await ordersFor(sale)).toHaveLength(0)
    }

    async function expectAppliedAtTillTotal(fixture: object, promotion: PromotionDTO) {
      const sale = command(fixture, promotion)
      const result = await post(sale)
      expect(result).toMatchObject({ id: sale.id, status: 'applied', serverRefs: { totalMinor: sale.payload.totalMinor } })
      expect(result).not.toHaveProperty('warnings')
      const { data: [order] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({
        entity: 'order', fields: ['total'], filters: { id: (await ordersFor(sale)).map(order => order.id) },
      })
      const charged = sale.payload.payments.reduce((sum, payment) => sum + payment.amountMinor, 0)
      expect(sale.payload.totalMinor).toBe(charged)
      expect(majorToMinor(order.total, currencyDecimals(sale.payload.currency))).toBe(charged)
      expect((await container.resolve(Modules.PROMOTION).retrievePromotion(promotion.id)).used).toBe(1)
    }

    it("case 1: a v9 coupon sale applies at the till's total", async () => {
      for (const fixture of [inclusive, exclusive, exclusiveDiscount, exclusiveTwo]) {
        await expectAppliedAtTillTotal(fixture, await promotionFor(fixture))
      }
    })

    async function buyOneGetOne() {
      const variant = await container.resolve(Modules.PRODUCT).retrieveProductVariant(data.variantA)
      const rules = [{ attribute: 'items.product.id', operator: 'in' as const, values: [variant.product_id!] }]
      return container.resolve(Modules.PROMOTION).createPromotions({
        code: `buyget-v9-${randomUUID()}`, type: 'buyget', status: 'active', is_tax_inclusive: false, limit: 5,
        application_method: { type: 'percentage', target_type: 'items', allocation: 'each', value: 100,
          max_quantity: 1, buy_rules_min_quantity: 1, apply_to_quantity: 1, buy_rules: rules, target_rules: rules },
      })
    }

    it('case G5b-1: a v9 buy 1 get 1 free on two exclusive lines applies with its share on the cheaper line', async () => {
      const fixture = structuredClone(exclusiveTwo)
      const { payload } = fixture
      delete payload.lines[0].discountMinor
      const share = { clientLineId: payload.lines[1].clientLineId, discountMinor: 500, discountTaxMinor: 95 }
      Object.assign(payload.coupons[0], { discountMinor: 500, discountTaxMinor: 95, lines: [share] })
      delete (payload as { discountMinor?: number }).discountMinor
      Object.assign(payload, { subtotalMinor: 1000, taxMinor: 190, totalMinor: 1190 })
      Object.assign(payload.payments[0], { amountMinor: 1190, tenderedMinor: 1190 })
      Object.assign(payload.display, { discountMinor: 500, taxMinor: 190, totalMinor: 1190 })
      payload.display.lines[0].discounts = []
      payload.display.coupons[0].amountMinor = 500
      payload.taxByRate = [{ ratePpm: 190000, netMinor: 1000, taxMinor: 190, grossMinor: 1190 }]
      await expectAppliedAtTillTotal(fixture, await buyOneGetOne())
    })

    it('case G5b-2: a v9 buy 1 get 1 free on one tax-inclusive line of two units applies', async () => {
      const fixture = structuredClone(inclusive)
      const { payload } = fixture
      Object.assign(payload.lines[0], { quantity: 2, unitPriceMinor: 1000 })
      const share = { clientLineId: payload.lines[0].clientLineId, discountMinor: 840, discountTaxMinor: 160 }
      Object.assign(payload.coupons[0], { discountMinor: 840, discountTaxMinor: 160, lines: [share] })
      Object.assign(payload, { subtotalMinor: 840, taxMinor: 160, totalMinor: 1000 })
      Object.assign(payload.payments[0], { amountMinor: 1000, tenderedMinor: 1000 })
      Object.assign(payload.display, { subtotalMinor: 2000, discountMinor: 1000, taxMinor: 160, totalMinor: 1000 })
      payload.display.lines[0].amountMinor = 2000
      payload.display.coupons[0].amountMinor = 1000
      payload.taxByRate = [{ ratePpm: 190000, netMinor: 840, taxMinor: 160, grossMinor: 1000 }]
      await expectAppliedAtTillTotal(fixture, await buyOneGetOne())
    })

    it("case 2: a v9 coupon beside a till discount on a tax-inclusive line applies at the till's total", async () => {
      for (const [fixture, allocation] of [[inclusiveDiscount, 'across'], [inclusiveTwo, 'each'], [inclusiveAmbiguous, 'across'], [inclusiveAcross, 'across']] as const) {
        await expectAppliedAtTillTotal(fixture, await promotionFor(fixture, allocation))
      }
    })

    it('case 2b: the same sale sent as version 8 keeps the guard', async () => {
      const promotion = await promotionFor(inclusiveDiscount)
      const sale = command(inclusiveDiscount, promotion)
      sale.version = 8
      delete sale.payload.coupons![0].lines
      expect(await post(sale)).toEqual({ id: sale.id, status: 'rejected', error: {
        code: 'coupon_invalid', message: "This coupon can't be combined with a discount on a tax-inclusive item yet.",
        data: { couponCode: promotion.code, storeCode: 'not_applicable' },
      } })
      await nothingStored(sale)
      expect((await container.resolve(Modules.PROMOTION).retrievePromotion(promotion.id)).used).toBe(0)
    })

    it("case 3: v9 shares that disagree with the store's per-line pricing are refused amount_mismatch", async () => {
      const promotion = await promotionFor(exclusiveTwo)
      const sale = command(exclusiveTwo, promotion)
      const shares = sale.payload.coupons![0].lines!
      shares[0].discountMinor += 1
      shares[1].discountMinor -= 1
      expect(await post(sale)).toEqual({ id: sale.id, status: 'rejected', error: {
        code: 'coupon_invalid', message: "This coupon's amount has changed since it was applied.",
        data: { couponCode: promotion.code, storeCode: 'amount_mismatch', clientLineId: sale.payload.lines[0].clientLineId },
      } })
      await nothingStored(sale)
      expect((await container.resolve(Modules.PROMOTION).retrievePromotion(promotion.id)).used).toBe(0)
    })

    it('case 3b: inclusive shares moved between lines are refused naming the first line', async () => {
      const promotion = await promotionFor(inclusiveAcross, 'across')
      const sale = command(inclusiveAcross, promotion)
      const shares = sale.payload.coupons![0].lines!
      shares[0].discountMinor += 1
      shares[1].discountMinor -= 1
      expect(await post(sale)).toEqual({ id: sale.id, status: 'rejected', error: {
        code: 'coupon_invalid', message: "This coupon's amount has changed since it was applied.",
        data: { couponCode: promotion.code, storeCode: 'amount_mismatch', clientLineId: sale.payload.lines[0].clientLineId },
      } })
      await nothingStored(sale)
      expect((await container.resolve(Modules.PROMOTION).retrievePromotion(promotion.id)).used).toBe(0)
    })

    it('case 4: a v9 coupon without lines is refused invalid_payload', async () => {
      const sale = command(exclusive, await promotionFor(exclusive))
      delete sale.payload.coupons![0].lines
      expect(await post(sale)).toEqual({ id: sale.id, status: 'rejected', error: {
        code: 'invalid_payload', message: 'payload.coupons[0].lines: expected an array',
      } })
      await nothingStored(sale)
    })

    it('case 5: a replayed v9 coupon sale returns the same result and makes one Medusa order', async () => {
      const sale = command(exclusive, await promotionFor(exclusive))
      const first = await post(sale)
      expect(first.status).toBe('applied')
      expect(await post(sale)).toEqual({ ...first, status: 'duplicate' })
      expect(await ordersFor(sale)).toHaveLength(1)
    })
  },
})
