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
    beforeAll(async () => {
      container = getContainer()
      data = await seed(container)
      const email = 'order-v12-admin@example.com', password = 'integration-test-password'
      const user = await container.resolve(Modules.USER).createUsers({ email })
      const auth = container.resolve(Modules.AUTH)
      const { authIdentity, error } = await auth.register('emailpass', { body: { email, password } })
      expect(error).toBeUndefined()
      await auth.updateAuthIdentities({ id: authIdentity!.id, app_metadata: { user_id: user.id } })
      const login = await api.post('/auth/user/emailpass', { email, password })
      expect(login.status).toBe(200)
      headers = { Authorization: `Bearer ${login.data.token}`, 'X-Tally-Protocol': '1' }
    })

    function command() {
      const sale = structuredClone(exclusive) as unknown as CommandEnvelope<OrderCreatePayload>
      const payload = sale.payload, display = payload.display!
      sale.version = 12
      sale.id = randomUUID()
      sale.createdAt = payload.createdAt = new Date().toISOString()
      payload.clientOrderId = randomUUID()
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
        entity: 'order', fields: ['metadata', 'items.metadata', 'items.variant_sku', 'tax_total', 'raw_tax_total', 'total'],
        filters: { id: result.serverRefs!.orderId },
      })
      return order
    }

    it('v12 without extras applies as v11', async () => {
      const v11 = command()
      v11.version = 11
      const baseline = await appliedOrder(v11), order = await appliedOrder(command())
      expect(order.metadata).not.toHaveProperty('tally_order_meta')
      expect(order.metadata).not.toHaveProperty('tally_customer_tax_ids')
      expect(order.items).toHaveLength(1)
      expect(order.items![0]!.metadata).not.toHaveProperty('tally_sku')
      expect(Number(baseline.tax_total)).toBe(1.90)
      expect(Number(baseline.total)).toBe(11.90)
      expect(Number(order.tax_total)).toBe(Number(baseline.tax_total))
      expect(Number(order.total)).toBe(Number(baseline.total))
    })

    it('v12 extras land in metadata and leave tax and totals alone', async () => {
      const baseline = await appliedOrder(command()), sale = command()
      sale.payload.meta = [{ key: 'table', value: '4' }, { key: 'Gift wrap', value: '' }]
      sale.payload.customer = { taxIds: [{ type: 'eu_vat', value: 'DE123456789', country: 'DE' }] }
      sale.payload.lines[0].sku = 'EDITED-1'
      const order = await appliedOrder(sale)
      expect(order.metadata!.tally_order_meta).toEqual(sale.payload.meta)
      expect(order.metadata!.tally_customer_tax_ids).toEqual(sale.payload.customer.taxIds)
      expect(order.items).toHaveLength(1)
      expect(order.items![0]).toMatchObject({ metadata: { tally_sku: 'EDITED-1' }, variant_sku: 'A' })
      expect(Number(order.tax_total)).toBe(Number(baseline.tax_total))
      expect(Number(order.total)).toBe(Number(baseline.total))
    })

    it('v12 refuses a NUL in a meta value', async () => {
      const sale = command()
      sale.payload.meta = [{ key: 'table', value: '4\0' }]
      expect(await post(sale)).toEqual({ id: sale.id, status: 'rejected', error: {
        code: 'invalid_payload', message: 'payload.meta[0].value: expected no NUL character',
      } })
      const orders = await container.resolve(ContainerRegistrationKeys.PG_CONNECTION)('order').select('id')
        .whereRaw("metadata->>'tally_client_id' = ?", [sale.payload.clientOrderId])
      expect(orders).toHaveLength(0)
    })
  },
})
