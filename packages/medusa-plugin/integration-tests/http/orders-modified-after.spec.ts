import { randomBytes, randomUUID } from 'node:crypto'
import path from 'node:path'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, FeatureFlag, Modules } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import type { CommandEnvelope, OrderCreatePayload, StoreOrderPage } from '@tallyui/core' with { 'resolution-mode': 'import' }
import { modifiedAfterMoneyIds } from '../../src/api/tally/v1/orders/list'
import { seed } from './seed'

jest.setTimeout(180000)
FeatureFlag.setFlag('rbac', true)

const instant = '2026-06-01T12:00:00.000Z'
const hour = 3600000
const day = 24 * hour
const at = (offset: number) => new Date(Date.parse(instant) + offset).toISOString()
const ids = (page: StoreOrderPage) => page.orders.map(order => order.id)

medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app'),
  env: { MEDUSA_FF_RBAC: 'true' },
  testSuite: ({ api, getContainer }) => {
    let container: MedusaContainer
    let data: Awaited<ReturnType<typeof seed>>
    let headers: Record<string, string>
    let store: { headers: Record<string, string> }
    const knex = () => container.resolve(ContainerRegistrationKeys.PG_CONNECTION)

    beforeAll(async () => {
      container = getContainer()
      data = await seed(container)
      const email = `pos-${randomUUID()}@example.com`
      const password = 'integration-test-password'
      const user = await container.resolve(Modules.USER).createUsers({ email })
      const auth = container.resolve(Modules.AUTH)
      const { authIdentity, error } = await auth.register('emailpass', { body: { email, password } })
      expect(error).toBeUndefined()
      await auth.updateAuthIdentities({ id: authIdentity!.id, app_metadata: { user_id: user.id } })
      await container.resolve(ContainerRegistrationKeys.LINK).create({
        [Modules.USER]: { user_id: user.id }, [Modules.RBAC]: { rbac_role_id: 'role_super_admin' },
      })
      const login = await api.post('/auth/user/emailpass', { email, password })
      headers = { Authorization: `Bearer ${login.data.token}`, 'X-Tally-Protocol': '1' }
      const { data: { api_key: key } } = await api.post('/admin/api-keys', { title: 'Storefront', type: 'publishable' }, { headers })
      await api.post(`/admin/api-keys/${key.id}/sales-channels`, { add: [data.channelId] }, { headers })
      store = { headers: { 'x-publishable-api-key': key.token } }
    })

    async function list(params: Record<string, string | number> = {}): Promise<StoreOrderPage> {
      const response = await api.get('/tally/v1/orders', { headers, params: { modifiedAfter: instant, perPage: 100, ...params } })
      expect(response.status).toBe(200)
      return response.data
    }

    async function stampOrder(id: string, created = -day, updated = created) {
      expect(await knex()('order').where({ id }).update({ created_at: at(created), updated_at: at(updated) })).toBe(1)
    }

    async function paymentIdFor(orderId: string): Promise<string> {
      const [payment] = await knex()('order_payment_collection as link')
        .join('payment', 'payment.payment_collection_id', 'link.payment_collection_id').where('link.order_id', orderId).select('payment.id')
      return payment.id
    }

    async function webOrder(email = `web-${randomUUID()}@example.com`) {
      const { data: { cart } } = await api.post('/store/carts', { region_id: data.regionId, email,
        items: [{ variant_id: data.variantA, quantity: 1 }], shipping_address: { first_name: 'Web', last_name: 'Order',
          address_1: 'Alexanderplatz 3', city: 'Berlin', postal_code: '10178', country_code: 'de' } }, store)
      await api.post(`/store/carts/${cart.id}/shipping-methods`, { option_id: data.berlinShippingOptionId }, store)
      const { data: { payment_collection: collection } } = await api.post('/store/payment-collections', { cart_id: cart.id }, store)
      await api.post(`/store/payment-collections/${collection.id}/payment-sessions`, { provider_id: 'pp_system_default' }, store)
      const { data: completed } = await api.post(`/store/carts/${cart.id}/complete`, {}, store)
      expect(completed.type).toBe('order')
      const id: string = completed.order.id
      await stampOrder(id)
      const paymentId = await paymentIdFor(id)
      expect(await knex()('payment').where({ id: paymentId }).update({ created_at: at(-day) })).toBe(1)
      return { id, displayId: String(completed.order.display_id), paymentId }
    }

    async function captureOnly(email?: string) {
      const sale = await webOrder(email)
      expect((await api.post(`/admin/payments/${sale.paymentId}/capture`, {}, { headers })).status).toBe(200)
      await knex()('payment').where({ id: sale.paymentId }).update({ captured_at: at(hour) })
      await stampOrder(sale.id)
      return sale
    }

    async function tillSale(offset: number) {
      const createdAt = at(offset)
      const command: CommandEnvelope<OrderCreatePayload> = {
        id: randomUUID(), type: 'order.create', version: 1, createdAt, deviceId: 'test-register', attempt: 1,
        payload: { clientOrderId: randomUUID(), createdAt, currency: 'EUR', pricesIncludeTax: true, registerId: 'reg_a',
          lines: [{ clientLineId: randomUUID(), variantId: data.variantA, quantity: 1, unitPriceMinor: 1000 }],
          subtotalMinor: 840, taxMinor: 160, totalMinor: 1000,
          payments: [{ clientPaymentId: randomUUID(), method: 'cash', amountMinor: 1000 }] },
      }
      const response = await api.post('/tally/v1/commands', { commands: [command] }, { headers })
      expect(response.data.results[0].status).toBe('applied')
      const id: string = response.data.results[0].serverRefs.orderId
      await stampOrder(id, offset)
      expect(await knex()('payment').where({ id: await paymentIdFor(id) }).whereNotNull('captured_at')
        .update({ created_at: createdAt, captured_at: createdAt })).toBe(1)
      return id
    }

    it('MA1: includes an older web order captured inside the range', async () => {
      const sale = await captureOnly()
      expect(ids(await list())).toContain(sale.id)
    })

    it('MA2: ignores the capture stamp on a previously cancelled payment', async () => {
      const sale = await webOrder()
      await knex()('payment').where({ id: sale.paymentId }).update({ captured_at: at(hour), canceled_at: at(-hour) })
      expect(ids(await list())).not.toContain(sale.id)
    })

    it('MA2b: excludes an uncaptured web payment cancelled before the range', async () => {
      const sale = await webOrder()
      await container.resolve(Modules.PAYMENT).cancelPayment(sale.paymentId)
      expect(await knex()('payment').where({ id: sale.paymentId }).whereNull('captured_at').whereNotNull('canceled_at')
        .update({ canceled_at: at(-hour) })).toBe(1)
      await stampOrder(sale.id)
      expect(ids(await list())).not.toContain(sale.id)
    })

    it('MA3: includes the exact instant for both capture and order update', async () => {
      const exact = await webOrder()
      const earlier = await webOrder()
      const updated = await webOrder()
      await knex()('payment').where({ id: exact.paymentId }).update({ captured_at: instant })
      await knex()('payment').where({ id: earlier.paymentId }).update({ captured_at: at(-1) })
      await stampOrder(updated.id, -day, 0)
      const found = ids(await list())
      expect(found).toContain(exact.id)
      expect(found).not.toContain(earlier.id)
      expect(found).toContain(updated.id)
    })

    it('MA4: includes a recent till sale exactly once and excludes an older sale', async () => {
      const recent = await tillSale(2 * hour)
      const older = await tillSale(-2 * day)
      const found = ids(await list())
      expect(found.filter(id => id === recent)).toHaveLength(1)
      expect(found).not.toContain(older)
    })

    it('MA5: pages across updates and captures in the same creation order', async () => {
      const expected: string[] = []
      for (let index = 0; index < 5; index++) {
        const sale = await webOrder()
        const created = -day + index * hour
        await stampOrder(sale.id, created, index % 2 ? created : 0)
        if (index % 2) await knex()('payment').where({ id: sale.paymentId }).update({ captured_at: at(hour) })
        expected.unshift(sale.id)
      }
      const whole = ids(await list())
      expect(whole).toEqual(expected)
      const paged: string[] = []
      for (let page = 1; ; page++) {
        const result = await list({ page, perPage: 2 })
        expect(result.total).toBe(whole.length)
        paged.push(...ids(result))
        expect(result.hasMore).toBe(page * 2 < whole.length)
        if (!result.hasMore) break
      }
      expect(paged).toEqual(whole)
      expect(new Set(paged).size).toBe(paged.length)
    })

    it('MA6: includes an older order with a recent payment cancellation', async () => {
      const sale = await webOrder()
      await container.resolve(Modules.PAYMENT).cancelPayment(sale.paymentId)
      expect(await knex()('payment').where({ id: sale.paymentId }).whereNull('captured_at').whereNotNull('canceled_at')
        .update({ canceled_at: at(hour) })).toBe(1)
      await stampOrder(sale.id)
      expect(ids(await list())).toContain(sale.id)
    })

    it('MA7: includes a recent refund of an older capture', async () => {
      const sale = await captureOnly()
      expect((await api.post(`/admin/payments/${sale.paymentId}/refund`, { amount: 1 }, { headers })).status).toBe(200)
      await stampOrder(sale.id)
      await knex()('payment').where({ id: sale.paymentId }).update({ captured_at: at(-day) })
      expect(await knex()('refund').where({ payment_id: sale.paymentId }).update({ created_at: at(hour) })).toBe(1)
      expect(ids(await list())).toContain(sale.id)
    })

    it('MA8: includes changes to a till refund, including soft deletion', async () => {
      const sale = await captureOnly()
      await knex()('payment').where({ id: sale.paymentId }).update({ captured_at: at(-day) })
      const id = randomUUID()
      await knex()('tally_refund').insert({ id, client_refund_id: randomUUID(), command_id: randomUUID(), order_id: sale.id,
        session_id: randomUUID(), status: 'applied', lines: '[]', shipping_minor: 0, adjustment_minor: 0, total_minor: 100,
        reason: 'Return', by_method: '{}', refunds: '[]', created_at: at(-day), updated_at: at(hour) })
      expect(ids(await list())).toContain(sale.id)
      await knex()('tally_refund').where({ id }).update({ updated_at: at(-day) })
      expect(ids(await list())).not.toContain(sale.id)
      await knex()('tally_refund').where({ id }).update({ deleted_at: at(hour) })
      expect(ids(await list())).toContain(sale.id)
    })

    it('MA9: applies before and display-id search to money-change matches', async () => {
      const sale = await captureOnly()
      const outside = await webOrder()
      await stampOrder(outside.id, day, -day)
      await knex()('payment').where({ id: outside.paymentId }).update({ captured_at: at(2 * hour) })
      const unchanged = await webOrder()
      const before = at(day)
      expect(ids(await list({ before }))).toEqual([sale.id])
      expect(ids(await list({ before, search: sale.displayId }))).toEqual([sale.id])
      // A bare number also matches its digits in other fields (contract 29), so "#n" is the exact display-id search.
      expect(ids(await list({ before, search: `#${unchanged.displayId}` }))).toEqual([])
      expect(ids(await list({ before, search: unchanged.displayId }))).not.toContain(unchanged.id)
    })

    it('MA10: refuses a modifiedAfter date without a UTC time', async () => {
      const response = await api.get('/tally/v1/orders?modifiedAfter=2026-06-01&perPage=100', { headers, validateStatus: () => true })
      expect([response.status, response.data.code]).toEqual([400, 'invalid_query'])
    })

    it('MA11: includes an uncaptured, uncancelled payment only when authorized inside the range', async () => {
      const sale = await webOrder()
      expect(await knex()('payment').where({ id: sale.paymentId }).whereNull('captured_at').whereNull('canceled_at')
        .update({ created_at: at(hour) })).toBe(1)
      expect(ids(await list())).toContain(sale.id)
      await knex()('payment').where({ id: sale.paymentId }).update({ created_at: at(-hour) })
      expect(ids(await list())).not.toContain(sale.id)
    })

    it('MA12: enforces the cap on older orders with recent captures', async () => {
      const first = await captureOnly()
      const second = await captureOnly()
      expect(await modifiedAfterMoneyIds(knex(), instant, undefined, 'all', 1)).toEqual({ error: { code: 'invalid_query',
        message: 'modifiedAfter reaches back too far: more than 1 orders had money changes since then; use a later instant' } })
      expect(await modifiedAfterMoneyIds(knex(), instant, undefined, 'all')).toEqual({ ids: expect.arrayContaining([first.id, second.id]) })
    })

    it('MA13: intersects modifiedAfter with free-text email search', async () => {
      const token = Array.from(randomBytes(16), byte => String.fromCharCode(97 + byte % 26)).join('')
      const captured = await captureOnly(`captured-${token}@example.com`)
      const unchanged = await webOrder(`unchanged-${token}@example.com`)
      const unrelated = await webOrder()
      await stampOrder(unrelated.id, -day, hour)
      const updated = await webOrder(`updated-${token}@example.com`)
      await stampOrder(updated.id, -day + hour, hour)

      const page = await list({ search: token })
      expect(ids(page)).toEqual([updated.id, captured.id])
      expect(page.total).toBe(2)

      const searchOnly = await api.get('/tally/v1/orders', { headers, params: { search: token, perPage: 100 } })
      expect(ids(searchOnly.data).sort()).toEqual([updated.id, captured.id, unchanged.id].sort())
    })

    it('MA14: intersects modifiedAfter with the requested ids', async () => {
      const captured = await captureOnly()
      const updated = await webOrder()
      await stampOrder(updated.id, -day - hour, hour)
      const unchanged = await webOrder()
      const unrequested = await captureOnly()
      await stampOrder(unrequested.id, -day + hour)

      const page = await list({ ids: [captured.id, updated.id, unchanged.id].join(',') })
      expect(ids(page)).toEqual([captured.id, updated.id])
      expect(page.total).toBe(2)
    })
  },
})
