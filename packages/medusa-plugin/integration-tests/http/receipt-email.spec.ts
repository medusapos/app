import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import type { CommandEnvelope, OrderCreatePayload } from '@tallyui/core' with { 'resolution-mode': 'import' }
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
      const email = 'pos-admin@example.com'
      const password = 'integration-test-password'
      const user = await container.resolve(Modules.USER).createUsers({ email })
      const auth = container.resolve(Modules.AUTH)
      const { authIdentity, error } = await auth.register('emailpass', { body: { email, password } })
      expect(error).toBeUndefined()
      await auth.updateAuthIdentities({ id: authIdentity!.id, app_metadata: { user_id: user.id } })
      const login = await api.post('/auth/user/emailpass', { email, password })
      expect(login.status).toBe(200)
      headers = { Authorization: `Bearer ${login.data.token}`, 'X-Tally-Protocol': '1' }
    })
    afterEach(() => jest.restoreAllMocks())

    function command(overrides: Partial<OrderCreatePayload> = {}): CommandEnvelope<OrderCreatePayload> {
      const createdAt = new Date().toISOString()
      return {
        id: randomUUID(), type: 'order.create', version: 1, createdAt, deviceId: 'test-register', attempt: 1,
        payload: {
          clientOrderId: randomUUID(), createdAt, currency: 'EUR', pricesIncludeTax: true,
          lines: [{ clientLineId: randomUUID(), variantId: data.variantA, quantity: 1, unitPriceMinor: 1000 }],
          subtotalMinor: 840, taxMinor: 160, totalMinor: 1000,
          payments: [{ clientPaymentId: randomUUID(), method: 'cash', amountMinor: 1000 }],
          ...overrides,
        },
      }
    }

    function post(commands: unknown[], requestHeaders = headers) {
      return api.post('/tally/v1/commands', { commands }, { headers: requestHeaders, validateStatus: () => true })
    }

    async function sale() {
      const response = await post([command()])
      expect(response.data.results[0].status).toBe('applied')
      return response.data.results[0].serverRefs
    }

    function email(orderId: string, body: unknown) {
      return api.post(`/tally/v1/orders/${orderId}/receipt-email`, body, { headers, validateStatus: () => true })
    }

    it('emails the receipt of a till order through the email provider', async () => {
      const serverRefs = await sale()
      const response = await email(serverRefs.orderId, { email: 'buyer@example.com' })
      expect(response.status).toBe(202)
      expect(response.data).toEqual({ notificationId: expect.any(String), savedToBilling: false })
      const notifications = await container.resolve(Modules.NOTIFICATION).listNotifications({ resource_id: serverRefs.orderId })
      expect(notifications).toHaveLength(1)
      expect(notifications[0]).toMatchObject({
        id: response.data.notificationId, channel: 'email', to: 'buyer@example.com', template: 'tally-pos-receipt', status: 'success',
        data: {
          order: { displayId: serverRefs.displayId, totalMinor: 1000, items: [{ quantity: 1 }] },
          posTotals: { settlement: { totalMinor: 1000 } },
        },
      })
    })

    it.each([
      { tax: 'in the price', pricesIncludeTax: true, unitPriceMinor: 333, subtotalMinor: 839, taxMinor: 255, totalMinor: 1594, refundMinor: 333,
        lineMinor: 999, shipping: [{ name: 'Delivery', amountMinor: 595, taxStatus: 'taxable' as const, taxMinor: 95 }] },
      { tax: 'added', pricesIncludeTax: false, unitPriceMinor: 99, subtotalMinor: 297, taxMinor: 56, totalMinor: 353, refundMinor: 117,
        lineMinor: 353, shipping: [] },
    ])('emails the sale as it was sold after a return, tax $tax', async ({ pricesIncludeTax, unitPriceMinor, subtotalMinor, taxMinor, totalMinor, refundMinor,
      lineMinor, shipping }) => {
      const send = (type: string, payload: unknown) => ({ ...command(), type, payload })
      const session = { sessionId: randomUUID(), registerId: randomUUID() }
      const created = await post([send('register.session.open', { ...session, openedAt: new Date().toISOString(), countedFloatMinor: 1000 }),
        { ...command({ pricesIncludeTax, subtotalMinor, taxMinor, totalMinor,
          ...(shipping.length ? { shipping: shipping.map(charge => ({ ...charge, clientShippingId: randomUUID() })) } : {}),
          lines: [{ clientLineId: randomUUID(), variantId: data.variantB, quantity: 3, unitPriceMinor }],
          payments: [{ clientPaymentId: randomUUID(), method: 'cash', amountMinor: totalMinor }] }), version: shipping.length ? 5 : 1 }])
      expect(created.data.results).toMatchObject([{ status: 'applied' }, { status: 'applied' }])
      const { orderId } = created.data.results[1].serverRefs
      const emailed = async () => {
        const response = await email(orderId, { email: 'buyer@example.com' })
        expect(response.status).toBe(202)
        return (await container.resolve(Modules.NOTIFICATION).retrieveNotification(response.data.notificationId)).data as Record<string, any>
      }
      const stored = async () => (await container.resolve(ContainerRegistrationKeys.QUERY).graph({
        entity: 'order', fields: ['total', 'items.id'], filters: { id: orderId } })).data[0]
      const before = await emailed()
      expect(before.order).toMatchObject({ totalMinor, taxTotalMinor: taxMinor, refundedMinor: 0,
        shippingTotalMinor: shipping.length ? 595 : 0, items: [{ quantity: 3, totalMinor: lineMinor, returnedQuantity: 0 }] })

      const { total, items } = await stored()
      const refund = await post([send('order.refund', { clientRefundId: randomUUID(), orderId, ...session,
        lines: [{ orderLineId: items![0]!.id, quantity: 1, restock: true }], shippingMinor: 0, adjustmentMinor: 0, totalMinor: refundMinor,
        destination: 'cash', reason: 'Wrong size', createdAt: new Date().toISOString() })])
      expect(refund.data.results).toMatchObject([{ status: 'applied' }])
      expect(Number((await stored()).total)).toBeLessThan(Number(total))
      const after = await emailed()
      expect(after).toEqual({ ...before,
        order: { ...before.order, refundedMinor: refundMinor, items: [{ ...before.order.items[0], returnedQuantity: 1 }] } })
    })

    it.each([
      { name: 'without shipping', taxMinor: 570, totalMinor: 3570, shippingTotalMinor: 0, shipping: [] },
      { name: 'with shipping', taxMinor: 683, totalMinor: 4278, shippingTotalMinor: 708,
        shipping: [{ name: 'Delivery', amountMinor: 595, taxStatus: 'taxable' as const, taxMinor: 113 }] },
    ])('leaves the shipping of a return made in Admin out of the email, a sale $name', async ({ taxMinor, totalMinor, shippingTotalMinor, shipping }) => {
      const created = await post([{ ...command({ pricesIncludeTax: false, subtotalMinor: 3000, taxMinor, totalMinor,
        ...(shipping.length ? { shipping: shipping.map(charge => ({ ...charge, clientShippingId: randomUUID() })) } : {}),
        lines: [{ clientLineId: randomUUID(), variantId: data.variantA, quantity: 3, unitPriceMinor: 1000 }],
        payments: [{ clientPaymentId: randomUUID(), method: 'cash', amountMinor: totalMinor }] }), version: shipping.length ? 5 : 1 }])
      expect(created.data.results).toMatchObject([{ status: 'applied' }])
      const { orderId } = created.data.results[0].serverRefs
      const emailed = async () => {
        const response = await email(orderId, { email: 'buyer@example.com' })
        expect(response.status).toBe(202)
        return (await container.resolve(Modules.NOTIFICATION).retrieveNotification(response.data.notificationId)).data as Record<string, any>
      }
      const stored = async () => (await container.resolve(ContainerRegistrationKeys.QUERY).graph({
        entity: 'order', fields: ['total', 'items.id', 'shipping_methods.id'], filters: { id: orderId } })).data[0]
      const before = await emailed()
      expect(before.order).toMatchObject({ totalMinor, taxTotalMinor: taxMinor, shippingTotalMinor, refundedMinor: 0,
        items: [{ quantity: 3, totalMinor: 3570, returnedQuantity: 0 }] })

      const sold = await stored()
      const admin = async (path: string, body: Record<string, unknown> = {}) => {
        const response = await api.post(path, body, { headers })
        expect(response.status).toBe(200)
        return response.data
      }
      const { return: { id } } = await admin('/admin/returns', { order_id: orderId, location_id: data.berlinId })
      const items = [{ id: sold.items![0]!.id, quantity: 1 }]
      await admin(`/admin/returns/${id}/request-items`, { items })
      await admin(`/admin/returns/${id}/shipping-method`, { shipping_option_id: data.berlinShippingOptionId, custom_amount: 4 })
      await admin(`/admin/returns/${id}/request`)
      await admin(`/admin/returns/${id}/receive`)
      await admin(`/admin/returns/${id}/receive-items`, { items })
      await admin(`/admin/returns/${id}/receive/confirm`)
      // Medusa's own total has moved: one unit less, the return's 4.00 with its tax more.
      const returned = await stored()
      expect(returned.shipping_methods).toHaveLength(shipping.length + 1)
      expect(Number(returned.total) - Number(sold.total)).toBeCloseTo(4.76 - 11.9, 2)
      expect(await emailed()).toEqual({ ...before,
        order: { ...before.order, items: [{ ...before.order.items[0], returnedQuantity: 1 }] } })
    })

    // Outside the region's countries the address stays in the order's metadata, with the till's key names.
    it.each(['DK', 'US'])('emails how the sale was paid, its note and the customer, billed in %s', async country => {
      const created = await post([{ ...command({ note: 'Gift wrap',
        customer: { email: 'ada@example.com', billing: { country, firstName: 'Ada', lastName: 'Byron', company: 'Engines Ltd', phone: '55781232' } },
        payments: [{ clientPaymentId: randomUUID(), method: 'cash', amountMinor: 1000, tenderedMinor: 2000, changeMinor: 1000, reference: 'ref-1' }],
      }), version: 11 }])
      expect(created.data.results).toMatchObject([{ status: 'applied' }])
      const response = await email(created.data.results[0].serverRefs.orderId, { email: 'buyer@example.com' })
      expect(response.status).toBe(202)
      const { data: stored } = await container.resolve(Modules.NOTIFICATION).retrieveNotification(response.data.notificationId)
      expect((stored as Record<string, any>).order).toMatchObject({ note: 'Gift wrap', customer: { name: 'Ada Byron', company: 'Engines Ltd' } })
      expect((stored as Record<string, any>).order.payments).toEqual([
        { method: 'cash', methodId: null, amountMinor: 1000, tenderedMinor: 2000, changeMinor: 1000 }])
      expect(JSON.stringify(stored)).not.toMatch(/ref-1|55781232|ada@example/)
    })

    it('accepts saveToBilling without changing the order', async () => {
      const { orderId } = await sale()
      const query = container.resolve(ContainerRegistrationKeys.QUERY)
      const before = await query.graph({ entity: 'order', fields: ['email'], filters: { id: orderId } })
      const response = await email(orderId, { email: 'buyer@example.com', saveToBilling: true })
      expect(response.status).toBe(202)
      expect(response.data).toMatchObject({ savedToBilling: false })
      const after = await query.graph({ entity: 'order', fields: ['email'], filters: { id: orderId } })
      expect(after.data[0].email).toBe(before.data[0].email)
    })

    it('refuses an invalid address with no notification', async () => {
      const { orderId } = await sale()
      const response = await email(orderId, { email: 'not-an-email' })
      expect(response.status).toBe(400)
      expect(response.data).toMatchObject({ code: 'invalid_payload' })
      expect(await container.resolve(Modules.NOTIFICATION).listNotifications({ resource_id: orderId })).toEqual([])
    })

    describe('clientEmailId', () => {
      const to = 'buyer@example.com'
      type Provider = { send(notification: { to: string }): Promise<object> }
      let orderId: string
      let provider: jest.SpyInstance
      beforeEach(async () => {
        ({ orderId } = await sale())
        // The provider itself: its calls are the emails that go out, and a failed send is this provider refusing one.
        const { notificationProviderService_: providers } = container.resolve(Modules.NOTIFICATION) as unknown as {
          notificationProviderService_: { retrieveProviderRegistration(id: string): Provider } }
        provider = jest.spyOn(providers.retrieveProviderRegistration('local'), 'send')
      })
      const press = async (clientEmailId?: string, address = to, order = orderId) => {
        const { status, data: body } = await email(order, { email: address, clientEmailId })
        return { status, id: body.notificationId, code: body.code }
      }
      const change = (id: string, minutesAgo: number) => container.resolve(ContainerRegistrationKeys.PG_CONNECTION)('notification')
        .where({ id }).update({ status: 'pending', created_at: new Date(Date.now() - minutesAgo * 60_000) })

      it('sends one receipt per id, however many receipts the order already has', async () => {
        await container.resolve(Modules.NOTIFICATION).createNotifications(Array.from({ length: 20 }, () => (
          { to, channel: 'email', template: 'tally-pos-receipt', trigger_type: 'tally.receipt_email', resource_id: orderId, data: {} })))
        provider.mockClear()
        const first = await press('K')
        expect(first).toMatchObject({ status: 202, id: expect.any(String) })
        expect(await press('K')).toEqual(first)
        expect(provider).toHaveBeenCalledTimes(1)
        const second = await press('L')
        expect(second.status).toBe(202)
        expect(second.id).not.toBe(first.id)
        expect(provider).toHaveBeenCalledTimes(2)
      })

      it.each([1, 2])('sends again after the provider refused it %s time(s), then no more', async refusals => {
        for (let count = 0; count < refusals; count++) {
          provider.mockRejectedValueOnce(new Error('provider down'))
          expect(await press('K')).toMatchObject({ status: 502, code: 'receipt_email_failed' })
        }
        const sent = await press('K')
        expect(sent.status).toBe(202)
        expect(await container.resolve(Modules.NOTIFICATION).retrieveNotification(sent.id)).toMatchObject({ status: 'success' })
        expect(await press('K')).toEqual(sent)
        expect(provider).toHaveBeenCalledTimes(refusals + 1)
      })

      it('waits for a send that is under way, and sends again once it is older than 5 minutes', async () => {
        const first = await press('K')
        await change(first.id, 4)
        expect(await press('K')).toMatchObject({ status: 502, code: 'receipt_email_failed' })
        expect(provider).toHaveBeenCalledTimes(1)
        await change(first.id, 6)
        const again = await press('K')
        expect(again.status).toBe(202)
        expect(again.id).not.toBe(first.id)
        expect(await press('K')).toEqual(again)
        expect(provider).toHaveBeenCalledTimes(2)
      })

      it('keeps one id apart for another address, another order and a longer id', async () => {
        const other = (await sale()).orderId
        const presses = [['abcd'], ['abcd', 'other@example.com'], ['abcd', to, other], ['abc']] as const
        const sent: Awaited<ReturnType<typeof press>>[] = []
        for (const args of presses) sent.push(await press(...args))
        expect(sent.map(answer => answer.status)).toEqual([202, 202, 202, 202])
        expect(new Set(sent.map(answer => answer.id)).size).toBe(4)
        expect(provider.mock.calls.map(([notification]) => notification.to)).toEqual([to, 'other@example.com', to, to])
        for (const [index, args] of presses.entries()) expect(await press(...args)).toEqual(sent[index])
        expect(provider).toHaveBeenCalledTimes(4)
      })

      it('sends every time without an id', async () => {
        const sent = [await press(), await press()]
        expect(sent.map(answer => answer.status)).toEqual([202, 202])
        expect(provider).toHaveBeenCalledTimes(2)
        for (const { id } of sent) {
          expect(await container.resolve(Modules.NOTIFICATION).retrieveNotification(id)).toMatchObject({ idempotency_key: null })
        }
      })

      it('answers 502 and sends nothing when the earlier tries cannot be read', async () => {
        jest.spyOn(container.resolve(Modules.NOTIFICATION), 'listNotifications').mockRejectedValueOnce(new Error('database down'))
        expect(await press('K')).toMatchObject({ status: 502, code: 'receipt_email_failed' })
        expect(provider).not.toHaveBeenCalled()
      })
    })

    it('answers 404 for an unknown order', async () => {
      const response = await email('order_unknown', { email: 'buyer@example.com' })
      expect(response.status).toBe(404)
      expect(response.data).toMatchObject({ code: 'order_not_found' })
    })

    it('answers 503 when the store has no email provider', async () => {
      const { orderId } = await sale()
      await container.resolve(ContainerRegistrationKeys.PG_CONNECTION)('notification_provider')
        .whereRaw('? = any(channels)', ['email']).update({ is_enabled: false })
      const response = await email(orderId, { email: 'buyer@example.com' })
      expect(response.status).toBe(503)
      expect(response.data).toMatchObject({ code: 'receipt_email_unavailable' })
      expect(await container.resolve(Modules.NOTIFICATION).listNotifications({ resource_id: orderId })).toEqual([])
    })

    it('answers 502 when the provider fails', async () => {
      const { orderId } = await sale()
      jest.spyOn(container.resolve(Modules.NOTIFICATION), 'createNotifications').mockRejectedValueOnce(new Error('provider down'))
      const response = await email(orderId, { email: 'buyer@example.com' })
      expect(response.status).toBe(502)
      expect(response.data).toMatchObject({ code: 'receipt_email_failed' })
    })
  },
})
