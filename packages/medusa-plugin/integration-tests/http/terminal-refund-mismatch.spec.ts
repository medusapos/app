import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, FeatureFlag, Modules } from '@medusajs/framework/utils'
import { refundPaymentWorkflow } from '@medusajs/medusa/core-flows'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import { REFUND_CHECK_ORDERS_SQL } from '../../src/api/tally/v1/refund-checks/query'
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

    async function sell(quantity = 3, unitPriceMinor = 400, cardMinor = 600, rounding = 0, failCapture = false, pricesIncludeTax = true) {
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
    const notes = async (sale: Sale) => (await db()('order').where({ id: sale.orderId }).first('metadata')).metadata?.tally_refund_mismatches ?? []
    const markers = (sale: Sale) => db()('tally_refund').where({ order_id: sale.orderId }).whereNotNull('stripe_mismatch_at')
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
    async function sweep(now = settled()) {
      const figures = () => db()('tally_refund').select('id', 'session_id', 'status', 'by_method', 'total_minor').orderBy('id')
      const before = await figures(), calls = fakeStripe.counters.refunds
      const warn = jest.spyOn(container.resolve(ContainerRegistrationKeys.LOGGER), 'warn').mockClear()
      const fetch = jest.spyOn(globalThis, 'fetch').mockClear()
      await require(`${built}/modules/tally-terminal/refund-reconcile`).reconcileTerminalRefunds(container, now)
      expect(await figures()).toEqual(before)
      expect(fakeStripe.counters.refunds).toBe(calls)
      const reads = fetch.mock.calls.map(([url]) => new URL(String(url))).filter(url => url.pathname === '/v1/refunds')
      return { now, warnings: warn.mock.calls.map(([text]) => text).filter(text => text.startsWith('tally refund sweep:')),
        pis: reads.map(url => url.searchParams.get('payment_intent')).filter(Boolean) }
    }
    async function unchanged(sale: Sale) {
      expect(await notes(sale)).toEqual([])
      expect(await markers(sale)).toEqual([])
    }
    async function mismatch(sale: Sale, run: Awaited<ReturnType<typeof sweep>>, stripeMinor: number, medusaMinor: number) {
      const paymentIntentId = await intent(sale), kind = stripeMinor > medusaMinor ? 'stripe_more' : 'stripe_less'
      const note = { paymentId: sale.card, paymentIntentId, kind, stripeMinor, medusaMinor, at: run.now.toISOString() }
      expect(run.warnings).toEqual([`tally refund sweep: ${sale.orderId} payment ${sale.card} PaymentIntent ${paymentIntentId}: ${kind}, Stripe ${stripeMinor}, Medusa ${medusaMinor}`])
      return note
    }
    it.each(['succeeded', 'pending'])('counts a %s till card refund as a match', async status => {
      const sale = await sell(1, 400, 400)
      await issue(sale, status)
      const run = await sweep()
      expect(run.pis).toEqual([await intent(sale)])
      expect(run.warnings).toEqual([])
      await unchanged(sale)
    })
    it('flags and notes an asynchronous failure', async () => {
      const sale = await sell(1, 400, 400), id = await issue(sale, 'failed'), run = await sweep()
      expect(await notes(sale)).toEqual([await mismatch(sale, run, 0, 400)])
      expect((await row(id)).stripe_mismatch_at).toEqual(run.now)
    })
    it('does not repeat the note, marker or warning on the next sweep', async () => {
      const sale = await sell(1, 400, 400), id = await issue(sale, 'failed'), first = await sweep()
      const note = await mismatch(sale, first, 0, 400)
      expect(await notes(sale)).toEqual([note])
      expect((await row(id)).stripe_mismatch_at).toEqual(first.now)
      const second = await sweep(new Date(first.now.getTime() + 15 * 60_000))
      expect(second.warnings).toEqual([])
      expect(await notes(sale)).toEqual([note])
      expect((await row(id)).stripe_mismatch_at).toEqual(first.now)
    })
    it('notes changed figures after a second card refund fails', async () => {
      const sale = await sell(3, 400, 1200), id = await issue(sale, 'failed'), first = await sweep()
      const original = await mismatch(sale, first, 0, 400)
      const nextId = await issue(sale, 'failed'), next = await sweep(new Date(first.now.getTime() + 15 * 60_000))
      expect(await notes(sale)).toEqual([original, await mismatch(sale, next, 0, 800)])
      expect((await row(id)).stripe_mismatch_at).toEqual(first.now)
      expect((await row(nextId)).stripe_mismatch_at).toEqual(next.now)
    })
    it('lists a dashboard refund on an old till sale with no till refund to flag', async () => {
      const sale = await sell(1, 400, 400)
      await db()('tally_terminal_payment').where({ order_id: sale.orderId }).update({ created_at: db().raw("now() - interval '90 days'") })
      fakeStripe.addDashboardRefund(await intent(sale), 200)
      const run = await sweep(), note = await mismatch(sale, run, 200, 0)
      expect(await notes(sale)).toEqual([note])
      expect(await db()('tally_refund').whereNotNull('stripe_mismatch_at')).toEqual([])
      const { mismatches } = await require(`${built}/workflows/tally-order-refund/admin`).listParkedRefunds(container)
      const order = await db()('order').where({ id: sale.orderId }).first()
      expect(mismatches).toEqual([{ ...note, order_id: sale.orderId, display_id: order.display_id, currency_code: 'eur' }])
    })
    it('matches a refund through the Medusa Admin workflow', async () => {
      const sale = await sell(1, 400, 400)
      await refundPaymentWorkflow(container).run({ input: { payment_id: sale.card, amount: 0.01, note: 'by hand' } })
      const run = await sweep()
      expect(run.pis).toEqual([await intent(sale)])
      expect(run.warnings).toEqual([])
      await unchanged(sale)
    })
    it('writes nothing when the list of recent refunds is unavailable', async () => {
      const sale = await sell(1, 400, 400)
      await issue(sale, 'failed')
      fakeStripe.failNext('/v1/refunds', 'network')
      const run = await sweep()
      expect(run.warnings).toEqual(['tally refund sweep: recent refunds unavailable'])
      expect(run.pis).toEqual([])
      await unchanged(sale)
    })
    it('treats a per-payment Stripe 500 as unknown and still checks the other sale', async () => {
      const sale = await sell(1, 400, 400), other = await sell(1, 400, 400)
      await issue(sale, 'failed')
      await issue(other, 'failed')
      fakeStripe.failNext('/v1/refunds', 'server_error', await intent(sale))
      const run = await sweep()
      expect(run.pis).toEqual([await intent(sale), await intent(other)])
      await unchanged(sale)
      expect(await notes(other)).toEqual([await mismatch(other, run, 0, 400)])
      expect(await markers(other)).toMatchObject([{ stripe_mismatch_at: run.now }])
    })
    it('does not read the payment for a refund older than 30 days', async () => {
      const sale = await sell(1, 400, 400)
      fakeStripe.addDashboardRefund(await intent(sale), 100, { created: Math.floor(Date.now() / 1000) - 31 * 86400 })
      const run = await sweep()
      expect(run.pis).toEqual([])
      expect(run.warnings).toEqual([])
      await unchanged(sale)
    })
    it('ignores a dashboard refund whose PaymentIntent has no terminal row', async () => {
      const sale = await sell(1, 400, 400)
      fakeStripe.addDashboardRefund(await intent(sale), 100)
      expect(await db()('tally_terminal_payment').where({ order_id: sale.orderId }).delete()).toBe(1)
      const run = await sweep()
      expect(run.pis).toEqual([])
      expect(run.warnings).toEqual([])
      await unchanged(sale)
    })
    it('only compares the card on a split card and cash refund', async () => {
      const sale = await sell(), id = await issue(sale, 'failed', 2)
      expect((await row(id)).by_method).toEqual({ cash: 200, external: 600 })
      const run = await sweep()
      expect(run.pis).toEqual([await intent(sale)])
      expect(await notes(sale)).toEqual([await mismatch(sale, run, 0, 600)])
      expect((await row(id)).stripe_mismatch_at).toEqual(run.now)
    })
    it('defers a fresh Stripe refund with no Medusa counterpart yet', async () => {
      const sale = await sell(1, 400, 400)
      fakeStripe.addDashboardRefund(await intent(sale), 200)
      const run = await sweep(new Date())
      expect(run.warnings).toEqual([])
      await unchanged(sale)
    })
    it('skips an order while another connection holds its refund lock', async () => {
      const sale = await sell(1, 400, 400)
      await issue(sale, 'failed')
      await db().transaction(async holder => {
        await holder.raw("select pg_advisory_lock(hashtext('tally_refund'), hashtext(?))", [sale.orderId])
        try {
          const run = await sweep()
          expect(run.warnings).toEqual([])
          expect(run.pis).toEqual([await intent(sale)])
          await unchanged(sale)
        } finally { await holder.raw("select pg_advisory_unlock(hashtext('tally_refund'), hashtext(?))", [sale.orderId]) }
      })
    })
    it('adds a settling entry once a flagged payment matches again', async () => {
      const sale = await sell(1, 400, 400), id = await issue(sale, 'failed'), first = await sweep()
      const note = await mismatch(sale, first, 0, 400)
      expect(await notes(sale)).toEqual([note])
      fakeStripe.setRefundStatus(fakeStripe.refunds()[0].id, 'succeeded')
      const second = await sweep(new Date(first.now.getTime() + 15 * 60_000))
      const match = { paymentId: sale.card, stripeMinor: 400, medusaMinor: 400, paymentIntentId: await intent(sale), kind: 'match', at: second.now.toISOString() }
      expect(await notes(sale)).toEqual([note, match])
      expect(second.warnings).toEqual([])
      expect((await row(id)).stripe_mismatch_at).toEqual(first.now)
      const third = await sweep(new Date(second.now.getTime() + 15 * 60_000))
      expect(await notes(sale)).toEqual([note, match])
      expect(third.warnings).toEqual([])
      expect((await row(id)).stripe_mismatch_at).toEqual(first.now)
    })
    it('notes a returning mismatch again after a settle', async () => {
      const sale = await sell(1, 400, 400)
      await issue(sale, 'failed')
      const first = await sweep(), note = await mismatch(sale, first, 0, 400)
      const refundId = fakeStripe.refunds()[0].id
      fakeStripe.setRefundStatus(refundId, 'succeeded')
      const second = await sweep(new Date(first.now.getTime() + 15 * 60_000))
      const match = { ...note, stripeMinor: 400, kind: 'match', at: second.now.toISOString() }
      expect(await notes(sale)).toEqual([note, match])
      fakeStripe.setRefundStatus(refundId, 'failed')
      const third = await sweep(new Date(second.now.getTime() + 15 * 60_000))
      expect(await notes(sale)).toEqual([note, match, await mismatch(sale, third, 0, 400)])
    })
    it('lists nothing for a payment that settled', async () => {
      const sale = await sell(1, 400, 400)
      await issue(sale, 'failed')
      const first = await sweep(), note = await mismatch(sale, first, 0, 400)
      fakeStripe.setRefundStatus(fakeStripe.refunds()[0].id, 'succeeded')
      const second = await sweep(new Date(first.now.getTime() + 15 * 60_000))
      expect(await notes(sale)).toEqual([note, { ...note, stripeMinor: 400, kind: 'match', at: second.now.toISOString() }])
      const { mismatches } = await require(`${built}/workflows/tally-order-refund/admin`).listParkedRefunds(container)
      expect(mismatches.filter((row: { order_id: string }) => row.order_id === sale.orderId)).toEqual([])
    })
    it('lists only the latest entry of a payment that went wrong again', async () => {
      const sale = await sell(1, 400, 400)
      await issue(sale, 'failed')
      const first = await sweep(), refundId = fakeStripe.refunds()[0].id
      fakeStripe.setRefundStatus(refundId, 'succeeded')
      const second = await sweep(new Date(first.now.getTime() + 15 * 60_000))
      fakeStripe.setRefundStatus(refundId, 'failed')
      const third = await sweep(new Date(second.now.getTime() + 15 * 60_000))
      const { mismatches } = await require(`${built}/workflows/tally-order-refund/admin`).listParkedRefunds(container)
      const order = await db()('order').where({ id: sale.orderId }).first()
      expect(mismatches.filter((row: { order_id: string }) => row.order_id === sale.orderId)).toEqual([
        { ...await mismatch(sale, third, 0, 400), order_id: sale.orderId, display_id: order.display_id, currency_code: 'eur' },
      ])
    })
    it('lists only the newest of two mismatches on one payment', async () => {
      const sale = await sell(3, 400, 1200)
      await issue(sale, 'failed')
      const first = await sweep()
      await issue(sale, 'failed')
      const second = await sweep(new Date(first.now.getTime() + 15 * 60_000))
      const { mismatches } = await require(`${built}/workflows/tally-order-refund/admin`).listParkedRefunds(container)
      const order = await db()('order').where({ id: sale.orderId }).first()
      expect(mismatches.filter((row: { order_id: string }) => row.order_id === sale.orderId)).toEqual([
        { ...await mismatch(sale, second, 0, 800), order_id: sale.orderId, display_id: order.display_id, currency_code: 'eur' },
      ])
    })
    it('a settling match sets no mismatch marker on a healthy till refund', async () => {
      const sale = await sell(3, 400, 1200)
      fakeStripe.addDashboardRefund(await intent(sale), 400)
      const first = await sweep()
      expect(await notes(sale)).toEqual([await mismatch(sale, first, 400, 0)])
      await require(`${built}/workflows/tally-order-refund/apply-stripe`).applyStripe(container, fakeStripe.refunds()[0].id)
      const id = await issue(sale, 'succeeded')
      const second = await sweep(new Date(first.now.getTime() + 30 * 60_000))
      expect(second.warnings).toEqual([])
      const entries = await notes(sale)
      expect(entries[entries.length - 1]).toMatchObject({ kind: 'match', stripeMinor: 800, medusaMinor: 800, at: second.now.toISOString() })
      expect((await row(id)).stripe_mismatch_at).toBeNull()
    })

    it("the refund-checks index script creates the index with the read's predicate, and a second run is harmless", async () => {
      const { default: refundChecksOrdersIndex } = await import('../../src/migration-scripts/refund-checks-orders-index')
      await refundChecksOrdersIndex({ container: getContainer(), args: [] })
      await refundChecksOrdersIndex({ container: getContainer(), args: [] })
      const index = await db()('pg_indexes').where({ indexname: 'IDX_order_tally_refund_mismatches', tablename: 'order' }).first('indexdef')
      expect(index).toBeDefined()
      expect(index.indexdef).toContain('sales_channel_id')
      expect(index.indexdef).toContain('deleted_at IS NULL')
      expect(index.indexdef).toContain('jsonb_typeof')
      expect(index.indexdef).toContain("'array'")
    })
    it('the refund-checks read uses that index', async () => {
      const { default: refundChecksOrdersIndex } = await import('../../src/migration-scripts/refund-checks-orders-index')
      await refundChecksOrdersIndex({ container: getContainer(), args: [] })
      await db().transaction(async trx => {
        await trx.raw('set local enable_seqscan = off')
        const { rows } = await trx.raw<{ rows: { 'QUERY PLAN': string }[] }>(`explain ${REFUND_CHECK_ORDERS_SQL}`, ['sc_test'])
        expect(rows.map(row => row['QUERY PLAN']).join('\n')).toContain('IDX_order_tally_refund_mismatches')
      })
    })

    const checks = async () => {
      const calls = fakeStripe.counters.refunds
      const before = await db()('order').select('id', 'metadata').orderBy('id')
      const { data } = await api.get('/tally/v1/refund-checks', { headers })
      expect(fakeStripe.counters.refunds).toBe(calls)
      expect(await db()('order').select('id', 'metadata').orderBy('id')).toEqual(before)
      return data.checks
    }
    it('lists an open check for the till channel only', async () => {
      const sale = await sell(1, 400, 400)
      await issue(sale, 'failed')
      const run = await sweep()
      const { display_id } = await db()('order').where({ id: sale.orderId }).first('display_id')
      expect(await checks()).toEqual([{
        orderId: sale.orderId, reference: String(display_id), paymentId: sale.card, kind: 'stripe_less',
        stripeMinor: 0, medusaMinor: 400, currency: 'eur', checkedAt: run.now.toISOString(),
      }])
      const channel = await container.resolve(Modules.SALES_CHANNEL).createSalesChannels({ name: 'Another sales channel' })
      expect(await db()('order').where({ id: sale.orderId }).update({ sales_channel_id: channel.id })).toBe(1)
      expect(await checks()).toEqual([])
    })
    it('shows the Medusa total now while it still differs', async () => {
      const sale = await sell(3, 400, 1200)
      const first = fakeStripe.addDashboardRefund(await intent(sale), 400)
      fakeStripe.addDashboardRefund(await intent(sale), 400)
      const run = await sweep()
      await require(`${built}/workflows/tally-order-refund/apply-stripe`).applyStripe(container, first.id)
      const { display_id } = await db()('order').where({ id: sale.orderId }).first('display_id')
      expect(await checks()).toEqual([{
        orderId: sale.orderId, reference: String(display_id), paymentId: sale.card, kind: 'stripe_more',
        stripeMinor: 800, medusaMinor: 400, currency: 'eur', checkedAt: run.now.toISOString(),
      }])
      await db()('payment').where({ id: sale.card }).update({ canceled_at: new Date() })
      expect(await checks()).toEqual([])
    })
    it('ignores a malformed entry and lists the newest check first', async () => {
      const a = await sell(1, 400, 400), b = await sell(1, 400, 400)
      await issue(a, 'failed')
      await issue(b, 'failed')
      const run = await sweep()
      for (const sale of [b, a]) {
        const { metadata } = await db()('order').where({ id: sale.orderId }).first('metadata')
        const entries = metadata.tally_refund_mismatches
        if (sale === b) entries[0].at = new Date(run.now.getTime() + 60_000).toISOString()
        else entries.push({ paymentId: a.card, kind: 'stripe_less', stripeMinor: '0', medusaMinor: 400, at: 5 })
        await db()('order').where({ id: sale.orderId }).update({ metadata })
      }
      expect((await checks()).map((row) => row.orderId)).toEqual([b.orderId, a.orderId])
    })
    it('clears on a manager fix and stays clear through the next refund once the sweep settles', async () => {
      const sale = await sell(3, 400, 1200)
      fakeStripe.addDashboardRefund(await intent(sale), 400)
      const first = await sweep(), note = await mismatch(sale, first, 400, 0)
      expect(await checks()).toMatchObject([{ paymentId: sale.card, kind: 'stripe_more', stripeMinor: 400, medusaMinor: 0 }])
      await require(`${built}/workflows/tally-order-refund/apply-stripe`).applyStripe(container, fakeStripe.refunds()[0].id)
      expect(await checks()).toEqual([])
      const second = await sweep(new Date(first.now.getTime() + 30 * 60_000))
      expect(await notes(sale)).toEqual([{ ...note, resolved: 'apply_stripe', resolvedAt: expect.any(String) }, { ...note, medusaMinor: 400, kind: 'match', at: second.now.toISOString() }])
      await issue(sale, 'succeeded')
      expect(await checks()).toEqual([])
    })
    it('a false clear reopens at the next sweep', async () => {
      const sale = await sell(3, 400, 1200)
      fakeStripe.addDashboardRefund(await intent(sale), 400)
      const first = await sweep()
      expect(await checks()).toMatchObject([{ paymentId: sale.card, kind: 'stripe_more', stripeMinor: 400, medusaMinor: 0 }])
      await issue(sale, 'succeeded')
      expect(await checks()).toEqual([])
      const second = await sweep(new Date(first.now.getTime() + 30 * 60_000))
      expect(await checks()).toMatchObject([{
        paymentId: sale.card, kind: 'stripe_more', stripeMinor: 800, medusaMinor: 400, checkedAt: second.now.toISOString(),
      }])
    })
  },
})
