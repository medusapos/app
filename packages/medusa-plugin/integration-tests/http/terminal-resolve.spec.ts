import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import { sweepTerminalLegs } from '../../src/modules/tally-terminal/sweep'
import { fakeStripe, installFakeStripeFetch } from '../fake-stripe'
import { seed } from './seed'

jest.setTimeout(180000)

// The tally-terminal-resolve script: how a person ends a card payment that would come on top of a settled order (#2012).
medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app'),
  testSuite: ({ api, getContainer }) => {
    let container: MedusaContainer
    let headers: Record<string, string>
    let restoreFetch: () => void
    let data: Awaited<ReturnType<typeof seed>>

    beforeAll(async () => {
      restoreFetch = installFakeStripeFetch()
      container = getContainer()
      data = await seed(container)
      const email = 'pos-admin@example.com', password = 'integration-test-password'
      const user = await container.resolve(Modules.USER).createUsers({ email })
      const auth = container.resolve(Modules.AUTH)
      const { authIdentity, error } = await auth.register('emailpass', { body: { email, password } })
      expect(error).toBeUndefined()
      await auth.updateAuthIdentities({ id: authIdentity!.id, app_metadata: { user_id: user.id } })
      const login = await api.post('/auth/user/emailpass', { email, password })
      headers = { Authorization: `Bearer ${login.data.token}`, 'X-Tally-Protocol': '1' }
    })
    afterAll(() => restoreFetch())
    beforeEach(() => {
      fakeStripe.reset()
      fakeStripe.addReader('tmr_A', { location: 'tml_test' })
    })
    afterEach(() => jest.restoreAllMocks())

    type Sale = { orderId: string; clientOrderId: string; id: string; pi: string }
    const pg = () => container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    const sweep = () => sweepTerminalLegs(container)
    const rowOf = ({ id }: Sale) => pg()('tally_terminal_payment').where({ client_payment_id: id }).first()
    const paymentOf = async (sale: Sale) => pg()('payment').where({ payment_session_id: (await rowOf(sale)).payment_session_id }).first()
    const post = async (url: string, body: object = {}) => {
      const response = await api.post(url, body, { headers, validateStatus: () => true })
      expect([url, response.status, response.data.message]).toEqual([url, 200, undefined])
      return response.data
    }
    const age = async (sale: Sale, minutes = 11) =>
      pg()('capture').where({ payment_id: (await paymentOf(sale)).id }).update({ created_at: new Date(Date.now() - minutes * 60000) })

    /** Stop A: Stripe took the money, Medusa has only its capture row. */
    function stopAfterStripe() {
      const service = Object.getPrototypeOf(container.resolve(Modules.PAYMENT)), base = Object.getPrototypeOf(service)
      const remove = base.deleteCaptures
      jest.spyOn(service, 'capturePaymentFromProvider_').mockImplementationOnce(async function (this: any, payment: any, capture: any) {
        await this.paymentProviderService_.capturePayment(payment.provider_id, { data: payment.data, context: { idempotency_key: capture.id } })
        throw new Error('the store stopped')
      })
      const spy = jest.spyOn(base, 'deleteCaptures').mockImplementation(async function (this: any, ids: any, ...rest: any[]) {
        if (Array.isArray(ids)) return remove.call(this, ids, ...rest)
        spy.mockRestore()
        throw new Error('the store stopped')
      })
    }
    /** Stop B: the payment is captured in Medusa, the order's transaction is not added. */
    const stopBeforeTransaction = () => jest.spyOn(Object.getPrototypeOf(container.resolve(Modules.ORDER)), 'addOrderTransactions')
      .mockImplementationOnce(async () => { throw new Error('the store stopped') })

    type Stop = 'received' | 'received, transaction missing' | 'held' | 'recorded'
    /** A 10.00 sale whose card payment is uncertain: taken by Stripe, or only held by it. `recorded`: nothing went wrong. */
    async function sell(stop: Stop): Promise<Sale> {
      const id = randomUUID(), clientOrderId = randomUUID(), createdAt = new Date().toISOString()
      const { paymentIntentId: pi } = await post('/tally/v1/terminal/collect', { clientPaymentId: id, amountMinor: 1000, currency: 'eur', readerId: 'tmr_A' })
      fakeStripe.present('tmr_A', '4242424242424242')
      await api.get(`/tally/v1/terminal/status?${new URLSearchParams({ clientPaymentId: id, paymentIntentId: pi })}`, { headers })
      if (stop === 'held') fakeStripe.failNextCapture({ kind: 'network' })
      else if (stop === 'received') stopAfterStripe()
      else if (stop !== 'recorded') stopBeforeTransaction()
      const { results: [result] } = await post('/tally/v1/commands', { commands: [{
        id: randomUUID(), type: 'order.create', version: 1, createdAt, deviceId: 'test-register', attempt: 1,
        payload: { clientOrderId, createdAt, currency: 'EUR', pricesIncludeTax: true,
          lines: [{ clientLineId: randomUUID(), variantId: data.variantA, quantity: 1, unitPriceMinor: 1000 }],
          subtotalMinor: 840, taxMinor: 160, totalMinor: 1000,
          payments: [{ clientPaymentId: id, method: 'external', amountMinor: 1000, reference: pi }] },
      }] })
      expect(result.status).toBe('applied')
      return { orderId: result.serverRefs.orderId, clientOrderId, id, pi }
    }
    /** Marks the order as paid in Medusa Admin; answers how to refund that payment. */
    async function payByHand({ orderId }: Sale, amount = 10) {
      const { payment_collection: { id } } = await post('/admin/payment-collections', { order_id: orderId, amount })
      await post(`/admin/payment-collections/${id}/mark-as-paid`, { order_id: orderId })
      const payment = await pg()('payment').where({ payment_collection_id: id }).first()
      return (part = amount) => post(`/admin/payments/${payment.id}/refund`, { amount: part })
    }
    /** The sale after somebody marked it as paid and a sweep left its card payment to a person. */
    async function settled(stop: Stop, minutes = 11) {
      const sale = await sell(stop), refund = await payByHand(sale)
      await age(sale, minutes)
      await sweep()
      expect(await rowOf(sale)).toMatchObject({ capture_state: 'uncertain', needs_person: stop === 'held' ? 'held' : 'received' })
      return { sale, refund }
    }

    const run = (...args: string[]) =>
      require('../../.medusa/server/src/scripts/tally-terminal-resolve').default({ container, args }) as Promise<void>
    /** Runs the script, which must refuse with these words. */
    const refused = async (words: string, ...args: string[]) =>
      expect(await run(...args).then(() => 'no refusal', (error: Error) => error.message)).toContain(words)
    /** Reads the script's own lines, from here on. */
    const printed = () => {
      const info = jest.spyOn(container.resolve(ContainerRegistrationKeys.LOGGER), 'info')
      return () => info.mock.calls.map(([message]) => String(message)).filter(message => message.startsWith('tally_terminal_resolve'))
    }
    const line = ({ orderId, id, pi }: Sale, action: string, ended: string) =>
      `tally_terminal_resolve: order ${orderId}, card payment ${id} (${pi}), ${action} by Sam Till: ${ended}`
    const outcome = async ({ orderId, clientOrderId, id }: Sale) => {
      const { payments: [{ state, holdReleased }] } = await post('/tally/v1/payment-outcomes', { payments: [{ orderId, clientOrderId, clientPaymentId: id }] })
      return holdReleased === undefined ? state : { state, holdReleased }
    }
    /** What Medusa and Stripe hold; no command that ends a payment may change it. */
    const books = async (sale: Sale) => {
      const { data: { order } } = await api.get(`/admin/orders/${sale.orderId}?fields=id,summary`, { headers })
      const { id, captured_at, canceled_at } = await paymentOf(sale)
      const transactions = await pg()('order_transaction').where({ order_id: sale.orderId }).whereNull('deleted_at').orderBy('created_at')
      return { paid: order.summary.paid_total, pending: order.summary.pending_difference, transactions: transactions.map((found: any) => Number(found.amount)),
        captures: await pg()('capture').where({ payment_id: id }).whereNull('deleted_at'), captured_at, canceled_at, stripe: { ...fakeStripe.counters } }
    }
    const ended = async (sale: Sale) => {
      const { capture_state, needs_person, hold_released } = await rowOf(sale)
      return [capture_state, needs_person, hold_released]
    }

    it.each(['received', 'received, transaction missing'] as Stop[])('C1 end leaves the order as it is and counts the card payment (%s)', async stop => {
      const { sale } = await settled(stop), before = await books(sale), lines = printed()
      expect(before).toMatchObject({ paid: 10, pending: 0, transactions: [10] })
      await run(sale.id, 'end', 'Sam', 'Till')
      for (const _ of [1, 2]) {
        expect(await ended(sale)).toEqual(['captured', null, null])
        expect(await books(sale)).toEqual(before)
        expect(await outcome(sale)).toBe('captured')
        await sweep()
      }
      expect(lines()).toEqual([line(sale, 'end', 'captured')])
    })

    it('C2 record books the card payment on the order as well, once', async () => {
      const { sale } = await settled('received'), lines = printed()
      await run(sale.id, 'record', 'Sam', 'Till')
      await sweep()
      expect(await ended(sale)).toEqual(['captured', null, null])
      expect(await books(sale)).toMatchObject({ paid: 20, transactions: [10, 10], captures: [{}], stripe: { captures: 1, refunds: 0, intentCancels: 0 } })
      expect(lines()).toEqual([line(sale, 'record', 'captured')])
    })

    it.each(['received', 'received, transaction missing'] as Stop[])('C2 record waits until an unfinished capture is ten minutes old (%s)', async stop => {
      const { sale } = await settled(stop, 9), before = [await rowOf(sale), await books(sale)], lines = printed()
      await refused('nothing changed. Run this again in ten minutes', sale.id, 'record', 'Sam')
      expect([await rowOf(sale), await books(sale)]).toEqual(before)
      expect(lines()).toEqual([])
      await age(sale)
      await run(sale.id, 'record', 'Sam', 'Till')
      expect(await ended(sale)).toEqual(['captured', null, null])
      expect(await books(sale)).toMatchObject({ paid: 20, transactions: [10, 10], captures: [{}] })
    })

    it('C2 F17 record checks the amount Stripe received', async () => {
      const { sale } = await settled('received'), before = [await rowOf(sale), await books(sale)], lines = printed()
      fakeStripe.setAmountReceived(sale.pi, 600)
      await refused(`Stripe received another amount for card payment ${sale.id} than the order expects; compare both records; nothing changed`, sale.id, 'record', 'Sam')
      expect([await rowOf(sale), await books(sale)]).toEqual(before)
      expect(await ended(sale)).toEqual(['uncertain', 'received', null])
      expect(lines()).toEqual([])
    })

    it('C3 end follows a hold until Stripe has released it', async () => {
      const { sale } = await settled('held'), before = await books(sale), lines = printed()
      await run(sale.id, 'end', 'Sam', 'Till')
      for (const _ of [1, 2]) {
        expect(await ended(sale)).toEqual(['failed', null, false])
        expect(await outcome(sale)).toEqual({ state: 'failed', holdReleased: false })
        await sweep()
      }
      fakeStripe.setIntentStatus(sale.pi, 'canceled')
      await sweep()
      expect(await ended(sale)).toEqual(['failed', null, true])
      expect(await outcome(sale)).toEqual({ state: 'failed', holdReleased: true })
      expect(await books(sale)).toEqual(before)
      expect(lines()).toEqual([line(sale, 'end', 'failed, the hold is not released yet')])
    })

    it('C3 end goes by what Stripe says now', async () => {
      const { sale } = await settled('held'), before = await books(sale), row = await rowOf(sale), lines = printed()
      fakeStripe.setIntentStatus(sale.pi, 'processing')
      await refused("is processing at Stripe, so it can't be ended; nothing changed", sale.id, 'end', 'Sam')
      expect(await rowOf(sale)).toEqual(row)
      fakeStripe.setIntentStatus(sale.pi, 'canceled')
      await run(sale.id, 'end', 'Sam', 'Till')
      expect(await ended(sale)).toEqual(['failed', null, true])
      expect(await books(sale)).toEqual(before)
      expect(lines()).toEqual([line(sale, 'end', 'failed, the hold is released')])
    })

    it('C3 end counts a hold that was captured in the Stripe Dashboard before any check saw it', async () => {
      const { sale } = await settled('held'), before = await books(sale), lines = printed()
      expect(before).toMatchObject({ paid: 10, transactions: [10], captures: [], captured_at: null })
      fakeStripe.setIntentStatus(sale.pi, 'succeeded')
      await run(sale.id, 'end', 'Sam', 'Till')
      for (const _ of [1, 2]) {
        expect(await ended(sale)).toEqual(['captured', null, null])
        expect(await books(sale)).toEqual(before)
        expect(await outcome(sale)).toBe('captured')
        await sweep()
      }
      expect(lines()).toEqual([line(sale, 'end', 'captured')])
    })

    it('C4 record takes a held payment once and books it once', async () => {
      const { sale } = await settled('held')
      expect(fakeStripe.counters.captures).toBe(0)
      await run(sale.id, 'record', 'Sam', 'Till')
      await sweep()
      expect(await ended(sale)).toEqual(['captured', null, null])
      expect(await books(sale)).toMatchObject({ paid: 20, transactions: [10, 10], captures: [{}], stripe: { captures: 1, refunds: 0, intentCancels: 0 } })
    })

    const withRoom = [['T2', 'received', 10], ['T2', 'held', 10], ['T3', 'received', 4], ['T3', 'held', 4]] as Array<[string, Stop, number]>
    it.each(withRoom)('C5 %s end works once the order has room, and the next sweep records nothing (%s, %d refunded)', async (_row, stop, amount) => {
      const { sale, refund } = await settled(stop), lines = printed(), held = stop === 'held'
      await refund(amount)
      await sweep()
      expect(await ended(sale)).toEqual(['uncertain', stop, null])
      const before = await books(sale)
      expect(before).toMatchObject({ paid: 10, transactions: [10, -amount], stripe: { captures: held ? 0 : 1 } })
      await run(sale.id, 'end', 'Sam', 'Till')
      await sweep()
      expect(await ended(sale)).toEqual(held ? ['failed', null, false] : ['captured', null, null])
      expect(await books(sale)).toEqual(before)
      expect(lines()).toEqual([line(sale, 'end', held ? 'failed, the hold is not released yet' : 'captured')])
    })

    it('C5 end works after the waiting card payment itself was refunded in Medusa Admin, and no sweep records it', async () => {
      const { sale } = await settled('received, transaction missing')
      await post(`/admin/payments/${(await paymentOf(sale)).id}/refund`, { amount: 10 })
      await sweep()
      expect(await ended(sale)).toEqual(['uncertain', 'received', null])
      const before = await books(sale)
      expect(before).toMatchObject({ paid: 10, transactions: [10, -10], stripe: { captures: 1, refunds: 1 } })
      await run(sale.id, 'end', 'Sam', 'Till')
      await sweep()
      expect(await ended(sale)).toEqual(['captured', null, null])
      expect(await books(sale)).toEqual(before)
    })

    it.each(withRoom)('C5 %s record takes the payment once when the order has room (%s, %d refunded)', async (_row, stop, amount) => {
      const { sale, refund } = await settled(stop), lines = printed()
      await refund(amount)
      await sweep()
      expect(await ended(sale)).toEqual(['uncertain', stop, null])
      await run(sale.id, 'record', 'Sam', 'Till')
      await sweep()
      expect(await ended(sale)).toEqual(['captured', null, null])
      expect(await books(sale)).toMatchObject({ paid: 20, transactions: [10, -amount, 10], captures: [{}], stripe: { captures: 1, refunds: 0, intentCancels: 0 } })
      expect(lines()).toEqual([line(sale, 'record', 'captured')])
    })

    it('T10 Capture in Medusa Admin ends the waiting, and the order shows the payment once', async () => {
      const { sale } = await settled('received, transaction missing')
      await post(`/admin/payments/${(await paymentOf(sale)).id}/capture`)
      for (const _ of [1, 2]) {
        await sweep()
        expect(await ended(sale)).toEqual(['captured', null, null])
        expect(await books(sale)).toMatchObject({ paid: 20, transactions: [10, 10], captures: [{}], stripe: { captures: 1 } })
      }
      for (const action of ['record', 'end']) await refused('it is not waiting for a person; nothing changed', sale.id, action, 'Sam')
    })

    it('C6 refuses other payments and other words', async () => {
      const lines = printed(), waiting = await sell('received'), { sale: done } = await settled('received')
      await run(done.id, 'end', 'Sam', 'Till')
      const { sale: open } = await settled('received')
      const before = [await rowOf(waiting), await rowOf(done), await rowOf(open)], counters = { ...fakeStripe.counters }
      for (const action of ['record', 'end']) {
        await refused('its capture is uncertain and it is not waiting for a person; nothing changed', waiting.id, action, 'Sam')
        await refused('its capture is captured and it is not waiting for a person; nothing changed', done.id, action, 'Sam')
        await refused('There is no card payment', randomUUID(), action, 'Sam')
        await refused('Usage:', open.id, action)
        await refused('Usage:', open.id, action, ' ')
      }
      await refused('Usage:', open.id, 'cancel', 'Sam')
      await refused('Usage:', open.id)
      await refused('Usage:')
      expect([await rowOf(waiting), await rowOf(done), await rowOf(open)]).toEqual(before)
      expect(fakeStripe.counters).toEqual(counters)
      expect(lines()).toHaveLength(1)
    })

    it.each(['record', 'end'])('C7 %s changes nothing when Stripe does not answer', async action => {
      const { sale } = await settled('received'), before = [await rowOf(sale), await books(sale)], lines = printed()
      fakeStripe.failNext('/v1/payment_intents/' + sale.pi, 'network')
      await refused('could not be checked: Stripe did not answer; nothing changed', sale.id, action, 'Sam')
      expect([await rowOf(sale), await books(sale)]).toEqual(before)
      expect(lines()).toEqual([])
    })

    it.each(['end', 'sweep'])('C8 end and a sweep at the same moment wait for each other (%s first)', async first => {
      const { sale } = await settled('received'), before = await books(sale)
      const looks = { end: () => run(sale.id, 'end', 'Sam', 'Till'), sweep }
      const held = fakeStripe.holdNextIntentRead(sale.pi)
      const one = looks[first as 'end' | 'sweep']()
      await held.reached
      let finished = false
      const two = looks[first === 'end' ? 'sweep' : 'end']().then(() => { finished = true })
      await new Promise(resolve => setTimeout(resolve, 1000))
      const early = finished
      held.release()
      await Promise.all([one, two])
      expect(early).toBe(false)
      expect(await ended(sale)).toEqual(['captured', null, null])
      expect(await books(sale)).toEqual(before)
    })

    it('F16 record takes a held payment whose old capture never reached Stripe', async () => {
      const { sale } = await settled('held')
      await (container.resolve(Modules.PAYMENT) as any).createCaptures({ payment: (await paymentOf(sale)).id, amount: 10 })
      await age(sale)
      await sweep()
      expect(await ended(sale)).toEqual(['uncertain', 'held', null])
      const [old] = (await books(sale)).captures, warn = jest.spyOn(container.resolve(ContainerRegistrationKeys.LOGGER), 'warn')
      await run(sale.id, 'record', 'Sam', 'Till')
      await sweep()
      expect(await ended(sale)).toEqual(['captured', null, null])
      const after = await books(sale)
      expect(after).toMatchObject({ paid: 20, transactions: [10, 10], captures: [{}], stripe: { captures: 1, refunds: 0, intentCancels: 0 } })
      expect(after.captures[0].id).not.toBe(old.id)
      expect(warn).toHaveBeenCalledWith(`tally terminal: ${sale.pi}: Medusa did not finish a capture that never reached Stripe. The payment is captured again.`)
    })

    it.each(['received', 'held'] as Stop[])('F18 record that could not finish is no success (%s)', async stop => {
      const { sale } = await settled(stop), lines = printed()
      if (stop === 'held') fakeStripe.failNextCapture({ kind: 'network' })
      else jest.spyOn(container.resolve(Modules.PAYMENT), 'capturePayment').mockRejectedValueOnce(new Error('the store stopped'))
      await refused(`Card payment ${sale.id} is not recorded yet and still waits for a person. Run this command again in ten minutes`, sale.id, 'record', 'Sam')
      expect(await ended(sale)).toEqual(['uncertain', stop, null])
      expect(await books(sale)).toMatchObject({ paid: 10, transactions: [10] })
      expect(lines()).toEqual([])
      await sweep()
      expect(await ended(sale)).toEqual(['uncertain', stop, null])
      await run(sale.id, 'record', 'Sam', 'Till')
      expect(await books(sale)).toMatchObject({ paid: 20, transactions: [10, 10], captures: [{}], stripe: { captures: 1 } })
      expect(lines()).toEqual([line(sale, 'record', 'captured')])
    })

    it.each(['Stripe took a part of the hold', 'Medusa has it as captured, Stripe took nothing'])('F24 F25 end checks the amount Stripe received (%s)', async kind => {
      const part = kind.startsWith('Stripe'), { sale } = await settled(part ? 'held' : 'received, transaction missing')
      fakeStripe.setIntentStatus(sale.pi, part ? 'succeeded' : 'canceled')
      fakeStripe.setAmountReceived(sale.pi, part ? 400 : 0)
      const row = await rowOf(sale), before = await books(sale), lines = printed()
      expect(before).toMatchObject({ paid: 10, pending: 0, transactions: [10], captures: part ? [] : [{}] })
      expect(!!before.captured_at).toBe(!part)
      await refused(`Stripe received another amount for card payment ${sale.id} than the order expects; compare both records; nothing changed`, sale.id, 'end', 'Sam')
      expect([await rowOf(sale), await books(sale), await outcome(sale)]).toEqual([row, before, 'unknown'])
      const waits = ['uncertain', part ? 'held' : 'received', null]
      await sweep()
      expect(await ended(sale)).toEqual(waits)
      await refused(`Stripe received another amount for card payment ${sale.id} than the order expects; compare both records; nothing changed`, sale.id, 'end', 'Sam')
      expect([await ended(sale), await books(sale), await outcome(sale)]).toEqual([waits, before, 'unknown'])
      expect(lines()).toEqual([])
    })

    it('F29 a hold that ran out is marked as failed and released, also when the order was marked as paid', async () => {
      const { sale } = await settled('held'), before = await books(sale)
      fakeStripe.setIntentStatus(sale.pi, 'canceled')
      await sweep()
      const row = await rowOf(sale)
      expect(await ended(sale)).toEqual(['failed', null, true])
      await sweep()
      expect([await rowOf(sale), await books(sale)]).toEqual([row, before])
      expect(before).toMatchObject({ paid: 10, transactions: [10], captures: [] })
      expect(await outcome(sale)).toEqual({ state: 'failed', holdReleased: true })
    })

    it('F19 end says why it is refused when the order has the payment', async () => {
      const { sale } = await settled('held')
      await post(`/admin/payments/${(await paymentOf(sale)).id}/capture`)
      const before = [await rowOf(sale), await books(sale)], lines = printed()
      await refused(`Order ${sale.orderId} has card payment ${sale.id} already: the store looks at it again at its next check; nothing changed`, sale.id, 'end', 'Sam')
      expect([await rowOf(sale), await books(sale)]).toEqual(before)
      expect(lines()).toEqual([])
      await sweep()
      expect(await ended(sale)).toEqual(['captured', null, null])
      expect((await books(sale)).transactions).toEqual([10, 10])
    })

    /** Refunds the card payment in the Stripe dashboard an hour ago; the refund check leaves refunds of the last minutes alone. */
    const refundAtStripe = ({ pi }: Sale, amount = 1000) => fakeStripe.addDashboardRefund(pi, amount, { created: Math.floor(Date.now() / 1000) - 3600 }).id
    const applyStripe = (id: string) =>
      require('../../.medusa/server/src/scripts/tally-refunds').default({ container, args: ['apply-stripe', id] }) as Promise<void>
    /** What the refund check left about the order: its notes, its lines from here on, and the till's open checks. */
    const refundCheck = () => {
      const warn = jest.spyOn(container.resolve(ContainerRegistrationKeys.LOGGER), 'warn')
      return async ({ orderId }: Sale) => {
        const { metadata } = await pg()('order').where({ id: orderId }).first('metadata')
        const { data: { checks } } = await api.get('/tally/v1/refund-checks', { headers })
        return { notes: (metadata.tally_refund_mismatches ?? []).map((note: any) => [note.kind, note.stripeMinor, note.medusaMinor]),
          markers: (await pg()('tally_refund').where({ order_id: orderId }).whereNotNull('stripe_mismatch_at')).length,
          lines: warn.mock.calls.filter(([message]) => String(message).startsWith('tally refund sweep') && String(message).includes(orderId)).length,
          checks: checks.filter((check: any) => check.orderId === orderId).length }
      }
    }
    const nothing = { notes: [], markers: 0, lines: 0, checks: 0 }

    it.each(['received', 'received, transaction missing'] as Stop[])('F20 F21 F23 a refund of money the order never got is not missing from it (%s)', async stop => {
      const { sale } = await settled(stop), before = await books(sale), found = refundCheck(), id = refundAtStripe(sale)
      await sweep()
      expect(await ended(sale)).toEqual(['uncertain', 'received', null])
      expect(await found(sale)).toEqual(nothing)
      await run(sale.id, 'end', 'Sam', 'Till')
      await sweep()
      expect(await found(sale)).toEqual(nothing)
      const { id: paymentId } = await paymentOf(sale)
      expect(await applyStripe(id).then(() => 'no refusal', (error: Error) => error.message))
        .toBe(`Stripe refund ${id}: the order never got card payment ${paymentId}, so there is nothing to refund on it; nothing written`)
      expect(await pg()('refund').where({ payment_id: paymentId })).toEqual([])
      expect(await pg()('order_credit_line').where({ order_id: sale.orderId })).toEqual([])
      expect(await books(sale)).toEqual(before)
    })

    it('T11 a card payment refunded at Stripe stays off the order when the order has room, and end works', async () => {
      const { sale, refund } = await settled('received'), found = refundCheck()
      refundAtStripe(sale)
      await refund()
      const before = await books(sale)
      await sweep()
      expect([await ended(sale), await books(sale)]).toEqual([['uncertain', 'received', null], before])
      await run(sale.id, 'end', 'Sam', 'Till')
      await sweep()
      expect([await ended(sale), await books(sale)]).toEqual([['captured', null, null], before])
      expect(await found(sale)).toEqual(nothing)
    })

    it.each(['failed', 'succeeded'])('F26 F27 a refund made in Medusa of money the order never got is compared with Stripe (%s there)', async status => {
      const { sale } = await settled('received')
      await run(sale.id, 'end', 'Sam', 'Till')
      const { id: paymentId } = await paymentOf(sale)
      await post(`/admin/payments/${paymentId}/refund`, { amount: 10 })
      const [refund] = fakeStripe.refunds().filter(({ payment_intent }) => payment_intent === sale.pi)
      expect(refund).toMatchObject({ amount: 1000, status: 'succeeded' })
      fakeStripe.setRefundStatus(refund.id, status)
      // The refund check leaves refunds of the last minutes alone.
      fakeStripe.setRefundCreated(refund.id, Math.floor(Date.now() / 1000) - 3600)
      expect(await pg()('refund').where({ payment_id: paymentId }).update({ created_at: new Date(Date.now() - 3600_000) })).toBe(1)
      const found = refundCheck()
      for (const _ of [1, 2]) {
        await sweep()
        expect(await found(sale)).toEqual(status === 'failed' ? { notes: [['stripe_less', 0, 1000]], markers: 0, lines: 1, checks: 1 } : nothing)
      }
    })

    it('F28 a refund of a payment of which only a part is on the order is noted and can be applied once', async () => {
      const sale = await sell('held'), { id: paymentId } = await paymentOf(sale)
      await post(`/admin/payments/${paymentId}/capture`, { amount: 4 })
      stopAfterStripe()
      expect((await api.post(`/admin/payments/${paymentId}/capture`, { amount: 6 }, { headers, validateStatus: () => true })).status).toBe(500)
      await age(sale)
      // A credit line needs an order that is fully paid.
      await payByHand(sale, 6)
      expect(await books(sale)).toMatchObject({ paid: 10, pending: 0, transactions: [4, 6], captures: [{}, {}], captured_at: null })
      const found = refundCheck(), id = refundAtStripe(sale, 400)
      await sweep()
      expect(await found(sale)).toEqual({ notes: [['stripe_more', 400, 0]], markers: 0, lines: 1, checks: 1 })
      await applyStripe(id)
      expect(await applyStripe(id).then(() => 'no refusal', (error: Error) => error.message)).toContain(`Stripe refund ${id} is already applied as`)
      expect((await books(sale)).transactions).toEqual([4, 6, -4])
      expect((await pg()('refund').where({ payment_id: paymentId })).map((refund: any) => Number(refund.amount))).toEqual([4])
      await sweep()
      expect((await found(sale)).checks).toBe(0)
    })

    it('F28 a refund larger than the part on the order is refused', async () => {
      const sale = await sell('held'), { id: paymentId } = await paymentOf(sale)
      await post(`/admin/payments/${paymentId}/capture`, { amount: 4 })
      stopAfterStripe()
      expect((await api.post(`/admin/payments/${paymentId}/capture`, { amount: 6 }, { headers, validateStatus: () => true })).status).toBe(500)
      await age(sale)
      await payByHand(sale, 6)
      const before = await books(sale), id = refundAtStripe(sale, 500)
      expect(before).toMatchObject({ paid: 10, transactions: [4, 6], captures: [{}, {}] })
      expect(await applyStripe(id).then(() => 'no refusal', (error: Error) => error.message))
        .toContain(`Stripe refund ${id} of 500 does not fit: Medusa refunded 0, Stripe counted 500, captured 400`)
      expect(await pg()('refund').where({ payment_id: paymentId })).toEqual([])
      expect(await books(sale)).toEqual(before)
    })

    it('F22 a refund of a recorded payment is noted and can be applied', async () => {
      const sale = await sell('recorded'), found = refundCheck(), id = refundAtStripe(sale)
      await sweep()
      expect(await found(sale)).toEqual({ notes: [['stripe_more', 1000, 0]], markers: 0, lines: 1, checks: 1 })
      await applyStripe(id)
      expect(await books(sale)).toMatchObject({ paid: 10, transactions: [10, -10] })
      expect((await pg()('refund').where({ payment_id: (await paymentOf(sale)).id })).map((refund: any) => Number(refund.amount))).toEqual([10])
      expect((await found(sale)).checks).toBe(0)
    })

    it('F22 a refund of a payment without any capture row is still noted', async () => {
      const { sale } = await settled('held'), found = refundCheck()
      fakeStripe.setIntentStatus(sale.pi, 'succeeded')
      const id = refundAtStripe(sale)
      await sweep()
      expect((await books(sale)).captures).toEqual([])
      expect(await found(sale)).toEqual({ notes: [['stripe_more', 1000, 0]], markers: 0, lines: 1, checks: 1 })
      expect(await applyStripe(id).then(() => 'no refusal', (error: Error) => error.message)).toContain('does not fit: Medusa refunded 0, Stripe counted 1000, captured 0')
    })
  },
})
