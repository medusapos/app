// Throwaway: prints what an order looks like after each probe. Removed before review.
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils'
import { capturePaymentWorkflow, refundPaymentWorkflow } from '@medusajs/medusa/core-flows'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import type { CommandEnvelope, OrderCreatePayload } from '@tallyui/core' with { 'resolution-mode': 'import' }
import { sweepTerminalLegs } from '../../src/modules/tally-terminal/sweep'
import { TALLY_LEDGER_MODULE } from '../../src/modules/tally-ledger'
import { TALLY_TERMINAL_MODULE } from '../../src/modules/tally-terminal'
import { withTerminalLegLocks } from '../../src/modules/tally-terminal/leg-lock'
import type TallyTerminalModuleService from '../../src/modules/tally-terminal/service'
import { fakeStripe, installFakeStripeFetch } from '../fake-stripe'
import { seed } from './seed'

jest.setTimeout(180000)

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
      const email = 'pos-admin@example.com'
      const password = 'integration-test-password'
      const user = await container.resolve(Modules.USER).createUsers({ email })
      const auth = container.resolve(Modules.AUTH)
      const { authIdentity, error } = await auth.register('emailpass', { body: { email, password } })
      expect(error).toBeUndefined()
      await auth.updateAuthIdentities({ id: authIdentity!.id, app_metadata: { user_id: user.id } })
      const login = await api.post('/auth/user/emailpass', { email, password })
      expect(login.status).toBe(200)
      headers = { Authorization: `Bearer ${login.data.token}`, 'X-Tally-Protocol': '1' }
    })
    afterAll(() => restoreFetch())
    beforeEach(() => {
      fakeStripe.reset()
      fakeStripe.addReader('tmr_A', { location: 'tml_test' })
    })
    afterEach(() => jest.restoreAllMocks())

    const pg = () => container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    const row = (clientPaymentId: string) => pg()('tally_terminal_payment').where({ client_payment_id: clientPaymentId }).first()
    const paymentsOf = (sessionId: string) => pg()('payment').where({ payment_session_id: sessionId })
    const capturesOf = async (clientPaymentId: string) => {
      const [payment] = await paymentsOf((await row(clientPaymentId)).payment_session_id)
      return payment ? pg()('capture').where({ payment_id: payment.id }).whereNull('deleted_at') : []
    }
    const sweep = () => sweepTerminalLegs(container)
    type Entry = { orderId: string; clientOrderId: string; clientPaymentId: string }
    const leg = (entry: Entry) => pg()('tally_terminal_payment').where({ client_payment_id: entry.clientPaymentId })
    const post = (body?: unknown) => api.post('/tally/v1/payment-outcomes', body, { headers, validateStatus: () => true })
    const ask = async (...payments: Entry[]) => {
      const response = await post({ payments })
      expect(response.status).toBe(200)
      return response.data
    }
    const answer = ({ clientOrderId, clientPaymentId }: Entry, state: string, holdReleased?: boolean) =>
      ({ clientOrderId, clientPaymentId, state, ...(holdReleased === undefined ? {} : { holdReleased }) })
    const check = async (entry: Entry, state: string, holdReleased?: boolean) =>
      expect(await ask(entry)).toEqual({ payments: [answer(entry, state, holdReleased)] })

    type Mode = 'captured' | 'open' | 'released' | 'none' | 'uncertain' | 'cash' | 'external'
    const send = (command: CommandEnvelope<OrderCreatePayload>) =>
      api.post('/tally/v1/commands', { commands: [command] }, { headers, validateStatus: () => true })
    /** A €10 sale with one payment per amount; `pi` and `entry` are the first one's. */
    async function sell(mode: Mode = 'captured', amounts = [1000], { loseAnswer = false, cashMinor = 0 } = {}) {
      const clientOrderId = randomUUID(), createdAt = new Date().toISOString()
      const legs = amounts.map(amountMinor => ({ clientPaymentId: randomUUID(), amountMinor, pi: '' }))
      for (const leg of mode === 'cash' || mode === 'external' ? [] : legs) {
        const { clientPaymentId, amountMinor } = leg
        const collect = await api.post('/tally/v1/terminal/collect', { clientPaymentId, amountMinor, currency: 'eur', readerId: 'tmr_A' }, { headers })
        expect(collect.data).toMatchObject({ ok: true, state: 'pending' })
        const pi = leg.pi = collect.data.paymentIntentId
        fakeStripe.present('tmr_A', '4242424242424242')
        const query = new URLSearchParams({ clientPaymentId, paymentIntentId: pi })
        expect((await api.get(`/tally/v1/terminal/status?${query}`, { headers })).data).toMatchObject({ state: 'authorized' })
      }
      if (mode === 'open') {
        fakeStripe.failNextCapture({ kind: 'refused', intentStatus: 'requires_payment_method' })
        fakeStripe.failNextIntentCancel()
      }
      if (mode === 'released') fakeStripe.failNextCapture({ kind: 'refused', intentStatus: 'canceled' })
      if (mode === 'uncertain') fakeStripe.failNextCapture({ kind: 'network' })
      if (mode === 'none') {
        const legs = require('../../.medusa/server/src/workflows/tally-order-create/terminal-legs')
        jest.spyOn(legs, 'captureTerminalLegs').mockRejectedValueOnce(new Error('crash before capture'))
      }
      const command: CommandEnvelope<OrderCreatePayload> = {
        id: randomUUID(), type: 'order.create', version: 1, createdAt, deviceId: 'test-register', attempt: 1,
        payload: { clientOrderId, createdAt, currency: 'EUR', pricesIncludeTax: true,
          lines: [{ clientLineId: randomUUID(), variantId: data.variantA, quantity: 1, unitPriceMinor: 1000 }],
          subtotalMinor: 840, taxMinor: 160, totalMinor: 1000,
          payments: legs.map(({ clientPaymentId, amountMinor, pi }) => ({ clientPaymentId, method: mode === 'cash' ? 'cash' : 'external', amountMinor,
            ...(mode === 'cash' ? {} : { reference: pi || 'outside-reader' }) })) },
      }
      if (cashMinor) command.payload.payments.push({ clientPaymentId: randomUUID(), method: 'cash', amountMinor: cashMinor })
      if (loseAnswer) {
        jest.spyOn(container.resolve<any>(TALLY_LEDGER_MODULE), 'complete').mockRejectedValueOnce(new Error('crash after capture'))
      }
      const response = await send(command)
      let orderId: string
      if (mode === 'none' || loseAnswer) {
        expect(response.status).toBe(503)
        const record = await row(legs[0].clientPaymentId)
        if (mode === 'none') expect(record).toMatchObject({ state: 'recorded', capture_state: 'none' })
        orderId = record.order_id
      } else {
        expect(response.status).toBe(200)
        expect(response.data.results[0].status).toBe('applied')
        orderId = response.data.results[0].serverRefs.orderId
      }
      const entries = legs.map(({ clientPaymentId }) => ({ orderId, clientOrderId, clientPaymentId }))
      return { pi: legs[0].pi, entry: entries[0], pis: legs.map(leg => leg.pi), entries, command }
    }

    it('OA1 returns captured without changing records or calling Stripe', async () => {
      const { entry } = await sell()
      const rows = await pg()('tally_terminal_payment').select()
      const counters = fakeStripe.counters, fetch = jest.spyOn(globalThis, 'fetch')
      await check(entry, 'captured')
      expect(await pg()('tally_terminal_payment').select()).toEqual(rows)
      expect(fetch.mock.calls.filter(([url]) => String(url).startsWith('https://api.stripe.com/'))).toHaveLength(0)
      expect(fakeStripe.counters).toEqual(counters)
    })

    it('OA2 reports the released hold after capture fails', async () => {
      await check((await sell('released')).entry, 'failed', true)
    })

    it('OA3 reports the open hold when cancellation also fails', async () => {
      await check((await sell('open')).entry, 'failed', false)
    })

    it('OA4 observes a later cancellation', async () => {
      const { entry, pi } = await sell('open')
      fakeStripe.setIntentStatus(pi, 'canceled')
      await sweep()
      await check(entry, 'failed', true)
    })

    it('OA4 re-reads the leg after selection before asking Stripe', async () => {
      const { entry, pi } = await sell('open')
      const records = container.resolve<TallyTerminalModuleService>(TALLY_TERMINAL_MODULE)
      const list = records.listTallyTerminalPayments.bind(records)
      jest.spyOn(records, 'listTallyTerminalPayments').mockImplementationOnce(async (...args) => {
        const listed = await list(...args)
        expect(listed).toContainEqual(expect.objectContaining({ client_payment_id: entry.clientPaymentId }))
        await leg(entry).update({ hold_released: true })
        return listed
      })
      fakeStripe.setIntentStatus(pi, 'succeeded')
      const fetch = jest.spyOn(globalThis, 'fetch')
      await sweep()
      expect(fetch.mock.calls.some(([url]) => String(url).endsWith('/' + pi))).toBe(false)
      expect(await capturesOf(entry.clientPaymentId)).toHaveLength(0)
      await check(entry, 'failed', true)
    })

    it('OA5 records a late full capture once without taking more money', async () => {
      const { entry, pi } = await sell('open')
      fakeStripe.setIntentStatus(pi, 'succeeded')
      const before = fakeStripe.counters.captures
      for (let pass = 0; pass < 2; pass++) {
        await sweep()
        await check(entry, 'captured')
        const recorded = await capturesOf(entry.clientPaymentId)
        expect(recorded).toHaveLength(1)
        expect(Number(recorded[0].amount)).toBe(10)
        expect(fakeStripe.counters.captures).toBe(before)
      }
    })

    it('OA5 finishes recording a payment Medusa already captured', async () => {
      const { entry, pi } = await sell('open')
      fakeStripe.setIntentStatus(pi, 'succeeded')
      const [payment] = await paymentsOf((await row(entry.clientPaymentId)).payment_session_id)
      await capturePaymentWorkflow(container).run({ input: { payment_id: payment.id } })
      const capture = jest.spyOn((container.resolve(Modules.PAYMENT) as any).paymentProviderService_, 'capturePayment')
      await sweep()
      await check(entry, 'captured')
      expect(capture).not.toHaveBeenCalled()
      expect(await capturesOf(entry.clientPaymentId)).toHaveLength(1)
    })

    it('OA6 keeps checking without capturing an open, processing, unreachable or mismatched payment', async () => {
      const { entry, pi } = await sell('open')
      const capture = jest.spyOn(container.resolve(Modules.PAYMENT), 'capturePayment')
      const warn = jest.spyOn(container.resolve(ContainerRegistrationKeys.LOGGER), 'warn')
      const fetch = jest.spyOn(globalThis, 'fetch')
      const unchanged = async () => {
        const before = await leg(entry).first()
        fetch.mockClear()
        await sweep()
        expect(fetch.mock.calls.filter(([url]) => String(url).endsWith('/' + pi))).toHaveLength(1)
        expect(await leg(entry).first()).toEqual(before)
        expect(await capturesOf(entry.clientPaymentId)).toHaveLength(0)
        expect(capture).not.toHaveBeenCalled()
        await check(entry, 'failed', false)
      }
      for (const status of ['requires_capture', 'processing', 'unreachable']) {
        if (status === 'unreachable') fakeStripe.failNext('/v1/payment_intents/' + pi, 'network')
        else fakeStripe.setIntentStatus(pi, status)
        await unchanged()
        if (status === 'requires_capture') expect(fakeStripe.intent(pi)).toMatchObject({ status, amount_capturable: 1000, amount_received: 0 })
        if (status === 'unreachable') continue
        // The status alone decides: a full amount on a payment that hasn't succeeded records nothing either.
        fakeStripe.setAmountReceived(pi, 1000)
        await unchanged()
        fakeStripe.setAmountReceived(pi, 0)
      }
      fakeStripe.setIntentStatus(pi, 'succeeded')
      for (const [received, expected] of [[900, 1000], [1000, 900], [900, 900]]) {
        fakeStripe.setAmountReceived(pi, received)
        await leg(entry).update({ amount_minor: expected })
        warn.mockClear()
        await unchanged()
        const messages = warn.mock.calls.filter(([message]) => message.includes(entry.clientPaymentId))
        expect(messages).toHaveLength(1)
        for (const part of [pi, String(received), String(expected), '1000', 'person']) expect(messages[0][0]).toContain(part)
      }
    })

    it('OA6 leaves the row alone when Medusa refuses the late capture', async () => {
      const { entry, pi } = await sell('open')
      const [payment] = await paymentsOf((await row(entry.clientPaymentId)).payment_session_id)
      await container.resolve(Modules.PAYMENT).cancelPayment(payment.id)
      fakeStripe.setIntentStatus(pi, 'succeeded')
      const warn = jest.spyOn(container.resolve(ContainerRegistrationKeys.LOGGER), 'warn')
      const before = await leg(entry).first()
      await sweep()
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(entry.clientPaymentId))
      expect(await leg(entry).first()).toEqual(before)
      expect(await capturesOf(entry.clientPaymentId)).toHaveLength(0)
      await check(entry, 'failed', false)
    })

    it('OA7 returns unknown before capture and after an uncertain capture', async () => {
      for (const mode of ['none', 'uncertain'] as const) await check((await sell(mode)).entry, 'unknown')
    })

    it('OA8 follows a legacy failed row until released and leaves a 31-day-old hold alone', async () => {
      const { entry, pi } = await sell('open')
      await leg(entry).update({ hold_released: null })
      await check(entry, 'failed', false)
      fakeStripe.setIntentStatus(pi, 'canceled')
      await sweep()
      await check(entry, 'failed', true)
      await leg(entry).update({ created_at: new Date(Date.now() - 31 * 86400000), hold_released: false })
      const fetch = jest.spyOn(globalThis, 'fetch')
      await sweep()
      expect(fetch.mock.calls.some(([url]) => String(url).endsWith('/' + pi))).toBe(false)
      await check(entry, 'failed', false)
    })

    it('OA9 requires a recorded leg on the order', async () => {
      const { entry } = await sell()
      for (const state of ['authorized', 'declined', 'cancelled']) {
        await leg(entry).update({ state })
        await check(entry, 'unknown')
      }
      await leg(entry).update({ state: 'recorded', order_id: null })
      await check(entry, 'unknown')
    })

    it('OA10 checks each order id, the sales channel, and deletion', async () => {
      const { entry } = await sell()
      const other = (await sell()).entry
      await check({ ...entry, orderId: other.orderId }, 'unknown')
      await check({ ...entry, clientOrderId: other.clientOrderId }, 'unknown')
      await check({ ...entry, clientPaymentId: other.clientPaymentId }, 'unknown')
      const channel = await container.resolve(Modules.SALES_CHANNEL).createSalesChannels({ name: 'Other till' })
      const order = () => pg()('order').where({ id: entry.orderId })
      await order().update({ sales_channel_id: channel.id })
      await check(entry, 'unknown')
      await order().update({ sales_channel_id: data.channelId, deleted_at: new Date() })
      await check(entry, 'unknown')
      await pg()('store').update({ default_sales_channel_id: null })
      await check(other, 'unknown')
    })

    it('OA11 deduplicates pairs, refuses conflicting store ids and leaves other payment methods unknown', async () => {
      const { entry } = await sell()
      const cash = (await sell('cash')).entry, external = (await sell('external')).entry
      expect(await ask(entry, cash, entry, external)).toEqual({ payments: [
        answer(entry, 'captured'), answer(cash, 'unknown'), answer(external, 'unknown'),
      ] })
      const conflict = { ...entry, orderId: cash.orderId }
      for (const pair of [[entry, conflict], [conflict, entry]]) {
        expect(await ask(...pair)).toEqual({ payments: [answer(entry, 'unknown')] })
      }
    })

    it('OA12 rejects the whole malformed batch and accepts up to 50 entries', async () => {
      const entry = { orderId: 'o', clientOrderId: 'c', clientPaymentId: 'p' }
      for (const body of [undefined, {}, { payments: [] }, { payments: Array(51).fill(entry) }, { payments: [entry, {}] },
        { payments: [{ orderId: 'o', clientOrderId: 'c' }] }, { payments: [{ ...entry, orderId: 1 }] },
        { payments: [{ ...entry, clientPaymentId: 'x'.repeat(256) }] }, { payments: [{ ...entry, clientOrderId: '' }] },
        { payments: [{ ...entry, extra: true }] }, { payments: [entry], extra: true }]) {
        const response = await post(body)
        expect(response.status).toBe(400)
        expect(response.data).toEqual({ code: 'invalid_payload', message: expect.any(String) })
      }
      expect(await ask(...Array(50).fill(entry))).toEqual({ payments: [answer(entry, 'unknown')] })
    })

    it('OA13 keeps a refunded payment captured', async () => {
      const { entry } = await sell()
      const [payment] = await paymentsOf((await row(entry.clientPaymentId)).payment_session_id)
      await refundPaymentWorkflow(container).run({ input: { payment_id: payment.id, amount: 10 } })
      expect(fakeStripe.counters.refunds).toBe(1)
      await check(entry, 'captured')
    })

    const captureState = async (entry: Entry) => (await leg(entry).first()).capture_state
    /** Finds the warnings about a payment that hold `words`, from here on. */
    const warnings = () => {
      const warn = jest.spyOn(container.resolve(ContainerRegistrationKeys.LOGGER), 'warn')
      return (entry: Entry, words: string) =>
        warn.mock.calls.map(([message]) => String(message)).filter(message => message.includes(entry.clientPaymentId) && message.includes(words))
    }
    const ARRIVED = 'has now arrived'
    /**
     * The requests about a PaymentIntent the plugin's own Stripe client sends while `fn` runs.
     * Each sweep also lists Stripe's refunds (reconcileTerminalRefunds); that is left out.
     */
    async function stripeRequests(fn: () => Promise<unknown>) {
      const fetch = jest.spyOn(globalThis, 'fetch')
      await fn()
      const calls = fetch.mock.calls.filter(([url]) => String(url).startsWith('https://api.stripe.com/'))
        .map(([url, init]) => `${init?.method ?? 'GET'} ${new URL(String(url)).pathname}`)
        .filter(request => request.includes('/payment_intents/'))
      fetch.mockRestore()
      return calls
    }

    it('OC1 a retry records a payment Stripe already took in full, without a new capture', async () => {
      const logged = warnings()
      for (const mode of ['none', 'uncertain'] as const) {
        const { entry, pi } = await sell(mode)
        fakeStripe.setIntentStatus(pi, 'succeeded')
        const before = fakeStripe.counters.captures
        expect(await stripeRequests(sweep)).toEqual([`GET /v1/payment_intents/${pi}`])
        await sweep()
        await check(entry, 'captured')
        expect(await capturesOf(entry.clientPaymentId)).toHaveLength(1)
        expect(fakeStripe.counters.captures).toBe(before)
        expect(logged(entry, ARRIVED)).toEqual([])
      }
    })

    it('OC2 a retry records nothing when Stripe took another amount', async () => {
      const logged = warnings()
      for (const mode of ['none', 'uncertain'] as const) for (const expected of [1000, 600]) {
        const { entry, pi } = await sell(mode)
        fakeStripe.setIntentStatus(pi, 'succeeded')
        fakeStripe.setAmountReceived(pi, 600)
        await leg(entry).update({ amount_minor: expected })
        for (const pass of [1, 2]) {
          await sweep()
          await check(entry, 'unknown')
          expect(await captureState(entry)).toBe('uncertain')
          expect(await capturesOf(entry.clientPaymentId)).toHaveLength(0)
          expect(logged(entry, `(${pi}): received 600, expected ${expected} on the leg and 1000 in Medusa. A person must check this payment.`)).toHaveLength(pass)
        }
      }
    })

    it('OC3 a retry captures nothing while Stripe does not answer the read', async () => {
      const logged = warnings()
      for (const mode of ['none', 'uncertain'] as const) {
        const { entry, pi } = await sell(mode)
        const capture = jest.spyOn(container.resolve(Modules.PAYMENT), 'capturePayment')
        fakeStripe.failNext('/v1/payment_intents/' + pi, 'network')
        await sweep()
        expect(capture).not.toHaveBeenCalled()
        expect(fakeStripe.intent(pi)).toMatchObject({ status: 'requires_capture', amount_received: 0 })
        expect(await captureState(entry)).toBe('uncertain')
        expect(logged(entry, 'payment_capture_uncertain')).toHaveLength(1)
        await check(entry, 'unknown')
        await sweep()
        await check(entry, 'captured')
        expect(fakeStripe.intent(pi)).toMatchObject({ status: 'succeeded', amount_received: 1000 })
        capture.mockRestore()
      }
    })

    it('OC4 a resend of order.create checks an uncertain payment, each card part alone', async () => {
      const { entries: [short, full], pis, command } = await sell('none', [600, 400])
      // The store stops again after two captures without an answer: both rows are uncertain, the command is unfinished.
      for (const _ of pis) fakeStripe.failNextCapture({ kind: 'network' })
      jest.spyOn(container.resolve<any>(TALLY_LEDGER_MODULE), 'complete').mockRejectedValueOnce(new Error('crash after capture'))
      expect((await send(command)).status).toBe(503)
      for (const entry of [short, full]) expect(await captureState(entry)).toBe('uncertain')
      for (const pi of pis) fakeStripe.setIntentStatus(pi, 'succeeded')
      fakeStripe.setAmountReceived(pis[0], 500)
      const { data: { results: [result] } } = await send(command)
      expect(result).toMatchObject({ status: 'applied',
        warnings: [{ code: 'payment_capture_uncertain', clientPaymentId: short.clientPaymentId, paymentIntentId: pis[0] }] })
      expect(result.warnings).toHaveLength(1)
      expect(await ask(short, full)).toEqual({ payments: [answer(short, 'unknown'), answer(full, 'captured')] })
      expect(await captureState(short)).toBe('uncertain')
      expect(await capturesOf(short.clientPaymentId)).toHaveLength(0)
      expect(await capturesOf(full.clientPaymentId)).toHaveLength(1)
      expect(fakeStripe.counters.captures).toBe(0)
    })

    it('OC5 the first capture of a sale asks Stripe nothing more', async () => {
      let sale!: Awaited<ReturnType<typeof sell>>
      const requests = await stripeRequests(async () => { sale = await sell() })
      const read = `GET /v1/payment_intents/${sale.pi}`
      // One read by the till's status poll, one by order.create's plan check.
      expect(requests).toEqual([read, read])
      // The order exists by now, so sending the sale again is a second look: one read.
      const crashed = await sell('none')
      expect(await stripeRequests(() => send(crashed.command))).toEqual([`GET /v1/payment_intents/${crashed.pi}`])
      await check(crashed.entry, 'captured')
    })

    it('OC6 a payment reported as not taken that arrives after all is logged once', async () => {
      const logged = warnings()
      for (const inMedusa of [false, true]) {
        const { entry, pi } = await sell('open')
        fakeStripe.setIntentStatus(pi, 'succeeded')
        if (inMedusa) {
          const [payment] = await paymentsOf((await leg(entry).first()).payment_session_id)
          await capturePaymentWorkflow(container).run({ input: { payment_id: payment.id } })
        }
        // A sweep that cannot write the row says nothing yet.
        jest.spyOn(container.resolve<TallyTerminalModuleService>(TALLY_TERMINAL_MODULE), 'updateTallyTerminalPayments')
          .mockRejectedValueOnce(new Error('no write'))
        await sweep()
        await check(entry, 'failed', false)
        expect(logged(entry, ARRIVED)).toEqual([])
        for (let pass = 0; pass < 2; pass++) await sweep()
        await check(entry, 'captured')
        expect(await capturesOf(entry.clientPaymentId)).toHaveLength(1)
        const lines = logged(entry, ARRIVED)
        expect(lines).toHaveLength(1)
        for (const part of [entry.orderId, pi, 'reported as not taken', 'also paid another way']) expect(lines[0]).toContain(part)
      }
    })

    it('OC7 leaves a failed payment alone while another request holds its lock', async () => {
      const { entry, pi } = await sell('open')
      fakeStripe.setIntentStatus(pi, 'succeeded')
      expect(await stripeRequests(() => withTerminalLegLocks(container, [entry.clientPaymentId], sweep))).toEqual([])
      await check(entry, 'failed', false)
      expect(await capturesOf(entry.clientPaymentId)).toHaveLength(0)
    })

    it('OC8 returns unknown for a deleted payment row', async () => {
      const { entry } = await sell()
      await leg(entry).update({ deleted_at: new Date() })
      await check(entry, 'unknown')
    })

    it('OC9 answers the rest of a batch that holds an id with a NUL character', async () => {
      const { entry } = await sell()
      const broken = { ...entry, clientPaymentId: 'a\0b' }
      expect(await ask(broken, entry)).toEqual({ payments: [answer(broken, 'unknown'), answer(entry, 'captured')] })
    })

    it('OC10 a retry treats an open, processing, cancelled or recorded payment as before', async () => {
      for (const mode of ['none', 'uncertain'] as const) {
        const { entry: recorded } = await sell(mode)
        const [payment] = await paymentsOf((await leg(recorded).first()).payment_session_id)
        await capturePaymentWorkflow(container).run({ input: { payment_id: payment.id } })
        expect((await stripeRequests(sweep)).filter(request => request.endsWith('/' + payment.data.id))).toHaveLength(1)
        await check(recorded, 'captured')
        for (const [status, state, released] of [['requires_capture', 'captured'], ['processing', 'unknown'], ['canceled', 'failed', true]] as const) {
          const { entry, pi } = await sell(mode)
          fakeStripe.setIntentStatus(pi, status)
          await sweep()
          await check(entry, state, released)
          expect(await captureState(entry)).toBe(state === 'unknown' ? 'uncertain' : state)
          expect(await capturesOf(entry.clientPaymentId)).toHaveLength(state === 'captured' ? 1 : 0)
        }
      }
    })

    const resend = async (command: CommandEnvelope<OrderCreatePayload>) => {
      const response = await send(command)
      expect(response.status).toBe(200)
      expect(response.data.results[0].status).toBe('applied')
      return response.data.results[0]
    }
    const unconfirmed = ({ clientPaymentId }: Entry, paymentIntentId: string) => ({ code: 'payment_capture_uncertain', clientPaymentId, paymentIntentId })
    /** Presses Capture in Medusa Admin; answers how to read what Medusa then holds. */
    const adminCapture = async (entry: Entry) => {
      const [{ id }] = await paymentsOf((await leg(entry).first()).payment_session_id)
      expect((await api.post(`/admin/payments/${id}/capture`, {}, { headers })).status).toBe(200)
      return async () => [await pg()('payment').where({ id }).first(), await pg()('capture').where({ payment_id: id })]
    }

    it('OC11 a sale sent again before its capture compares what Stripe received', async () => {
      const logged = warnings()
      for (const received of [600, 1000]) {
        const { entry, pi, command } = await sell('none')
        fakeStripe.setIntentStatus(pi, 'succeeded')
        fakeStripe.setAmountReceived(pi, received)
        const result = await resend(command), full = received === 1000
        expect(result.warnings).toEqual(full ? undefined : [unconfirmed(entry, pi)])
        for (const looks of [1, 2]) {
          expect(await captureState(entry)).toBe(full ? 'captured' : 'uncertain')
          await check(entry, full ? 'captured' : 'unknown')
          expect(await capturesOf(entry.clientPaymentId)).toHaveLength(full ? 1 : 0)
          expect(logged(entry, `(${pi}): received 600, expected 1000 on the leg and 1000 in Medusa.`)).toHaveLength(full ? 0 : looks)
          await sweep()
        }
      }
      const { entries: [short, full], pis, command } = await sell('none', [600, 400])
      for (const pi of pis) fakeStripe.setIntentStatus(pi, 'succeeded')
      fakeStripe.setAmountReceived(pis[0], 500)
      expect((await resend(command)).warnings).toEqual([unconfirmed(short, pis[0])])
      expect(await ask(short, full)).toEqual({ payments: [answer(short, 'unknown'), answer(full, 'captured')] })
      expect(await capturesOf(short.clientPaymentId)).toHaveLength(0)
      expect(await capturesOf(full.clientPaymentId)).toHaveLength(1)
      // The first run can also stop before the order is completed.
      const early = await sell('none')
      await pg()('order').where({ id: early.entry.orderId }).update({ status: 'pending' })
      fakeStripe.setIntentStatus(early.pi, 'succeeded')
      fakeStripe.setAmountReceived(early.pi, 600)
      expect((await resend(early.command)).warnings).toEqual([unconfirmed(early.entry, early.pi)])
      expect(await capturesOf(early.entry.clientPaymentId)).toHaveLength(0)
      expect(fakeStripe.counters.captures).toBe(0)
    })

    it('OC12 a sale sent again captures an open hold once, and nothing while Stripe does not answer', async () => {
      const open = await sell('none')
      expect((await resend(open.command)).warnings).toBeUndefined()
      await sweep()
      await check(open.entry, 'captured')
      expect(await capturesOf(open.entry.clientPaymentId)).toHaveLength(1)
      expect(fakeStripe.counters.captures).toBe(1)

      const { entry, pi, command } = await sell('none')
      const capture = jest.spyOn(container.resolve(Modules.PAYMENT), 'capturePayment')
      fakeStripe.failNext('/v1/payment_intents/' + pi, 'network')
      expect((await resend(command)).warnings).toEqual([unconfirmed(entry, pi)])
      expect(capture).not.toHaveBeenCalled()
      expect(fakeStripe.intent(pi)).toMatchObject({ status: 'requires_capture', amount_received: 0 })
      expect(await captureState(entry)).toBe('uncertain')
      await check(entry, 'unknown')
      await sweep()
      await check(entry, 'captured')
      expect(fakeStripe.counters.captures).toBe(2)
    })

    it('OC13 a capture made in Medusa Admin is compared before an unconfirmed payment counts as captured', async () => {
      const logged = warnings()
      for (const mode of ['uncertain', 'none'] as const) for (const received of [600, 0, 1000, 'no answer'] as const) {
        const { entry, pi, command } = await sell(mode)
        fakeStripe.setIntentStatus(pi, 'succeeded')
        const inMedusa = await adminCapture(entry), before = await inMedusa()
        expect(before[1]).toHaveLength(1)
        if (received === 0) fakeStripe.setIntentStatus(pi, 'requires_capture')
        if (received === 'no answer') fakeStripe.failNext('/v1/payment_intents/' + pi, 'network')
        else fakeStripe.setAmountReceived(pi, received)
        // The first look is a sweep for the uncertain row and the sale sent again for the other; the second is a sweep.
        if (mode === 'uncertain') await sweep()
        else expect((await resend(command)).warnings).toEqual(received === 1000 ? undefined : [unconfirmed(entry, pi)])
        for (const looks of [1, 2]) {
          const captured = received === 1000 || (received === 'no answer' && looks === 2)
          await check(entry, captured ? 'captured' : 'unknown')
          expect(await captureState(entry)).toBe(captured ? 'captured' : 'uncertain')
          expect(logged(entry, `(${pi}): received ${received}, expected 1000`)).toHaveLength(typeof received === 'number' && received < 1000 ? looks : 0)
          expect(await inMedusa()).toEqual(before)
          await sweep()
        }
      }
      expect(fakeStripe.counters).toMatchObject({ captures: 0, refunds: 0, intentCancels: 0 })
    })

    it('OC14 a capture made in Medusa Admin leaves a failed payment failed when Stripe received less', async () => {
      const logged = warnings()
      const { entry, pi } = await sell('open')
      fakeStripe.setIntentStatus(pi, 'succeeded')
      fakeStripe.setAmountReceived(pi, 600)
      const inMedusa = await adminCapture(entry), before = await inMedusa()
      for (const looks of [1, 2]) {
        await sweep()
        await check(entry, 'failed', false)
        expect(logged(entry, `(${pi}): received 600, expected 1000`)).toHaveLength(looks)
        expect(await inMedusa()).toEqual(before)
      }
      expect(logged(entry, ARRIVED)).toEqual([])
    })

    it('OC15 a refused second look logs the code from Stripe, never its message', async () => {
      const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
      const logs = (['warn', 'error', 'info'] as const).map(level => jest.spyOn(logger, level))
      const { pi, command } = await sell('none')
      for (const look of [() => resend(command), sweep]) {
        // The fake's message for this is "Injected api_key_expired".
        fakeStripe.failNext('/v1/payment_intents/' + pi, 'api_key_expired')
        await look()
      }
      const lines = logs.flatMap(log => log.mock.calls.map(([message]) => String(message)))
      expect(lines.filter(line => line.includes(pi) && line.includes('Stripe refused (api_key_expired)'))).toHaveLength(2)
      expect(lines.filter(line => line.includes('Injected') || line.includes('could not be asked'))).toEqual([])
    })

    const failed = ({ clientPaymentId }: Entry, paymentIntentId: string, holdReleased: boolean) =>
      ({ code: 'payment_capture_failed', clientPaymentId, paymentIntentId, holdReleased })

    async function checkFailedReplay({ entry, pi, command }: Awaited<ReturnType<typeof sell>>, storedHold: boolean | null) {
      const before = await leg(entry).first()
      expect(before).toMatchObject({ state: 'recorded', capture_state: 'failed', hold_released: storedHold })
      const payments = await paymentsOf(before.payment_session_id)
      const counters = fakeStripe.counters
      const list = jest.spyOn(container.resolve(Modules.PAYMENT), 'listPayments')
      expect(await stripeRequests(async () => {
        const applied = await resend(command)
        expect(applied.warnings).toEqual([failed(entry, pi, storedHold === true)])
        const replay = await send(command)
        expect(replay.status).toBe(200)
        expect(replay.data.results).toEqual([{ ...applied, status: 'duplicate' }])
      })).toEqual([])
      expect(list).not.toHaveBeenCalled()
      list.mockRestore()
      expect(fakeStripe.counters).toEqual(counters)
      expect(await leg(entry).first()).toEqual(before)
      expect(await paymentsOf(before.payment_session_id)).toEqual(payments)
      expect(await capturesOf(entry.clientPaymentId)).toHaveLength(0)
      await check(entry, 'failed', storedHold === true)
    }

    it.each(['released', 'open'] as const)('FC1 repeats a lost failed capture answer with the hold %s', async mode => {
      await checkFailedReplay(await sell(mode, [1000], { loseAnswer: true }), mode === 'released')
    })

    it('FC2 reports the failure recorded by the sweep after Stripe cancelled the hold', async () => {
      const sale = await sell('none')
      fakeStripe.setIntentStatus(sale.pi, 'canceled')
      await sweep()
      await checkFailedReplay(sale, true)
    })

    it('FC3 a new command carries the released warning from the applied sale', async () => {
      const { entry, pi, command } = await sell('released')
      const before = await leg(entry).first()
      expect(await stripeRequests(async () => {
        expect((await resend({ ...command, id: randomUUID() })).warnings).toEqual([failed(entry, pi, true)])
      })).toEqual([])
      expect(await leg(entry).first()).toEqual(before)
      expect(await capturesOf(entry.clientPaymentId)).toHaveLength(0)
    })

    it('FC3 a new command finds the capture made by the sweep after the answer was lost', async () => {
      const { entry, pi, command } = await sell('open', [1000], { loseAnswer: true })
      await check(entry, 'failed', false)
      fakeStripe.setIntentStatus(pi, 'succeeded')
      await sweep()
      await check(entry, 'captured')
      const before = await leg(entry).first(), captures = await capturesOf(entry.clientPaymentId)
      expect(captures).toHaveLength(1)
      expect(await stripeRequests(async () => {
        expect((await resend({ ...command, id: randomUUID() })).warnings).toBeUndefined()
      })).toEqual([])
      expect(await leg(entry).first()).toEqual(before)
      expect(await capturesOf(entry.clientPaymentId)).toEqual(captures)
    })

    it('FC4 names only the failed part of a captured and failed split', async () => {
      const { entries, pis, command } = await sell('released', [600, 400], { loseAnswer: true })
      const rows = await Promise.all(entries.map(entry => leg(entry).first()))
      const index = rows.findIndex(row => row.capture_state === 'failed')
      expect(rows.map(row => row.capture_state).sort()).toEqual(['captured', 'failed'])
      const counters = fakeStripe.counters
      expect(await stripeRequests(async () => {
        expect((await resend(command)).warnings).toEqual([failed(entries[index], pis[index], true)])
      })).toEqual([])
      expect(fakeStripe.counters).toEqual(counters)
      expect(await Promise.all(entries.map(entry => leg(entry).first()))).toEqual(rows)
      expect(await capturesOf(entries[index].clientPaymentId)).toHaveLength(0)
      expect(await capturesOf(entries[1 - index].clientPaymentId)).toHaveLength(1)
    })

    it.each(['none', 'uncertain'] as const)('FC4 handles the %s part of a split alongside the failed part', async state => {
      const { entries: [first, other], pis, command } = await sell('none', [600, 400])
      fakeStripe.setIntentStatus(pis[0], 'canceled')
      await leg(first).update({ capture_state: 'failed', hold_released: true })
      if (state === 'uncertain') {
        await leg(other).update({ capture_state: 'uncertain' })
        fakeStripe.failNext('/v1/payment_intents/' + pis[1], 'network')
      }
      const before = await leg(first).first()
      expect(await stripeRequests(async () => {
        const { warnings } = await resend(command)
        expect(warnings).toHaveLength(state === 'none' ? 1 : 2)
        expect(warnings).toContainEqual(failed(first, pis[0], true))
        if (state === 'uncertain') expect(warnings).toContainEqual(unconfirmed(other, pis[1]))
      })).toEqual([`GET /v1/payment_intents/${pis[1]}`])
      expect(await leg(first).first()).toEqual(before)
      expect(await capturesOf(first.clientPaymentId)).toHaveLength(0)
      expect(await capturesOf(other.clientPaymentId)).toHaveLength(state === 'none' ? 1 : 0)
      expect(fakeStripe.counters.captures).toBe(state === 'none' ? 1 : 0)
      await check(other, state === 'none' ? 'captured' : 'unknown')
    })

    it('FC4 names both failed cards of a split, each with its own id and hold', async () => {
      const { entries: [first, second], pis, command } = await sell('none', [600, 400])
      await leg(first).update({ capture_state: 'failed', hold_released: true })
      await leg(second).update({ capture_state: 'failed', hold_released: false })
      expect(await stripeRequests(async () => {
        const { warnings } = await resend(command)
        expect(warnings).toHaveLength(2)
        expect(warnings).toContainEqual(failed(first, pis[0], true))
        expect(warnings).toContainEqual(failed(second, pis[1], false))
      })).toEqual([])
      expect(await capturesOf(first.clientPaymentId)).toHaveLength(0)
      expect(await capturesOf(second.clientPaymentId)).toHaveLength(0)
    })

    it('FC4 names only the failed card on a sale paid by card and cash', async () => {
      const sale = await sell('released', [600], { cashMinor: 400, loseAnswer: true })
      await checkFailedReplay(sale, true)
    })

    it('FC5 reports a legacy null hold as unreleased', async () => {
      const sale = await sell('open', [1000], { loseAnswer: true })
      await leg(sale.entry).update({ hold_released: null })
      await checkFailedReplay(sale, null)
    })

    it('FC5 reports the stored failure until the sweep records money received later', async () => {
      const sale = await sell('open', [1000], { loseAnswer: true })
      fakeStripe.setIntentStatus(sale.pi, 'succeeded')
      await checkFailedReplay(sale, false)
      await sweep()
      await check(sale.entry, 'captured')
      expect(await capturesOf(sale.entry.clientPaymentId)).toHaveLength(1)
    })

    it.each(['another order', 'unrecorded'])('FC5 excludes a failed card row that is %s', async kind => {
      const { entry, command } = await sell('released', [1000], { loseAnswer: true })
      if (kind === 'another order') await leg(entry).update({ order_id: (await sell('cash')).entry.orderId })
      else await leg(entry).update({ state: 'authorized' })
      const before = await leg(entry).first()
      expect(await stripeRequests(async () => {
        expect((await resend(command)).warnings).toBeUndefined()
      })).toEqual([])
      expect(await leg(entry).first()).toEqual(before)
      expect(await capturesOf(entry.clientPaymentId)).toHaveLength(0)
    })

    // Interrupted captures (#2012). Medusa makes a capture row, asks Stripe, sets `captured_at`, adds the order's transaction.
    const RECEIVED = 'Stripe received this payment in full, but Medusa did not record it', AGAIN = 'recorded again', PERSON = 'a person must check this payment'
    const paymentOf = async (entry: Entry) => (await paymentsOf((await leg(entry).first()).payment_session_id))[0]
    const adminPost = async (entry: Entry, action: 'capture' | 'refund', body = {}) =>
      (await api.post(`/admin/payments/${(await paymentOf(entry)).id}/${action}`, body, { headers, validateStatus: () => true })).status
    /** Stop A: Stripe takes the money, then neither Medusa's note nor its own clean-up of the capture row happens. */
    function stopAfterStripe() {
      const service = Object.getPrototypeOf(container.resolve(Modules.PAYMENT)), base = Object.getPrototypeOf(service)
      const remove = base.deleteCaptures
      jest.spyOn(service, 'capturePaymentFromProvider_').mockImplementationOnce(async function (this: any, payment: any, capture: any) {
        await this.paymentProviderService_.capturePayment(payment.provider_id, { data: payment.data, context: { idempotency_key: capture.id } })
        throw new Error('the store stopped')
      })
      // Medusa removes its own row by `{ id }`; the plugin's clean-up passes ids and still works.
      const spy = jest.spyOn(base, 'deleteCaptures').mockImplementation(async function (this: any, ids: any, ...rest: any[]) {
        if (Array.isArray(ids)) return remove.call(this, ids, ...rest)
        spy.mockRestore()
        throw new Error('the store stopped')
      })
    }
    /** Stop B: the payment is captured in Medusa, the order's transaction is not added. */
    const stopBeforeTransaction = () => jest.spyOn(Object.getPrototypeOf(container.resolve(Modules.ORDER)), 'addOrderTransactions')
      .mockImplementationOnce(async () => { throw new Error('the store stopped') })
    const age = async (entry: Entry, minutes = 11) =>
      pg()('capture').where({ payment_id: (await paymentOf(entry)).id }).update({ created_at: new Date(Date.now() - minutes * 60000) })
    const captureIds = async (entry: Entry) => (await capturesOf(entry.clientPaymentId)).map((capture: any) => capture.id).sort()
    const transactionsOf = async (entry: Entry) => (await pg()('order_transaction').where({ order_id: entry.orderId }).whereNull('deleted_at'))
      .map((found: any) => ({ amount: Number(found.amount), reference: found.reference, reference_id: found.reference_id })).sort((a: any, b: any) => a.amount - b.amount)
    /** Everything a look can change about an order with one card payment. */
    async function picture(entry: Entry) {
      const { data: { order } } = await api.get(`/admin/orders/${entry.orderId}?fields=id,summary`, { headers })
      return { captures: (await capturesOf(entry.clientPaymentId)).map((capture: any) => Number(capture.amount)).sort(),
        transactions: (await transactionsOf(entry)).map(({ amount, reference }: any) => [reference, amount]),
        paid: order.summary.paid_total, pending: order.summary.pending_difference,
        capturedAt: !!(await paymentOf(entry)).captured_at, row: await captureState(entry), outcome: (await ask(entry)).payments[0].state }
    }
    const stoppedA = { captures: [10], transactions: [], paid: 0, pending: 10, capturedAt: false, row: 'uncertain', outcome: 'unknown' }
    const stoppedB = { ...stoppedA, capturedAt: true }
    const recorded = { captures: [10], transactions: [['capture', 10]], paid: 10, pending: 0, capturedAt: true, row: 'captured', outcome: 'captured' }
    /** The payment is recorded once, its transaction names its capture row, and Stripe captured once. */
    async function checkRecorded(entry: Entry, capturesAtStripe = 1) {
      expect(await picture(entry)).toEqual(recorded)
      expect((await transactionsOf(entry)).map((found: any) => found.reference_id)).toEqual(await captureIds(entry))
      expect(fakeStripe.counters).toMatchObject({ captures: capturesAtStripe, intentCancels: 0, refunds: 0 })
    }
    /** Reads the warnings with `pi` and `words` in them, from here on. */
    const linesAbout = () => {
      const warn = jest.spyOn(container.resolve(ContainerRegistrationKeys.LOGGER), 'warn')
      return (pi: string, words: string) => warn.mock.calls.map(([message]) => String(message)).filter(message => message.includes(pi) && message.includes(words))
    }
    /** The captures Medusa asks its Stripe provider for, from here on. */
    const providerCaptures = () => jest.spyOn((container.resolve(Modules.PAYMENT) as any).paymentProviderService_, 'capturePayment')
    type Look = 'sweep' | 'resend'

    it.each(['sweep', 'resend'] as Look[])('IC1 records again a capture that stopped after Stripe took the money (%s)', async how => {
      const lines = linesAbout()
      for (const minutes of [9, 11]) {
        const taken = fakeStripe.counters.captures + 1
        stopAfterStripe()
        const { entry, pi, command } = await sell('captured', [1000], { loseAnswer: how === 'resend' })
        const look = async () => how === 'sweep' ? void await sweep() : (await resend(command)).warnings
        expect(await picture(entry)).toEqual(stoppedA)
        await age(entry, minutes)
        const ids = await captureIds(entry)
        if (minutes === 9) {
          expect(await look()).toEqual(how === 'sweep' ? undefined : [unconfirmed(entry, pi)])
          expect(await picture(entry)).toEqual(stoppedA)
          expect(await captureIds(entry)).toEqual(ids)
          expect(lines(pi, AGAIN)).toEqual([])
          expect(lines(pi, RECEIVED)).toHaveLength(1)
          for (const part of ['You cannot capture more than', 'tries again', PERSON]) expect(lines(pi, RECEIVED)[0]).toContain(part)
          await age(entry)
          await sweep()
        } else {
          expect(await look()).toBeUndefined()
          expect(lines(pi, RECEIVED)).toEqual([])
        }
        for (const _ of [1, 2]) {
          await checkRecorded(entry, taken)
          expect(await captureIds(entry)).not.toEqual(ids)
          expect(lines(pi, AGAIN)).toHaveLength(1)
          await sweep()
        }
      }
    })

    it.each([['sweep', 'uncertain'], ['sweep', 'none'], ['resend', 'uncertain'], ['resend', 'none']] as Array<[Look, 'uncertain' | 'none']>)(
      'IC2 adds the missing transaction once to a payment Medusa has as captured (%s, row %s)', async (how, state) => {
        const lines = linesAbout()
        if (state === 'uncertain') stopBeforeTransaction()
        const { entry, pi, command } = await sell(state === 'none' ? 'none' : 'captured', [1000], { loseAnswer: state === 'uncertain' && how === 'resend' })
        if (state === 'none') {
          stopBeforeTransaction()
          expect(await adminPost(entry, 'capture')).toBeGreaterThanOrEqual(400)
        }
        expect(await picture(entry)).toEqual({ ...stoppedB, row: state })
        await age(entry)
        const ids = await captureIds(entry), asked = providerCaptures()
        expect(await stripeRequests(async () => {
          if (how === 'sweep') await sweep()
          else expect((await resend(command)).warnings).toBeUndefined()
        })).toEqual([`GET /v1/payment_intents/${pi}`])
        for (const again of [sweep, sweep, async () => expect(await adminPost(entry, 'capture')).toBe(200), sweep]) {
          await checkRecorded(entry)
          expect(await captureIds(entry)).toEqual(ids)
          await again()
        }
        await checkRecorded(entry)
        expect(asked).not.toHaveBeenCalled()
        expect([...lines(pi, AGAIN), ...lines(pi, RECEIVED)]).toEqual([])
      })

    it.each(['none', 'uncertain'] as const)('IC2 leaves a capture made in Medusa Admin with its transaction alone (row %s)', async state => {
      const { entry } = await sell(state)
      expect(await adminPost(entry, 'capture')).toBe(200)
      expect(await picture(entry)).toEqual({ ...recorded, row: state, outcome: 'unknown' })
      await age(entry)
      const ids = await captureIds(entry), asked = providerCaptures()
      await sweep()
      await checkRecorded(entry)
      expect(await captureIds(entry)).toEqual(ids)
      expect(asked).not.toHaveBeenCalled()
    })

    it('IC3 keeps a refund made in Medusa Admin before the capture is recorded again', async () => {
      stopAfterStripe()
      const { entry } = await sell()
      expect(await adminPost(entry, 'refund', { amount: 1 })).toBe(200)
      await age(entry)
      await sweep()
      expect(await picture(entry)).toEqual({ ...recorded, transactions: [['refund', -1], ['capture', 10]] })
      const refunds = await pg()('refund').where({ payment_id: (await paymentOf(entry)).id }).whereNull('deleted_at')
      expect(refunds.map((refund: any) => Number(refund.amount))).toEqual([1])
      expect(fakeStripe.counters).toMatchObject({ captures: 1, refunds: 1, intentCancels: 0 })
    })

    it('IC4 leaves the capture row alone when Stripe received another amount, nothing, or does not answer', async () => {
      const logged = warnings(), lines = linesAbout()
      for (const received of [600, 0, 'open', 'no answer'] as const) {
        stopAfterStripe()
        const { entry, pi } = await sell()
        const ids = await captureIds(entry), counters = fakeStripe.counters
        await age(entry)
        if (typeof received === 'number') fakeStripe.setAmountReceived(pi, received)
        if (received === 'open') {
          fakeStripe.setIntentStatus(pi, 'requires_capture')
          fakeStripe.setAmountReceived(pi, 0)
        }
        for (const looks of [1, 2]) {
          if (received === 'no answer') fakeStripe.failNext('/v1/payment_intents/' + pi, 'network')
          await sweep()
          expect(await picture(entry)).toEqual(stoppedA)
          expect(await captureIds(entry)).toEqual(ids)
          expect(logged(entry, `(${pi}): received ${received}, expected 1000 on the leg and 1000 in Medusa. A person must check this payment.`)).toHaveLength(typeof received === 'number' ? looks : 0)
          expect(lines(pi, 'could not be checked, nothing is recorded: Stripe did not answer')).toHaveLength(received === 'no answer' ? looks : 0)
        }
        expect([...lines(pi, AGAIN), ...lines(pi, RECEIVED)]).toEqual([])
        expect(fakeStripe.counters).toEqual(counters)
      }
    })

    it('IC5 removes no capture row while one of them has its transaction or is young', async () => {
      const lines = linesAbout()
      const capture = async (entry: Entry, amount: number) => capturePaymentWorkflow(container).run({ input: { payment_id: (await paymentOf(entry)).id, amount } })
      const interrupted = async (entry: Entry, amount: number) => {
        stopAfterStripe()
        await expect(capture(entry, amount)).rejects.toMatchObject({ message: 'the store stopped' })
      }
      for (const kind of ['part captured', 'part captured, rest interrupted', 'both interrupted, one young']) {
        const { entry, pi } = await sell('uncertain')
        if (kind === 'both interrupted, one young') await interrupted(entry, 4)
        else await capture(entry, 4)
        await age(entry)
        if (kind !== 'part captured') await interrupted(entry, 6)
        if (kind === 'part captured, rest interrupted') await age(entry)
        expect(fakeStripe.intent(pi)).toMatchObject({ status: 'succeeded', amount_received: 1000 })
        const ids = await captureIds(entry), transactions = await transactionsOf(entry), counters = fakeStripe.counters
        const booked = kind !== 'both interrupted, one young'
        const expected = { ...stoppedA, captures: kind === 'part captured' ? [4] : [4, 6], transactions: booked ? [['capture', 4]] : [], paid: booked ? 4 : 0, pending: booked ? 6 : 10 }
        for (const looks of [1, 2]) {
          await sweep()
          expect(await picture(entry)).toEqual(expected)
          expect(await captureIds(entry)).toEqual(ids)
          expect(await transactionsOf(entry)).toEqual(transactions)
          expect(lines(pi, RECEIVED)).toHaveLength(looks)
        }
        expect(lines(pi, AGAIN)).toEqual([])
        expect(fakeStripe.counters).toEqual(counters)
      }
    })

    it('IC6 leaves a payment cancelled in Medusa to a person and says Stripe received it', async () => {
      const lines = linesAbout()
      stopAfterStripe()
      const { entry, pi } = await sell()
      await age(entry)
      await pg()('payment').where({ id: (await paymentOf(entry)).id }).update({ canceled_at: new Date() })
      const ids = await captureIds(entry), cancel = jest.spyOn(container.resolve(Modules.PAYMENT), 'cancelPayment')
      for (const looks of [1, 2]) {
        await sweep()
        expect(await picture(entry)).toEqual(stoppedA)
        expect(await captureIds(entry)).toEqual(ids)
        expect(lines(pi, RECEIVED)).toHaveLength(looks)
        for (const part of ['has been canceled', 'tries again', PERSON]) expect(lines(pi, RECEIVED)[0]).toContain(part)
      }
      expect(cancel).not.toHaveBeenCalled()
      expect(lines(pi, AGAIN)).toEqual([])
      expect(fakeStripe.counters).toMatchObject({ captures: 1, intentCancels: 0, refunds: 0 })
    })

    it.each(['after Stripe', 'before the transaction'])('IC7 finishes a payment first reported as failed that stopped %s', async stop => {
      const logged = warnings(), lines = linesAbout(), afterStripe = stop === 'after Stripe'
      const { entry, pi } = await sell('open')
      fakeStripe.setIntentStatus(pi, 'succeeded')
      if (afterStripe) stopAfterStripe()
      else stopBeforeTransaction()
      await sweep()
      const stopped = { ...(afterStripe ? stoppedA : stoppedB), row: 'failed', outcome: 'failed' }
      expect(await picture(entry)).toEqual(stopped)
      expect(logged(entry, RECEIVED)).toHaveLength(1)
      expect(logged(entry, RECEIVED)[0]).toContain(PERSON)
      const ids = await captureIds(entry)
      if (afterStripe) {
        await sweep()
        expect(await picture(entry)).toEqual(stopped)
        expect(await captureIds(entry)).toEqual(ids)
        expect(logged(entry, RECEIVED)).toHaveLength(2)
      }
      expect(logged(entry, ARRIVED)).toEqual([])
      await age(entry)
      for (const _ of [1, 2]) {
        await sweep()
        await checkRecorded(entry, 0)
        expect(logged(entry, ARRIVED)).toHaveLength(1)
        expect(lines(pi, AGAIN)).toHaveLength(afterStripe ? 1 : 0)
      }
      if (!afterStripe) expect(await captureIds(entry)).toEqual(ids)
    })

    it('IC8 touches only the interrupted part of a split', async () => {
      stopAfterStripe()
      const { entries } = await sell('captured', [600, 400])
      const states = await Promise.all(entries.map(captureState)), index = states.indexOf('uncertain')
      expect([...states].sort()).toEqual(['captured', 'uncertain'])
      const [stopped, whole] = [entries[index], entries[1 - index]]
      for (const entry of entries) await age(entry)
      const untouched = async () => [await leg(whole).first(), await paymentOf(whole), await capturesOf(whole.clientPaymentId)]
      const before = await untouched(), ids = await captureIds(stopped)
      await sweep()
      expect(await untouched()).toEqual(before)
      expect(await captureIds(stopped)).not.toEqual(ids)
      const amounts = [4, 6], transactions = amounts.map(amount => ['capture', amount])
      expect(await picture(stopped)).toEqual({ ...recorded, captures: [index ? 4 : 6], transactions })
      expect(await picture(whole)).toEqual({ ...recorded, captures: [index ? 6 : 4], transactions })
      expect((await transactionsOf(stopped)).map((found: any) => found.reference_id).sort()).toEqual([...await captureIds(stopped), ...await captureIds(whole)].sort())
      expect(fakeStripe.counters).toMatchObject({ captures: 2, intentCancels: 0, refunds: 0 })
    })

    it('IC9 survives another stop right after the clean-up and inside the new capture', async () => {
      const lines = linesAbout()
      for (const again of ['before the new capture', 'inside the new capture']) {
        const taken = fakeStripe.counters.captures + 1
        stopAfterStripe()
        const { entry, pi } = await sell()
        await age(entry)
        const ids = await captureIds(entry)
        if (again === 'inside the new capture') stopAfterStripe()
        else jest.spyOn(container.resolve(Modules.PAYMENT), 'capturePayment').mockRejectedValueOnce(new Error('the store stopped'))
        await sweep()
        expect(await picture(entry)).toEqual({ ...stoppedA, captures: again === 'inside the new capture' ? [10] : [] })
        expect(await captureIds(entry)).not.toEqual(ids)
        await age(entry)
        await sweep()
        await checkRecorded(entry, taken)
        expect(lines(pi, AGAIN)).toHaveLength(again === 'inside the new capture' ? 2 : 1)
      }
    })

    /** Resolves true once a look has tried the payment's lock and found it taken. */
    async function lockFoundTaken({ clientPaymentId }: Entry) {
      const connection = await pg().client.acquireConnection(), client = Object.getPrototypeOf(connection)
      await pg().client.releaseConnection(connection)
      const query = client.query
      return { taken: new Promise<boolean>(resolve => {
        jest.spyOn(client, 'query').mockImplementation(function (this: any, ...args: any[]) {
          const result = query.apply(this, args)
          if (typeof args[0] === 'string' && args[0].includes("pg_try_advisory_lock(hashtext('tally_terminal')") && args[1][0] === clientPaymentId) {
            result.then(({ rows }: any) => { if (!rows[0].locked) resolve(true) }, () => undefined)
          }
          return result
        })
      }) }
    }

    it.each([['sweep', 'sweep'], ['sweep', 'resend'], ['resend', 'sweep'], ['sweep', 'a sweep that gives up']] as Array<[Look, string]>)(
      'IC10 records one capture when two looks overlap (%s, then %s)', async (first, second) => {
        const logged = warnings(), givesUp = second === 'a sweep that gives up'
        stopAfterStripe()
        const { entry, command } = await sell('captured', [1000], { loseAnswer: true })
        await age(entry)
        const look = async (how: string) => how === 'resend' ? expect((await resend(command)).warnings).toBeUndefined() : sweep()
        const service = container.resolve(Modules.PAYMENT), remove = service.deleteCaptures.bind(service)
        let enter!: () => void, release!: () => void
        const inside = new Promise<void>(resolve => { enter = resolve }), released = new Promise<void>(resolve => { release = resolve })
        const cleanUp = jest.spyOn(service, 'deleteCaptures').mockImplementation(async ids => { enter(); await released; return remove(ids) })
        const { taken } = await lockFoundTaken(entry)
        const one = look(first)
        await Promise.race([inside, one])
        const two = look(second)
        // Bounded, so that a look that never tries the lock fails here instead of hanging.
        const overlapped = await Promise.race([taken, new Promise<boolean>(resolve => setTimeout(() => resolve(false), 4000))])
        if (givesUp) await two
        const during = await capturesOf(entry.clientPaymentId)
        release()
        await Promise.all([one, two])
        expect(overlapped).toBe(true)
        expect(during).toHaveLength(1)
        expect(logged(entry, 'the leg is busy')).toHaveLength(givesUp ? 1 : 0)
        expect(cleanUp).toHaveBeenCalledTimes(1)
        await checkRecorded(entry)
      })

    // ---- r2012 review probes ----
    const out = (label: string, value: unknown) => process.stdout.write(`\nR2012OUT ${label}: ${JSON.stringify(value)}\n`)
    const admin = async (method: 'get' | 'post', url: string, body?: unknown) => {
      const r = method === 'get' ? await api.get(url, { headers, validateStatus: () => true }) : await api.post(url, body ?? {}, { headers, validateStatus: () => true })
      return { status: r.status, data: r.data }
    }
    const view = async (entry: Entry, pi?: string) => {
      const { data: { order } } = await admin('get', `/admin/orders/${entry.orderId}?fields=id,status,total,summary,payment_status,*transactions,*credit_lines,payment_collections.status,payment_collections.amount,payment_collections.captured_amount,payment_collections.refunded_amount,*payment_collections.payments,*payment_collections.payments.captures,*payment_collections.payments.refunds`)
      const s = pi ? fakeStripe.intent(pi) : undefined
      return { status: order.status, payment_status: order.payment_status, total: order.total, paid: order.summary.paid_total, refunded: order.summary.refunded_total, pending: order.summary.pending_difference,
        transactions: (order.transactions ?? []).map((t: any) => [t.reference, t.amount]), credit: (order.credit_lines ?? []).map((c: any) => c.amount),
        collections: order.payment_collections.map((c: any) => ({ status: c.status, amount: c.amount, captured: c.captured_amount, refunded: c.refunded_amount,
          payments: (c.payments ?? []).map((p: any) => ({ provider: p.provider_id, captured_at: !!p.captured_at, canceled_at: !!p.canceled_at, captures: (p.captures ?? []).map((x: any) => x.amount), refunds: (p.refunds ?? []).map((x: any) => x.amount) })) })),
        till: (await ask(entry)).payments[0].state, row: await captureState(entry),
        ...(s ? { stripe: { status: s.status, received: s.amount_received, refunds: fakeStripe.refunds().filter((r: any) => r.payment_intent === pi).map((r: any) => r.amount), captures: fakeStripe.counters.captures } } : {}) }
    }
    const stop = (kind: string) => kind === 'A' ? stopAfterStripe() : void stopBeforeTransaction()

    it.each([['A', 'sweep'], ['A', 'resend'], ['B', 'sweep'], ['B', 'resend']])('R2012-P1 API proof stop %s %s', async (kind, how) => {
      stop(kind)
      const { entry, pi, command } = await sell('captured', [1000], { loseAnswer: how === 'resend' })
      out(`P1 ${kind} ${how} before`, await view(entry, pi))
      await age(entry)
      if (how === 'sweep') await sweep()
      else out(`P1 ${kind} resend answer`, (await resend(command)).warnings ?? 'no warnings')
      out(`P1 ${kind} ${how} after`, await view(entry, pi))
      await sweep()
      out(`P1 ${kind} ${how} after second`, await view(entry, pi))
    })

    it.each(['A', 'B'])('R2012-P2 marked as paid by hand in Admin, stop %s', async kind => {
      stop(kind)
      const { entry, pi } = await sell()
      const lines = jest.spyOn(container.resolve(ContainerRegistrationKeys.LOGGER), 'warn')
      const made = await admin('post', '/admin/payment-collections', { order_id: entry.orderId, amount: 10 })
      const id = made.data.payment_collection?.id
      const marked = await admin('post', `/admin/payment-collections/${id}/mark-as-paid`, { order_id: entry.orderId })
      out(`P2 ${kind} calls`, [made.status, marked.status, made.data.message, marked.data.message])
      out(`P2 ${kind} before`, await view(entry, pi))
      await age(entry)
      await sweep()
      out(`P2 ${kind} after`, await view(entry, pi))
      out(`P2 ${kind} log`, lines.mock.calls.map(([m]) => String(m)))
    })

    /** Holds each addOrderTransactions call until `n` of them arrived (bounded). */
    const meet = (n: number) => {
      const proto = Object.getPrototypeOf(container.resolve(Modules.ORDER))
      if (jest.isMockFunction(proto.addOrderTransactions)) (proto.addOrderTransactions as any).mockRestore()
      const add = proto.addOrderTransactions
      let count = 0, open!: () => void
      const all = new Promise<void>(resolve => { open = resolve })
      const spy = jest.spyOn(proto, 'addOrderTransactions').mockImplementation(async function (this: any, ...args: any[]) {
        if (++count >= n) open()
        await Promise.race([all, new Promise(resolve => setTimeout(resolve, 6000))])
        return add.apply(this, args)
      })
      return { spy, arrived: () => count }
    }
    it('R2012-P3a Admin capture and the check at once after stop B', async () => {
      stop('B')
      const { entry, pi } = await sell()
      const { spy, arrived } = meet(2)
      const [status] = await Promise.all([adminPost(entry, 'capture'), sweep()])
      out('P3a', { status, arrived: arrived() })
      spy.mockRestore()
      out('P3a after', await view(entry, pi))
    })
    it('R2012-P3b the check runs while an Admin capture is about to add its transaction', async () => {
      const { entry, pi } = await sell('uncertain')
      const proto = Object.getPrototypeOf(container.resolve(Modules.ORDER))
      if (jest.isMockFunction(proto.addOrderTransactions)) (proto.addOrderTransactions as any).mockRestore()
      const add = proto.addOrderTransactions
      let reach!: () => void, free!: () => void, n = 0
      const reached = new Promise<void>(r => { reach = r }), freed = new Promise<void>(r => { free = r })
      const spy = jest.spyOn(proto, 'addOrderTransactions').mockImplementation(async function (this: any, ...args: any[]) {
        if (n++ === 0) { reach(); await freed }
        return add.apply(this, args)
      })
      const pressed = adminPost(entry, 'capture')
      await reached
      await sweep()
      out('P3b while held', await view(entry, pi))
      free()
      out('P3b admin', { status: await pressed, calls: n })
      spy.mockRestore()
      out('P3b after', await view(entry, pi))
    })

    const till = async (type: string, payload: Record<string, unknown>) =>
      (await api.post('/tally/v1/commands', { commands: [{ id: randomUUID(), type, version: 1, payload, createdAt: new Date().toISOString(), deviceId: 'test-register', attempt: 1 }] }, { headers, validateStatus: () => true })).data.results?.[0]
    const tillRefund = async (entry: Entry) => {
      const sessionId = randomUUID(), registerId = randomUUID(), now = new Date().toISOString()
      const opened = await till('register.session.open', { sessionId, registerId, openedAt: now, countedFloatMinor: 100 })
      const { data: { order } } = await admin('get', `/admin/orders/${entry.orderId}?fields=id,*items`)
      const refund = await till('order.refund', { clientRefundId: randomUUID(), orderId: entry.orderId, sessionId, registerId, lines: [{ orderLineId: order.items[0].id, quantity: 1, restock: true }],
        shippingMinor: 0, adjustmentMinor: 0, totalMinor: 1000, destination: 'original_method', reason: 'Wrong size', createdAt: now })
      return { opened: opened?.status, status: refund?.status, error: refund?.error }
    }
    it.each(['A', 'B', 'none'])('R2012-P4 refunds after the look, stop %s', async kind => {
      for (const who of ['till', 'admin']) {
        if (kind !== 'none') stop(kind)
        const { entry, pi } = await sell()
        if (kind !== 'none') { await age(entry); await sweep() }
        out(`P4 ${kind} ${who} answer`, who === 'till' ? await tillRefund(entry) : [await adminPost(entry, 'refund', { amount: 10 }), await adminPost(entry, 'refund', { amount: 1 })])
        out(`P4 ${kind} ${who} after`, await view(entry, pi))
      }
    })
    it.each(['A', 'B'])('R2012-P5 refunds between the stop and the look, stop %s', async kind => {
      for (const who of ['till', 'admin']) {
        stop(kind)
        const { entry, pi } = await sell()
        out(`P5 ${kind} ${who} answer`, who === 'till' ? await tillRefund(entry) : await adminPost(entry, 'refund', { amount: 10 }))
        out(`P5 ${kind} ${who} before`, await view(entry, pi))
        await age(entry)
        await sweep()
        out(`P5 ${kind} ${who} after`, await view(entry, pi))
      }
    })
    it.each(['A', 'B'])('R2012-P6 cancel and order edit between, stop %s', async kind => {
      for (const what of ['cancel', 'more', 'less']) {
        stop(kind)
        const { entry, pi } = await sell()
        if (what === 'cancel') {
          const { data: { order } } = await admin('get', `/admin/orders/${entry.orderId}?fields=id,*fulfillments`)
          const first = await admin('post', `/admin/orders/${entry.orderId}/cancel`)
          for (const f of order.fulfillments ?? []) out(`P6 ${kind} cancel fulfillment`, (({ status, data }) => [status, data.message])(await admin('post', `/admin/orders/${entry.orderId}/fulfillments/${f.id}/cancel`, {})))
          const second = await admin('post', `/admin/orders/${entry.orderId}/cancel`)
          out(`P6 ${kind} cancel`, [first.status, first.data.message, second.status, second.data.message])
        } else {
          const { data: { order } } = await admin('get', `/admin/orders/${entry.orderId}?fields=id,*items`)
          const steps = [await admin('post', '/admin/order-edits', { order_id: entry.orderId }),
            await admin('post', `/admin/order-edits/${entry.orderId}/items/item/${order.items[0].id}`, { quantity: 1, unit_price: what === 'more' ? 15 : 6 }),
            await admin('post', `/admin/order-edits/${entry.orderId}/confirm`)]
          out(`P6 ${kind} ${what} calls`, steps.map(s => [s.status, s.data.message]))
        }
        out(`P6 ${kind} ${what} before`, await view(entry, pi))
        await age(entry)
        const lines = jest.spyOn(container.resolve(ContainerRegistrationKeys.LOGGER), 'warn')
        await sweep()
        out(`P6 ${kind} ${what} after`, await view(entry, pi))
        out(`P6 ${kind} ${what} log`, lines.mock.calls.map(([m]) => String(m)))
        lines.mockRestore()
      }
    })
    it('R2012-P7 the new capture keeps failing after the delete', async () => {
      stop('A')
      const { entry, pi } = await sell()
      await age(entry)
      const fail = jest.spyOn(container.resolve(Modules.PAYMENT), 'capturePayment').mockRejectedValue(new Error('lasting reason'))
      await sweep(); await sweep()
      out('P7 stuck', await view(entry, pi))
      out('P7 admin refund', await adminPost(entry, 'refund', { amount: 1 }))
      out('P7 till refund', await tillRefund(entry))
      fail.mockRestore()
      await sweep()
      out('P7 after', await view(entry, pi))
    })
    it('R2012-P8 two old interrupted parts', async () => {
      const { entry, pi } = await sell('uncertain')
      for (const amount of [4, 6]) {
        stopAfterStripe()
        out('P8 capture', await adminPost(entry, 'capture', { amount }))
      }
      await age(entry)
      out('P8 before', await view(entry, pi))
      await sweep()
      out('P8 after', await view(entry, pi))
    })
    it('R2012-P9 the check deletes while an Admin part capture adds the rest', async () => {
      const { entry, pi } = await sell('uncertain')
      stopAfterStripe()
      out('P9 part', await adminPost(entry, 'capture', { amount: 4 }))
      await age(entry)
      const service = container.resolve(Modules.PAYMENT), remove = service.deleteCaptures.bind(service)
      jest.spyOn(service, 'deleteCaptures').mockImplementationOnce(async (ids: any) => {
        out('P9 admin rest', await adminPost(entry, 'capture', { amount: 6 }))
        return remove(ids)
      })
      await sweep()
      out('P9 after', await view(entry, pi))
      await sweep()
      out('P9 after second', await view(entry, pi))
    })
  },
})
