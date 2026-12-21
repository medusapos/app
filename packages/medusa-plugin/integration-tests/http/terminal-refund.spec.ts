import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, FeatureFlag, Modules } from '@medusajs/framework/utils'
import { refundPaymentWorkflow } from '@medusajs/medusa/core-flows'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import { Migration20261210140000 } from '../../src/modules/tally-ledger/migrations/Migration20261210140000'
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
    const ledger = (id: string) => db()('tally_command').where({ id }).first()
    const resolve = (id: string, ...args: string[]) => require(`${built}/scripts/tally-ledger-resolve`).default({ container, args: [id, ...args] })
    const baseline = (orderId: string, refundId: string, ...flags: string[]) => require(`${built}/scripts/tally-refunds`).default({ container, args: ['baseline', orderId, refundId, ...flags, 'test reason'] })
    const workflow = () => require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')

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
    const medusa = (sale: Sale) => db()('refund').whereIn('payment_id', sale.ids).whereNull('deleted_at').orderBy('created_at').select('id', 'payment_id', 'amount')
    const amounts = async (sale: Sale) => (await medusa(sale)).map(part => [part.payment_id, Number(part.amount)])
    const applied = (totalMinor: number, byMethod: Record<string, number>) => ({ status: 'applied', refund: { totalMinor, byMethod } })
    async function nothingMoved(sale: Sale) {
      expect(await db()('tally_refund').where({ order_id: sale.orderId })).toEqual([])
      expect(await db()('return').where({ order_id: sale.orderId }).whereNull('deleted_at')).toEqual([])
      expect(await amounts(sale)).toEqual([])
      expect(fakeStripe.counters.refunds).toBe(0)
    }

    it('card sale refunded to card', async () => {
      const sale = await sell(1, 1000, 1000), item = refund(sale, 1, 1000)
      expect(await result(item)).toMatchObject(applied(1000, { external: 1000 }))
      expect(await amounts(sale)).toEqual([[sale.card, 10]])
      expect(fakeStripe.counters.refunds).toBe(1)
      const [{ id }] = await medusa(sale)
      expect(await row(item.id)).toMatchObject({ medusa_refund_id: id, medusa_refunds: [{ paymentId: sale.card, totalMinor: 1000, refundId: id }] })
    })
    it('split sale partial refund: card first then cash', async () => {
      const sale = await sell(), item = refund(sale, 2, 800)
      expect(await result(item)).toMatchObject(applied(800, { external: 600, cash: 200 }))
      expect(await amounts(sale)).toEqual([[sale.card, 6], [sale.system, 2]])
      expect((await row(item.id)).medusa_refund_id).toBe((await medusa(sale))[1].id)
      expect(fakeStripe.counters.refunds).toBe(1)
    })
    it("second refund uses the card leg's remainder", async () => {
      const sale = await sell()
      expect(await result(refund(sale, 1, 400))).toMatchObject(applied(400, { external: 400 }))
      expect(await amounts(sale)).toEqual([[sale.card, 4]])
      expect(await result(refund(sale, 2, 800))).toMatchObject(applied(800, { external: 200, cash: 600 }))
      expect(await amounts(sale)).toEqual([[sale.card, 4], [sale.card, 2], [sale.system, 6]])
      expect(fakeStripe.counters.refunds).toBe(2)
    })
    it('rounded cash + card refund keeps rounding on cash', async () => {
      const sale = await sell(1, 998, 600, 2), item = refund(sale, 1, 1000, 'original_method', 2)
      expect(await result(item)).toMatchObject(applied(1000, { external: 600, cash: 400 }))
      expect(await row(item.id)).toMatchObject({ refunds: [{ paymentId: sale.cardId, totalMinor: 600 }, { paymentId: sale.cashId, totalMinor: 400 }] })
      expect(Number((await row(item.id)).total_minor)).toBe(998)
      expect(await amounts(sale)).toEqual([[sale.card, 6], [sale.system, 3.98]])
      expect(fakeStripe.counters.refunds).toBe(1)
    })
    it('cash refund of the card part refused', async () => {
      const sale = await sell(5, 200)
      expect(await result(refund(sale, 5, 1000, 'cash'))).toMatchObject({ status: 'rejected', error: { code: 'order_state', message: 'Refund the card part to the card.', data: { reason: 'card_part_to_card' } } })
      await nothingMoved(sale)
    })
    it('cash refund within the cash part applied', async () => {
      const sale = await sell(5, 200)
      expect(await result(refund(sale, 2, 400, 'cash'))).toMatchObject(applied(400, { cash: 400 }))
      expect(await amounts(sale)).toEqual([[sale.system, 4]])
      expect(fakeStripe.counters.refunds).toBe(0)
    })
    it('non-till payment outside the allow-list is still refused', async () => {
      const sale = await sell(1, 1000, 0)
      await db()('order').where({ id: sale.orderId }).update({ metadata: '{}' })
      await db()('payment').where({ id: sale.system }).update({ provider_id: 'pp_paypal_paypal' })
      expect(await result(refund(sale, 1, 1000))).toMatchObject({ status: 'rejected', error: { code: 'order_state', data: { paymentProvider: 'pp_paypal_paypal' } } })
      await nothingMoved(sale)
    })
    it('uncaptured card leg is never refunded to the card', async () => {
      const sale = await sell(5, 200, 600, 0, true)
      expect(await result(refund(sale, 5, 1000))).toMatchObject({ status: 'rejected', error: { code: 'amount_mismatch' } })
      await nothingMoved(sale)
      expect(await result(refund(sale, 2, 400))).toMatchObject(applied(400, { cash: 400 }))
      expect(await amounts(sale)).toEqual([[sale.system, 4]])
      expect(fakeStripe.counters.refunds).toBe(0)
    })

    async function interruptCash(after: boolean) {
      const sale = await sell(), item = refund(sale, 2, 800), steps = workflow(), real = steps.moneyStep
      jest.spyOn(steps, 'moneyStep').mockImplementationOnce(real).mockImplementationOnce(async (...args) => {
        if (after) await real(...args)
        throw new Error('system refund interrupted')
      })
      expect(await send(item)).toMatchObject({ code: 'needs_admin', reason: 'money_unconfirmed' })
      const parked = await row(item.id)
      expect(parked).toMatchObject({ status: 'needs_admin', medusa_refund_id: null, medusa_refunds: [
        { paymentId: sale.card, refundId: (await medusa(sale))[0].id }, { paymentId: sale.system, startedAt: expect.any(String), refundId: null }] })
      expect(fakeStripe.counters.refunds).toBe(1)
      return { sale, item }
    }
    it('resume after the card refund pays only the rest', async () => {
      const { sale, item } = await interruptCash(false)
      expect(await amounts(sale)).toEqual([[sale.card, 6]])
      await resolve(item.id, 'resume', 'money-not-sent')
      expect(await ledger(item.id)).toMatchObject({ status: 'applied' })
      expect(await amounts(sale)).toEqual([[sale.card, 6], [sale.system, 2]])
      expect(fakeStripe.counters.refunds).toBe(1)
    })
    it('baseline refuses a refund that matches a pending split entry without hand-made', async () => {
      const { sale } = await interruptCash(true)
      expect(await amounts(sale)).toEqual([[sale.card, 6], [sale.system, 2]])
      const hand = (await medusa(sale))[1].id
      await expect(baseline(sale.orderId, hand)).rejects.toThrow('own money')
      await baseline(sale.orderId, hand, 'hand-made')
      expect((await db()('order').where({ id: sale.orderId }).first()).metadata.tally_refund_baselines).toMatchObject([{ refundId: hand, amountMinor: 200 }])
    })
    const outside = (sale: Sale) => refundPaymentWorkflow(container).run({ input: { payment_id: sale.card, amount: 0.01, note: 'by hand' } })
    async function pausedOutside() {
      const sale = await sell(), item = refund(sale, 1, 400), steps = workflow(), real = steps.receiveStep
      expect(await result(refund(sale, 1, 400, 'cash'))).toMatchObject(applied(400, { cash: 400 }))
      expect(await amounts(sale)).toEqual([[sale.system, 4]])
      let entered!: () => void, release!: () => void
      const reached = new Promise<void>(resolve => { entered = resolve }), gate = new Promise<void>(resolve => { release = resolve })
      jest.spyOn(steps, 'receiveStep').mockImplementationOnce(async (...args) => { entered(); await gate; return real(...args) })
      const run = send(item)
      try { await reached; await outside(sale); expect(fakeStripe.counters.refunds).toBe(1) } finally { release() }
      expect(await run).toMatchObject({ code: 'needs_admin', reason: 'refund_unrecorded' })
      expect(await ledger(item.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { reason: 'refund_unrecorded', message: expect.stringContaining(sale.card) } })
      expect(await amounts(sale)).toEqual([[sale.system, 4], [sale.card, 0.01]])
      expect(fakeStripe.counters.refunds).toBe(1)
      return { sale, item }
    }
    it('outside refund on the card payment parks, never pays twice', async () => { await pausedOutside() })
    it('resume parks after an outside card refund is baselined, then apply records the Admin refund', async () => {
      const { sale, item } = await pausedOutside()
      await baseline(sale.orderId, (await medusa(sale)).find(part => part.payment_id === sale.card)!.id)
      await resolve(item.id, 'resume')
      const parked = await ledger(item.id)
      expect(parked).toMatchObject({ status: 'needs_admin', needs_admin_reason: { step: 'refund' } })
      expect(parked.needs_admin_reason).not.toHaveProperty('reason')
      expect((await row(item.id)).received_at).toEqual(expect.any(Date))
      expect(await amounts(sale)).toEqual([[sale.system, 4], [sale.card, 0.01]])
      await refundPaymentWorkflow(container).run({ input: { payment_id: sale.card, amount: 4, note: 'by hand' } })
      await resolve(item.id, 'apply', (await medusa(sale))[2].id)
      expect(await ledger(item.id)).toMatchObject({ status: 'applied' })
      expect(await amounts(sale)).toEqual([[sale.system, 4], [sale.card, 0.01], [sale.card, 4]])
      expect(fakeStripe.counters.refunds).toBe(2)
    })
    it('outside card refund before the command is refused', async () => {
      const sale = await sell(), item = refund(sale, 1, 400)
      await outside(sale)
      expect(await result(item)).toMatchObject({ status: 'rejected', error: { code: 'order_state', data: { reason: 'refunded_outside_till' } } })
      expect(await row(item.id)).toBeUndefined()
      expect(await amounts(sale)).toEqual([[sale.card, 0.01]])
      expect(fakeStripe.counters.refunds).toBe(1)
    })
    async function parkCard(sale: Sale, item: ReturnType<typeof refund>, paid: boolean) {
      const steps = workflow(), real = steps.moneyStep
      jest.spyOn(steps, 'moneyStep').mockImplementationOnce(async (...args) => {
        if (paid) await real(...args)
        throw new Error('card refund interrupted')
      })
      expect(await send(item)).toMatchObject({ code: 'needs_admin', reason: 'money_unconfirmed' })
      expect((await row(item.id)).medusa_refunds[0]).toMatchObject({ paymentId: sale.card, startedAt: expect.any(String), refundId: null })
    }
    it('apply on the card entry records it, then resume pays only the cash', async () => {
      const sale = await sell(), item = refund(sale, 2, 800)
      await parkCard(sale, item, true)
      const [{ id }] = await medusa(sale)
      await expect(resolve(item.id, 'apply', id)).rejects.toThrow(`Recorded ${id} on payment ${sale.card}; run tally-ledger-resolve resume to finish the rest`)
      expect(await row(item.id)).toMatchObject({ status: 'needs_admin', medusa_refunds: [{ refundId: id }, { refundId: null }] })
      expect(await amounts(sale)).toEqual([[sale.card, 6]])
      await resolve(item.id, 'resume')
      expect(await ledger(item.id)).toMatchObject({ status: 'applied' })
      expect(await amounts(sale)).toEqual([[sale.card, 6], [sale.system, 2]])
      expect(fakeStripe.counters.refunds).toBe(1)
    })
    it('money-not-sent on a pending card entry, then resume pays the card once', async () => {
      const sale = await sell(), item = refund(sale, 1, 400)
      await parkCard(sale, item, false)
      expect(await amounts(sale)).toEqual([])
      expect(fakeStripe.counters.refunds).toBe(0)
      expect((await ledger(item.id)).needs_admin_reason.message).toContain('If Stripe shows the refund but Medusa does not, use tally-ledger-resolve adopt-stripe <re_id> <your name> to record that refund without sending money. Do not refund it again in Medusa Admin or use money-not-sent.')
      await resolve(item.id, 'resume', 'money-not-sent')
      expect(await ledger(item.id)).toMatchObject({ status: 'applied' })
      expect(await amounts(sale)).toEqual([[sale.card, 4]])
      expect(fakeStripe.counters.refunds).toBe(1)
    })
    it.each([
      { situation: 'unreadable Stripe with money-not-sent', stripeMinor: null, medusaMinor: 0, moneyNotSent: true },
      { situation: 'unreadable Stripe with plain resume', stripeMinor: null, medusaMinor: 0, moneyNotSent: false },
      { situation: 'a dashboard refund', stripeMinor: 400, medusaMinor: 0, moneyNotSent: true },
      { situation: 'an earlier failed Stripe refund', stripeMinor: 0, medusaMinor: 400, moneyNotSent: true },
    ])('pending card stays parked: $situation', async ({ stripeMinor, medusaMinor, moneyNotSent }) => {
      const sale = await sell(3, 400, 1200)
      if (medusaMinor === 400) {
        expect(await result(refund(sale, 1, 400))).toMatchObject(applied(400, { external: 400 }))
        fakeStripe.setRefundStatus(fakeStripe.refunds()[0].id, 'failed')
      }
      const item = refund(sale, 1, 400)
      await parkCard(sale, item, false)
      if (stripeMinor === null) fakeStripe.failNext('/v1/refunds', 'network')
      if (stripeMinor === 400) {
        const terminal = await db()('tally_terminal_payment').where({ client_payment_id: sale.cardId }).first('payment_intent_id')
        fakeStripe.addDashboardRefund(terminal.payment_intent_id, 400)
      }
      const before = await row(item.id), commandBefore = await ledger(item.id), amountsBefore = await amounts(sale), count = fakeStripe.counters.refunds
      const message = stripeMinor === null ? `Stripe could not be read for payment ${sale.card}` :
        `Stripe shows ${stripeMinor} refunded on payment ${sale.card}, Medusa ${medusaMinor}; check both in Medusa Admin and the Stripe dashboard`
      await expect(resolve(item.id, 'resume', ...(moneyNotSent ? ['money-not-sent'] : []))).rejects.toThrow(new Error(
        `Refund ${before.id}: ${message}; it stays parked; nothing written`))
      expect(await row(item.id)).toEqual(before)
      expect(await ledger(item.id)).toEqual(commandBefore)
      expect(await amounts(sale)).toEqual(amountsBefore)
      expect(fakeStripe.counters.refunds).toBe(count)
      if (stripeMinor === null && moneyNotSent) {
        await resolve(item.id, 'resume', 'money-not-sent')
        expect(await ledger(item.id)).toMatchObject({ status: 'applied' })
        expect(await amounts(sale)).toEqual([[sale.card, 4]])
        expect(fakeStripe.counters.refunds).toBe(1)
      }
    })
    it('refuses a cash-only remainder until Stripe can be read, then pays the cash part once', async () => {
      const { sale, item } = await interruptCash(false), before = await row(item.id), commandBefore = await ledger(item.id)
      fakeStripe.failNext('/v1/refunds', 'network')
      await expect(resolve(item.id, 'resume', 'money-not-sent')).rejects.toThrow(new Error(
        `Refund ${before.id}: Stripe could not be read for payment ${sale.card}; it stays parked; nothing written`))
      expect(await row(item.id)).toEqual(before)
      expect(await ledger(item.id)).toEqual(commandBefore)
      expect(await amounts(sale)).toEqual([[sale.card, 6]])
      expect(fakeStripe.counters.refunds).toBe(1)
      await resolve(item.id, 'resume', 'money-not-sent')
      expect(await ledger(item.id)).toMatchObject({ status: 'applied' })
      expect(await amounts(sale)).toEqual([[sale.card, 6], [sale.system, 2]])
      expect(fakeStripe.counters.refunds).toBe(1)
    })
    it('move refuses a refund whose card entry is recorded', async () => {
      const { sale, item } = await interruptCash(false), before = await row(item.id), commandBefore = await ledger(item.id)
      const { moveOrderRefund } = require(`${built}/workflows/tally-order-refund/admin`) as typeof import('../../src/workflows/tally-order-refund/admin')
      await expect(moveOrderRefund(container, item.id)).rejects.toThrow(`already records ${before.medusa_refunds[0].refundId}; its money has moved`)
      expect(await row(item.id)).toEqual(before)
      expect(await ledger(item.id)).toEqual(commandBefore)
      expect(await amounts(sale)).toEqual([[sale.card, 6]])
      expect(fakeStripe.counters.refunds).toBe(1)
    })
    it('split sale remainder: 3 × 0.99 ex 19% refunds 3.53 in total, card first', async () => {
      const sale = await sell(3, 99, 200, 0, false, false), first = refund(sale, 1, 117)
      expect(await result(first)).toMatchObject(applied(117, { external: 117 }))
      const [{ id }] = await medusa(sale)
      await db().transaction(async trx => {
        await trx.raw('create schema refund_backfill; alter table public.refund set schema refund_backfill; set local search_path to refund_backfill, public')
        await trx('tally_refund').where({ command_id: first.id }).update({ medusa_refunds: '[]' })
        const migration = new Migration20261210140000(undefined as never, undefined as never)
        await migration.up()
        for (const sql of migration.getQueries()) await trx.raw(sql as string)
        expect((await trx('tally_refund').where({ command_id: first.id }).first()).medusa_refunds).toMatchObject([{ paymentId: sale.card, totalMinor: 117, refundId: id }])
        await trx.raw('alter table refund set schema public; drop schema refund_backfill')
      })
      expect(await result(refund(sale, 1, 118))).toMatchObject(applied(118, { external: 83, cash: 35 }))
      expect(await result(refund(sale, 1, 118))).toMatchObject(applied(118, { cash: 118 }))
      expect(await amounts(sale)).toEqual([[sale.card, 1.17], [sale.card, 0.83], [sale.system, 0.35], [sale.system, 1.18]])
      expect(fakeStripe.counters.refunds).toBe(2)
    })
    function paused(step: 'moneyStep') {
      const steps = workflow(), original = steps[step]
      let entered!: () => void, release!: () => void
      const reached = new Promise<void>(resolve => { entered = resolve }), gate = new Promise<void>(resolve => { release = resolve })
      jest.spyOn(steps, step).mockImplementationOnce(async (...args) => { entered(); await gate; return original(...args) })
      return { reached, release }
    }
    const ageClaim = (id: string) => db()('tally_command').where({ id }).update({ updated_at: db().raw("now() - interval '1 hour'") })
    const lockHolders = async (orderId: string): Promise<number[]> => (await db().raw(`select pid from pg_locks where locktype = 'advisory' and granted and objsubid = 2
      and database = (select oid from pg_database where datname = current_database()) and classid = hashtext('tally_refund')::oid
      and objid = hashtext(?)::oid`, [orderId])).rows.map((entry: { pid: number }) => entry.pid)
    async function terminateHolder(orderId: string) {
      const pids = await lockHolders(orderId)
      expect(pids).toHaveLength(1)
      expect((await db().raw('select pg_terminate_backend(?) as ended', [pids[0]])).rows[0].ended).toBe(true)
      for (let attempt = 0; attempt < 50 && (await lockHolders(orderId)).length; attempt++) await new Promise(done => setTimeout(done, 100))
      expect(await lockHolders(orderId)).toEqual([])
    }
    it('a lost lock after the card refund still records its refund id', async () => {
      const sale = await sell(), item = refund(sale, 2, 800), pause = paused('moneyStep'), first = send(item)
      try {
        await pause.reached
        await terminateHolder(sale.orderId)
        await ageClaim(item.id)
        expect(await send(item)).toMatchObject({ code: 'needs_admin', reason: 'money_unconfirmed' })
      } finally { pause.release(); await first }
      expect(await amounts(sale)).toEqual([[sale.card, 6]])
      expect(await row(item.id)).toMatchObject({ status: 'needs_admin', medusa_refunds: [
        { paymentId: sale.card, refundId: (await medusa(sale))[0].id }, { paymentId: sale.system, startedAt: null, refundId: null }] })
      await resolve(item.id, 'resume')
      expect(await ledger(item.id)).toMatchObject({ status: 'applied' })
      expect(await amounts(sale)).toEqual([[sale.card, 6], [sale.system, 2]])
      expect(fakeStripe.counters.refunds).toBe(1)
    })
    it("card cap leaves out another refund's pending card entry", async () => {
      const sale = await sell(4, 300, 900), pending = refund(sale, 1, 300)
      await parkCard(sale, pending, false)
      await refundPaymentWorkflow(container).run({ input: { payment_id: sale.card, amount: 2, note: 'by hand' } })
      await baseline(sale.orderId, (await medusa(sale))[0].id)
      expect(await result(refund(sale, 2, 600))).toMatchObject(applied(600, { external: 400, cash: 200 }))
      expect(await amounts(sale)).toEqual([[sale.card, 2], [sale.card, 4], [sale.system, 2]])
      expect(fakeStripe.counters.refunds).toBe(2)
    })
    it('till order with a Stripe payment that has no terminal row is refused', async () => {
      const sale = await sell()
      expect(await db()('tally_terminal_payment').where({ client_payment_id: sale.cardId }).delete()).toBe(1)
      expect(await result(refund(sale, 2, 800))).toMatchObject({ status: 'rejected', error: { code: 'order_state',
        message: "This sale was paid through pp_stripe_terminal, which the till can't refund. Refund it in Medusa Admin.", data: { paymentProvider: 'pp_stripe_terminal' } } })
      await nothingMoved(sale)
    })
    it('migration backfills one entry per recorded refund', async () => {
      const sale = await sell(1, 1000, 0), item = refund(sale, 1, 1000)
      expect(await result(item)).toMatchObject(applied(1000, { cash: 1000 }))
      await db()('tally_refund').where({ command_id: item.id }).update({ medusa_refunds: '[]' })
      const migration = new Migration20261210140000(undefined as never, undefined as never)
      await migration.up()
      for (const sql of migration.getQueries()) await db().raw(sql as string)
      const backfilled = await row(item.id)
      expect(backfilled.medusa_refunds).toEqual([{ paymentId: sale.system, refundId: (await medusa(sale))[0].id, totalMinor: 1000, startedAt: expect.any(String) }])
      expect(new Date(backfilled.medusa_refunds[0].startedAt)).toEqual(backfilled.money_started_at)
    })
  },
})
