import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { beginOrderEditOrderWorkflow, confirmOrderEditRequestWorkflow, orderEditAddNewItemWorkflow, refundPaymentWorkflow } from '@medusajs/core-flows'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, FeatureFlag, Modules } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import { fakeStripe, installFakeStripeFetch } from '../fake-stripe'
import { expectNoAmountToPay } from './money-not-sent-harness'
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

    const db = () => container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    const command = (type: string, payload: Record<string, unknown>, version = 1) => ({ id: randomUUID(), type, version, payload, createdAt: openedAt, deviceId: 'test-refund', attempt: 1 })
    const send = async (item: ReturnType<typeof command>) => (await api.post('/tally/v1/commands', { commands: [item] }, { headers, validateStatus: () => true })).data
    const result = async (item: ReturnType<typeof command>) => (await send(item)).results[0]

    async function sell(cardMinor = 1200, currency = 'EUR', pricesIncludeTax = true) {
      const sessionId = randomUUID(), registerId = randomUUID(), clientLineId = randomUUID(), cardId = randomUUID()
      expect(await result(command('register.session.open', { sessionId, registerId, openedAt, countedFloatMinor: 100 }))).toMatchObject({ status: 'applied' })
      const unitPriceMinor = pricesIncludeTax ? 400 : 99, lineMinor = 3 * unitPriceMinor
      const totalMinor = pricesIncludeTax ? lineMinor : Math.round(lineMinor * 1.19)
      const subtotalMinor = pricesIncludeTax ? Math.round(totalMinor / 1.19) : lineMinor, taxMinor = totalMinor - subtotalMinor
      const { data: collect } = await api.post('/tally/v1/terminal/collect', { clientPaymentId: cardId, amountMinor: cardMinor, currency: currency.toLowerCase(), readerId: 'tmr_A' }, { headers })
      expect(collect).toMatchObject({ ok: true, state: 'pending' })
      fakeStripe.present('tmr_A', '4242424242424242')
      const query = new URLSearchParams({ clientPaymentId: cardId, paymentIntentId: collect.paymentIntentId })
      expect((await api.get(`/tally/v1/terminal/status?${query}`, { headers })).data).toMatchObject({ ok: true, state: 'authorized' })
      const sale = await result(command('order.create', { clientOrderId: randomUUID(), createdAt: openedAt, currency, pricesIncludeTax, sessionId,
        lines: [{ clientLineId, variantId: data.variantA, quantity: 3, unitPriceMinor }], subtotalMinor, taxMinor, totalMinor,
        payments: [{ clientPaymentId: cardId, method: 'external', amountMinor: cardMinor, reference: collect.paymentIntentId },
          ...(cardMinor < totalMinor ? [{ clientPaymentId: randomUUID(), method: 'cash', amountMinor: totalMinor - cardMinor }] : [])],
        display: { currency, exponent: currency === 'JPY' ? 0 : 2, taxInclusive: pricesIncludeTax, subtotalMinor: lineMinor, discountMinor: 0, taxMinor, totalMinor,
          orderDiscountMinor: 0, lines: [{ clientLineId, amountMinor: lineMinor, discounts: [] }] },
        taxByRate: [{ ratePpm: 190000, code: 'VAT', netMinor: subtotalMinor, taxMinor, grossMinor: totalMinor }] }, 3))
      expect(sale).toMatchObject({ status: 'applied', serverRefs: { totalMinor } })
      const orderId: string = sale.serverRefs.orderId
      const { data: [order] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'order', filters: { id: orderId },
        fields: ['items.id', 'payment_collections.payments.id', 'payment_collections.payments.provider_id'] })
      const live = order.payment_collections!.flatMap(collection => collection!.payments!)
      const card = live.find(part => part?.provider_id === 'pp_stripe_terminal')!.id
      return { orderId, sessionId, registerId, lineId: order.items![0]!.id, card, pi: collect.paymentIntentId as string,
        ids: live.map(part => part!.id), cash: live.find(part => part?.provider_id === 'pp_system_default')?.id }
    }
    type Sale = Awaited<ReturnType<typeof sell>>
    function refund(sale: Sale, adjustment = false, totalMinor = 400, quantity = 1) {
      return command('order.refund', { clientRefundId: randomUUID(), orderId: sale.orderId, sessionId: sale.sessionId, registerId: sale.registerId,
        lines: adjustment ? [] : [{ orderLineId: sale.lineId, quantity, restock: true }], shippingMinor: 0, adjustmentMinor: adjustment ? totalMinor : 0, totalMinor,
        destination: 'original_method', reason: 'Wrong size', createdAt: openedAt })
    }

    const resolve = (id: string, ...args: string[]) => require(`${built}/scripts/tally-ledger-resolve`).default({ container, args: [id, ...args] })
    const apply = (id: string) => require(`${built}/scripts/tally-refunds`).default({ container, args: ['apply-stripe', id] })
    const adopt = (commandId: string, stripeRefundId: string, who = 'Alex Smith', now?: Date) =>
      require(`${built}/workflows/tally-order-refund/adopt-stripe`).adoptStripeRefund(container, { commandId, stripeRefundId, who, now })
    const summary = async (sale: Sale) => JSON.parse(JSON.stringify((await container.resolve(Modules.ORDER).retrieveOrder(sale.orderId, { relations: ['summary'] })).summary))
    async function snapshot(sale: Sale) {
      const order = { order_id: sale.orderId }
      return {
        refunds: await db()('refund').whereIn('payment_id', sale.ids).orderBy('id'),
        collections: await db()('payment_collection').whereIn('id', db()('payment').whereIn('id', sale.ids).select('payment_collection_id')).orderBy('id'),
        transactions: await db()('order_transaction').where(order).orderBy('id'),
        summaries: await db()('order_summary').where(order).orderBy('id'),
        credits: await db()('order_credit_line').where(order).orderBy('id'),
        tally: await db()('tally_refund').where(order).orderBy('id'),
        commands: await db()('tally_command').whereIn('id', db()('tally_refund').where(order).select('command_id')).orderBy('id'),
        metadata: (await db()('order').where({ id: sale.orderId }).first('metadata')).metadata,
      }
    }
    async function lose(sale: Sale, adjustment = false, totalMinor = 400, quantity = 1) {
      const item = refund(sale, adjustment, totalMinor, quantity), before = fakeStripe.refunds()
      fakeStripe.loseNextRefund()
      expect(await send(item)).toMatchObject({ code: 'needs_admin', reason: 'money_unconfirmed' })
      const refunds = fakeStripe.refunds()
      expect(refunds).toHaveLength(before.length + 1)
      const re = refunds[before.length], row = await db()('tally_refund').where({ command_id: item.id }).first()
      expect(re.payment_intent).toBe(sale.pi)
      expect(row.status).toBe('needs_admin')
      return { id: item.id, row, re }
    }
    async function refused(sale: Sale, run: () => Promise<unknown>, message: string) {
      const before = await snapshot(sale), stripe = fakeStripe.refunds()
      const error = await run().then(() => null, (err: Error) => err)
      expect(error).toBeInstanceOf(Error)
      expect(error!.message).toContain(message)
      expect(error!.message).toMatch(/; nothing written$/)
      expect(await snapshot(sale)).toEqual(before)
      expect(fakeStripe.refunds()).toEqual(stripe)
    }
    async function admin(sale: Sale) {
      await refundPaymentWorkflow(container).run({ input: { payment_id: sale.card, amount: 4 } })
      const refunds = (await snapshot(sale)).refunds
      expect(refunds).toHaveLength(1)
      return refunds[0].id as string
    }

    // Pins the installed @medusajs/payment and @medusajs/payment-stripe. If the key changes, adopt-stripe refuses everything.
    it('K1 a till card refund sends the Medusa refund id as the Stripe idempotency key', async () => {
      const sale = await sell()
      expect(await result(refund(sale))).toMatchObject({ status: 'applied' })
      const rows = await db()('refund').where({ payment_id: sale.card }).select('id')
      expect(rows).toHaveLength(1)
      expect(rows[0].id).toMatch(/^ref_/)
      const refunds = fakeStripe.refunds()
      expect(refunds).toHaveLength(1)
      expect(fakeStripe.refundKey(refunds[0].id)).toBe(rows[0].id)
      const { stripeTerminal } = require(`${built}/modules/tally-terminal/stripe-terminal`)
      const { refundIdempotencyKey } = require(`${built}/modules/tally-terminal/refund-event`)
      expect(await refundIdempotencyKey(stripeTerminal('sk_test_x'), refunds[0])).toBe(rows[0].id)
    })

    it('K2 losing the answer parks the refund with one Stripe refund and no Medusa refund row', async () => {
      const sale = await sell()
      fakeStripe.loseNextRefund()
      expect(await send(refund(sale))).toMatchObject({ code: 'needs_admin', reason: 'money_unconfirmed' })
      expect(await db()('refund').where({ payment_id: sale.card })).toHaveLength(0)
      const refunds = fakeStripe.refunds()
      expect(refunds).toHaveLength(1)
      const key = fakeStripe.refundKey(refunds[0].id)
      expect(key).toMatch(/^ref_/)
      expect(await db()('refund').where({ id: key })).toHaveLength(0)
    })

    it('C1 matches an ordinary till card refund on the same returned sale', async () => {
      const twin = await sell(), sale = await sell()
      expect(await result(refund(twin))).toMatchObject({ status: 'applied' })
      const { id, re } = await lose(sale), stripe = fakeStripe.refunds()
      expect((await summary(sale)).pending_difference).toBe(-4)
      const outcome = await adopt(id, re.id)
      expect(outcome).toEqual({ orderId: sale.orderId, paymentId: sale.card, amountMinor: 400, currencyCode: 'eur', partial: false, refundId: expect.stringMatching(/^ref_/) })
      const after = await snapshot(sale), ordinary = await snapshot(twin)
      expect(after.refunds).toHaveLength(1)
      expect(after.refunds[0]).toMatchObject({ id: outcome.refundId, amount: ordinary.refunds[0].amount, raw_amount: ordinary.refunds[0].raw_amount })
      expect(after.collections[0].refunded_amount).toBe(ordinary.collections[0].refunded_amount)
      expect(after.transactions.filter(t => t.reference === 'refund')).toMatchObject([{ reference_id: outcome.refundId, amount: '-4' }])
      expect(after.credits).toEqual([])
      expect(after.summaries.map(s => s.totals)).toEqual(ordinary.summaries.map(s => s.totals))
      expect(await summary(sale)).toEqual(await summary(twin))
      expect(after.tally).toMatchObject([{ status: 'applied', medusa_refund_id: outcome.refundId, medusa_refunds: [{ refundId: outcome.refundId }] }])
      expect(after.commands).toMatchObject([{ id, status: 'applied', needs_admin_reason: null, result: { id, status: 'applied', refund: { totalMinor: 400, byMethod: { external: 400 } } } }])
      expect(fakeStripe.refunds()).toEqual(stripe)
    })

    it('C2 adds exactly one credit line for an adjustment with no goods and nothing owed', async () => {
      const sale = await sell(), { id, re } = await lose(sale, true), stripe = fakeStripe.refunds()
      expect((await summary(sale)).pending_difference).toBe(0)
      const outcome = await adopt(id, re.id), after = await snapshot(sale)
      expect(after.credits).toHaveLength(1)
      expect(after.credits[0]).toMatchObject({ reference: 'refund', reference_id: outcome.refundId, amount: '4' })
      expect(outcome).toMatchObject({ partial: false, creditLine: { id: after.credits[0].id, amountMinor: 400 } })
      expect(after.commands).toMatchObject([{ status: 'applied' }])
      expect(after.refunds[0].metadata.tally_credit_line).toMatchObject({ status: 'done', creditLineId: after.credits[0].id })
      expect(fakeStripe.refunds()).toEqual(stripe)
    })

    function cashStillOpen(sale: Sale, id: string, refundId: string) {
      return `Already recorded for this refund: Medusa refund ${refundId} on payment ${sale.card}. 1 of its 2 payments is not recorded yet: ${sale.cash}. ` +
        `If Medusa already shows this refund's money on that payment, record it with tally-ledger-resolve ${id} apply <medusaRefundId>. ` +
        'If the customer already got any of the rest another way, for example in cash from the drawer or by bank transfer, do not run resume; leave this refund parked. ' +
        `The one exception is cash the till already handed over for payment ${sale.cash}: that is Medusa's manual payment, so resume only records its refund and sends no money. ` +
        `Otherwise run tally-ledger-resolve ${id} resume before the register session closes: it pays or records what is still open, or says what to check first.`
    }

    it('C3 records the card part and leaves only the cash for resume', async () => {
      const sale = await sell(200), { id, re } = await lose(sale), stripe = fakeStripe.refunds()
      const { needs_admin_reason } = await db()('tally_command').where({ id }).first('needs_admin_reason')
      const outcome = await adopt(id, re.id), partial = await snapshot(sale)
      const message = cashStillOpen(sale, id, outcome.refundId)
      expect(outcome.message).toBe(message)
      expectNoAmountToPay(outcome.message)
      expect(partial.commands[0].needs_admin_reason).toEqual({ ...needs_admin_reason, message })
      expectNoAmountToPay(partial.commands[0].needs_admin_reason.message)
      expect(outcome).toMatchObject({ partial: true, paymentId: sale.card, amountMinor: 200 })
      expect(partial.refunds).toMatchObject([{ id: outcome.refundId, payment_id: sale.card, amount: '2' }])
      expect(partial.commands).toMatchObject([{ status: 'needs_admin' }])
      expect(partial.tally).toMatchObject([{ status: 'needs_admin', medusa_refund_id: null, medusa_refunds: [
        { paymentId: sale.card, refundId: outcome.refundId }, { paymentId: sale.cash, refundId: null, startedAt: null },
      ] }])
      expect(fakeStripe.refunds()).toEqual(stripe)
      await resolve(id, 'resume')
      const after = await snapshot(sale)
      expect(after.refunds).toHaveLength(2)
      expect(after.refunds).toContainEqual(partial.refunds[0])
      expect(after.refunds).toContainEqual(expect.objectContaining({ payment_id: sale.cash, amount: '2' }))
      expect(after.commands).toMatchObject([{ status: 'applied', result: { refund: { byMethod: { cash: 200, external: 200 } } } }])
      expect(after.tally).toMatchObject([{ status: 'applied' }])
      expect(fakeStripe.refunds()).toEqual(stripe)
    })

    it('C3 prints the partial refund message after the adoption receipt', async () => {
      const sale = await sell(200), { id, re } = await lose(sale)
      const log = jest.spyOn(container.resolve(ContainerRegistrationKeys.LOGGER), 'info')
      try {
        await resolve(id, 'adopt-stripe', re.id, 'Alex Smith')
        const [recorded] = (await snapshot(sale)).refunds
        const printed = log.mock.calls.at(-1)?.[0]
        expect(printed).toBe(cashStillOpen(sale, id, recorded.id))
        expectNoAmountToPay(printed!)
      } finally { log.mockRestore() }
    })

    it('C3b rolls back a partial adoption when the command leaves needs_admin', async () => {
      const sale = await sell(200), { id, re } = await lose(sale), before = await snapshot(sale)
      let adopting: Promise<Error | null> | undefined
      try {
        await db().transaction(async blocker => {
          expect(await blocker('tally_command').where({ id }).update({ status: 'in_progress' })).toBe(1)
          const { rows: [{ pid }] } = await blocker.raw('select pg_backend_pid() as pid')
          adopting = adopt(id, re.id).then(() => null, (err: Error) => err)
          const deadline = Date.now() + 5000
          while (!await db()('pg_stat_activity').where({ wait_event_type: 'Lock' }).where('query', 'ilike', 'update "tally_command" %')
            .whereRaw('? = any(pg_blocking_pids(pid))', [pid]).first('pid')) {
            if (Date.now() >= deadline) throw new Error(`Timed out waiting for adopt to block on command ${id}`)
            await new Promise(resolve => setTimeout(resolve, 25))
          }
        })
        expect(await adopting).toEqual(new Error(`Command ${id}, Stripe refund ${re.id}: The command changed while resolving; try again; nothing written`))
      } finally { await adopting }
      expect(await snapshot(sale)).toEqual({ ...before, commands: [{ ...before.commands[0], status: 'in_progress' }] })
    })

    it('C3c names the open payment when the credit line fails after a partial adoption', async () => {
      const sale = await sell(600), { id, re } = await lose(sale, true, 1200)
      try {
        await db().raw('create function reject_adopt() returns trigger language plpgsql as $$ begin new.version := null; return new; end; $$')
        await db().raw('create trigger reject_adopt before insert on order_change for each row execute function reject_adopt()')
        const error = await adopt(id, re.id).then(() => null, (err: Error) => err)
        const after = await snapshot(sale)
        expect(after.refunds).toMatchObject([{ payment_id: sale.card, amount: '6', metadata: { stripe_refund_id: re.id } }])
        const refundId = after.refunds[0].id, message = cashStillOpen(sale, id, refundId)
        expect(after.tally).toMatchObject([{ status: 'needs_admin', medusa_refunds: [
          { paymentId: sale.card, refundId }, { paymentId: sale.cash, refundId: null },
        ] }])
        expect(after.commands).toMatchObject([{ id, status: 'needs_admin', needs_admin_reason: { message } }])
        expect(error).toEqual(new Error(`Medusa refund ${refundId} is recorded; credit line pending, run tally-refunds apply-stripe ${re.id}: ` +
          `Cannot set field 'version' of Order change to null. The refund is still parked. Read this before you run resume: ${message}`))
        expectNoAmountToPay(error.message)
      } finally {
        await db().raw('drop trigger if exists reject_adopt on order_change')
        await db().raw('drop function if exists reject_adopt()')
      }
    })

    it('C4 leaves an earlier till card refund and its rows unchanged', async () => {
      const sale = await sell()
      expect(await result(refund(sale))).toMatchObject({ status: 'applied' })
      const before = await snapshot(sale), { id, re } = await lose(sale), stripe = fakeStripe.refunds()
      expect(await adopt(id, re.id)).toMatchObject({ partial: false })
      const after = await snapshot(sale)
      expect(after.refunds).toHaveLength(2)
      for (const key of ['refunds', 'transactions', 'commands', 'tally'] as const)
        expect(after[key]).toEqual(expect.arrayContaining(before[key]))
      expect(after.commands).toContainEqual(expect.objectContaining({ id, status: 'applied' }))
      expect(fakeStripe.refunds()).toEqual(stripe)
    })

    it('C5 keeps a move out of a closed session when resume stops, then adopts in the new session', async () => {
      const sale = await sell(), { id, row, re } = await lose(sale), stripe = fakeStripe.refunds()
      const at = '2026-01-01T10:00:00.000Z', sessionId = randomUUID()
      expect(await result(command('register.session.transition', { sessionId: sale.sessionId, status: 'closed', at,
        counted: { cash: 100, external: 1200 } }))).toMatchObject({ status: 'applied' })
      await refused(sale, () => adopt(id, re.id), `Session ${sale.sessionId} cannot take money. Run tally-ledger-resolve ${id} move`)
      expect(await result(command('register.session.open', { sessionId, registerId: sale.registerId, openedAt: at, countedFloatMinor: 100 })))
        .toMatchObject({ status: 'applied' })
      const before = await snapshot(sale)
      await expect(resolve(id, 'move', sessionId)).rejects.toThrow(`Refund ${row.id}: Stripe shows 400 refunded on payment ${sale.card}, Medusa 0`)
      const moved = await snapshot(sale)
      expect(moved).toEqual({ ...before, tally: [{ ...row, session_id: sessionId, updated_at: expect.any(Date) }],
        metadata: { ...before.metadata, tally_refund_moves: [{ commandId: id, refundId: row.id, fromSessionId: sale.sessionId, toSessionId: sessionId, at: expect.any(String) }] } })
      expect(fakeStripe.refunds()).toEqual(stripe)
      const outcome = await adopt(id, re.id)
      expect((await snapshot(sale)).tally).toMatchObject([{ id: row.id, status: 'applied', session_id: sessionId, medusa_refund_id: outcome.refundId }])
      expect(fakeStripe.refunds()).toEqual(stripe)
    })

    it.each([
      ['C6', 'EUR', false, 353, 3, 353, '3.53'],
      ['C7', 'JPY', true, 1200, 1, 400, '400'],
    ] as const)('%s adopts the exact %s amount from Stripe through the order transaction', async (_tag, currency, inclusive, paid, quantity, minor, major) => {
      if (currency === 'JPY') await container.resolve(Modules.REGION).updateRegions(data.regionId, { currency_code: 'jpy' })
      const sale = await sell(paid, currency, inclusive), { id, re } = await lose(sale, false, minor, quantity)
      const stripe = fakeStripe.refunds(), currencyCode = currency.toLowerCase()
      expect(fakeStripe.intent(sale.pi)).toMatchObject({ amount: paid, currency: currencyCode })
      expect(re).toMatchObject({ amount: minor, currency: currencyCode })
      const outcome = await adopt(id, re.id), after = await snapshot(sale)
      expect(outcome).toMatchObject({ amountMinor: minor, currencyCode, partial: false })
      expect(after.refunds).toMatchObject([{ id: outcome.refundId, amount: major, raw_amount: { value: major } }])
      expect(after.collections).toMatchObject([{ refunded_amount: major }])
      expect(after.transactions.filter(t => t.reference === 'refund')).toMatchObject([{ reference_id: outcome.refundId, amount: `-${major}`, currency_code: currencyCode }])
      expect(after.commands).toMatchObject([{ status: 'applied', result: { refund: { totalMinor: minor, byMethod: { external: minor } } } }])
      expect(fakeStripe.refunds()).toEqual(stripe)
    })

    it('C8 adopts while counting without a filed closure', async () => {
      const sale = await sell(), { id, re } = await lose(sale), stripe = fakeStripe.refunds()
      expect(await result(command('register.session.transition', { sessionId: sale.sessionId, status: 'counting', at: '2026-01-01T10:00:00.000Z' })))
        .toMatchObject({ status: 'applied' })
      expect(await db()('tally_register_closure').where({ session_id: sale.sessionId })).toEqual([])
      const outcome = await adopt(id, re.id)
      expect((await snapshot(sale)).tally).toMatchObject([{ status: 'applied', session_id: sale.sessionId, medusa_refund_id: outcome.refundId }])
      expect(fakeStripe.refunds()).toEqual(stripe)
    })

    it.each(['another sale', 'two recorded payments'])('R1 refuses a PaymentIntent with %s', async scenario => {
      const sale = await sell(), other = await sell(), { id, re } = await lose(sale)
      if (scenario === 'two recorded payments')
        expect(await db()('tally_terminal_payment').where({ payment_intent_id: other.pi, state: 'recorded' }).update({ payment_intent_id: sale.pi })).toBe(1)
      const target = scenario === 'another sale' ? (await lose(other)).re : re
      const before = await snapshot(other)
      await refused(sale, () => adopt(id, target.id), `PaymentIntent ${target.payment_intent} must have exactly one recorded till payment on order ${sale.orderId}`)
      expect(await snapshot(other)).toEqual(before)
    })
    it('R2 refuses one minor unit more', async () => {
      const sale = await sell(), { id, row } = await lose(sale)
      const other = fakeStripe.addDashboardRefund(sale.pi, 401)
      await refused(sale, () => adopt(id, other.id), `Stripe shows 401, refund ${row.id} has 400 on payment ${sale.card}`)
    })
    it('R3 refuses a different currency', async () => {
      const sale = await sell(), { id } = await lose(sale)
      const other = fakeStripe.addDashboardRefund(sale.pi, 400, { currency: 'usd' })
      await refused(sale, () => adopt(id, other.id), `Stripe shows usd, payment ${sale.card} is in eur`)
    })
    it.each(['pending', 'requires_action', 'failed', 'canceled'])('R4 refuses %s', async status => {
      const sale = await sell(), { id, re } = await lose(sale)
      fakeStripe.setRefundStatus(re.id, status)
      const message = status === 'pending' || status === 'requires_action'
        ? `Still ${status}; run tally-ledger-resolve ${id} adopt-stripe ${re.id} Alex Smith again after it succeeds`
        : `The refund is ${status}, not succeeded`
      await refused(sale, () => adopt(id, re.id), message)
    })
    it.each([-61, 301])('R5 refuses creation %i seconds from the start', async seconds => {
      const sale = await sell(), { id, re, row } = await lose(sale), start = row.medusa_refunds[0].startedAt
      fakeStripe.setRefundCreated(re.id, Math.floor(Date.parse(start) / 1000) + seconds)
      await refused(sale, () => adopt(id, re.id), `Created outside -60 s/+5 min of refund ${row.id} starting at ${start}`)
    })
    it('R6 directs a Dashboard UUID to apply-stripe', async () => {
      const sale = await sell(), { id } = await lose(sale), other = fakeStripe.addDashboardRefund(sale.pi, 400)
      await refused(sale, () => adopt(id, other.id), `Medusa did not make this refund; use tally-refunds apply-stripe ${other.id}`)
    })
    it('R7 directs a live key to apply with the Medusa refund id', async () => {
      const sale = await sell(), { id } = await lose(sale), key = await admin(sale)
      const paid = fakeStripe.refunds().find(r => fakeStripe.refundKey(r.id) === key)!
      await refused(sale, () => adopt(id, paid.id), `use tally-ledger-resolve ${id} apply ${key}`)
    })
    it('R8 refuses a key whose Medusa refund was soft-deleted', async () => {
      const sale = await sell(), { id } = await lose(sale), key = await admin(sale)
      const paid = fakeStripe.refunds().find(r => fakeStripe.refundKey(r.id) === key)!
      await db()('refund').where({ id: key }).update({ deleted_at: db().fn.now() })
      await refused(sale, () => adopt(id, paid.id), `Medusa refund ${key} was deleted; it needs a manual correction`)
    })
    it.each(['missing', 'duplicate', 'keyless'] as const)('R9 refuses a %s event', async mode => {
      const sale = await sell(), { id, re } = await lose(sale)
      fakeStripe.setRefundEvent(re.id, mode)
      await refused(sale, () => adopt(id, re.id), 'Stripe cannot prove the idempotency key. The refund may be more than 30 days old, the event missing or the API key without read access to Events')
    })
    it('R10 refuses either of two lost refunds of the same amount', async () => {
      const sale = await sell(), { id } = await lose(sale)
      fakeStripe.loseNextRefund()
      await expect(refundPaymentWorkflow(container).run({ input: { payment_id: sale.card, amount: 4 } }))
        .rejects.toMatchObject({ message: expect.stringContaining('An error occurred in refundPayment') })
      const refunds = fakeStripe.refunds()
      expect(refunds).toHaveLength(2)
      expect((await snapshot(sale)).refunds).toEqual([])
      for (const re of refunds) await refused(sale, () => adopt(id, re.id), `Cannot distinguish the unrecorded refunds of 400 on ${sale.pi}`)
    })
    it('R11 applies the Dashboard refund first, then adopts the lost till refund of the same amount', async () => {
      const sale = await sell(), { id, re } = await lose(sale), other = fakeStripe.addDashboardRefund(sale.pi, 400)
      const stripe = fakeStripe.refunds()
      await refused(sale, () => adopt(id, re.id), `Another refund of 400 on ${sale.pi} was made outside Medusa; run tally-refunds apply-stripe ${other.id} first`)
      await apply(other.id)
      const applied = await snapshot(sale)
      expect(applied.refunds).toMatchObject([{ metadata: { source: 'stripe_dashboard', stripe_refund_id: other.id } }])
      expect(applied.commands).toMatchObject([{ id, status: 'needs_admin' }])
      const { refundId } = await adopt(id, re.id), after = await snapshot(sale)
      expect(after.refunds).toHaveLength(2)
      expect(after.refunds).toContainEqual(applied.refunds[0])
      expect(after.refunds.find(r => r.id === refundId)).toMatchObject({ metadata: { source: 'till_adopted', stripe_refund_id: re.id } })
      expect(after.commands).toMatchObject([{ id, status: 'applied' }])
      expect(fakeStripe.refunds()).toEqual(stripe)
    })
    it('R21 refuses the Dashboard refund while a lost till refund of the same amount is in progress, then applies it once parked', async () => {
      const sale = await sell(), { id, row } = await lose(sale), other = fakeStripe.addDashboardRefund(sale.pi, 400)
      expect(await db()('tally_refund').where({ id: row.id }).update({ status: 'in_progress' })).toBe(1)
      expect(await db()('tally_command').where({ id }).update({ status: 'in_progress' })).toBe(1)
      await refused(sale, () => apply(other.id), `Refund ${row.id} of command ${id} has 400 on payment ${sale.card} not recorded, and Stripe refund ${other.id} may be its money; settle that refund first, see the operator docs`)
      expect((await snapshot(sale)).refunds).toEqual([])
      expect(await db()('tally_refund').where({ id: row.id }).update({ status: 'needs_admin' })).toBe(1)
      expect(await db()('tally_command').where({ id }).update({ status: 'needs_admin' })).toBe(1)
      await apply(other.id)
      expect((await snapshot(sale)).refunds).toMatchObject([{ metadata: { source: 'stripe_dashboard', stripe_refund_id: other.id } }])
    })
    it('R22 refuses the Dashboard refund when the parked till refund of the same amount never started', async () => {
      const sale = await sell(), { id, row } = await lose(sale), other = fakeStripe.addDashboardRefund(sale.pi, 400)
      expect(await db()('tally_refund').where({ id: row.id }).update({ money_started_at: null,
        medusa_refunds: JSON.stringify([{ ...row.medusa_refunds[0], startedAt: null }]) })).toBe(1)
      await refused(sale, () => apply(other.id), `Refund ${row.id} of command ${id} has 400 on payment ${sale.card} not recorded, and Stripe refund ${other.id} may be its money; settle that refund first, see the operator docs`)
      expect((await snapshot(sale)).refunds).toEqual([])
    })
    it('R23 refuses the first Dashboard refund when a second refund of the same amount has no event', async () => {
      const sale = await sell(), { id, row } = await lose(sale), other = fakeStripe.addDashboardRefund(sale.pi, 400)
      const second = fakeStripe.addDashboardRefund(sale.pi, 400)
      fakeStripe.setRefundEvent(second.id, 'missing')
      await refused(sale, () => apply(other.id), `Refund ${row.id} of command ${id} has 400 on payment ${sale.card} not recorded, and Stripe refund ${other.id} may be its money; settle that refund first, see the operator docs`)
      expect((await snapshot(sale)).refunds).toEqual([])
    })
    it('R12 directs an Admin refund swallowed on a fully refunded charge to apply', async () => {
      const sale = await sell(), { id, re } = await lose(sale)
      fakeStripe.addDashboardRefund(sale.pi, 800)
      const stripe = fakeStripe.refunds(), key = await admin(sale)
      expect(stripe.map(r => r.amount)).toEqual([400, 800])
      expect(fakeStripe.refunds()).toEqual(stripe)
      await refused(sale, () => adopt(id, re.id), `Medusa refund ${key} may be this refund's own record; use tally-ledger-resolve ${id} apply ${key}`)
    })
    it('R13 adopts only the lost refund beside a paid Admin refund of the same amount', async () => {
      const sale = await sell(), { id, re } = await lose(sale), key = await admin(sale)
      const before = await snapshot(sale), stripe = fakeStripe.refunds()
      expect(stripe.map(r => fakeStripe.refundKey(r.id))).toContain(key)
      const outcome = await adopt(id, re.id), after = await snapshot(sale)
      expect(outcome.partial).toBe(false)
      expect(after.refunds).toHaveLength(2)
      expect(after.refunds).toContainEqual(before.refunds[0])
      expect(after.refunds.find(r => r.id === outcome.refundId)?.metadata.stripe_refund_id).toBe(re.id)
      expect(after.tally).toMatchObject([{ status: 'applied', medusa_refund_id: outcome.refundId }])
      expect(fakeStripe.refunds()).toEqual(stripe)
    })
    it.each(['applied command', 'unstarted entry', 'unreceived goods'])('R14 refuses an %s', async scenario => {
      const sale = await sell(), { id, re, row } = await lose(sale)
      if (scenario === 'applied command') {
        expect(await db()('tally_command').where({ id }).update({ status: 'applied' })).toBe(1)
        await refused(sale, () => adopt(id, re.id), 'This is not a parked order.refund; check the command with tally-refunds list')
      } else if (scenario === 'unstarted entry') {
        expect(await db()('tally_refund').where({ id: row.id }).update({ money_started_at: null,
          medusa_refunds: JSON.stringify([{ ...row.medusa_refunds[0], startedAt: null }]) })).toBe(1)
        await refused(sale, () => adopt(id, re.id), `Refund ${row.id} has no started, unrecorded till card entry`)
      } else {
        expect(await db()('tally_refund').where({ id: row.id }).update({ received_at: null })).toBe(1)
        await refused(sale, () => adopt(id, re.id), `Refund ${row.id} has not been received, so the store never sent a refund to Stripe for it and there is nothing to adopt. A refund made only in Stripe can't be recorded yet; see payment_provider in the plugin's README`)
      }
    })
    it('R15 directs a web Stripe refund to medusapos/app#1491', async () => {
      const sale = await sell()
      expect(await db()('order').where({ id: sale.orderId }).update({ metadata: {} })).toBe(1)
      expect(await db()('tally_terminal_payment').where({ order_id: sale.orderId }).update({ deleted_at: db().fn.now() })).toBe(1)
      const { id, re } = await lose(sale)
      await refused(sale, () => adopt(id, re.id), `The till cannot settle a web order's card refund yet (payment ${sale.card}); see medusapos/app#1491`)
    })
    it('R16 refuses either command when an earlier parked entry also started but only the second reached Stripe', async () => {
      const sale = await sell(), { id, re, row } = await lose(sale)
      const first = randomUUID(), firstRow = randomUUID(), started = new Date(Date.parse(row.medusa_refunds[0].startedAt) - 1000)
      await db()('tally_command').insert({ id: first, type: 'order.refund', status: 'needs_admin', fingerprint: randomUUID(), claim_token: randomUUID(), created_at: started })
      await db()('tally_refund').insert({ ...row, id: firstRow, client_refund_id: randomUUID(), command_id: first, created_at: started,
        lines: '[]', adjustment_minor: 400, return_id: null, received_at: null, refunds: JSON.stringify(row.refunds), money_started_at: started,
        medusa_refunds: JSON.stringify([{ ...row.medusa_refunds[0], startedAt: started.toISOString() }]) })
      expect(fakeStripe.refunds()).toHaveLength(1)
      await refused(sale, () => adopt(id, re.id), `Refund ${firstRow} of command ${first} could also have sent 400 on payment ${sale.card}`)
      await refused(sale, () => adopt(first, re.id), `Refund ${row.id} of command ${id} could also have sent 400 on payment ${sale.card}`)
    })
    it('R17 refuses two unpaid Admin refunds of 200 each beside the lost 400', async () => {
      const sale = await sell(), { id, re } = await lose(sale)
      // Stripe would still pay these on this charge. Insert the two unpaid Admin records and their transactions directly.
      const { version } = await db()('order').where({ id: sale.orderId }).first('version')
      for (const key of ['ref_unpaid_a', 'ref_unpaid_b']) {
        await db()('refund').insert({ id: key, payment_id: sale.card, amount: '2', raw_amount: { value: '2', precision: 20 } })
        await db()('order_transaction').insert({ id: randomUUID(), order_id: sale.orderId, version, currency_code: 'eur', reference: 'refund',
          reference_id: key, amount: '-2', raw_amount: { value: '-2', precision: 20 } })
      }
      await refused(sale, () => adopt(id, re.id), `has no matching Stripe refund on payment ${sale.card}`)
    })
    it('R18 refuses a paid Admin refund without its order transaction', async () => {
      const sale = await sell(), { id, re } = await lose(sale), key = await admin(sale)
      expect(fakeStripe.refunds().map(r => fakeStripe.refundKey(r.id))).toContain(key)
      expect(await db()('order_transaction').where({ reference: 'refund', reference_id: key }).update({ deleted_at: db().fn.now() })).toBe(1)
      await refused(sale, () => adopt(id, re.id), `Medusa refund ${key} needs exactly one negative transaction of its amount on order ${sale.orderId}`)
    })
    it.each([31, 29])('R19 refuses a paid Admin refund with a missing Stripe event at %i days old', async days => {
      const sale = await sell(), { id, re } = await lose(sale), key = await admin(sale)
      const stripe = fakeStripe.refunds()
      expect(stripe).toMatchObject([{ id: re.id, amount: 400 }, { amount: 400, payment_intent: sale.pi }])
      const paid = stripe[1]
      expect(fakeStripe.refundKey(paid.id)).toBe(key)
      fakeStripe.setRefundCreated(paid.id, Math.floor(Date.now() / 1000) - days * 86400)
      fakeStripe.setRefundEvent(paid.id, 'missing')
      const reason = days === 31
        ? `On ${sale.card}, this payment has an older refund that Stripe no longer proves (more than 30 days); check ${key} manually`
        : `Medusa refund ${key} may be this refund's own record; use tally-ledger-resolve ${id} apply ${key}`
      await refused(sale, () => adopt(id, re.id), `Command ${id}, Stripe refund ${re.id}: ${reason}; nothing written`)
    })
    it('R20 refuses a lost refund of 400 when Medusa captured only 399', async () => {
      const sale = await sell(), { id, re } = await lose(sale)
      const live = db()('capture').where({ payment_id: sale.card }).whereNull('deleted_at')
      expect(await live.update({ amount: '3.99', raw_amount: { value: '3.99', precision: 20 } })).toBe(1)
      await refused(sale, () => adopt(id, re.id),
        `Command ${id}, Stripe refund ${re.id}: Refund of 400 does not fit payment ${sale.card}: Medusa refunded 0, Stripe counted 400, captured 399; check both records; nothing written`)
    })

    it('I1 refuses the second adoption and leaves one Medusa refund', async () => {
      const sale = await sell(), { id, re } = await lose(sale)
      await adopt(id, re.id)
      await refused(sale, () => adopt(id, re.id), 'This is not a parked order.refund')
      expect((await snapshot(sale)).refunds).toHaveLength(1)
    })
    it('I2 concurrent adopts record one refund and refuse the other call', async () => {
      const sale = await sell(), { id, re, row } = await lose(sale), stripe = fakeStripe.refunds()
      const before = await snapshot(sale)
      const attempts = await Promise.allSettled([adopt(id, re.id), adopt(id, re.id)])
      expect(attempts.map(a => a.status).sort()).toEqual(['fulfilled', 'rejected'])
      const winner = attempts.find(a => a.status === 'fulfilled') as PromiseFulfilledResult<{ refundId: string }>
      const loser = attempts.find(a => a.status === 'rejected') as PromiseRejectedResult
      expect(loser.reason).toBeInstanceOf(Error)
      expect([
        `Command ${id}, Stripe refund ${re.id}: Order ${sale.orderId} is busy with another refund; try again; nothing written`,
        `Command ${id}, Stripe refund ${re.id}: This is not a parked order.refund; check the command with tally-refunds list; nothing written`,
      ]).toContain(loser.reason.message)
      const after = await snapshot(sale), { refundId } = winner.value
      expect(before.refunds).toEqual([])
      expect(after.refunds).toMatchObject([{ id: refundId, amount: '4', metadata: { stripe_refund_id: re.id } }])
      expect(after.transactions).toHaveLength(before.transactions.length + 1)
      expect(after.transactions).toEqual(expect.arrayContaining([...before.transactions, expect.objectContaining({ reference_id: refundId, amount: '-4' })]))
      expect(after.collections).toMatchObject([{ refunded_amount: '4' }])
      expect(after.credits).toEqual(before.credits)
      expect(after.metadata).toEqual(before.metadata)
      expect(after.tally).toMatchObject([{ id: row.id, status: 'applied', medusa_refund_id: refundId }])
      expect(after.commands).toMatchObject([{ id, status: 'applied' }])
      expect(fakeStripe.refunds()).toEqual(stripe)
    })
    it('I3 refuses apply-stripe after adoption', async () => {
      const sale = await sell(), { id, re } = await lose(sale)
      const { refundId } = await adopt(id, re.id)
      await refused(sale, () => apply(re.id), `Stripe refund ${re.id} is already applied as ${refundId}`)
    })
    it('I4 refuses apply-stripe on the lost till refund while parked', async () => {
      const sale = await sell(), { id, re, row } = await lose(sale)
      await refused(sale, () => apply(re.id), `Refund ${row.id} of command ${id} has 400 on payment ${sale.card} not recorded, and Stripe refund ${re.id} may be its money; settle that refund first, see the operator docs`)
    })
    it.each(['live', 'soft-deleted'])('I5 refuses a Stripe refund tagged on a %s Medusa refund', async state => {
      const sale = await sell(), { id, re } = await lose(sale), key = await admin(sale)
      expect(await db()('refund').where({ id: key }).update({ metadata: { stripe_refund_id: re.id },
        deleted_at: state === 'live' ? null : db().fn.now() })).toBe(1)
      await refused(sale, () => adopt(id, re.id), `Already recorded as Medusa refund ${key}; check Medusa Admin`)
    })
    it('I6 refuses a busy order while another transaction holds the refund lock', async () => {
      const sale = await sell(), { id, re } = await lose(sale)
      await db().transaction(async trx => {
        await trx.raw("select pg_advisory_xact_lock(hashtext('tally_refund'), hashtext(?))", [sale.orderId])
        await refused(sale, () => adopt(id, re.id), `Order ${sale.orderId} is busy with another refund; try again`)
      })
    })

    it.each([['W1', 'refund.created'], ['W2', 'charge.refunded']])('%s accepts %s before and after adoption without recording another refund', async (_tag, type) => {
      const sale = await sell(), { id, re } = await lose(sale), stripe = fakeStripe.refunds()
      const object = type === 'refund.created' ? re : { object: 'charge', id: 'ch_test', payment_intent: sale.pi,
        amount_refunded: re.amount, refunds: { object: 'list', data: [re] } }
      const post = () => api.post('/hooks/payment/stripe_terminal', { id: `evt_${randomUUID()}`, type, data: { object } })
      expect((await post()).status).toBe(200)
      expect((await snapshot(sale)).refunds).toEqual([])
      const { refundId } = await adopt(id, re.id)
      const recorded = await snapshot(sale)
      expect(recorded.refunds).toMatchObject([{ id: refundId, metadata: { stripe_refund_id: re.id } }])
      expect((await post()).status).toBe(200)
      expect(await snapshot(sale)).toEqual(recorded)
      expect(fakeStripe.refunds()).toEqual(stripe)
    })

    it.each([['B1', 'adjustment'], ['B4', 'remaining items']])('%s preserves baselines and allows exactly the balance for %s', async (_tag, kind) => {
      const sale = await sell(), { id, re } = await lose(sale), stripe = fakeStripe.refunds()
      const before = await snapshot(sale)
      expect(before.collections).toMatchObject([{ captured_amount: '12' }])
      expect(re.amount).toBe(400)
      await adopt(id, re.id)
      expect((await snapshot(sale)).metadata.tally_refund_baselines).toEqual(before.metadata.tally_refund_baselines)
      expect(fakeStripe.refunds()).toEqual(stripe)
      expect(await result(refund(sale, kind === 'adjustment', 800, 2))).toMatchObject({ status: 'applied',
        refund: { totalMinor: 800, byMethod: { external: 800 } } })
      const full = await snapshot(sale), paid = fakeStripe.refunds()
      expect(paid.map(r => r.amount)).toEqual([400, 800])
      expect(full.collections).toMatchObject([{ refunded_amount: '12' }])
      expect(await result(refund(sale, true, 1))).toMatchObject({ status: 'rejected', error: { code: 'amount_mismatch',
        message: 'The refund is more than the money the order has left to refund.', data: { expectedMinor: 1, serverMinor: 0 } } })
      expect(await snapshot(sale)).toEqual(full)
      expect(fakeStripe.refunds()).toEqual(paid)
    })
    it.each([false, true])('B2 refuses a baseline for an adopted refund with hand-made set to %s', async handMade => {
      const sale = await sell(), { id, re, row } = await lose(sale)
      const { refundId } = await adopt(id, re.id)
      const { baselineOrderRefund } = require(`${built}/workflows/tally-order-refund/admin`)
      await refused(sale, () => baselineOrderRefund(container, sale.orderId, refundId, handMade, 'Admin refund'),
        `Refund ${refundId} is till refund ${row.id}'s own money`)
    })
    it('B5 the sweep finds stripe_more before adoption and no open check afterwards', async () => {
      const sale = await sell(), { id, re } = await lose(sale), stripe = fakeStripe.refunds()
      const { reconcileTerminalRefunds } = require(`${built}/modules/tally-terminal/refund-reconcile`)
      const checks = async () => (await api.get('/tally/v1/refund-checks', { headers })).data.checks
      await reconcileTerminalRefunds(container, new Date(Date.now() + 15 * 60_000))
      expect(await checks()).toMatchObject([{ orderId: sale.orderId, paymentId: sale.card, kind: 'stripe_more', stripeMinor: 400, medusaMinor: 0 }])
      await adopt(id, re.id)
      await reconcileTerminalRefunds(container, new Date(Date.now() + 30 * 60_000))
      expect((await snapshot(sale)).metadata.tally_refund_mismatches).toMatchObject([
        { paymentId: sale.card, kind: 'stripe_more', resolved: 'adopt_stripe' },
        { paymentId: sale.card, kind: 'match', stripeMinor: 400, medusaMinor: 400 },
      ])
      expect(await checks()).toEqual([])
      expect(fakeStripe.refunds()).toEqual(stripe)
    })

    it.each([
      ['T1', 'insert', 'refund'],
      ['T2', 'update', 'payment_collection'],
      ['T3', 'insert', 'order_transaction'],
      ['T4', 'update', 'order_summary'],
      ['T5', 'update', 'tally_refund'],
      ['T6', 'update', 'tally_command'],
      ['T7', 'insert', 'order_change'],
    ])('%s recovers after a failed %s on %s', async (tag, event, table) => {
      const afterCommit = tag === 'T7', sale = await sell(), { id, re } = await lose(sale, afterCommit)
      const before = await snapshot(sale), stripe = fakeStripe.refunds(), failure = `test rejected ${event} on ${table}`
      try {
        await db().raw(`create function reject_adopt() returns trigger language plpgsql as $$ begin raise exception '${failure}'; end; $$`)
        await db().raw(`create trigger reject_adopt before ${event} on ${table} for each row execute function reject_adopt()`)
        const attempt = adopt(id, re.id)
        await expect(attempt).rejects.toThrow(failure)
        if (afterCommit) {
          const pending = await snapshot(sale)
          expect(pending.refunds).toMatchObject([{ metadata: { stripe_refund_id: re.id, tally_credit_line: { status: 'pending', amount: '4' } } }])
          const refundId = pending.refunds[0].id
          await expect(attempt).rejects.toThrow(`Medusa refund ${refundId} is recorded; credit line pending, run tally-refunds apply-stripe ${re.id}`)
          await expect(attempt).rejects.not.toThrow('still parked')
          expect(pending.credits).toEqual([])
          expect(pending.tally).toMatchObject([{ status: 'applied', medusa_refund_id: refundId }])
          expect(pending.commands).toMatchObject([{ id, status: 'applied' }])
        } else {
          expect(await snapshot(sale)).toEqual(before)
        }
        expect(fakeStripe.refunds()).toEqual(stripe)
      } finally {
        await db().raw(`drop trigger if exists reject_adopt on ${table}`)
        await db().raw('drop function if exists reject_adopt()')
      }
      if (afterCommit) await apply(re.id)
      else expect(await adopt(id, re.id)).toMatchObject({ partial: false, amountMinor: 400 })
      const after = await snapshot(sale)
      expect(after.refunds).toMatchObject([{ amount: '4', metadata: { stripe_refund_id: re.id } }])
      const refundId = after.refunds[0].id
      expect(after.tally).toMatchObject([{ status: 'applied', medusa_refund_id: refundId }])
      expect(after.commands).toMatchObject([{ id, status: 'applied' }])
      if (afterCommit) {
        expect(after.credits).toMatchObject([{ reference: 'refund', reference_id: refundId, amount: '4' }])
        expect(after.refunds[0].metadata.tally_credit_line).toEqual({ status: 'done', amount: '4', creditLineId: after.credits[0].id })
      }
      expect(fakeStripe.refunds()).toEqual(stripe)
    })

    it.each(['not fully paid', 'canceled', 'being edited'])('T8 refuses credit when the order is %s', async state => {
      const sale = await sell(), { id, re } = await lose(sale, true), input = { order_id: sale.orderId }
      if (state === 'canceled') {
        expect(await db()('order').where({ id: sale.orderId }).update({ status: 'canceled' })).toBe(1)
        await refused(sale, () => adopt(id, re.id), `Order ${sale.orderId} is canceled; adopt-stripe cannot add a credit line to it`)
        return
      }
      await beginOrderEditOrderWorkflow(container).run({ input })
      if (state === 'being edited') {
        await refused(sale, () => adopt(id, re.id), `Order ${sale.orderId} has an order change in progress; finish or cancel it, then run tally-ledger-resolve ${id} adopt-stripe ${re.id} Alex Smith again`)
        return
      }
      await orderEditAddNewItemWorkflow(container).run({ input: { ...input, items: [{ variant_id: data.variantA, quantity: 1 }] } })
      await confirmOrderEditRequestWorkflow(container).run({ input })
      const pending = Number((await summary(sale)).pending_difference)
      expect(pending).toBeGreaterThan(0)
      await refused(sale, () => adopt(id, re.id), `Order ${sale.orderId} is not fully paid (pending difference ${pending}); adopt-stripe adds a credit line only on a fully paid order`)
    })

    it('A1 records the trimmed operator, cashier reason, event key and date without a baseline', async () => {
      const sale = await sell(), { id, re, row } = await lose(sale), now = new Date('2026-12-19T13:14:15Z')
      const before = await snapshot(sale), outcome = await adopt(id, re.id, '  Alex Smith  ', now)
      const after = await snapshot(sale)
      expect(after.refunds).toMatchObject([{ id: outcome.refundId, note: `Wrong size\nRecorded from Stripe refund ${re.id} by Alex Smith on 2026-12-19`,
        metadata: { source: 'till_adopted', stripe_refund_id: re.id, tally_adopted: {
          commandId: id, tallyRefundId: row.id, by: 'Alex Smith', at: now.toISOString(), idempotencyKey: fakeStripe.refundKey(re.id), reason: 'Wrong size',
        } } }])
      expect(after.metadata.tally_refund_baselines).toEqual(before.metadata.tally_refund_baselines)
    })
    it('A1 refuses missing arguments, a blank name, more than 64 characters or a line break', async () => {
      const sale = await sell(), { id, re } = await lose(sale)
      await refused(sale, () => resolve(id, 'adopt-stripe'), 'adopt-stripe <re_id> <who>')
      await refused(sale, () => resolve(id, 'adopt-stripe', re.id), 'adopt-stripe <re_id> <who>')
      for (const who of ['   ', 'x'.repeat(65), 'Alex\nSmith'])
        await refused(sale, () => resolve(id, 'adopt-stripe', re.id, who), 'Give your name in 1 to 64 characters without control characters or line breaks')
    })
    it.each(['Wrong size', ''])('A2 lists only the cashier reason "%s" after adoption', async reason => {
      const sale = await sell(), { id, re, row } = await lose(sale)
      if (!reason) await db()('tally_refund').where({ id: row.id }).update({ reason })
      const { refundId } = await adopt(id, re.id)
      const page = await api.get(`/tally/v1/orders?ids=${sale.orderId}&allChannels=true`, { headers })
      const refunds = page.data.orders[0].refunds
      expect(refunds).toMatchObject([{ id: refundId, amountMinor: 400 }])
      if (reason) expect(refunds[0].reason).toBe(reason)
      else expect(refunds[0]).not.toHaveProperty('reason')
    })
    it('A3p logs the Stripe refund and parked entry before the first write, then the script reports both ids', async () => {
      const sale = await sell(), { id, row, re } = await lose(sale), events: string[] = []
      const log = jest.spyOn(container.resolve(ContainerRegistrationKeys.LOGGER), 'info').mockImplementation(message => { events.push(message) })
      const query = ({ sql }: { sql: string }) => {
        if (/^\s*(insert|update|delete)\b/i.test(sql)) events.push('write')
      }
      const knex = db()
      knex.on('query', query)
      try {
        await resolve(id, 'adopt-stripe', re.id, 'Alex', 'Smith')
      } finally {
        knex.removeListener('query', query)
        log.mockRestore()
      }
      expect(events.slice(0, 3)).toEqual([
        `Stripe refund ${re.id}, 4.00 eur, created ${new Date(re.created * 1000).toISOString()}, idempotency key ${fakeStripe.refundKey(re.id)}`,
        `Parked command ${id}, refund ${row.id}, payment ${sale.card}, 4.00 eur, startedAt ${row.medusa_refunds[0].startedAt}`,
        'write',
      ])
      const [recorded] = (await snapshot(sale)).refunds
      expect(events[events.length - 1]).toBe(`tally_ledger_resolve: command ${id}, order ${sale.orderId}, payment ${sale.card}, Stripe refund ${re.id}, Medusa refund ${recorded.id}, 4.00 eur recorded by Alex Smith`)
    })
  },
})
