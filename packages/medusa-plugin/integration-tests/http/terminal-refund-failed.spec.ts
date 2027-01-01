import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { refundPaymentWorkflow } from '@medusajs/core-flows'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, FeatureFlag, Modules } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import { fakeStripe, installFakeStripeFetch } from '../fake-stripe'
import { seed } from './seed'

jest.setTimeout(240000)
FeatureFlag.setFlag('rbac', true)
const openedAt = '2026-01-01T08:00:00.000Z'
const built = '../../.medusa/server/src'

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
      const { authIdentity, error } = await auth.register('emailpass', { body: { email, password } })
      expect(error).toBeUndefined()
      await auth.updateAuthIdentities({ id: authIdentity!.id, app_metadata: { user_id: user.id } })
      await container.resolve(ContainerRegistrationKeys.LINK).create({ [Modules.USER]: { user_id: user.id }, [Modules.RBAC]: { rbac_role_id: 'role_super_admin' } })
      const login = await api.post('/auth/user/emailpass', { email, password })
      expect(login.status).toBe(200)
      headers = { Authorization: `Bearer ${login.data.token}`, 'X-Tally-Protocol': '1' }
    })
    afterEach(() => jest.restoreAllMocks())

    const db = () => container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    const command = (type: string, payload: Record<string, unknown>, version = 1) => ({ id: randomUUID(), type, version, payload, createdAt: openedAt, deviceId: 'test-refund', attempt: 1 })
    const send = async (item: ReturnType<typeof command>) => (await api.post('/tally/v1/commands', { commands: [item] }, { headers, validateStatus: () => true })).data
    const result = async (item: ReturnType<typeof command>) => (await send(item)).results[0]
    const row = (id: string) => db()('tally_refund').where({ command_id: id }).first()
    const liveLines = (orderId: string) => db()('order_credit_line').where({ order_id: orderId }).whereNull('deleted_at').orderBy('id')
    const creditLineRefusal = /live credit line; this command cannot undo the refund without leaving the store credit behind\. It needs a manual correction; see the operator docs; nothing written$/

    async function sell(quantity = 3, unitPriceMinor = 400, cardMinor = 600, rounding = 0, failCapture = false, pricesIncludeTax = true, secondCardMinor = 0, shippingMinor = 0) {
      const sessionId = randomUUID(), registerId = randomUUID(), clientLineId = randomUUID(), cashId = randomUUID(), cardId = randomUUID()
      expect(await result(command('register.session.open', { sessionId, registerId, openedAt, countedFloatMinor: 100 }))).toMatchObject({ status: 'applied' })
      const lineMinor = quantity * unitPriceMinor, exact = (pricesIncludeTax ? lineMinor : Math.round(lineMinor * 1.19)) + shippingMinor
      const totalMinor = exact + rounding, subtotalMinor = pricesIncludeTax ? Math.round(lineMinor / 1.19) : lineMinor
      const netMinor = pricesIncludeTax ? Math.round(exact / 1.19) : lineMinor, taxMinor = exact - netMinor
      const shipping = { clientShippingId: randomUUID(), name: 'Delivery', amountMinor: shippingMinor, taxStatus: 'taxable', taxMinor: shippingMinor - Math.round(shippingMinor / 1.19) }
      const payments: Record<string, unknown>[] = []
      for (const [clientPaymentId, amountMinor] of [[cardId, cardMinor], [randomUUID(), secondCardMinor]] as const) {
        if (!amountMinor) continue
        const { data: collect } = await api.post('/tally/v1/terminal/collect', { clientPaymentId, amountMinor, currency: 'eur', readerId: 'tmr_A' }, { headers })
        expect(collect).toMatchObject({ ok: true, state: 'pending' })
        fakeStripe.present('tmr_A', '4242424242424242')
        const query = new URLSearchParams({ clientPaymentId, paymentIntentId: collect.paymentIntentId })
        expect((await api.get(`/tally/v1/terminal/status?${query}`, { headers })).data).toMatchObject({ ok: true, state: 'authorized' })
        payments.push({ clientPaymentId, method: 'external', amountMinor, reference: collect.paymentIntentId })
      }
      const restMinor = totalMinor - cardMinor - secondCardMinor
      if (restMinor > 0) payments.push({ clientPaymentId: cashId, method: 'cash', amountMinor: restMinor })
      if (rounding) await container.resolve(Modules.REGION).updateRegions(data.regionId, { metadata: { tally_cash_rounding_increment: '0.05' } })
      if (failCapture) fakeStripe.failNextCapture({ kind: 'refused', intentStatus: 'canceled' })
      const sale = await result(command('order.create', { clientOrderId: randomUUID(), createdAt: openedAt, currency: 'EUR', pricesIncludeTax, sessionId,
        lines: [{ clientLineId, variantId: data.variantA, quantity, unitPriceMinor }], ...(shippingMinor && { shipping: [shipping] }), subtotalMinor, taxMinor, totalMinor, payments,
        ...(rounding && { cashRoundings: [{ paymentId: cashId, minor: rounding }] }), display: { currency: 'EUR', exponent: 2, taxInclusive: pricesIncludeTax,
          subtotalMinor: lineMinor, discountMinor: 0, taxMinor, totalMinor, orderDiscountMinor: 0, lines: [{ clientLineId, amountMinor: lineMinor, discounts: [] }],
          ...(shippingMinor && { shipping: [{ clientShippingId: shipping.clientShippingId, amountMinor: shippingMinor }] }) },
        taxByRate: [{ ratePpm: 190000, code: 'VAT', netMinor, taxMinor, grossMinor: exact }] }, shippingMinor ? 5 : 3))
      expect(sale).toMatchObject({ status: 'applied', serverRefs: { totalMinor: exact } })
      const orderId: string = sale.serverRefs.orderId
      const { data: [order] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'order', filters: { id: orderId },
        fields: ['items.id', 'payment_collections.payments.id', 'payment_collections.payments.provider_id'] })
      const live = order.payment_collections!.flatMap(collection => collection!.payments!)
      const payment = (provider: string) => live.find(part => part?.provider_id === provider)?.id
      if (failCapture) expect(await db()('tally_terminal_payment').where({ client_payment_id: cardId }).first()).toMatchObject({ capture_state: 'failed' })
      return { orderId, sessionId, registerId, lineId: order.items![0]!.id, cardId, cashId, card: payment('pp_stripe_terminal')!, system: payment('pp_system_default')!, ids: live.map(part => part!.id) }
    }
    type Sale = Awaited<ReturnType<typeof sell>>
    function refund(sale: Sale, quantity: number, totalMinor: number, destination = 'original_method', rounding = 0) {
      return command('order.refund', { clientRefundId: randomUUID(), orderId: sale.orderId, sessionId: sale.sessionId, registerId: sale.registerId,
        lines: [{ orderLineId: sale.lineId, quantity, restock: true }], shippingMinor: 0, adjustmentMinor: 0, totalMinor, destination, reason: 'Wrong size',
        createdAt: openedAt, ...(rounding && { cashRoundingMinor: rounding }) }, rounding ? 2 : 1)
    }
    const intent = async (sale: Sale): Promise<string> => (await db()('tally_terminal_payment').where({ client_payment_id: sale.cardId }).first()).payment_intent_id
    const settled = () => new Date(Date.now() + 15 * 60_000)
    async function ageRefund(refundId: string, stripeRefund: { id: string; created: number }, seconds: number) {
      await db()('refund').where({ id: refundId }).update({ created_at: db().raw("created_at - ? * interval '1 second'", [seconds]) })
      fakeStripe.setRefundCreated(stripeRefund.id, stripeRefund.created - seconds)
    }
    async function issue(sale: Sale, status: string, quantity = 1, ageSeconds = 0, unitMinor = 400) {
      const item = refund(sale, quantity, quantity * unitMinor)
      expect(await result(item)).toMatchObject({ status: 'applied' })
      const paymentIntent = await intent(sale), refunds = fakeStripe.refunds().filter(entry => entry.payment_intent === paymentIntent)
      expect(refunds[refunds.length - 1].status).toBe('succeeded')
      fakeStripe.setRefundStatus(refunds[refunds.length - 1].id, status)
      if (ageSeconds > 0) await ageRefund((await row(item.id)).medusa_refunds[0].refundId, refunds[refunds.length - 1], ageSeconds)
      return item.id
    }
    const sweep = () => require(`${built}/modules/tally-terminal/refund-reconcile`).reconcileTerminalRefunds(container, settled())
    it('WT1: the web pass leaves till card refunds to the till card pass', async () => {
      const sale = await sell(3, 400, 1200), id = await issue(sale, 'failed')
      await require(`${built}/modules/tally-terminal/refund-reconcile`).reconcileWebStripeRefunds(container, settled())
      expect((await row(id)).stripe_mismatch_at).toBeNull()
      expect((await db()('order').where({ id: sale.orderId }).first('metadata')).metadata?.tally_refund_mismatches).toBeUndefined()
    })
    const undo = (id: string, now?: Date) => require(`${built}/workflows/tally-order-refund/refund-failed`).refundFailed(container, id, now)
    async function close(sale: Sale) {
      const closureId = randomUUID(), { sessionId, registerId } = sale, counted = { cash: 100, external: 0 }
      const closedAt = '2026-01-01T18:00:00.000Z'
      expect(await result(command('register.session.transition', { sessionId, status: 'closed', at: closedAt, counted }))).toMatchObject({ status: 'applied' })
      expect(await result(command('register.closure.submit', { closureId, sessionId, registerId, number: 1, openedAt, closedAt, counted,
        tillExpected: counted, periodSalesTotalMinor: 1200, periodRefundsTotalMinor: 400, perpetualSalesTotalMinor: 1200,
        perpetualRefundsTotalMinor: 400, unsyncedCount: 0, unsyncedTotalMinor: 0, softwareVersion: '1.0', orderIds: [sale.orderId], movementIds: [] }))).toMatchObject({ status: 'applied' })
      return closureId
    }
    async function flagged(status = 'failed', ageSeconds = 0) {
      const sale = await sell(3, 400, 1200), id = await issue(sale, status, 1, ageSeconds)
      await sweep()
      expect((await row(id)).stripe_mismatch_at).not.toBeNull()
      return { sale, id }
    }
    it('the refund-checks read clears once the failed refund is undone', async () => {
      const { sale, id } = await flagged()
      expect((await api.get('/tally/v1/refund-checks', { headers })).data.checks).toMatchObject([{
        orderId: sale.orderId, kind: 'stripe_less', stripeMinor: 0, medusaMinor: 400,
      }])
      await close(sale)
      await undo(id)
      expect((await api.get('/tally/v1/refund-checks', { headers })).data.checks).toEqual([])
    })
    const notes = async (sale: Sale) => (await db()('order').where({ id: sale.orderId }).first('metadata')).metadata?.tally_refund_mismatches
    const refundedOnCard = async (sale: Sale) => Number((await db()('refund').where({ payment_id: sale.card }).whereNull('deleted_at').sum('amount as total').first())!.total)
    it('flags a second failed refund of the same amount when no sweep ran after the first was undone', async () => {
      const { sale, id } = await flagged('failed', 3600)
      await close(sale)
      await undo(id)
      const before = await refundedOnCard(sale), next = { ...sale, sessionId: randomUUID(), registerId: randomUUID() }
      expect(await result(command('register.session.open', { sessionId: next.sessionId, registerId: next.registerId, openedAt, countedFloatMinor: 100 }))).toMatchObject({ status: 'applied' })
      const second = await issue(next, 'failed')
      await sweep()
      expect((await row(second)).stripe_mismatch_at).not.toBeNull()
      const figures = { paymentId: sale.card, kind: 'stripe_less', stripeMinor: 0, medusaMinor: 400 }, both = await notes(sale)
      expect(both).toEqual([expect.objectContaining({ ...figures, resolved: 'refund_failed' }), expect.objectContaining(figures)])
      expect(both[1]).not.toHaveProperty('resolved')
      await sweep()
      expect(await notes(sale)).toEqual(both)
      await close(next)
      expect(await undo(second)).toMatchObject({ amountMinor: 400 })
      expect(await refundedOnCard(sale)).toBe(before)
    })
    it('flags a refund made before an earlier one of the same amount was undone', async () => {
      const { sale, id } = await flagged('failed', 3600), second = await issue(sale, 'failed')
      await close(sale)
      expect(await undo(id)).toMatchObject({ amountMinor: 400 })
      await sweep()
      expect((await row(second)).stripe_mismatch_at).not.toBeNull()
      const figures = { paymentId: sale.card, kind: 'stripe_less', stripeMinor: 0, medusaMinor: 400 }, both = await notes(sale)
      expect(both).toEqual([expect.objectContaining({ ...figures, resolved: 'refund_failed' }), expect.objectContaining(figures)])
      expect(both[1]).not.toHaveProperty('resolved')
      expect(await undo(second)).toMatchObject({ amountMinor: 400 })
      expect(await refundedOnCard(sale)).toBe(0)
    })
    it('compares each of two card payments with its own notes only', async () => {
      const differences = async () => (await notes(sale)).filter(note => note.kind === 'stripe_less')
      const sale = await sell(3, 400, 400, 0, false, true, 400), id = await issue(sale, 'failed', 1, 3600)
      await sweep()
      await close(sale)
      await undo(id)
      const next = { ...sale, sessionId: randomUUID(), registerId: randomUUID() }, paymentIntent = await intent(sale)
      expect(await result(command('register.session.open', { sessionId: next.sessionId, registerId: next.registerId, openedAt, countedFloatMinor: 100 }))).toMatchObject({ status: 'applied' })
      expect(await result(refund(next, 2, 800))).toMatchObject({ status: 'applied' })
      const [mine, others] = [true, false].map(first => fakeStripe.refunds().filter(entry => (entry.payment_intent === paymentIntent) === first).at(-1)!)
      const undone = expect.objectContaining({ paymentId: sale.card, stripeMinor: 0, medusaMinor: 400, resolved: 'refund_failed' })
      // Only the other card's refund failed: this card's settled note doesn't stand for it, and is not repeated.
      fakeStripe.setRefundStatus(others.id, 'failed')
      await sweep()
      const first = await differences()
      expect(first).toEqual([undone, expect.objectContaining({ stripeMinor: 0, medusaMinor: 400 })])
      expect(first[1].paymentId).not.toBe(sale.card)
      expect(first[1]).not.toHaveProperty('resolved')
      await sweep()
      expect(await differences()).toEqual(first)
      // Now this card's too: the other card's open note doesn't stand for it.
      fakeStripe.setRefundStatus(mine.id, 'failed')
      await sweep()
      const second = await differences()
      expect(second).toEqual([...first, expect.objectContaining({ paymentId: sale.card, stripeMinor: 0, medusaMinor: 400 })])
      expect(second[2]).not.toHaveProperty('resolved')
      await sweep()
      expect(await differences()).toEqual(second)
    })
    it('adds no note when an undo finishes while the sweep compares', async () => {
      const { sale, id } = await flagged()
      await close(sale)
      const query: any = container.resolve(ContainerRegistrationKeys.QUERY), graph = query.graph.bind(query)
      let undoneInSweep = false
      const spy = jest.spyOn(query, 'graph').mockImplementation(async (...args) => {
        const read = await graph(...args)
        spy.mockRestore()
        await undo(id)
        undoneInSweep = true
        return read
      })
      await sweep()
      expect(undoneInSweep).toBe(true)
      expect(await notes(sale)).toEqual([expect.objectContaining({ medusaMinor: 400, resolved: 'refund_failed' })])
    })
    it('adds no note when a refund is recorded just before the sweep takes the lock, and compares afresh next time', async () => {
      const sale = await sell(3, 400, 1200), id = await issue(sale, 'failed', 1, 3600), client: any = db().client, transaction = client.transaction.bind(client)
      let later: string | undefined
      const spy = jest.spyOn(client, 'transaction').mockImplementation(async (...args) => {
        spy.mockRestore()
        later = await issue(sale, 'succeeded')
        return transaction(...args)
      })
      await sweep()
      expect(later).toBeDefined()
      expect(await notes(sale)).toBeUndefined()
      expect((await row(id)).stripe_mismatch_at).toBeNull()
      await sweep()
      expect(await notes(sale)).toEqual([expect.objectContaining({ kind: 'stripe_less', stripeMinor: 400, medusaMinor: 800 })])
    })
    const collection = async (sale: Sale) => (await db()('payment').where({ id: sale.card }).first('payment_collection_id')).payment_collection_id
    const refunded = async (sale: Sale) => Number((await container.resolve(Modules.PAYMENT).retrievePaymentCollection(await collection(sale))).refunded_amount)
    const summary = async (sale: Sale) => JSON.parse(JSON.stringify((await container.resolve(Modules.ORDER).retrieveOrder(sale.orderId, { relations: ['summary'] })).summary))
    async function snapshot(sale: Sale) {
      const order = { order_id: sale.orderId }, session = { session_id: sale.sessionId }
      return {
        refunds: await db()('refund').whereIn('payment_id', sale.ids).orderBy('id'),
        collection: await db()('payment_collection').where({ id: await collection(sale) }).first(),
        transactions: await db()('order_transaction').where(order).orderBy('id'),
        summaries: await db()('order_summary').where(order).select('version', 'totals').orderBy('id'),
        tally: await db()('tally_refund').where(order).orderBy('id'),
        commands: await db()('tally_command').whereIn('id', db()('tally_refund').where(order).select('command_id')).orderBy('id'),
        closures: await db()('tally_register_closure').where(session).orderBy('id'),
        corrections: await db()('tally_register_closure_correction').whereIn('closure_id', db()('tally_register_closure').where(session).select('id')).orderBy('sequence'),
        metadata: (await db()('order').where({ id: sale.orderId }).first('metadata')).metadata,
      }
    }
    async function refused(sale: Sale, id: string, message: RegExp | string, now?: Date) {
      const before = await snapshot(sale), calls = fakeStripe.counters.refunds
      await expect(undo(id, now)).rejects.toThrow(message)
      expect(await snapshot(sale)).toEqual(before)
      expect(fakeStripe.counters.refunds).toBe(calls)
    }
    async function undone(sale: Sale, id: string, closureId: string) {
      const before = await snapshot(sale), original = await row(id), entry = original.medusa_refunds[0]
      const priorAmount = await refunded(sale), priorSummary = await summary(sale), now = new Date(), calls = fakeStripe.counters.refunds
      const correctionId = `refund_failed:${entry.refundId}:${sale.card}`
      expect(await undo(id, now)).toEqual({ orderId: sale.orderId, refundId: entry.refundId, paymentId: sale.card, amountMinor: 400, correctionId })
      expect(fakeStripe.counters.refunds).toBe(calls)
      const after = await snapshot(sale)
      expect(before.refunds).toContainEqual(expect.objectContaining({ id: entry.refundId, deleted_at: null }))
      expect(after.refunds).toContainEqual(expect.objectContaining({ id: entry.refundId, deleted_at: expect.any(Date) }))
      expect(after.tally).toEqual([{ ...original, medusa_refunds: [{ ...entry, failedAt: now.toISOString() }] }])
      expect(priorAmount).toBe(4)
      expect(await refunded(sale)).toBe(priorAmount - 4)
      expect(after.collection).toEqual({ ...before.collection, refunded_amount: expect.anything(), raw_refunded_amount: { value: '0', precision: 20 } })
      expect(Number(after.collection.refunded_amount)).toBe(0)
      const transaction = before.transactions.find(part => part.reference === 'refund' && part.reference_id === entry.refundId)
      expect(transaction).toMatchObject({ deleted_at: null })
      expect(after.transactions).toEqual(before.transactions.map(part => part === transaction ? { ...part, deleted_at: expect.any(Date) } : part))
      expect(after.transactions).not.toContainEqual(expect.objectContaining({ reference: 'tally_refund_failed' }))
      const expected = { ...priorSummary }, currentSummary = await summary(sale)
      for (const [key, delta] of Object.entries({ refunded_total: -4, transaction_total: 4, pending_difference: -4 })) {
        expected[key] = Number(priorSummary[key]) + delta
        if (`raw_${key}` in expected) expected[`raw_${key}`] = { value: String(expected[key]), precision: 20 }
      }
      expect(currentSummary).toEqual(expected)
      expect(after.closures).toEqual(before.closures)
      expect(before.metadata.tally_refund_mismatches).toHaveLength(1)
      expect(after.metadata).toEqual({ ...before.metadata, tally_refund_mismatches: [{ ...before.metadata.tally_refund_mismatches[0], resolved: 'refund_failed', resolvedAt: now.toISOString() }] })
      const detail = (await api.get(`/tally/v1/closures/${closureId}`, { headers })).data.closure
      expect(detail.corrections).toEqual([{ id: 1, correctionId, type: 'late_refund', createdAt: expect.any(String), actor: { id: 'system', name: 'System' },
        approver: null, reason: `Card refund ${entry.refundId} failed at Stripe; refund undone in Medusa`, figures: { expected_delta: { external: 400 }, refunds_delta: -400 } }])
    }

    it.each([['R1', 'failed'], ['R2', 'canceled']])('%s undoes a %s card refund without changing the filed figures', async (_, status) => {
      const { sale, id } = await flagged(status)
      await undone(sale, id, await close(sale))
    })
    it('L2/L3 preserves the undone line-refund figures when Medusa confirms a non-monetary order change', async () => {
      const { sale, id } = await flagged(), orders = container.resolve(Modules.ORDER)
      await close(sale)
      await undo(id)
      const figures = { paid_total: 12, refunded_total: 0, transaction_total: 12, pending_difference: -4, current_order_total: 8 }
      expect(await summary(sale)).toMatchObject(figures)
      const { version } = await orders.retrieveOrder(sale.orderId)
      const change = await orders.createOrderChange({ order_id: sale.orderId, change_type: 'update_order' })
      await orders.addOrderAction({ order_change_id: change.id, action: 'UPDATE_ORDER_PROPERTIES' })
      await orders.confirmOrderChange(change.id)
      expect((await orders.retrieveOrder(sale.orderId)).version).toBe(version + 1)
      expect(await summary(sale)).toMatchObject(figures)
    })
    it.each([['L4', 'no live order transaction'], ['L5', '2 live order transactions']])('%s refuses a refund with %s', async (_, matches) => {
      const { sale, id } = await flagged(), { refundId } = (await row(id)).medusa_refunds[0]
      await close(sale)
      const live = db()('order_transaction').where({ order_id: sale.orderId, reference: 'refund', reference_id: refundId }).whereNull('deleted_at')
      if (matches === 'no live order transaction') expect(await live.update({ deleted_at: db().fn.now() })).toBe(1)
      else await db()('order_transaction').insert({ ...await live.first(), id: `ordtrx_${randomUUID()}` })
      await refused(sale, id, `Refund ${refundId} has ${matches}; it needs a manual correction; see the operator docs; nothing written`)
    })
    it("L6 refuses when the refund's order transaction has another amount", async () => {
      const { sale, id } = await flagged(), { refundId } = (await row(id)).medusa_refunds[0]
      await close(sale)
      const live = db()('order_transaction').where({ order_id: sale.orderId, reference: 'refund', reference_id: refundId }).whereNull('deleted_at')
      expect(await live.update({ amount: -3, raw_amount: { value: '-3', precision: 20 } })).toBe(1)
      await refused(sale, id, /order transaction is .*, not -4; it needs a manual correction; see the operator docs; nothing written$/)
    })
    it.each([['R3', 'open'], ['R4', 'counting']])('%s refuses a session that is %s', async (_, status) => {
      const { sale, id } = await flagged()
      if (status === 'counting') expect(await result(command('register.session.transition', { sessionId: sale.sessionId, status, at: openedAt }))).toMatchObject({ status: 'applied' })
      await refused(sale, id, `Session ${sale.sessionId} is still open; run tally-refunds refund-failed ${id} again after it closes; nothing written`)
    })
    it('R5 refuses a refund now succeeded at Stripe', async () => {
      const { sale, id } = await flagged()
      await close(sale)
      fakeStripe.setRefundStatus(fakeStripe.refunds()[0].id, 'succeeded')
      await refused(sale, id, /No failed refund of 400.*; nothing written$/)
    })
    it('R6 refuses when Stripe cannot be read', async () => {
      const { sale, id } = await flagged()
      await close(sale)
      fakeStripe.failNext('/v1/refunds', 'network', await intent(sale))
      await refused(sale, id, `Stripe could not be read for PaymentIntent ${await intent(sale)}; nothing written`)
    })
    it.each(['earlier', 'later'])('R7 consumes two failed refunds once each, %s first', async order => {
      const sale = await sell(3, 400, 1200), first = await issue(sale, 'failed', 1, 3600), second = await issue(sale, 'failed')
      await sweep()
      await close(sale)
      for (const id of order === 'earlier' ? [first, second] : [second, first]) expect(await undo(id)).toMatchObject({ refundId: (await row(id)).medusa_refunds[0].refundId })
      expect((await snapshot(sale)).corrections.map(correction => correction.sequence)).toEqual([1, 2])
      for (const id of [first, second]) await refused(sale, id, /already undone at .*; nothing written$/)
    })
    it('R8 cannot spend one failed refund twice', async () => {
      const sale = await sell(3, 400, 1200), first = await issue(sale, 'failed', 1, 3600), second = await issue(sale, 'succeeded')
      await sweep()
      await close(sale)
      expect(await undo(first)).toMatchObject({ amountMinor: 400 })
      await refused(sale, second, /No unused failed refund; .*1 failed or canceled of 400, 1 already undone.*; nothing written$/)
    })
    it('R9 refuses when a counted dashboard refund covers the failed amount', async () => {
      const { sale, id } = await flagged()
      await close(sale)
      fakeStripe.addDashboardRefund(await intent(sale), 400)
      await refused(sale, id, /Stripe counted more than Medusa minus 400; .*Stripe counted 400, Medusa refunded 400; nothing written$/)
    })
    it('R10 undoes only the card leg of a split', async () => {
      const sale = await sell(), id = await issue(sale, 'failed', 2)
      await sweep()
      await close(sale)
      const before = await snapshot(sale), cash = before.refunds.find(part => part.payment_id === sale.system)
      const entries = (await row(id)).medusa_refunds
      expect(cash).toBeDefined()
      expect(await undo(id)).toMatchObject({ amountMinor: 600, paymentId: sale.card })
      const after = await snapshot(sale)
      expect(after.refunds).toContainEqual(cash)
      expect(after.refunds).toContainEqual(expect.objectContaining({ payment_id: sale.card, deleted_at: expect.any(Date) }))
      expect(after.tally[0].medusa_refunds).toEqual(entries.map(entry => entry.paymentId === sale.card ? { ...entry, failedAt: expect.any(String) } : entry))
      expect(after.corrections[0].figures).toEqual({ expected_delta: { external: 600 }, refunds_delta: -600 })
    })
    it('R11 requires applied status and a mismatch marker', async () => {
      const { sale, id } = await flagged()
      await close(sale)
      const target = () => db()('tally_refund').where({ command_id: id })
      await target().update({ status: 'needs_admin' })
      await refused(sale, id, /not an applied refund flagged.*; nothing written$/)
      await target().update({ status: 'applied', stripe_mismatch_at: null })
      await refused(sale, id, /not an applied refund flagged.*; nothing written$/)
    })
    it('R12 refuses while another connection holds the order refund lock', async () => {
      const { sale, id } = await flagged()
      await close(sale)
      await db().transaction(async holder => {
        await holder.raw("select pg_advisory_xact_lock(hashtext('tally_refund'), hashtext(?))", [sale.orderId])
        await refused(sale, id, `Order ${sale.orderId} is busy with another refund; try again; nothing written`)
      })
    })
    it('R13 rolls every write back and permits a clean retry', async () => {
      const { sale, id } = await flagged(), closureId = await close(sale)
      try {
        await db().raw(`create function refuse_test_correction() returns trigger language plpgsql as $$
          begin raise exception 'test correction rejected'; end; $$`)
        await db().raw('create trigger reject_correction before insert on tally_register_closure_correction for each row execute function refuse_test_correction()')
        await refused(sale, id, /test correction rejected/)
      } finally {
        await db().raw('drop trigger if exists reject_correction on tally_register_closure_correction')
        await db().raw('drop function if exists refuse_test_correction()')
      }
      await undone(sale, id, closureId)
    })
    it('R14 excludes the failed entry when applying a new till card refund', async () => {
      const { sale, id } = await flagged('failed', 3600)
      await close(sale)
      await undo(id)
      const recorded = () => require(`${built}/workflows/tally-order-refund/execute`).recordedRefundsMinor(db(), { id: sale.orderId, decimals: 2 }, sale.card)
      expect(await recorded()).toBe(0)
      const sessionId = randomUUID()
      expect(await result(command('register.session.open', { sessionId, registerId: sale.registerId, openedAt, countedFloatMinor: 100 }))).toMatchObject({ status: 'applied' })
      const next = await issue({ ...sale, sessionId }, 'succeeded')
      expect((await row(next)).medusa_refunds[0]).toMatchObject({ paymentId: sale.card, totalMinor: 400 })
      expect(await recorded()).toBe(400)
    })
    it('R15 matches the Medusa module path and detects refund delete upgrades', async () => {
      const first = await flagged(), twin = await flagged()
      await close(first.sale)
      await close(twin.sale)
      const refundId = (await row(twin.id)).medusa_refunds[0].refundId, collectionId = await collection(twin.sale)
      const payments = container.resolve<{ softDeleteRefunds(ids: string[]): Promise<unknown>; updatePaymentCollections(id: string, fields: { refunded_amount: number }): Promise<unknown> }>(Modules.PAYMENT)
      expect(await refunded(twin.sale)).toBe(4)
      await payments.softDeleteRefunds([refundId])
      if (await refunded(twin.sale) !== 4) throw new Error('Medusa now recomputes refunded_amount on refund delete: remove the knex refunded_amount write in refund-failed.ts')
      const transaction = await db()('order_transaction').where({ order_id: twin.sale.orderId, reference: 'refund', reference_id: refundId }).whereNull('deleted_at').first('id')
      await container.resolve(Modules.ORDER).softDeleteOrderTransactions([transaction.id])
      const [{ remaining }] = await db()('refund').whereIn('payment_id', twin.sale.ids).whereNull('deleted_at').select(db().raw('coalesce(sum(amount), 0) as remaining'))
      await payments.updatePaymentCollections(collectionId, { refunded_amount: Number(remaining) })
      await undo(first.id)
      expect(await refunded(first.sale)).toBe(await refunded(twin.sale))
      expect(await summary(first.sale)).toEqual(await summary(twin.sale))
      expect((await snapshot(first.sale)).summaries).toEqual((await snapshot(twin.sale)).summaries)
    })
    it('R16 refuses a superseded session', async () => {
      const { sale, id } = await flagged()
      await db()('tally_register_session').where({ id: sale.sessionId }).update({ status: 'superseded' })
      await refused(sale, id, /is superseded; nothing written$/)
    })
    it.each([['R17', 'failed', 'succeeded'], ['R21', 'succeeded', 'failed']])('%s refuses the successful refund first when the failure is outside its window', async (_, firstStatus, secondStatus) => {
      const sale = await sell(3, 400, 1200), first = await issue(sale, firstStatus, 1, 3600), second = await issue(sale, secondStatus)
      await sweep()
      await close(sale)
      const [successful, failed] = firstStatus === 'succeeded' ? [first, second] : [second, first]
      const { refundId } = (await row(successful)).medusa_refunds[0]
      const { created_at } = await db()('refund').where({ id: refundId }).first('created_at')
      await refused(sale, successful, `No failed refund of 400 within -60 s/+120 s of Medusa refund ${refundId} created ${created_at.toISOString()}; PaymentIntent ${await intent(sale)}: 1 failed or canceled of 400, 0 already undone, Stripe counted 400, Medusa refunded 800; nothing written`)
      expect(await undo(failed)).toMatchObject({ refundId: (await row(failed)).medusa_refunds[0].refundId })
    })
    it('R18 refuses either refund when the failed Stripe refund is inside both windows', async () => {
      const sale = await sell(3, 400, 1200), first = await issue(sale, 'failed'), second = await issue(sale, 'succeeded')
      const firstId = (await row(first)).medusa_refunds[0].refundId, secondId = (await row(second)).medusa_refunds[0].refundId
      await ageRefund(firstId, fakeStripe.refunds()[0], 30)
      await sweep()
      await close(sale)
      const [earlier, later] = await db()('refund').whereIn('id', [firstId, secondId]).orderBy('created_at')
      for (const [commandId, target, rival] of [[first, earlier, later], [second, later, earlier]]) {
        await refused(sale, commandId, `Medusa refunds ${target.id} (${target.created_at.toISOString()}), ${rival.id} (${rival.created_at.toISOString()}) cannot be told apart by this command: 2 live refunds of 400 within -60 s/+120 s share 1 unused failed Stripe refunds; PaymentIntent ${await intent(sale)}: 1 failed or canceled of 400, 0 already undone, Stripe counted 400, Medusa refunded 800; nothing written`)
      }
    })
    it('R19 refuses the till refund when an older dashboard refund failed and left a credit line', async () => {
      const sale = await sell(3, 400, 1200), id = await issue(sale, 'succeeded'), { refundId } = (await row(id)).medusa_refunds[0]
      await refundPaymentWorkflow(container).run({ input: { payment_id: sale.card, amount: 4 } })
      const dashboard = await db()('refund').where({ payment_id: sale.card }).whereNot('id', refundId).first('id')
      const paymentIntent = await intent(sale), stripeRefund = fakeStripe.refunds().filter(refund => refund.payment_intent === paymentIntent).pop()!
      fakeStripe.setRefundStatus(stripeRefund.id, 'failed')
      await ageRefund(dashboard.id, stripeRefund, 3600)
      await sweep()
      await close(sale)
      expect(await db()('order_credit_line').where({ order_id: sale.orderId }).whereNull('deleted_at')).toHaveLength(1)
      await refused(sale, id, creditLineRefusal)
    })
    it('R20 rolls back when the current order version has no live summary', async () => {
      const { sale, id } = await flagged()
      await close(sale)
      const { version } = await db()('order').where({ id: sale.orderId }).first('version')
      await db()('order_summary').where({ order_id: sale.orderId, version }).whereNull('deleted_at').update({ deleted_at: db().fn.now() })
      await refused(sale, id, new RegExp(`Order ${sale.orderId} has no summary for version ${version}; nothing written$`))
    })
    it.each<[string, number, boolean]>([
      ['R22a', -60, true], ['R22b', -61, false], ['R22c', 120, true], ['R22d', 121, false],
    ])('%s checks a Stripe refund offset of %i seconds', async (_, offset, inside) => {
      const { sale, id } = await flagged()
      await close(sale)
      const { refundId } = (await row(id)).medusa_refunds[0]
      await db()('refund').where({ id: refundId }).update({ created_at: db().raw("date_trunc('second', created_at)") })
      const { created_at } = await db()('refund').where({ id: refundId }).first('created_at')
      const paymentIntent = await intent(sale), stripeRefund = fakeStripe.refunds().find(refund => refund.payment_intent === paymentIntent)!
      fakeStripe.setRefundCreated(stripeRefund.id, created_at.getTime() / 1000 + offset)
      if (inside) await expect(undo(id)).resolves.toMatchObject({ amountMinor: 400 })
      else await refused(sale, id, /^No failed refund of 400 within -60 s\/\+120 s .*; nothing written$/)
    })
    it.each(['earlier', 'later'])('R23 undoes overlapping failures once each, %s first', async order => {
      const sale = await sell(3, 400, 1200), first = await issue(sale, 'failed', 1, 30), second = await issue(sale, 'failed')
      await sweep()
      await close(sale)
      for (const id of order === 'earlier' ? [first, second] : [second, first]) expect(await undo(id)).toMatchObject({ refundId: (await row(id)).medusa_refunds[0].refundId })
      for (const id of [first, second]) await refused(sale, id, /already undone at .*; nothing written$/)
      expect((await snapshot(sale)).corrections.map(correction => correction.sequence)).toEqual([1, 2])
    })
    it('R24 refuses every member when three live refunds share two failures', async () => {
      const sale = await sell(3, 400, 1200), first = await issue(sale, 'failed', 1, 40), second = await issue(sale, 'failed', 1, 20), third = await issue(sale, 'succeeded')
      await sweep()
      await close(sale)
      const refunds = await db()('refund').where({ payment_id: sale.card }).orderBy('created_at').orderBy('id')
      for (const id of [first, second, third]) {
        const { refundId } = (await row(id)).medusa_refunds[0]
        const members = [refunds.find(refund => refund.id === refundId)!, ...refunds.filter(refund => refund.id !== refundId)]
        const names = members.map(refund => `${refund.id} (${refund.created_at.toISOString()})`).join(', ')
        await refused(sale, id, `Medusa refunds ${names} cannot be told apart by this command: 3 live refunds of 400 within -60 s/+120 s share 2 unused failed Stripe refunds; PaymentIntent ${await intent(sale)}: 2 failed or canceled of 400, 0 already undone, Stripe counted 400, Medusa refunded 1200; nothing written`)
      }
    })
    it('R25 refuses a used failure even when an unused failure exists outside the window', async () => {
      const sale = await sell(3, 400, 1200)
      await issue(sale, 'failed', 1, 7200)
      const successful = await issue(sale, 'succeeded', 1, 3600), failed = await issue(sale, 'failed')
      await sweep()
      await close(sale)
      const failedId = (await row(failed)).medusa_refunds[0].refundId, successfulId = (await row(successful)).medusa_refunds[0].refundId
      expect(await undo(failed)).toMatchObject({ refundId: failedId })
      await db()('refund').where({ id: successfulId }).update({ created_at: db().raw("(select created_at + interval '30 seconds' from refund where id = ?)", [failedId]) })
      const { created_at } = await db()('refund').where({ id: successfulId }).first('created_at')
      const failedRow = await db()('refund').where({ id: failedId }).first('created_at')
      await refused(sale, successful, `Medusa refunds ${successfulId} (${created_at.toISOString()}) with already undone ${failedId} (${failedRow.created_at.toISOString()}) cannot be told apart by this command: 1 live refunds of 400 within -60 s/+120 s share 0 unused failed Stripe refunds; PaymentIntent ${await intent(sale)}: 2 failed or canceled of 400, 1 already undone, Stripe counted 400, Medusa refunded 800; nothing written`)
    })
    it('R26 refuses all three refunds when their windows form a chain across two failures', async () => {
      const sale = await sell(3, 400, 1200), first = await issue(sale, 'succeeded', 1, 200), second = await issue(sale, 'failed', 1, 100), third = await issue(sale, 'failed')
      await sweep()
      await close(sale)
      const refunds = await db()('refund').where({ payment_id: sale.card }).orderBy('created_at').orderBy('id')
      for (const id of [first, second, third]) {
        const { refundId } = (await row(id)).medusa_refunds[0]
        const members = [refunds.find(refund => refund.id === refundId)!, ...refunds.filter(refund => refund.id !== refundId)]
        const names = members.map(refund => `${refund.id} (${refund.created_at.toISOString()})`).join(', ')
        await refused(sale, id, `Medusa refunds ${names} cannot be told apart by this command: 3 live refunds of 400 within -60 s/+120 s share 2 unused failed Stripe refunds; PaymentIntent ${await intent(sale)}: 2 failed or canceled of 400, 0 already undone, Stripe counted 400, Medusa refunded 1200; nothing written`)
      }
    })
    it.each(['earlier', 'later'])('R27 undoes failures 100 seconds apart once each, %s first', async order => {
      const sale = await sell(3, 400, 1200), first = await issue(sale, 'failed', 1, 100), second = await issue(sale, 'failed')
      await sweep()
      await close(sale)
      for (const id of order === 'earlier' ? [first, second] : [second, first]) expect(await undo(id)).toMatchObject({ refundId: (await row(id)).medusa_refunds[0].refundId })
      for (const id of [first, second]) await refused(sale, id, /already undone at .*; nothing written$/)
      expect((await snapshot(sale)).corrections.map(correction => correction.sequence)).toEqual([1, 2])
    })
    async function goodwill(sale: Sale, totalMinor: number) {
      const { orderId, sessionId, registerId } = sale
      const item = command('order.refund', { clientRefundId: randomUUID(), orderId, sessionId, registerId, lines: [], shippingMinor: 0,
        adjustmentMinor: totalMinor, totalMinor, destination: 'original_method', reason: 'Goodwill', createdAt: openedAt })
      expect(await result(item)).toMatchObject({ status: 'applied' })
      return item
    }
    async function failLatestRefund(sale: Sale) {
      const paymentIntent = await intent(sale), refunds = fakeStripe.refunds().filter(entry => entry.payment_intent === paymentIntent)
      expect(refunds[refunds.length - 1].status).toBe('succeeded')
      fakeStripe.setRefundStatus(refunds[refunds.length - 1].id, 'failed')
    }
    it('R28 undoes an amount-only refund and keeps the credit line it left', async () => {
      const sale = await sell(3, 400, 1200), { orderId } = sale, item = await goodwill(sale, 400)
      await failLatestRefund(sale)
      await sweep()
      expect((await row(item.id)).stripe_mismatch_at).not.toBeNull()
      const closureId = await close(sale)
      const creditLines = await liveLines(orderId)
      expect(creditLines).toHaveLength(1)
      await undone(sale, item.id, closureId)
      expect(await liveLines(orderId)).toEqual(creditLines)
      await refundPaymentWorkflow(container).run({ input: { payment_id: sale.card, amount: 4 } })
      expect(new Set((await liveLines(orderId)).map(line => line.metadata.created_in_version)).size).toBe(1)
      expect(Number((await summary(sale)).pending_difference)).toBe(0)
    })
    it('R29 undoes a return refund whose adjustment left a credit line', async () => {
      const sale = await sell(3, 400, 1200), { orderId, sessionId, registerId } = sale
      const item = command('order.refund', { clientRefundId: randomUUID(), orderId, sessionId, registerId,
        lines: [{ orderLineId: sale.lineId, quantity: 1, restock: true }], shippingMinor: 0, adjustmentMinor: 100, totalMinor: 500,
        destination: 'original_method', reason: 'Wrong size', createdAt: openedAt })
      expect(await result(item)).toMatchObject({ status: 'applied' })
      await failLatestRefund(sale)
      await sweep()
      await close(sale)
      const lines = await liveLines(orderId)
      expect(lines).toHaveLength(1)
      expect(Number(lines[0].amount)).toBe(1)
      const before = Number((await summary(sale)).pending_difference)
      expect(await undo(item.id)).toMatchObject({ amountMinor: 500 })
      expect(await liveLines(orderId)).toEqual(lines)
      expect(Number((await summary(sale)).pending_difference)).toBeCloseTo(before - 5, 6)
    })
    it('R30 refuses when a refund-shaped credit line follows a till refund that left none', async () => {
      const sale = await sell(3, 400, 1200), id = await issue(sale, 'failed')
      const { createOrderRefundCreditLinesWorkflow } = require(require.resolve('@medusajs/core-flows').replace(/index\.js$/, 'order/workflows/payments/create-order-refund-credit-lines.js'))
      await createOrderRefundCreditLinesWorkflow(container).run({ input: { order_id: sale.orderId, amount: 1 } })
      await sweep()
      expect((await row(id)).stripe_mismatch_at).not.toBeNull()
      await close(sale)
      expect(await liveLines(sale.orderId)).toHaveLength(1)
      await refused(sale, id, creditLineRefusal)
    })
    it('R31 refuses when a dashboard refund added its own credit line after two till refunds', async () => {
      const sale = await sell(3, 400, 1200), first = await goodwill(sale, 200)
      await failLatestRefund(sale)
      await goodwill(sale, 100)
      await refundPaymentWorkflow(container).run({ input: { payment_id: sale.card, amount: 1 } })
      await sweep()
      expect((await row(first.id)).stripe_mismatch_at).not.toBeNull()
      await close(sale)
      await refused(sale, first.id, creditLineRefusal)
    })
    it.each(['earlier', 'later'])('R32 undoes two failed goodwill refunds that each left a credit line, %s first', async order => {
      const sale = await sell(3, 400, 1200), { orderId } = sale, first = await goodwill(sale, 200)
      await failLatestRefund(sale)
      const second = await goodwill(sale, 100)
      await failLatestRefund(sale)
      await sweep()
      await close(sale)
      const lines = await liveLines(orderId)
      for (const item of order === 'earlier' ? [first, second] : [second, first]) {
        expect(await undo(item.id)).toMatchObject({ amountMinor: item === first ? 200 : 100 })
      }
      expect(await liveLines(orderId)).toEqual(lines)
      expect((await snapshot(sale)).corrections.map(c => c.sequence)).toEqual([1, 2])
    })
    it('R33 undoes a card refund on a card and cash sale whose credit line names another payment collection', async () => {
      const sale = await sell(), { orderId } = sale, item = await goodwill(sale, 400)
      await failLatestRefund(sale)
      await sweep()
      expect((await row(item.id)).stripe_mismatch_at).not.toBeNull()
      const closureId = await close(sale)
      const creditLines = await liveLines(orderId)
      expect(creditLines).toHaveLength(1)
      const cash = await db()('payment').where({ id: sale.system }).first('payment_collection_id')
      const card = await db()('payment').where({ id: sale.card }).first('payment_collection_id')
      expect(cash.payment_collection_id).not.toBe(card.payment_collection_id)
      expect(await db()('order_payment_collection').where({ order_id: orderId, payment_collection_id: cash.payment_collection_id })
        .whereNull('deleted_at').first('order_id')).toBeDefined()
      const [line] = creditLines
      const change = await db()('order_change').where({ order_id: orderId, version: line.metadata.created_in_version,
        change_type: 'credit_line', status: 'confirmed' }).whereNull('deleted_at').first('id')
      expect(await db()('order_credit_line').where({ id: line.id }).whereNull('deleted_at')
        .update({ reference_id: cash.payment_collection_id })).toBe(1)
      expect(await db()('order_change_action').where({ order_change_id: change.id, action: 'CREDIT_LINE_ADD' }).whereNull('deleted_at')
        .update({ reference_id: cash.payment_collection_id })).toBe(1)
      await undone(sale, item.id, closureId)
      const after = await liveLines(orderId)
      expect(after).toHaveLength(1)
      expect(after[0].reference_id).toBe(cash.payment_collection_id)
    })
    it("R34 undoes the refund when a canceled order change shares the credit line's version", async () => {
      const sale = await sell(3, 400, 1200), { orderId } = sale, item = await goodwill(sale, 400)
      await failLatestRefund(sale)
      await sweep()
      expect((await row(item.id)).stripe_mismatch_at).not.toBeNull()
      const closureId = await close(sale)
      const [line] = await liveLines(orderId)
      const change = await db()('order_change').where({ order_id: orderId, version: line.metadata.created_in_version,
        change_type: 'credit_line', status: 'confirmed' }).whereNull('deleted_at').first()
      await db()('order_change').insert({ ...change, id: `ordch_${randomUUID()}`, status: 'canceled', change_type: 'transfer',
        confirmed_at: null, confirmed_by: null })
      await undone(sale, item.id, closureId)
    })
    it('R35 refuses a credit line that names a payment collection not linked to the order', async () => {
      const sale = await sell(3, 400, 1200), { orderId } = sale, item = await goodwill(sale, 400)
      await failLatestRefund(sale)
      await sweep()
      expect((await row(item.id)).stripe_mismatch_at).not.toBeNull()
      await close(sale)
      const [line] = await liveLines(orderId)
      const change = await db()('order_change').where({ order_id: orderId, version: line.metadata.created_in_version,
        change_type: 'credit_line', status: 'confirmed' }).whereNull('deleted_at').first('id')
      expect(await db()('order_credit_line').where({ id: line.id }).whereNull('deleted_at')
        .update({ reference_id: 'pay_col_unlinked' })).toBe(1)
      expect(await db()('order_change_action').where({ order_change_id: change.id, action: 'CREDIT_LINE_ADD' }).whereNull('deleted_at')
        .update({ reference_id: 'pay_col_unlinked' })).toBe(1)
      await refused(sale, item.id, creditLineRefusal)
    })
    it('R36 refuses when another refund is the latest at the version before the credit line', async () => {
      const sale = await sell(3, 400, 1200), { orderId } = sale, item = await goodwill(sale, 400)
      await failLatestRefund(sale)
      await sweep()
      expect((await row(item.id)).stripe_mismatch_at).not.toBeNull()
      await close(sale)
      const lines = await liveLines(orderId), [line] = lines
      const tx = await db()('order_transaction').where({ order_id: orderId, version: line.metadata.created_in_version - 1,
        reference: 'refund' }).whereNull('deleted_at').first()
      const id = `ordtrx_${randomUUID()}`
      expect(await db()('order_transaction').insert({ ...tx, id, reference_id: 'refund_admin_r36',
        created_at: new Date(new Date(tx.created_at).getTime() + 60_000) }).returning('id')).toEqual([{ id }])
      await refused(sale, item.id, creditLineRefusal)
      expect(await liveLines(orderId)).toEqual(lines)
    })
    it.each(['credit_line', 'update_order'])("R37 refuses when a second confirmed %s change shares the credit line's version", async changeType => {
      const sale = await sell(3, 400, 1200), { orderId } = sale, item = await goodwill(sale, 400)
      await failLatestRefund(sale)
      await sweep()
      expect((await row(item.id)).stripe_mismatch_at).not.toBeNull()
      await close(sale)
      const [line] = await liveLines(orderId)
      const change = await db()('order_change').where({ order_id: orderId, version: line.metadata.created_in_version,
        change_type: 'credit_line', status: 'confirmed' }).whereNull('deleted_at').first()
      await db()('order_change').insert({ ...change, id: `ordch_${randomUUID()}`, status: 'confirmed', change_type: changeType })
      await refused(sale, item.id, creditLineRefusal)
    })
    it('R38 refuses a tagged success near an unrelated failure and undoes the failed till refund', async () => {
      const sale = await sell(3, 400, 1200), first = await issue(sale, 'succeeded', 1, 3600), second = await issue(sale, 'succeeded')
      const [a, b] = fakeStripe.refunds(), { refundId } = (await row(second)).medusa_refunds[0]
      const [{ created_at }] = await db()('refund').where({ id: refundId }).update({ metadata: { stripe_refund_id: b.id } }).returning('created_at')
      fakeStripe.setRefundCreated(b.id, b.created - 3600)
      fakeStripe.addDashboardRefund(await intent(sale), 400, { status: 'failed', created: Math.floor(created_at.getTime() / 1000) + 30 })
      fakeStripe.setRefundStatus(a.id, 'failed')
      await sweep()
      await close(sale)
      await refused(sale, second, `Medusa refund ${refundId} is Stripe refund ${b.id}, which is succeeded, not failed or canceled; nothing written`)
      expect(await undo(first)).toMatchObject({ refundId: (await row(first)).medusa_refunds[0].refundId })
      expect(await db()('refund').where({ id: refundId }).first('deleted_at')).toEqual({ deleted_at: null })
    })
    it('R39 undoes a tagged till refund whose own Stripe refund failed inside the window', async () => {
      const { sale, id } = await flagged(), { refundId } = (await row(id)).medusa_refunds[0]
      expect(await db()('refund').where({ id: refundId }).update({ metadata: { stripe_refund_id: fakeStripe.refunds()[0].id } })).toBe(1)
      await undone(sale, id, await close(sale))
    })
    it('R40 refuses a tagged Stripe refund not listed on the PaymentIntent', async () => {
      const { sale, id } = await flagged(), { refundId } = (await row(id)).medusa_refunds[0]
      await db()('refund').where({ id: refundId }).update({ metadata: { stripe_refund_id: 're_missing' } })
      await close(sale)
      await refused(sale, id, `Medusa refund ${refundId} is Stripe refund re_missing, which is not listed on PaymentIntent ${await intent(sale)}, not failed or canceled; nothing written`)
    })

    async function owe(sale: Sale, units: number) {
      const { beginReturn, requestReturn, receiveStep } = require(`${built}/workflows/tally-order-refund/workflow`)
      const returnId = await beginReturn(container, { orderId: sale.orderId, locationId: data.berlinId, note: 'Return without refund', refundRowId: randomUUID() })
      const lines = [{ orderLineId: sale.lineId, quantity: units, restock: true }]
      await requestReturn(container, { returnId, lines })
      await receiveStep(container, { returnId, lines })
      expect(Number((await summary(sale)).pending_difference)).toBe(-4 * units)
    }

    type Status = 'succeeded' | 'failed' | 'pending' | 'requires_action'
    type Options = {
      ageSeconds?: number; reads?: Parameters<typeof fakeStripe.scriptEventsReads>; keepExtraEvent?: boolean
      secondFailure?: boolean; missingTag?: boolean; stripeLater?: boolean
    }
    const day = 86400, old = { ageSeconds: 32 * day }
    it.each<[string, Status, boolean, Status, number, Status | null, boolean, string, Options?]>([
      // Title, till status, D1 tagged, D1 status, D1 units, extra Stripe refund, till event, outcome
      ['R41 C1', 'succeeded', true, 'failed', 1, 'failed', true, 'rule 1'],
      ['R42 C2', 'succeeded', true, 'failed', 1, 'failed', false, 'rule 4', old],
      ['R43 C3', 'failed', true, 'failed', 1, null, true, 'proven'],
      ['R44 C4', 'failed', true, 'failed', 1, null, false, 'unproven', old],
      ['R45 C5', 'failed', true, 'failed', 1, 'succeeded', true, 'proven'],
      ['R46 C6', 'failed', true, 'failed', 1, 'succeeded', false, 'rule 4', old],
      ['R47 C7', 'succeeded', false, 'failed', 1, 'failed', true, 'rule 1'],
      ['R48 C8 (open limit)', 'succeeded', false, 'failed', 1, 'failed', false, 'unproven', old],
      ['R49 C9a', 'failed', true, 'succeeded', 1, null, true, 'proven'],
      ['R50 C9b', 'failed', true, 'succeeded', 1, null, false, 'unproven', old],
      ['R51 C10', 'succeeded', true, 'failed', 2, 'failed', false, 'rule 4', old],
      ['R52 young C2', 'succeeded', true, 'failed', 1, 'failed', false, 'rule 5'],
      ['R53 young C4', 'failed', true, 'failed', 1, null, false, 'rule 5'],
      ['R54 young C6', 'failed', true, 'failed', 1, 'succeeded', false, 'rule 5'],
      ['R55 young C8', 'succeeded', false, 'failed', 1, 'failed', false, 'rule 5'],
      ['R56 young C9b', 'failed', true, 'succeeded', 1, null, false, 'rule 5'],
      ['R57 young C10', 'succeeded', true, 'failed', 2, 'failed', false, 'rule 5'],
      ['R58 no Events permission', 'failed', true, 'failed', 1, null, true, 'rule 5', { reads: [403, 403] }],
      ['R59 old, no Events permission', 'failed', true, 'failed', 1, null, true, 'unproven', { ...old, reads: [403, 403] }],
      // The extra refund sorts first (same created, inserted last), then the till refund, then D1 an hour earlier.
      ['R60 till read answers 500', 'succeeded', false, 'failed', 1, 'failed', true, 'rule 2', { reads: ['normal', 500] }],
      ['R61 old, till read loses connection', 'succeeded', false, 'failed', 1, 'failed', true, 'rule 2', { ...old, reads: ['normal', 'network'] }],
      ['R62 extra read answers 500', 'failed', true, 'failed', 1, 'succeeded', true, 'rule 2', { reads: [500] }],
      ['R63 extra read fails, till paid', 'succeeded', false, 'failed', 1, 'failed', true, 'rule 1', { reads: [500] }],
      ['R64 failure belongs to another request', 'succeeded', false, 'failed', 1, 'failed', false, 'rule 3', { keepExtraEvent: true }],
      ['R65 old, failure belongs to another request', 'succeeded', false, 'failed', 1, 'failed', false, 'rule 3', { ...old, keepExtraEvent: true }],
      ['R66 old, second failure has no record', 'succeeded', false, 'failed', 1, 'failed', false, 'unproven', { ...old, keepExtraEvent: true, secondFailure: true }],
      ['R67 till pending', 'pending', false, 'failed', 1, 'failed', true, 'rule 1'],
      ['R68 till requires action', 'requires_action', false, 'failed', 1, 'failed', true, 'rule 1'],
      ['R69 tag absent from PaymentIntent', 'succeeded', true, 'failed', 1, 'failed', false, 'rule 4', { ...old, missingTag: true }],
      ['R70 just past retention', 'failed', true, 'failed', 1, null, false, 'rule 5', { ageSeconds: 30 * day + 3600 }],
      ['R71 past 31 days', 'failed', true, 'failed', 1, null, false, 'unproven', { ageSeconds: 31 * day + 3600 }],
      ['R72 Stripe created later', 'failed', true, 'failed', 1, null, false, 'rule 5', { ageSeconds: 31 * day + 30, stripeLater: true }],
      ['R73 old, till read answers 401', 'succeeded', false, 'failed', 1, 'failed', true, 'rule 2', { ...old, reads: ['normal', 401] }],
    ])('%s checks the till refund against its own Stripe record', async (_, status, tagged, d1Status, units, extraStatus, event, outcome, options = {}) => {
      const sale = await sell(2 + units, 400, (2 + units) * 400), id = await issue(sale, 'succeeded')
      const pi = await intent(sale), { refundId } = (await row(id)).medusa_refunds[0]
      const [own] = fakeStripe.refunds()
      expect(fakeStripe.refundKey(own.id)).toBe(refundId)
      await owe(sale, units)
      if (tagged) {
        const d1 = fakeStripe.addDashboardRefund(pi, units * 400, { created: own.created - 3600 })
        const { applyStripe } = require(`${built}/workflows/tally-order-refund/apply-stripe`)
        const applied = await applyStripe(container, d1.id)
        const [recorded] = await db()('refund').where({ id: applied.refundId }).update({ created_at: new Date(d1.created * 1000) }).returning('metadata')
        expect(recorded.metadata.stripe_refund_id).toBe(d1.id)
        if (options.missingTag) await db()('refund').where({ id: applied.refundId }).update({ metadata: { ...recorded.metadata, stripe_refund_id: 're_missing' } })
        fakeStripe.setRefundStatus(d1.id, d1Status)
      } else {
        await refundPaymentWorkflow(container).run({ input: { payment_id: sale.card, amount: 4 * units } })
        const d1 = fakeStripe.refunds()[1]
        const admin = await db()('refund').where({ payment_id: sale.card }).whereNot('id', refundId).first('id', 'metadata')
        expect(admin.metadata?.stripe_refund_id).toBeUndefined()
        await ageRefund(admin.id, d1, 3600)
        fakeStripe.setRefundStatus(d1.id, d1Status)
      }
      expect(await liveLines(sale.orderId)).toHaveLength(0)
      fakeStripe.setRefundStatus(own.id, status)
      const extra = extraStatus && fakeStripe.addDashboardRefund(pi, 400, { status: extraStatus, created: own.created })
      if (!event) {
        fakeStripe.setRefundEvent(own.id, 'missing')
        if (extra && !options.keepExtraEvent) fakeStripe.setRefundEvent(extra.id, 'missing')
      }
      const second = options.secondFailure && fakeStripe.addDashboardRefund(pi, 400, { status: 'failed', created: own.created })
      if (second) fakeStripe.setRefundEvent(second.id, 'missing')
      await sweep()
      await close(sale)
      let createdMs = own.created * 1000
      if (options.stripeLater) {
        const { created_at } = await db()('refund').where({ id: refundId }).first('created_at')
        createdMs = created_at.getTime()
        fakeStripe.setRefundCreated(own.id, Math.floor(createdMs / 1000) + 100)
      }
      const now = options.ageSeconds === undefined ? undefined : new Date(createdMs + options.ageSeconds * 1000)
      if (options.reads) fakeStripe.scriptEventsReads(...options.reads)
      if (outcome === 'rule 1') {
        await refused(sale, id, `Stripe links Medusa refund ${refundId} to Stripe refund ${own.id}, which is ${status}; nothing written`, now)
      } else if (outcome === 'rule 2') {
        await refused(sale, id, `Stripe's record of the refunds could not be read. Run the command again; PaymentIntent ${pi}`, now)
      } else if (outcome === 'rule 3') {
        await refused(sale, id, `Every failed Stripe refund near Medusa refund ${refundId} belongs to another refund: ${extra!.id} (request ${fakeStripe.refundKey(extra!.id)}). Refund ${refundId} may have reached the customer. Check the Stripe Dashboard; PaymentIntent ${pi}`, now)
      } else if (outcome === 'rule 4') {
        await refused(sale, id, `Other tagged Medusa refunds explain ${units * 400} minor units of the difference. Refund ${refundId} may have reached the customer. Check the Stripe Dashboard; PaymentIntent ${pi}`, now)
      } else if (outcome === 'rule 5') {
        await refused(sale, id, `Stripe's record of which refund is Medusa refund ${refundId} could not be read. Stripe keeps it for 30 days. Give the plugin's Stripe key read access to Events and run the command again. If the key already has that access, check the Stripe Dashboard; PaymentIntent ${pi}`, now)
      } else {
        const result = await undo(id, now)
        expect(result).toMatchObject({ refundId, amountMinor: 400 })
        if (outcome === 'proven') expect(result).not.toHaveProperty('unproven')
        else expect(result.unproven).toEqual([second ? second.id : status === 'failed' ? own.id : extra!.id])
        expect(await db()('refund').where({ id: refundId }).first('deleted_at')).toEqual({ deleted_at: expect.any(Date) })
      }
      expect(fakeStripe.refunds().find(refund => refund.id === own.id)?.status).toBe(status)
    })

    // #2278: the reader's payment has the money of an undone card refund again, so the next refund asks the reader for it.
    async function reopen(sale: Sale): Promise<Sale> {
      const sessionId = randomUUID(), registerId = randomUUID()
      expect(await result(command('register.session.open', { sessionId, registerId, openedAt, countedFloatMinor: 100 }))).toMatchObject({ status: 'applied' })
      return { ...sale, sessionId, registerId }
    }
    async function undoneCard(sale: Sale, { quantity = 1, ageSeconds = 0, unitMinor = 400 } = {}) {
      const id = await issue(sale, 'failed', quantity, ageSeconds, unitMinor)
      await sweep()
      await close(sale)
      await undo(id)
      return reopen(sale)
    }
    const stock = async () => Number((await db()('inventory_level').whereNull('deleted_at').sum('stocked_quantity as units').first())!.units)
    async function giveBack(sale: Sale, quantity: number, extraMinor: number, { unitMinor = 400, rounding = 0, destination = 'original_method', shippingMinor = 0 } = {}) {
      const item = refund(sale, quantity, quantity * unitMinor + shippingMinor + extraMinor + rounding, destination, rounding)
      Object.assign(item.payload, { shippingMinor, adjustmentMinor: extraMinor, ...(!quantity && { lines: [] }) })
      const calls = fakeStripe.refunds().length, answer = (await send(item)).results?.[0], stored = await row(item.id)
      const { expected } = await require(`${built}/workflows/tally-register-command/figures`).loadSessionFigures(container, sale.sessionId)
      return { answer: answer?.status, reason: answer?.error?.data?.reason, status: stored?.status, byMethod: stored?.by_method,
        reader: fakeStripe.refunds().slice(calls).map(entry => entry.amount), expected }
    }
    it.each<[string, number, number]>([
      ['U1 two units', 0, 200], ['U2 two units and an extra amount', 200, 400],
    ])('%s after an undone card refund: the reader gives all it has, the drawer the rest', async (_, extraMinor, cash) => {
      expect(await giveBack(await undoneCard(await sell()), 2, extraMinor)).toEqual({ answer: 'applied', status: 'applied',
        byMethod: { external: 600, cash }, reader: [600], expected: { cash: 100 - cash, external: -600 } })
    })
    it('U3 a second card refund fails and is undone too: the third asks the reader for no more than its payment holds', async () => {
      const second = await undoneCard(await sell(), { ageSeconds: 3600 })
      await sweep()
      expect(await giveBack(await undoneCard(second), 1, 400)).toEqual({ answer: 'applied', status: 'applied',
        byMethod: { external: 600, cash: 200 }, reader: [600], expected: { cash: -100, external: -600 } })
    })
    it('U4 a refund whose cash rounding only the reader could carry is refused before the goods and the money move', async () => {
      const sale = await undoneCard(await sell(3, 400, 600, -2))
      expect(await giveBack(sale, 1, 200, { destination: 'cash' })).toMatchObject({ answer: 'applied', byMethod: { cash: 600 } })
      const before = { ...await snapshot(sale), stock: await stock() }
      expect(await giveBack(sale, 1, 0, { rounding: -2 })).toEqual({ answer: 'rejected', reason: 'cash_rounding_unpayable', reader: [], expected: { cash: -500 } })
      expect({ ...await snapshot(sale), stock: await stock() }).toEqual(before)
    })
    it('U5 a sale paid on two readers: the undone money of the first covers a refund the second is too small for', async () => {
      const sale = await undoneCard(await sell(2, 500, 500, 0, false, true, 500), { unitMinor: 500 })
      expect(await giveBack(sale, 1, 200, { unitMinor: 500 })).toEqual({ answer: 'applied', status: 'applied',
        byMethod: { external: 700 }, reader: [500, 200], expected: { cash: 100, external: -700 } })
    })

    // Shipping of 4.76 is added in Medusa Admin after the undoing and isn't paid: an extra amount stays within what the order still owes.
    async function admin(url: string, body: Record<string, unknown> = {}) {
      const response = await api.post(`/admin/${url}`, body, { headers, validateStatus: () => true })
      expect({ url, status: response.status, message: response.data.message }).toEqual({ url, status: 200, message: undefined })
      return response.data
    }
    /** What the order owes the customer. */
    const balance = async (sale: Sale) => -Number((await summary(sale)).pending_difference)
    async function undoneThenShipping() {
      const sale = await undoneCard(await sell(3, 1000, 1500), { unitMinor: 1000 })
      expect(await balance(sale)).toBeCloseTo(10, 6)
      await addShipping(sale)
      expect(await balance(sale)).toBeCloseTo(5.24, 6)
      return sale
    }
    async function addShipping(sale: Sale) {
      await admin('order-edits', { order_id: sale.orderId })
      await admin(`order-edits/${sale.orderId}/shipping-method`, { shipping_option_id: data.berlinShippingOptionId, custom_amount: 4 })
      await admin(`order-edits/${sale.orderId}/confirm`)
    }
    async function payShipping(sale: Sale, amount = 4.76) {
      const { payment_collection: { id } } = await admin('payment-collections', { order_id: sale.orderId, amount })
      await admin(`payment-collections/${id}/mark-as-paid`, { order_id: sale.orderId })
      return id
    }
    const unpaid = "Something added to this order in Medusa Admin isn't paid yet. "
    const limitOnly = `${unpaid}Until it is, the till can pay back at most 5.24 besides returned goods and the sale's own shipping.`
    const atMost = `${limitOnly} Pay that back at the till first. By the till's count another 4.76 of the undone card refund is still open after that. If the customer doesn't have to pay for what was added, a manager can then refund the 4.76 in Medusa Admin, once: open the order and choose Refund in the payment's own menu.`
    const noExtra = `${unpaid}Collect that first. By the till's count 4.76 of the undone card refund is still open, and the till can pay it back then. If the customer doesn't have to pay for what was added, a manager can refund up to 4.76 in Medusa Admin instead, once: open the order and choose Refund in the payment's own menu.`
    const paidBack = `${unpaid}By the till's count the undone card refund has already been paid back, or a refund of it is still waiting. Check the order's refunds in Medusa Admin and at the till before anything is collected or paid.`
    /** The quote and the command both refuse, and nothing changes. */
    async function refusesExtra(sale: Sale, quantity: number, extraMinor: number, message: string) {
      const item = refund(sale, quantity, quantity * 1000 + extraMinor)
      Object.assign(item.payload, { adjustmentMinor: extraMinor, ...(!quantity && { lines: [] }) })
      const state = async () => ({ ...await snapshot(sale), stock: await stock(), creditLines: await liveLines(sale.orderId), reader: fakeStripe.refunds().length })
      const before = await state(), error = { code: 'order_state', message, data: { reason: 'added_not_paid' } }
      const quoted = (await api.post(`/tally/v1/orders/${sale.orderId}/refund-quote`, item.payload, { headers, validateStatus: () => true })).data
      expect(await result(item)).toMatchObject({ status: 'rejected', error })
      expect(quoted).toMatchObject({ ok: false, ...error })
      expect(await state()).toEqual(before)
    }
    it('V1 two units go back in full while the added shipping is unpaid', async () => {
      const sale = await undoneThenShipping()
      expect(await giveBack(sale, 2, 0, { unitMinor: 1000 })).toEqual({ answer: 'applied', status: 'applied',
        byMethod: { external: 1500, cash: 500 }, reader: [1500], expected: { cash: -400, external: -1500 } })
      expect(await balance(sale)).toBeCloseTo(5.24, 6)
      expect(await liveLines(sale.orderId)).toEqual([])
    })
    it('V2 / W1 an amount without goods is limited until shipping is paid, then the till pays the remaining 4.76', async () => {
      const sale = await undoneThenShipping()
      await refusesExtra(sale, 0, 1000, atMost)
      expect(await giveBack(sale, 0, 524)).toEqual({ answer: 'applied', status: 'applied',
        byMethod: { external: 524 }, reader: [524], expected: { cash: 100, external: -524 } })
      expect(await balance(sale)).toBeCloseTo(0, 6)
      expect(await liveLines(sale.orderId)).toEqual([])
      await refusesExtra(sale, 0, 100, noExtra)
      await payShipping(sale)
      expect(await giveBack(sale, 0, 476)).toMatchObject({ answer: 'applied', status: 'applied', byMethod: { external: 476 }, reader: [476] })
      expect(await refundedOnCard(sale)).toBe(10)
      expect(await balance(sale)).toBeCloseTo(0, 6)
    })
    it('V3 a unit with an extra amount above what the order owes is refused, with a smaller one it is paid', async () => {
      const sale = await undoneThenShipping()
      await refusesExtra(sale, 1, 1000, atMost)
      expect(await giveBack(sale, 1, 200, { unitMinor: 1000 })).toMatchObject({ answer: 'applied', status: 'applied', byMethod: { external: 1200 }, reader: [1200] })
      expect(await balance(sale)).toBeCloseTo(3.24, 6)
      expect(await liveLines(sale.orderId)).toEqual([])
    })
    it('V4 once the added shipping is paid in Medusa Admin, the undone money is paid without goods', async () => {
      const sale = await undoneThenShipping()
      await payShipping(sale)
      expect(await giveBack(sale, 0, 1000)).toMatchObject({ answer: 'applied', status: 'applied', byMethod: { external: 1000 }, reader: [1000] })
      expect(await balance(sale)).toBeCloseTo(0, 6)
    })
    it('V5 with nothing added, the undone money is paid without goods', async () => {
      const sale = await undoneCard(await sell(3, 1000, 1500), { unitMinor: 1000 })
      expect(await giveBack(sale, 0, 1000)).toMatchObject({ answer: 'applied', status: 'applied', byMethod: { external: 1000 }, reader: [1000] })
      expect(await balance(sale)).toBeCloseTo(0, 6)
    })
    it("V6 a repayment that isn't in the order's balance yet takes its money off the limit", async () => {
      const sale = await undoneThenShipping()
      expect(await giveBack(sale, 0, 200)).toMatchObject({ answer: 'applied' })
      const { refundId } = (await db()('tally_refund').where({ order_id: sale.orderId }).orderBy('created_at', 'desc').first()).medusa_refunds[0]
      expect(await db()('order_transaction').where({ reference_id: refundId }).update({ deleted_at: db().fn.now() })).toBe(1)
      await db()('order_summary').where({ order_id: sale.orderId }).update({ totals: db().raw(
        `totals || '{"pending_difference": -5.24, "raw_pending_difference": {"value": "-5.24", "precision": 20}}'::jsonb`) })
      await refusesExtra(sale, 0, 400, atMost.replace('5.24', '3.24'))
    })
    it("V7 a repayment that hasn't started takes its money off the limit", async () => {
      const sale = await undoneThenShipping()
      expect(await giveBack(sale, 0, 200)).toMatchObject({ answer: 'applied' })
      const paid = await db()('tally_refund').where({ order_id: sale.orderId }).orderBy('created_at', 'desc').first()
      await db()('tally_refund').insert({ ...paid, id: `tref_${randomUUID()}`, client_refund_id: randomUUID(), command_id: randomUUID(), status: 'needs_admin',
        money_started_at: null, medusa_refund_id: null, lines: JSON.stringify(paid.lines), refunds: JSON.stringify(paid.refunds), by_method: JSON.stringify(paid.by_method),
        medusa_refunds: JSON.stringify([{ ...paid.medusa_refunds[0], startedAt: null, refundId: null }]) })
      await refusesExtra(sale, 0, 200, atMost.replace('5.24', '1.24'))
    })
    async function undoneBesideUncaptured() {
      const sold = await sell(3, 1000, 500, 0, true, true, 1000)
      const second = await db()('tally_terminal_payment').whereNot({ client_payment_id: sold.cardId }).orderBy('created_at', 'desc').first()
      return undoneCard({ ...sold, cardId: second.client_payment_id }, { unitMinor: 1000 })
    }
    it("V8 the sale's own card payment that was never captured isn't taken for something unpaid", async () => {
      const sale = await undoneBesideUncaptured()
      expect(await balance(sale)).toBeCloseTo(10, 6)
      await addShipping(sale)
      await payShipping(sale)
      expect(await giveBack(sale, 0, 1000)).toMatchObject({ answer: 'applied', status: 'applied', byMethod: { external: 1000 }, reader: [1000] })
    })
    it("V9 a card payment that was never captured, once used up by the goods that came back, doesn't hide the unpaid shipping", async () => {
      const sale = await undoneBesideUncaptured()
      expect(await balance(sale)).toBeCloseTo(10, 6)
      await addShipping(sale)
      expect(await balance(sale)).toBeCloseTo(5.24, 6)
      await refusesExtra(sale, 0, 1000, atMost)
      expect(await giveBack(sale, 0, 524)).toMatchObject({ answer: 'applied', byMethod: { external: 524 } })
      expect(await balance(sale)).toBeCloseTo(0, 6)
    })
    it("V10 money kept from an earlier refund doesn't hide the unpaid shipping", async () => {
      let sale = await sell(4, 1000, 1000)
      expect(await giveBack(sale, 1, -500, { unitMinor: 1000, destination: 'cash' })).toMatchObject({ answer: 'applied', byMethod: { cash: 500 } })
      sale = await undoneCard(sale, { unitMinor: 1000 })
      expect(await balance(sale)).toBe(15)
      await addShipping(sale)
      expect(await balance(sale)).toBe(10.24)
      await refusesExtra(sale, 0, 1200, limitOnly.replace('5.24', '10.24'))
      expect(await giveBack(sale, 0, 1024, { destination: 'cash' })).toMatchObject({ answer: 'applied', byMethod: { cash: 1024 } })
    })
    it('V11 the undone money can be paid after the payment for added shipping was refunded in Medusa Admin', async () => {
      const sale = await undoneThenShipping()
      const id = await payShipping(sale)
      const payment = await db()('payment').where({ payment_collection_id: id }).first()
      await refundPaymentWorkflow(container).run({ input: { payment_id: payment.id, amount: 4.76 } })
      expect(await balance(sale)).toBeCloseTo(5.24, 6)
      expect(await giveBack(sale, 0, 1000)).toMatchObject({ answer: 'applied', status: 'applied', reader: [1000] })
    })
    it('V12 paying part of the added shipping raises the limit by that much', async () => {
      const sale = await undoneThenShipping()
      await payShipping(sale, 2)
      expect(await balance(sale)).toBeCloseTo(7.24, 6)
      await refusesExtra(sale, 0, 1000, atMost.replace('5.24', '7.24').replaceAll('4.76', '2.76'))
      expect(await giveBack(sale, 0, 724)).toMatchObject({ answer: 'applied', status: 'applied', reader: [724] })
    })
    it("V13 at the limit the sale's own shipping can still be refunded and leaves the limit at zero", async () => {
      const sale = await undoneCard(await sell(3, 1000, 1500, 0, false, true, 0, 500), { unitMinor: 1000 })
      await addShipping(sale)
      expect(await balance(sale)).toBeCloseTo(5.24, 6)
      expect(await giveBack(sale, 0, 524)).toMatchObject({ answer: 'applied', status: 'applied', reader: [524] })
      expect(await balance(sale)).toBeCloseTo(0, 6)
      await refusesExtra(sale, 0, 100, noExtra)
      expect(await giveBack(sale, 0, 0, { shippingMinor: 500 })).toMatchObject({ answer: 'applied', status: 'applied', reader: [500] })
      expect(await balance(sale)).toBeCloseTo(0, 6)
      await refusesExtra(sale, 0, 476, noExtra)
    })
    it("V14 the sale's own shipping can go back together with an extra amount at the limit", async () => {
      const sale = await undoneCard(await sell(3, 1000, 1500, 0, false, true, 0, 500), { unitMinor: 1000 })
      await addShipping(sale)
      expect(await balance(sale)).toBeCloseTo(5.24, 6)
      expect(await giveBack(sale, 0, 524, { shippingMinor: 500 })).toMatchObject({ answer: 'applied', status: 'applied', reader: [1024] })
    })
    async function refundCardInAdmin(sale: Sale, amount: number) {
      await refundPaymentWorkflow(container).run({ input: { payment_id: sale.card, amount } })
      const { id } = await db()('refund').where({ payment_id: sale.card, amount }).whereNull('deleted_at').orderBy('created_at', 'desc').first()
      await require(`${built}/scripts/tally-refunds`).default({ container, args: ['baseline', sale.orderId, id, 'test reason'] })
    }
    describe('before undo measured', () => {
      const rows: string[] = []
      const note = (name: string, run: (out: unknown[]) => Promise<void>) => it(name, async () => {
        const out: unknown[] = []
        await run(out).catch((cause: Error) => { out.push(`FAILED ${cause.message.replace(/\s+/g, ' ').slice(0, 300)}`) })
        rows.push(`MEASURE ${name} ${JSON.stringify(out)}`)
      })
      const short = (a: Awaited<ReturnType<typeof giveBack>>) => `${a.answer} ${a.reason ?? ''} reader ${a.reader} cash ${JSON.stringify(a.byMethod ?? {})}`
      async function early(out: unknown[], amount: number, { card = 1500, shipping = false, second = 0, after = false } = {}) {
        const sale = await sell(3, 1000, card, 0, false, true, second)
        const id = await issue(sale, 'failed', 1, 0, 1000)
        await sweep()
        if (!after && amount) await refundCardInAdmin(sale, amount)
        out.push(`owes ${await balance(sale)}`)
        await close(sale)
        await undo(id)
        const again = await reopen(sale)
        if (after && amount) await refundCardInAdmin(sale, amount)
        if (shipping) await addShipping(sale)
        out.push(`undone, owes ${await balance(sale)} card ${await refundedOnCard(sale)}`)
        return again
      }
      async function ask(out: unknown[], sale: Sale, quantity: number, extra: number) {
        out.push(`${quantity}u+${extra}: ${short(await giveBack(sale, quantity, extra, { unitMinor: 1000 }))} owes ${await balance(sale)} card ${await refundedOnCard(sale)}`)
      }
      for (const after of [false, true]) for (const shipping of [false, true]) for (const amount of [10, 4.76])
        note(`${after ? 'after' : 'before'} ${amount} ${shipping ? 'shipping' : 'plain'}`, async out => {
          const sale = await early(out, amount, { shipping, after, card: 3000 })
          for (const extra of [1000, 524, 476, 48]) await ask(out, sale, 0, extra)
          await ask(out, sale, 2, 0)
        })
      note('before 10 plain goods first', async out => {
        const sale = await early(out, 10, { card: 3000 })
        await ask(out, sale, 2, 0); await ask(out, sale, 0, 1000); await ask(out, sale, 0, 476)
      })
      note('before 5 two cards', async out => {
        const sale = await early(out, 5, { card: 1500, second: 1500 })
        await ask(out, sale, 0, 1000); await ask(out, sale, 0, 500); await ask(out, sale, 2, 0)
      })
      it('zz figures', () => { throw new Error(rows.join('\n')) })
    })
    it('V15 paying back the rest of the undone money in Medusa Admin leaves no extra amount', async () => {
      const sale = await undoneThenShipping()
      await refundCardInAdmin(sale, 5.24)
      expect(await balance(sale)).toBeCloseTo(0, 6)
      await refusesExtra(sale, 0, 524, noExtra)
    })
    it('W2 after the till and Medusa Admin paid back the undone money, the refusal offers no further refund', async () => {
      const sale = await undoneThenShipping()
      expect(await giveBack(sale, 0, 524)).toMatchObject({ answer: 'applied', status: 'applied', reader: [524] })
      await refundCardInAdmin(sale, 4.76)
      expect(await refundedOnCard(sale)).toBe(10)
      await refusesExtra(sale, 0, 476, paidBack)
    })
    it('W3 the addition was refunded in Medusa Admin first, then the till and Medusa Admin pay back the rest', async () => {
      const sale = await undoneThenShipping()
      await refundCardInAdmin(sale, 4.76)
      await refusesExtra(sale, 0, 524, atMost.replace('5.24', '0.48'))
      expect(await giveBack(sale, 0, 48)).toMatchObject({ answer: 'applied', status: 'applied', reader: [48] })
      await refusesExtra(sale, 0, 100, noExtra)
      await refundCardInAdmin(sale, 4.76)
      await refusesExtra(sale, 0, 100, paidBack)
      expect(await refundedOnCard(sale)).toBe(10)
    })
    it('V16 after a full repayment in Medusa Admin and paid shipping, goodwill is still paid', async () => {
      const sale = await undoneCard(await sell(3, 1000, 1500), { unitMinor: 1000 })
      await refundCardInAdmin(sale, 10)
      await addShipping(sale)
      await payShipping(sale)
      expect(await balance(sale)).toBeCloseTo(0, 6)
      expect(await giveBack(sale, 0, 100)).toMatchObject({ answer: 'applied', status: 'applied', reader: [100] })
    })
    it('V17 goodwill between two undone refunds does not pay back the second one', async () => {
      const first = await undoneCard(await sell(5, 1000, 1500), { unitMinor: 1000, ageSeconds: 3600 })
      expect(await giveBack(first, 0, 2000, { destination: 'cash' })).toMatchObject({ answer: 'applied', status: 'applied', byMethod: { cash: 2000 } })
      const sale = await undoneCard(first, { unitMinor: 1000 })
      await addShipping(sale)
      expect(await balance(sale)).toBeCloseTo(5.24, 6)
      await refusesExtra(sale, 0, 1000, atMost)
    })
    it('V18 an unpaid product also limits the extra amount', async () => {
      const sale = await undoneCard(await sell(3, 1000, 1500), { unitMinor: 1000 })
      await admin('order-edits', { order_id: sale.orderId })
      await admin(`order-edits/${sale.orderId}/items`, { items: [{ variant_id: data.variantB, quantity: 1, unit_price: 4 }] })
      await admin(`order-edits/${sale.orderId}/confirm`)
      expect(await balance(sale)).toBeCloseTo(5.24, 6)
      await refusesExtra(sale, 0, 1000, atMost)
    })
    it("V19 after the sale's own shipping was refunded, the rest of the undone money is still paid", async () => {
      const sale = await undoneCard(await sell(3, 1000, 1500, 0, false, true, 0, 500), { unitMinor: 1000 })
      await addShipping(sale)
      expect(await giveBack(sale, 0, 0, { shippingMinor: 500 })).toMatchObject({ answer: 'applied', status: 'applied', reader: [500] })
      await refusesExtra(sale, 0, 1000, atMost)
      expect(await giveBack(sale, 0, 524)).toMatchObject({ answer: 'applied', status: 'applied', reader: [524] })
    })
    it("V20 an added product that was paid, returned and refunded in Medusa Admin doesn't hide the unpaid shipping", async () => {
      const sale = await undoneCard(await sell(3, 1000, 1500), { unitMinor: 1000 })
      await admin('order-edits', { order_id: sale.orderId })
      await admin(`order-edits/${sale.orderId}/items`, { items: [{ variant_id: data.variantB, quantity: 1, unit_price: 4 }] })
      await admin(`order-edits/${sale.orderId}/confirm`)
      const payment = await db()('payment').where({ payment_collection_id: await payShipping(sale) }).first()
      const { data: { order } } = await api.get(`/admin/orders/${sale.orderId}?fields=id,*items`, { headers })
      const items = { items: [{ id: order.items.find((item: { id: string }) => item.id !== sale.lineId).id, quantity: 1 }] }
      await admin(`orders/${sale.orderId}/fulfillments`, { location_id: data.berlinId, shipping_option_id: data.berlinShippingOptionId, ...items })
      const { return: { id } } = await admin('returns', { order_id: sale.orderId, location_id: data.berlinId })
      await admin(`returns/${id}/request-items`, items)
      await admin(`returns/${id}/request`)
      await admin(`returns/${id}/receive`)
      await admin(`returns/${id}/receive-items`, items)
      await admin(`returns/${id}/receive/confirm`)
      await refundPaymentWorkflow(container).run({ input: { payment_id: payment.id, amount: 4.76 } })
      expect(await balance(sale)).toBeCloseTo(10, 6)
      await addShipping(sale)
      expect(await balance(sale)).toBeCloseTo(5.24, 6)
      await refusesExtra(sale, 0, 1000, atMost)
    })
    async function returnInAdmin(sale: Sale) {
      const { return: { id } } = await admin('returns', { order_id: sale.orderId, location_id: data.berlinId })
      const items = { items: [{ id: sale.lineId, quantity: 1 }] }
      await admin(`returns/${id}/request-items`, items)
      await admin(`returns/${id}/request`)
      await admin(`returns/${id}/receive`)
      await admin(`returns/${id}/receive-items`, items)
      await admin(`returns/${id}/receive/confirm`)
    }
    it("V21 a refund made in Medusa Admin for a returned unit counts as paid back, so after the sale's own shipping was refunded the limit is 0.24", async () => {
      const sale = await undoneCard(await sell(3, 1000, 1500, 0, false, true, 0, 500), { unitMinor: 1000 })
      await addShipping(sale)
      await returnInAdmin(sale)
      await refundCardInAdmin(sale, 10)
      expect(await balance(sale)).toBeCloseTo(5.24, 6)
      expect(await giveBack(sale, 0, 0, { shippingMinor: 500 })).toMatchObject({ answer: 'applied', status: 'applied', reader: [500] })
      expect(await balance(sale)).toBeCloseTo(0.24, 6)
      await refusesExtra(sale, 0, 524, limitOnly.replace('5.24', '0.24'))
      expect(await giveBack(sale, 0, 24)).toMatchObject({ answer: 'applied', status: 'applied' })
      expect(await balance(sale)).toBeCloseTo(0, 6)
    })
    it('V22 a unit with an extra amount is refused when nothing extra is left to pay, and the unit alone is paid', async () => {
      const sale = await undoneThenShipping()
      expect(await giveBack(sale, 0, 524)).toMatchObject({ answer: 'applied' })
      await refusesExtra(sale, 1, 100, noExtra)
      expect(await giveBack(sale, 1, 0, { unitMinor: 1000 })).toMatchObject({ answer: 'applied', status: 'applied' })
    })
  },
})
