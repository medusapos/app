import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { ContainerRegistrationKeys, FeatureFlag } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import { expectNoAmountToPay, moneyNotSentHarness } from './money-not-sent-harness'

jest.setTimeout(240000)
FeatureFlag.setFlag('rbac', true)

medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app'), env: { MEDUSA_FF_RBAC: 'true' },
  testSuite: ({ api, getContainer }) => {
    const { db, command, sell, refund, open, row, ledger, send, result, resolve, medusa, stripe } = moneyNotSentHarness({ api, getContainer })
    type Sale = Awaited<ReturnType<typeof sell>>
    type Item = ReturnType<typeof refund>
    const steps = () => require('../../.medusa/server/src/workflows/tally-order-refund/workflow') as typeof import('../../src/workflows/tally-order-refund/workflow')
    const cashSale = () => sell(3, 1000, 0)
    const unit = (sale: Sale) => refund(sale, 1, 1000)
    const returns = (sale: Sale) => db()('return').where({ order_id: sale.orderId })
    let headers: Record<string, string>, location: string
    beforeEach(async () => {
      const { email } = await db()('user').whereLike('email', 'refund-%@example.com').first('email')
      const login = await api.post('/auth/user/emailpass', { email, password: 'integration-test-password' })
      headers = { Authorization: `Bearer ${login.data.token}` }
      location = (await db()('stock_location').where({ name: 'Berlin' }).first('id')).id
    })
    async function post(url: string, body: Record<string, unknown> = {}) {
      const response = await api.post(url, body, { headers })
      expect(response.status).toBe(200)
      return response.data
    }
    const items = (id: string, quantity: number) => ({ items: [{ id, quantity }] })
    async function receive(id: string, lineId: string, quantity: number) {
      const route = `/admin/returns/${id}/receive`
      await post(route)
      await post(`${route}-items`, items(lineId, quantity))
      await post(`${route}/confirm`)
    }
    async function adminReturn(sale: Sale, requested = 1, received = requested, lineId = sale.lineId, metadata = {}) {
      const { return: { id } } = await post('/admin/returns', { order_id: sale.orderId, location_id: location, metadata })
      await post(`/admin/returns/${id}/request-items`, items(lineId, requested))
      await post(`/admin/returns/${id}/request`)
      if (received) await receive(id, lineId, received)
      return id as string
    }
    async function stop(sale: Sale, item = unit(sale), step: 'return' | 'receive' = 'return') {
      const fail = jest.spyOn(steps(), step === 'return' ? 'findOwnOpenReturn' : 'receiveStep').mockRejectedValueOnce(new Error('interrupted'))
      expect(await send(item)).toMatchObject({ id: item.id, code: 'needs_admin', reason: 'admin_check' })
      expect(fail).toHaveBeenCalledTimes(1)
      fail.mockRestore()
      expect(await row(item.id)).toMatchObject({ status: 'needs_admin', return_id: step === 'return' ? null : expect.any(String),
        received_at: null, money_started_at: null })
      return item
    }
    async function stock() {
      const levels = await db()('inventory_level').where({ location_id: location }).select('stocked_quantity')
      return levels.reduce((total, level) => total + Number(level.stocked_quantity), 0)
    }
    async function effects(sale: Sale) {
      return { stock: await stock(), returns: (await returns(sale)).map(r => [r.id, r.status]).sort(),
        money: (await medusa(sale)).map(r => [r.id, Number(r.amount)]), stripe: stripe(sale) }
    }
    async function parked(sale: Sale, item: Item, run = () => resolve(item.id, 'resume')) {
      const before = await effects(sale), prior = await row(item.id)
      await run()
      expect(await effects(sale)).toEqual(before)
      expect(await row(item.id)).toMatchObject({ id: prior.id, status: 'needs_admin', return_id: prior.return_id,
        received_at: null, money_started_at: null, medusa_refund_id: null, medusa_refunds: prior.medusa_refunds })
      const entry = await ledger(item.id)
      expect(entry).toMatchObject({ status: 'needs_admin', needs_admin_reason: { reason: 'goods_returned', refundId: prior.id,
        step: prior.return_id ? 'receive' : 'return' } })
      const message = entry.needs_admin_reason.message as string
      expect(message).toContain('This run moved no money and no stock.')
      expectNoAmountToPay(message)
      expect(await send(item)).toMatchObject({ id: item.id, code: 'needs_admin', reason: 'admin_check' })
      expect(await effects(sale)).toEqual(before)
      return message
    }
    async function applied(sale: Sale, item: Item, stockDelta = 1, returnDelta = 1) {
      const before = await effects(sale)
      await resolve(item.id, 'resume')
      const after = await effects(sale)
      expect(after.stock).toBe(before.stock + stockDelta)
      expect(after.returns).toHaveLength(before.returns.length + returnDelta)
      const current = await row(item.id)
      expect(current).toMatchObject({ status: 'applied', received_at: expect.any(Date) })
      expect(after.returns).toContainEqual([current.return_id, 'received'])
      expect(after.money).toEqual([...before.money, [current.medusa_refund_id, Number(item.payload.totalMinor) / 100]])
      expect(await result(item)).toMatchObject({ id: item.id, status: 'duplicate' })
      expect(await effects(sale)).toEqual(after)
    }
    function directions(message: string, item: Item, id: string, status: string) {
      const parts = [`Return ${id} is ${status}.`, 'This run moved no money and no stock.',
        `tally-ledger-resolve ${item.id} return ${id} same`, `tally-ledger-resolve ${item.id} return ${id} other`, `tally-ledger-resolve ${item.id} resume`]
      let offset = -1
      for (const part of parts) {
        expect(message.indexOf(part)).toBeGreaterThan(offset)
        offset = message.indexOf(part)
      }
    }

    it.each(['resume', 'interrupted', 'till retry', 'move'])('G1: %s sees the received Admin return before beginning its own', async way => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale), id = await adminReturn(sale)
      expect(await effects(sale)).toEqual({ stock: start + 1, returns: [[id, 'received']], money: [], stripe: [] })
      if (way === 'interrupted' || way === 'till retry') {
        await db()('tally_refund').where({ command_id: item.id }).update({ status: 'in_progress' })
        await db()('tally_command').where({ id: item.id }).update({ status: 'in_progress', needs_admin_reason: null,
          updated_at: db().raw("now() - interval '1 hour'") })
      }
      let run = () => resolve(item.id, 'resume')
      if (way === 'till retry') run = async () => {
        expect(await send(item)).toMatchObject({ id: item.id, code: 'needs_admin', reason: 'admin_check' })
      }
      if (way === 'move') {
        expect(await result(command('register.session.transition', { sessionId: sale.sessionId, status: 'closed',
          at: '2026-01-01T10:00:00.000Z', counted: { cash: 3100 } }))).toMatchObject({ status: 'applied' })
        const next = await open()
        run = async () => {
          await resolve(item.id, 'move', next.sessionId)
          expect((await row(item.id)).session_id).toBe(next.sessionId)
        }
      }
      directions(await parked(sale, item, run), item, id, 'received')
    })

    it('G2: a full Admin return leaves no room even after a different-goods note', async () => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale), id = await adminReturn(sale, 3)
      expect(await stock()).toBe(start + 3)
      directions(await parked(sale, item), item, id, 'received')
      await noteOther(sale, item, id)
      const message = await parked(sale, item)
      expect(message).toContain(`Order line ${sale.lineId} has 0 units left.`)
      expect(message).not.toContain(id)
    })

    it.each([false, true])('G3: a requested till return stays open when Admin received a unit (Admin also paid: %s)', async paid => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale, unit(sale), 'receive')
      const own = (await row(item.id)).return_id, id = await adminReturn(sale)
      if (paid) await post(`/admin/payments/${sale.system}/refund`, { amount: 10 })
      expect(await stock()).toBe(start + 1)
      const message = await parked(sale, item)
      directions(message, item, id, 'received')
      expect(message).toContain(`This run moved no money and no stock. Leave this refund's return ${own} open and do not receive it.`)
      expect(await returns(sale).where({ id: own }).first('status')).toEqual({ status: 'requested' })
    })

    it('G3: a return confirmed after the till requests its own is seen before receive', async () => {
      const sale = await cashSale(), item = await stop(sale), start = await stock(), request = steps().requestReturn
      let outside: string
      jest.spyOn(steps(), 'requestReturn').mockImplementationOnce(async (...args) => {
        await request(...args)
        outside = await adminReturn(sale)
      })
      expect(await effects(sale)).toEqual({ stock: start, returns: [], money: [], stripe: [] })
      await resolve(item.id, 'resume')
      const own = (await row(item.id)).return_id
      const after = await effects(sale)
      expect(after).toEqual({ stock: start + 1, returns: [[own, 'requested'], [outside!, 'received']].sort(), money: [], stripe: [] })
      expect((await ledger(item.id)).needs_admin_reason).toMatchObject({ step: 'receive', reason: 'goods_returned' })
      directions((await ledger(item.id)).needs_admin_reason.message, item, outside!, 'received')
      expect(await send(item)).toMatchObject({ code: 'needs_admin', reason: 'admin_check' })
      expect(await effects(sale)).toEqual(after)
    })

    it('G4: a requested return with an unknown tag within the clock allowance parks until cancelled', async () => {
      const sale = await cashSale(), item = await stop(sale), id = await adminReturn(sale, 1, 0, sale.lineId, { tally_refund_id: 'missing' })
      const change = db()('order_change').where({ return_id: id, change_type: 'return_request' })
      const { created_at } = await row(item.id)
      await change.clone().update({ confirmed_at: new Date(created_at.getTime() - 4 * 60_000) })
      const message = await parked(sale, item)
      directions(message, item, id, 'requested')
      expect(message).toContain(`Receive ${id} in Medusa first, or cancel it.`)
      await change.update({ confirmed_at: null })
      directions(await parked(sale, item), item, id, 'requested')
      await post(`/admin/returns/${id}/cancel`)
      await applied(sale, item)
    })

    it.each(['exchange', 'claim'])('G5: a confirmed %s with a unit inbound stays with Admin', async kind => {
      const sale = await cashSale(), item = await stop(sale), route = `/admin/${kind}s`
      const created = await post(route, { order_id: sale.orderId, ...(kind === 'claim' && { type: 'replace' }) })
      const base = `${route}/${created[kind].id}`
      await post(`${base}/inbound/items`, { ...items(sale.lineId, 1), location_id: location })
      if (kind === 'exchange') await post(`${base}/outbound/items`, { items: [{ variant_id: (await db()('product_variant').where({ sku: 'B' }).first()).id, quantity: 1 }] })
      await post(`${base}/request`)
      const { id } = await returns(sale).where({ [`${kind}_id`]: created[kind].id }).first()
      const message = await parked(sale, item)
      expect(message.toLowerCase()).toContain(`${kind} return ${id} is requested.`)
      expect(message).toContain('This refund stays parked. Settle the rest in Medusa Admin.')
      expect(message).not.toContain('tally-ledger-resolve')
    })

    async function noteOther(sale: Sale, item: Item, returnId: string) {
      const order = db()('order').where({ id: sale.orderId }), { metadata } = await order.clone().first()
      await order.update({ metadata: { ...metadata, tally_refund_returns: [
        { refundId: (await row(item.id)).id, returnId, goods: 'other', at: new Date().toISOString() },
      ] } })
    }

    it('G6: a return priced before the first attempt does not block a continuation ten minutes later', async () => {
      const sale = await cashSale(), id = await adminReturn(sale), item = await stop(sale)
      expect(await db()('order_change').where({ return_id: id, change_type: 'return_request' })
        .update({ confirmed_at: db().raw("confirmed_at - interval '10 minutes'") })).toBe(1)
      await applied(sale, item)
    })

    it('G6: a partly received return noted as different goods leaves the remaining unit available', async () => {
      const sale = await cashSale(), item = await stop(sale), id = await adminReturn(sale, 2, 1)
      directions(await parked(sale, item), item, id, 'partly received')
      await noteOther(sale, item, id)
      await applied(sale, item)
    })

    it.each([true, false])('G6: units returned by another till row allow resume (tag present: %s)', async tagged => {
      const sale = await cashSale(), item = await stop(sale), other = unit(sale)
      expect(await result(other)).toMatchObject({ status: 'applied' })
      const prior = await row(other.id)
      if (!tagged) await returns(sale).where({ id: prior.return_id }).update({ metadata: null })
      await applied(sale, item)
    })

    it('G6: another row accounts for only one of two units on an outside return', async () => {
      const sale = await sell(5, 1000, 0), item = await stop(sale), other = await stop(sale)
      const shared = await adminReturn(sale, 2), separate = await adminReturn(sale)
      await db()('tally_refund').where({ command_id: other.id }).update({ return_id: shared })
      const message = await parked(sale, item)
      for (const id of [shared, separate]) directions(message, item, id, 'received')
    })

    it.each([0, 1])('G7: a confirmed order edit leaves %d units for a refund of two', async quantity => {
      const sale = await cashSale(), item = await stop(sale, refund(sale, 2, 2000))
      // Medusa requires the fulfillment to be cancelled before the edit can reduce the sold quantity.
      const { data: [order] } = await getContainer().resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'order',
        fields: ['fulfillments.id'], filters: { id: sale.orderId } })
      await post(`/admin/orders/${sale.orderId}/fulfillments/${order.fulfillments![0]!.id}/cancel`)
      await post('/admin/order-edits', { order_id: sale.orderId })
      const edit = `/admin/order-edits/${sale.orderId}`
      await post(`${edit}/items/item/${sale.lineId}`, { quantity })
      await post(`${edit}/confirm`)
      const message = await parked(sale, item)
      expect(message).toContain(`Order line ${sale.lineId} has ${quantity} ${quantity === 1 ? 'unit' : 'units'} left.`)
      expect(message).toContain('This refund stays parked. Settle the rest in Medusa Admin.')
      expect(message).not.toContain('tally-ledger-resolve')
    })

    it.each(['recorded', 'missing marker', 'received by Admin'])('G8: own received return (%s) pays once', async state => {
      const sale = await cashSale(), item = unit(sale)
      if (state === 'received by Admin') {
        await stop(sale, item, 'receive')
        await receive((await row(item.id)).return_id, sale.lineId, 1)
      } else {
        const real = steps().receiveStep
        jest.spyOn(steps(), 'receiveStep').mockImplementationOnce(async (...args) => {
          await real(...args)
          throw new Error('interrupted after Medusa received')
        })
        expect(await send(item)).toMatchObject({ code: 'needs_admin', reason: 'admin_check' })
        if (state === 'recorded') await db()('tally_refund').where({ command_id: item.id }).update({ received_at: db().fn.now() })
        await adminReturn(sale)
      }
      await applied(sale, item, 0, 0)
    })

    async function saleDetails(orderId: string, session: Awaited<ReturnType<typeof open>>) {
      const { data: [order] } = await getContainer().resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'order',
        fields: ['items.id', 'items.variant_sku', 'payment_collections.payments.id'], filters: { id: orderId } })
      const ids = order.payment_collections!.flatMap(c => c!.payments!.map(p => p!.id))
      return { ...session, orderId, ids, system: ids[0], cards: [], lineId: order.items!.find(i => i!.variant_sku === 'A')!.id,
        secondLine: order.items!.find(i => i!.variant_sku === 'C')?.id }
    }

    async function twoLines() {
      const session = await open(), createdAt = '2026-01-01T08:00:00.000Z'
      const lines = await Promise.all(['A', 'C'].map(async sku => ({ clientLineId: randomUUID(),
        variantId: (await db()('product_variant').where({ sku }).first()).id, quantity: sku === 'A' ? 3 : 1, unitPriceMinor: 1000 })))
      const sale = await result(command('order.create', { clientOrderId: randomUUID(), createdAt, currency: 'EUR', pricesIncludeTax: true,
        sessionId: session.sessionId, lines, subtotalMinor: 3361, taxMinor: 639, totalMinor: 4000,
        payments: [{ clientPaymentId: randomUUID(), method: 'cash', amountMinor: 4000 }],
        display: { currency: 'EUR', exponent: 2, taxInclusive: true, subtotalMinor: 4000, discountMinor: 0, taxMinor: 639,
          totalMinor: 4000, orderDiscountMinor: 0, lines: lines.map(l => ({ clientLineId: l.clientLineId, amountMinor: l.quantity * 1000, discounts: [] })) },
        taxByRate: [{ ratePpm: 190000, code: 'VAT', netMinor: 3361, taxMinor: 639, grossMinor: 4000 }] }, 3))
      expect(sale.status).toBe('applied')
      return saleDetails(sale.serverRefs.orderId, session)
    }

    it.each([false, true])('G6/G9: an Admin return overlaps one of the requested lines: %s', async overlap => {
      const sale = await twoLines(), item = unit(sale)
      item.payload.lines = [{ orderLineId: sale.secondLine!, quantity: 1, restock: true },
        ...(overlap ? [{ orderLineId: sale.lineId, quantity: 1, restock: true }] : [])]
      item.payload.totalMinor = overlap ? 2000 : 1000
      await stop(sale, item)
      const id = await adminReturn(sale)
      if (overlap) directions(await parked(sale, item), item, id, 'received')
      else await applied(sale, item)
    })

    it('G9: a fulfilled storefront order parks after an Admin return', async () => {
      const { api_key: key } = await post('/admin/api-keys', { title: 'Storefront', type: 'publishable' })
      const channel = (await db()('store').first()).default_sales_channel_id
      await post(`/admin/api-keys/${key.id}/sales-channels`, { add: [channel] })
      const store = { headers: { 'x-publishable-api-key': key.token } }
      const { data: { cart } } = await api.post('/store/carts', { region_id: (await db()('region').where({ name: 'Europe' }).first()).id,
        email: 'web@example.com', items: [{ variant_id: (await db()('product_variant').where({ sku: 'A' }).first()).id, quantity: 3 }],
        shipping_address: { first_name: 'Web', last_name: 'Order', address_1: 'Alexanderplatz 3', city: 'Berlin', postal_code: '10178', country_code: 'de' } }, store)
      const option = await db()('shipping_option as o').join('service_zone as z', 'z.id', 'o.service_zone_id').where('z.name', 'Berlin Germany').first('o.id')
      await api.post(`/store/carts/${cart.id}/shipping-methods`, { option_id: option.id }, store)
      const { data: { payment_collection } } = await api.post('/store/payment-collections', { cart_id: cart.id }, store)
      await api.post(`/store/payment-collections/${payment_collection.id}/payment-sessions`, { provider_id: 'pp_system_default' }, store)
      const { data: completed } = await api.post(`/store/carts/${cart.id}/complete`, {}, store)
      expect(completed.type).toBe('order')
      const sale = await saleDetails(completed.order.id, await open())
      await post(`/admin/payments/${sale.system}/capture`)
      await post(`/admin/orders/${sale.orderId}/fulfillments`, { location_id: location, ...items(sale.lineId, 3) })
      const item = await stop(sale, refund(sale, 1, 1190)), id = await adminReturn(sale)
      directions(await parked(sale, item), item, id, 'received')
    })

    it('G9: neither the cash nor card part starts', async () => {
      const sale = await sell(3, 1000, 600), item = await stop(sale), id = await adminReturn(sale)
      expect((await row(item.id)).medusa_refunds).toHaveLength(2)
      directions(await parked(sale, item), item, id, 'received')
      for (const part of (await row(item.id)).medusa_refunds) expect(part).toMatchObject({ startedAt: null, refundId: null })
    })

    it('G10: an Admin return and payment park the refund before it begins its return', async () => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale), id = await adminReturn(sale)
      await post(`/admin/payments/${sale.system}/refund`, { amount: 10 })
      expect(await effects(sale)).toEqual({ stock: start + 1, returns: [[id, 'received']], money: [[expect.any(String), 10]], stripe: [] })
      directions(await parked(sale, item), item, id, 'received')
    })
  },
})
