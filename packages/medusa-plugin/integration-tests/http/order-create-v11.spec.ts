import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import type { CommandEnvelope, CommandResult, OrderCreatePayload } from '@tallyui/core' with { 'resolution-mode': 'import' }
import exclusive from '../../src/workflows/tally-order-create/__fixtures__/order-create-coupon-envelopes-v9-2026-12-01/exclusive-coupon.json'
import { seed } from './seed'

jest.setTimeout(180000)

medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app'),
  testSuite: ({ api, getContainer }) => {
    let container: MedusaContainer
    let data: Awaited<ReturnType<typeof seed>>
    let headers: Record<string, string>
    const store = { address_1: 'Alexanderplatz 1', city: 'Berlin', postal_code: '10178', country_code: 'de' }
    beforeAll(async () => {
      container = getContainer()
      data = await seed(container)
      const email = 'order-v11-admin@example.com', password = 'integration-test-password'
      const user = await container.resolve(Modules.USER).createUsers({ email })
      const auth = container.resolve(Modules.AUTH)
      const { authIdentity, error } = await auth.register('emailpass', { body: { email, password } })
      expect(error).toBeUndefined()
      await auth.updateAuthIdentities({ id: authIdentity!.id, app_metadata: { user_id: user.id } })
      const login = await api.post('/auth/user/emailpass', { email, password })
      expect(login.status).toBe(200)
      headers = { Authorization: `Bearer ${login.data.token}`, 'X-Tally-Protocol': '1' }
    })

    function command(customer: OrderCreatePayload['customer'] = null) {
      const sale = structuredClone(exclusive) as unknown as CommandEnvelope<OrderCreatePayload>
      const payload = sale.payload, display = payload.display!
      sale.version = 11
      sale.id = randomUUID()
      sale.createdAt = payload.createdAt = new Date().toISOString()
      payload.clientOrderId = randomUUID()
      payload.customer = customer
      payload.lines[0].clientLineId = display.lines[0].clientLineId = randomUUID()
      payload.lines[0].variantId = data.variantA
      delete payload.coupons
      delete display.coupons
      display.discountMinor = 0
      payload.subtotalMinor = 1000
      payload.taxMinor = display.taxMinor = 190
      payload.totalMinor = display.totalMinor = 1190
      payload.taxByRate = [{ ratePpm: 190000, netMinor: 1000, taxMinor: 190, grossMinor: 1190 }]
      payload.payments = [{ clientPaymentId: randomUUID(), method: 'cash', amountMinor: 1190, tenderedMinor: 1190, changeMinor: 0 }]
      return sale
    }

    async function post(sale: CommandEnvelope<OrderCreatePayload>): Promise<CommandResult> {
      const response = await api.post('/tally/v1/commands', { commands: [sale] }, { headers, validateStatus: () => true })
      expect(response.status).toBe(200)
      expect(response.data.results).toHaveLength(1)
      return response.data.results[0]
    }

    async function appliedOrder(sale: CommandEnvelope<OrderCreatePayload>) {
      const result = await post(sale)
      expect(result).toMatchObject({ id: sale.id, status: 'applied', serverRefs: { totalMinor: sale.payload.totalMinor } })
      expect(result.warnings ?? []).not.toContainEqual(expect.objectContaining({ code: 'total_mismatch' }))
      const { data: [order] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({
        entity: 'order', fields: ['billing_address.*', 'shipping_address.*', 'metadata', 'tax_total', 'total'],
        filters: { id: result.serverRefs!.orderId },
      })
      return order
    }

    it('v11 without addresses applies as v10', async () => {
      const order = await appliedOrder(command())
      expect(order.billing_address).toMatchObject(store)
      expect(order.shipping_address).toMatchObject(store)
      expect(Object.keys(order.metadata!).filter(key => key.startsWith('tally_customer_'))).toEqual([])
    })

    it("a customer billed in Denmark is still taxed at the store's German rate", async () => {
      const baseline = await appliedOrder(command())
      const billing = { country: 'DK', firstName: 'Anna', lastName: 'Hansen', address1: 'Nygade 1', city: 'Copenhagen', postcode: '1164' }
      const shipping = { country: 'DK', address1: 'Nygade 2', city: 'Copenhagen', postcode: '1164' }
      const sale = command({ billing, shipping }), order = await appliedOrder(sale)
      expect(order.billing_address).toMatchObject({ country_code: 'dk', first_name: 'Anna', last_name: 'Hansen',
        address_1: 'Nygade 1', city: 'Copenhagen', postal_code: '1164' })
      expect(order.shipping_address).toMatchObject(store)
      expect(order.metadata!.tally_customer_shipping).toEqual(shipping)
      expect(Number(baseline.tax_total)).toBe(1.90)
      expect(Number(order.tax_total)).toBe(Number(baseline.tax_total))
      expect(Number(order.total)).toBe(sale.payload.totalMinor / 100)
    })

    it('a NUL or a lone surrogate in an address is cleaned and the sale applies', async () => {
      const baseline = await appliedOrder(command())
      const billing = { country: 'DK', address1: 'Nygade\0 1', city: 'Copenhagen' }
      const shipping = { country: 'DK', city: 'Aar\0hus', address1: 'x\ud800' }
      const sale = command({ billing, shipping }), order = await appliedOrder(sale)
      expect(order.billing_address).toMatchObject({ country_code: 'dk', address_1: 'Nygade 1', city: 'Copenhagen' })
      expect(order.shipping_address).toMatchObject(store)
      expect(order.metadata!.tally_customer_shipping).toEqual({ country: 'DK', city: 'Aarhus', address1: 'x\uFFFD' })
      expect(Number(order.tax_total)).toBe(Number(baseline.tax_total))
      expect(Number(order.total)).toBe(sale.payload.totalMinor / 100)
    })

    it('a billing field over 255 characters keeps the whole billing in metadata and the sale applies', async () => {
      const baseline = await appliedOrder(command())
      const billing = { country: 'DK', address1: 'a'.repeat(300), city: 'Copenhagen' }
      const shipping = { country: 'DK', address2: 'b'.repeat(300) }
      const sale = command({ billing, shipping }), order = await appliedOrder(sale)
      expect(order.billing_address).toMatchObject(store)
      expect(order.shipping_address).toMatchObject(store)
      expect(order.metadata!.tally_customer_billing).toEqual(billing)
      expect(order.metadata!.tally_customer_shipping).toEqual(shipping)
      expect(Number(order.tax_total)).toBe(Number(baseline.tax_total))
      expect(Number(order.total)).toBe(sale.payload.totalMinor / 100)
    })

    it('a billing country outside the region stays in metadata', async () => {
      const billing = { country: 'US', city: 'Boston', postcode: '02108' }
      const order = await appliedOrder(command({ billing }))
      expect(order.billing_address).toMatchObject(store)
      expect(order.metadata!.tally_customer_billing).toEqual(billing)
    })

    it('v11 still refuses taxAddress', async () => {
      const sale = command({ billing: { country: 'DK' } })
      sale.payload.taxAddress = 'billing'
      expect(await post(sale)).toEqual({ id: sale.id, status: 'rejected', error: {
        code: 'invalid_payload', message: "payload.taxAddress: this store does not tax by the customer's address",
      } })
      const orders = await container.resolve(ContainerRegistrationKeys.PG_CONNECTION)('order').select('id')
        .whereRaw("metadata->>'tally_client_id' = ?", [sale.payload.clientOrderId])
      expect(orders).toHaveLength(0)
    })
  },
})
