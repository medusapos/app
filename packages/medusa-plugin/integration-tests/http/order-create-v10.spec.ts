import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import type { CommandEnvelope, CommandResult, OrderCreatePayload, OrderCreatePayment } from '@tallyui/core' with { 'resolution-mode': 'import' }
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
      const email = 'order-v10-admin@example.com', password = 'integration-test-password'
      const user = await container.resolve(Modules.USER).createUsers({ email })
      const auth = container.resolve(Modules.AUTH)
      const { authIdentity, error } = await auth.register('emailpass', { body: { email, password } })
      expect(error).toBeUndefined()
      await auth.updateAuthIdentities({ id: authIdentity!.id, app_metadata: { user_id: user.id } })
      const login = await api.post('/auth/user/emailpass', { email, password })
      expect(login.status).toBe(200)
      headers = { Authorization: `Bearer ${login.data.token}`, 'X-Tally-Protocol': '1' }
    })

    function command(payments: Omit<OrderCreatePayment, 'clientPaymentId'>[], version: 9 | 10 = 10) {
      const sale = structuredClone(exclusive) as unknown as CommandEnvelope<OrderCreatePayload>
      const payload = sale.payload, display = payload.display!
      sale.version = version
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
      payload.payments = payments.map(payment => ({ ...payment, clientPaymentId: randomUUID() }))
      return sale
    }

    async function post(sale: CommandEnvelope<OrderCreatePayload>): Promise<CommandResult> {
      const response = await api.post('/tally/v1/commands', { commands: [sale] }, { headers, validateStatus: () => true })
      expect(response.status).toBe(200)
      expect(response.data.results).toHaveLength(1)
      return response.data.results[0]
    }

    function ordersFor(sale: CommandEnvelope<OrderCreatePayload>) {
      return container.resolve(ContainerRegistrationKeys.PG_CONNECTION)('order').select('metadata')
        .whereRaw("metadata->>'tally_client_id' = ?", [sale.payload.clientOrderId])
    }

    async function expectStored(sale: CommandEnvelope<OrderCreatePayload>) {
      expect(await post(sale)).toMatchObject({ id: sale.id, status: 'applied' })
      const orders = await ordersFor(sale)
      expect(orders).toHaveLength(1)
      expect(orders[0].metadata.tally_payments).toEqual(sale.payload.payments)
    }

    it('v10 without methodId applies as v9', async () => {
      await expectStored(command([{ method: 'cash', amountMinor: 1190, tenderedMinor: 1190, changeMinor: 0 }]))
    })

    it("stores each payment's methodId", async () => {
      await expectStored(command([{ method: 'external', methodId: 'pp_stripe_stripe', amountMinor: 1190 }]))
    })

    it('keeps the methodIds on their own split payment legs in order', async () => {
      await expectStored(command([{ method: 'cash', methodId: 'pp_system_default', amountMinor: 500 },
        { method: 'external', methodId: 'pp_stripe_stripe', amountMinor: 690 }]))
    })

    it('v9 refuses methodId', async () => {
      const sale = command([{ method: 'external', methodId: 'pp_stripe_stripe', amountMinor: 1190 }], 9)
      expect(await post(sale)).toEqual({ id: sale.id, status: 'rejected', error: {
        code: 'invalid_payload', message: 'payload.payments[0].methodId: requires version 10',
      } })
      expect(await ordersFor(sale)).toHaveLength(0)
    })
  },
})
