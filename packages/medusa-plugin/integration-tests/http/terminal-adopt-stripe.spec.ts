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

    const db = () => container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    const command = (type: string, payload: Record<string, unknown>, version = 1) => ({ id: randomUUID(), type, version, payload, createdAt: openedAt, deviceId: 'test-refund', attempt: 1 })
    const send = async (item: ReturnType<typeof command>) => (await api.post('/tally/v1/commands', { commands: [item] }, { headers, validateStatus: () => true })).data
    const result = async (item: ReturnType<typeof command>) => (await send(item)).results[0]

    async function sell(cardMinor = 1200) {
      const sessionId = randomUUID(), registerId = randomUUID(), clientLineId = randomUUID(), cardId = randomUUID()
      expect(await result(command('register.session.open', { sessionId, registerId, openedAt, countedFloatMinor: 100 }))).toMatchObject({ status: 'applied' })
      const totalMinor = 1200, subtotalMinor = Math.round(totalMinor / 1.19), taxMinor = totalMinor - subtotalMinor
      const { data: collect } = await api.post('/tally/v1/terminal/collect', { clientPaymentId: cardId, amountMinor: cardMinor, currency: 'eur', readerId: 'tmr_A' }, { headers })
      expect(collect).toMatchObject({ ok: true, state: 'pending' })
      fakeStripe.present('tmr_A', '4242424242424242')
      const query = new URLSearchParams({ clientPaymentId: cardId, paymentIntentId: collect.paymentIntentId })
      expect((await api.get(`/tally/v1/terminal/status?${query}`, { headers })).data).toMatchObject({ ok: true, state: 'authorized' })
      const sale = await result(command('order.create', { clientOrderId: randomUUID(), createdAt: openedAt, currency: 'EUR', pricesIncludeTax: true, sessionId,
        lines: [{ clientLineId, variantId: data.variantA, quantity: 3, unitPriceMinor: 400 }], subtotalMinor, taxMinor, totalMinor,
        payments: [{ clientPaymentId: cardId, method: 'external', amountMinor: cardMinor, reference: collect.paymentIntentId },
          ...(cardMinor < totalMinor ? [{ clientPaymentId: randomUUID(), method: 'cash', amountMinor: totalMinor - cardMinor }] : [])],
        display: { currency: 'EUR', exponent: 2, taxInclusive: true, subtotalMinor: totalMinor, discountMinor: 0, taxMinor, totalMinor,
          orderDiscountMinor: 0, lines: [{ clientLineId, amountMinor: totalMinor, discounts: [] }] },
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
    function refund(sale: Sale, adjustment = false) {
      return command('order.refund', { clientRefundId: randomUUID(), orderId: sale.orderId, sessionId: sale.sessionId, registerId: sale.registerId,
        lines: adjustment ? [] : [{ orderLineId: sale.lineId, quantity: 1, restock: true }], shippingMinor: 0, adjustmentMinor: adjustment ? 400 : 0, totalMinor: 400,
        destination: 'original_method', reason: 'Wrong size', createdAt: openedAt })
    }

    const resolve = (id: string, ...args: string[]) => require(`${built}/scripts/tally-ledger-resolve`).default({ container, args: [id, ...args] })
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
    async function lose(sale: Sale, adjustment = false) {
      const item = refund(sale, adjustment), before = fakeStripe.refunds()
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

    it('C3 records the card part and leaves only the cash for resume', async () => {
      const sale = await sell(200), { id, re } = await lose(sale), stripe = fakeStripe.refunds()
      const outcome = await adopt(id, re.id), partial = await snapshot(sale)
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

    it('I1 refuses the second adoption and leaves one Medusa refund', async () => {
      const sale = await sell(), { id, re } = await lose(sale)
      await adopt(id, re.id)
      await refused(sale, () => adopt(id, re.id), 'This is not a parked order.refund')
      expect((await snapshot(sale)).refunds).toHaveLength(1)
    })
    it('I6 refuses a busy order while another transaction holds the refund lock', async () => {
      const sale = await sell(), { id, re } = await lose(sale)
      await db().transaction(async trx => {
        await trx.raw("select pg_advisory_xact_lock(hashtext('tally_refund'), hashtext(?))", [sale.orderId])
        await refused(sale, () => adopt(id, re.id), `Order ${sale.orderId} is busy with another refund; try again`)
      })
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
