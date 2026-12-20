import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { beginOrderEditOrderWorkflow, confirmOrderEditRequestWorkflow, orderEditAddNewItemWorkflow, refundPaymentWorkflow, requestOrderEditRequestWorkflow } from '@medusajs/core-flows'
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

    async function sell(quantity = 3, unitPriceMinor = 400, cardMinor = 1200, rounding = 0, failCapture = false, pricesIncludeTax = true) {
      const sessionId = randomUUID(), registerId = randomUUID(), clientLineId = randomUUID(), cashId = randomUUID(), cardId = randomUUID()
      expect(await result(command('register.session.open', { sessionId, registerId, openedAt, countedFloatMinor: 100 }))).toMatchObject({ status: 'applied' })
      const lineMinor = quantity * unitPriceMinor, exact = pricesIncludeTax ? lineMinor : Math.round(lineMinor * 1.19)
      const totalMinor = exact + rounding, subtotalMinor = pricesIncludeTax ? Math.round(exact / 1.19) : lineMinor, taxMinor = exact - subtotalMinor
      const payments: Record<string, unknown>[] = []
      if (cardMinor) {
        const { data: collect } = await api.post('/tally/v1/terminal/collect', { clientPaymentId: cardId, amountMinor: cardMinor, currency: 'eur', readerId: 'tmr_A' }, { headers })
        expect(collect).toMatchObject({ ok: true, state: 'pending' })
        fakeStripe.present('tmr_A', '4242424242424242')
        const query = new URLSearchParams({ clientPaymentId: cardId, paymentIntentId: collect.paymentIntentId })
        expect((await api.get(`/tally/v1/terminal/status?${query}`, { headers })).data).toMatchObject({ ok: true, state: 'authorized' })
        payments.push({ clientPaymentId: cardId, method: 'external', amountMinor: cardMinor, reference: collect.paymentIntentId })
      }
      if (totalMinor > cardMinor) payments.push({ clientPaymentId: cashId, method: 'cash', amountMinor: totalMinor - cardMinor })
      if (rounding) await container.resolve(Modules.REGION).updateRegions(data.regionId, { metadata: { tally_cash_rounding_increment: '0.05' } })
      if (failCapture) fakeStripe.failNextCapture({ kind: 'refused', intentStatus: 'canceled' })
      const sale = await result(command('order.create', { clientOrderId: randomUUID(), createdAt: openedAt, currency: 'EUR', pricesIncludeTax, sessionId,
        lines: [{ clientLineId, variantId: data.variantA, quantity, unitPriceMinor }], subtotalMinor, taxMinor, totalMinor, payments,
        ...(rounding && { cashRoundings: [{ paymentId: cashId, minor: rounding }] }), display: { currency: 'EUR', exponent: 2, taxInclusive: pricesIncludeTax,
          subtotalMinor: lineMinor, discountMinor: 0, taxMinor, totalMinor, orderDiscountMinor: 0, lines: [{ clientLineId, amountMinor: lineMinor, discounts: [] }] },
        taxByRate: [{ ratePpm: 190000, code: 'VAT', netMinor: subtotalMinor, taxMinor, grossMinor: exact }] }, 3))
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
    async function issue(sale: Sale, status: string, quantity = 1) {
      const item = refund(sale, quantity, quantity * 400)
      expect(await result(item)).toMatchObject({ status: 'applied' })
      const paymentIntent = await intent(sale), refunds = fakeStripe.refunds().filter(entry => entry.payment_intent === paymentIntent)
      expect(refunds[refunds.length - 1].status).toBe('succeeded')
      fakeStripe.setRefundStatus(refunds[refunds.length - 1].id, status)
      return item.id
    }
    const sweep = () => require(`${built}/modules/tally-terminal/refund-reconcile`).reconcileTerminalRefunds(container, settled())
    async function close(sale: Sale) {
      const closureId = randomUUID(), { sessionId, registerId } = sale, counted = { cash: 100, external: 1200 }
      const closedAt = '2026-01-01T18:00:00.000Z'
      expect(await result(command('register.session.transition', { sessionId, status: 'closed', at: closedAt, counted }))).toMatchObject({ status: 'applied' })
      expect(await result(command('register.closure.submit', { closureId, sessionId, registerId, number: 1, openedAt, closedAt, counted,
        tillExpected: counted, periodSalesTotalMinor: 1200, periodRefundsTotalMinor: 0, perpetualSalesTotalMinor: 1200,
        perpetualRefundsTotalMinor: 0, unsyncedCount: 0, unsyncedTotalMinor: 0, softwareVersion: '1.0', orderIds: [sale.orderId], movementIds: [] }))).toMatchObject({ status: 'applied' })
      return closureId
    }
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
        credits: await db()('order_credit_line').where(order).orderBy('id'),
        tally: await db()('tally_refund').where(order).orderBy('id'),
        commands: await db()('tally_command').whereIn('id', db()('tally_refund').where(order).select('command_id')).orderBy('id'),
        closures: await db()('tally_register_closure').where(session).orderBy('id'),
        corrections: await db()('tally_register_closure_correction').whereIn('closure_id', db()('tally_register_closure').where(session).select('id')).orderBy('sequence'),
        metadata: (await db()('order').where({ id: sale.orderId }).first('metadata')).metadata,
      }
    }
    const apply = (id: string, now?: Date) => require(`${built}/workflows/tally-order-refund/apply-stripe`).applyStripe(container, id, now)
    async function owe(sale: Sale, units: number) {
      const { beginReturn, requestReturn, receiveStep } = require(`${built}/workflows/tally-order-refund/workflow`)
      const returnId = await beginReturn(container, { orderId: sale.orderId, locationId: data.berlinId, note: 'Return without refund', refundRowId: randomUUID() })
      const lines = [{ orderLineId: sale.lineId, quantity: units, restock: true }]
      await requestReturn(container, { returnId, lines })
      await receiveStep(container, { returnId, lines })
      expect(Number((await summary(sale)).pending_difference)).toBe(-4 * units)
    }
    async function dashboard(sale: Sale, amount = 400, options: { status?: string; currency?: string; created?: number } = {}) {
      return fakeStripe.addDashboardRefund(await intent(sale), amount, options).id
    }
    async function flagged() {
      const sale = await sell()
      await owe(sale, 1)
      const id = await dashboard(sale)
      await sweep()
      await close(sale)
      return { sale, id }
    }
    async function refused(sale: Sale, id: string, message: string | RegExp) {
      const before = await snapshot(sale), calls = fakeStripe.counters.refunds
      await expect(apply(id)).rejects.toThrow(typeof message === 'string' ? `${message}; nothing written` : message)
      expect(await snapshot(sale)).toEqual(before)
      expect(fakeStripe.counters.refunds).toBe(calls)
    }
    async function applied(sale: Sale, id: string) {
      const before = await snapshot(sale), prior = await summary(sale), amount = await refunded(sale)
      const { version } = await container.resolve(Modules.ORDER).retrieveOrder(sale.orderId)
      const calls = fakeStripe.counters.refunds, now = new Date(), at = now.toISOString()
      const outcome = await apply(id, now), { refundId } = outcome
      expect(outcome).toEqual({ orderId: sale.orderId, paymentId: sale.card, amountMinor: 400, currencyCode: 'eur', refundId: expect.stringMatching(/^ref_/) })
      expect(fakeStripe.counters.refunds).toBe(calls)
      const after = await snapshot(sale), reason = `Stripe refund ${id} applied by tally-refunds`
      expect(after.refunds).toHaveLength(1)
      expect(after.refunds[0]).toMatchObject({ id: refundId, payment_id: sale.card, raw_amount: { value: '4', precision: 20 }, note: reason,
        created_by: null, refund_reason_id: null, deleted_at: null, metadata: { stripe_refund_id: id, source: 'stripe_dashboard' } })
      expect(after.refunds[0].amount).toBe('4')
      expect(await refunded(sale)).toBe(amount + 4)
      expect(after.collection.raw_refunded_amount.value).toBe(String(amount + 4))
      expect(after.collection.raw_refunded_amount.precision).toBe(20)
      const added = after.transactions.filter(part => !before.transactions.some(previous => previous.id === part.id))
      expect(added).toHaveLength(1)
      expect(added[0]).toMatchObject({ id: expect.stringMatching(/^ordtrx_/), order_id: sale.orderId, version, currency_code: 'eur',
        reference: 'refund', reference_id: refundId, deleted_at: null, raw_amount: { value: '-4', precision: 20 } })
      expect(added[0].amount).toBe('-4')
      const expected = { ...prior }
      for (const [key, delta] of Object.entries({ refunded_total: 4, transaction_total: -4, pending_difference: 4 })) {
        expected[key] = Number(prior[key]) + delta
        if (`raw_${key}` in expected) expected[`raw_${key}`] = { value: String(expected[key]), precision: 20 }
      }
      expect(await summary(sale)).toEqual(expected)
      expect(before.metadata.tally_refund_mismatches).toEqual([expect.objectContaining({ paymentId: sale.card, kind: 'stripe_more' })])
      expect(after.metadata).toEqual({ ...before.metadata, tally_refund_baselines: [...(before.metadata.tally_refund_baselines ?? []),
        { refundId, amountMinor: 400, at, reason, stripeRefundId: id }], tally_refund_mismatches: [{ ...before.metadata.tally_refund_mismatches[0], resolved: 'apply_stripe', resolvedAt: at }] })
      expect(after.tally).toEqual(before.tally)
      expect(after.credits).toEqual([])
      expect(after.closures).toEqual(before.closures)
      expect(after.corrections).toEqual(before.corrections)
      return refundId
    }

    it('S1 records the owed dashboard refund and resolves the sweep note', async () => {
      const { sale, id } = await flagged()
      await applied(sale, id)
    })
    it('S2 refuses the same Stripe refund twice', async () => {
      const { sale, id } = await flagged(), refundId = await applied(sale, id)
      await refused(sale, id, `Stripe refund ${id} is already applied as ${refundId}`)
    })
    it.each(['pending', 'requires_action'])('S3 refuses a still %s refund', async status => {
      const sale = await sell(), id = await dashboard(sale, 400, { status })
      await refused(sale, id, `Stripe refund ${id} is still ${status}; run tally-refunds apply-stripe ${id} again after it succeeds`)
    })
    it.each(['failed', 'canceled'])('S4 refuses a %s refund', async status => {
      const sale = await sell(), id = await dashboard(sale, 400, { status })
      await refused(sale, id, `Stripe refund ${id} is ${status}, not succeeded`)
    })
    it.each(['retrieve', 'list'])('S5 refuses when Stripe cannot %s refunds', async read => {
      const sale = await sell(), id = await dashboard(sale), pi = await intent(sale)
      fakeStripe.failNext(read === 'retrieve' ? `/v1/refunds/${id}` : '/v1/refunds', 'network')
      await refused(sale, id, `Stripe could not be read for ${read === 'retrieve' ? `refund ${id}` : `PaymentIntent ${pi}`}`)
    })
    it('S6 refuses when existing Medusa refunds plus X exceed Stripe counted', async () => {
      const sale = await sell()
      await issue(sale, 'failed')
      await owe(sale, 1)
      const id = await dashboard(sale)
      await refused(sale, id, `Stripe refund ${id} of 400 does not fit: Medusa refunded 400, Stripe counted 400, captured 1200`)
    })
    it('S7 refuses the second refund exceeding captured even though Stripe counted both', async () => {
      const sale = await sell()
      await owe(sale, 3)
      const first = await dashboard(sale, 1000), second = await dashboard(sale, 1000)
      await expect(apply(first)).resolves.toMatchObject({ amountMinor: 1000, orderId: sale.orderId })
      await refused(sale, second, `Stripe refund ${second} of 1000 does not fit: Medusa refunded 1000, Stripe counted 2000, captured 1200`)
    })
    it('S8 refuses a currency mismatch', async () => {
      const sale = await sell(), id = await dashboard(sale, 400, { currency: 'usd' })
      await refused(sale, id, `Stripe refund ${id} is in usd, payment ${sale.card} in eur`)
    })
    it('S9 refuses an intent without a recorded terminal row', async () => {
      const sale = await sell(), id = await dashboard(sale), pi = await intent(sale)
      await db()('tally_terminal_payment').where({ payment_intent_id: pi }).update({ deleted_at: db().fn.now() })
      await refused(sale, id, `PaymentIntent ${pi} is not a recorded till card payment`)
    })
    it('S10 refuses a busy order', async () => {
      const sale = await sell(), id = await dashboard(sale)
      await db().transaction(async holder => {
        await holder.raw("select pg_advisory_xact_lock(hashtext('tally_refund'), hashtext(?))", [sale.orderId])
        await refused(sale, id, `Order ${sale.orderId} is busy with another refund; try again`)
      })
    })
    it('S11 rolls back every write on a final order update failure and permits a retry', async () => {
      const { sale, id } = await flagged()
      try {
        await db().raw(`create function refuse_test_order_update() returns trigger language plpgsql as $$
          begin raise exception 'test order update rejected'; end; $$`)
        await db().raw('create trigger reject_order_update before update on "order" for each row execute function refuse_test_order_update()')
        await refused(sale, id, /test order update rejected/)
      } finally {
        await db().raw('drop trigger if exists reject_order_update on "order"')
        await db().raw('drop function if exists refuse_test_order_update()')
      }
      await applied(sale, id)
    })
    it('S12 matches the Medusa workflow on a twin returned sale', async () => {
      const dashboardSale = await sell(), workflowSale = await sell()
      await owe(dashboardSale, 1)
      await owe(workflowSale, 1)
      const twins = [dashboardSale, workflowSale], before = await Promise.all(twins.map(snapshot))
      await refundPaymentWorkflow(container).run({ input: { payment_id: workflowSale.card, amount: 4 } })
      await apply(await dashboard(dashboardSale))
      expect(await refunded(dashboardSale)).toBe(await refunded(workflowSale))
      expect(await summary(dashboardSale)).toEqual(await summary(workflowSale))
      const after = await Promise.all(twins.map(snapshot))
      expect(after[0].collection.completed_at).toEqual(before[0].collection.completed_at)
      const rows = after.map((state, index) => {
        expect(state.credits).toEqual([])
        const refunds = state.refunds.filter(row => !before[index].refunds.some(previous => previous.id === row.id))
        const transactions = state.transactions.filter(row => !before[index].transactions.some(previous => previous.id === row.id))
        expect(refunds).toHaveLength(1)
        expect(transactions).toHaveLength(1)
        const { amount, raw_amount } = refunds[0]
        const { id, order_id, reference_id, created_at, updated_at, ...transaction } = transactions[0]
        const { id: collectionId, created_at: createdAt, updated_at: updatedAt, completed_at, ...collectionRow } = state.collection
        expect(completed_at).not.toBeNull()
        return { refund: { amount, raw_amount }, transaction, collection: collectionRow }
      })
      expect(rows[0]).toEqual(rows[1])
    })
    it('S13 counts the new baseline and the sweep adds one settling entry', async () => {
      const { sale, id } = await flagged()
      await applied(sale, id)
      const { recordedRefundsMinor } = require(`${built}/workflows/tally-order-refund/execute`)
      expect(await recordedRefundsMinor(db(), { id: sale.orderId, decimals: 2 }, sale.card)).toBe(400)
      const before = await snapshot(sale)
      await sweep()
      const settled = (await snapshot(sale)).metadata
      const entries = before.metadata.tally_refund_mismatches
      expect(settled).toEqual({
        ...before.metadata,
        tally_refund_mismatches: [...entries, {
          paymentId: sale.card, stripeMinor: 400, medusaMinor: 400,
          paymentIntentId: entries[entries.length - 1].paymentIntentId, kind: 'match', at: expect.any(String),
        }],
      })
      await sweep()
      expect((await snapshot(sale)).metadata).toEqual(settled)
    })
    const credits = (sale: Sale) => db()('order_credit_line').where({ order_id: sale.orderId }).whereNull('deleted_at')
      .where('version', db()('order').where({ id: sale.orderId }).select('version'))
    const marker = async (refundId: string) => (await db()('refund').where({ id: refundId }).whereNull('deleted_at').first('metadata')).metadata.tally_credit_line
    it.each([[0, 6], [1, 2]])('S14 matches Medusa credit after returning %i units', async (units, credit) => {
      const sale = await sell(), twin = await sell()
      if (units) { await owe(sale, units); await owe(twin, units) }
      await refundPaymentWorkflow(container).run({ input: { payment_id: twin.card, amount: 6 } })
      const outcome = await apply(await dashboard(sale, 600)), ours = await credits(sale), theirs = await credits(twin)
      expect(theirs).toHaveLength(1)
      expect(ours).toMatchObject([{ reference: 'refund', reference_id: outcome.refundId, amount: theirs[0].amount }])
      expect(Number(ours[0].amount)).toBe(credit)
      expect(outcome.creditLine).toEqual({ id: ours[0].id, amountMinor: credit * 100 })
      expect(await marker(outcome.refundId)).toEqual({ status: 'done', amount: String(credit), creditLineId: ours[0].id })
      expect(await summary(sale)).toEqual(await summary(twin))
      expect(await refunded(sale)).toBe(await refunded(twin))
    })
    it('S15 preserves summary figures across Medusa order recalculation', async () => {
      const { sale, id } = await flagged(), orders = container.resolve(Modules.ORDER)
      await applied(sale, id)
      const figures = { paid_total: 12, refunded_total: 4, transaction_total: 8, pending_difference: 0, current_order_total: 8, credit_line_total: 0 }
      expect(await summary(sale)).toMatchObject(figures)
      const { version } = await orders.retrieveOrder(sale.orderId)
      const change = await orders.createOrderChange({ order_id: sale.orderId, change_type: 'update_order' })
      await orders.addOrderAction({ order_change_id: change.id, action: 'UPDATE_ORDER_PROPERTIES' })
      await orders.confirmOrderChange(change.id)
      expect((await orders.retrieveOrder(sale.orderId)).version).toBe(version + 1)
      expect(await summary(sale)).toMatchObject(figures)
    })
    it("S16 leaves the cash collection's refund alone on a card-plus-cash sale", async () => {
      const sale = await sell(3, 400, 800)
      await owe(sale, 1)
      await refundPaymentWorkflow(container).run({ input: { payment_id: sale.system, amount: 4 } })
      await owe(sale, 1)
      const id = await dashboard(sale, 400)
      const cardId = await collection(sale)
      const { payment_collection_id: cashId } = await db()('payment').where({ id: sale.system }).first('payment_collection_id')
      expect(cardId).not.toBe(cashId)
      const before = await db()('payment_collection').where({ id: cashId }).first('raw_refunded_amount', 'refunded_amount')
      await apply(id)
      const card = await db()('payment_collection').where({ id: cardId }).first()
      expect(card.raw_refunded_amount).toEqual({ value: '4', precision: 20 })
      expect(Number(card.refunded_amount)).toBe(4)
      const after = await db()('payment_collection').where({ id: cashId }).first('raw_refunded_amount', 'refunded_amount')
      expect(after.raw_refunded_amount.value).toBe(before.raw_refunded_amount.value)
      expect(after.refunded_amount).toBe(before.refunded_amount)
      expect(Number(after.raw_refunded_amount.value)).toBe(4)
      expect(Number(after.refunded_amount)).toBe(4)
    })
    it('S17 refuses a terminal payment pointing to another order', async () => {
      const sale = await sell(), other = await sell(), id = await dashboard(sale)
      await db()('tally_terminal_payment').where({ client_payment_id: sale.cardId }).update({ order_id: other.orderId })
      await refused(sale, id, `Payment ${sale.card} is not on order ${other.orderId}`)
    })
    it('S18 refuses an intent recorded against two orders', async () => {
      const sale = await sell(), other = await sell(), id = await dashboard(sale), pi = await intent(sale)
      const terminal = await db()('tally_terminal_payment').where({ client_payment_id: sale.cardId }).first()
      await db()('tally_terminal_payment').insert({ ...terminal, id: randomUUID(), client_payment_id: randomUUID(), order_id: other.orderId })
      await refused(sale, id, `PaymentIntent ${pi} has more than one recorded till payment`)
    })
    it('S19 refuses the till refund\'s own Stripe id and applies the Dashboard one once', async () => {
      const sale = await sell()
      expect(await result(refund(sale, 1, 400))).toMatchObject({ status: 'applied' })
      const dashboardId = await dashboard(sale, 400, { created: Math.floor(Date.now() / 1000) + 600 })
      const pi = await intent(sale), other = fakeStripe.refunds().filter(entry => entry.payment_intent === pi && entry.id !== dashboardId)
      expect(other).toHaveLength(1)
      const tillId = other[0].id
      await owe(sale, 1)
      const live = db()('refund').where({ payment_id: sale.card }).whereNull('deleted_at')
      const before = await live.clone().select('id')
      expect(before).toHaveLength(1)
      await refused(sale, tillId, `Stripe refund ${tillId} of 400 is within -60 s/+120 s of Medusa refund ${before[0].id} of the same amount and may be its own Stripe refund; this command cannot tell them apart. It needs a manual correction; see the operator docs`)
      const outcome = await apply(dashboardId)
      expect(outcome).toEqual({ orderId: sale.orderId, paymentId: sale.card, amountMinor: 400, currencyCode: 'eur', refundId: expect.stringMatching(/^ref_/) })
      const after = await live.select('id', 'metadata')
      expect(after).toHaveLength(2)
      expect(after.filter(row => row.metadata?.stripe_refund_id === dashboardId).map(row => row.id)).toEqual([outcome.refundId])
      expect(await refunded(sale)).toBe(8)
      await refused(sale, dashboardId, `Stripe refund ${dashboardId} is already applied as ${outcome.refundId}`)
    })
    it('S20 refuses when every Stripe refund of the amount is already accounted for', async () => {
      const sale = await sell()
      expect(await result(refund(sale, 1, 400))).toMatchObject({ status: 'applied' })
      const pi = await intent(sale), till = fakeStripe.refunds().filter(entry => entry.payment_intent === pi)
      expect(till).toHaveLength(1)
      const tillId = till[0].id, now = Math.floor(Date.now() / 1000)
      fakeStripe.setRefundCreated(tillId, now + 600)
      await dashboard(sale, 200, { created: now + 1200 })
      await dashboard(sale, 200, { created: now + 1800 })
      await owe(sale, 1)
      await refused(sale, tillId, `Stripe shows 1 refunds of 400 on PaymentIntent ${pi} not applied by this command, Medusa records 1; Stripe refund ${tillId} may be one Medusa already recorded. It needs a manual correction; see the operator docs`)
    })
    it('S21 does not count a failed Dashboard attempt as an unrecorded refund', async () => {
      const sale = await sell()
      expect(await result(refund(sale, 1, 400))).toMatchObject({ status: 'applied' })
      const pi = await intent(sale), till = fakeStripe.refunds().filter(entry => entry.payment_intent === pi)
      expect(till).toHaveLength(1)
      const tillId = till[0].id, now = Math.floor(Date.now() / 1000)
      fakeStripe.setRefundCreated(tillId, now + 600)
      await dashboard(sale, 500, { created: now + 1200 })
      await dashboard(sale, 400, { status: 'failed', created: now + 1800 })
      await owe(sale, 1)
      await refused(sale, tillId, `Stripe shows 1 refunds of 400 on PaymentIntent ${pi} not applied by this command, Medusa records 1; Stripe refund ${tillId} may be one Medusa already recorded. It needs a manual correction; see the operator docs`)
    })
    it('S22 applies a second Dashboard refund of the same amount after the first', async () => {
      const sale = await sell()
      await owe(sale, 2)
      const now = Math.floor(Date.now() / 1000)
      const first = await dashboard(sale, 400, { created: now + 600 }), second = await dashboard(sale, 400, { created: now + 1200 })
      await expect(apply(first)).resolves.toMatchObject({ amountMinor: 400 })
      await expect(apply(second)).resolves.toMatchObject({ amountMinor: 400 })
      const live = await db()('refund').where({ payment_id: sale.card }).whereNull('deleted_at').select('metadata')
      expect(live.map(row => row.metadata?.stripe_refund_id).sort()).toEqual([first, second].sort())
      expect(await refunded(sale)).toBe(8)
    })
    const blocked = (sale: Sale, id: string) => `Order ${sale.orderId} has a credit line pending from Stripe refund ${id}; run tally-refunds apply-stripe ${id} again first`
    async function withPending(sale: Sale, id: string, afterLine: boolean, check: () => Promise<void>) {
      // Fail at the first write to order_change; raising during confirmation hangs the workflow.
      const table = afterLine ? 'refund' : 'order_change', event = afterLine ? 'update' : 'insert'
      const when = afterLine ? "when (new.metadata->'tally_credit_line'->>'status' = 'done')" : ''
      try {
        await db().raw(`create function reject_settle() returns trigger language plpgsql as $$ begin raise exception 'test settle rejected'; end; $$`)
        await db().raw(`create trigger reject_settle before ${event} on ${table} for each row ${when} execute function reject_settle()`)
        await expect(apply(id)).rejects.toThrow(new RegExp(`^applied; credit line pending, run again: tally-refunds apply-stripe ${id}`))
        const rows = await db()('refund').where({ payment_id: sale.card }).whereNull('deleted_at').whereRaw("metadata->>'stripe_refund_id' = ?", [id])
        expect(rows).toMatchObject([{ metadata: { tally_credit_line: { status: 'pending', amount: '6' } } }])
        expect(await credits(sale)).toHaveLength(afterLine ? 1 : 0)
        await check()
      } finally {
        await db().raw(`drop trigger if exists reject_settle on ${table}`)
        await db().raw('drop function if exists reject_settle()')
      }
    }
    it('S23 resumes a failed credit workflow and refuses another refund while pending', async () => {
      const sale = await sell(), id = await dashboard(sale, 600)
      await withPending(sale, id, false, async () => {
        await expect(apply(id)).rejects.toThrow('test settle rejected')
        await refused(sale, await dashboard(sale, 200), blocked(sale, id))
      })
      const outcome = await apply(id)
      expect(outcome.creditLine.amountMinor).toBe(600)
      expect(await credits(sale)).toMatchObject([{ id: outcome.creditLine.id }])
      await refused(sale, id, `Stripe refund ${id} is already applied as ${outcome.refundId}`)
    })
    it('S24 confirms the existing line after the done update fails', async () => {
      const sale = await sell(), id = await dashboard(sale, 600)
      let creditLineId: string
      await withPending(sale, id, true, async () => { creditLineId = (await credits(sale))[0].id })
      fakeStripe.setRefundStatus(id, 'failed')
      const outcome = await apply(id)
      expect(outcome.creditLine).toEqual({ id: creditLineId!, amountMinor: 600 })
      expect(await credits(sale)).toMatchObject([{ id: creditLineId! }])
      expect(await marker(outcome.refundId)).toEqual({ status: 'done', amount: '6', creditLineId: creditLineId! })
    })
    it('S25 refuses credit on a not fully paid order', async () => {
      const sale = await sell(), input = { order_id: sale.orderId }
      await beginOrderEditOrderWorkflow(container).run({ input })
      await orderEditAddNewItemWorkflow(container).run({ input: { ...input, items: [{ variant_id: data.variantA, quantity: 1 }] } })
      await confirmOrderEditRequestWorkflow(container).run({ input })
      const pending = Number((await summary(sale)).pending_difference)
      expect(pending).toBeGreaterThan(0)
      await refused(sale, await dashboard(sale, 600), `Order ${sale.orderId} is not fully paid (pending difference ${pending}); apply-stripe adds a credit line only on a fully paid order. It needs a manual correction; see the operator docs`)
    })
    it('S26 refuses credit on a canceled order', async () => {
      const sale = await sell()
      await db()('order').where({ id: sale.orderId }).update({ status: 'canceled' })
      await refused(sale, await dashboard(sale, 600), `Order ${sale.orderId} is canceled; apply-stripe cannot add a credit line to it. It needs a manual correction; see the operator docs`)
    })
    it('S27 blocks refund-failed while a Dashboard credit is pending', async () => {
      const sale = await sell(), commandId = await issue(sale, 'succeeded'), till = fakeStripe.refunds()[0], id = await dashboard(sale, 600)
      await withPending(sale, id, false, async () => {
        fakeStripe.setRefundStatus(till.id, 'failed')
        await sweep(); await close(sale)
        const before = await snapshot(sale), { refundFailed } = require(`${built}/workflows/tally-order-refund/refund-failed`)
        await expect(refundFailed(container, commandId)).rejects.toThrow(`${blocked(sale, id)}; nothing written`)
        expect(await snapshot(sale)).toEqual(before)
      })
    })
    it('S28 confirms a long-decimal credit line in minor units', async () => {
      const sale = await sell(), pending = '-8.40336134453781512605'
      const { version } = await db()('order').where({ id: sale.orderId }).first('version')
      const current = db()('order_summary').where({ order_id: sale.orderId, version }).whereNull('deleted_at')
      const { totals } = await current.clone().first('totals')
      await current.update({ totals: { ...totals, pending_difference: Number(pending), raw_pending_difference: { value: pending, precision: 20 } } })
      const outcome = await apply(await dashboard(sale, 1000)), lines = await credits(sale)
      expect(lines).toHaveLength(1)
      expect(await marker(outcome.refundId)).toEqual({ status: 'done', amount: '1.596638655462184874', creditLineId: lines[0].id })
      expect(String(lines[0].amount)).not.toBe('1.596638655462184874')
      expect(outcome.creditLine).toEqual({ id: lines[0].id, amountMinor: 160 })
    })
    it('S29 confirms the current version of a pending credit after an order edit', async () => {
      const sale = await sell(), id = await dashboard(sale, 600), input = { order_id: sale.orderId }
      await withPending(sale, id, true, async () => {
        const [before] = await credits(sale)
        await beginOrderEditOrderWorkflow(container).run({ input })
        await orderEditAddNewItemWorkflow(container).run({ input: { ...input, items: [{ variant_id: data.variantA, quantity: 1 }] } })
        await confirmOrderEditRequestWorkflow(container).run({ input })
        expect((await credits(sale))[0].version).toBeGreaterThan(before.version)
      })
      const outcome = await apply(id), lines = await credits(sale)
      expect(lines).toMatchObject([{ id: outcome.creditLine.id }])
      expect(await marker(outcome.refundId)).toEqual({ status: 'done', amount: '6', creditLineId: lines[0].id })
    })
    it.each(['pending', 'requested'])('S30 refuses credit while an order edit is in progress (%s)', async status => {
      const sale = await sell(), input = { order_id: sale.orderId }
      const { result: change } = await beginOrderEditOrderWorkflow(container).run({ input })
      if (status === 'requested') {
        await orderEditAddNewItemWorkflow(container).run({ input: { ...input, items: [{ variant_id: data.variantA, quantity: 1 }] } })
        await requestOrderEditRequestWorkflow(container).run({ input })
        expect(await db()('order_change').where({ ...input, id: change.id }).whereNull('deleted_at').first('status')).toEqual({ status: 'requested' })
      }
      const id = await dashboard(sale, 600)
      await refused(sale, id, `Order ${sale.orderId} has an order change in progress; finish or cancel it, then run tally-refunds apply-stripe ${id} again`)
    })
    it('S31 refuses a missing refund row without adding a credit line', async () => {
      const sale = await sell()
      const { settleCreditLine } = require(`${built}/workflows/tally-order-refund/apply-stripe`)
      const { currency_code } = await db()('order').where({ id: sale.orderId }).first('currency_code')
      await expect(settleCreditLine(container, sale.orderId, 'refund_missing', currency_code)).rejects.toThrow(new Error('Refund refund_missing has no tally_credit_line marker'))
      expect(await credits(sale)).toEqual([])
    })
    it('S32 finds a pending credit after its payment collection link is soft-deleted', async () => {
      const sale = await sell(), id = await dashboard(sale, 600)
      await withPending(sale, id, false, async () => {})
      const { pendingCreditLineOn } = require(`${built}/workflows/tally-order-refund/credit-line-pending`)
      const link = db()('order_payment_collection').where({ order_id: sale.orderId, payment_collection_id: await collection(sale) })
      expect(await link.clone().whereNull('deleted_at').update({ deleted_at: db().fn.now() })).toBe(1)
      try {
        expect(await pendingCreditLineOn(db(), sale.orderId)).toMatchObject({ stripe_refund_id: id, tally_credit_line: { status: 'pending' } })
      } finally {
        await link.update({ deleted_at: null })
      }
    })
    it('S33 refuses to resume a refund with two live order transactions', async () => {
      const sale = await sell(), id = await dashboard(sale, 600)
      await withPending(sale, id, false, async () => {})
      const { id: refundId } = await db()('refund').whereRaw("metadata->>'stripe_refund_id' = ?", [id]).whereNull('deleted_at').first('id')
      const transaction = await db()('order_transaction').where({ reference: 'refund', reference_id: refundId }).whereNull('deleted_at').first()
      await db()('order_transaction').insert({ ...transaction, id: `ordtrx_${randomUUID()}` })
      await expect(apply(id)).rejects.toThrow(new Error(`applied; credit line pending, run again: tally-refunds apply-stripe ${id}: Refund ${refundId} has 2 live order transactions; it needs a manual correction; see the operator docs`))
      expect(await credits(sale)).toEqual([])
      const { listParkedRefunds } = require(`${built}/workflows/tally-order-refund/admin`)
      const listed = (await listParkedRefunds(container)).pendingCredits.filter(row => row.refund_id === refundId)
      expect(listed).toHaveLength(1)
      expect(listed[0].transaction_count).toBe(2)
    })
    it('S34 refuses to resume during an order edit and leaves the marker pending', async () => {
      const sale = await sell(), id = await dashboard(sale, 600)
      await withPending(sale, id, false, async () => {})
      await beginOrderEditOrderWorkflow(container).run({ input: { order_id: sale.orderId } })
      await expect(apply(id)).rejects.toThrow(new Error(`applied; credit line pending, run again: tally-refunds apply-stripe ${id}: Order ${sale.orderId} has an order change in progress; finish or cancel it`))
      expect(await credits(sale)).toEqual([])
      const { id: refundId } = await db()('refund').whereRaw("metadata->>'stripe_refund_id' = ?", [id]).whereNull('deleted_at').first('id')
      expect((await marker(refundId)).status).toBe('pending')
    })
    it('S35 refuses to resume on a canceled order', async () => {
      const sale = await sell(), id = await dashboard(sale, 600)
      await withPending(sale, id, false, async () => {})
      await db()('order').where({ id: sale.orderId }).update({ status: 'canceled' })
      await expect(apply(id)).rejects.toThrow(new Error(`applied; credit line pending, run again: tally-refunds apply-stripe ${id}: Order ${sale.orderId} is canceled; Medusa adds no credit line to a canceled order. It needs a manual correction; see the operator docs`))
      expect(await credits(sale)).toEqual([])
    })
    it('S36 lists a pending credit until it settles', async () => {
      const sale = await sell(), id = await dashboard(sale, 600)
      const { listParkedRefunds } = require(`${built}/workflows/tally-order-refund/admin`)
      const listed = async () => (await listParkedRefunds(container)).pendingCredits.filter(row => row.order_id === sale.orderId)
      await withPending(sale, id, false, async () => {
        const { display_id, currency_code } = await db()('order').where({ id: sale.orderId }).first('display_id', 'currency_code')
        const { id: refund_id } = await db()('refund').whereRaw("metadata->>'stripe_refund_id' = ?", [id]).whereNull('deleted_at').first('id')
        expect(await listed()).toEqual([{ order_id: sale.orderId, display_id, refund_id, stripe_refund_id: id, amount: '6', currency_code, transaction_count: 1 }])
      })
      await apply(id)
      expect(await listed()).toEqual([])
    })
    it('S37 cancels this refund’s half-made credit-line change and settles once', async () => {
      const sale = await sell(), id = await dashboard(sale, 600)
      await withPending(sale, id, false, async () => {})
      const { id: refundId } = await db()('refund').whereRaw("metadata->>'stripe_refund_id' = ?", [id]).whereNull('deleted_at').first('id')
      const orders = container.resolve(Modules.ORDER)
      const change = await orders.createOrderChange({ order_id: sale.orderId, change_type: 'credit_line' })
      await orders.addOrderAction({ order_change_id: change.id, order_id: sale.orderId, version: change.version,
        action: 'CREDIT_LINE_ADD', reference: 'refund', reference_id: refundId, amount: 6 })
      await apply(id)
      expect((await credits(sale)).map(line => Number(line.amount))).toEqual([6])
      expect((await marker(refundId)).status).toBe('done')
      expect(await db()('order_change').where({ id: change.id }).first('status')).toEqual({ status: 'canceled' })
      expect(await db()('order_change').where({ order_id: sale.orderId }).whereNull('deleted_at').whereIn('status', ['pending', 'requested'])).toEqual([])
    })
    it.each([
      { referenceId: 'refund_other', amount: 6 },
      { referenceId: null, amount: 5 },
      { referenceId: null, amount: 6, reference: 'payment_collection' },
      { referenceId: null, amount: 6, second: true },
    ])('S38 refuses a credit-line change whose action differs in id, amount or reference, or has a second action (%j)', async ({ referenceId, amount, reference, second = false }) => {
      const sale = await sell(), id = await dashboard(sale, 600)
      await withPending(sale, id, false, async () => {})
      const { id: refundId } = await db()('refund').whereRaw("metadata->>'stripe_refund_id' = ?", [id]).whereNull('deleted_at').first('id')
      const orders = container.resolve(Modules.ORDER)
      const change = await orders.createOrderChange({ order_id: sale.orderId, change_type: 'credit_line' })
      await orders.addOrderAction({ order_change_id: change.id, order_id: sale.orderId, version: change.version,
        action: 'CREDIT_LINE_ADD', reference: reference ?? 'refund', reference_id: referenceId ?? refundId, amount })
      if (second) {
        await orders.addOrderAction({ order_change_id: change.id, order_id: sale.orderId, version: change.version,
          action: 'CREDIT_LINE_ADD', reference: 'refund', reference_id: 'refund_other', amount: 1 })
      }
      try {
        await expect(apply(id)).rejects.toThrow(new Error(`applied; credit line pending, run again: tally-refunds apply-stripe ${id}: Order ${sale.orderId} has an order change in progress; finish or cancel it`))
        expect(await credits(sale)).toEqual([])
        expect(await db()('order_change').where({ id: change.id }).first('status')).toEqual({ status: 'pending' })
        expect((await marker(refundId)).status).toBe('pending')
      } finally { await orders.cancelOrderChange(change.id) }
    })
    it('S39 refuses a credit-line change with no actions', async () => {
      const sale = await sell(), id = await dashboard(sale, 600)
      await withPending(sale, id, false, async () => {})
      const { id: refundId } = await db()('refund').whereRaw("metadata->>'stripe_refund_id' = ?", [id]).whereNull('deleted_at').first('id')
      const orders = container.resolve(Modules.ORDER)
      const change = await orders.createOrderChange({ order_id: sale.orderId, change_type: 'credit_line' })
      try {
        await expect(apply(id)).rejects.toThrow(new Error(`applied; credit line pending, run again: tally-refunds apply-stripe ${id}: Order ${sale.orderId} has an order change in progress; finish or cancel it`))
        expect(await credits(sale)).toEqual([])
        expect(await db()('order_change').where({ id: change.id }).first('status')).toEqual({ status: 'pending' })
        expect((await marker(refundId)).status).toBe('pending')
      } finally { await orders.cancelOrderChange(change.id) }
    })
    it('S40 refund-failed stays blocked by a pending credit whose payment link is soft-deleted', async () => {
      const sale = await sell(), commandId = await issue(sale, 'succeeded'), till = fakeStripe.refunds()[0], id = await dashboard(sale, 600)
      await withPending(sale, id, false, async () => {
        fakeStripe.setRefundStatus(till.id, 'failed')
        await sweep(); await close(sale)
        const link = db()('order_payment_collection').where({ order_id: sale.orderId, payment_collection_id: await collection(sale) })
        expect(await link.clone().whereNull('deleted_at').update({ deleted_at: db().fn.now() })).toBe(1)
        try {
          const before = await snapshot(sale), { refundFailed } = require(`${built}/workflows/tally-order-refund/refund-failed`)
          await expect(refundFailed(container, commandId)).rejects.toThrow(`${blocked(sale, id)}; nothing written`)
          expect(await snapshot(sale)).toEqual(before)
        } finally {
          await link.update({ deleted_at: null })
        }
      })
    })
    it('S41 apply-stripe stays blocked by a pending credit on another payment whose link is soft-deleted', async () => {
      const sale = await sell(3, 400, 800), id = await dashboard(sale, 600)
      await withPending(sale, id, false, async () => {})
      const pending = db()('refund').whereRaw("metadata->>'stripe_refund_id' = ?", [id]).whereNull('deleted_at')
      expect(await pending.clone().update({ payment_id: sale.system })).toBe(1)
      const { payment_collection_id: cashId } = await db()('payment').where({ id: sale.system }).first('payment_collection_id')
      const link = db()('order_payment_collection').where({ order_id: sale.orderId, payment_collection_id: cashId })
      expect(await link.clone().whereNull('deleted_at').update({ deleted_at: db().fn.now() })).toBe(1)
      try {
        await refused(sale, await dashboard(sale, 200), blocked(sale, id))
      } finally {
        await link.update({ deleted_at: null })
        await pending.update({ payment_id: sale.card })
      }
    })
    async function parkLostCard(sale: Sale) {
      const item = refund(sale, 1, 400), pi = await intent(sale)
      const steps = require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')
      let id: string
      jest.spyOn(steps, 'moneyStep').mockImplementationOnce(async () => {
        id = fakeStripe.addDashboardRefund(pi, 400, { idempotencyKey: `ref_${randomUUID()}` }).id
        throw new Error('card refund interrupted')
      })
      expect(await send(item)).toMatchObject({ code: 'needs_admin', reason: 'money_unconfirmed' })
      const row = await db()('tally_refund').where({ command_id: item.id }).first()
      expect(row).toMatchObject({ status: 'needs_admin', medusa_refunds: [{ paymentId: sale.card, totalMinor: 400, startedAt: expect.any(String), refundId: null }] })
      return { item, id: id!, row }
    }
    it('S42 refuses a parked till refund’s lost Stripe refund', async () => {
      const sale = await sell(), { item, id, row } = await parkLostCard(sale)
      await refused(sale, id, `Refund ${row.id} of command ${item.id} has 400 on payment ${sale.card} not recorded, and Stripe refund ${id} may be its money; settle that refund first, see the operator docs`)
    })
    it.each(['in_progress', 'not started', 'no entries'])('S43 refuses a lost Stripe refund with the till row %s', async state => {
      const sale = await sell(), { item, id, row } = await parkLostCard(sale)
      const entries = state === 'no entries' ? [] : [{ ...row.medusa_refunds[0], startedAt: null }]
      expect(await db()('tally_refund').where({ id: row.id }).update(state === 'in_progress' ? { status: state } : { medusa_refunds: JSON.stringify(entries) })).toBe(1)
      await refused(sale, id, `Refund ${row.id} of command ${item.id} has 400 on payment ${sale.card} not recorded, and Stripe refund ${id} may be its money; settle that refund first, see the operator docs`)
    })
    it.each([100, 400])('S44 applies a Dashboard refund of %i when the parked amount or payment differs', async amountMinor => {
      const sale = await sell(3, 400, amountMinor === 400 ? 800 : 1200), { row } = await parkLostCard(sale)
      if (amountMinor === 400) {
        expect(sale.system).toBeDefined()
        await db()('tally_refund').where({ id: row.id }).update({ medusa_refunds: JSON.stringify([{ ...row.medusa_refunds[0], paymentId: sale.system }]) })
      }
      const before = await snapshot(sale), id = await dashboard(sale, amountMinor)
      expect(await apply(id)).toEqual({ orderId: sale.orderId, paymentId: sale.card, amountMinor, currencyCode: 'eur', refundId: expect.stringMatching(/^ref_/) })
      expect((await snapshot(sale)).tally).toEqual(before.tally)
    })
    it('S45 apply refuses a Dashboard refund already baselined by apply-stripe', async () => {
      const sale = await sell()
      await owe(sale, 1)
      const { refundId } = await apply(await dashboard(sale)), { item } = await parkLostCard(sale)
      const { resolveOrderRefund } = require(`${built}/workflows/tally-order-refund/execute`)
      const before = await snapshot(sale), calls = fakeStripe.counters.refunds
      expect(before.commands).toMatchObject([{ id: item.id, status: 'needs_admin' }])
      await expect(resolveOrderRefund(container, item.id, 'apply', refundId)).rejects.toThrow(new Error(`Refund ${refundId} is baselined on order ${sale.orderId}, so it already counts as a refund made outside the till; nothing written`))
      expect(await snapshot(sale)).toEqual(before)
      expect(fakeStripe.counters.refunds).toBe(calls)
    })
    it('S46 refuses a Dashboard refund when the parked entry started but never reached Stripe', async () => {
      const sale = await sell(), item = refund(sale, 1, 400)
      const steps = require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')
      jest.spyOn(steps, 'moneyStep').mockRejectedValueOnce(new Error('card refund interrupted'))
      expect(await send(item)).toMatchObject({ code: 'needs_admin', reason: 'money_unconfirmed' })
      const row = await db()('tally_refund').where({ command_id: item.id }).first()
      expect(row.medusa_refunds).toMatchObject([{ paymentId: sale.card, totalMinor: 400, startedAt: expect.any(String), refundId: null }])
      expect(fakeStripe.refunds()).toEqual([])
      const id = await dashboard(sale)
      await refused(sale, id, `Refund ${row.id} of command ${item.id} has 400 on payment ${sale.card} not recorded, and Stripe refund ${id} may be its money; settle that refund first, see the operator docs`)
    })
    it.each([
      ['S47', 'missing Dashboard event'], ['S48', 'missing till event'], ['S49', 'second parked entry'],
    ])('%s refuses the Dashboard refund with a %s', async (_tag, scenario) => {
      const sale = await sell(), item = refund(sale, 1, 400)
      fakeStripe.loseNextRefund()
      expect(await send(item)).toMatchObject({ code: 'needs_admin', reason: 'money_unconfirmed' })
      const row = await db()('tally_refund').where({ command_id: item.id }).first()
      const [lost] = fakeStripe.refunds(), id = await dashboard(sale)
      expect(fakeStripe.refundKey(lost.id)).toMatch(/^ref_/)
      let pair = `${row.id} of command ${item.id}`
      if (scenario === 'second parked entry') {
        const commandId = randomUUID(), rowId = randomUUID()
        await db()('tally_command').insert({ id: commandId, type: 'order.refund', status: 'needs_admin', fingerprint: randomUUID(), claim_token: randomUUID() })
        await db()('tally_refund').insert({ ...row, id: rowId, client_refund_id: randomUUID(), command_id: commandId,
          lines: '[]', adjustment_minor: 400, return_id: null, received_at: null, refunds: JSON.stringify(row.refunds),
          medusa_refunds: JSON.stringify(row.medusa_refunds) })
        pair = `(?:${pair}|${rowId} of command ${commandId})`
      } else {
        fakeStripe.setRefundEvent(scenario === 'missing Dashboard event' ? id : lost.id, 'missing')
      }
      await refused(sale, id, new RegExp(`^Refund ${pair} has 400 on payment ${sale.card} not recorded, and Stripe refund ${id} may be its money; settle that refund first, see the operator docs; nothing written$`))
    })
    it('S53 refuses a Dashboard refund when only an older Admin refund was lost and the parked refund never reached Stripe', async () => {
      const sale = await sell(), item = refund(sale, 1, 400)
      const steps = require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')
      jest.spyOn(steps, 'moneyStep').mockRejectedValueOnce(new Error('card refund interrupted'))
      expect(await send(item)).toMatchObject({ code: 'needs_admin', reason: 'money_unconfirmed' })
      const row = await db()('tally_refund').where({ command_id: item.id }).first()
      expect(fakeStripe.refunds()).toEqual([])
      const created = Math.floor(Date.parse(row.medusa_refunds[0].startedAt) / 1000) - 3 * 3600
      fakeStripe.addDashboardRefund(await intent(sale), 400, { idempotencyKey: `ref_${randomUUID()}`, created })
      const id = await dashboard(sale)
      await refused(sale, id, `Refund ${row.id} of command ${item.id} has 400 on payment ${sale.card} not recorded, and Stripe refund ${id} may be its money; settle that refund first, see the operator docs`)
    })
    it('S54 refuses a Dashboard refund with one lost refund in the start window and one three hours earlier', async () => {
      const sale = await sell(), { item, row } = await parkLostCard(sale)
      const created = Math.floor(Date.parse(row.medusa_refunds[0].startedAt) / 1000) - 3 * 3600
      fakeStripe.addDashboardRefund(await intent(sale), 400, { idempotencyKey: `ref_${randomUUID()}`, created })
      const id = await dashboard(sale)
      await refused(sale, id, `Refund ${row.id} of command ${item.id} has 400 on payment ${sale.card} not recorded, and Stripe refund ${id} may be its money; settle that refund first, see the operator docs`)
    })
    it.each([
      { seconds: -61, refuses: true }, { seconds: -60, refuses: false },
      { seconds: 300, refuses: false }, { seconds: 301, refuses: true },
    ])('S55 Dashboard refund with a lost refund created $seconds seconds from the start', async ({ seconds, refuses }) => {
      const sale = await sell(), { item, id: lost, row } = await parkLostCard(sale)
      const entry = row.medusa_refunds[0], start = Math.floor(Date.parse(entry.startedAt) / 1000)
      expect(await db()('tally_refund').where({ id: row.id }).update({
        medusa_refunds: JSON.stringify([{ ...entry, startedAt: new Date(start * 1000).toISOString() }])
      })).toBe(1)
      fakeStripe.setRefundCreated(lost, start + seconds)
      const id = await dashboard(sale)
      if (refuses) await refused(sale, id, `Refund ${row.id} of command ${item.id} has 400 on payment ${sale.card} not recorded, and Stripe refund ${id} may be its money; settle that refund first, see the operator docs`)
      else expect(await apply(id)).toEqual({ orderId: sale.orderId, paymentId: sale.card, amountMinor: 400, currencyCode: 'eur', refundId: expect.stringMatching(/^ref_/) })
    })
    it.each([
      { test: 'S50', amount: 400, timing: 'after', refuses: true },
      { test: 'S51', amount: 400, timing: 'before', refuses: false },
      { test: 'S52', amount: 100, timing: 'after', refuses: true },
    ])('$test money-not-sent with apply-stripe for $amount $timing the parked refund started, refuses=$refuses', async ({ amount, timing, refuses }) => {
      const sale = await sell(), item = refund(sale, 1, 400), pi = await intent(sale)
      const steps = require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')
      if (timing === 'before') {
        await owe(sale, 1)
        const recorded = await apply(await dashboard(sale, amount))
        expect(await db()('refund').where({ id: recorded.refundId }).update({ created_at: db().raw("created_at - interval '120 seconds'") })).toBe(1)
      }
      let id: string, refundId: string
      jest.spyOn(steps, 'moneyStep').mockImplementationOnce(async () => {
        if (timing === 'after' && amount === 400) id = fakeStripe.addDashboardRefund(pi, amount).id
        throw new Error('card refund interrupted')
      })
      expect(await send(item)).toMatchObject({ code: 'needs_admin', reason: 'money_unconfirmed' })
      const parked = db()('tally_refund').where({ command_id: item.id }), row = await parked.clone().first()
      expect(row).toMatchObject({ status: 'needs_admin', medusa_refunds: [{ paymentId: sale.card, totalMinor: 400, startedAt: expect.any(String), refundId: null }] })
      if (timing === 'after') {
        if (amount === 100) id = await dashboard(sale, amount)
        // Recreate 0.7.0 by hiding the parked entry from today's apply-stripe check just for that run.
        expect(await parked.clone().update({ status: 'applied' })).toBe(1)
        try {
          refundId = (await apply(id!)).refundId
        } finally {
          await parked.clone().update({ status: row.status })
        }
        expect(await parked.clone().first()).toEqual(row)
      }
      const before = await snapshot(sale), refunds = fakeStripe.refunds()
      const resume = require(`${built}/scripts/tally-ledger-resolve`).default({ container, args: [item.id, 'resume', 'money-not-sent'] })
      if (refuses) {
        await expect(resume).rejects.toThrow(new Error(`Refund ${row.id}: Medusa refund ${refundId!} was recorded after a refund on this order went unpaid, so the customer may already have this money. Work out what they are still owed. If it is all 400 of this refund, refund it in Medusa Admin and use tally-ledger-resolve apply <medusaRefundId>; if it is less, it needs a manual correction, see the operator docs; nothing written`))
        expect(await snapshot(sale)).toEqual(before)
        expect(fakeStripe.refunds()).toEqual(refunds)
      } else {
        await resume
        expect(fakeStripe.refunds()).toEqual([...refunds, expect.objectContaining({ payment_intent: pi, amount: 400 })])
        expect(await db()('tally_command').where({ id: item.id }).first()).toMatchObject({ status: 'applied' })
      }
    })
  },
})
