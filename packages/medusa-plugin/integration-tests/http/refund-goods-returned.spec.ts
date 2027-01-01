import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { ContainerRegistrationKeys, FeatureFlag } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import { fakeStripe } from '../fake-stripe'
import { expectNoAmountToPay, moneyNotSentHarness } from './money-not-sent-harness'

jest.setTimeout(240000)
FeatureFlag.setFlag('rbac', true)

const REST = "The rest includes this refund's amount for the units that came back and any shipping or adjustment in it. Take off any money or store credit already given back for it. If other goods were given instead of those units, or a fee or delivery charge was added to the order, take off what they cost too, less any extra money the customer paid for them. If nothing is left, pay nothing."
const REQUESTED = 'A return that is only requested puts its units into stock when it is received.'

medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app'), env: { MEDUSA_FF_RBAC: 'true' },
  testSuite: ({ api, getContainer }) => {
    const { db, command, sell, refund, open, row, ledger, send, result, resolve, medusa, stripe, snapshot, sendInterrupted, first, undoFailed } = moneyNotSentHarness({ api, getContainer })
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
      // The client's own error holds its request in a circle, and jest cannot report that from a worker: the whole file then fails without a test name.
      const response = await api.post(url, body, { headers }).catch((error: { message: string, response?: { data: unknown } }) => {
        throw new Error(`POST ${url}: ${error.message} ${JSON.stringify(error.response?.data)}`)
      })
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
    // The payment a park message names: the first part of the plan that is not paid yet.
    const unpaidPayment = async (item: Item) => (await row(item.id)).medusa_refunds.find(p => !p.refundId)!.paymentId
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
      expect(message.split(REST)).toHaveLength(message.includes('ettle the rest in Medusa Admin') ? 2 : 1)
      expectNoAmountToPay(message)
      expect(await send(item)).toMatchObject({ id: item.id, code: 'needs_admin', reason: 'admin_check' })
      expect(await effects(sale)).toEqual(before)
      return message
    }
    async function applied(sale: Sale, item: Item, stockDelta = 1, returnDelta = 1, returnStatus = 'received') {
      const before = await effects(sale)
      await resolve(item.id, 'resume')
      const after = await effects(sale)
      expect(after.stock).toBe(before.stock + stockDelta)
      expect(after.returns).toHaveLength(before.returns.length + returnDelta)
      const current = await row(item.id)
      expect(current).toMatchObject({ status: 'applied', received_at: expect.any(Date) })
      expect(after.returns).toContainEqual([current.return_id, returnStatus])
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
    const beginOwn = async (sale: Sale, item: Item) => steps().beginReturn(getContainer(), {
      orderId: sale.orderId, locationId: location, note: 'Wrong size', refundRowId: (await row(item.id)).id,
    })
    function ownerDirections(message: string, item: Item, owner: { id: string; command_id: string; return_id: string }) {
      expect(message).toContain(`Return ${owner.return_id} belongs to till refund ${owner.id} (command ${owner.command_id}).`)
      expect(message).toContain(`If that refund already covers this refund's goods, never run resume for this one: run tally-ledger-resolve ${item.id} end <who> <reason>. If this refund is for different units, use tally-ledger-resolve ${item.id} return ${owner.return_id} other.`)
      expect(message).not.toContain(`return ${owner.return_id} same`)
      expect(message).not.toContain(`Receive ${owner.return_id}`)
    }
    function partialDirections(message: string, item: Item, id: string) {
      expect(message).toContain(`Return ${id} is received. It holds only part of this refund's units.`)
      expect(message).toContain(`If none of them are this refund's goods, use tally-ledger-resolve ${item.id} return ${id} other. If some are, use neither command and never run resume: settle the rest in Medusa Admin, then run tally-ledger-resolve ${item.id} end <who> <reason>. ${REST}`)
      expect(message).not.toContain(`return ${id} same`)
    }

    it.each([
      ...['resume', 'interrupted', 'till retry', 'move'].map(way => ['G1', way]),
      ['J1', 'resume'], ['J1/J2', 'interrupted'], ['J1/J2', 'till retry'], ['J1', 'move'], ['J3', 'resume'],
    ])('%s: %s sees the return finished in Admin before beginning its own', async (test, way) => {
      const sale = await sell(test === 'J3' ? 1 : 3, 1000, 0), start = await stock(), item = await stop(sale)
      let id: string
      if (test === 'G1') id = await adminReturn(sale)
      else {
        id = await beginOwn(sale, item)
        await post(`/admin/returns/${id}/request-items`, items(sale.lineId, 1))
        await post(`/admin/returns/${id}/request`)
        await receive(id, sale.lineId, 1)
      }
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
      const message = await parked(sale, item, run)
      if (test === 'J3') {
        expect(message).toContain(`Return ${id} is received.`)
        expect(message).toContain(`If return ${id} holds this refund's goods, use tally-ledger-resolve ${item.id} return ${id} same. If not, leave this refund parked and settle the rest in Medusa Admin. ${REST}`)
        expect(message).not.toMatch(/other(?! goods)/)
      } else directions(message, item, id, 'received')
      if (test !== 'G1') {
        await pending(sale, -10)
        await mark(sale, item, id, 'same')
        await applied(sale, item, 0, 0)
        await pending(sale, 0)
      }
    })

    it('G2: a full Admin return leaves no room even after a different-goods note', async () => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale), id = await adminReturn(sale, 3)
      expect(await stock()).toBe(start + 3)
      const first = await parked(sale, item)
      expect(first).toContain(`Return ${id} is received.`)
      expect(first).toContain(`If return ${id} holds this refund's goods, use tally-ledger-resolve ${item.id} return ${id} same. If not, settle the rest in Medusa Admin, then run tally-ledger-resolve ${item.id} end <who> <reason>. ${REST}`)
      expect(first).not.toMatch(/other(?! goods)/)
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

    it.each([['G5/H9', 'exchange'], ['G5/H9', 'claim'], ['J27', 'exchange']])('%s: a confirmed %s with a unit inbound stays with Admin', async (test, kind) => {
      const sale = await cashSale(), item = await stop(sale), route = `/admin/${kind}s`
      const created = await post(route, { order_id: sale.orderId, ...(kind === 'claim' && { type: 'replace' }) })
      const base = `${route}/${created[kind].id}`
      await post(`${base}/inbound/items`, { ...items(sale.lineId, 1), location_id: location })
      if (kind === 'exchange') await post(`${base}/outbound/items`, { items: [{ variant_id: (await db()('product_variant').where({ sku: 'B' }).first()).id, quantity: 1 }] })
      await post(`${base}/request`)
      const { id } = await returns(sale).where({ [`${kind}_id`]: created[kind].id }).first()
      const ordinary = test === 'J27' ? await adminReturn(sale) : null
      const message = await parked(sale, item)
      expect(message).toContain(`${kind === 'exchange' ? 'Exchange' : 'Claim'} return ${id} is requested.`)
      if (ordinary) {
        expect(message).toContain(`Return ${ordinary} is received.`)
        expect(message).toContain(`If return ${ordinary} holds this refund's goods, use tally-ledger-resolve ${item.id} return ${ordinary} same. If not, settle the rest in Medusa Admin, then run tally-ledger-resolve ${item.id} end <who> <reason>. ${REST}`)
        expect(message).not.toMatch(/other(?! goods)/)
        expect(message).not.toContain(`return ${id} same`)
        await mark(sale, item, ordinary, 'same')
        const before = await effects(sale)
        await resolve(item.id, 'resume')
        await expectBalancePark(sale, item, before, '4.05')
        return
      }
      expect(message).toContain(`Settle the rest in Medusa Admin, then run tally-ledger-resolve ${item.id} end <who> <reason>. ${REST}`)
      expect(message).not.toMatch(/tally-ledger-resolve \S+ (?!end)/)
      await receive(id, sale.lineId, 1)
      await refused(sale, item.id, /exchange or claim/, id, 'same')
      await mark(sale, item, id, 'other')
      await applied(sale, item)
    })

    async function noteOther(sale: Sale, item: Item, returnId: string) {
      const order = db()('order').where({ id: sale.orderId }), { metadata } = await order.clone().first()
      await order.update({ metadata: { ...metadata, tally_refund_returns: [
        { refundId: (await row(item.id)).id, returnId, goods: 'other', at: new Date().toISOString() },
      ] } })
    }

    it('G6/J6: a return priced before the first attempt does not block a continuation ten minutes later', async () => {
      const sale = await cashSale(), id = await adminReturn(sale), item = await stop(sale)
      expect(await db()('order_change').where({ return_id: id, status: 'confirmed' }).whereIn('change_type', ['return_request', 'return_receive'])
        .update({ confirmed_at: db().raw("confirmed_at - interval '10 minutes'") })).toBe(2)
      await applied(sale, item)
      await pending(sale, -10)
    })

    it('G6: a partly received return noted as different goods leaves the remaining unit available', async () => {
      const sale = await cashSale(), item = await stop(sale), id = await adminReturn(sale, 2, 1)
      directions(await parked(sale, item), item, id, 'partly received')
      await noteOther(sale, item, id)
      await applied(sale, item)
    })

    it.each(['tag and return id', 'return id', 'tag'])('G6/J8: another till row finished after the stop (known by its %s)', async known => {
      const sale = await cashSale(), item = await stop(sale), other = unit(sale)
      expect(await result(other)).toMatchObject({ status: 'applied' })
      const prior = await row(other.id)
      if (known === 'return id') await returns(sale).where({ id: prior.return_id }).update({ metadata: null })
      if (known === 'tag') await db()('tally_refund').where({ id: prior.id }).update({ return_id: null })
      ownerDirections(await parked(sale, item), item, prior)
      await mark(sale, item, prior.return_id, 'other')
      await applied(sale, item)
      await pending(sale, 0)
    })

    it('G6: another row accounts for only one of two units on an outside return', async () => {
      const sale = await sell(5, 1000, 0), item = await stop(sale), other = await stop(sale)
      const shared = await adminReturn(sale, 2), separate = await adminReturn(sale)
      await db()('tally_refund').where({ command_id: other.id }).update({ return_id: shared })
      const message = await parked(sale, item)
      ownerDirections(message, item, await row(other.id))
      directions(message, item, separate, 'received')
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
      const { id } = await db()('order_change').where({ order_id: sale.orderId, change_type: 'edit', status: 'confirmed' }).first()
      expect(message).toContain(`Order edit ${id} took units of this refund's lines off the order.`)
      expect(message).toContain(`Fulfillment ${order.fulfillments![0]!.id} with units of this refund's lines was cancelled.`)
      expect(message).not.toMatch(/tally-ledger-resolve \S+ (?!end)/)
      expect(message).toContain(`Settle the rest in Medusa Admin, then run tally-ledger-resolve ${item.id} end <who> <reason>. ${REST}`)
      await refused(sale, item.id, new RegExp(`has ${quantity} ${quantity === 1 ? 'unit' : 'units'} left;`), id, 'other')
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
        secondLine: order.items!.find(i => i!.variant_sku !== 'A')?.id }
    }

    async function twoLines(second = 'C') {
      const session = await open(), createdAt = '2026-01-01T08:00:00.000Z'
      const lines = await Promise.all(['A', second].map(async sku => ({ clientLineId: randomUUID(),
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
      if (overlap) partialDirections(await parked(sale, item), item, id)
      else await applied(sale, item)
    })

    it('G9/H13: a fulfilled storefront order can record the Admin return and refund its manual payment', async () => {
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
      await mark(sale, item, id, 'same')
      await applied(sale, item, 0, 0)
    })

    it('G9/H13: neither part starts until the Admin return is recorded and resume runs', async () => {
      const sale = await sell(3, 1000, 600), item = await stop(sale), id = await adminReturn(sale)
      expect((await row(item.id)).medusa_refunds).toHaveLength(2)
      directions(await parked(sale, item), item, id, 'received')
      for (const part of (await row(item.id)).medusa_refunds) expect(part).toMatchObject({ startedAt: null, refundId: null })
      await mark(sale, item, id, 'same')
      const before = await effects(sale)
      await resolve(item.id, 'resume')
      expect(await row(item.id)).toMatchObject({ status: 'applied', return_id: id })
      const parts = (await row(item.id)).medusa_refunds
      const amounts = (await medusa(sale)).map(r => [r.payment_id, r.id, Number(r.amount) * 100])
      expect(amounts.sort()).toEqual(parts.map(p => [p.paymentId, p.refundId, p.totalMinor]).sort())
      expect(amounts).toHaveLength(2)
      expect(amounts.reduce((sum, entry) => sum + Number(entry[2]), 0)).toBe(1000)
      expect(stripe(sale)).toEqual([expect.objectContaining({ amount: parts.find(p => p.paymentId === sale.cards[0].id)!.totalMinor })])
      expect(await effects(sale)).toMatchObject({ stock: before.stock, returns: before.returns })
    })

    it('G10/H2: resume parks for the Admin payment and apply records it once', async () => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale), id = await adminReturn(sale)
      await post(`/admin/payments/${sale.system}/refund`, { amount: 10 })
      expect(await effects(sale)).toEqual({ stock: start + 1, returns: [[id, 'received']], money: [[expect.any(String), 10]], stripe: [] })
      directions(await parked(sale, item), item, id, 'received')
      await mark(sale, item, id, 'same')
      const before = await effects(sale)
      await resolve(item.id, 'resume')
      expect(await ledger(item.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { reason: 'refund_unrecorded' } })
      expect(await effects(sale)).toEqual(before)
      const [{ id: paid }] = await medusa(sale)
      await resolve(item.id, 'apply', paid)
      expect(await row(item.id)).toMatchObject({ status: 'applied', return_id: id, medusa_refund_id: paid })
      expect(await effects(sale)).toEqual(before)
      await pending(sale, 0)
    })

    async function pending(sale: Sale, amount: number) {
      const response = await api.get(`/admin/orders/${sale.orderId}?fields=id,summary`, { headers })
      expect(Number(response.data.order.summary.pending_difference)).toBe(amount)
    }

    async function refused(sale: Sale, commandId: string, reason: RegExp | string, ...words: string[]) {
      const before = await snapshot(sale), entry = await ledger(commandId), medusaBefore = await effects(sale)
      // A Medusa workflow can throw a plain object, which rejects.toThrow doesn't take for an error.
      const failure = await resolve(commandId, 'return', ...words).then(() => undefined, error => error)
      expect(failure?.message).toMatch(reason)
      expect(await snapshot(sale)).toEqual(before)
      expect(await ledger(commandId)).toEqual(entry)
      expect(await effects(sale)).toEqual(medusaBefore)
    }

    const twice = (units: number) => units === 1 ? 'Resume will return one more unit and pay for it. Receive will return one more unit too, and pay nothing.'
      : `Resume will return ${units} more units and pay for them. Receive will return ${units} more units too, and pay nothing.`
    const broughtBack = (units: number) => `the customer brought back ${units === 1 ? 'a second unit' : `${units} other units`}`
    const inNone = (units: number) => `the customer brought back ${units === 1 ? 'one more unit, which is' : `${units} more units, which are`} in none of them`
    const STANDS = "all of this refund's units are part of another fulfillment that still stands"

    async function mark(sale: Sale, item: Item, id: string, goods: 'same' | 'other') {
      const prior = await row(item.id), reason = (await ledger(item.id)).needs_admin_reason
      const before = await effects(sale)
      const log = jest.spyOn(getContainer().resolve(ContainerRegistrationKeys.LOGGER), 'info')
      await resolve(item.id, 'return', id, goods)
      const after = await effects(sale)
      expect(after).toMatchObject({ stock: before.stock, money: before.money, stripe: before.stripe })
      expect(after.returns).toHaveLength(before.returns.length)
      if (goods === 'other') expect(after.returns).toEqual(before.returns)
      else expect(after.returns).toContainEqual([id, before.returns.find(r => r[0] === id)![1]])
      const current = await row(item.id)
      if (goods === 'other' && before.returns.some(([id, status]) => id === prior.return_id && status === 'canceled'))
        expect(current).toEqual({ ...prior, return_id: null, updated_at: expect.any(Date) })
      else if (goods === 'other') expect(current).toEqual(prior)
      else expect(current).toEqual({ ...prior, return_id: id, received_at: expect.any(Date), updated_at: expect.any(Date) })
      const { metadata } = await db()('order').where({ id: sale.orderId }).first()
      const notes = metadata.tally_refund_returns.filter(n => n.refundId === prior.id && n.returnId === id && n.goods === goods)
      expect(notes).toEqual([expect.objectContaining({ at: expect.any(String) })])
      const entry = await ledger(item.id), resume = `tally-ledger-resolve ${item.id} resume`
      expect(entry.status).toBe('needs_admin')
      if (reason?.reason === 'goods_returned') {
        expect(entry.needs_admin_reason).toMatchObject({ ...reason, step: goods === 'same' ? 'refund' : reason.step,
          message: expect.stringContaining(resume) })
        if (goods === 'same') {
          for (const text of [id, 'moved no money', `If the customer is still owed this refund, run ${resume}: it pays. If Medusa already shows this refund's money, run tally-ledger-resolve ${item.id} apply <medusaRefundId>. If the customer was already paid another way, run neither: leave this refund parked; a manager can end it on the till that made it.`])
            expect(entry.needs_admin_reason.message).toContain(text)
        }
      } else expect(entry.needs_admin_reason).toEqual(reason)
      const units = prior.lines.reduce((sum, line) => sum + line.quantity, 0)
      const warning = goods === 'same' ? 'Before you resume, check that the customer was not already paid another way.' : twice(units)
      for (const text of [id, goods === 'same' ? 'Goods recorded from return' : 'recorded as other goods', 'moved no money and no stock', resume, warning])
        expect(log).toHaveBeenCalledWith(expect.stringContaining(text))
      const printed = log.mock.calls.map(([text]) => text).join('\n')
      log.mockRestore()
      // O1 to O6 check which of the two sentences about the customer's units is used.
      const conditions = id.startsWith('ful_') ? [STANDS] : [broughtBack(units), inNone(units)]
      if (goods === 'other') expect(conditions.filter(text => printed.includes(`se other only when ${text}.`))).toHaveLength(1)
      if (reason?.reason === 'goods_returned' && goods === 'other')
        expect(entry.needs_admin_reason.message).toBe(printed.split('This command moved no money and no stock. ')[1])
      return printed
    }

    async function resend(sale: Sale, item: Item, done = false) {
      const before = await snapshot(sale), medusaBefore = await effects(sale)
      if (done) expect(await result(item)).toEqual({ ...(await ledger(item.id)).result, status: 'duplicate' })
      else expect(await send(item)).toMatchObject({ id: item.id, code: 'needs_admin', reason: 'admin_check' })
      expect(await snapshot(sale)).toEqual(before)
      expect(await effects(sale)).toEqual(medusaBefore)
    }

    it('H1: record the Admin unit, finish once, and refund a second unit normally', async () => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale), id = await adminReturn(sale)
      await parked(sale, item)
      await mark(sale, item, id, 'same')
      await resend(sale, item)
      await applied(sale, item, 0, 0)
      expect(await effects(sale)).toEqual({ stock: start + 1, returns: [[id, 'received']], money: [[expect.any(String), 10]], stripe: [] })
      await pending(sale, 0)
      await resend(sale, item, true)
      expect(await result(unit(sale))).toMatchObject({ status: 'applied', refund: { totalMinor: 1000 } })
      expect(await stock()).toBe(start + 2)
      expect(await returns(sale)).toHaveLength(2)
      expect((await medusa(sale)).map(r => Number(r.amount))).toEqual([10, 10])
      await pending(sale, 0)
    })

    it.each(['requested', 'receiving', 'cancelled', 'order edit'])('H3: release the till return (%s) before recording the Admin unit', async state => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale, unit(sale), 'receive')
      const own = (await row(item.id)).return_id, id = await adminReturn(sale)
      await parked(sale, item)
      if (state === 'receiving') await post(`/admin/returns/${own}/receive`)
      if (state === 'cancelled') await post(`/admin/returns/${own}/cancel`)
      if (state === 'order edit') {
        await post('/admin/order-edits', { order_id: sale.orderId })
        await refused(sale, item.id, /already has an existing active order change/, id, 'same')
        expect((await api.delete(`/admin/order-edits/${sale.orderId}`, { headers })).status).toBe(200)
      }
      await mark(sale, item, id, 'same')
      expect(await returns(sale).where({ id: own }).first()).toMatchObject({ status: 'canceled' })
      expect(await db()('order_change').where({ return_id: own, change_type: 'return_receive' })
        .whereIn('status', ['pending', 'requested']).whereNull('deleted_at')).toHaveLength(0)
      await applied(sale, item, 0, 0)
      expect(await stock()).toBe(start + 1)
      await pending(sale, 0)
    })

    it('H3: release the tagged open draft left by an interrupted begin', async () => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale)
      const begin = steps().beginReturn
      let id: string, own: string
      jest.spyOn(steps(), 'beginReturn').mockImplementationOnce(async (...args) => {
        id = await adminReturn(sale)
        own = await begin(...args)
        throw new Error('interrupted before recording the begun return')
      })
      await resolve(item.id, 'resume')
      expect(await row(item.id)).toMatchObject({ status: 'needs_admin', return_id: null })
      expect(await returns(sale).where({ id: own! }).first()).toMatchObject({ status: 'open' })
      await resolve(item.id, 'return', id!, 'same')
      expect(await returns(sale).where({ id: own! }).whereNull('deleted_at').whereIn('status', ['open', 'requested'])).toEqual([])
      expect(await row(item.id)).toMatchObject({ status: 'needs_admin', return_id: id!, received_at: expect.any(Date) })
      expect(await stock()).toBe(start + 1)
      expect(await medusa(sale)).toEqual([])
      await applied(sale, item, 0, 0)
    })

    it('H3: a stop after Medusa cancels the till return can be retried on the original parked rows', async () => {
      const sale = await cashSale(), item = await stop(sale, unit(sale), 'receive'), id = await adminReturn(sale)
      await parked(sale, item)
      const own = (await row(item.id)).return_id
      const before = await snapshot(sale), medusaBefore = await effects(sale)
      const reads: string[] = [], writes: string[] = []
      let transaction: string | undefined
      function observe(query: { sql: string; __knexTxId?: string }) {
        if (query.sql.includes('pg_try_advisory_xact_lock')) transaction = query.__knexTxId
        if (!transaction || query.__knexTxId !== transaction) return
        if (query.sql.startsWith('select')) reads.push(query.sql)
        if (query.sql.startsWith('update')) writes.push(query.sql)
      }
      const cancel = steps().cancelUnreceivedReturn
      jest.spyOn(steps(), 'cancelUnreceivedReturn').mockImplementationOnce(async (...args) => {
        await cancel(...args)
        // The resolver has read both parked records under its lock and is still before its first write.
        expect(reads).toEqual(expect.arrayContaining([expect.stringMatching(/from "tally_refund"/), expect.stringMatching(/from "tally_command"/)]))
        expect(writes).toEqual([])
        throw new Error('stopped after Medusa cancelled the return')
      })
      db().on('query', observe)
      try {
        await expect(resolve(item.id, 'return', id, 'same')).rejects.toThrow('stopped after Medusa cancelled the return')
      } finally { db().off('query', observe) }
      expect(await snapshot(sale)).toEqual(before)
      expect(await effects(sale)).toEqual({ ...medusaBefore, returns: [[own, 'canceled'], [id, 'received']].sort() })
      await mark(sale, item, id, 'same')
      await applied(sale, item, 0, 0)
    })

    it.each(['resume', 'another return', 'correct to same'])('H4: mark different goods, then %s', async next => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale), id = await adminReturn(sale)
      await parked(sale, item)
      await mark(sale, item, id, 'other')
      await mark(sale, item, id, 'other')
      await resend(sale, item)
      if (next === 'another return') {
        const second = await adminReturn(sale), message = await parked(sale, item)
        expect(message).not.toContain(id)
        directions(message, item, second, 'received')
        return
      }
      const same = next === 'correct to same'
      if (same) await mark(sale, item, id, 'same')
      await applied(sale, item, same ? 0 : 1, same ? 0 : 1)
      expect(await stock()).toBe(start + (same ? 1 : 2))
      await pending(sale, same ? 0 : -10)
      await resend(sale, item, true)
    })

    it('H5: all three units are back, so only same fits', async () => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale), id = await adminReturn(sale, 3)
      await parked(sale, item)
      await refused(sale, item.id, /do not fit/, id, 'other')
      await mark(sale, item, id, 'same')
      await applied(sale, item, 0, 0)
      expect(await stock()).toBe(start + 3)
    })

    it('H6: a return with neither unit received can only be marked as different goods', async () => {
      const sale = await cashSale(), item = await stop(sale), id = await adminReturn(sale, 2, 0)
      directions(await parked(sale, item), item, id, 'requested')
      await refused(sale, item.id, /receive .* in Medusa first/i, id, 'same')
      await mark(sale, item, id, 'other')
      await applied(sale, item)
    })

    it.each(['same', 'other'] as const)('H6: one of two requested units is back and can be marked %s', async choice => {
      const sale = await cashSale(), item = await stop(sale), id = await adminReturn(sale, 2, 1)
      directions(await parked(sale, item), item, id, 'partly received')
      await mark(sale, item, id, choice)
      if (choice === 'other') return applied(sale, item)
      const before = await effects(sale)
      await resolve(item.id, 'resume')
      expect(await effects(sale)).toEqual({ ...before, money: [[(await row(item.id)).medusa_refund_id, 10]] })
      expect(await row(item.id)).toMatchObject({ status: 'applied', return_id: id })
    })

    it.each(['two units', 'two lines'])('H7: one returned unit cannot cover %s', async kind => {
      const sale = await twoLines(), item = refund(sale, 2, 2000)
      if (kind === 'two lines') item.payload.lines = [sale.lineId, sale.secondLine!].map(orderLineId => ({ orderLineId, quantity: 1, restock: true }))
      await stop(sale, item, 'receive')
      const id = await adminReturn(sale)
      partialDirections(await parked(sale, item), item, id)
      await refused(sale, item.id, /too few received units.*Do not use other for it if some of its units are this refund's goods/, id, 'same')
      if (kind === 'two units') await mark(sale, item, id, 'other')
    })

    it.each([['J10', 1], ['J11', 2]] as const)('H8/%s: two parked refunds share at most the %i Admin units received', async (_test, quantity) => {
      const sale = await cashSale(), start = await stock(), first = await stop(sale), second = await stop(sale)
      const id = await adminReturn(sale, quantity)
      await parked(sale, first)
      await parked(sale, second)
      await mark(sale, first, id, 'same')
      if (quantity === 2) {
        directions(await parked(sale, second), second, id, 'received')
        await mark(sale, second, id, 'same')
      } else await refused(sale, second.id, /too few received units/, id, 'same')
      await applied(sale, first, 0, 0)
      if (quantity === 1) {
        ownerDirections(await parked(sale, second), second, await row(first.id))
        await refused(sale, second.id, /too few received units/, id, 'same')
        await mark(sale, second, id, 'other')
      }
      await applied(sale, second, quantity === 2 ? 0 : 1, quantity === 2 ? 0 : 1)
      expect(await stock()).toBe(start + 2)
      expect(await returns(sale)).toHaveLength(quantity === 2 ? 1 : 2)
      expect((await medusa(sale)).map(r => Number(r.amount))).toEqual([10, 10])
      await pending(sale, 0)
    })

    it.each(['other order', 'unknown', 'cancelled', 'draft', 'till tag', 'till return id'])('H10: refuse a return from %s', async state => {
      const sale = await cashSale(), item = await stop(sale)
      let id: string
      if (state === 'other order') id = await adminReturn(await cashSale())
      else if (state === 'unknown') id = 'ret_missing'
      else if (state === 'draft') id = (await post('/admin/returns', { order_id: sale.orderId, location_id: location })).return.id
      else if (state === 'cancelled') {
        id = await adminReturn(sale, 1, 0)
        await post(`/admin/returns/${id}/cancel`)
      } else {
        const other = unit(sale)
        expect(await result(other)).toMatchObject({ status: 'applied' })
        id = (await row(other.id)).return_id
        // Exercise both ways to identify a till-made return independently.
        if (state === 'till return id') await returns(sale).where({ id }).update({ metadata: null })
        else await db()('tally_refund').where({ command_id: other.id }).update({ return_id: null })
      }
      await refused(sale, item.id, /confirmed Admin return/, id, 'same')
      if (state.startsWith('till ')) await mark(sale, item, id, 'other')
      else await refused(sale, item.id, /confirmed Admin return/, id, 'other')
    })

    it.each(['received', 'no lines', 'money started', 'money recorded', 'part started', 'part recorded', 'row in progress'])(
      'H10: refuse a parked command with %s', async state => {
        const sale = await cashSale(), item = await stop(sale), id = await adminReturn(sale)
        const existing = await row(item.id)
        const plan = existing.medusa_refunds.map(p => ({ ...p, ...(state === 'part started' && { startedAt: new Date().toISOString() }),
          ...(state === 'part recorded' && { refundId: 'ref_recorded' }) }))
        await db()('tally_refund').where({ id: existing.id }).update({
          ...(state === 'received' && { received_at: db().fn.now() }), ...(state === 'no lines' && { lines: '[]' }),
          ...(state === 'money started' && { money_started_at: db().fn.now() }),
          ...(state === 'money recorded' && { medusa_refund_id: 'ref_recorded' }), medusa_refunds: JSON.stringify(plan),
          ...(state === 'row in progress' && { status: 'in_progress' }),
        })
        const reason = state === 'received' ? /already recorded/ : state === 'no lines' ? /no goods/
          : state === 'row in progress' ? /not an order.refund parked/ : /money has started or been recorded/
        await refused(sale, item.id, reason, id, 'same')
      })

    it('H10: the dispatcher refuses bad arguments, interrupted and applied refunds, and order.create', async () => {
      const sale = await cashSale(), item = await stop(sale), id = await adminReturn(sale)
      for (const words of [[], [id], [id, 'typo'], [id, 'same', 'extra']]) await refused(sale, item.id, /Usage:/, ...words)
      await db()('tally_command').where({ id: item.id }).update({ status: 'in_progress' })
      await refused(sale, item.id, /resume first/, id, 'same')
      const create = await db()('tally_command').where({ type: 'order.create' }).first('id')
      await db()('tally_command').where({ id: create.id }).update({ status: 'needs_admin' })
      await refused(sale, create.id, /return is for an order.refund/, id, 'same')
      const other = unit(sale)
      expect(await result(other)).toMatchObject({ status: 'applied' })
      await refused(sale, other.id, /applied, not needs_admin/, id, 'same')
    })

    it.each(['same first', 'move first', 'resume closed'])('H11: a closed session and an Admin return (%s)', async order => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale), id = await adminReturn(sale)
      await parked(sale, item)
      expect(await result(command('register.session.transition', { sessionId: sale.sessionId, status: 'closed',
        at: '2026-01-01T10:00:00.000Z', counted: { cash: 3100 } }))).toMatchObject({ status: 'applied' })
      await resolve(item.id, 'resume')
      expect((await ledger(item.id)).needs_admin_reason.reason).toBe('session_closed')
      const next = await open()
      if (order === 'move first') {
        await parked(sale, item, () => resolve(item.id, 'move', next.sessionId))
        expect((await row(item.id)).session_id).toBe(next.sessionId)
      }
      await mark(sale, item, id, 'same')
      if (order === 'resume closed') {
        const before = await effects(sale)
        await resolve(item.id, 'resume')
        expect(await ledger(item.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { reason: 'session_closed' } })
        expect(await effects(sale)).toEqual(before)
        return
      }
      if (order === 'same first') await resolve(item.id, 'move', next.sessionId)
      else await resolve(item.id, 'resume')
      expect(await row(item.id)).toMatchObject({ status: 'applied', return_id: id, session_id: next.sessionId })
      expect(await effects(sale)).toEqual({ stock: start + 1, returns: [[id, 'received']], money: [[expect.any(String), 10]], stripe: [] })
    })

    it('H12: while another refund holds the lock the till return stays requested; a second same is refused', async () => {
      const sale = await cashSale(), item = await stop(sale, unit(sale), 'receive'), id = await adminReturn(sale)
      const own = (await row(item.id)).return_id
      await parked(sale, item)
      await db().transaction(async trx => {
        await trx.raw("select pg_advisory_xact_lock(hashtext('tally_refund'), hashtext(?))", [sale.orderId])
        await refused(sale, item.id, /is in progress; try again/, id, 'same')
        expect(await returns(sale).where({ id: own }).first()).toMatchObject({ status: 'requested' })
      })
      await mark(sale, item, id, 'same')
      await refused(sale, item.id, /goods are already recorded/, id, 'same')
    })

    it.each([true, false])('H13: a non-restocking refund leaves the Admin stock decision alone (damaged: %s)', async damaged => {
      const sale = await cashSale(), start = await stock(), item = unit(sale)
      item.payload.lines = [{ orderLineId: sale.lineId, quantity: 1, restock: false }]
      await stop(sale, item)
      const id = await adminReturn(sale, 1, 0), base = `/admin/returns/${id}`
      await post(`${base}/receive`)
      await post(`${base}/${damaged ? 'dismiss' : 'receive'}-items`, items(sale.lineId, 1))
      await post(`${base}/receive/confirm`)
      await parked(sale, item)
      await mark(sale, item, id, 'same')
      await applied(sale, item, 0, 0)
      expect(await stock()).toBe(start + (damaged ? 0 : 1))
    })

    it.each(['empty', 'items'])('J4: the till draft still open in Admin (%s)', async state => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale), id = await beginOwn(sale, item)
      if (state === 'empty') {
        await applied(sale, item, 1, 0)
        expect((await row(item.id)).return_id).toBe(id)
      } else {
        await post(`/admin/returns/${id}/request-items`, items(sale.lineId, 1))
        await resolve(item.id, 'resume')
        expect(await ledger(item.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { step: 'return' } })
        expect((await ledger(item.id)).needs_admin_reason.reason).toBeUndefined()
        expect(await effects(sale)).toEqual({ stock: start, returns: [[id, 'open']], money: [], stripe: [] })
      }
      await pending(sale, 0)
    })

    it.each([1, 2])('J5: an old request has %i of its two units received after the stop', async received => {
      const sale = await cashSale(), start = await stock(), id = await adminReturn(sale, 2, 0), item = await stop(sale)
      const { created_at } = await row(item.id)
      const minutesBefore = (minutes: number) => new Date(created_at.getTime() - minutes * 60_000)
      await db()('order_change').where({ return_id: id, change_type: 'return_request' }).update({ confirmed_at: minutesBefore(40) })
      await db()('tally_refund').where({ command_id: item.id }).update({ created_at: minutesBefore(30) })
      await receive(id, sale.lineId, received)
      await db()('order_change').where({ return_id: id, change_type: 'return_receive' }).update({ confirmed_at: minutesBefore(29) })
      directions(await parked(sale, item), item, id, received === 2 ? 'received' : 'partly received')
      expect(await effects(sale)).toEqual({ stock: start + received, returns: [[id, received === 2 ? 'received' : 'partially_received']], money: [], stripe: [] })
      await pending(sale, -10 * received)
    })

    it.each([false, true])('J7: an old request alone does not count (receive draft: %s)', async draft => {
      const sale = await cashSale(), id = await adminReturn(sale, 1, 0)
      await db()('order_change').where({ return_id: id, change_type: 'return_request' })
        .update({ confirmed_at: db().raw("confirmed_at - interval '10 minutes'") })
      const item = await stop(sale)
      if (draft) {
        await post(`/admin/returns/${id}/receive`)
        const before = await effects(sale)
        await resolve(item.id, 'resume')
        expect(await effects(sale)).toEqual(before)
        expect((await ledger(item.id)).needs_admin_reason.reason).toBeUndefined()
        expect((await api.delete(`/admin/returns/${id}/receive`, { headers })).status).toBe(200)
      }
      await applied(sale, item)
      expect(await returns(sale).where({ id }).first('status')).toEqual({ status: 'requested' })
      await pending(sale, 0)
    })

    it('J9: a till refund that finished seconds before the stop was already priced', async () => {
      const sale = await cashSale(), start = await stock(), earlier = unit(sale)
      expect(await result(earlier)).toMatchObject({ status: 'applied' })
      const item = await stop(sale), first = await row(earlier.id), second = await row(item.id)
      const gap = second.created_at.getTime() - first.updated_at.getTime()
      expect(gap).toBeGreaterThanOrEqual(0)
      expect(gap).toBeLessThan(5 * 60_000)
      await applied(sale, item)
      expect(await stock()).toBe(start + 2)
      expect((await medusa(sale)).map(r => Number(r.amount))).toEqual([10, 10])
      await pending(sale, 0)
    })

    it.each(['J12 decrease', 'J13 increase', 'J13 other line'])('%s: check the edit before receiving and the balance before paying', async kind => {
      const other = kind.endsWith('other line'), increase = kind.endsWith('increase')
      const sale: Sale & { secondLine?: string } = other ? await twoLines() : await cashSale()
      const item = await stop(sale)
      const { data: [order] } = await getContainer().resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'order',
        fields: ['fulfillments.id'], filters: { id: sale.orderId } })
      const cancelled = order.fulfillments![0]!.id
      await post(`/admin/orders/${sale.orderId}/fulfillments/${cancelled}/cancel`)
      await post('/admin/order-edits', { order_id: sale.orderId })
      const edit = `/admin/order-edits/${sale.orderId}`
      await post(`${edit}/items/item/${other ? sale.secondLine : sale.lineId}`, { quantity: other ? 0 : increase ? 4 : 2 })
      await post(`${edit}/confirm`)
      await post(`/admin/orders/${sale.orderId}/fulfillments`, { location_id: location, ...items(sale.lineId, other ? 3 : increase ? 4 : 2) })
      if (!other && !increase) {
        const { id } = await db()('order_change').where({ order_id: sale.orderId, change_type: 'edit', status: 'confirmed' }).first()
        const message = await parked(sale, item)
        expect(message).toContain(`Order edit ${id} took units of this refund's lines off the order.`)
        expect(message).toContain(`If those are the goods the customer brought back, never run resume for this refund: settle the rest in Medusa Admin, then run tally-ledger-resolve ${item.id} end <who> <reason>. If not, use tally-ledger-resolve ${item.id} return ${id} other.`)
        expect(message).not.toContain(`return ${id} same`)
        await refused(sale, item.id, /order edit .* cannot be recorded as this refund's goods/i, id, 'same')
        cancelledDirections(message, item, [cancelled])
        await mark(sale, item, id, 'other')
      }
      const left = await parked(sale, item)
      cancelledDirections(left, item, [cancelled])
      expect(left).not.toContain('Order edit')
      await mark(sale, item, cancelled, 'other')
      if (increase) {
        const before = await effects(sale)
        await resolve(item.id, 'resume')
        const own = (await row(item.id)).return_id
        await expectBalancePark(sale, item, { ...before, stock: before.stock + 1, returns: [[own, 'received']] }, '0.00')
        const received = await effects(sale)
        await resolve(item.id, 'resume')
        await expectBalancePark(sale, item, received, '0.00')
        await pending(sale, 0)
      } else {
        await applied(sale, item)
        await pending(sale, -10)
      }
    })

    it.each(['one line', 'one line and other return', 'two lines'])('J14: partly received own return (%s)', async kind => {
      const sale: Sale & { secondLine?: string } = kind === 'two lines' ? await twoLines() : await cashSale()
      const start = await stock(), item = refund(sale, 2, 2000)
      if (kind === 'two lines') item.payload.lines = [sale.lineId, sale.secondLine!].map(orderLineId => ({ orderLineId, quantity: 1, restock: true }))
      await stop(sale, item, 'receive')
      const id = (await row(item.id)).return_id
      const other = kind.endsWith('other return') ? await adminReturn(sale, 1, 0) : null
      if (other) await mark(sale, item, other, 'other')
      await receive(id, sale.lineId, 1)
      const message = `Return ${id} of this refund is partly received in Medusa. This run moved no money and no stock. 1 of its 2 units are back. If the customer brings the rest, receive it in Medusa and run tally-ledger-resolve ${item.id} resume. If not, leave this refund parked and settle the rest in Medusa Admin. ${REST}`
      const shown = await parked(sale, item)
      expect(shown).toBe(message)
      expect(shown).not.toContain('whole amount')
      await receive(id, kind === 'two lines' ? sale.secondLine! : sale.lineId, 1)
      expect(await stock()).toBe(start + 2)
      await applied(sale, item, 0, 0, kind === 'two lines' ? 'received' : 'partially_received')
      await pending(sale, 0)
      if (other) expect(await returns(sale).where({ id: other }).first('status')).toEqual({ status: 'requested' })
    })

    it.each([
      ...['resume', 'interrupted', 'till retry', 'move', 'money-not-sent'].map(way => ['J15', way, 'refund']),
      ['J15', 'resume', 'order'], ['J24', 'resume', 'refund'],
    ])('%s: an Admin credit settled the return before %s (reference %s)', async (test, way, reference) => {
      const sale = await cashSale(), start = await stock(), own = test === 'J24'
      const item = await stop(sale, unit(sale), own ? 'receive' : 'return')
      const id = own ? (await row(item.id)).return_id : await adminReturn(sale)
      if (own) await receive(id, sale.lineId, 1)
      else await mark(sale, item, id, 'same')
      if (way === 'money-not-sent') {
        const fail = jest.spyOn(steps(), 'moneyStep').mockRejectedValueOnce(new Error('interrupted before payment'))
        await resolve(item.id, 'resume')
        expect(fail).toHaveBeenCalledTimes(1)
        fail.mockRestore()
        expect((await ledger(item.id)).needs_admin_reason.reason).toBe('money_unconfirmed')
      }
      await post(`/admin/orders/${sale.orderId}/credit-lines`, { amount: -10, reference, reference_id: sale.orderId })
      const credit = await db()('order_credit_line').where({ order_id: sale.orderId, reference }).first('id')
      if (way === 'interrupted' || way === 'till retry') {
        await db()('tally_refund').where({ command_id: item.id }).update({ status: 'in_progress' })
        await db()('tally_command').where({ id: item.id }).update({ status: 'in_progress', needs_admin_reason: null,
          updated_at: db().raw("now() - interval '1 hour'") })
      }
      if (way === 'till retry') expect(await send(item)).toMatchObject({ id: item.id, code: 'needs_admin', reason: 'admin_check' })
      else if (way === 'move') {
        expect(await result(command('register.session.transition', { sessionId: sale.sessionId, status: 'closed',
          at: '2026-01-01T10:00:00.000Z', counted: { cash: 3100 } }))).toMatchObject({ status: 'applied' })
        const next = await open()
        await resolve(item.id, 'move', next.sessionId)
        expect((await row(item.id)).session_id).toBe(next.sessionId)
      } else await resolve(item.id, 'resume', ...(way === 'money-not-sent' ? [way] : []))
      const entry = await ledger(item.id), payment = await unpaidPayment(item)
      expect(entry).toMatchObject({ status: 'needs_admin', needs_admin_reason: { step: 'refund',
        message: `Credit line ${credit.id} was added to this order after the refund began, so the customer may already have this money. This run moved no money. If they do, leave this refund parked. If they don't, refund it on payment ${payment} in Medusa Admin and use tally-ledger-resolve ${item.id} apply <medusaRefundId>.` } })
      expect(entry.needs_admin_reason).not.toHaveProperty('reason')
      expect(await send(item)).toEqual({ id: item.id, code: 'needs_admin', reason: 'admin_check', message: 'A manager must check this refund in the store admin.' })
      expect(await effects(sale)).toEqual({ stock: start + 1, returns: [[id, 'received']], money: [], stripe: [] })
      await pending(sale, 0)
      await post(`/admin/payments/${sale.system}/refund`, { amount: 10 })
      await resolve(item.id, 'resume')
      expect((await ledger(item.id)).needs_admin_reason.reason).toBe('refund_unrecorded')
      const [{ id: paid }] = await medusa(sale)
      await resolve(item.id, 'apply', paid)
      expect(await row(item.id)).toMatchObject({ status: 'applied', return_id: id, medusa_refund_id: paid })
      expect(await effects(sale)).toEqual({ stock: start + 1, returns: [[id, 'received']], money: [[paid, 10]], stripe: [] })
      await pending(sale, 0)
    })

    it('J28: an Admin credit still counts long after it was given', async () => {
      const sale = await cashSale(), item = await stop(sale), id = await adminReturn(sale)
      await db()('tally_refund').where({ command_id: item.id }).update({ created_at: db().raw("now() - interval '1 hour'") })
      await post(`/admin/orders/${sale.orderId}/credit-lines`, { amount: -10, reference: 'refund', reference_id: sale.orderId })
      const { id: credit } = await db()('order_credit_line').where({ order_id: sale.orderId, reference: 'refund' }).first('id')
      expect(await db()('order_credit_line').where({ id: credit }).update({ created_at: db().raw("now() - interval '30 minutes'") })).toBe(1)
      await mark(sale, item, id, 'same')
      await resolve(item.id, 'resume')
      expect(await ledger(item.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { step: 'refund',
        message: expect.stringContaining(`Credit line ${credit} was added to this order`) } })
      expect(await medusa(sale)).toEqual([])
      await pending(sale, 0)
    })

    it.each(['earlier', 'excess refund'])('J16: %s credit line allows resume', async kind => {
      const sale = await cashSale(), credits = db()('order_credit_line').where({ order_id: sale.orderId }).whereNull('deleted_at')
      if (kind === 'excess refund') {
        expect(await result(refund(sale, 0, 300, 'cash', 300))).toMatchObject({ status: 'applied' })
        const credit = await credits.first('amount', 'reference')
        expect([Number(credit.amount), credit.reference]).toEqual([3, 'payment_collection'])
        const item = await stop(sale)
        // Two minutes later the goodwill is outside the repayment check, but its credit is inside the five-minute allowance.
        await db()('tally_refund').where({ command_id: item.id }).update({ created_at: db().raw("created_at + interval '2 minutes'") })
        await applied(sale, item)
      } else {
        const id = await adminReturn(sale)
        await post(`/admin/orders/${sale.orderId}/credit-lines`, { amount: -10, reference: 'order', reference_id: sale.orderId })
        await db()('order_change').where({ return_id: id, status: 'confirmed' }).update({ confirmed_at: db().raw("confirmed_at - interval '10 minutes'") })
        expect(await credits.clone().update({ created_at: db().raw("created_at - interval '10 minutes'") })).toBe(1)
        const item = await stop(sale)
        await applied(sale, item)
        expect((await credits.select('id')).length).toBeGreaterThan(1)
      }
      await pending(sale, 0)
    })

    it.each([false, true])('J17: only one of two units is free (shared return: %s)', async shared => {
      const sale = await sell(shared ? 4 : 3, 1000, 0), start = await stock(), first = shared ? await stop(sale) : null
      const item = await stop(sale, refund(sale, 2, 2000)), id = await adminReturn(sale, shared ? 2 : 1)
      if (first) {
        await mark(sale, first, id, 'same')
        await applied(sale, first, 0, 0)
      }
      partialDirections(await parked(sale, item), item, id)
      await refused(sale, item.id, /Do not use other for it if some of its units are this refund's goods/, id, 'same')
      expect(await mark(sale, item, id, 'other')).toContain(`If some of its units are this refund's goods, run neither resume nor receive: settle the rest in Medusa Admin, then run tally-ledger-resolve ${item.id} end <who> <reason>. ${REST}`)
      await applied(sale, item, 2, 1)
      expect(await stock()).toBe(start + (shared ? 4 : 3))
      await pending(sale, -10)
    })

    // `end` refuses a refund with shipping or an adjustment once Medusa Admin paid it, so no message sends one there.
    it.each(['plain', 'adjustment', 'shipping'])('S1, S2, S3: how to settle the rest (%s)', async kind => {
      const adjustment = kind === 'adjustment' ? -100 : 0
      async function start(sale: Sale, quantity: number) {
        const item = await stop(sale, refund(sale, quantity, quantity * 1000 + adjustment, 'original_method', adjustment))
        if (kind === 'shipping') await db()('tally_refund').where({ command_id: item.id }).update({ shipping_minor: 100 })
        return { item, rest: kind === 'plain' ? `ettle the rest in Medusa Admin, then run tally-ledger-resolve ${item.id} end <who> <reason>.`
          : 'eave this refund parked and settle the rest in Medusa Admin.' }
      }
      const first = kind === 'plain' ? 's' : 'l', check = (text: string, ...parts: string[]) => {
        for (const part of parts) expect(text).toContain(part)
        if (kind !== 'plain') expect(text).not.toContain('end <who>')
      }
      const partly = await cashSale(), part = await start(partly, 2), one = await adminReturn(partly)
      check(await parked(partly, part.item), `If some are, use neither command and never run resume: ${first}${part.rest} ${REST}`)
      check(await mark(partly, part.item, one, 'other'), `If some of its units are this refund's goods, run neither resume nor receive: ${first}${part.rest} ${REST}`)

      const empty = await sell(1, 1000, 0), none = await start(empty, 1), last = await adminReturn(empty)
      check(await parked(empty, none.item), `return ${last} same. If not, ${first}${none.rest} ${REST}`)
      await noteOther(empty, none.item, last)
      check(await parked(empty, none.item), `This run moved no money and no stock. ${first.toUpperCase()}${none.rest} ${REST}`)

      // The return is another refund's, and a request from before this refund holds the last unit.
      const shared = await sell(3, 1000, 0), owner = await stop(shared), other = await start(shared, 1), taken = await adminReturn(shared)
      const open = await adminReturn(shared, 2, 0)
      expect(await db()('order_change').where({ return_id: open }).update({ confirmed_at: db().raw("confirmed_at - interval '1 hour'") })).toBe(1)
      await mark(shared, owner, taken, 'same')
      const named = await parked(shared, other.item)
      expect(named).toContain(`Return ${taken} belongs to till refund ${(await row(owner.id)).id} (command ${owner.id}). Order line ${shared.lineId} has 0 units left.`)
      expect(named).toContain(`If that refund already covers this refund's goods, never run resume for this one: run tally-ledger-resolve ${other.item.id} end <who> <reason>. If not, ${first}${other.rest} ${REST}`)

      const edited = await cashSale(), cut = await start(edited, 1)
      const { data: [order] } = await getContainer().resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'order',
        fields: ['fulfillments.id'], filters: { id: edited.orderId } })
      await post(`/admin/orders/${edited.orderId}/fulfillments/${order.fulfillments![0]!.id}/cancel`)
      await post('/admin/order-edits', { order_id: edited.orderId })
      await post(`/admin/order-edits/${edited.orderId}/items/item/${edited.lineId}`, { quantity: 2 })
      await post(`/admin/order-edits/${edited.orderId}/confirm`)
      check(await parked(edited, cut.item), `never run resume for this refund: ${first}${cut.rest} If not, use tally-ledger-resolve`,
        `already holds them. ${REQUESTED} ${first.toUpperCase()}${cut.rest} ${REST}`, 'Once other is noted for everything listed,')
      await mark(edited, cut.item, order.fulfillments![0]!.id, 'other')
      const { id: change } = await db()('order_change').where({ order_id: edited.orderId, change_type: 'edit', status: 'confirmed' }).first()
      check(await parked(edited, cut.item), `never run resume for this refund: ${first}${cut.rest} If not, use tally-ledger-resolve ${cut.item.id} return ${change} other. ${REST}`)
    })

    it.each(['J18', 'J19'])('%s: other clears the cancelled own return and resume replaces it', async test => {
      const sale = await cashSale(), item = await stop(sale, unit(sale), 'receive'), own = (await row(item.id)).return_id
      if (test === 'J18') await post(`/admin/returns/${own}/cancel`)
      const id = await adminReturn(sale)
      directions(await parked(sale, item), item, id, 'received')
      if (test === 'J19') {
        const cancel = steps().cancelUnreceivedReturn
        jest.spyOn(steps(), 'cancelUnreceivedReturn').mockImplementationOnce(async (...args) => {
          await cancel(...args)
          throw new Error('stopped after cancelling')
        })
        await expect(resolve(item.id, 'return', id, 'same')).rejects.toThrow('stopped after cancelling')
      }
      expect(await returns(sale).where({ id: own }).first('status')).toEqual({ status: 'canceled' })
      expect((await row(item.id)).return_id).toBe(own)
      await mark(sale, item, id, 'other')
      expect((await row(item.id)).return_id).toBeNull()
      await applied(sale, item)
      await pending(sale, -10)
    })

    it.each(['recorded', 'tagged', 'partly received'])('J20: same cannot displace the own return (%s)', async kind => {
      const sale = await cashSale(), start = await stock(), partial = kind === 'partly received'
      const item = await stop(sale, partial ? refund(sale, 2, 2000) : unit(sale), 'receive'), own = (await row(item.id)).return_id
      if (kind === 'recorded') await returns(sale).where({ id: own }).update({ metadata: null })
      if (kind === 'tagged') await db()('tally_refund').where({ command_id: item.id }).update({ return_id: null })
      await receive(own, sale.lineId, 1)
      const id = await adminReturn(sale)
      const status = partial ? 'partly received; receive the rest in Medusa first, then' : 'already received;'
      await refused(sale, item.id, new RegExp(`This refund's own return ${own} is ${status} run tally-ledger-resolve ${item.id} resume\\. Nothing written\\.`), id, 'same')
      expect(await effects(sale)).toEqual({ stock: start + 2, returns: [[own, partial ? 'partially_received' : 'received'], [id, 'received']].sort(), money: [], stripe: [] })
      await pending(sale, -20)
    })

    it.each([['deleted', 1], ['deleted', 2], ['requested again', 1], ['requested again', 2]] as const)('G11: same cannot displace an own return with a unit back (%s, refund of %i)', async (state, quantity) => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale, refund(sale, quantity, 1000 * quantity), 'receive'), own = (await row(item.id)).return_id
      await receive(own, sale.lineId, 1)
      await post(`/admin/returns/${own}/receive`)
      if (state === 'deleted') expect((await api.delete(`/admin/returns/${own}/request`, { headers })).status).toBe(200)
      else {
        await post(`/admin/returns/${own}/request-items`, items(sale.lineId, 1))
        await post(`/admin/returns/${own}/request`)
      }
      const id = await adminReturn(sale, 1), run = `run tally-ledger-resolve ${item.id} resume\\. Nothing written\\.$`
      const words = quantity === 1 ? `is already received; ${run}` : state === 'deleted'
        ? 'was deleted in Medusa after some of its units came back; leave this refund parked and settle the rest in Medusa Admin\\. Nothing written\\.$'
        : `is partly received; receive the rest in Medusa first, then ${run}`
      await refused(sale, item.id, new RegExp(`^This refund's own return ${own} ${words}`), id, 'same')
      expect(await stock()).toBe(start + 2)
    })

    it('G11: same sends an own return finished in Admin with fewer units to resume', async () => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale, refund(sale, 2, 2000)), own = await beginOwn(sale, item)
      await db()('tally_refund').where({ command_id: item.id }).update({ return_id: own })
      await post(`/admin/returns/${own}/request-items`, items(sale.lineId, 1))
      await post(`/admin/returns/${own}/request`)
      await receive(own, sale.lineId, 1)
      expect(await returns(sale).where({ id: own }).first('status')).toEqual({ status: 'received' })
      const id = await adminReturn(sale)
      await refused(sale, item.id, new RegExp(`^This refund's own return ${own} is already received; run tally-ledger-resolve ${item.id} resume\\. Nothing written\\.$`), id, 'same')
      expect(await stock()).toBe(start + 2)
    })

    it('J21: same prints the order balance after the return fee alongside the till payout', async () => {
      const sale = await cashSale(), item = await stop(sale)
      const { return: { id } } = await post('/admin/returns', { order_id: sale.orderId, location_id: location })
      await post(`/admin/returns/${id}/request-items`, items(sale.lineId, 1))
      const option = await db()('shipping_option as o').join('service_zone as z', 'z.id', 'o.service_zone_id').where('z.name', 'Berlin Germany').first('o.id')
      await post(`/admin/returns/${id}/shipping-method`, { shipping_option_id: option.id, custom_amount: 3 })
      await post(`/admin/returns/${id}/request`)
      await receive(id, sale.lineId, 1)
      await parked(sale, item)
      const { data: { order } } = await api.get(`/admin/orders/${sale.orderId}?fields=id,summary`, { headers })
      const owed = -Number(order.summary.pending_difference)
      expect(owed).toBeGreaterThan(0)
      expect(owed).toBeLessThan(10)
      expect(await mark(sale, item, id, 'same')).toContain(`Medusa shows ${owed.toFixed(2)} owed on this order. Resume pays 10.00. Resume stops before paying if Medusa owes less than the returned goods are worth.`)
      expectNoAmountToPay((await ledger(item.id)).needs_admin_reason.message)
      const before = await effects(sale)
      await resolve(item.id, 'resume')
      await expectBalancePark(sale, item, before, '6.43')
      await pending(sale, -6.43)
    })

    it('J22: an unconfirmed Admin draft stays open until cancelled, then resume finishes', async () => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale)
      const { return: { id } } = await post('/admin/returns', { order_id: sale.orderId, location_id: location })
      await post(`/admin/returns/${id}/request-items`, items(sale.lineId, 1))
      await resolve(item.id, 'resume')
      const entry = await ledger(item.id)
      expect(entry).toMatchObject({ status: 'needs_admin', needs_admin_reason: { step: 'return' } })
      expect(entry.needs_admin_reason.reason).toBeUndefined()
      expect(entry.needs_admin_reason.message).not.toMatch(/return \S+ (same|other)\b/)
      expect(await send(item)).toMatchObject({ code: 'needs_admin', reason: 'admin_check' })
      expect(await effects(sale)).toEqual({ stock: start, returns: [[id, 'open']], money: [], stripe: [] })
      expect((await api.delete(`/admin/returns/${id}/request`, { headers })).status).toBe(200)
      await applied(sale, item)
      expect(await returns(sale).whereNull('deleted_at').select('id', 'status')).toEqual([{ id: (await row(item.id)).return_id, status: 'received' }])
      await pending(sale, 0)
    })

    it('J23: other on the first parked refund leaves the second asking about the same Admin return', async () => {
      const sale = await cashSale(), start = await stock(), first = await stop(sale), second = await stop(sale), id = await adminReturn(sale)
      await mark(sale, first, id, 'other')
      directions(await parked(sale, second), second, id, 'received')
      expect(await effects(sale)).toEqual({ stock: start + 1, returns: [[id, 'received']], money: [], stripe: [] })
      await pending(sale, -10)
    })

    it('J25: an Admin credit covers the unpaid cash part after the card refund', async () => {
      const sale = await sell(3, 1000, 1500), item = refund(sale, 2, 2000)
      const money = steps().moneyStep
      const fail = jest.spyOn(steps(), 'moneyStep').mockImplementationOnce(money).mockRejectedValueOnce(new Error('interrupted before cash'))
      expect(await send(item)).toMatchObject({ code: 'needs_admin', reason: 'money_unconfirmed' })
      expect(fail).toHaveBeenCalledTimes(2)
      fail.mockRestore()
      expect((await ledger(item.id)).needs_admin_reason.reason).toBe('money_unconfirmed')
      expect((await medusa(sale)).map(r => [r.payment_id, Number(r.amount)])).toEqual([[sale.cards[0].id, 15]])
      expect(stripe(sale).map(r => r.amount)).toEqual([1500])
      await post(`/admin/orders/${sale.orderId}/credit-lines`, { amount: -5, reference: 'refund', reference_id: sale.orderId })
      const credit = await db()('order_credit_line').where({ order_id: sale.orderId, reference: 'refund' }).first('id')
      const before = await effects(sale)
      await resolve(item.id, 'resume', 'money-not-sent')
      expect(await ledger(item.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { step: 'refund',
        message: expect.stringContaining(`Credit line ${credit.id} was added to this order`) } })
      expect(await effects(sale)).toEqual(before)
      await pending(sale, 0)
    })

    it.each(['short', 'missing line', 'exact', 'extra'])('J26: own return finished in Admin with %s units', async kind => {
      const sale: Sale & { secondLine?: string } = kind === 'missing line' ? await twoLines() : await cashSale()
      const item = refund(sale, 2, 2000)
      if (kind === 'missing line') item.payload.lines = [sale.lineId, sale.secondLine!].map(orderLineId => ({ orderLineId, quantity: 1, restock: true }))
      await stop(sale, item)
      const id = await beginOwn(sale, item)
      await db()('tally_refund').where({ command_id: item.id }).update({ return_id: id })
      const quantity = kind === 'short' ? 1 : kind === 'extra' ? 3 : 2
      await post(`/admin/returns/${id}/request-items`, items(sale.lineId, quantity))
      await post(`/admin/returns/${id}/request`)
      await receive(id, sale.lineId, quantity)
      expect(await returns(sale).where({ id }).first('status')).toEqual({ status: 'received' })
      if (kind === 'short' || kind === 'missing line') {
        const message = `Return ${id} of this refund was finished in Medusa with fewer units than this refund has. This run moved no money and no stock. Leave this refund parked and settle the rest in Medusa Admin. ${REST}`
        expect(await parked(sale, item)).toBe(message)
        expect(await parked(sale, item)).toBe(message)
        const before = await row(item.id), start = await stock()
        expect(await parked(sale, item, () => resolve(item.id, 'receive'))).toBe(message)
        expect(await row(item.id)).toEqual(before)
        expect(await stock()).toBe(start)
        expect(await medusa(sale)).toEqual([])
      } else await applied(sale, item, 0, 0)
    })

    async function expectBalancePark(sale: Sale, item: Item, before: Awaited<ReturnType<typeof effects>>,
      owed: string, need = '10.00', part = need, paid?: string, unbooked?: { sum: string; left: string; rest?: true }) {
      const shown = owed.startsWith('-') ? `that the customer owes ${owed.slice(1)}` : `${owed} owed to the customer`
      const paymentMessage = paid ? `${paid} of this refund is already paid. This payment was not made.` : 'This run moved no money.'
      const payment = await unpaidPayment(item)
      const right = 'The right balance is the value of the returned goods, less the refunds already made for them, less any charge on this order that the customer has not paid, such as a return fee or added goods. Medusa can show another one when a refund was for goodwill or shipping, or when it booked a refund with a wrong amount or not at all.'
      let message = `Medusa shows ${shown} on this order, but this refund still has ${need} to pay for returned goods. ${paymentMessage} Look in Medusa Admin at what else changed on the order. ${right} If Medusa's amount is right, settle it there and leave this refund parked; later refunds of this order then also go through Medusa Admin. If the customer should still get the full ${part}, refund it on payment ${payment} in Medusa Admin and use tally-ledger-resolve ${item.id} apply <medusaRefundId>. If you corrected the order, run tally-ledger-resolve ${item.id} resume.`
      if (unbooked) {
        const shownFirst = owed.startsWith('-') ? `That the customer owes ${owed.slice(1)}` : shown
        const done = unbooked.rest ? `Then run tally-ledger-resolve ${item.id} resume for the rest of this refund. The rest can stop again; then follow that message. The till shows this refund as done when every part is paid.` : 'The till then shows this refund as done.'
        message = `Medusa shows ${shown} on this order, and this refund still has ${need} to pay for returned goods. Refunds already made on this order's payments are missing from that balance, ${unbooked.sum} in all. With them taken off it would show ${unbooked.left}. That is right if the missing ones were for returned goods and there is no credit line for them. ${shownFirst} is right if they are missing in full, and were for goodwill or shipping with no credit line for them, or for returned goods with a credit line for the whole amount. Both need every other refund on this order to be for returned goods and booked with the amount paid. If neither fits, work it out. ${right} ${paymentMessage} Look in Medusa Admin first at the refunds on payment ${payment}, at what they were for, and at what else changed on the order. If this refund is not there yet and the customer should still get the full ${part}, refund that amount on payment ${payment} in Medusa Admin and use tally-ledger-resolve ${item.id} apply <medusaRefundId>. If Medusa Admin shows an error, look at the payment again before you try once more, because the refund can be there. Do this before the register session of this refund is closed. ${done} If the customer should get less, settle it there and leave this refund parked; later refunds of this order then also go through Medusa Admin. If you corrected a charge on the order, run tally-ledger-resolve ${item.id} resume.`
      }
      const entry = await ledger(item.id), current = await row(item.id)
      expect(entry).toMatchObject({ status: 'needs_admin', needs_admin_reason: { step: 'refund', message } })
      expect(entry.needs_admin_reason).not.toHaveProperty('reason')
      expect(current).toMatchObject({ status: 'needs_admin', received_at: expect.any(Date), medusa_refund_id: null })
      expect(current.medusa_refunds.find(p => !p.refundId)).toMatchObject({ startedAt: null })
      expect(await effects(sale)).toEqual(before)
      expect(await send(item)).toEqual({ id: item.id, code: 'needs_admin', reason: 'admin_check', message: 'A manager must check this refund in the store admin.' })
      expect(await effects(sale)).toEqual(before)
    }

    async function editOrder(sale: Sale, route: string, body: Record<string, unknown>) {
      await post('/admin/order-edits', { order_id: sale.orderId })
      await post(`/admin/order-edits/${sale.orderId}/${route}`, body)
      await post(`/admin/order-edits/${sale.orderId}/confirm`)
    }
    const shippingOption = () => db()('shipping_option as o').join('service_zone as z', 'z.id', 'o.service_zone_id')
      .where('z.name', 'Berlin Germany').first('o.id')

    it.each(['added goods', 'own line', 'exchange', 'return fee'].flatMap(change =>
      ['resume', 'interrupted', 'till retry', 'move', 'money-not-sent'].map(way => [change, way])))(
      'K1/K2: %s reduces the balance before %s', async (change, way) => {
        const sale = await cashSale(), item = unit(sale)
        const variant = await db()('product_variant').where({ sku: 'B' }).first('id')
        if (change === 'return fee') {
          // Finish the till's own return in Admin while it is still a draft, before the till can request it.
          const begin = steps().beginReturn
          jest.spyOn(steps(), 'beginReturn').mockImplementationOnce(async (...args) => {
            const id = await begin(...args)
            await post(`/admin/returns/${id}/request-items`, items(sale.lineId, 1))
            await post(`/admin/returns/${id}/shipping-method`, { shipping_option_id: (await shippingOption()).id, custom_amount: 3 })
            await post(`/admin/returns/${id}/request`)
            await receive(id, sale.lineId, 1)
            return id
          })
        }
        if (way === 'money-not-sent') {
          expect(await sendInterrupted(item, false)).toMatchObject({ code: 'needs_admin', reason: 'money_unconfirmed' })
        } else {
          await stop(sale, item, 'receive')
          if (change !== 'return fee') await receive((await row(item.id)).return_id, sale.lineId, 1)
        }
        let owed = '6.43'
        if (change === 'added goods') {
          await editOrder(sale, 'items', { items: [{ variant_id: variant.id, quantity: 2 }] })
          owed = '-1.90'
        } else if (change === 'own line') {
          await editOrder(sale, `items/item/${sale.lineId}`, { quantity: 4 })
          owed = '0.00'
        } else if (change === 'exchange') {
          const { exchange } = await post('/admin/exchanges', { order_id: sale.orderId })
          const base = `/admin/exchanges/${exchange.id}`
          await post(`${base}/inbound/items`, { ...items(sale.lineId, 1), location_id: location })
          await post(`${base}/outbound/items`, { items: [{ variant_id: variant.id, quantity: 1, unit_price: 20 }] })
          await post(`${base}/request`)
          await receive((await returns(sale).where({ exchange_id: exchange.id }).first('id')).id, sale.lineId, 1)
          owed = '-3.80'
        }
        if (way === 'interrupted' || way === 'till retry') {
          await db()('tally_refund').where({ command_id: item.id }).update({ status: 'in_progress' })
          await db()('tally_command').where({ id: item.id }).update({ status: 'in_progress', needs_admin_reason: null,
            updated_at: db().raw("now() - interval '1 hour'") })
        }
        const before = await effects(sale)
        expect(before.money).toEqual([])
        if (way === 'till retry') expect(await send(item)).toMatchObject({ code: 'needs_admin', reason: 'admin_check' })
        else if (way === 'move') {
          expect(await result(command('register.session.transition', { sessionId: sale.sessionId, status: 'closed',
            at: '2026-01-01T10:00:00.000Z', counted: { cash: 3100 } }))).toMatchObject({ status: 'applied' })
          const next = await open()
          await resolve(item.id, 'move', next.sessionId)
          expect((await row(item.id)).session_id).toBe(next.sessionId)
        } else await resolve(item.id, 'resume', ...(way === 'money-not-sent' ? [way] : []))
        await expectBalancePark(sale, item, before, owed)

        if (way === 'resume' && change === 'added goods') { // K7: remove the unpaid goods.
          const { data: [order] } = await getContainer().resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'order',
            fields: ['items.id', 'items.variant_id'], filters: { id: sale.orderId } })
          const added = order.items!.find(line => line!.variant_id === variant.id)!
          await editOrder(sale, `items/item/${added.id}`, { quantity: 0 })
          await pending(sale, -10)
          await applied(sale, item, 0, 0)
          await pending(sale, 0)
        }
        if (way === 'resume' && change === 'return fee') { // K8: record the manager's full payment.
          await post(`/admin/payments/${sale.system}/refund`, { amount: 10 })
          const paid = await effects(sale)
          expect(paid.money).toEqual([[expect.any(String), 10]])
          await resolve(item.id, 'apply', paid.money[0][0])
          expect(await row(item.id)).toMatchObject({ status: 'applied', medusa_refund_id: paid.money[0][0] })
          expect((await ledger(item.id)).status).toBe('applied')
          expect(await effects(sale)).toEqual(paid)
          await resend(sale, item, true)
        }
      })

    it.each(['charge', 'store credit'])('K3: a %s after the first split payment stops the second in the same resume', async change => {
      const sale = await sell(3, 1000, 1500), item = await stop(sale, refund(sale, 2, 2000), 'receive')
      await receive((await row(item.id)).return_id, sale.lineId, 2)
      const money = steps().moneyStep
      let before: Awaited<ReturnType<typeof effects>>
      const firstPart = jest.spyOn(steps(), 'moneyStep').mockImplementationOnce(async (...args) => {
        const id = await money(...args)
        await pending(sale, -5)
        if (change === 'charge') {
          await editOrder(sale, 'shipping-method', { shipping_option_id: (await shippingOption()).id, custom_amount: 3 })
          await pending(sale, -1.43)
        } else {
          await post(`/admin/orders/${sale.orderId}/credit-lines`, { amount: -1, reference: 'refund', reference_id: sale.orderId })
        }
        before = await effects(sale)
        return id
      })
      await resolve(item.id, 'resume')
      expect(firstPart).toHaveBeenCalledTimes(1)
      expect(before!.money).toEqual([[expect.any(String), 15]])
      expect(before!.stripe).toMatchObject([{ amount: 1500 }])
      const [paidPart] = (await row(item.id)).medusa_refunds, payment = await unpaidPayment(item)
      expect(paidPart.refundId).toBe(before!.money[0][0])
      expect(payment).not.toBe(paidPart.paymentId)
      if (change === 'charge') {
        await expectBalancePark(sale, item, before!, '1.43', '5.00', '5.00', '15.00')
      } else {
        const credit = await db()('order_credit_line').where({ order_id: sale.orderId, amount: -1 }).first('id')
        expect(await ledger(item.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { step: 'refund',
          message: `Credit line ${credit.id} was added to this order after the refund began, so the customer may already have this money. 15.00 of this refund is already paid. This payment was not made. If they do, leave this refund parked. If they don't, refund it on payment ${payment} in Medusa Admin and use tally-ledger-resolve ${item.id} apply <medusaRefundId>.` } })
        expect((await row(item.id)).medusa_refunds[1]).toMatchObject({ startedAt: null, refundId: null })
        expect(await effects(sale)).toEqual(before!)
      }
    })

    it.each([
      ['goods and goodwill', 1, 0, [13]], ['split goods and goodwill', 1, 800, [8, 5]],
      ['goodwill alone', 0, 0, [3]], ['goodwill with an unpaid charge', 0, 0, [3]],
    ] as const)('K4: %s pays every part', async (kind, quantity, card, amounts) => {
      const sale = await sell(3, 1000, card), item = refund(sale, quantity, quantity * 1000 + 300, 'original_method', 300)
      if (quantity) await stop(sale, item)
      else {
        expect(await sendInterrupted(item, false)).toMatchObject({ code: 'needs_admin', reason: 'money_unconfirmed' })
        if (kind === 'goodwill with an unpaid charge') {
          await editOrder(sale, 'shipping-method', { shipping_option_id: (await shippingOption()).id, custom_amount: 3 })
        }
      }
      await resolve(item.id, 'resume', ...(quantity ? [] : ['money-not-sent']))
      expect((await row(item.id)).status).toBe('applied')
      expect((await medusa(sale)).map(part => Number(part.amount))).toEqual(amounts)
      await resend(sale, item, true)
    })

    it.each([-357, 300])('K4: a charge leaves 6.43 for goods (adjustment in cents: %i)', async adjustment => {
      const sale = await cashSale(), item = await stop(sale, refund(sale, 1, 1000 + adjustment, 'original_method', adjustment), 'receive')
      await receive((await row(item.id)).return_id, sale.lineId, 1)
      await editOrder(sale, 'shipping-method', { shipping_option_id: (await shippingOption()).id, custom_amount: 3 })
      await pending(sale, -6.43)
      if (adjustment < 0) await applied(sale, item, 0, 0)
      else {
        const before = await effects(sale)
        await resolve(item.id, 'resume')
        await expectBalancePark(sale, item, before, '6.43', '10.00', '13.00')
      }
    })

    async function saleAtNinetyNine(withShipping = false) {
      const session = await open(), clientLineId = randomUUID()
      const variant = await db()('product_variant').where({ sku: 'A' }).first('id')
      const clientShippingId = randomUUID(), netMinor = withShipping ? 597 : 297
      const taxMinor = withShipping ? 113 : 56, totalMinor = netMinor + taxMinor
      const created = await result(command('order.create', { clientOrderId: randomUUID(), sessionId: session.sessionId,
        createdAt: '2026-01-01T08:00:00.000Z', currency: 'EUR', pricesIncludeTax: false,
        lines: [{ clientLineId, variantId: variant.id, quantity: 3, unitPriceMinor: 99 }],
        ...(withShipping && { shipping: [{ clientShippingId, name: 'Delivery', amountMinor: 300, taxStatus: 'taxable', taxMinor: 57 }] }),
        subtotalMinor: 297, taxMinor, totalMinor,
        payments: [{ clientPaymentId: randomUUID(), method: 'cash', amountMinor: totalMinor }],
        display: { currency: 'EUR', exponent: 2, taxInclusive: false, subtotalMinor: 297, discountMinor: 0, taxMinor,
          totalMinor, orderDiscountMinor: 0, lines: [{ clientLineId, amountMinor: 297, discounts: [] }],
          ...(withShipping && { shipping: [{ clientShippingId, amountMinor: 300 }] }) },
        taxByRate: [{ ratePpm: 190000, code: 'VAT', netMinor, taxMinor, grossMinor: totalMinor }] }, withShipping ? 5 : 3))
      expect(created).toMatchObject({ status: 'applied' })
      return saleDetails(created.serverRefs.orderId, session)
    }

    it('K4: a continued shipping-only refund pays the full shipping', async () => {
      const sale = await saleAtNinetyNine(true), item = refund(sale, 0, 357)
      item.payload.shippingMinor = 357
      expect(await sendInterrupted(item, false)).toMatchObject({ code: 'needs_admin', reason: 'money_unconfirmed' })
      const before = await effects(sale)
      await resolve(item.id, 'resume', 'money-not-sent')
      expect((await row(item.id)).status).toBe('applied')
      expect(await effects(sale)).toEqual({ ...before, money: [[expect.any(String), 3.57]] })
      await resend(sale, item, true)
    })

    it('K5: three separate continuations return 3 × 0.99 net at 19% for 3.53', async () => {
      const sale = await saleAtNinetyNine()
      for (const minor of [117, 118, 118]) await applied(sale, await stop(sale, refund(sale, 1, minor)))
      expect((await medusa(sale)).map(part => Number(part.amount))).toEqual([1.17, 1.18, 1.18])
    })

    it.each([0.02, 0.03])('K5: a two-line refund may be three cents short of its goods, not more (net charge: %s)', async charge => {
      const sale = await twoLines(), item = refund(sale, 2, 2000)
      const lines = [sale.lineId, sale.secondLine!].map(orderLineId => ({ orderLineId, quantity: 1, restock: true }))
      item.payload.lines = lines
      await stop(sale, item, 'receive')
      await steps().receiveStep(getContainer(), { returnId: (await row(item.id)).return_id, lines })
      await editOrder(sale, 'shipping-method', { shipping_option_id: (await shippingOption()).id, custom_amount: charge })
      if (charge === 0.02) await applied(sale, item, 0, 0)
      else {
        const before = await effects(sale)
        await resolve(item.id, 'resume')
        await expectBalancePark(sale, item, before, '19.96', '20.00')
      }
    })

    it('K1: the first attempt is not compared with the balance', async () => {
      const sale = await cashSale(), item = unit(sale)
      const receive = steps().receiveStep, summaries = db()('order_summary').where({ order_id: sale.orderId })
      let owed: unknown
      const lowered = jest.spyOn(steps(), 'receiveStep').mockImplementationOnce(async (...args: Parameters<typeof receive>) => {
        const received = await receive(...args)
        const latest = await summaries.clone().orderBy('version', 'desc').first()
        owed = latest.totals.pending_difference
        await summaries.clone().where({ id: latest.id }).update({
          totals: { ...latest.totals, pending_difference: -7, raw_pending_difference: { value: '-7', precision: 20 } } })
        return received
      })
      expect(await result(item)).toMatchObject({ id: item.id, status: 'applied' })
      expect(lowered).toHaveBeenCalledTimes(1)
      lowered.mockRestore()
      expect(Number(owed)).toBe(-10)
      expect((await effects(sale)).money).toEqual([[expect.any(String), 10]])
    })

    it('K5: a deleted order summary is not read', async () => {
      const sale = await cashSale(), item = await stop(sale), summaries = db()('order_summary')
      const latest = await summaries.clone().where({ order_id: sale.orderId }).orderBy('version', 'desc').first()
      await summaries.clone().insert({ ...latest, id: `${latest.id}_deleted`, version: latest.version + 100, deleted_at: new Date(),
        totals: { ...latest.totals, pending_difference: 100, raw_pending_difference: { value: '100', precision: 20 } } })
      await applied(sale, item)
    })

    it.each([false, true])('K6: two recorded units share the current order balance (unpaid unit: %s)', async unpaid => {
      const sale = await cashSale(), first = await stop(sale), second = await stop(sale)
      const id = await adminReturn(sale, 2)
      await mark(sale, first, id, 'same')
      await mark(sale, second, id, 'same')
      if (unpaid) await editOrder(sale, `items/item/${sale.lineId}`, { quantity: 4 })
      await pending(sale, unpaid ? -10 : -20)
      await applied(sale, first, 0, 0)
      await pending(sale, unpaid ? 0 : -10)
      if (unpaid) {
        const before = await effects(sale)
        await resolve(second.id, 'resume')
        await expectBalancePark(sale, second, before, '0.00')
      } else {
        await applied(sale, second, 0, 0)
        await pending(sale, 0)
      }
    })

    // Medusa records a refund and then books it on the order. Its second step fails here, and a manager records the refund.
    async function unbooked(sale: Sale, item: Item, amount: number) {
      const known = (await medusa(sale)).map(part => part.id)
      const book = jest.spyOn(getContainer().resolve('order'), 'addOrderTransactions').mockRejectedValueOnce(new Error('not booked'))
      expect(await send(item)).toMatchObject({ code: 'needs_admin', reason: 'money_unconfirmed' })
      expect(book).toHaveBeenCalledTimes(1)
      book.mockRestore()
      const { medusa_refunds: refunds } = await row(item.id), made = (await medusa(sale)).filter(part => !known.includes(part.id))
      expect(made.map(part => Number(part.amount))).toEqual([amount])
      expect(await db()('order_transaction').where({ reference_id: made[0].id })).toEqual([])
      const applying = resolve(item.id, 'apply', made[0].id)
      if (refunds.length > 1) await expect(applying).rejects.toThrow('run tally-ledger-resolve resume to finish the rest')
      else await applying
      return made[0].id as string
    }
    const booked = async (sale: Sale) => (await db()('order_transaction').where({ order_id: sale.orderId, reference: 'refund' }).whereNull('deleted_at'))
      .map(part => [part.reference_id, Number(part.amount)]).sort()
    async function goodsBack(sale: Sale, item = unit(sale)) {
      await stop(sale, item, 'receive')
      await receive((await row(item.id)).return_id, sale.lineId, 1)
      return item
    }
    const charge = async (sale: Sale) => editOrder(sale, 'shipping-method', { shipping_option_id: (await shippingOption()).id, custom_amount: 3 })
    async function continued(item: Item, way = 'resume') {
      if (way === 'resume') return resolve(item.id, 'resume')
      await db()('tally_refund').where({ command_id: item.id }).update({ status: 'in_progress' })
      await db()('tally_command').where({ id: item.id }).update({ status: 'in_progress', needs_admin_reason: null,
        updated_at: db().raw("now() - interval '1 hour'") })
      expect(await send(item)).toMatchObject({ code: 'needs_admin', reason: 'admin_check' })
    }

    const reads = () => jest.spyOn(require('../../.medusa/server/src/workflows/tally-order-refund/credit-line-trace') as typeof import('../../src/workflows/tally-order-refund/credit-line-trace'), 'unbookedRefunds')

    it('M1: a refund Medusa never booked does not stop the next ones', async () => {
      const sale = await cashSale(), first = await unbooked(sale, unit(sale), 10), all = [[first, -10]], read = reads()
      expect(await booked(sale)).toEqual([])
      for (const owed of [-20, -10]) {
        const item = await goodsBack(sale)
        await pending(sale, owed)
        await applied(sale, item, 0, 0)
        // Paying the second also books the first.
        all.push([(await row(item.id)).medusa_refund_id!, -10])
        expect(await booked(sale)).toEqual([...all].sort())
        await pending(sale, 0)
      }
      expect(read).toHaveBeenCalledTimes(2)
    })

    it.each(['resume', 'till retry'])('M2: an unbooked refund does not hide an unpaid charge (%s)', async way => {
      const sale = await cashSale()
      await unbooked(sale, unit(sale), 10)
      const item = await goodsBack(sale)
      await charge(sale)
      await pending(sale, -16.43)
      const before = await effects(sale)
      await continued(item, way)
      await expectBalancePark(sale, item, before, '16.43', '10.00', '10.00', undefined, { sum: '10.00', left: '6.43 owed to the customer' })
      expect(await booked(sale)).toEqual([])
      await pending(sale, -16.43)
    })

    it.each([false, true])('M3: the card part of a split refund is not booked (unpaid charge: %s)', async unpaid => {
      const sale = await sell(3, 1000, 1500), item = refund(sale, 2, 2000), card = await unbooked(sale, item, 15)
      expect((await row(item.id)).medusa_refunds).toMatchObject([{ paymentId: sale.cards[0].id, refundId: card }, { paymentId: sale.system, refundId: null }])
      await pending(sale, -20)
      if (unpaid) await charge(sale)
      const before = await effects(sale)
      await continued(item)
      if (unpaid) {
        await expectBalancePark(sale, item, before, '16.43', '5.00', '5.00', '15.00', { sum: '15.00', left: '1.43 owed to the customer' })
        expect(await booked(sale)).toEqual([])
        return pending(sale, -16.43)
      }
      const { status, medusa_refund_id: cash } = await row(item.id)
      expect(status).toBe('applied')
      expect(await effects(sale)).toEqual({ ...before, money: [[card, 15], [cash, 5]] })
      expect(await booked(sale)).toEqual([[cash, -5]])
      await pending(sale, -15)
    })

    // Medusa books the missing refund with the next refund's amount.
    async function wronglyBooked(first: number, second: number) {
      const sale = await sell(4, 1000, 0), next = refund(sale, second, second * 1000)
      const missed = await unbooked(sale, refund(sale, first, first * 1000), first * 10)
      expect(await result(next)).toMatchObject({ status: 'applied' })
      const all = [[missed, -second * 10], [(await row(next.id)).medusa_refund_id!, -second * 10]]
      expect(await booked(sale)).toEqual([...all].sort())
      return { sale, all }
    }

    it.each(['paid', 'resume', 'till retry'])('M4: 10.00 of a refund of 20.00 is still not booked (%s)', async way => {
      const { sale, all } = await wronglyBooked(2, 1), item = await goodsBack(sale)
      await pending(sale, -20)
      if (way === 'paid') {
        await applied(sale, item, 0, 0)
        expect(await booked(sale)).toEqual([...all, [(await row(item.id)).medusa_refund_id!, -10]].sort())
        return pending(sale, -10)
      }
      await charge(sale)
      const before = await effects(sale)
      await continued(item, way)
      await expectBalancePark(sale, item, before, '16.43', '10.00', '10.00', undefined, { sum: '10.00', left: '6.43 owed to the customer' })
      expect(await booked(sale)).toEqual([...all].sort())
      await pending(sale, -16.43)
    })

    it.each([false, true])('M5: a refund booked too high adds nothing to what is owed (another is not booked: %s)', async another => {
      const { sale, all } = await wronglyBooked(1, 2)
      if (another) {
        const { id } = await db()('order_transaction').where({ reference_id: all.pop()![0] }).first('id')
        await getContainer().resolve('order').softDeleteOrderTransactions([id])
      }
      const item = await goodsBack(sale), before = await effects(sale), owed = another ? 20 : 0
      await pending(sale, 0 - owed)
      await continued(item)
      await expectBalancePark(sale, item, before, `${owed}.00`, '10.00', '10.00', undefined,
        another ? { sum: '20.00', left: '0.00 owed to the customer' } : undefined)
      expect(await booked(sale)).toEqual([...all].sort())
      await pending(sale, 0 - owed)
    })

    it('M6: a refund deleted with its transaction is not missing', async () => {
      const original = await sell(), { a, re } = await first(original)
      fakeStripe.setRefundStatus(re, 'failed')
      const sale = await undoFailed(original, a.id), item = await goodsBack(sale, refund(sale))
      expect(await medusa(sale)).toEqual([])
      expect(await booked(sale)).toEqual([])
      await charge(sale)
      await pending(sale, -4.43)
      await applied(sale, item, 0, 0)
      await pending(sale, -0.43)
    })

    it('M6: a refund not booked on another order does not count', async () => {
      const other = await cashSale(), sale = await cashSale()
      await unbooked(other, unit(other), 10)
      const item = await goodsBack(sale)
      await pending(sale, -10)
      await applied(sale, item, 0, 0)
      await pending(sale, 0)
      await pending(other, -10)
    })

    it.each(['deleted', 'on another order'])('M6: a transaction that is %s books nothing', async where => {
      const sale = await cashSale(), orders = getContainer().resolve('order')
      if (where === 'deleted') {
        expect(await result(unit(sale))).toMatchObject({ status: 'applied' })
        const { id } = await db()('order_transaction').where({ order_id: sale.orderId, reference: 'refund' }).first('id')
        await orders.softDeleteOrderTransactions([id])
      } else {
        const reference_id = await unbooked(sale, unit(sale), 10), order_id = (await cashSale()).orderId
        await orders.addOrderTransactions({ order_id, amount: -10, currency_code: 'eur', reference: 'refund', reference_id })
      }
      const item = await goodsBack(sale)
      await charge(sale)
      const before = await effects(sale)
      await continued(item)
      await expectBalancePark(sale, item, before, '16.43', '10.00', '10.00', undefined, { sum: '10.00', left: '6.43 owed to the customer' })
      await pending(sale, -16.43)
    })

    it('M7: a first attempt and goodwill alone do not look for unbooked refunds', async () => {
      const sale = await cashSale(), read = reads()
      await unbooked(sale, unit(sale), 10)
      const goodwill = refund(sale, 0, 300, 'original_method', 300)
      expect(await sendInterrupted(goodwill, false)).toMatchObject({ code: 'needs_admin', reason: 'money_unconfirmed' })
      await resolve(goodwill.id, 'resume', 'money-not-sent')
      expect((await row(goodwill.id)).status).toBe('applied')
      const { receiveStep } = steps()
      jest.spyOn(steps(), 'receiveStep').mockImplementationOnce(async (...args: Parameters<typeof receiveStep>) => {
        const received = await receiveStep(...args)
        await charge(sale)
        // With 7.00 not booked that leaves 3.43, which would stop a continued refund of 10.00.
        await pending(sale, -10.43)
        return received
      })
      expect(await result(unit(sale))).toMatchObject({ status: 'applied' })
      expect((await medusa(sale)).map(part => Number(part.amount))).toEqual([10, 3, 10])
      expect(read).not.toHaveBeenCalled()
    })

    // A goodwill refund or a credit line from about the same time as the next refund would stop it for another reason.
    async function hoursAgo(sale: Sale) {
      const dates = { created_at: db().raw("created_at - interval '3 hours'") }
      for (const table of ['tally_refund', 'order_credit_line']) await db()(table).where({ order_id: sale.orderId }).update(dates)
      await db()('refund').whereIn('payment_id', sale.ids).update(dates)
    }
    async function stops(sale: Sale, item: Item, owed: string, unbooked?: { sum: string; left: string; rest?: true }, need = '10.00', part = need, paid?: string) {
      await pending(sale, 0 - Number(owed))
      const before = await effects(sale), books = await booked(sale)
      await continued(item)
      await expectBalancePark(sale, item, before, owed, need, part, paid, unbooked)
      expect(await booked(sale)).toEqual(books)
      await pending(sale, 0 - Number(owed))
    }
    // The way out the message names: refund the part in Medusa Admin on that payment, then apply that refund.
    // Medusa then also books the missing refund on that payment, with this refund's amount, so it can show that the customer owes money.
    async function refundAndApply(sale: Sale, item: Item, amount: number, balance: number, rest = false) {
      const before = await effects(sale)
      await post(`/admin/payments/${await unpaidPayment(item)}/refund`, { amount })
      await pending(sale, balance)
      const made = (await medusa(sale)).at(-1)!, applying = resolve(item.id, 'apply', made.id)
      if (rest) await expect(applying).rejects.toThrow('run tally-ledger-resolve resume to finish the rest')
      else await applying
      expect(await effects(sale)).toEqual({ ...before, money: [...before.money, [made.id, amount]], stripe: expect.any(Array) })
      expect((await row(item.id)).medusa_refunds).toContainEqual(expect.objectContaining({ paymentId: made.payment_id, refundId: made.id }))
      await pending(sale, balance)
      if (rest) return
      const after = await effects(sale)
      expect(await row(item.id)).toMatchObject({ status: 'applied', medusa_refund_id: made.id })
      expect(await result(item)).toMatchObject({ id: item.id, status: 'duplicate', refund: { totalMinor: item.payload.totalMinor } })
      expect(await effects(sale)).toEqual(after)
    }

    it.each([
      ['goodwill', 0, '10.00', { sum: '5.00', left: '5.00 owed to the customer' }, 10],
      ['a unit and goodwill', 1, '20.00', { sum: '15.00', left: '5.00 owed to the customer' }, 0],
    ] as const)('M8: %s Medusa never booked stops an honest refund (known limit)', async (_kind, quantity, owed, missing, balance) => {
      const sale = await cashSale()
      await unbooked(sale, refund(sale, quantity, quantity * 1000 + 500, 'original_method', 500), quantity * 10 + 5)
      await hoursAgo(sale)
      const item = await goodsBack(sale)
      await stops(sale, item, owed, missing)
      await refundAndApply(sale, item, 10, balance)
    })

    it('M9: a unit booked with the amount of a later goodwill stops an honest refund (known limit)', async () => {
      const sale = await cashSale()
      const unitRefund = await unbooked(sale, unit(sale), 10), goodwill = refund(sale, 0, 300, 'original_method', 300)
      expect(await result(goodwill)).toMatchObject({ status: 'applied' })
      expect(await booked(sale)).toEqual([[unitRefund, -3], [(await row(goodwill.id)).medusa_refund_id!, -3]].sort())
      await hoursAgo(sale)
      const item = await goodsBack(sale)
      // The right balance is 10.00: two units came back, 10.00 is paid for one, and the goodwill comes on top. Neither figure is right.
      await stops(sale, item, '14.00', { sum: '7.00', left: '7.00 owed to the customer' })
      await refundAndApply(sale, item, 10, -4)
    })

    it('M10: a missing refund already corrected by a credit line stops an honest refund (known limit)', async () => {
      const sale = await cashSale()
      await unbooked(sale, unit(sale), 10)
      await post(`/admin/orders/${sale.orderId}/credit-lines`, { amount: -10, reference: 'order', reference_id: sale.orderId })
      await hoursAgo(sale)
      const item = await goodsBack(sale)
      await stops(sale, item, '10.00', { sum: '10.00', left: '0.00 owed to the customer' })
      await refundAndApply(sale, item, 10, 10)
    })

    it('M11: goodwill Medusa never booked stops both parts of a split refund (known limit)', async () => {
      const sale = await sell(3, 1000, 1500)
      await unbooked(sale, refund(sale, 0, 500, 'cash', 500), 5)
      await hoursAgo(sale)
      const item = await stop(sale, refund(sale, 2, 2000), 'receive')
      await receive((await row(item.id)).return_id, sale.lineId, 2)
      expect((await row(item.id)).medusa_refunds.map(part => part.paymentId)).toEqual([sale.cards[0].id, sale.system])
      await stops(sale, item, '20.00', { sum: '5.00', left: '15.00 owed to the customer', rest: true }, '20.00', '15.00')
      await refundAndApply(sale, item, 15, -5, true)
      await stops(sale, item, '5.00', { sum: '5.00', left: '0.00 owed to the customer' }, '5.00', '5.00', '15.00')
      await refundAndApply(sale, item, 5, 5)
      expect((await medusa(sale)).map(part => Number(part.amount))).toEqual([5, 15, 5])
      expect(stripe(sale).map(part => part.amount)).toEqual([1500])
    })

    it('M12: the way out of the first part leaves too small a balance with nothing missing, and the second part stops', async () => {
      const sale = await sell(3, 1000, 1500), card = sale.cards[0].id
      const goodwill = await unbooked(sale, refund(sale, 0, 500, 'original_method', 500), 5)
      await hoursAgo(sale)
      const item = await stop(sale, refund(sale, 2, 2000), 'receive')
      await receive((await row(item.id)).return_id, sale.lineId, 2)
      expect((await row(item.id)).medusa_refunds).toMatchObject([{ paymentId: card, totalMinor: 1000 }, { paymentId: sale.system, totalMinor: 1000 }])
      await stops(sale, item, '20.00', { sum: '5.00', left: '15.00 owed to the customer', rest: true }, '20.00', '10.00')
      await refundAndApply(sale, item, 10, 0, true)
      // Medusa booked the goodwill of 5.00 with 10.00, so nothing is missing and 0.00 is too small: 10.00 is still right.
      const books = [[goodwill, -10], [(await row(item.id)).medusa_refunds[0].refundId!, -10]].sort()
      expect(await booked(sale)).toEqual(books)
      await stops(sale, item, '0.00', undefined, '10.00', '10.00', '10.00')
      await refundAndApply(sale, item, 10, 0)
      expect((await medusa(sale)).map(part => [part.payment_id, Number(part.amount)])).toEqual([[card, 5], [card, 10], [sale.system, 10]])
      expect(stripe(sale).map(part => part.amount)).toEqual([500, 1000])
    })

    it('M13: both balances can say that the customer owes money', async () => {
      const sale = await cashSale()
      await unbooked(sale, refund(sale, 0, 500, 'original_method', 500), 5)
      await hoursAgo(sale)
      const item = await goodsBack(sale), variant = await db()('product_variant').where({ sku: 'B' }).first('id')
      await editOrder(sale, 'items', { items: [{ variant_id: variant.id, quantity: 2 }] })
      await stops(sale, item, '-1.90', { sum: '5.00', left: 'that the customer owes 6.90' })
    })

    it('M14: neither balance is right when a refund is booked wrong and a charge is unpaid', async () => {
      const sale = await cashSale()
      const unitRefund = await unbooked(sale, unit(sale), 10), goodwill = refund(sale, 0, 300, 'original_method', 300)
      expect(await result(goodwill)).toMatchObject({ status: 'applied' })
      expect(await booked(sale)).toEqual([[unitRefund, -3], [(await row(goodwill.id)).medusa_refund_id!, -3]].sort())
      await hoursAgo(sale)
      const item = await goodsBack(sale)
      await charge(sale)
      // The right balance is 6.43, which is neither figure: two units came back, 10.00 is paid for one, and the customer has not paid the charge of 3.57.
      await stops(sale, item, '10.43', { sum: '7.00', left: '3.43 owed to the customer' })
    })

    it('M15: neither balance is right when goodwill is booked only in part', async () => {
      const sale = await sell(4, 1000, 0)
      const goodwill = await unbooked(sale, refund(sale, 0, 1500, 'original_method', 1500), 15), first = unit(sale)
      expect(await result(first)).toMatchObject({ status: 'applied' })
      expect(await booked(sale)).toEqual([[goodwill, -10], [(await row(first.id)).medusa_refund_id!, -10]].sort())
      await hoursAgo(sale)
      const item = await goodsBack(sale)
      // The right balance is 10.00, which is neither figure. Two units came back and only one has been paid for.
      await stops(sale, item, '0.00', { sum: '5.00', left: 'that the customer owes 5.00' })
    })

    it('M16: neither balance is right when a refund with a credit line is booked only in part', async () => {
      const sale = await sell(4, 1000, 0)
      const first = await unbooked(sale, refund(sale, 2, 2000), 20)
      await post(`/admin/orders/${sale.orderId}/credit-lines`, { amount: -20, reference: 'order', reference_id: sale.orderId })
      await hoursAgo(sale)
      const third = unit(sale)
      expect(await result(third)).toMatchObject({ status: 'applied' })
      expect(await booked(sale)).toEqual([[first, -10], [(await row(third.id)).medusa_refund_id!, -10]].sort())
      await hoursAgo(sale)
      const item = await goodsBack(sale)
      // The right balance is 10.00, which is neither figure. The fourth unit still needs to be paid for.
      await stops(sale, item, '0.00', { sum: '10.00', left: 'that the customer owes 10.00' })
    })

    it('M17: neither balance is right when a credit line covers only part of a missing refund', async () => {
      const sale = await cashSale()
      await unbooked(sale, unit(sale), 10)
      await post(`/admin/orders/${sale.orderId}/credit-lines`, { amount: -5, reference: 'order', reference_id: sale.orderId })
      await hoursAgo(sale)
      const item = await goodsBack(sale)
      // The right balance is 10.00, which is neither figure. Only the second unit still needs to be paid for.
      await stops(sale, item, '15.00', { sum: '10.00', left: '5.00 owed to the customer' })
    })

    // medusapos/app#1987: Medusa put the units of a cancelled fulfillment back into stock, so a stopped refund asks before it goes on.
    const fulfillments = async (sale: Sale) => (await db()('order_fulfillment').where({ order_id: sale.orderId }).select('fulfillment_id')).map(l => l.fulfillment_id as string)
    const cancelFulfillment = (sale: Sale, id: string) => post(`/admin/orders/${sale.orderId}/fulfillments/${id}/cancel`)
    async function fulfill(sale: Sale, quantity: number, lineId = sale.lineId, taken = quantity) {
      const before = await fulfillments(sale), start = await stock()
      await post(`/admin/orders/${sale.orderId}/fulfillments`, { location_id: location, ...items(lineId, quantity) })
      expect(await stock()).toBe(start - taken)
      return (await fulfillments(sale)).find(id => !before.includes(id))!
    }
    /** `minutes` before the refund began, or before now. */
    const cancelledEarlier = (id: string, minutes: number, from = new Date()) => db()('fulfillment').where({ id })
      .update({ canceled_at: new Date(from.getTime() - minutes * 60_000) })
    function cancelledDirections(message: string, item: Item, ids: string[], own = '', plain = true) {
      expect(message.match(/Fulfillment \S+ with units/g)).toHaveLength(ids.length)
      const run = `tally-ledger-resolve ${item.id}`
      for (const id of ids) {
        expect(message).toContain(`Fulfillment ${id} with units of this refund's lines was cancelled.`)
        expect(message).not.toContain(`return ${id} same`)
      }
      const advice = `If all of this refund's units are part of another fulfillment that still stands, use ${ids.map(id => `${run} return ${id} other`).join(' and ')}. If not, never run resume or receive for this refund: Medusa already put the units of the ${ids.length > 1 ? 'cancelled ones' : 'cancelled one'} back into stock. If some of this refund's units are part of another fulfillment that still stands, return only those, in Medusa Admin and without a refund, unless a return other than this refund's own${own && ` (${own})`} already holds them.${own && ` If Medusa refuses, cancel this refund's own return (${own}) there first.`} ${REQUESTED} ${plain ? `Settle the rest in Medusa Admin, then run ${run} end <who> <reason>.` : 'Leave this refund parked and settle the rest in Medusa Admin.'} ${REST}`
      for (const once of [advice, "If all of this refund's units", REQUESTED, REST]) expect(message.split(once)).toHaveLength(2)
      expect(message).toContain(`Once other is noted for everything listed, run ${run} resume, or ${run} receive if the customer was already paid: it records the goods and pays nothing.`)
      expect(message).not.toContain('After all listed returns')
    }

    it.each([2, 3, 0])('L1: the fulfillment was cancelled and %i units were fulfilled again', async again => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale), [id] = await fulfillments(sale)
      await cancelFulfillment(sale, id)
      expect(await stock()).toBe(start + 3)
      if (again) await fulfill(sale, again)
      cancelledDirections(await parked(sale, item), item, [id])
      expect(await effects(sale)).toEqual({ stock: start + 3 - again, returns: [], money: [], stripe: [] })
      await refused(sale, item.id, new RegExp(`^Fulfillment ${id} cannot be recorded as this refund's goods; nothing written$`), id, 'same')
      if (again === 2) return // refund-end.spec.ts ends it.
      const printed = await mark(sale, item, id, 'other')
      expect(printed).toContain(`Fulfillment ${id} recorded as other goods for refund ${(await row(item.id)).id}.`)
      expect(printed).not.toContain('If some of its units')
      if (!again) { // With nothing fulfilled there is nothing to return, and the order has no stock location.
        await resolve(item.id, 'resume')
        expect(await ledger(item.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { step: 'return' } })
        expect((await ledger(item.id)).needs_admin_reason.reason).toBeUndefined()
        expect(await row(item.id)).toMatchObject({ status: 'needs_admin', received_at: null, money_started_at: null })
        expect(await effects(sale)).toMatchObject({ stock: start + 3, money: [], stripe: [] })
        await fulfill(sale, 3)
      }
      await applied(sale, item)
      expect(await stock()).toBe(start + 1)
      await pending(sale, 0)
    })

    it.each(['resume', 'receive'])('L2: the own requested return stays open when %s sees the cancelled fulfillment', async way => {
      const sale = await cashSale(), item = await stop(sale, unit(sale), 'receive'), own = (await row(item.id)).return_id, [id] = await fulfillments(sale)
      await cancelFulfillment(sale, id)
      await fulfill(sale, 3)
      const message = await parked(sale, item, () => resolve(item.id, way))
      cancelledDirections(message, item, [id], own!)
      expect(message).toContain(`Leave this refund's return ${own} open and do not receive it.`)
      expect(await returns(sale)).toEqual([expect.objectContaining({ id: own, status: 'requested' })])
      await mark(sale, item, id, 'other')
      await applied(sale, item, 1, 0)
    })

    it.each(['cancelled', 'deleted'])('L2: an own return that was %s is not named as one that holds units', async how => {
      const sale = await cashSale(), item = await stop(sale, unit(sale), 'receive'), own = (await row(item.id)).return_id, [id] = await fulfillments(sale)
      if (how === 'cancelled') await post(`/admin/returns/${own}/cancel`)
      else await db()('return').where({ id: own }).update({ deleted_at: new Date() })
      await cancelFulfillment(sale, id)
      await fulfill(sale, 3)
      const message = await parked(sale, item)
      cancelledDirections(message, item, [id])
      expect(message).not.toContain(own!)
    })

    it('L3: receive without an own return stops the same way', async () => {
      const sale = await cashSale(), item = await stop(sale), [id] = await fulfillments(sale)
      await cancelFulfillment(sale, id)
      await fulfill(sale, 2)
      cancelledDirections(await parked(sale, item, () => resolve(item.id, 'receive')), item, [id])
    })

    it('L4: a cancelled fulfillment of other lines does not stop the refund', async () => {
      const sale = await twoLines(), [first] = await fulfillments(sale)
      await cancelFulfillment(sale, first)
      await cancelledEarlier(first, 10)
      await fulfill(sale, 3)
      const other = await fulfill(sale, 1, sale.secondLine!), item = await stop(sale)
      await cancelFulfillment(sale, other)
      await applied(sale, item)
    })

    it.each(['6 minutes before', '4 minutes before', 'link deleted', 'first attempt', 'goods recorded'])('L5: which cancelled fulfillments count (%s)', async state => {
      const sale = await cashSale(), [id] = await fulfillments(sale), item = unit(sale)
      if (state === 'goods recorded') {
        await stop(sale, item, 'receive')
        await resolve(item.id, 'receive')
        expect((await row(item.id)).received_at).toEqual(expect.any(Date))
        expect(await cancelledEarlier(id, 0)).toBe(1)
        return await applied(sale, item, 0, 0)
      }
      if (state !== 'first attempt') await stop(sale, item)
      await cancelFulfillment(sale, id)
      await fulfill(sale, 3)
      if (state === 'first attempt') {
        const start = await stock()
        expect(await result(item)).toMatchObject({ status: 'applied' })
        expect(await stock()).toBe(start + 1)
        return
      }
      if (state === 'link deleted') expect(await db()('order_fulfillment').where({ fulfillment_id: id }).update({ deleted_at: new Date() })).toBe(1)
      else expect(await cancelledEarlier(id, Number(state[0]), (await row(item.id)).created_at)).toBe(1)
      if (state === '4 minutes before') cancelledDirections(await parked(sale, item), item, [id])
      else await applied(sale, item)
    })

    it.each(['together', 'one after the other'])('L6: two fulfillments cancelled %s each need their own other', async order => {
      const sale = await cashSale(), [first] = await fulfillments(sale)
      await cancelFulfillment(sale, first)
      await cancelledEarlier(first, 10)
      const one = await fulfill(sale, 1), two = await fulfill(sale, 2), item = await stop(sale), together = order === 'together'
      await cancelFulfillment(sale, one)
      if (together) await cancelFulfillment(sale, two)
      await fulfill(sale, together ? 3 : 1)
      cancelledDirections(await parked(sale, item), item, together ? [one, two].sort() : [one])
      if (!together) {
        const elsewhere = await cashSale(), [foreign] = await fulfillments(elsewhere)
        await cancelFulfillment(elsewhere, foreign)
        for (const id of [two, foreign]) await refused(sale, item.id, new RegExp(`^Return ${id} is not a confirmed Admin return of order ${sale.orderId} that this command can record; nothing written$`), id, 'other')
      }
      await mark(sale, item, one, 'other')
      if (!together) {
        await cancelFulfillment(sale, two)
        await fulfill(sale, 2)
      }
      cancelledDirections(await parked(sale, item), item, [two])
      await mark(sale, item, two, 'other')
      await applied(sale, item)
    })

    it('L7: a split payment and a closed session stop before any part is paid', async () => {
      const sale = await sell(3, 1000, 600), item = await stop(sale), [id] = await fulfillments(sale)
      await cancelFulfillment(sale, id)
      await fulfill(sale, 2)
      const message = await parked(sale, item)
      cancelledDirections(message, item, [id])
      expect((await row(item.id)).medusa_refunds).toEqual([1, 2].map(() => expect.objectContaining({ startedAt: null, refundId: null })))
      expect(await result(command('register.session.transition', { sessionId: sale.sessionId, status: 'closed',
        at: '2026-01-01T10:00:00.000Z', counted: { cash: 2500 } }))).toMatchObject({ status: 'applied' })
      const before = await effects(sale), next = await open()
      await resolve(item.id, 'resume')
      expect((await ledger(item.id)).needs_admin_reason.reason).toBe('session_closed')
      expect(await effects(sale)).toEqual(before)
      expect(await parked(sale, item, () => resolve(item.id, 'move', next.sessionId))).toBe(message)
    })

    it("L8: an exchange's cancelled outbound fulfillment counts for a refund of its line", async () => {
      const sale = await cashSale(), variant = await db()('product_variant').where({ sku: 'C' }).first('id')
      const { exchange } = await post('/admin/exchanges', { order_id: sale.orderId }), base = `/admin/exchanges/${exchange.id}`
      await post(`${base}/inbound/items`, { ...items(sale.lineId, 1), location_id: location })
      await post(`${base}/outbound/items`, { items: [{ variant_id: variant.id, quantity: 1, unit_price: 10 }] })
      await post(`${base}/request`)
      const { data: [order] } = await getContainer().resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'order',
        fields: ['items.id', 'items.variant_id'], filters: { id: sale.orderId } })
      const lineId = order.items!.find(line => line!.variant_id === variant.id)!.id
      // Medusa reserves the outbound stock itself only when the exchange has a shipping method.
      const { id: inventoryItem } = await db()('inventory_item').where({ sku: 'C' }).first('id')
      await post('/admin/reservations', { line_item_id: lineId, inventory_item_id: inventoryItem, location_id: location, quantity: 1 })
      const id = await fulfill(sale, 1, lineId), item = await stop(sale, refund({ ...sale, lineId }, 1, 1190))
      await cancelFulfillment(sale, id)
      cancelledDirections(await parked(sale, item), item, [id])
    })

    it('L9: a cancelled fulfillment of a line Medusa keeps no stock of does not stop the refund', async () => {
      const sale = await twoLines('B'), lineId = sale.secondLine!, start = await stock()
      const item = await stop(sale, refund({ ...sale, lineId }, 1, 1000))
      for (const id of await fulfillments(sale)) await cancelFulfillment(sale, id)
      expect(await stock()).toBe(start + 3) // The other line's units: not part of this refund.
      await fulfill(sale, 1, lineId, 0) // Medusa takes back only fulfilled units.
      await applied(sale, item, 0)
      expect((await medusa(sale)).map(part => Number(part.amount))).toEqual([10])
    })

    /** A sale of 3 units in fulfillment `x` with 1 and `y` with 2. A refund of `quantity` units stops, then `y` is cancelled. */
    async function halfCancelled(quantity: number, step: 'return' | 'receive' = 'return') {
      const sale = await cashSale(), [first] = await fulfillments(sale)
      await cancelFulfillment(sale, first)
      await cancelledEarlier(first, 10)
      const x = await fulfill(sale, 1), y = await fulfill(sale, 2), item = await stop(sale, refund(sale, quantity, quantity * 1000), step), before = await stock(), own = (await row(item.id)).return_id
      await cancelFulfillment(sale, y)
      const start = await stock()
      expect(start).toBe(before + 2)
      const message = await parked(sale, item)
      cancelledDirections(message, item, [y], own ?? '')
      expect(message.includes('If Medusa refuses')).toBe(!!own)
      expect(message).not.toContain(x)
      expect(await effects(sale)).toEqual({ stock: start, returns: own ? [[own, 'requested']] : [], money: [], stripe: [] })
      return { sale, item, y, start, own }
    }

    it("L10: the refund's unit is in a fulfillment that still stands", async () => {
      const { sale, item, y, start } = await halfCancelled(1)
      await mark(sale, item, y, 'other') // It checks what the command prints.
      await applied(sale, item)
      expect(await stock()).toBe(start + 1)
      expect((await medusa(sale)).map(part => Number(part.amount))).toEqual([10])
    })

    it('L12: other for a refund of two units', async () => {
      const sale = await cashSale(), item = await stop(sale, refund(sale, 2, 2000)), [id] = await fulfillments(sale)
      await cancelFulfillment(sale, id)
      await fulfill(sale, 3)
      cancelledDirections(await parked(sale, item), item, [id])
      expect(await mark(sale, item, id, 'other')).toContain(`${twice(2)} Use other only when ${STANDS}.`)
      await applied(sale, item, 2)
    })

    it("L11: the refund's units are in both", async () => {
      const { sale, item, y, start } = await halfCancelled(2), id = await adminReturn(sale)
      expect(await stock()).toBe(start + 1)
      const log = jest.spyOn(getContainer().resolve(ContainerRegistrationKeys.LOGGER), 'info')
      await resolve(item.id, 'end', 'Dana', 'settled', 'in', 'Admin')
      expect(log).toHaveBeenCalledWith(expect.stringContaining(`If the customer was already paid for these goods, settle only this refund's units in Medusa Admin before anyone refunds them again. Medusa put the units of cancelled fulfillment ${y} back into stock when it was cancelled: don't return those, take this refund's units among them off the order with an order edit, unless one already did. Return those that are part of another fulfillment that still stands, without a refund, unless a return in Medusa already holds them. ${REQUESTED}`))
      log.mockRestore()
      expect(await ledger(item.id)).toMatchObject({ status: 'rejected', result: { released: true } })
      expect(await row(item.id)).toBeUndefined()
      expect(await effects(sale)).toEqual({ stock: start + 1, returns: [[id, 'received']], money: [], stripe: [] })
    })

    // medusapos/app#2211: only some of the refund's units came back, so the advice never reads as "pay all of it".
    it.each(['plain', 'adjustment', 'shipping'])('T1 to T4: one of two units came back on an Admin return (%s)', async kind => {
      const adjustment = kind === 'adjustment' ? -100 : 0, sale = await cashSale()
      const item = await stop(sale, refund(sale, 2, 2000 + adjustment, 'original_method', adjustment))
      if (kind === 'shipping') await db()('tally_refund').where({ command_id: item.id }).update({ shipping_minor: 100 })
      const limit = 'only for the units that came back and any shipping or adjustment in it'
      const advice = kind !== 'plain' ? `leave this refund parked, check that the customer was not already paid, and settle it in Medusa Admin, ${limit}.`
        : `check that the customer was not already paid, settle this refund in Medusa Admin, ${limit}, then run tally-ledger-resolve ${item.id} end <who> <reason>.`
      const id = await adminReturn(sale, 2, 1)
      expect(await parked(sale, item)).toContain(`Receive only those still missing in Medusa. If they did not come back, do not use same: ${advice}`)
      await refused(sale, item.id, `Receive only those still missing in Medusa. If they did not come back, ${advice} Nothing written.`, id, 'same')
      await post(`/admin/returns/${id}/receive`)
      expect((await api.delete(`/admin/returns/${id}/request`, { headers })).status).toBe(200)
      await refused(sale, item.id, `nothing written. Do not use other for it if some of its units are this refund's goods. If the rest did not come back, ${advice}`, id, 'same')
    })

    // medusapos/app#2212: Medusa already put the units of the cancelled fulfillment back into stock.
    const keepOut = (item: Item, id: string, room = true) => `Do not receive ${id} in Medusa unless all its units are part of another fulfillment that still stands; if they are not, cancel it${room ? ' before you follow the directions above' : `, run tally-ledger-resolve ${item.id} resume and follow its directions instead of these`}. If it stays and holds this refund's goods, receive it, then use tally-ledger-resolve ${item.id} return ${id} same.`
    const different = (item: Item, id: string) => ` If it stays and holds different units, use tally-ledger-resolve ${item.id} return ${id} other.`

    it.each([['T5', 3], ['T7', 1]] as const)('%s: a return was requested, then the fulfillment of %i units was cancelled', async (test, sold) => {
      const sale = await sell(sold, 1000, 0), start = await stock(), item = await stop(sale), id = await adminReturn(sale, 1, 0), [ful] = await fulfillments(sale)
      await cancelFulfillment(sale, ful)
      const message = await parked(sale, item)
      expect(message).not.toContain(`Receive ${id} in Medusa first`)
      if (test === 'T5') {
        cancelledDirections(message, item, [ful])
        expect(message).toContain(keepOut(item, id) + different(item, id))
      } else {
        expect(message).toContain(`Order line ${sale.lineId} has 0 units left.`)
        expect(message).toContain(`${keepOut(item, id, false)} If not, settle the rest in Medusa Admin, then run tally-ledger-resolve ${item.id} end <who> <reason>. ${REST}`)
        expect(message).not.toContain('holds different units')
      }
      await post(`/admin/returns/${id}/cancel`)
      cancelledDirections(await parked(sale, item), item, [ful])
      expect(await effects(sale)).toEqual({ stock: start + sold, returns: [[id, 'canceled']], money: [], stripe: [] })
    })

    it('T6: the units were fulfilled again before the return was requested', async () => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale), [ful] = await fulfillments(sale)
      await cancelFulfillment(sale, ful)
      await fulfill(sale, 3)
      const id = await adminReturn(sale, 1, 0), message = await parked(sale, item)
      cancelledDirections(message, item, [ful])
      expect(message).toContain(keepOut(item, id) + different(item, id))
      await mark(sale, item, ful, 'other')
      await receive(id, sale.lineId, 1)
      await mark(sale, item, id, 'same')
      await applied(sale, item, 0, 0)
      expect(await stock()).toBe(start + 1)
      expect((await medusa(sale)).map(part => Number(part.amount))).toEqual([10])
      await pending(sale, 0)
    })

    it.each([['T11', 2], ['T12', 4]] as const)('%s: a return of two units was requested, then one of the two fulfillments was cancelled (%i sold)', async (test, sold) => {
      const before = await stock(), sale = await sell(sold, 1000, 0), [first] = await fulfillments(sale), adjustment = test === 'T11' ? -100 : 0
      await cancelFulfillment(sale, first)
      await cancelledEarlier(first, 10)
      await fulfill(sale, 1)
      const ful = await fulfill(sale, sold - 1), item = await stop(sale, refund(sale, 2, 2000 + adjustment, 'original_method', adjustment)), id = await adminReturn(sale, 2, 0)
      await cancelFulfillment(sale, ful)
      const message = await parked(sale, item)
      expect(message).not.toContain(`Receive ${id} in Medusa first`)
      if (test === 'T11') {
        expect(message).toContain(`Order line ${sale.lineId} has 0 units left.`)
        expect(message).toContain(`${keepOut(item, id, false)} If not, leave this refund parked and settle the rest in Medusa Admin. ${REST}`)
      } else {
        cancelledDirections(message, item, [ful])
        const advice = keepOut(item, id) + different(item, id)
        expect(message).toContain(advice)
        expect(message.indexOf(advice)).toBeGreaterThan(message.indexOf('return only those, in Medusa Admin'))
      }
      await post(`/admin/returns/${id}/cancel`)
      if (test === 'T11') {
        const next = await parked(sale, item)
        cancelledDirections(next, item, [ful], '', false)
        expect(next).not.toContain(id)
      }
      const back = await adminReturn(sale)
      // Cancelling a fulfillment puts all its units back, also the ones the customer keeps (T5 too): each unit is back once.
      expect(await effects(sale)).toEqual({ stock: before, returns: [[id, 'canceled'], [back, 'received']].sort(), money: [], stripe: [] })
      expect(await row(item.id)).toMatchObject({ status: 'needs_admin', received_at: null, money_started_at: null })
    })

    it.each([3, 1])('T8: a requested return without a cancelled fulfillment keeps its words (%i sold)', async sold => {
      const sale = await sell(sold, 1000, 0), item = await stop(sale), id = await adminReturn(sale, 1, 0), run = `tally-ledger-resolve ${item.id}`
      const message = await parked(sale, item)
      expect(message).toContain(sold === 3
        ? `no stock. Receive ${id} in Medusa first, or cancel it. If these are this refund's goods, use ${run} return ${id} same. If they are different units, use ${run} return ${id} other. After all listed returns are marked other or cancelled,`
        : `no stock. Receive ${id} in Medusa first, or cancel it and run ${run} resume. If return ${id} holds this refund's goods, use ${run} return ${id} same. If not, settle the rest`)
      expect(message).not.toContain('Do not receive')
    })

    // T10, without an own return: halfCancelled(2) in L11.
    it("T9: Medusa takes the return of the unit that still stands once the refund's own return is cancelled", async () => {
      const { sale, item, start, own } = await halfCancelled(2, 'receive')
      const failure = await adminReturn(sale).then(() => undefined, (error: Error) => error)
      expect(failure?.message).toContain('Cannot request to return more items than what was fulfilled')
      expect(await stock()).toBe(start)
      const draft = await returns(sale).where({ status: 'open' }).first('id')
      expect((await api.delete(`/admin/returns/${draft.id}/request`, { headers })).status).toBe(200)
      await post(`/admin/returns/${own}/cancel`)
      const id = await adminReturn(sale)
      expect(await effects(sale)).toMatchObject({ stock: start + 1, returns: expect.arrayContaining([[own, 'canceled'], [id, 'received']]), money: [] })
    })

    // medusapos/app#2239: units of a fulfillment that still stands are not in stock yet, also when an exchange or claim is listed or the order has too few units left.
    const standing = (item: Item, holds = "a return other than this refund's own already holds them.", settle = `Settle the rest in Medusa Admin, then run tally-ledger-resolve ${item.id} end <who> <reason>.`) => `ever run resume or receive for this refund: Medusa already put the units of the cancelled one back into stock. If some of this refund's units are part of another fulfillment that still stands, return only those, in Medusa Admin and without a refund, unless ${holds} ${REQUESTED} ${settle} ${REST}`
    const advice = (message: string) => message.split('This run moved no money and no stock. ')[1]
    /** 4 units sold, `x` holds 2 and `y` 2. A refund stops, then `y` is cancelled. */
    async function twoFulfillments(quantity: number, cancel = true, afterStop?: (sale: Sale, item: Item) => Promise<void>) {
      const sale = await sell(4, 1000, 0), [sold] = await fulfillments(sale)
      await cancelFulfillment(sale, sold)
      await cancelledEarlier(sold, 10)
      await fulfill(sale, 2)
      const y = await fulfill(sale, 2), item = await stop(sale, refund(sale, quantity, quantity * 1000))
      await afterStop?.(sale, item)
      const before = await stock()
      if (cancel) await cancelFulfillment(sale, y)
      const start = await stock()
      expect(start).toBe(before + (cancel ? 2 : 0))
      return { sale, item, y, start }
    }
    /** After that, an exchange or claim asks for a unit of `x`. */
    async function besideExchange(kind: 'exchange' | 'claim', quantity: number, cancel = true, afterStop?: Parameters<typeof twoFulfillments>[2]) {
      const { sale, item, y, start } = await twoFulfillments(quantity, cancel, afterStop)
      const created = await post(`/admin/${kind}s`, { order_id: sale.orderId, ...(kind === 'claim' && { type: 'replace' }) }), base = `/admin/${kind}s/${created[kind].id}`
      await post(`${base}/inbound/items`, { ...items(sale.lineId, 1), location_id: location })
      if (kind === 'exchange') await post(`${base}/outbound/items`, { items: [{ variant_id: (await db()('product_variant').where({ sku: 'B' }).first()).id, quantity: 1 }] })
      await post(`${base}/request`)
      const { id } = await returns(sale).where({ [`${kind}_id`]: created[kind].id }).first(), message = await parked(sale, item)
      expect(message).toContain(`${kind === 'exchange' ? 'Exchange' : 'Claim'} return ${id} is requested.`)
      expect(message.includes(`Fulfillment ${y} with units of this refund's lines was cancelled.`)).toBe(cancel)
      return { sale, item, start, id: id as string, message }
    }

    it('E1: beside an exchange, the unit that still stands is returned once and the money paid once', async () => {
      const { sale, item, start, id, message } = await besideExchange('exchange', 2)
      expect(advice(message)).toBe(`N${standing(item)}`)
      const back = await adminReturn(sale) // The unit of x. The unit of y came back when y was cancelled.
      expect(await stock()).toBe(start + 1)
      await post(`/admin/payments/${sale.system}/refund`, { amount: 20 })
      // `end` first asks whose money that is.
      expect((await resolve(item.id, 'end', 'Dana', 'settled').then(() => undefined, (error: Error) => error))?.message).toContain('end <who> other-money <reason>')
      await resolve(item.id, 'end', 'Dana', 'other-money', 'settled')
      expect(await row(item.id)).toBeUndefined()
      expect(await effects(sale)).toEqual({ stock: start + 1, returns: [[id, 'requested'], [back, 'received']].sort(), money: [[expect.any(String), 20]], stripe: [] })
    })

    it('E2: beside a claim', async () => {
      const { item, message } = await besideExchange('claim', 2)
      expect(advice(message)).toBe(`N${standing(item)}`)
    })

    it('E3: a return to keep out of stock comes first, a received one can still hold the goods', async () => {
      const { sale, item } = await besideExchange('exchange', 1), id = await adminReturn(sale, 1, 0)
      expect(advice(await parked(sale, item))).toBe(`${keepOut(item, id, false)} If not, settle the rest in Medusa Admin, then run tally-ledger-resolve ${item.id} end <who> <reason>. ${REST}`)
      await post(`/admin/returns/${id}/cancel`)
      expect(advice(await parked(sale, item))).toBe(`N${standing(item)}`)
      const back = await adminReturn(sale)
      expect(advice(await parked(sale, item))).toBe(`If return ${back} holds this refund's goods, use tally-ledger-resolve ${item.id} return ${back} same. If not, n${standing(item)}`)
    })

    it('E4: too few units left and no return', async () => {
      const sale = await cashSale(), item = await stop(sale, refund(sale, 2, 2000)), [id] = await fulfillments(sale)
      await cancelFulfillment(sale, id)
      await fulfill(sale, 1)
      await editOrder(sale, `items/item/${sale.lineId}`, { quantity: 1 })
      const message = await parked(sale, item)
      expect(message).toContain(`Order line ${sale.lineId} has 1 unit left.`)
      expect(advice(message)).toBe(`N${standing(item)}`)
    })

    it('E5: an exchange without a cancelled fulfillment keeps its words', async () => {
      const { item, message } = await besideExchange('exchange', 2, false)
      expect(advice(message)).toBe(`Settle the rest in Medusa Admin, then run tally-ledger-resolve ${item.id} end <who> <reason>. ${REST}`)
    })

    /** The advice names no `end`, because `end` refuses: the refund's own return already received one of its two units. */
    async function staysParked(sale: Sale, item: Item, own: string, message: string) {
      expect(message).not.toContain(' end <who>')
      const before = await effects(sale), failure = await resolve(item.id, 'end', 'Dana', 'settled').then(() => undefined, (error: Error) => error)
      expect(failure?.message).toContain(`can't be ended: its own return ${own} brought back 1 of its 2 units.`)
      expect(await row(item.id)).toMatchObject({ status: 'needs_admin' })
      expect(await effects(sale)).toEqual(before)
    }

    it.each(['E6', 'E7'])("%s: the refund's own return, finished in Medusa with one of its two units, holds that unit", async test => {
      let own = '', sold = 0
      const finishOwn = async (sale: Sale, item: Item) => {
        sold = await stock()
        own = await beginOwn(sale, item) // The run stopped before it recorded this return.
        await post(`/admin/returns/${own}/request-items`, items(sale.lineId, 1))
        await post(`/admin/returns/${own}/request`)
        await receive(own, sale.lineId, 1)
        expect(await stock()).toBe(sold + 1) // The unit of x.
      }
      const { sale, item } = test === 'E6' ? await besideExchange('exchange', 2, true, finishOwn) : await twoFulfillments(2, true, finishOwn)
      expect(await stock()).toBe(sold + 1 + 2) // And the two units of y.
      const direction = standing(item, `another return already holds them, or this refund's own return ${own} already received them.`, 'Leave this refund parked and settle the rest in Medusa Admin.'), message = await parked(sale, item)
      expect(message).toContain(`Return ${own} is received. It holds only part of this refund's units.`)
      await staysParked(sale, item, own, message)
      if (test === 'E6') expect(advice(message)).toBe(`N${direction}`)
      else {
        const words = `If not, n${direction.replace(` ${REST}`, '')}`
        expect(message).toContain(words)
        expect(message).not.toContain('If Medusa refuses')
        // Beside an own return that is still open, only the open one can be cancelled.
        const open = await adminReturn(sale, 1, 0, sale.lineId, { tally_refund_id: (await row(item.id)).id })
        expect(await parked(sale, item)).toContain(`unless a return other than this refund's own (${open}) already holds them, and unless this refund's own return ${own} already received them. If Medusa refuses, cancel this refund's own return (${open}) there first. ${REQUESTED}`)
        await post(`/admin/returns/${open}/cancel`)
        await returns(sale).where({ id: own }).update({ deleted_at: new Date() })
        expect(await parked(sale, item)).toContain(words)
      }
      // Both units are back, so following it returns nothing more and only the money is left.
      await post(`/admin/payments/${sale.system}/refund`, { amount: 20 })
      expect(await effects(sale)).toMatchObject({ stock: sold + 3, money: [[expect.any(String), 20]], stripe: [] })
    })

    // With 3 units sold too few are left for this refund; its own return then asks for one unit, or for both.
    it.each([[3, 1], [5, 2]])("E8: %i sold, the refund's own return received one of %i units, beside a return of another till refund", async (sold, asked) => {
      const sale = await sell(sold, 1000, 0), item = await stop(sale, refund(sale, 2, 2000)), other = unit(sale)
      expect(await result(other)).toMatchObject({ status: 'applied' })
      const own = await beginOwn(sale, item)
      await post(`/admin/returns/${own}/request-items`, items(sale.lineId, asked))
      await post(`/admin/returns/${own}/request`)
      await receive(own, sale.lineId, 1)
      const message = await parked(sale, item)
      expect(message).toContain("If that refund already covers this refund's goods, never run resume for this one: leave this refund parked.")
      expect(message).toContain(asked === 1 ? 'eave this refund parked and settle the rest in Medusa Admin.'
        : 'If they did not come back, do not use same: leave this refund parked, check that the customer was not already paid, and settle it in Medusa Admin, only for the units that came back and any shipping or adjustment in it.')
      await staysParked(sale, item, own, message)
    })

    // The run stopped before it recorded the refund's own return, and one of its two units came back.
    it.each([['E9', 'same', 2], ['E10', 'other', 1]] as const)("%s: return <own> %s, with one unit received of %i asked, names no end", async (_test, goods, asked) => {
      const sale = await sell(5, 1000, 0), item = await stop(sale, refund(sale, 2, 2000)), own = await beginOwn(sale, item)
      await post(`/admin/returns/${own}/request-items`, items(sale.lineId, asked))
      await post(`/admin/returns/${own}/request`)
      await receive(own, sale.lineId, 1)
      let printed: string
      if (goods === 'same') {
        printed = `Return ${own} has too few received units of ${sale.lineId}. Receive only those still missing in Medusa. If they did not come back, leave this refund parked, check that the customer was not already paid, and settle it in Medusa Admin, only for the units that came back and any shipping or adjustment in it. Nothing written.`
        await refused(sale, item.id, new RegExp(`^${printed.replace(/\./g, '\\.')}$`), own, goods)
      } else {
        printed = await mark(sale, item, own, goods)
        expect(printed).toContain(`If some of its units are this refund's goods, run neither resume nor receive: leave this refund parked and settle the rest in Medusa Admin. ${REST}`)
      }
      await staysParked(sale, item, own, printed)
    })

    it('G1 (#2239): an own return marked other still holds one of the two units', async () => {
      const sale = await sell(5, 1000, 0), start = await stock(), item = await stop(sale, refund(sale, 2, 2000))
      const own = await adminReturn(sale, 2, 1, sale.lineId, { tally_refund_id: (await row(item.id)).id })
      expect(await parked(sale, item)).toContain(`return ${own} other`)
      await mark(sale, item, own, 'other')
      const other = await adminReturn(sale), message = await parked(sale, item)
      expect(message).not.toContain(own)
      expect(message).toContain(`Return ${other} is received. It holds only part of this refund's units.`)
      expect(message).toContain(`leave this refund parked and settle the rest in Medusa Admin. ${REST}`)
      await staysParked(sale, item, own, message)
      await post(`/admin/payments/${sale.system}/refund`, { amount: 10 })
      expect(await effects(sale)).toMatchObject({ stock: start + 2, money: [[expect.any(String), 10]], stripe: [] })
    })

    it('G2 (#2239): both units came back on the own return while another return waits', async () => {
      const sale = await sell(5, 1000, 0), start = await stock(), item = await stop(sale, refund(sale, 2, 2000))
      const own = await adminReturn(sale, 2, 2, sale.lineId, { tally_refund_id: (await row(item.id)).id })
      const waiting = await adminReturn(sale, 1, 0), message = await parked(sale, item)
      expect(message).toContain(`Return ${waiting} is requested.`)
      expect(message).toContain(`leave this refund parked and settle the rest in Medusa Admin. ${REST}`)
      expect(message).not.toContain(' end <who>')
      await expect(resolve(item.id, 'end', 'Dana', 'settled')).rejects.toThrow(`can't be ended: its own return ${own} brought back 2 of its 2 units.`)
      expect(await row(item.id)).toMatchObject({ status: 'needs_admin' })
      await post(`/admin/payments/${sale.system}/refund`, { amount: 20 })
      expect(await effects(sale)).toEqual({ stock: start + 2, returns: [[own, 'received'], [waiting, 'requested']].sort(),
        money: [[expect.any(String), 20]], stripe: [] })
    })

    it('G3 (#2239): other for a partly received return keeps the warning about the own return', async () => {
      const sale = await twoLines(), start = await stock(), item = await stop(sale, refund(sale, 2, 2000), 'receive')
      const own = (await row(item.id)).return_id
      await receive(own, sale.lineId, 1)
      const { return: { id } } = await post('/admin/returns', { order_id: sale.orderId, location_id: location })
      await post(`/admin/returns/${id}/request-items`, { items: [sale.lineId, sale.secondLine!].map(id => ({ id, quantity: 1 })) })
      await post(`/admin/returns/${id}/request`)
      await receive(id, sale.lineId, 1)
      expect(await parked(sale, item)).toContain('1 of its 2 units are back.')
      const printed = await mark(sale, item, id, 'other')
      for (const text of [printed, (await ledger(item.id)).needs_admin_reason.message]) {
        expect(text).toContain(`run neither resume nor receive: leave this refund parked and settle the rest in Medusa Admin. ${REST}`)
        expect(text).not.toContain(' end <who>')
      }
      await post(`/admin/payments/${sale.system}/refund`, { amount: 20 })
      expect(await effects(sale)).toEqual({ stock: start + 2, returns: [[own, 'partially_received'], [id, 'partially_received']].sort(),
        money: [[expect.any(String), 20]], stripe: [] })
    })

    it.each(['received', 'partially_received'])('G4 (#2239): only another line came back on the own return (%s)', async status => {
      const sale = await twoLines(), start = await stock(), request = steps().requestReturn
      // Admin adds items to the open request before the till confirms it.
      jest.spyOn(steps(), 'requestReturn').mockImplementationOnce(async (...args) => {
        const lines = status === 'received' ? [sale.secondLine!] : [sale.secondLine!, sale.lineId]
        await post(`/admin/returns/${args[1].returnId}/request-items`, { items: lines.map(id => ({ id, quantity: 1 })) })
        await request(...args)
      })
      const item = await stop(sale, unit(sale), 'receive'), own = (await row(item.id)).return_id
      await receive(own, sale.secondLine!, 1)
      const message = await parked(sale, item)
      expect(message).toMatch(/leave this refund parked and settle the rest in Medusa Admin\./i)
      expect(message).not.toContain(' end <who>')
      const entry = await ledger(item.id), prior = await row(item.id), before = await returns(sale).where({ id: own }).first()
      expect(before.status).toBe(status)
      await expect(resolve(item.id, 'end', 'Dana', 'settled')).rejects.toThrow(
        `Refund ${prior.id} can't be ended: its own return ${own} brought back units of other lines. Receive the rest in Medusa Admin, then run tally-ledger-resolve ${item.id} resume. If the rest does not come back, leave this refund parked and settle the rest in Medusa Admin. Nothing written.`)
      expect(await returns(sale).where({ id: own }).first()).toEqual(before)
      expect(await ledger(item.id)).toEqual(entry)
      expect(await row(item.id)).toEqual(prior)
      expect(await effects(sale)).toEqual({ stock: start + 1, returns: [[own, status]], money: [], stripe: [] })
    })

    /** What `other` keeps in the ledger for these ids; `mark` checks that it prints the same. */
    async function keeps(item: Item, warning: string) {
      const run = `tally-ledger-resolve ${item.id}`
      expect((await ledger(item.id)).needs_admin_reason.message)
        .toBe(`Run ${run} resume, or ${run} receive if the customer was already paid: it records the goods and pays nothing. ${warning}`)
    }
    const someOfIts = (item: Item) => `f some of its units are this refund's goods, run neither resume nor receive: settle the rest in Medusa Admin, then run tally-ledger-resolve ${item.id} end <who> <reason>.`

    it.each([1, 2])('O1 (#2239): other says what resume and receive do (refund of %i)', async units => {
      const sale = await sell(5, 1000, 0), item = await stop(sale, refund(sale, units, units * 1000)), id = await adminReturn(sale, units)
      await parked(sale, item)
      const warning = `${twice(units)} Use other only when ${broughtBack(units)}.`
      expect(await mark(sale, item, id, 'other')).toContain(warning)
      await keeps(item, warning)
    })

    it('O2 (#2239): the kept reason names both returns noted as other goods', async () => {
      const sale = await cashSale(), item = await stop(sale), one = await adminReturn(sale), two = await adminReturn(sale)
      await parked(sale, item)
      await mark(sale, item, one, 'other')
      await keeps(item, `${twice(1)} Use other only when ${broughtBack(1)}.`)
      for (const id of [two, two, one]) {
        await mark(sale, item, id, 'other')
        await keeps(item, `${twice(1)} For return ${one} and return ${two}: use other only when ${inNone(1)}.`)
      }
      await applied(sale, item)
    })

    it('O3 (#2239): the warning about a return with only part of the units stays after a second note', async () => {
      const sale = await sell(6, 1000, 0), item = await stop(sale, refund(sale, 2, 2000)), part = await adminReturn(sale), full = await adminReturn(sale, 2)
      await parked(sale, item)
      await mark(sale, item, part, 'other')
      await keeps(item, `${twice(2)} Use other only when ${broughtBack(2)}. I${someOfIts(item)} ${REST}`)
      await mark(sale, item, full, 'other')
      await keeps(item, `${twice(2)} For return ${part} and return ${full}: use other only when ${inNone(2)}. For return ${part}: i${someOfIts(item)} ${REST}`)
      const again = await adminReturn(sale)
      await mark(sale, item, again, 'other')
      await keeps(item, `${twice(2)} For return ${part} and return ${full} and return ${again}: use other only when ${inNone(2)}. For return ${part}: i${someOfIts(item)} For return ${again}: i${someOfIts(item)} ${REST}`)
    })

    it('O4 (#2239): a noted return that was cancelled since is not named', async () => {
      const sale = await cashSale(), item = await stop(sale), one = await adminReturn(sale, 1, 0), two = await adminReturn(sale)
      await parked(sale, item)
      await mark(sale, item, one, 'other')
      await post(`/admin/returns/${one}/cancel`)
      expect(await mark(sale, item, two, 'other')).not.toContain(one)
      await keeps(item, `${twice(1)} Use other only when ${broughtBack(1)}.`)
      await applied(sale, item)
    })

    it('O5 (#2239): a cancelled fulfillment and a return each keep their own condition', async () => {
      const { sale, item, y } = await halfCancelled(1), id = await adminReturn(sale)
      await parked(sale, item)
      await mark(sale, item, y, 'other')
      await mark(sale, item, id, 'other')
      await keeps(item, `${twice(1)} For fulfillment ${y}: use other only when ${STANDS}. For return ${id}: use other only when ${broughtBack(1)}.`)
    })

    it('O6 (#2239): a return and an order edit share the condition that the unit is in none of them', async () => {
      const sale = await cashSale(), item = await stop(sale)
      const { data: [order] } = await getContainer().resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'order',
        fields: ['fulfillments.id'], filters: { id: sale.orderId } })
      // Medusa requires the fulfillment to be cancelled before the edit can reduce the sold quantity.
      await post(`/admin/orders/${sale.orderId}/fulfillments/${order.fulfillments![0]!.id}/cancel`)
      await post('/admin/order-edits', { order_id: sale.orderId })
      await post(`/admin/order-edits/${sale.orderId}/items/item/${sale.lineId}`, { quantity: 2 })
      await post(`/admin/order-edits/${sale.orderId}/confirm`)
      await post(`/admin/orders/${sale.orderId}/fulfillments`, { location_id: location, ...items(sale.lineId, 2) })
      const { id: edit } = await db()('order_change').where({ order_id: sale.orderId, change_type: 'edit', status: 'confirmed' }).first()
      const id = await adminReturn(sale)
      await parked(sale, item)
      await mark(sale, item, id, 'other')
      await keeps(item, `${twice(1)} Use other only when ${broughtBack(1)}.`)
      await mark(sale, item, edit, 'other')
      await keeps(item, `${twice(1)} For return ${id} and order edit ${edit}: use other only when ${inNone(1)}.`)
    })
  },
})
