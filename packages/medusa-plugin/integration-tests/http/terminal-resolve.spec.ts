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

    type Stop = 'received' | 'received, transaction missing' | 'held'
    /** A 10.00 sale whose card payment is uncertain: taken by Stripe, or only held by it. */
    async function sell(stop: Stop): Promise<Sale> {
      const id = randomUUID(), clientOrderId = randomUUID(), createdAt = new Date().toISOString()
      const { paymentIntentId: pi } = await post('/tally/v1/terminal/collect', { clientPaymentId: id, amountMinor: 1000, currency: 'eur', readerId: 'tmr_A' })
      fakeStripe.present('tmr_A', '4242424242424242')
      await api.get(`/tally/v1/terminal/status?${new URLSearchParams({ clientPaymentId: id, paymentIntentId: pi })}`, { headers })
      if (stop === 'held') fakeStripe.failNextCapture({ kind: 'network' })
      else if (stop === 'received') stopAfterStripe()
      else stopBeforeTransaction()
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
    async function payByHand({ orderId }: Sale) {
      const { payment_collection: { id } } = await post('/admin/payment-collections', { order_id: orderId, amount: 10 })
      await post(`/admin/payment-collections/${id}/mark-as-paid`, { order_id: orderId })
      const payment = await pg()('payment').where({ payment_collection_id: id }).first()
      return () => post(`/admin/payments/${payment.id}/refund`, { amount: 10 })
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

    it('C2 record checks the amount Stripe received', async () => {
      const { sale } = await settled('received'), before = await books(sale), lines = printed()
      fakeStripe.setAmountReceived(sale.pi, 600)
      await run(sale.id, 'record', 'Sam', 'Till')
      expect(await ended(sale)).toEqual(['uncertain', null, null])
      expect(await books(sale)).toEqual(before)
      expect(lines()).toEqual([line(sale, 'record', 'uncertain')])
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

    it('C4 record takes a held payment once and books it once', async () => {
      const { sale } = await settled('held')
      expect(fakeStripe.counters.captures).toBe(0)
      await run(sale.id, 'record', 'Sam', 'Till')
      await sweep()
      expect(await ended(sale)).toEqual(['captured', null, null])
      expect(await books(sale)).toMatchObject({ paid: 20, transactions: [10, 10], captures: [{}], stripe: { captures: 1, refunds: 0, intentCancels: 0 } })
    })

    it('C5 end is refused once the order has room, and the next sweep records the payment', async () => {
      const { sale, refund } = await settled('received')
      await refund()
      const before = [await rowOf(sale), await books(sale)]
      await refused('the store records it by itself at the next check; nothing changed', sale.id, 'end', 'Sam')
      expect([await rowOf(sale), await books(sale)]).toEqual(before)
      await sweep()
      expect(await ended(sale)).toEqual(['captured', null, null])
      expect(await books(sale)).toMatchObject({ transactions: [10, -10, 10] })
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
  },
})
