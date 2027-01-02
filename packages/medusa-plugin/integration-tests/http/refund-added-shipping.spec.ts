import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, FeatureFlag, Modules } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import { orderPendingDifference } from '../../src/workflows/tally-order-refund/credit-line-trace'
import { loadRefundOrder } from '../../src/workflows/tally-order-refund/execute'
import { fakeStripe, installFakeStripeFetch } from '../fake-stripe'
import { seed } from './seed'

jest.setTimeout(240000)
FeatureFlag.setFlag('rbac', true)
const openedAt = '2026-01-01T08:00:00.000Z'
const inAdmin = 'This shipping was added in Medusa Admin. Refund it there.'
const outside = 'This order has a refund made outside the till (Medusa shows more refunded than the till recorded). Finish it in Medusa Admin.'
const nothing = 'There is nothing to refund on this order.', paidLater = 'This order was paid in Medusa Admin after the sale. Refund it there.'
const productInAdmin = 'This product was added in Medusa Admin. Refund it there.'
const cardFailed = "This sale's card payment failed. If the customer paid another way after that, refund it in Medusa Admin. If not, there is no money to give back."
const notPaid = "Something added to this order in Medusa Admin isn't paid yet. Settle that in Medusa Admin first, then refund here."
const drift = "The order's money and its lines differ by more than rounding; an admin must look at this order."
const storeCredit = 'This refund is more than the order owes, so Medusa would record the difference as store credit. Refund shipping or an extra amount on this order in Medusa Admin.'
const overMoney = 'The refund is more than the money the order has left to refund.'
const unpayable = "The till can't settle this sale's cash rounding with this refund. Refund it in Medusa Admin."
const overShipping = 'The shipping refunded is more than the order has left to refund.'
type Row = Record<string, any>

// Shipping added after the sale is refunded in Medusa Admin; the till refunds what the sale itself took.
medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app'), env: { MEDUSA_FF_RBAC: 'true' },
  testSuite: ({ api, getContainer }) => {
    let container: MedusaContainer, data: Awaited<ReturnType<typeof seed>>, headers: Record<string, string>, restoreFetch: () => void
    beforeAll(() => { restoreFetch = installFakeStripeFetch() })
    afterAll(() => restoreFetch())
    beforeEach(async () => {
      fakeStripe.reset()
      fakeStripe.addReader('tmr_A', { location: 'tml_test' })
      container = getContainer()
      data = await seed(container)
      const email = `refund-${randomUUID()}@example.com`, password = 'integration-test-password'
      const user = await container.resolve(Modules.USER).createUsers({ email })
      const auth = container.resolve(Modules.AUTH)
      const { authIdentity } = await auth.register('emailpass', { body: { email, password } })
      await auth.updateAuthIdentities({ id: authIdentity!.id, app_metadata: { user_id: user.id } })
      await container.resolve(ContainerRegistrationKeys.LINK).create({ [Modules.USER]: { user_id: user.id }, [Modules.RBAC]: { rbac_role_id: 'role_super_admin' } })
      const login = await api.post('/auth/user/emailpass', { email, password })
      headers = { Authorization: `Bearer ${login.data.token}`, 'X-Tally-Protocol': '1' }
    })

    const db = () => container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    const send = async (type: string, payload: Row, version = 1, id = randomUUID()) => (await api.post('/tally/v1/commands', { commands: [
      { id, type, version, payload, createdAt: openedAt, deviceId: 'test-refund', attempt: 1 }] }, { headers, validateStatus: () => true })).data
    async function admin(url: string, body: Row = {}): Promise<Row> {
      const response = await api.post(`/admin/${url}`, body, { headers, validateStatus: () => true })
      expect({ url, status: response.status, message: response.data.message }).toEqual({ url, status: 200, message: undefined })
      return response.data
    }
    async function read(orderId: string): Promise<Row> {
      const { data: [order] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'order', filters: { id: orderId }, fields: ['items.id', 'items.variant_id',
        'shipping_methods.id', 'payment_collections.payments.id', 'payment_collections.payments.provider_id'] })
      return { items: order.items, methods: order.shipping_methods, payments: order.payment_collections!.flatMap(collection => collection!.payments!) }
    }
    async function openSession() {
      const session = { sessionId: randomUUID(), registerId: randomUUID() }
      expect((await send('register.session.open', { ...session, openedAt, countedFloatMinor: 100 })).results[0].status).toBe('applied')
      return session
    }
    /** 3 × 10.00 EUR (or `quantity` × `unitMinor`), 19 % tax in the price, with `cardMinor` on the card reader (one payment per amount), the rest in cash, and optionally its own
     * shipping, a rounding of its last tender, `typedMinor` on a card typed by hand taken first, one B at `bMinor`, the tax on top of its prices, and one each of the `more` variants. */
    async function sell(cards: number | number[] = 0, shippingMinor = 0, unitMinor = 1000, quantity = 3, roundingMinor = 0, typedMinor = 0, bMinor = 0, onTop = false, taxPercent = 19, more: string[] = []) {
      const session = await openSession(), clientLineId = randomUUID(), clientShippingId = randomUUID(), cardId = randomUUID(), cashId = randomUUID(), payments: Row[] = []
      const cardMinor = [cards].flat().reduce((sum, minor) => sum + minor, 0)
      const lines = [{ clientLineId, variantId: data.variantA, quantity, unitPriceMinor: unitMinor }]
      if (bMinor) lines.push({ clientLineId: randomUUID(), variantId: data.variantB, quantity: 1, unitPriceMinor: bMinor })
      if (more.includes(data.variantD)) await container.resolve(Modules.INVENTORY).createInventoryLevels({
        inventory_item_id: data.inventoryD, location_id: data.berlinId, stocked_quantity: 1 })
      for (const variantId of more) lines.push({ clientLineId: randomUUID(), variantId, quantity: 1, unitPriceMinor: unitMinor })
      const linesMinor = (quantity + more.length) * unitMinor + bMinor, exactMinor = onTop ? Math.round(linesMinor * (100 + taxPercent) / 100) : linesMinor + shippingMinor, totalMinor = exactMinor + roundingMinor
      const netMinor = onTop ? linesMinor : Math.round(exactMinor / 1.19), taxMinor = exactMinor - netMinor
      if (typedMinor) payments.push({ clientPaymentId: randomUUID(), method: 'external', amountMinor: typedMinor })
      for (const [index, amountMinor] of [cards].flat().filter(minor => minor).entries()) {
        const clientPaymentId = index ? randomUUID() : cardId
        const { data: collect } = await api.post('/tally/v1/terminal/collect', { clientPaymentId, amountMinor, currency: 'eur', readerId: 'tmr_A' }, { headers })
        fakeStripe.present('tmr_A', '4242424242424242')
        const query = new URLSearchParams({ clientPaymentId, paymentIntentId: collect.paymentIntentId })
        expect((await api.get(`/tally/v1/terminal/status?${query}`, { headers })).data).toMatchObject({ ok: true, state: 'authorized' })
        payments.push({ clientPaymentId, method: 'external', amountMinor, reference: collect.paymentIntentId })
      }
      const restMinor = totalMinor - cardMinor - typedMinor
      if (restMinor > 0 || !totalMinor) payments.push({ clientPaymentId: cashId, method: 'cash', amountMinor: restMinor })
      const shipping = { clientShippingId, name: 'Delivery', amountMinor: shippingMinor, taxStatus: 'taxable', taxMinor: shippingMinor - Math.round(shippingMinor / 1.19) }
      const { results: [sale] } = await send('order.create', { clientOrderId: randomUUID(), createdAt: openedAt, currency: 'EUR', pricesIncludeTax: !onTop, sessionId: session.sessionId,
        lines, ...(shippingMinor && { shipping: [shipping] }), subtotalMinor: onTop ? linesMinor : Math.round(linesMinor / 1.19), taxMinor, totalMinor, payments,
        ...(roundingMinor && { cashRoundings: [{ paymentId: payments.at(-1)!.clientPaymentId, minor: roundingMinor }] }),
        display: { currency: 'EUR', exponent: 2, taxInclusive: !onTop, subtotalMinor: linesMinor, discountMinor: 0, taxMinor, totalMinor, orderDiscountMinor: 0,
          lines: lines.map(line => ({ clientLineId: line.clientLineId, amountMinor: line.quantity * line.unitPriceMinor, discounts: [] })),
          ...(shippingMinor && { shipping: [{ clientShippingId, amountMinor: shippingMinor }] }) },
        taxByRate: [{ ratePpm: taxPercent * 10000, code: 'VAT', netMinor, taxMinor, grossMinor: exactMinor }] }, roundingMinor ? 7 : shippingMinor ? 5 : 3)
      expect(sale).toMatchObject({ status: 'applied' })
      return described(session, sale.serverRefs.orderId, unitMinor)
    }
    async function described(session: { sessionId: string; registerId: string }, orderId: string, unitMinor: number) {
      const { items, payments, methods } = await read(orderId)
      const id = (provider: string): string => payments.find((part: Row) => part.provider_id === provider)?.id
      const lineId = items.find((item: Row) => item.variant_id === data.variantA).id as string
      const lineB = items.find((item: Row) => item.variant_id === data.variantB)?.id as string | undefined
      return { ...session, orderId, unitMinor, lineId, lineB, own: id('pp_system_default'), card: id('pp_stripe_terminal'), methods: methods.map((method: Row) => method.id) as string[] }
    }
    type Sale = Awaited<ReturnType<typeof sell>>

    async function edit(sale: Sale, kind: 'shipping-method' | 'items' | number = 'shipping-method', shippingMajor = 4) {
      await admin('order-edits', { order_id: sale.orderId })
      if (typeof kind === 'number') await admin(`order-edits/${sale.orderId}/items/item/${sale.lineId}`, { quantity: kind })
      else await admin(`order-edits/${sale.orderId}/${kind}`, kind === 'items' ? { items: [{ variant_id: data.variantB, quantity: 1 }] }
        : { shipping_option_id: data.berlinShippingOptionId, custom_amount: shippingMajor })
      await admin(`order-edits/${sale.orderId}/confirm`)
    }
    /** A payment recorded in Medusa Admin; answers its id. */
    async function payInAdmin(orderId: string, amount = 4.76): Promise<string> {
      const before = (await read(orderId)).payments.map((part: Row) => part.id)
      const { payment_collection: { id } } = await admin('payment-collections', { order_id: orderId, amount })
      await admin(`payment-collections/${id}/mark-as-paid`, { order_id: orderId })
      return (await read(orderId)).payments.find((part: Row) => !before.includes(part.id)).id
    }
    async function returnInAdmin(sale: Sale, shipping: boolean, receive = true) {
      const { return: { id } } = await admin('returns', { order_id: sale.orderId, location_id: data.berlinId }), items = { items: [{ id: sale.lineId, quantity: 1 }] }
      await admin(`returns/${id}/request-items`, items)
      if (shipping) await admin(`returns/${id}/shipping-method`, { shipping_option_id: data.berlinShippingOptionId, custom_amount: 4 })
      await admin(`returns/${id}/request`)
      if (!receive) return
      await admin(`returns/${id}/receive`)
      await admin(`returns/${id}/receive-items`, items)
      await admin(`returns/${id}/receive/confirm`)
    }

    /** Money refunded per Medusa payment, units received back, and refund rows. */
    async function state(orderId: string) {
      const paid: Record<string, number> = {}
      for (const refund of await db()('refund').whereIn('payment_id', (await read(orderId)).payments.map((part: Row) => part.id)).whereNull('deleted_at')) {
        paid[refund.payment_id] = Math.round((paid[refund.payment_id] ?? 0) * 100 + Number(refund.amount) * 100) / 100
      }
      const { data: returns } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'return', fields: ['items.received_quantity'], filters: { order_id: orderId } })
      const units = returns.flatMap(entry => entry!.items!).reduce((sum, item) => sum + Number(item!.received_quantity), 0)
      return { paid, units, rows: (await db()('tally_refund').where({ order_id: orderId }).select('status')).map(row => row.status) }
    }
    /** Asks the quote route and then the command. A number is the total both must give; a text is the refusal both must give.
     * A quote asks once more with the store's own total, so its amount_mismatch can carry another figure, or `quotedText`.
     * A refund that returns cash rounding is sent twice: the second answer is the first, and nothing more is refunded. */
    async function ask(sale: Sale, units: number, shippingMinor: number, expected: number | string, extra: Row = {}, quotedText = expected) {
      const payload = { clientRefundId: randomUUID(), orderId: sale.orderId, sessionId: sale.sessionId, registerId: sale.registerId, shippingMinor, adjustmentMinor: 0,
        lines: units ? [{ orderLineId: sale.lineId, quantity: units, restock: true }] : [], totalMinor: units * sale.unitMinor + shippingMinor,
        destination: 'original_method', reason: 'Wrong size', createdAt: openedAt, ...extra }
      const version = extra.cashRoundingMinor ? 2 : 1, id = randomUUID(), before = await state(sale.orderId)
      const quoted = (await api.post(`/tally/v1/orders/${sale.orderId}/refund-quote`, payload, { headers, validateStatus: () => true })).data
      const answer = await send('order.refund', payload, version, id), result = answer.results?.[0] ?? answer, after = await state(sale.orderId)
      if (typeof expected === 'number') {
        expect(result).toMatchObject({ status: 'applied', refund: { totalMinor: expected } })
        expect(quoted).toMatchObject({ ok: true, totalMinor: expected })
        expect([after.units, after.rows]).toEqual([before.units + units, [...before.rows, 'applied']])
        if (version === 2) {
          expect((await send('order.refund', payload, version, id)).results[0]).toMatchObject({ status: 'duplicate', refund: result.refund })
          expect(await state(sale.orderId)).toEqual(after)
        }
      } else {
        const { code, message, data: details } = result.error ?? result
        expect(result).toMatchObject({ status: 'rejected', error: { message: expected } })
        if (expected === inAdmin) expect({ code, details }).toEqual({ code: 'order_state', details: { reason: 'shipping_added_later' } })
        if (expected === notPaid) expect({ code, details }).toEqual({ code: 'order_state', details: { reason: 'added_not_paid' } })
        expect(quoted).toMatchObject({ ok: false, code, message: quotedText, ...(details && code !== 'amount_mismatch' && { data: details }) })
        expect(after).toEqual(before)
      }
      return result
    }

    /** The refund of a unit is refused, and the order keeps its money, its units and what the customer owes. */
    async function refusedUntilPaid(sale: Sale, units = 1, extra: Row = {}) {
      const before = [await owes(sale), await creditLines(sale)]
      expect(before[0]).toBeGreaterThan(0)
      await ask(sale, units, 0, notPaid, extra)
      expect([await owes(sale), await creditLines(sale)]).toEqual(before)
    }

    it.each([['T3: not paid', 0], ['T4: partly paid in Admin', 4], ['T4b: paid but for one cent', 4.75]])('till sale, shipping added by an order edit, %s, refunds goods once it is paid', async (_name, amount) => {
      const sale = await sell()
      await edit(sale)
      if (amount) await payInAdmin(sale.orderId, amount)
      await ask(sale, 0, 400, inAdmin)
      await refusedUntilPaid(sale)
      await payInAdmin(sale.orderId, Math.round(476 - amount * 100) / 100)
      await ask(sale, 1, 0, 1000)
      await ask(sale, 2, 0, 2000)
      expect((await state(sale.orderId)).paid).toEqual({ [sale.own]: 30 })
    })

    it.each([[0.0045, 1000], [0.0055, notPaid]])('T14: %d still owed for added shipping', async (open, expected) => {
      const sale = await sell()
      await edit(sale)
      await payInAdmin(sale.orderId, Number((4.76 - open).toFixed(4)))
      expect(Number(await orderPendingDifference(db(), sale.orderId))).toBeCloseTo(open, 8)
      await ask(sale, 1, 0, expected)
    })

    it('T15: an extra amount without goods is paid while added shipping is not', async () => {
      const sale = await sell()
      await edit(sale)
      const owed = await owes(sale)
      await ask(sale, 0, 0, 100, { adjustmentMinor: 100, totalMinor: 100 })
      expect((await state(sale.orderId)).paid).toEqual({ [sale.own]: 1 })
      expect(await owes(sale)).toBeCloseTo(owed, 6)
      await refusedUntilPaid(sale)
    })

    it('T16: a unit returned in Admin without money covers the added shipping, so a sold unit is refunded', async () => {
      const sale = await sell()
      await edit(sale)
      await returnInAdmin(sale, false)
      await refundsWithoutDebt(sale)
    })

    /** Refunds a sold unit of an order that owes the customer money; the order's balance stays. */
    async function refundsWithoutDebt(sale: Sale) {
      const owed = await owes(sale)
      expect(owed).toBeLessThan(0)
      await ask(sale, 1, 0, 1000)
      expect((await state(sale.orderId)).paid).toEqual({ [sale.own]: 10 })
      expect(await owes(sale)).toBeCloseTo(owed, 6)
      expect(await creditLines(sale)).toBe(0)
    }

    it('T17: the last units with the cash rounding are refused while added shipping is not paid', async () => {
      await container.resolve(Modules.REGION).updateRegions(data.regionId, { metadata: { tally_cash_rounding_increment: '0.10' } })
      const sale = await sell(0, 0, 1001, 3, -3), last = { cashRoundingMinor: -3, totalMinor: 3000 }
      await edit(sale)
      await refusedUntilPaid(sale, 3, last)
      await payInAdmin(sale.orderId)
      await ask(sale, 3, 0, 3000, last)
    })

    /** A sale with `cardMinor` on a card payment that failed and the rest in cash, and shipping added in Admin; that edit cancels the card payment. */
    async function failedCardAndShipping(cardMinor: number) {
      fakeStripe.failNextCapture({ kind: 'refused', intentStatus: 'requires_payment_method' })
      const sale = await sell(cardMinor)
      expect(await db()('tally_terminal_payment').where({ order_id: sale.orderId }).pluck('capture_state')).toEqual(['failed'])
      await edit(sale)
      return sale
    }

    it('T18: the failed card part of a sale does not count as owed for added shipping', async () => {
      const sale = await failedCardAndShipping(1000)
      await refusedUntilPaid(sale)
      await payInAdmin(sale.orderId)
      expect(await owes(sale)).toBeCloseTo(10, 6)
      await ask(sale, 1, 0, drift)
      expect(await state(sale.orderId)).toEqual({ paid: {}, units: 0, rows: [] })
    })

    it('T19: a raised quantity that is not paid, beside sold shipping, keeps its answer', async () => {
      const sale = await sell(0, 500)
      await admin('order-edits', { order_id: sale.orderId })
      await admin(`order-edits/${sale.orderId}/items/item/${sale.lineId}`, { quantity: 4 })
      await admin(`order-edits/${sale.orderId}/confirm`)
      expect(await owes(sale)).toBeGreaterThan(0)
      await ask(sale, 1, 0, drift)
    })

    it('Q1–3: after B comes back, the till waits for the rest of the price of the fourth A', async () => {
      const sale = await sell(0, 0, 1000, 3, 0, 0, 500)
      await edit(sale, 4)
      const before = [await owes(sale), await creditLines(sale)]
      expect(before[0]).toBeCloseTo(10, 6)
      await ask(sale, 1, 0, drift)
      expect([await owes(sale), await creditLines(sale)]).toEqual(before)
      await returnInAdmin({ ...sale, lineId: sale.lineB! }, false)
      expect(await owes(sale)).toBeCloseTo(5, 6)
      await refusedUntilPaid(sale)
      await payInAdmin(sale.orderId, 5)
      expect(await owes(sale)).toBeCloseTo(0, 6)
      await ask(sale, 1, 0, 1000)
      expect((await state(sale.orderId)).paid).toEqual({ [sale.own]: 10 })
      expect(await owes(sale)).toBeCloseTo(0, 6)
    })

    it.each([
      ['Q4–5: the fourth A was paid in full', 10, 500, -5],
      ['Q6: half of the fourth A was paid', 5, 500, 0],
      ['Q7: B alone covers the fourth A', 0, 1000, 0],
    ])('%s, the till refunds one A after B comes back', async (_name, paid, bMinor, balance) => {
      const sale = await sell(0, 0, 1000, 3, 0, 0, bMinor)
      await edit(sale, 4)
      if (paid) await payInAdmin(sale.orderId, paid)
      if (paid === 10) {
        const before = [await owes(sale), await creditLines(sale)]
        expect(before[0]).toBeCloseTo(0, 6)
        await ask(sale, 1, 0, drift)
        expect([await owes(sale), await creditLines(sale)]).toEqual(before)
      }
      await returnInAdmin({ ...sale, lineId: sale.lineB! }, false)
      expect(await owes(sale)).toBeCloseTo(balance, 6)
      await ask(sale, 1, 0, 1000)
      expect((await state(sale.orderId)).paid).toEqual({ [sale.own]: 10 })
      expect(await owes(sale)).toBeCloseTo(balance, 6)
    })

    it('Q8: when one A covers the increase, the till refunds the next A at 10.01', async () => {
      const sale = await sell()
      await edit(sale, 4)
      await returnInAdmin(sale, false)
      expect(await owes(sale)).toBeCloseTo(0, 6)
      await ask(sale, 1, 0, 1001, { totalMinor: 1001 })
      expect((await state(sale.orderId)).paid).toEqual({ [sale.own]: 10.01 })
      expect(await owes(sale)).toBeCloseTo(0.01, 6)
    })

    it.each([['Q9: A', 5, 10], ['Q10: B', 3, 5]])('%s went up by two and one came back, so the till waits before refunding A', async (_name, quantity, balance) => {
      const sale = await sell(0, 0, 1000, 3, 0, 0, 500)
      const changed = quantity === 5 ? sale : { ...sale, lineId: sale.lineB! }
      await edit(changed, quantity)
      await returnInAdmin(changed, false)
      expect(await owes(sale)).toBeCloseTo(balance, 6)
      await refusedUntilPaid(sale)
    })

    it.each([
      ['Q11: all three A', 3, 0, 0],
      ['Q12: another A after a till refund', 1, 1001, 0],
      ['Q13: one A on a sale paid by card and cash', 1, 0, 2000],
    ])('%s must wait for the rest of the price of the fourth A', async (_name, units, totalMinor, card) => {
      const sale = await sell(card, 0, 1000, 3, 0, 0, 500)
      if (totalMinor) {
        await ask(sale, 1, 0, 1000)
        expect((await state(sale.orderId)).paid).toEqual({ [sale.own]: 10 })
        expect(await owes(sale)).toBeCloseTo(0, 6)
      }
      await edit(sale, 4)
      await returnInAdmin({ ...sale, lineId: sale.lineB! }, false)
      expect(await owes(sale)).toBeCloseTo(5, 6)
      await refusedUntilPaid(sale, units, totalMinor ? { totalMinor } : {})
    })

    it('Q14: the till pays an extra amount alone while the fourth A is still unpaid', async () => {
      const sale = await sell(0, 0, 1000, 3, 0, 0, 500)
      await edit(sale, 4)
      await returnInAdmin({ ...sale, lineId: sale.lineB! }, false)
      expect(await owes(sale)).toBeCloseTo(5, 6)
      await ask(sale, 0, 0, 100, { adjustmentMinor: 100, totalMinor: 100 })
      expect((await state(sale.orderId)).paid).toEqual({ [sale.own]: 1 })
      expect(await owes(sale)).toBeCloseTo(5, 6)
    })

    it.each([
      ['Q15: the till refunds one A after the increase was undone and B came back', 3, -5],
      ['Q16: the till asks for an admin check after A was lowered to two', 2, -10],
      ['Q17: the till asks for an admin check after B was removed', 0, -5],
    ])('%s', async (_name, quantity, balance) => {
      const sale = await sell(0, 0, 1000, 3, 0, 0, 500)
      if (quantity === 3) await edit(sale, 4)
      const { data: { order } } = await api.get(`/admin/orders/${sale.orderId}?fields=fulfillments.id`, { headers })
      for (const { id } of order.fulfillments) await admin(`orders/${sale.orderId}/fulfillments/${id}/cancel`)
      await edit(quantity ? sale : { ...sale, lineId: sale.lineB! }, quantity)
      await handOver(sale, sale.lineId)
      if (quantity) await handOver(sale, sale.lineB!)
      if (quantity === 3) await returnInAdmin({ ...sale, lineId: sale.lineB! }, false)
      const before = [await owes(sale), await creditLines(sale)]
      expect(before[0]).toBeCloseTo(balance, 6)
      if (quantity === 3) await refundsWithoutDebt(sale)
      else await ask(sale, 1, 0, drift)
      expect([await owes(sale), await creditLines(sale)]).toEqual(before)
    })

    it('Q25: two products sold in different quantities are not a raised quantity', async () => {
      const sale = await sell(0, 0, 1000, 3, 0, 0, 500)
      await edit(sale)
      expect((await loadRefundOrder(container, sale.orderId))!.addedUnpaid).toEqual({ product: false, shipping: true, raised: false })
    })

    it('Q26: raising a product that was added later is not a raised sold quantity', async () => {
      const sale = await sell()
      await edit(sale, 'items')
      const { data: { order } } = await api.get(`/admin/orders/${sale.orderId}?fields=items.id`, { headers })
      await edit({ ...sale, lineId: order.items.find((item: Row) => item.id !== sale.lineId).id }, 2)
      expect(await owes(sale)).toBeCloseTo(11.9, 6)
      expect((await loadRefundOrder(container, sale.orderId))!.addedUnpaid).toEqual({ product: true, shipping: false, raised: false })
    })

    /** Refunds A one unit at a time. */
    async function oneByOne(sale: Sale, amounts: number[], adminRefunds: Record<string, number> = {}) {
      for (const amount of amounts) await ask(sale, 1, 0, amount, { totalMinor: amount })
      expect((await state(sale.orderId)).paid).toEqual({ [sale.own]: amounts.reduce((sum, amount) => sum + amount, 0) / 100, ...adminRefunds })
    }

    it.each([
      ['Q28: the rest of the fourth A was paid after B came back', 0, 500, 5],
      ['Q29: half of the fourth A was paid', 5, 500, 0],
      ['Q30: B alone covers the fourth A', 0, 1000, 0],
      ['Q31: the fourth A was paid in full and the price of B was given back in Admin', 10, 500, -5],
    ])('%s, and the till refunds the three sold A one at a time', async (_name, paid, bMinor, rest) => {
      const sale = await sell(0, 0, 1000, 3, 0, 0, bMinor)
      await edit(sale, 4)
      const later = paid ? await payInAdmin(sale.orderId, paid) : ''
      await returnInAdmin({ ...sale, lineId: sale.lineB! }, false)
      if (rest > 0) await payInAdmin(sale.orderId, rest)
      if (rest < 0) await admin(`payments/${later}/refund`, { amount: -rest })
      expect(await owes(sale)).toBeCloseTo(0, 6)
      await oneByOne(sale, [1000, 1001, 999], rest < 0 ? { [later]: -rest } : {})
    })

    it('Q32: one A covers the increase, and the till refunds the other three one at a time', async () => {
      const sale = await sell()
      await edit(sale, 4)
      await returnInAdmin(sale, false)
      await oneByOne(sale, [1001, 999, 1000])
    })

    it('Q33: one cent of the fourth A is unpaid, so the till waits for that cent', async () => {
      const sale = await sell(0, 0, 1000, 3, 0, 0, 500)
      await edit(sale, 4)
      await payInAdmin(sale.orderId, 4.99)
      await returnInAdmin({ ...sale, lineId: sale.lineB! }, false)
      expect(await owes(sale)).toBeCloseTo(0.01, 6)
      await refusedUntilPaid(sale)
      await payInAdmin(sale.orderId, 0.01)
      await oneByOne(sale, [1000, 1001, 999])
    })

    it.each([['Q34: shipping', 476], ['Q35: a product', 595]] as const)('%s added in Admin is covered by B, and the till refunds the four A one at a time', async (name, bMinor) => {
      const sale = await sell(0, 0, 1000, 4, 0, 0, bMinor)
      await edit(sale, name.startsWith('Q35') ? 'items' : 'shipping-method')
      await returnInAdmin({ ...sale, lineId: sale.lineB! }, false)
      expect(await owes(sale)).toBeCloseTo(0, 6)
      await oneByOne(sale, [1000, 1001, 999, 1000])
    })

    it.each([['Q48: the rest was paid after B came back', 1059, [1259, 1261, 1260], 0], ['Q49: the fourth A was paid in full and the price of B was given back', 1014, [1206, 1207, 1206], 5.94]] as const)(
      'tax on top, one A refunded before A is raised to four. %s, and the till refunds the other two', async (_name, unitMinor, amounts, back) => {
        const sale = await sell(0, 0, unitMinor, 3, 0, 0, 499, true)
        await ask(sale, 1, 0, amounts[0], { totalMinor: amounts[0] })
        await edit(sale, 4)
        const later = back ? await payInAdmin(sale.orderId, await owes(sale)) : ''
        await returnInAdmin({ ...sale, lineId: sale.lineB! }, false)
        if (back) await admin(`payments/${later}/refund`, { amount: back })
        else await payInAdmin(sale.orderId, await owes(sale))
        expect(Math.abs(await owes(sale))).toBeLessThan(0.005)
        for (const amount of amounts.slice(1)) await ask(sale, 1, 0, amount, { totalMinor: amount })
        expect((await state(sale.orderId)).paid).toEqual({ [sale.own]: amounts.reduce((sum, amount) => sum + amount, 0) / 100, ...(back && { [later]: back }) })
      })

    async function tax(rate: number) {
      const { tax_rates: rates } = (await api.get('/admin/tax-rates?limit=100', { headers })).data
      await admin(`tax-rates/${rates.find((rate: Row) => rate.code === 'DE19').id}`, { rate })
    }

    describe('#2311 the till refunds goods when the additions are covered', () => {
      async function refundA(card = 0) {
        await tax(7)
        const sale = await sell(card, 0, 508, 3, 0, 0, 508, true, 7)
        await returnInAdmin({ ...sale, lineId: sale.lineB! }, false)
        await ask(sale, 1, 0, 544, { totalMinor: 544 })
        return sale
      }

      it.each([['pays 5.43 once one cent is paid', true], ['pays 5.43 and refunds the whole sale one unit at a time', false]] as const)(
        'Q60: with tax on top the till %s', async (_name, cent) => {
          const sale = await refundA()
          await edit(sale, 4)
          expect(await creditLines(sale)).toBe(0)
          expect(await owes(sale)).toBeCloseTo(0.0068, 6)
          if (cent) await payInAdmin(sale.orderId, 0.01)
          await ask(sale, 1, 0, 543, { totalMinor: 543 })
          if (cent) return
          expect((await state(sale.orderId)).paid).toEqual({ [sale.own]: 10.87 })
          await oneByOne(sale, [544, 543], { [sale.own]: 21.74 })
          expect(Math.abs(await owes(sale))).toBeLessThan(0.005)
        })

      it.each([1, 100])('Q61: the refund gave an extra amount of %d cents, and the till refuses the next A', async extra => {
        const sale = await sell(0, 0, 1000, 3, 0, 0, 1000)
        await returnInAdmin({ ...sale, lineId: sale.lineB! }, false)
        await ask(sale, 1, 0, 1000 + extra, { adjustmentMinor: extra, totalMinor: 1000 + extra })
        await edit(sale, 4)
        expect(await creditLines(sale)).toBe(0)
        expect(await owes(sale)).toBeCloseTo(extra / 100, 6)
        await refusedUntilPaid(sale, 1, { totalMinor: 1001 })
      })

      it.each([['Q62', 999], ['Q63', 1000]] as const)('%s: the till waits for the last cent of the goods or delivery', async (_, b) => {
        const sale = await sell(0, 0, 1000, 3, 0, 0, b)
        await returnInAdmin({ ...sale, lineId: sale.lineB! }, false)
        await edit(sale, 4)
        if (b === 1000) {
          await tax(0)
          await edit(sale, 'shipping-method', 0.01)
        }
        expect(await owes(sale)).toBeCloseTo(0.01, 6)
        await refusedUntilPaid(sale)
      })

      it('Q64: the till pays 5.43 for A and leaves the added product to Admin', async () => {
        const sale = await refundA()
        await admin('order-edits', { order_id: sale.orderId })
        await admin(`order-edits/${sale.orderId}/items`, { items: [{ variant_id: data.variantC, quantity: 1, unit_price: 5.08 }] })
        await admin(`order-edits/${sale.orderId}/confirm`)
        expect(await owes(sale)).toBeCloseTo(0.0068, 6)
        const { items } = await read(sale.orderId)
        const orderLineId = items.find((item: Row) => item.variant_id === data.variantC).id
        const product = { lines: [{ orderLineId, quantity: 1, restock: true }], totalMinor: 544 }
        expect((await ask(sale, 0, 0, productInAdmin, product)).error.data).toEqual({ reason: 'product_added_later' })
        await ask(sale, 1, 0, 543, { totalMinor: 543 })
      })

      it('Q65: the till pays 5.43 when B covers the added delivery', async () => {
        const sale = await refundA()
        await edit(sale, 'shipping-method', 5.08)
        expect(await owes(sale)).toBeCloseTo(0.0068, 6)
        await ask(sale, 1, 0, 543, { totalMinor: 543 })
      })

      it('Q66: the till refuses D after the prices of A and D change', async () => {
        await container.resolve(Modules.INVENTORY).adjustInventory(data.inventoryC, data.berlinId, 5)
        const sale = await sell(0, 0, 1000, 1, 0, 0, 1000, false, 19, [data.variantC, data.variantD])
        await container.resolve(Modules.INVENTORY).adjustInventory(data.inventoryD, data.berlinId, 5)
        const { items } = await read(sale.orderId)
        const c = items.find((item: Row) => item.variant_id === data.variantC).id
        const d = items.find((item: Row) => item.variant_id === data.variantD).id
        await returnInAdmin({ ...sale, lineId: sale.lineB! }, false)
        await ask(sale, 1, 0, 1000)
        await edit({ ...sale, lineId: c }, 2)
        await admin('order-edits', { order_id: sale.orderId })
        await admin(`order-edits/${sale.orderId}/items/item/${sale.lineId}`, { quantity: 1, unit_price: 9.99 })
        await admin(`order-edits/${sale.orderId}/items/item/${d}`, { quantity: 1, unit_price: 10.01 })
        await admin(`order-edits/${sale.orderId}/confirm`)
        expect(await owes(sale)).toBeCloseTo(0.01, 6)
        await refusedUntilPaid({ ...sale, lineId: d, unitMinor: 1001 })
      })

      it('Q67: the till waits while another return of A is requested', async () => {
        const sale = await refundA()
        await edit(sale, 4)
        await returnInAdmin(sale, false, false)
        await ask(sale, 1, 0, notPaid, { totalMinor: 544 })
      })

      it.each([[5, 0.008], [6, 0.0136]])('Q68: the till pays 5.43 after refunding two products together, %d of A sold', async (sold, open) => {
        await tax(7)
        await container.resolve(Modules.INVENTORY).adjustInventory(data.inventoryA, data.berlinId, 10)
        const sale = await sell(0, 0, 508, sold, 0, 0, 508, true, 7, [data.variantC])
        await returnInAdmin({ ...sale, lineId: sale.lineB! }, false)
        const { items } = await read(sale.orderId)
        const lines = items.filter((item: Row) => item.id !== sale.lineB).map((item: Row) => ({ orderLineId: item.id, quantity: 1, restock: true }))
        await ask(sale, 2, 0, 1088, { lines, totalMinor: 1088 })
        await edit(sale, sold + 1)
        expect(await owes(sale)).toBeCloseTo(open, 6)
        await ask(sale, 1, 0, 543, { totalMinor: 543 })
      })

      it('Q59: the till pays 5.44 and 5.43 when A is raised first and B comes back for it', async () => {
        await tax(7)
        const sale = await sell(0, 0, 508, 3, 0, 0, 508, true, 7)
        await edit(sale, 4)
        await returnInAdmin({ ...sale, lineId: sale.lineB! }, false)
        await ask(sale, 1, 0, 544, { totalMinor: 544 })
        expect(await owes(sale)).toBeCloseTo(0.0068, 6)
        await ask(sale, 1, 0, 543, { totalMinor: 543 })
      })

      // The goods sold are the order's first version: here version 4 already has three A. D keeps the order in credit, so the refund writes no credit line.
      it('Q85: the till pays 5.43 when A was raised before anything came back', async () => {
        await tax(7)
        const sale = await sell(0, 0, 508, 2, 0, 0, 508, true, 7, [data.variantC, data.variantD])
        await edit(sale, 3)
        const { items } = await read(sale.orderId)
        const line = (variant: string) => items.find((item: Row) => item.variant_id === variant).id
        await returnInAdmin({ ...sale, lineId: sale.lineB! }, false)
        await returnInAdmin({ ...sale, lineId: line(data.variantD) }, false)
        const lines = [sale.lineId, line(data.variantC)].map(orderLineId => ({ orderLineId, quantity: 1, restock: true }))
        await ask(sale, 2, 0, 1088, { lines, totalMinor: 1088 })
        await edit(sale, 4)
        expect(await creditLines(sale)).toBe(0)
        expect(await owes(sale)).toBeCloseTo(0.0068, 6)
        await ask(sale, 1, 0, 543, { totalMinor: 543 })
      })

      it('Q69: the till pays 5.43 when half the sale was paid by card', async () => {
        const sale = await refundA(1087)
        await edit(sale, 4)
        expect(await owes(sale)).toBeCloseTo(0.0068, 6)
        await ask(sale, 1, 0, 543, { totalMinor: 543 })
        expect((await state(sale.orderId)).paid).toEqual({ [sale.card]: 10.87 })
      })

      it.each([0.5, 1.5])('the till checks the rounding limit at %s cents', async cents => {
        await tax(7)
        const sale = await sell(0, 0, 550, 3, 0, 0, 550, true, 7, cents === 0.5 ? [] : [data.variantC, data.variantD])
        await returnInAdmin({ ...sale, lineId: sale.lineB! }, false)
        const { items } = await read(sale.orderId)
        const lines = items.filter((item: Row) => item.id !== sale.lineB).map((item: Row) => ({ orderLineId: item.id, quantity: 1, restock: true }))
        await ask(sale, lines.length, 0, 589 * lines.length, { lines, totalMinor: 589 * lines.length })
        await edit(sale, 4)
        expect(Number(await orderPendingDifference(db(), sale.orderId))).toBeCloseTo(cents / 100, 8)
        expect((await loadRefundOrder(container, sale.orderId))!.addedUnpaid?.raised).toBe(cents === 0.5 ? undefined : true)
        await ask(sale, 1, 0, cents === 0.5 ? 588 : notPaid, { totalMinor: 588 })
      })
    })

    it('Q70: on a sale paid by card only, the till waits until a fourth A is paid, then refunds to the card', async () => {
      const sale = await sell(3500, 0, 1000, 3, 0, 0, 500)
      await edit(sale, 4)
      await returnInAdmin({ ...sale, lineId: sale.lineB! }, false)
      expect(await owes(sale)).toBeCloseTo(5, 6)
      await refusedUntilPaid(sale)
      await payInAdmin(sale.orderId, 5)
      expect((await ask(sale, 1, 0, 1000)).refund.byMethod).toEqual({ external: 1000 })
      expect((await state(sale.orderId)).paid).toEqual({ [sale.card]: 10 })
    })

    it('Q71: one more of each product, one B comes back, and the till waits until the rest is paid', async () => {
      const sale = await sell(0, 0, 1000, 3, 0, 0, 595)
      await edit(sale, 4)
      await edit({ ...sale, lineId: sale.lineB! }, 2)
      expect(await owes(sale)).toBeCloseTo(15.95, 6)
      await ask(sale, 1, 0, drift)
      await returnInAdmin({ ...sale, lineId: sale.lineB! }, false)
      expect(await owes(sale)).toBeCloseTo(10, 6)
      await refusedUntilPaid(sale)
      await payInAdmin(sale.orderId, 5)
      await refusedUntilPaid(sale)
      await payInAdmin(sale.orderId, 5)
      await ask(sale, 1, 0, 1000)
      expect((await state(sale.orderId)).paid).toEqual({ [sale.own]: 10 })
    })

    it('Q50: one cent more than the price of an A, and the till still refunds the next A', async () => {
      const sale = await sell(0, 0, 1000, 3, 0, 0, 1000)
      await edit(sale, 4)
      await returnInAdmin({ ...sale, lineId: sale.lineB! }, false)
      await ask(sale, 1, 0, 1001, { adjustmentMinor: 1, totalMinor: 1001 })
      await ask(sale, 1, 0, 1001, { totalMinor: 1001 })
      await ask(sale, 1, 0, 999, { totalMinor: 999 })
    })

    it('Q51: after two refunds, one with an extra cent, the till waits for two cents of added shipping, and refunds the last A once they are paid', async () => {
      const sale = await sell()
      for (const extra of [0, 1]) await ask(sale, 1, 0, 1000 + extra, { adjustmentMinor: extra, totalMinor: 1000 + extra })
      await edit(sale, 'shipping-method', 0.02)
      await refusedUntilPaid(sale, 1, { totalMinor: 999 })
      await payInAdmin(sale.orderId, 0.02)
      await ask(sale, 1, 0, 999, { totalMinor: 999 })
    })

    it('Q52: shipping added after two refunds, one with an extra cent, is paid, then more is added and paid, and the till refunds the last A', async () => {
      const sale = await sell()
      for (const extra of [0, 1]) await ask(sale, 1, 0, 1000 + extra, { adjustmentMinor: extra, totalMinor: 1000 + extra })
      for (const _round of [1, 2]) {
        await edit(sale)
        await refusedUntilPaid(sale, 1, { totalMinor: 999 })
        await payInAdmin(sale.orderId)
      }
      await ask(sale, 1, 0, 999, { totalMinor: 999 })
      expect((await state(sale.orderId)).paid).toEqual({ [sale.own]: 30 })
    })

    it.each([1, 2])('Q54: after refunding an extra %d fils in KWD, the till still refunds the next two units', async extra => {
      const sale = await sell(0, 0, 1000, 3, 0, 0, 1000)
      await edit(sale, 4)
      await returnInAdmin({ ...sale, lineId: sale.lineB! }, false)
      await db()('order').where({ id: sale.orderId }).update({ currency_code: 'kwd' })
      const kwd = { ...sale, unitMinor: 10000 }
      await ask(kwd, 1, 0, 10000 + extra, { adjustmentMinor: extra, totalMinor: 10000 + extra })
      await ask(kwd, 1, 0, 10001, { totalMinor: 10001 })
      await ask(kwd, 1, 0, 9999, { totalMinor: 9999 })
    })

    describe('#2307 the till refunds goods once a price raised in Admin is paid', () => {
      beforeEach(async () => { await container.resolve(Modules.INVENTORY).adjustInventory(data.inventoryA, data.berlinId, 30) })

      async function price(sale: Sale, unitMajor: number, quantity = 3, lineId = sale.lineId) {
        await admin('order-edits', { order_id: sale.orderId })
        await admin(`order-edits/${sale.orderId}/items/item/${lineId}`, { quantity, unit_price: unitMajor })
        await admin(`order-edits/${sale.orderId}/confirm`)
      }
      const backB = (sale: Sale) => returnInAdmin({ ...sale, lineId: sale.lineB! }, false)
      const sellAB = () => sell(0, 0, 1000, 3, 0, 0, 500)

      it.only('PROBE what the refund does after an edit', async () => {
        const out: string[] = []
        const again = async (sale: Sale) => {
          const steps: string[] = [`owes ${await owes(sale)}`]
          for (let i = 0; i < 3; i++) {
            let total = sale.unitMinor
            for (let tries = 0; tries < 2; tries++) {
              const payload = { clientRefundId: randomUUID(), orderId: sale.orderId, sessionId: sale.sessionId, registerId: sale.registerId, shippingMinor: 0, adjustmentMinor: 0,
                lines: [{ orderLineId: sale.lineId, quantity: 1, restock: true }], totalMinor: total, destination: 'original_method', reason: 'Wrong size', createdAt: openedAt }
              const answer = await send('order.refund', payload, 1, randomUUID()), result = answer.results?.[0] ?? answer
              const server = result.error?.data?.serverMinor
              steps.push(`${result.status} ${result.refund?.totalMinor ?? ''} ${result.error ? `${result.error.message.slice(0, 60)} ${JSON.stringify(result.error.data ?? {})}` : ''} owes ${await owes(sale)}`)
              if (server === undefined || server === 0 || server === total) break
              total = server
            }
          }
          steps.push(`paid ${JSON.stringify((await state(sale.orderId)).paid)} credit ${await creditLines(sale)}`)
          return steps
        }
        const run = async (name: string, change: (sale: Sale) => Promise<unknown>, make: () => Promise<Sale> = sellAB) => {
          try {
            const sale = await make()
            try { await change(sale) } catch (error: any) { out.push(`PROBE ${name}: CHANGE REFUSED ${JSON.stringify(error.response?.data ?? error.message).slice(0, 200)}`); return }
            out.push(`PROBE ${name}: ${(await again(sale)).join(' | ')}`)
          } catch (error: any) { out.push(`PROBE ${name}: FAILED ${String(error.message).slice(0, 200)}`) }
        }
        await run('plain', async () => undefined)
        await run('A lowered to 2', sale => edit(sale, 2))
        await run('B removed', sale => edit({ ...sale, lineId: sale.lineB! }, 0))
        await run('B price 5 to 2', sale => price(sale, 2, 1, sale.lineB!))
        await run('A price 10 to 8', sale => price(sale, 8))
        await run('A return requested', sale => returnInAdmin(sale, false, false))
        await run('A return received no money', sale => returnInAdmin(sale, false))
        await run('B return requested', sale => returnInAdmin({ ...sale, lineId: sale.lineB! }, false, false))
        await run('B return received no money', sale => backB(sale))
        await run('shipping added unpaid', sale => edit(sale))
        throw new Error(`\n${out.join('\n')}\n`)
      })

      it('Q72: A went from 10.00 to 14.00 and B came back, so the till waits before refunding A, but pays an extra amount alone', async () => {
        const sale = await sellAB()
        await price(sale, 14)
        await backB(sale)
        expect(await owes(sale)).toBeCloseTo(7, 6)
        await refusedUntilPaid(sale, 1, { totalMinor: 1400 })
        expect(await state(sale.orderId)).toEqual({ paid: {}, units: 1, rows: [] })
        await ask(sale, 0, 0, 100, { adjustmentMinor: 100, totalMinor: 100 })
        expect(await owes(sale)).toBeCloseTo(7, 6)
        await refusedUntilPaid(sale, 1, { totalMinor: 1400 })
        await payInAdmin(sale.orderId, 7)
        expect(await owes(sale)).toBeCloseTo(0, 6)
        await oneByOne(sale, [1400, 1400], { [sale.own]: 29 })
        await ask(sale, 1, 0, overMoney, { totalMinor: 1400 }, "The refund total differs from the store's.")
      })

      it('Q73: A went from 10.00 to 14.00 and nothing came back, so the till asks for an admin check, also once it is paid', async () => {
        const sale = await sellAB()
        await price(sale, 14)
        expect(await owes(sale)).toBeCloseTo(12, 6)
        await ask(sale, 1, 0, drift, { totalMinor: 1400 })
        await payInAdmin(sale.orderId, 12)
        expect(await owes(sale)).toBeCloseTo(0, 6)
        await ask(sale, 1, 0, drift, { totalMinor: 1400 })
      })

      it('Q74: A went from 10.00 to 8.00, and the till asks for an admin check', async () => {
        const sale = await sellAB()
        await price(sale, 8)
        expect(await owes(sale)).toBeCloseTo(-6, 6)
        await ask(sale, 1, 0, drift, { totalMinor: 800 })
      })

      it('Q75: A went from 10.00 to 14.00 and back, and the till refunds the three A one at a time', async () => {
        const sale = await sellAB()
        await price(sale, 14)
        await price(sale, 10)
        expect(await owes(sale)).toBeCloseTo(0, 6)
        await oneByOne(sale, [1000, 1000, 1000])
      })

      it('Q76: A went up by 4.00 and B down by 4.00, and the till asks for an admin check', async () => {
        const sale = await sellAB()
        await price(sale, 14)
        await price(sale, 1, 1, sale.lineB!)
        expect(await owes(sale)).toBeCloseTo(8, 6)
        await ask(sale, 1, 0, drift, { totalMinor: 1400 })
      })

      it('Q77: B covers the raised price of A, and the till refunds the three A one at a time', async () => {
        const sale = await sellAB()
        await price(sale, 11)
        await backB(sale)
        expect(await owes(sale)).toBeCloseTo(-2, 6)
        await oneByOne(sale, [1100, 1100, 1100])
      })

      it('Q78: with tax on top the till waits for the rest of the raised price of A', async () => {
        const sale = await sell(0, 0, 1000, 3, 0, 0, 500, true)
        await price(sale, 14)
        await backB(sale)
        expect(await owes(sale)).toBeCloseTo(8.33, 6)
        await refusedUntilPaid(sale, 1, { totalMinor: 1666 })
      })

      it('Q79: in KWD the till waits for the rest of the raised price of A', async () => {
        const sale = await sellAB()
        await price(sale, 14)
        await backB(sale)
        await db()('order').where({ id: sale.orderId }).update({ currency_code: 'kwd' })
        await refusedUntilPaid(sale, 1, { totalMinor: 14000 })
      })

      it('Q80: a price typed at the till is not a raised price', async () => {
        await oneByOne(await sell(0, 0, 900, 3, 0, 0, 500), [900, 900, 900])
      })

      it('Q81: A went up in quantity and price, and the till waits for the rest', async () => {
        const sale = await sellAB()
        await price(sale, 14, 4)
        await backB(sale)
        expect(await owes(sale)).toBeCloseTo(21, 6)
        await refusedUntilPaid(sale, 1, { totalMinor: 1401 }) // Net and tax of one unit of four each round up.
      })

      it('Q82: A was raised after B came back and the till refunded one A, so the till waits before refunding the next', async () => {
        const sale = await sellAB()
        await backB(sale)
        await ask(sale, 1, 0, 1000)
        await price(sale, 14)
        expect(await owes(sale)).toBeCloseTo(3, 6)
        await refusedUntilPaid(sale, 1, { totalMinor: 1400 })
      })

      it('Q83: one cent of the raised price of A is unpaid, so the till waits for that cent', async () => {
        const sale = await sellAB()
        await price(sale, 11.67)
        await backB(sale)
        expect(await owes(sale)).toBeCloseTo(0.01, 6)
        await refusedUntilPaid(sale, 1, { totalMinor: 1167 })
      })

      it('Q84: the lower price of B covers the raised price of A, and the till refunds A', async () => {
        const sale = await sellAB()
        await price(sale, 11)
        await price(sale, 2, 1, sale.lineB!)
        expect(await owes(sale)).toBeCloseTo(0, 6)
        await ask(sale, 1, 0, 1100, { totalMinor: 1100 })
      })

      // #2336: nobody owes this part of a cent, so the till doesn't wait for it.
      it.each([['paid in cash', 0], ['half paid by card', 1087]])('Q86: B covers the raised price of A but for part of a cent, and the till refunds both A, %s', async (_name, card) => {
        await tax(7)
        const sale = await sell(card, 0, 508, 3, 0, 0, 508, true, 7)
        await backB(sale)
        await ask(sale, 1, 0, 544, { totalMinor: 544 })
        await price(sale, 7.62)
        expect(await owes(sale)).toBeCloseTo(0.0068, 6)
        expect(await creditLines(sale)).toBe(0)
        await ask(sale, 1, 0, 816, { totalMinor: 816 })
        expect((await state(sale.orderId)).paid).toEqual(card ? { [sale.card]: 10.87, [sale.own]: 2.73 } : { [sale.own]: 13.6 })
        // 8.14 of the 21.74 paid is left, one cent less than the price of the last A.
        await ask(sale, 1, 0, overMoney, { totalMinor: 815 }, "The refund total differs from the store's.")
        await ask(sale, 1, 0, 814, { adjustmentMinor: -1, totalMinor: 814 })
        expect((await state(sale.orderId)).paid).toEqual(card ? { [sale.card]: 10.87, [sale.own]: 10.87 } : { [sale.own]: 21.74 })
      })

      it('Q87: A went up by one cent and nothing came back, so the till waits for the three cents', async () => {
        const sale = await sellAB()
        await price(sale, 10.01)
        expect(await owes(sale)).toBeCloseTo(0.03, 6)
        await refusedUntilPaid(sale, 1, { totalMinor: 998 })
        await payInAdmin(sale.orderId, 0.03)
        await ask(sale, 1, 0, 998, { totalMinor: 998 })
      })

      it('Q88: the raised price of A is paid in two parts, and the till waits for the second', async () => {
        const sale = await sellAB()
        await price(sale, 14)
        await backB(sale)
        await payInAdmin(sale.orderId, 4)
        await refusedUntilPaid(sale, 1, { totalMinor: 1400 })
        await payInAdmin(sale.orderId, 3)
        await oneByOne(sale, [1400, 1400], { [sale.own]: 28 })
      })

      it('Q89: the till waits while the raised price of A is only partly taken back, and refunds A once it is', async () => {
        const sale = await sellAB()
        await price(sale, 14)
        await backB(sale)
        await price(sale, 12)
        expect(await owes(sale)).toBeCloseTo(1, 6)
        await refusedUntilPaid(sale, 1, { totalMinor: 1200 })
        await price(sale, 10)
        expect(await owes(sale)).toBeCloseTo(-5, 6)
        await oneByOne(sale, [1000, 1000, 1000])
      })

      it('Q90: an extra amount given before the raise counts as money paid back, so the till waits for the rest', async () => {
        const sale = await sellAB()
        await backB(sale)
        await ask(sale, 0, 0, 300, { adjustmentMinor: 300, totalMinor: 300 })
        await price(sale, 11)
        expect(await owes(sale)).toBeCloseTo(1, 6)
        await refusedUntilPaid(sale, 1, { totalMinor: 1100 })
        await payInAdmin(sale.orderId, 1)
        await ask(sale, 1, 0, 1100, { totalMinor: 1100 })
      })

      it('Q91: shipping was added beside the raised price of A, and the till waits until both are paid', async () => {
        const sale = await sellAB()
        await price(sale, 14)
        await edit(sale)
        await backB(sale)
        await payInAdmin(sale.orderId, 4.76)
        expect(await owes(sale)).toBeCloseTo(7, 6)
        await refusedUntilPaid(sale, 1, { totalMinor: 1400 })
        await payInAdmin(sale.orderId, 7)
        await ask(sale, 1, 0, 1400, { totalMinor: 1400 })
      })

      it('Q92: the price of C, added after the sale, was changed, and the till refunds the next A for 5.43', async () => {
        await tax(7)
        await container.resolve(Modules.INVENTORY).adjustInventory(data.inventoryC, data.berlinId, 5)
        const sale = await sell(0, 0, 508, 3, 0, 0, 508, true, 7)
        await backB(sale)
        await ask(sale, 1, 0, 544, { totalMinor: 544 })
        await admin('order-edits', { order_id: sale.orderId })
        await admin(`order-edits/${sale.orderId}/items`, { items: [{ variant_id: data.variantC, quantity: 1, unit_price: 5 }] })
        await admin(`order-edits/${sale.orderId}/confirm`)
        const { items } = await read(sale.orderId)
        await price(sale, 5.08, 1, items.find((item: Row) => item.variant_id === data.variantC).id)
        expect(await owes(sale)).toBeCloseTo(0.0068, 6)
        await ask(sale, 1, 0, 543, { totalMinor: 543 })
        expect((await state(sale.orderId)).paid).toEqual({ [sale.own]: 10.87 })
        expect(Math.abs(await owes(sale))).toBeLessThan(0.005)
        expect(await creditLines(sale)).toBe(1)
      })

      it('Q93: A was raised and lowered to the old price, one A came back in between, and the till refunds the next A for 3.98', async () => {
        const sale = await sell(0, 0, 334, 3, 0, 0, 0, true)
        await price(sale, 3.37)
        await returnInAdmin(sale, false)
        await price(sale, 3.34)
        await ask(sale, 1, 0, 398, { totalMinor: 398 })
        await edit(sale, 4)
        expect(await owes(sale)).toBeCloseTo(0.0092, 6)
        await ask(sale, 1, 0, 398, { totalMinor: 398 })
        expect((await state(sale.orderId)).paid).toEqual({ [sale.own]: 7.96 })
        expect(Math.abs(await owes(sale))).toBeLessThan(0.005)
      })

      it('Q94: the price of C, added after the sale, was lowered to nothing, and the till refunds the next A for 5.43', async () => {
        await tax(7)
        await container.resolve(Modules.INVENTORY).adjustInventory(data.inventoryC, data.berlinId, 5)
        const sale = await sell(0, 0, 508, 3, 0, 0, 508, true, 7)
        await backB(sale)
        await ask(sale, 1, 0, 544, { totalMinor: 544 })
        await admin('order-edits', { order_id: sale.orderId })
        await admin(`order-edits/${sale.orderId}/items`, { items: [{ variant_id: data.variantC, quantity: 1, unit_price: 5 }] })
        await admin(`order-edits/${sale.orderId}/confirm`)
        const { items } = await read(sale.orderId)
        await price(sale, 0, 1, items.find((item: Row) => item.variant_id === data.variantC).id)
        await edit(sale, 4)
        expect(await owes(sale)).toBeCloseTo(0.0068, 6)
        await ask(sale, 1, 0, 543, { totalMinor: 543 })
        expect((await state(sale.orderId)).paid).toEqual({ [sale.own]: 10.87 })
        expect(Math.abs(await owes(sale))).toBeLessThan(0.005)
      })
    })

    it('Q55: after refunding an extra yen, the till waits for added shipping to be paid before refunding the last unit', async () => {
      const sale = await sell()
      await db()('order').where({ id: sale.orderId }).update({ currency_code: 'jpy' })
      const jpy = { ...sale, unitMinor: 10 }
      await ask(jpy, 1, 0, 10)
      await ask(jpy, 1, 0, 11, { adjustmentMinor: 1, totalMinor: 11 })
      await db()('order').where({ id: sale.orderId }).update({ currency_code: 'eur' })
      await edit(sale, 'shipping-method', 1)
      await db()('order').where({ id: sale.orderId }).update({ currency_code: 'jpy' })
      await refusedUntilPaid(jpy, 1, { totalMinor: 9 })
      await db()('order').where({ id: sale.orderId }).update({ currency_code: 'eur' })
      await payInAdmin(sale.orderId, 1.19)
      await db()('order').where({ id: sale.orderId }).update({ currency_code: 'jpy' })
      await ask(jpy, 1, 0, 9, { totalMinor: 9 })
    })

    it('Q56: the till ignores a deleted credit and waits for added shipping to be paid', async () => {
      const sale = await sell()
      await ask(sale, 1, 0, 1000)
      await edit(sale, 'shipping-method', 0.01)
      const { version } = await db()('order').where({ id: sale.orderId }).first('version')
      await db()('order_credit_line').insert({
        id: 'ordcl_deleted', order_id: sale.orderId, version, amount: 0.01,
        raw_amount: JSON.stringify({ value: '0.01', precision: 20 }), deleted_at: new Date(),
      })
      await refusedUntilPaid(sale)
      await payInAdmin(sale.orderId, 0.01)
      await ask(sale, 1, 0, 1000)
    })

    it('Q57: even with a small credit, a product added and paid for in Admin is refunded there', async () => {
      const sale = await sell()
      await ask(sale, 1, 0, 1000)
      await ask(sale, 1, 0, 1001, { adjustmentMinor: 1, totalMinor: 1001 })
      const { product } = await addProduct(sale)
      expect((await ask(sale, 0, 0, productInAdmin, product)).error).toMatchObject({ code: 'order_state', data: { reason: 'product_added_later' } })
      await ask(sale, 1, 0, 999, { totalMinor: 999 })
    })

    it('Q58: even with a small credit left open, a product added and paid for in Admin is refunded there', async () => {
      const sale = await sell()
      await ask(sale, 1, 0, 1000)
      await ask(sale, 1, 0, 1001, { adjustmentMinor: 1, totalMinor: 1001 })
      const { product, owed } = await addProduct(sale, 0)
      await payInAdmin(sale.orderId, Math.round(owed * 100 - 1) / 100)
      expect((await ask(sale, 0, 0, productInAdmin, product)).error).toMatchObject({ code: 'order_state', data: { reason: 'product_added_later' } })
      await ask(sale, 1, 0, 999, { totalMinor: 999 })
    })

    it('T6: till sale, added shipping all paid in Admin', async () => {
      const sale = await sell()
      await edit(sale)
      await payInAdmin(sale.orderId)
      await ask(sale, 1, 0, 1000)
      await ask(sale, 0, 476, inAdmin)
      await ask(sale, 2, 0, 2000)
      await ask(sale, 0, 0, 'The refund is more than the money the order has left to refund.', { adjustmentMinor: 100, totalMinor: 100 }, "The refund total differs from the store's.")
      expect(await state(sale.orderId)).toEqual({ paid: { [sale.own]: 30 }, units: 3, rows: ['applied', 'applied'] })
    })

    it('T7: a till sale with its own shipping refunds that shipping only', async () => {
      const sale = await sell(0, 500)
      await edit(sale)
      await payInAdmin(sale.orderId)
      // The sale's fulfilment made version 2 and the edit version 3. Medusa keeps the sold method's version 1 row.
      const versions = async (ids: string[]) => (await db()('order_shipping').whereIn('shipping_method_id', ids).whereNull('deleted_at').orderBy('version')).map(row => row.version)
      const added = (await read(sale.orderId)).methods.map((method: Row) => method.id).filter((id: string) => !sale.methods.includes(id))
      expect([await versions(sale.methods), await versions(added)]).toEqual([[1, 2, 3], [3]])
      await ask(sale, 0, 976, inAdmin)
      await ask(sale, 0, 500, 500)
      await ask(sale, 3, 0, 3000)
      expect((await state(sale.orderId)).paid).toEqual({ [sale.own]: 35 })
    })

    /** The requests of a storefront. */
    async function storefront() {
      const { api_key: key } = await admin('api-keys', { title: 'Storefront', type: 'publishable' })
      await admin(`api-keys/${key.id}/sales-channels`, { add: [data.channelId] })
      return async (url: string, body: Row) => (await api.post(`/store/${url}`, body, { headers: { 'x-publishable-api-key': key.token } })).data
    }
    /** A return made in the storefront, with 4.00 return shipping. */
    async function returnInStore(sale: Sale) {
      const { return: made } = await (await storefront())('returns', { order_id: sale.orderId, items: [{ id: sale.lineId, quantity: 1 }],
        return_shipping: { option_id: data.berlinShippingOptionId, price: 4 } })
      expect(made).toMatchObject({ order_id: sale.orderId, status: 'requested' })
    }

    it('R1: the shipping of a storefront return is refunded in Medusa Admin', async () => {
      const sale = await sell()
      await returnInStore(sale)
      await ask(sale, 0, 400, inAdmin)
      expect(await state(sale.orderId)).toEqual({ paid: {}, units: 0, rows: [] })
    })

    it('R2: a till sale with its own shipping refunds that shipping, not the shipping of a storefront return', async () => {
      const sale = await sell(0, 500)
      await returnInStore(sale)
      await ask(sale, 0, 500, 500)
      await ask(sale, 0, 400, inAdmin)
      expect(await state(sale.orderId)).toEqual({ paid: { [sale.own]: 5 }, units: 0, rows: ['applied'] })
    })

    it('R5: the shipping of a storefront return does not stop a refund of goods', async () => {
      const sale = await sell()
      await returnInStore(sale)
      await ask(sale, 1, 0, 1000)
      expect(await state(sale.orderId)).toEqual({ paid: { [sale.own]: 10 }, units: 1, rows: ['applied'] })
    })

    it('R3: a till sale of total 0 has no payment of its own', async () => {
      const sale = await sell(0, 0, 0)
      await edit(sale)
      await payInAdmin(sale.orderId)
      expect((await ask(sale, 0, 0, paidLater, { adjustmentMinor: 476, totalMinor: 476 })).error.code).toBe('nothing_to_refund')
    })

    it('R3b: a till sale of total 0 whose later payment Admin gave back has nothing to refund', async () => {
      const sale = await sell(0, 0, 0)
      await edit(sale)
      await admin(`payments/${await payInAdmin(sale.orderId)}/refund`, { amount: 4.76 })
      await ask(sale, 0, 0, nothing, { adjustmentMinor: 476, totalMinor: 476 })
    })

    it('R3c: a till sale of total 0 without a later payment has nothing to refund', async () => {
      await ask(await sell(0, 0, 0), 0, 0, nothing, { adjustmentMinor: 476, totalMinor: 476 })
    })

    it.each([
      ['R3d: failed and stayed open, may have been paid another way', [1000], ['failed'], 0, cardFailed, cardFailed],
      ['K4: failed and was cancelled, may have been paid another way', [1000], ['failed'], 1, cardFailed, cardFailed],
      ['K5: failed and was cancelled, next to a failed one that stayed open', [600, 400], ['failed', 'failed'], 1, cardFailed, cardFailed],
      ['R3e: is still being checked, is not sent to Admin', [1000], ['uncertain'], 0, overMoney, "The refund total differs from the store's."],
      ['R3f: failed next to one still being checked, is not sent to Admin', [600, 400], ['failed', 'uncertain'], 0, overMoney, "The refund total differs from the store's."],
    ])('a till sale paid in Admin whose card payment %s', async (_name, cards, states, canceled, expected, quoted) => {
      for (const outcome of states) fakeStripe.failNextCapture(outcome === 'failed' ? { kind: 'refused', intentStatus: 'requires_payment_method' } : { kind: 'network' })
      // This stops the first cancel only: with two failed payments the other one is cancelled.
      if (states.filter(state => state === 'failed').length > canceled) fakeStripe.failNextIntentCancel()
      const sale = await sell(cards, 0, 1000, 1)
      expect(await db()('tally_terminal_payment').where({ order_id: sale.orderId }).orderBy('capture_state').pluck('capture_state')).toEqual(states)
      const money = async () => {
        const ids = (await read(sale.orderId)).payments.map((part: Row) => part.id)
        const captures = await db()('capture').whereIn('payment_id', ids).whereNull('deleted_at')
        return (await db()('payment').whereIn('id', ids).orderBy('id')).map(({ id, amount, canceled_at }) => ({ id, amount: Number(amount), canceled_at,
          captured: captures.filter(capture => capture.payment_id === id).reduce((sum, capture) => sum + Number(capture.amount), 0) }))
      }
      const own = await money()
      expect(own.map(part => part.amount).sort()).toEqual(cards.map(minor => minor / 100).sort())
      expect(own.every(part => part.captured === 0)).toBe(true)
      expect(own.filter(part => part.canceled_at !== null)).toHaveLength(canceled)
      const later = await payInAdmin(sale.orderId, 10), before = await money()
      expect(before).toHaveLength(cards.length + 1)
      expect(before).toEqual(expect.arrayContaining([...own, { id: later, amount: 10, canceled_at: null, captured: 10 }]))
      expect((await ask(sale, 1, 0, expected, {}, quoted)).error.code).toBe(expected === cardFailed ? 'nothing_to_refund' : 'amount_mismatch')
      expect(await money()).toEqual(before)
      expect(await state(sale.orderId)).toEqual({ paid: {}, units: 0, rows: [] })
    })

    it('K6: a till sale paid in Admin whose cancelled card payment is still being checked keeps its answer', async () => {
      fakeStripe.failNextCapture({ kind: 'refused', intentStatus: 'requires_payment_method' })
      const sale = await sell([1000], 0, 1000, 1), row = { order_id: sale.orderId }
      await payInAdmin(sale.orderId, 10)
      await db()('tally_terminal_payment').where(row).update({ capture_state: 'uncertain' })
      expect((await ask(sale, 1, 0, paidLater)).error.code).toBe('nothing_to_refund')
      await db()('tally_terminal_payment').where(row).update({ capture_state: 'failed' })
      expect((await ask(sale, 1, 0, cardFailed)).error.code).toBe('nothing_to_refund')
    })

    it('T1: till sale, shipping added by a return in Admin', async () => {
      const sale = await sell()
      await returnInAdmin(sale, true)
      await ask(sale, 2, 0, 2000)
      await ask(sale, 0, 400, inAdmin)
      expect(await state(sale.orderId)).toEqual({ paid: { [sale.own]: 20 }, units: 3, rows: ['applied'] })
    })

    it('T5: a return in Admin that Admin paid out keeps its refusal', async () => {
      const sale = await sell()
      await returnInAdmin(sale, true)
      await admin(`payments/${sale.own}/refund`, { amount: 5.24 })
      await ask(sale, 2, 0, outside)
      await ask(sale, 0, 400, outside)
      expect(await state(sale.orderId)).toEqual({ paid: { [sale.own]: 5.24 }, units: 1, rows: [] })
    })

    it('T8: a sale paid on the card reader is refunded to the card only', async () => {
      const sale = await sell(3000)
      await edit(sale)
      expect((await loadRefundOrder(container, sale.orderId))!.addedUnpaid).toEqual({ product: false, shipping: true, raised: false })
      await refusedUntilPaid(sale)
      await payInAdmin(sale.orderId)
      expect(await loadRefundOrder(container, sale.orderId)).toMatchObject({ payment: null, shippingMinor: 0, chargeCount: 0, linesMoneyMinor: 3000 })
      await ask(sale, 0, 476, inAdmin)
      await ask(sale, 3, 0, 3000)
      expect((await state(sale.orderId)).paid).toEqual({ [sale.card]: 30 })
    })

    it('T9: a sale paid by card and cash is refunded as it was split', async () => {
      const sale = await sell(1200)
      await edit(sale)
      await payInAdmin(sale.orderId)
      await ask(sale, 3, 0, 3000)
      expect((await state(sale.orderId)).paid).toEqual({ [sale.card]: 12, [sale.own]: 18 })
    })

    it('T10: a payment Admin took and gave back leaves the sale refundable', async () => {
      const sale = await sell()
      await edit(sale)
      const later = await payInAdmin(sale.orderId)
      await admin(`payments/${later}/refund`, { amount: 4.76 })
      await ask(sale, 3, 0, 3000)
      expect((await state(sale.orderId)).paid).toEqual({ [sale.own]: 30, [later]: 4.76 })
    })

    /** Adds product B in Admin and records `share` of what the order then owes; answers a request for the product and that payment's id. */
    async function addProduct(sale: Sale, share = 1) {
      await edit(sale, 'items')
      const { data: { order } } = await api.get(`/admin/orders/${sale.orderId}?fields=summary`, { headers }), owedMinor = Math.round(order.summary.pending_difference * 100)
      expect(owedMinor).toBeGreaterThan(300)
      const later = share ? await payInAdmin(sale.orderId, Math.round(owedMinor * share) / 100) : ''
      return { later, owed: owedMinor / 100, product: { lines: [await lastLine(sale)], totalMinor: owedMinor } }
    }
    const lastLine = async (sale: Sale) => {
      const [{ item_id: orderLineId }] = await db()('order_item').where({ order_id: sale.orderId }).orderBy('created_at', 'desc').whereNot({ item_id: sale.lineId })
      return { orderLineId, quantity: 1, restock: true }
    }
    const creditLines = async (sale: Sale) => (await db()('order_credit_line').where({ order_id: sale.orderId })).length

    /** What the customer still owes on the order. */
    const owes = async (sale: Sale) => (await api.get(`/admin/orders/${sale.orderId}?fields=summary`, { headers })).data.order.summary.pending_difference as number

    it('P1: till sale, product added by an order edit and paid in Admin', async () => {
      const sale = await sell()
      await addProduct(sale)
      await ask(sale, 1, 0, 1000)
      expect(await state(sale.orderId)).toEqual({ paid: { [sale.own]: 10 }, units: 1, rows: ['applied'] })
      expect(await creditLines(sale)).toBe(0)
      await ask(sale, 2, 0, 2000)
      expect((await state(sale.orderId)).paid).toEqual({ [sale.own]: 30 })
      expect(await creditLines(sale)).toBe(0)
    })

    it.each([['P3: not paid', 0], ['P4: partly paid in Admin', 0.5]])('till sale, product added by an order edit, %s, is refused until it is paid', async (_name, share) => {
      const sale = await sell(), { product } = await addProduct(sale, share), owed = await owes(sale)
      expect(owed).toBeGreaterThan(0)
      await ask(sale, 1, 0, notPaid)
      await ask(sale, 0, 0, notPaid, product)
      expect(await state(sale.orderId)).toEqual({ paid: {}, units: 0, rows: [] })
      expect(await db()('return').where({ order_id: sale.orderId })).toEqual([])
      expect([await creditLines(sale), await owes(sale)]).toEqual([0, owed])
      if (!share) return
      // P4b: the other half is paid too.
      await payInAdmin(sale.orderId, owed)
      await ask(sale, 1, 0, 1000)
      expect([await state(sale.orderId), await creditLines(sale)]).toEqual([{ paid: { [sale.own]: 10 }, units: 1, rows: ['applied'] }, 0])
    })

    it('P13: a remainder far below a cent after the added product was fulfilled does not count as owed', async () => {
      const sale = await sell(0, 0, 450, 2), { product: { lines: [{ orderLineId: id }] } } = await addProduct(sale)
      await admin(`orders/${sale.orderId}/fulfillments`, { location_id: data.berlinId, shipping_option_id: data.berlinShippingOptionId, items: [{ id, quantity: 1 }] })
      const open = Number(await orderPendingDifference(db(), sale.orderId))
      expect(open).toBeGreaterThan(0)
      expect(open).toBeLessThan(0.005)
      await ask(sale, 1, 0, 450)
      expect([await state(sale.orderId), await creditLines(sale)]).toEqual([{ paid: { [sale.own]: 4.5 }, units: 1, rows: ['applied'] }, 0])
      await ask(sale, 1, 0, 450)
      expect([await state(sale.orderId), await creditLines(sale)]).toEqual([{ paid: { [sale.own]: 9 }, units: 2, rows: ['applied', 'applied'] }, 0])
    })

    it('P14: one cent still owed for the added product keeps the refusal', async () => {
      const sale = await sell()
      await addProduct(sale, 0.998)
      expect(await owes(sale)).toBeCloseTo(0.01, 6)
      expect((await loadRefundOrder(container, sale.orderId))!.addedUnpaid).toEqual({ product: true, shipping: false, raised: false })
      await refusedUntilPaid(sale)
      expect([await state(sale.orderId), await creditLines(sale)]).toEqual([{ paid: {}, units: 0, rows: [] }, 0])
    })

    // Half a minor unit is the limit: 0.005 EUR, 0.5 JPY, 0.0005 KWD.
    it.each([
      ['eur', 0.0045, 1000], ['eur', 0.0055, notPaid], ['jpy', 0.4, 10], ['jpy', 0.6, notPaid], ['kwd', 0.0004, 10000], ['kwd', 0.0006, notPaid],
    ])('P15: %s with %d still owed for the added product', async (currency, open, expected) => {
      const sale = await sell()
      await edit(sale, 'items')
      await payInAdmin(sale.orderId, Number((await owes(sale) - open).toFixed(4)))
      expect(Number(await orderPendingDifference(db(), sale.orderId))).toBeCloseTo(open, 8)
      // The amounts stay as they are; only the number of decimals of the order's currency changes.
      await db()('order').where({ id: sale.orderId }).update({ currency_code: currency })
      await ask({ ...sale, unitMinor: currency === 'jpy' ? 10 : currency === 'kwd' ? 10000 : 1000 }, 1, 0, expected)
      const refunded = typeof expected === 'number'
      expect(await state(sale.orderId)).toEqual({ paid: refunded ? { [sale.own]: 10 } : {}, units: refunded ? 1 : 0, rows: refunded ? ['applied'] : [] })
    })

    it('P16: a sale is refunded when the customer paid more than the order now costs', async () => {
      const sale = await sell(), { product: { lines: [{ orderLineId: id }] } } = await addProduct(sale)
      await admin('order-edits', { order_id: sale.orderId })
      await admin(`order-edits/${sale.orderId}/items/item/${id}`, { quantity: 1, unit_price: 3 }) // it was added at 5
      await admin(`order-edits/${sale.orderId}/confirm`)
      const over = await owes(sale)
      expect(over).toBeLessThan(-1)
      await ask(sale, 1, 0, 1000)
      expect([await state(sale.orderId), await creditLines(sale)]).toEqual([{ paid: { [sale.own]: 10 }, units: 1, rows: ['applied'] }, 0])
      expect(await owes(sale)).toBeCloseTo(over, 6)
    })

    it('P2: the added product is refunded in Medusa Admin, also beside a sold unit', async () => {
      const sale = await sell(), { product } = await addProduct(sale)
      const refused = { code: 'order_state', data: { reason: 'product_added_later' } }
      expect((await ask(sale, 0, 0, productInAdmin, product)).error).toMatchObject(refused)
      const both = { lines: [{ orderLineId: sale.lineId, quantity: 1, restock: true }, ...product.lines], totalMinor: 1000 + product.totalMinor }
      expect((await ask(sale, 0, 0, productInAdmin, both)).error).toMatchObject(refused)
      expect(await state(sale.orderId)).toEqual({ paid: {}, units: 0, rows: [] })
      expect(await db()('return').where({ order_id: sale.orderId })).toEqual([])
    })

    /** Hands an added product over in Admin; only then can it be returned. */
    const handOver = (sale: Sale, id: string) => admin(`orders/${sale.orderId}/fulfillments`, { location_id: data.berlinId, shipping_option_id: data.berlinShippingOptionId, items: [{ id, quantity: 1 }] })

    it('P17: the last sold units go back with the cash rounding after the added product was returned and refunded in Admin', async () => {
      await container.resolve(Modules.REGION).updateRegions(data.regionId, { metadata: { tally_cash_rounding_increment: '0.10' } })
      const sale = await sell(0, 0, 1001, 3, -3), { later, owed, product: { lines: [{ orderLineId: id }] } } = await addProduct(sale)
      await handOver(sale, id)
      await returnInAdmin({ ...sale, lineId: id }, false)
      await admin(`payments/${later}/refund`, { amount: owed })
      await ask(sale, 1, 0, 1001)
      await ask(sale, 2, 0, 1999, { cashRoundingMinor: -3, totalMinor: 1999 })
      expect((await state(sale.orderId)).paid).toEqual({ [sale.own]: 30.03, [later]: owed })
      expect((await db()('tally_refund').where({ order_id: sale.orderId }).orderBy('created_at')).map(row => Number(row.cash_rounding_minor))).toEqual([0, -3])
    })

    it('P18: after a return in Admin the added product is still refunded there, and a sold unit at the till', async () => {
      const sale = await sell(), { product } = await addProduct(sale)
      await handOver(sale, product.lines[0].orderLineId)
      await returnInAdmin(sale, false)
      const both = { lines: [...product.lines, { orderLineId: sale.lineId, quantity: 1, restock: true }], totalMinor: 1000 + product.totalMinor }
      for (const request of [product, both]) {
        expect((await ask(sale, 0, 0, productInAdmin, request)).error).toMatchObject({ code: 'order_state', data: { reason: 'product_added_later' } })
      }
      await refundsWithoutDebt(sale)
    })

    it('P19: after a return in Admin that does not cover the added product, a sold unit is refunded once the rest is paid', async () => {
      const sale = await sell(0, 0, 300)
      await addProduct(sale, 0)
      await returnInAdmin(sale, false)
      await refusedUntilPaid(sale)
      await payInAdmin(sale.orderId, await owes(sale))
      await ask(sale, 1, 0, 300)
      expect((await state(sale.orderId)).paid).toEqual({ [sale.own]: 3 })
    })

    it('P20: a unit returned in Admin without money covers the added product, so a sold unit is refunded', async () => {
      const sale = await sell()
      await addProduct(sale, 0)
      await returnInAdmin(sale, false)
      await refundsWithoutDebt(sale)
    })

    it.each([
      ['P21: raised to 4, and the added product came back with its money', 4, 21.9, 11.9, 1000],
      ['P22: lowered to 2, and the added product came back without money', 2, 1.9, 0, 1001],
    ])('a sold quantity %s: a sold unit is refunded', async (_name, quantity, owed, given, expected) => {
      const sale = await sell(), { data: { order } } = await api.get(`/admin/orders/${sale.orderId}?fields=fulfillments.id`, { headers })
      // Goods that are handed over can't be taken off the order.
      if (quantity < 3) await admin(`orders/${sale.orderId}/fulfillments/${order.fulfillments[0].id}/cancel`)
      await admin('order-edits', { order_id: sale.orderId })
      await admin(`order-edits/${sale.orderId}/items/item/${sale.lineId}`, { quantity })
      await admin(`order-edits/${sale.orderId}/items`, { items: [{ variant_id: data.variantB, quantity: 1, unit_price: 10 }] }) // 11.90 with tax
      await admin(`order-edits/${sale.orderId}/confirm`)
      expect(await owes(sale)).toBeCloseTo(owed, 6)
      const later = await payInAdmin(sale.orderId, owed), { orderLineId } = await lastLine(sale)
      await handOver(sale, orderLineId)
      if (quantity < 3) await handOver(sale, sale.lineId)
      await returnInAdmin({ ...sale, lineId: orderLineId }, false)
      if (given) await admin(`payments/${later}/refund`, { amount: given })
      await ask(sale, 1, 0, expected, { totalMinor: expected })
      expect((await state(sale.orderId)).paid).toEqual({ [sale.own]: expected / 100, ...(given && { [later]: given }) })
    })

    it('P23: with a failed card part of the sale still owed, a paid added product and a sold unit both keep the money answer', async () => {
      fakeStripe.failNextCapture({ kind: 'refused', intentStatus: 'requires_payment_method' })
      const sale = await sell(1000)
      await edit(sale, 'items')
      await payInAdmin(sale.orderId, 5.95)
      expect(await owes(sale)).toBeCloseTo(10, 6)
      await ask(sale, 1, 0, drift)
      await ask(sale, 0, 0, drift, { lines: [await lastLine(sale)], totalMinor: 595 })
      expect(await state(sale.orderId)).toEqual({ paid: {}, units: 0, rows: [] })
    })

    it('P24: a failed card part replaced by a payment in Admin, and a paid added product that came back: the sale gives back what it took itself', async () => {
      fakeStripe.failNextCapture({ kind: 'refused', intentStatus: 'requires_payment_method' })
      const sale = await sell(1000)
      await edit(sale, 'items')
      await payInAdmin(sale.orderId, 10)
      const later = await payInAdmin(sale.orderId, 5.95), { orderLineId } = await lastLine(sale)
      expect(await owes(sale)).toBeCloseTo(0, 6)
      await handOver(sale, orderLineId)
      await returnInAdmin({ ...sale, lineId: orderLineId }, false)
      await admin(`payments/${later}/refund`, { amount: 5.95 })
      const cash = { destination: 'cash' }
      await ask(sale, 3, 0, 'The refund is more than the money the order has left to refund.', cash, "The refund total differs from the store's.")
      await ask(sale, 1, 0, 1000, cash)
      await ask(sale, 1, 0, 1000, cash)
      await ask(sale, 1, 0, 'The refund is more than the money the order has left to refund.', cash, "The refund total differs from the store's.")
      expect((await state(sale.orderId)).paid).toEqual({ [sale.own]: 20, [later]: 5.95 })
    })

    it('P5: product and shipping both added and paid in Admin', async () => {
      const sale = await sell()
      await edit(sale)
      await addProduct(sale)
      await ask(sale, 1, 0, 1000)
      await ask(sale, 0, 400, inAdmin)
      expect((await state(sale.orderId)).paid).toEqual({ [sale.own]: 10 })
    })

    it('P6: a card reader sale with a product added is refunded to the card', async () => {
      const sale = await sell(3000)
      await addProduct(sale)
      await ask(sale, 1, 0, 1000)
      expect((await state(sale.orderId)).paid).toEqual({ [sale.card]: 10 })
    })

    it('P7: a card and cash sale with a product added is refunded as it was split', async () => {
      const sale = await sell(1200)
      await addProduct(sale)
      await ask(sale, 3, 0, 3000)
      expect((await state(sale.orderId)).paid).toEqual({ [sale.card]: 12, [sale.own]: 18 })
    })

    it('P8: the cash rounding goes back with the last sold unit though the added product stays', async () => {
      await container.resolve(Modules.REGION).updateRegions(data.regionId, { metadata: { tally_cash_rounding_increment: '0.10' } })
      const sale = await sell(0, 0, 1001, 3, -3), rounded = { cashRoundingMinor: -3 }
      await addProduct(sale)
      const notYet = "The cash rounding goes back only on the refund that takes every line's remaining quantity."
      await ask(sale, 1, 0, notYet, { ...rounded, totalMinor: 998 })
      await ask(sale, 1, 0, 1001)
      await ask(sale, 2, 0, 1999, { ...rounded, totalMinor: 1999 })
      expect((await state(sale.orderId)).paid).toEqual({ [sale.own]: 30.03 })
      expect((await db()('tally_refund').where({ order_id: sale.orderId }).orderBy('created_at')).map(row => Number(row.cash_rounding_minor))).toEqual([0, -3])
    })

    it('P9: a payment for the added product that Admin gave back leaves the sale refundable', async () => {
      const sale = await sell(), { later, owed } = await addProduct(sale)
      await admin(`payments/${later}/refund`, { amount: owed })
      await ask(sale, 1, 0, 1000)
      expect((await state(sale.orderId)).paid).toEqual({ [sale.own]: 10, [later]: owed })
    })

    it('T12: a card sale whose rest was written off by cash rounding refunds its units', async () => {
      await container.resolve(Modules.REGION).updateRegions(data.regionId, { metadata: { tally_cash_rounding_increment: '0.10' } })
      const sale = await sell(2000, 0, 1002, 2, -4)
      await ask(sale, 1, 0, 1002)
      expect((await state(sale.orderId)).paid).toEqual({ [sale.card]: 10.02 })
      await ask(sale, 1, 0, 1002)
      expect((await state(sale.orderId)).paid).toEqual({ [sale.card]: 20, [sale.own]: 0.04 })
    })

    /** 2 × 10.02 EUR with 20.00 on the card reader (or as given); cash rounding writes off the last 0.04. */
    async function sellWithRest(cardMinor = 2000, shippingMinor = 0, unitMinor = 1002) {
      await container.resolve(Modules.REGION).updateRegions(data.regionId, { metadata: { tally_cash_rounding_increment: '0.10' } })
      return sell(cardMinor, shippingMinor, unitMinor, 2, -4)
    }
    /** The exact total and the cash rounding of each stored refund. */
    const stored = async (sale: Sale) => (await db()('tally_refund').where({ order_id: sale.orderId }).orderBy('created_at'))
      .map(row => [Number(row.total_minor), Number(row.cash_rounding_minor ?? 0)])

    it('M1: the refund of the last unit takes the cash rounding off the rest it wrote off, not off the card', async () => {
      const sale = await sellWithRest()
      expect((await ask(sale, 1, 0, 1002)).refund.byMethod).toEqual({ external: 1002 })
      const { refund } = await ask(sale, 1, 0, 998, { totalMinor: 998, cashRoundingMinor: -4 })
      expect([refund.byMethod, refund.refunds.map((entry: Row) => entry.totalMinor)]).toEqual([{ external: 998 }, [998]])
      expect((await state(sale.orderId)).paid).toEqual({ [sale.card]: 20, [sale.own]: 0.04 })
      expect(await stored(sale)).toEqual([[1002, 0], [1002, -4]])
    })

    it('M2: a refund of every unit at once gives the card back what it paid and hands out no cash', async () => {
      const sale = await sellWithRest()
      const { refund } = await ask(sale, 2, 0, 2000, { totalMinor: 2000, cashRoundingMinor: -4 })
      expect([refund.byMethod, refund.refunds.map((entry: Row) => entry.totalMinor)]).toEqual([{ external: 2000 }, [2000]])
      expect((await state(sale.orderId)).paid).toEqual({ [sale.card]: 20, [sale.own]: 0.04 })
      expect(await stored(sale)).toEqual([[2004, -4]])
    })

    it.each([['both units at once', false], ['one unit at a time', true]])('M5: a rest of one cent, written off by the cash rounding, %s', async (_, single) => {
      await container.resolve(Modules.REGION).updateRegions(data.regionId, { metadata: { tally_cash_rounding_increment: '0.10' } })
      const sale = await sell(2003, 0, 1002, 2, -1)
      if (single) expect((await ask(sale, 1, 0, 1002)).refund.byMethod).toEqual({ external: 1002 })
      const lastMinor = single ? 1001 : 2003
      const { refund } = await ask(sale, single ? 1 : 2, 0, lastMinor, { totalMinor: lastMinor, cashRoundingMinor: -1 })
      expect([refund.byMethod, refund.refunds.map((entry: Row) => entry.totalMinor)]).toEqual([{ external: lastMinor }, [lastMinor]])
      expect((await state(sale.orderId)).paid).toEqual({ [sale.card]: 20.03, [sale.own]: 0.01 })
      expect(await stored(sale)).toEqual(single ? [[1002, 0], [1002, -1]] : [[2004, -1]])
    })

    it('M3: a card typed by hand gives back no more than it took over three refunds, and cash the rest', async () => {
      const sale = await sell(0, 0, 1000, 3, 0, 1500), parts: Row[] = []
      for (let unit = 0; unit < 3; unit++) parts.push((await ask(sale, 1, 0, 1000)).refund.byMethod)
      expect(parts).toEqual([{ external: 1000 }, { external: 500, cash: 500 }, { cash: 1000 }])
    })

    /** The refunds of a sale as the plugin stored them, oldest first. */
    const storedParts = async (sale: Sale) => (await db()('tally_refund').where({ order_id: sale.orderId }).orderBy('created_at')).map(row => row.refunds)
    const readerTender = async (sale: Sale) => (await db()('tally_terminal_payment').where({ order_id: sale.orderId, capture_state: 'captured' }).pluck('client_payment_id'))[0]

    it('M6: the typed card gives up the cents that were written off after a cash refund used it up', async () => {
      await container.resolve(Modules.REGION).updateRegions(data.regionId, { metadata: { tally_cash_rounding_increment: '0.10' } })
      const sale = await sell(1000, 0, 1000, 1, -4, 1000, 1004)
      await ask(sale, 1, 0, 1000, { destination: 'cash' })
      const { refund } = await ask(sale, 1, 0, 1000, { lines: [{ orderLineId: sale.lineB, quantity: 1, restock: true }], totalMinor: 1000, cashRoundingMinor: -4 })
      expect(refund.byMethod).toEqual({ external: 1000 })
      expect((await storedParts(sale))[1]).toEqual([{ paymentId: await readerTender(sale), method: 'external', totalMinor: 1000 }])
      expect((await state(sale.orderId)).paid).toEqual({ [sale.own]: 10.04, [sale.card]: 10 })
      expect(await stored(sale)).toEqual([[1000, 0], [1004, -4]])
    })

    it('M7: a typed card, the reader and cash that was rounded up give back the whole sale after a cash refund', async () => {
      await container.resolve(Modules.REGION).updateRegions(data.regionId, { metadata: { tally_cash_rounding_increment: '0.05' } })
      const sale = await sell(1000, 0, 1001, 3, 2, 1000), parts: Row[] = []
      parts.push((await ask(sale, 1, 0, 1001, { destination: 'cash' })).refund.byMethod)
      parts.push((await ask(sale, 1, 0, 1001)).refund.byMethod)
      parts.push((await ask(sale, 1, 0, 1003, { totalMinor: 1003, cashRoundingMinor: 2 })).refund.byMethod)
      expect(parts).toEqual([{ cash: 1001 }, { external: 1001 }, { external: 999, cash: 4 }])
      expect((await state(sale.orderId)).paid).toEqual({ [sale.own]: 20.03, [sale.card]: 10 })
      expect(await stored(sale)).toEqual([[1001, 0], [1001, 0], [1001, 2]])
    })

    it('M8: a cash refund that stopped before its money still counts, so the other unit goes back on the reader', async () => {
      const sale = await sell(1000, 0, 1000, 2, 0, 1000), id = randomUUID()
      const steps = require('../../.medusa/server/src/workflows/tally-order-refund/workflow') as typeof import('../../src/workflows/tally-order-refund/workflow')
      const fail = jest.spyOn(steps, 'receiveStep').mockRejectedValueOnce(new Error('interrupted'))
      const answer = await send('order.refund', { clientRefundId: randomUUID(), orderId: sale.orderId, sessionId: sale.sessionId, registerId: sale.registerId, shippingMinor: 0, adjustmentMinor: 0,
        lines: [{ orderLineId: sale.lineId, quantity: 1, restock: true }], totalMinor: 1000, destination: 'cash', reason: 'Wrong size', createdAt: openedAt }, 1, id)
      expect(fail).toHaveBeenCalledTimes(1)
      fail.mockRestore()
      expect(answer.results?.[0] ?? answer).toMatchObject({ code: 'needs_admin' })
      expect(await state(sale.orderId)).toEqual({ paid: {}, units: 0, rows: ['needs_admin'] })
      expect((await ask(sale, 1, 0, 1000)).refund.byMethod).toEqual({ external: 1000 })
      expect((await storedParts(sale))[1]).toEqual([{ paymentId: await readerTender(sale), method: 'external', totalMinor: 1000 }])
      expect((await state(sale.orderId)).paid).toEqual({ [sale.card]: 10 })
    })

    it('M9: one of two reader payments failed, and the till leaves the refund to an admin, also once the missing money came in', async () => {
      fakeStripe.failNextCapture({ kind: 'refused', intentStatus: 'requires_payment_method' })
      const sale = await sell([1000, 1000], 0, 1000, 3, 0, 1000)
      expect(await db()('tally_terminal_payment').where({ order_id: sale.orderId }).orderBy('capture_state').pluck('capture_state')).toEqual(['captured', 'failed'])
      await ask(sale, 1, 0, drift)
      await payInAdmin(sale.orderId, 10)
      await ask(sale, 1, 0, drift)
      await ask(sale, 1, 0, drift, { destination: 'cash' })
      expect(await state(sale.orderId)).toEqual({ paid: {}, units: 0, rows: [] })
    })

    it('M4: the card part of the last unit is not refunded in cash', async () => {
      const sale = await sellWithRest()
      await ask(sale, 1, 0, 1002)
      const { error } = await ask(sale, 1, 0, 'Refund the card part to the card.', { totalMinor: 998, cashRoundingMinor: -4, destination: 'cash' })
      expect(error).toMatchObject({ code: 'order_state', data: { reason: 'card_part_to_card' } })
      expect((await state(sale.orderId)).paid).toEqual({ [sale.card]: 10.02 })
    })

    /** The order's credit lines in whole cents; an amount under half a cent, left over from the tax sums, is nothing. */
    const creditLineCents = async (sale: Sale) => (await db()('order_credit_line').where({ order_id: sale.orderId }).whereNull('deleted_at'))
      .map(row => Math.round(Number(row.amount) * 100)).filter(minor => minor !== 0)
    /** Takes back `units` with the cash rounding, less `deducted`; the reader must refund all the customer gets. */
    async function takeBackLast(sale: Sale, units: number, readerMinor: number, deducted = 0) {
      const { refund } = await ask(sale, units, 0, readerMinor, { totalMinor: readerMinor, cashRoundingMinor: -4, adjustmentMinor: 0 - deducted })
      expect([refund.byMethod, refund.refunds.map((entry: Row) => entry.totalMinor)]).toEqual([{ external: readerMinor }, [readerMinor]])
      expect(await creditLineCents(sale)).toEqual([])
    }
    /** The refund that takes the last units is refused and records nothing. */
    async function refusedLast(sale: Sale, units: number, totalMinor: number, deducted = 0) {
      const before = [await stored(sale), await state(sale.orderId)]
      const { error } = await ask(sale, units, 0, unpayable, { totalMinor, cashRoundingMinor: -4, adjustmentMinor: 0 - deducted })
      expect(error).toMatchObject({ code: 'order_state', data: { reason: 'cash_rounding_unpayable' } })
      expect([await stored(sale), await state(sale.orderId)]).toEqual(before)
    }

    it('A1, A1b: every unit without the shipping, then the shipping, gives the card back what it paid', async () => {
      const sale = await sellWithRest(2500, 504, 1000)
      await takeBackLast(sale, 2, 1996)
      expect((await state(sale.orderId)).paid).toEqual({ [sale.card]: 19.96, [sale.own]: 0.04 })
      expect((await ask(sale, 0, 504, 504)).refund.byMethod).toEqual({ external: 504 })
      expect((await state(sale.orderId)).paid).toEqual({ [sale.card]: 25, [sale.own]: 0.04 })
      expect(await stored(sale)).toEqual([[2000, -4], [504, 0]])
      // As for every refund of only the shipping (ADR 0026, "Medusa credit lines").
      expect(await creditLineCents(sale)).toEqual([504])
    })

    it('A2: every unit less an amount deducted', async () => {
      const sale = await sellWithRest()
      await takeBackLast(sale, 2, 1900, 100)
      expect((await state(sale.orderId)).paid).toEqual({ [sale.card]: 19, [sale.own]: 0.04 })
      expect(await stored(sale)).toEqual([[1904, -4]])
    })

    it('A3: one unit less an amount deducted, then the other', async () => {
      const sale = await sellWithRest()
      expect((await ask(sale, 1, 0, 902, { totalMinor: 902, adjustmentMinor: -100 })).refund.byMethod).toEqual({ external: 902 })
      expect((await state(sale.orderId)).paid).toEqual({ [sale.card]: 9.02 })
      await takeBackLast(sale, 1, 998)
      expect((await state(sale.orderId)).paid).toEqual({ [sale.card]: 19, [sale.own]: 0.04 })
      expect(await stored(sale)).toEqual([[902, 0], [1002, -4]])
    })

    it('A4: one unit, then the other less 2 cents, which reaches half of the rest', async () => {
      const sale = await sellWithRest()
      await ask(sale, 1, 0, 1002)
      expect((await state(sale.orderId)).paid).toEqual({ [sale.card]: 10.02 })
      await takeBackLast(sale, 1, 996, 2)
      expect((await state(sale.orderId)).paid).toEqual({ [sale.card]: 19.98, [sale.own]: 0.04 })
      expect(await stored(sale)).toEqual([[1002, 0], [1000, -4]])
    })

    it('A5: a unit refunded in cash took part of the rest, so the last one is refused', async () => {
      const sale = await sellWithRest(1000)
      await ask(sale, 1, 0, 1002, { destination: 'cash' })
      await refusedLast(sale, 1, 998)
      expect((await state(sale.orderId)).paid).toEqual({ [sale.own]: 10.02 })
      expect(await stored(sale)).toEqual([[1002, 0]])
    })

    it('A6: goodwill in cash took the rest, so the refund of every unit is refused', async () => {
      const sale = await sellWithRest()
      await ask(sale, 0, 0, 4, { adjustmentMinor: 4, totalMinor: 4, destination: 'cash' })
      // The goodwill comes off the 20.04 the units cost.
      await refusedLast(sale, 2, 1996)
      expect((await state(sale.orderId)).paid).toEqual({ [sale.own]: 0.04 })
      expect(await stored(sale)).toEqual([[4, 0]])
    })

    it('S1: a refund stopped before its money holds the rest, so the refund of every unit less that amount is refused', async () => {
      const sale = await sellWithRest(), steps = require('../../.medusa/server/src/workflows/tally-order-refund/workflow')
      const stopped = jest.spyOn(steps, 'moneyStep').mockRejectedValueOnce(new Error('interrupted'))
      expect((await send('order.refund', { clientRefundId: randomUUID(), orderId: sale.orderId, sessionId: sale.sessionId, registerId: sale.registerId, shippingMinor: 0, adjustmentMinor: 4,
        lines: [], totalMinor: 4, destination: 'cash', reason: 'Goodwill', createdAt: openedAt }))).toMatchObject({ code: 'needs_admin', reason: 'money_unconfirmed' })
      expect(stopped).toHaveBeenCalledTimes(1)
      stopped.mockRestore()
      await refusedLast(sale, 2, 1996, 4)
      expect((await state(sale.orderId)).paid).toEqual({})
    })

    it('A7: every unit at full price takes the rounding off the rest, as before', async () => {
      const sale = await sellWithRest()
      await takeBackLast(sale, 2, 2000)
      expect((await state(sale.orderId)).paid).toEqual({ [sale.card]: 20, [sale.own]: 0.04 })
      expect(await stored(sale)).toEqual([[2004, -4]])
    })

    it.each([[0, 2000, 20], [100, 1900, 19]])('A8: every unit the till sold, less %d deducted, beside a product added and paid in Admin', async (deducted, readerMinor, paid) => {
      const sale = await sellWithRest()
      await addProduct(sale)
      await takeBackLast(sale, 2, readerMinor, deducted)
      // The added product's own payment is untouched.
      expect((await state(sale.orderId)).paid).toEqual({ [sale.card]: paid, [sale.own]: 0.04 })
      expect(await stored(sale)).toEqual([[2004 - deducted, -4]])
    })

    it('L1: a unit refunded in cash used up the typed card, so the other unit goes back on the reader', async () => {
      const sale = await sell(1000, 0, 1000, 2, 0, 1000)
      await ask(sale, 1, 0, 1000, { destination: 'cash' })
      expect((await state(sale.orderId)).paid).toEqual({ [sale.own]: 10 })
      const { refund } = await ask(sale, 1, 0, 1000)
      expect(refund.byMethod).toEqual({ external: 1000 })
      expect((await state(sale.orderId)).paid).toEqual({ [sale.own]: 10, [sale.card]: 10 })
      const [reader] = await db()('tally_terminal_payment').where({ order_id: sale.orderId }).pluck('client_payment_id')
      const [, last] = await db()('tally_refund').where({ order_id: sale.orderId }).orderBy('created_at')
      expect(last.refunds).toEqual([{ paymentId: reader, method: 'external', totalMinor: 1000 }])
    })

    /** A storefront order of 2 × 10.00 + tax with 5.00 + tax shipping at checkout, captured and handed over. */
    async function storeOrder() {
      await admin(`shipping-options/${data.berlinShippingOptionId}`, { prices: [{ currency_code: 'eur', amount: 5 }, { region_id: data.regionId, amount: 5 }] })
      const store = await storefront()
      const { cart } = await store('carts', { region_id: data.regionId, email: 'web@example.com', items: [{ variant_id: data.variantA, quantity: 2 }], shipping_address: address })
      await store(`carts/${cart.id}/shipping-methods`, { option_id: data.berlinShippingOptionId })
      const { payment_collection: collection } = await store('payment-collections', { cart_id: cart.id })
      await store(`payment-collections/${collection.id}/payment-sessions`, { provider_id: 'pp_system_default' })
      const { order } = await store(`carts/${cart.id}/complete`, {})
      await admin(`payments/${(await read(order.id)).payments[0].id}/capture`)
      return handedOver(order.id)
    }
    const address = { first_name: 'Web', last_name: 'Order', address_1: 'Alexanderplatz 3', city: 'Berlin', postal_code: '10178', country_code: 'de' }
    async function handedOver(orderId: string) {
      const sale = await described(await openSession(), orderId, 1190)
      await admin(`orders/${orderId}/fulfillments`, { location_id: data.berlinId, items: [{ id: sale.lineId, quantity: 2 }] })
      return sale
    }
    /** The order's own 5.95 shipping: refused while the order owes nothing, refundable once it owes the customer money. */
    async function ownWebShipping(sale: Sale, moreAdded = false) {
      await ask(sale, 0, 595, storeCredit)
      await returnInAdmin(sale, false)
      if (moreAdded) await ask(sale, 0, 596, inAdmin)
      else expect((await ask(sale, 0, 596, overShipping)).error).toMatchObject({ code: 'amount_mismatch', data: { expectedMinor: 596, serverMinor: 595 } })
      await ask(sale, 0, 595, 595)
      expect((await state(sale.orderId)).paid).toEqual({ [sale.own]: 5.95 })
    }

    it('W1: a web order refunds the shipping of its checkout', async () => { await ownWebShipping(await storeOrder()) })

    it("W2: a web order with shipping added later refunds from the sale's own payment", async () => {
      const sale = await storeOrder()
      await edit(sale)
      const later = await payInAdmin(sale.orderId)
      await db()('payment').where({ id: later }).update({ provider_id: 'pp_paypal_paypal' })
      await ask(sale, 0, 595 + 476, inAdmin)
      await ask(sale, 2, 0, 2380)
      expect((await state(sale.orderId)).paid).toEqual({ [sale.own]: 23.8 })
    })

    it('W5: a web order refunds goods while added shipping is not paid', async () => {
      const sale = await storeOrder()
      await edit(sale)
      await ask(sale, 1, 0, 1190)
      expect((await state(sale.orderId)).paid).toEqual({ [sale.own]: 11.9 })
    })

    it('P10: a web order with a product added and paid later keeps its refusal', async () => {
      const sale = await storeOrder(), { product } = await addProduct(sale)
      await ask(sale, 1, 0, drift)
      await ask(sale, 0, 0, drift, product)
      expect(await state(sale.orderId)).toEqual({ paid: {}, units: 0, rows: [] })
    })

    it.each(['exchange', 'claim'])('P11: a sale with an even %s keeps its answers', async kind => {
      const sale = await sell(), items = [{ id: sale.lineId, quantity: 1 }]
      const base = `${kind}s/${(await admin(`${kind}s`, { order_id: sale.orderId, ...(kind === 'claim' && { type: 'replace' }) }))[kind].id}`
      if (kind === 'claim') await admin(`${base}/claim-items`, { items })
      await admin(`${base}/inbound/items`, { items, location_id: data.berlinId })
      await admin(`${base}/outbound/items`, { items: [{ variant_id: data.variantA, quantity: 1, unit_price: 10 }] })
      await admin(`${base}/request`)
      // Both kept units and the replacement: today's refusal, not the sentence for a product added by an order edit. The requested
      // return counts as a returned unit, and a refund of a part has no drift check then.
      await ask(sale, 0, 0, "The refund total differs from the store's.", { lines: [{ orderLineId: sale.lineId, quantity: 2, restock: true }, await lastLine(sale)], totalMinor: 3000 },
        'The refund is more than the money the order has left to refund.')
      await ask(sale, 1, 0, 1000)
      expect((await state(sale.orderId)).paid).toEqual({ [sale.own]: 10 })
    })

    it.each([['exchange', 'product'], ['claim', 'product'], ['exchange', 'shipping'], ['claim', 'shipping']])('P12: an %s begun and cancelled in Admin before the %s was added keeps the answer', async (kind, added) => {
      const sale = await sell(), items = [{ id: sale.lineId, quantity: 1 }]
      const { id } = (await admin(`${kind}s`, { order_id: sale.orderId, ...(kind === 'claim' && { type: 'replace' }) }))[kind]
      if (kind === 'claim') await admin(`claims/${id}/claim-items`, { items })
      else await admin(`exchanges/${id}/inbound/items`, { items, location_id: data.berlinId })
      await api.delete(`/admin/${kind}s/${id}/request`, { headers })
      // Medusa keeps the row of the cancelled exchange or claim, marked as deleted.
      expect(await db()(`order_${kind}`).where({ order_id: sale.orderId }).whereNotNull('deleted_at')).toHaveLength(1)
      if (added === 'shipping') {
        await edit(sale)
        return void await ask(sale, 1, 0, 1000)
      }
      await addProduct(sale)
      await ask(sale, 1, 0, drift)
      expect(await state(sale.orderId)).toEqual({ paid: {}, units: 0, rows: [] })
    })

    it('W3: a web order without shipping, shipping added by an order edit', async () => {
      const sale = await sell()
      await db()('order').where({ id: sale.orderId }).update({ metadata: null })
      await edit(sale)
      await ask(sale, 0, 400, inAdmin)
    })

    /** An order of 2 × 10.00 + tax with 5.00 + tax shipping, made in Medusa Admin and not paid. */
    async function draftOrder(): Promise<string> {
      const { draft_order: { id } } = await admin('draft-orders', { email: 'draft@example.com', region_id: data.regionId, sales_channel_id: data.channelId,
        shipping_address: address, items: [{ variant_id: data.variantA, quantity: 2 }] })
      await admin(`draft-orders/${id}/edit`)
      await admin(`draft-orders/${id}/edit/shipping-methods`, { shipping_option_id: data.berlinShippingOptionId, custom_amount: 5 })
      await admin(`draft-orders/${id}/edit/confirm`)
      await admin(`draft-orders/${id}/convert-to-order`)
      return id
    }

    it('W4: a draft order refunds the shipping it had when it was paid', async () => {
      const id = await draftOrder()
      await payInAdmin(id, 29.75)
      await ownWebShipping(await handedOver(id))
    })

    it('R4: an order paid after a storefront return refunds its own shipping, not the shipping of that return', async () => {
      const sale = await handedOver(await draftOrder())
      await returnInStore(sale)
      const own = await payInAdmin(sale.orderId, 29.75)
      await ask(sale, 0, 995, inAdmin)
      await ownWebShipping({ ...sale, own }, true)
    })
  },
})
