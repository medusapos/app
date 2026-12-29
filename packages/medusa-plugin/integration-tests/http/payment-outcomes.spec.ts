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
import { medusaRecord } from '../../src/workflows/tally-order-create/terminal-legs'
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
    type SaleOptions = { loseAnswer?: boolean; cashMinor?: number; lines?: number[]; currency?: string; prepare?: (payload: OrderCreatePayload, command: CommandEnvelope<OrderCreatePayload>) => void }
    /** A sale of all its payments together, one payment per amount; `pi` and `entry` are the first one's. */
    async function sell(mode: Mode = 'captured', amounts = [1000], { loseAnswer = false, cashMinor = 0, lines, currency = 'EUR', prepare }: SaleOptions = {}) {
      const totalMinor = amounts.reduce((sum, amount) => sum + amount, cashMinor), subtotalMinor = Math.round(totalMinor / 1.19)
      const clientOrderId = randomUUID(), createdAt = new Date().toISOString()
      const legs = amounts.map(amountMinor => ({ clientPaymentId: randomUUID(), amountMinor, pi: '' }))
      for (const leg of mode === 'cash' || mode === 'external' ? [] : legs) {
        const { clientPaymentId, amountMinor } = leg
        const collect = await api.post('/tally/v1/terminal/collect', { clientPaymentId, amountMinor, currency: currency.toLowerCase(), readerId: 'tmr_A' }, { headers })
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
        payload: { clientOrderId, createdAt, currency, pricesIncludeTax: true,
          lines: (lines ?? [totalMinor]).map((unitPriceMinor, index) => ({ clientLineId: randomUUID(), variantId: index ? data.variantB : data.variantA, quantity: 1, unitPriceMinor })),
          subtotalMinor, taxMinor: totalMinor - subtotalMinor, totalMinor,
          payments: legs.map(({ clientPaymentId, amountMinor, pi }) => ({ clientPaymentId, method: mode === 'cash' ? 'cash' : 'external', amountMinor,
            ...(mode === 'cash' ? {} : { reference: pi || 'outside-reader' }) })) },
      }
      if (cashMinor) command.payload.payments.push({ clientPaymentId: randomUUID(), method: 'cash', amountMinor: cashMinor })
      prepare?.(command.payload, command)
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
    function stopAfterStripe(times = 1) {
      const service = Object.getPrototypeOf(container.resolve(Modules.PAYMENT)), base = Object.getPrototypeOf(service)
      const remove = base.deleteCaptures
      if (jest.isMockFunction(service.capturePaymentFromProvider_)) service.capturePaymentFromProvider_.mockRestore()
      const captureAtProvider = service.capturePaymentFromProvider_
      let left = times
      jest.spyOn(service, 'capturePaymentFromProvider_').mockImplementation(async function (this: any, payment: any, capture: any, ...rest: any[]) {
        if (!left || payment.provider_id === 'pp_system_default') return captureAtProvider.call(this, payment, capture, ...rest)
        left--
        await this.paymentProviderService_.capturePayment(payment.provider_id, { data: payment.data, context: { idempotency_key: capture.id } })
        throw new Error('the store stopped')
      })
      // Medusa removes its own row by `{ id }`; the plugin's clean-up passes ids and still works.
      const spy = jest.spyOn(base, 'deleteCaptures').mockImplementation(async function (this: any, ids: any, ...rest: any[]) {
        if (Array.isArray(ids)) return remove.call(this, ids, ...rest)
        if (--times < 1) spy.mockRestore()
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

    it('IC4 leaves the capture row alone when Stripe took another amount or nothing, or does not answer', async () => {
      const logged = warnings(), lines = linesAbout()
      for (const received of [600, 0, 'no answer'] as const) {
        stopAfterStripe()
        const { entry, pi } = await sell()
        const ids = await captureIds(entry), counters = fakeStripe.counters
        await age(entry)
        if (typeof received === 'number') fakeStripe.setAmountReceived(pi, received)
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

    // An order that somebody settled in Medusa Admin before its card payment was recorded (#2012).
    const admin = async (url: string, body: object = {}) => {
      const response = await api.post(`/admin/${url}`, body, { headers, validateStatus: () => true })
      expect([url, response.status, response.data.message]).toEqual([url, 200, undefined])
      return response.data
    }
    /** Marks an amount of the order as paid in Medusa Admin. */
    const payByHand = async ({ orderId }: Entry, amount: number) => {
      const { payment_collection: { id } } = await admin('payment-collections', { order_id: orderId, amount })
      await admin(`payment-collections/${id}/mark-as-paid`, { order_id: orderId })
    }
    /**
     * Refunds in Medusa Admin the order's one payment that is not a card payment. Medusa owes the customer nothing then,
     * so it also lowers the order's total by a credit line, and shows that amount as owed once the card payment is recorded.
     */
    const refundOther = async (entry: Entry, amount: number) => {
      const others = await pg()('payment').join('order_payment_collection as link', 'link.payment_collection_id', 'payment.payment_collection_id')
        .where({ 'link.order_id': entry.orderId, 'payment.provider_id': 'pp_system_default' }).select('payment.id')
      expect(others).toHaveLength(1)
      await admin(`payments/${others[0].id}/refund`, { amount })
    }
    /** Returns the order's line of this price in Medusa Admin; no money moves. */
    const giveBack = async ({ orderId }: Entry, price: number) => {
      const { data: { order } } = await api.get(`/admin/orders/${orderId}?fields=id,*items`, { headers })
      const items = { items: [{ id: order.items.find((item: any) => item.unit_price === price).id, quantity: 1 }] }
      const { return: { id } } = await admin('returns', { order_id: orderId, location_id: data.berlinId })
      for (const step of ['request-items', 'request', 'receive', 'receive-items', 'receive/confirm']) {
        await admin(`returns/${id}/${step}`, step.endsWith('items') ? items : {})
      }
    }
    /** Adds the variant of 5.00 to the order in Medusa Admin, which puts the tax on top: 5.95. */
    const addItem = async ({ orderId }: Entry, quantity = 1) => {
      await admin('order-edits', { order_id: orderId })
      await admin(`order-edits/${orderId}/items`, { items: [{ variant_id: data.variantB, quantity }] })
      await admin(`order-edits/${orderId}/confirm`)
    }
    const money = async (entry: Entry) => {
      const { captures, transactions, paid, pending, row } = await picture(entry)
      return { captures, transactions, paid, pending, row, needs: (await leg(entry).first()).needs_person }
    }
    const capture = (amount: number) => ['capture', amount]
    /** The line about a payment that waits for a person, for what Stripe says of it now. */
    const settledLine = ({ orderId, clientPaymentId }: Entry, pi: string) => {
      const command = `tally-terminal-resolve.js ${clientPaymentId}`, subject = `the card payment ${clientPaymentId} (${pi})`, { status } = fakeStripe.intent(pi)
      return `tally terminal: order ${orderId}: ` + (status === 'succeeded'
        ? `Stripe has already taken the money of ${subject}, but the order already had its full amount when the store found this payment, so nothing is recorded. A person must check. If the customer paid twice and both payments still stand, or if the goods came back and the other payment was given back, refund the card payment at Stripe yourself, nothing refunds it for you, then run \`${command} end <your name>\`. If the order was marked as paid for this card payment and still is, run \`${command} end <your name>\`. If the card payment belongs on the order, also because the other payment was given back and the customer kept the goods, run \`${command} record <your name>\`.`
        : status === 'requires_capture'
          ? `Stripe holds ${subject} but has not taken it, and the order already had its full amount when the store found this payment, so nothing is captured. A person must check. If the customer paid another way and that payment still stands, or if the goods came back and the other payment was given back, run \`${command} end <your name>\`, the hold then runs out by itself. If the order was marked as paid for this card payment and still is, capture it in the Stripe Dashboard first, then run \`${command} end <your name>\`. To take this money, also because the other payment was given back and the customer kept the goods, run \`${command} record <your name>\`, which charges the customer's card.`
          : `Stripe has not taken the money of ${subject} and shows it as ${status}, and the order already had its full amount when the store found this payment. A person must check. Run \`${command} record <your name>\`: while Stripe has no money for this payment, that charges nothing and closes the payment. If the order was marked as paid for this card payment and still is, the customer still owes the money.`)
    }
    /** Runs `fn` with the test region selling in another currency. */
    const inCurrency = async (currency_code: string, fn: () => Promise<void>) => {
      const regions = container.resolve(Modules.REGION)
      await regions.updateRegions(data.regionId, { currency_code })
      try { await fn() } finally { await regions.updateRegions(data.regionId, { currency_code: 'eur' }) }
    }

    it.each([['S1', 'A', 'sweep'], ['S1', 'A', 'resend'], ['S2', 'B', 'sweep'], ['S2', 'B', 'resend'], ['S3', 'held', 'sweep'], ['S3', 'held', 'resend']] as Array<[string, string, Look]>)(
      '%s leaves a card payment to a person when the order was marked as paid (stop %s, %s)', async (_case, stop, how) => {
        const lines = linesAbout(), needs = stop === 'held' ? 'held' : 'received'
        if (stop === 'A') stopAfterStripe()
        if (stop === 'B') stopBeforeTransaction()
        const { entry, pi, command } = await sell(stop === 'held' ? 'uncertain' : 'captured', [1000], { loseAnswer: how === 'resend' })
        expect(fakeStripe.intent(pi).status).toBe(stop === 'held' ? 'requires_capture' : 'succeeded')
        await payByHand(entry, 10)
        await age(entry)
        const before = await picture(entry), ids = await captureIds(entry), counters = { ...fakeStripe.counters }
        expect(before).toMatchObject({ captures: stop === 'held' ? [] : [10], transactions: [capture(10)], paid: 10, pending: 0, row: 'uncertain' })
        for (const looks of [1, 2]) {
          // A sale that was answered is not looked at again when it is sent once more.
          if (how === 'sweep' || looks === 2) await sweep()
          else expect((await resend(command)).warnings).toEqual([unconfirmed(entry, pi)])
          expect(await picture(entry)).toEqual(before)
          expect(await captureIds(entry)).toEqual(ids)
          expect((await leg(entry).first()).needs_person).toBe(needs)
          expect(lines(pi, 'tally terminal: order')).toEqual(Array(looks).fill(settledLine(entry, pi)))
          expect(fakeStripe.counters).toEqual(counters)
        }
      })

    it('S4 still leaves the card payment to a person once the payment by hand is refunded', async () => {
      stopAfterStripe()
      const { entry } = await sell()
      await payByHand(entry, 10)
      await age(entry)
      await sweep()
      expect(await money(entry)).toMatchObject({ row: 'uncertain', needs: 'received' })
      await refundOther(entry, 10)
      await sweep()
      expect(await money(entry)).toEqual({ captures: [10], transactions: [['refund', -10], capture(10)], paid: 10, pending: 0, row: 'uncertain', needs: 'received' })
    })

    it('S5 records the card part of a split sale', async () => {
      stopAfterStripe()
      const { entry } = await sell('captured', [1000], { cashMinor: 500 })
      expect(await money(entry)).toMatchObject({ paid: 5, pending: 10, row: 'uncertain' })
      await age(entry)
      await sweep()
      expect(await money(entry)).toEqual({ captures: [10], transactions: [capture(5), capture(10)], paid: 15, pending: 0, row: 'captured', needs: null })
    })

    it('S6 records both stopped cards of a split sale', async () => {
      stopAfterStripe(2)
      const { entries } = await sell('captured', [500, 1000])
      const states = async () => Promise.all(entries.map(async entry => (await money(entry)).row))
      expect(await states()).toEqual(['uncertain', 'uncertain'])
      expect(await transactionsOf(entries[0])).toEqual([])
      for (const entry of entries) await age(entry)
      await sweep()
      expect(await states()).toEqual(['captured', 'captured'])
      expect(await money(entries[0])).toMatchObject({ transactions: [capture(5), capture(10)], paid: 15, pending: 0, needs: null })
    })

    it('S7 records the card payment after a return refunded from the cash part', async () => {
      stopAfterStripe()
      const { entry } = await sell('captured', [1000], { cashMinor: 400, lines: [1000, 400] })
      await giveBack(entry, 4)
      await refundOther(entry, 4)
      await age(entry)
      await sweep()
      expect(await money(entry)).toEqual({ captures: [10], transactions: [['refund', -4], capture(4), capture(10)], paid: 14, pending: -4, row: 'captured', needs: null })
    })

    it.each([['one return', [4]], ['two returns', [4, 3]]] as Array<[string, number[]]>)('S8 records the card payment after %s without a refund', async (_kind, prices) => {
      stopAfterStripe()
      const { entry } = await sell('captured', [1000], { lines: [300, 300, 400] })
      for (const price of prices) await giveBack(entry, price)
      await age(entry)
      await sweep()
      const owed = prices.reduce((sum, price) => sum + price, 0)
      expect(await money(entry)).toEqual({ captures: [10], transactions: [capture(10)], paid: 10, pending: -owed, row: 'captured', needs: null })
    })

    it.each([[2, 1498], [-2, 1502]])('S9 records the card part of a split sale whose cash part was rounded by %i', async (minor, exact) => {
      const regions = container.resolve(Modules.REGION)
      await regions.updateRegions(data.regionId, { metadata: { tally_cash_rounding_increment: '0.05' } })
      stopAfterStripe()
      const { entry } = await sell('captured', [1000], { cashMinor: 500, lines: [exact], prepare: payload => {
        payload.subtotalMinor = Math.round(exact / 1.19)
        payload.taxMinor = exact - payload.subtotalMinor
        payload.cashRoundings = [{ paymentId: payload.payments[1].clientPaymentId, minor }]
      } })
      await regions.updateRegions(data.regionId, { metadata: { tally_cash_rounding_increment: '' } })
      await age(entry)
      await sweep()
      expect(await money(entry)).toMatchObject({ captures: [10], transactions: [capture((exact - 1000) / 100), capture(10)], paid: exact / 100, pending: 0, row: 'captured', needs: null })
    })

    it('S10 records the card payment when an item was added and paid by hand', async () => {
      stopAfterStripe()
      const { entry } = await sell()
      await addItem(entry)
      await payByHand(entry, 5.95)
      await age(entry)
      await sweep()
      expect(await money(entry)).toEqual({ captures: [10], transactions: [capture(5.95), capture(10)], paid: 15.95, pending: 0, row: 'captured', needs: null })
    })

    it('S16 records the card payment when an item was added and paid by hand, and another came back', async () => {
      stopAfterStripe()
      const { entry } = await sell('captured', [1000], { lines: [600, 400] })
      await addItem(entry)
      await payByHand(entry, 5.95)
      await giveBack(entry, 4)
      await age(entry)
      await sweep()
      expect(await money(entry)).toEqual({ captures: [10], transactions: [capture(5.95), capture(10)], paid: 15.95, pending: -4, row: 'captured', needs: null })
    })

    it('S17 records nothing when an item was added and the whole order marked as paid', async () => {
      stopAfterStripe()
      const { entry } = await sell()
      await addItem(entry)
      await payByHand(entry, 15.95)
      await age(entry)
      await sweep()
      expect(await money(entry)).toEqual({ captures: [10], transactions: [capture(15.95)], paid: 15.95, pending: 0, row: 'uncertain', needs: 'received' })
    })

    it.each(['uncertain', 'none'] as const)('S11 adds a missing transaction only after ten minutes (row %s)', async state => {
      if (state === 'uncertain') stopBeforeTransaction()
      const { entry, pi, command } = await sell(state === 'none' ? 'none' : 'captured')
      if (state === 'none') {
        stopBeforeTransaction()
        expect(await adminPost(entry, 'capture')).toBeGreaterThanOrEqual(400)
      }
      for (const minutes of [0, 9]) {
        await age(entry, minutes)
        await sweep()
        expect(await picture(entry)).toEqual(stoppedB)
        expect((await leg(entry).first()).needs_person).toBeNull()
      }
      if (state === 'none') expect((await resend(command)).warnings).toEqual([unconfirmed(entry, pi)])
      await age(entry)
      for (const _ of [1, 2]) {
        await sweep()
        await checkRecorded(entry)
      }
    })

    it('S12 leaves a capture alone that is still running in Medusa Admin', async () => {
      const { entry } = await sell('uncertain')
      const orders = Object.getPrototypeOf(container.resolve(Modules.ORDER))
      if (jest.isMockFunction(orders.addOrderTransactions)) (orders.addOrderTransactions as any).mockRestore()
      const add = orders.addOrderTransactions
      let reach!: () => void, free!: () => void
      const reached = new Promise<void>(resolve => { reach = resolve }), freed = new Promise<void>(resolve => { free = resolve })
      const adds = jest.spyOn(orders, 'addOrderTransactions').mockImplementation(async function (this: any, ...args: any[]) {
        if (adds.mock.calls.length === 1) { reach(); await freed }
        return add.apply(this, args)
      })
      const pressed = adminPost(entry, 'capture')
      await Promise.race([reached, pressed])
      await sweep()
      const during = await picture(entry)
      free()
      expect(await pressed).toBe(200)
      expect(during).toEqual(stoppedB)
      expect(adds).toHaveBeenCalledTimes(1)
      expect(await picture(entry)).toEqual({ ...recorded, row: 'uncertain', outcome: 'unknown' })
      await sweep()
      await checkRecorded(entry)
    })

    it('S13 records a payment first reported as failed also when the customer paid again', async () => {
      const logged = warnings()
      const { entry, pi } = await sell('open')
      await payByHand(entry, 10)
      fakeStripe.setIntentStatus(pi, 'succeeded')
      await sweep()
      expect(await money(entry)).toMatchObject({ captures: [10], transactions: [capture(10), capture(10)], paid: 20, row: 'captured', needs: null })
      expect(logged(entry, ARRIVED)).toHaveLength(1)
      expect(logged(entry, 'already has its full amount')).toEqual([])
    })

    it.each([['sweep', 0], ['sweep', 10], ['resend', 0], ['resend', 10]] as Array<[Look, number]>)(
      'S14 books nothing for a capture that Medusa has complete (%s, %i more on the order)', async (how, more) => {
        const { entry, command } = await sell('none')
        if (more) await payByHand(entry, more)
        expect(await adminPost(entry, 'capture')).toBe(200)
        const before = await money(entry)
        expect(before).toMatchObject({ captures: [10], paid: 10 + more, row: 'none' })
        if (how === 'sweep') await sweep()
        else expect((await resend(command)).warnings).toBeUndefined()
        expect(await money(entry)).toEqual({ ...before, row: 'captured' })
      })

    it('S15 compares amounts of a currency without decimals', () => inCurrency('jpy', async () => {
      stopAfterStripe()
      const settled = (await sell('captured', [1000], { currency: 'JPY' })).entry
      await payByHand(settled, 1000)
      stopAfterStripe()
      const split = (await sell('captured', [1000], { currency: 'JPY', cashMinor: 500 })).entry
      for (const entry of [settled, split]) await age(entry)
      await sweep()
      expect(await money(settled)).toEqual({ captures: [1000], transactions: [capture(1000)], paid: 1000, pending: 0, row: 'uncertain', needs: 'received' })
      expect(await money(split)).toEqual({ captures: [1000], transactions: [capture(500), capture(1000)], paid: 1500, pending: 0, row: 'captured', needs: null })
    }))

    it('S18 replaces two old interrupted captures with one', async () => {
      const { entry } = await sell('uncertain')
      for (const amount of [4, 6]) {
        stopAfterStripe()
        expect(await adminPost(entry, 'capture', { amount })).toBeGreaterThanOrEqual(400)
      }
      const ids = await captureIds(entry)
      expect(await picture(entry)).toEqual({ ...stoppedA, captures: [4, 6] })
      await age(entry)
      for (const _ of [1, 2]) {
        await sweep()
        expect(await picture(entry)).toEqual(recorded)
        expect(ids).not.toContain((await captureIds(entry))[0])
      }
    })

    it('S19 adds the missing transactions of two parts only when both are old', async () => {
      const { entry } = await sell('uncertain')
      for (const amount of [4, 6]) {
        stopBeforeTransaction()
        expect(await adminPost(entry, 'capture', { amount })).toBeGreaterThanOrEqual(400)
      }
      const ids = await captureIds(entry), parts = { ...stoppedB, captures: [4, 6] }
      expect(await picture(entry)).toEqual(parts)
      for (const young of [4, 6]) {
        await age(entry)
        await pg()('capture').where({ payment_id: (await paymentOf(entry)).id, amount: young }).update({ created_at: new Date() })
        await sweep()
        expect(await picture(entry)).toEqual(parts)
      }
      await age(entry)
      for (const _ of [1, 2]) {
        await sweep()
        expect(await picture(entry)).toEqual({ ...recorded, captures: [4, 6], transactions: [['capture', 4], ['capture', 6]] })
        expect((await transactionsOf(entry)).map((found: any) => found.reference_id).sort()).toEqual(ids)
      }
    })

    it('S20 adds only the transaction that is missing when the second of two parts was interrupted', async () => {
      const { entry } = await sell('uncertain')
      expect(await adminPost(entry, 'capture', { amount: 4 })).toBe(200)
      stopBeforeTransaction()
      expect(await adminPost(entry, 'capture', { amount: 6 })).toBeGreaterThanOrEqual(400)
      const ids = await captureIds(entry)
      expect((await transactionsOf(entry)).map(({ amount }: any) => amount)).toEqual([4])
      await age(entry)
      for (const _ of [1, 2]) {
        await sweep()
        expect(await picture(entry)).toEqual({ ...recorded, captures: [4, 6], transactions: [['capture', 4], ['capture', 6]] })
        expect((await transactionsOf(entry)).map((found: any) => found.reference_id).sort()).toEqual(ids)
        expect((await leg(entry).first()).needs_person).toBeNull()
      }
    })

    // Medusa's own next capture books an interrupted part too, with the amount of the capture that is running then.
    it('S20 leaves alone what Medusa booked when the first of two parts was interrupted', async () => {
      const { entry } = await sell('uncertain')
      stopBeforeTransaction()
      expect(await adminPost(entry, 'capture', { amount: 4 })).toBeGreaterThanOrEqual(400)
      expect(await adminPost(entry, 'capture', { amount: 6 })).toBe(200)
      const booked = await transactionsOf(entry)
      expect(booked.map(({ amount }: any) => amount)).toEqual([6, 6])
      expect(booked.map((found: any) => found.reference_id).sort()).toEqual(await captureIds(entry))
      await age(entry)
      for (const _ of [1, 2]) {
        await sweep()
        expect(await transactionsOf(entry)).toEqual(booked)
        expect(await picture(entry)).toMatchObject({ captures: [4, 6], capturedAt: true, row: 'captured', outcome: 'captured' })
        expect((await leg(entry).first()).needs_person).toBeNull()
      }
    })

    // The order's full amount: the larger of the till's exact total and Medusa's own from its second version on (#2012).
    /** A sale of 20.00 with a coupon of 10.00, paid with a card of 10.00. */
    async function sellWithCoupon(mode: Mode, options: SaleOptions = {}) {
      const promotion = await container.resolve(Modules.PROMOTION).createPromotions({
        code: `half-${randomUUID()}`, type: 'standard', status: 'active', is_tax_inclusive: true, limit: 5,
        application_method: { type: 'fixed', target_type: 'items', allocation: 'across', value: 10, currency_code: 'eur' },
      })
      return sell(mode, [1000], { ...options, lines: [2000], prepare: (payload, command) => {
        command.version = 6
        Object.assign(payload, { customer: null, coupons: [{ code: promotion.code, couponId: promotion.id, discountMinor: 840, discountTaxMinor: 160 }],
          taxByRate: [{ ratePpm: 190000, netMinor: 840, taxMinor: 160, grossMinor: 1000 }],
          display: { currency: 'EUR', exponent: 2, taxInclusive: true, subtotalMinor: 2000, discountMinor: 1000, taxMinor: 160, totalMinor: 1000, orderDiscountMinor: 0,
            lines: [{ clientLineId: payload.lines[0].clientLineId, amountMinor: 2000, discounts: [] }], coupons: [{ code: promotion.code, amountMinor: 1000 }] } })
      } })
    }
    /** Makes it a sale priced without tax, with these lines. */
    const withoutTax = (subtotalMinor: number, taxMinor: number) => (payload: OrderCreatePayload) =>
      void Object.assign(payload, { pricesIncludeTax: false, subtotalMinor, taxMinor, totalMinor: subtotalMinor + taxMinor })
    /** Three times 0.99 without tax at 19 %: 3.54 at the till, 3.5343 in Medusa. */
    const threeLines = (mode: Mode, options: SaleOptions = {}) => sell(mode, [354], { ...options, lines: [99, 99, 99], prepare: withoutTax(297, 57) })
    type Sold = Awaited<ReturnType<typeof sell>>
    const look = (how: Look, { command }: Sold) => how === 'sweep' ? sweep() : resend(command)
    /** Two looks leave the settled order's card payment to a person and change nothing else. */
    async function leftToPerson(sale: Sold, needs: 'received' | 'held', how: Look = 'sweep') {
      const { entry, pi } = sale, lines = linesAbout()
      await age(entry)
      const before = await picture(entry), ids = await captureIds(entry), counters = fakeStripe.counters
      expect(before.row).toBe('uncertain')
      for (const looks of [1, 2]) {
        await look(looks === 1 ? how : 'sweep', sale)
        expect(await picture(entry)).toEqual(before)
        expect(await captureIds(entry)).toEqual(ids)
        expect((await leg(entry).first()).needs_person).toBe(needs)
        expect(lines(pi, 'tally terminal: order')).toEqual(Array(looks).fill(settledLine(entry, pi)))
        expect(fakeStripe.counters).toEqual(counters)
      }
    }
    /** A look records the card payment, and the next one changes nothing. */
    async function recordedOnce(sale: Sold, amount: number, how: Look = 'sweep', others: number[] = []) {
      await age(sale.entry)
      for (const again of [how, 'sweep'] as Look[]) {
        await look(again, sale)
        expect(await money(sale.entry)).toMatchObject({ captures: [amount], transactions: [...others, amount].sort((a, b) => a - b).map(capture), row: 'captured', needs: null })
      }
      expect(fakeStripe.counters).toMatchObject({ captures: 1, intentCancels: 0, refunds: 0 })
    }

    it.each([['F1', 'A', 'sweep'], ['F1', 'A', 'resend'], ['F2', 'B', 'sweep'], ['F2', 'B', 'resend'], ['F3', 'held', 'sweep'], ['F3', 'held', 'resend']] as Array<[string, string, Look]>)(
      '%s leaves the card payment of a coupon sale to a person when the order was marked as paid (stop %s, %s)', async (_row, stop, how) => {
        if (stop === 'A') stopAfterStripe()
        if (stop === 'B') stopBeforeTransaction()
        const sale = await sellWithCoupon(stop === 'held' ? 'uncertain' : 'captured', { loseAnswer: how === 'resend' })
        await payByHand(sale.entry, 10)
        await leftToPerson(sale, stop === 'held' ? 'held' : 'received', how)
        expect(await picture(sale.entry)).toMatchObject({ transactions: [capture(10)], paid: 10, pending: 0 })
        expect(fakeStripe.counters.captures).toBe(stop === 'held' ? 0 : 1)
      })

    it('F4 records the card payment of a coupon sale that nobody settled', async () => {
      stopAfterStripe()
      const sale = await sellWithCoupon('captured')
      await recordedOnce(sale, 10)
      await checkRecorded(sale.entry)
    })

    it.each([['3.54 against 3.5343', 'sweep'], ['3.54 against 3.5343', 'resend'], ['10.01 against 10.00', 'sweep'], ['10.01 against 10.00', 'resend']] as Array<[string, Look]>)(
      "F5 records the card payment when the till's total is above Medusa's (%s, %s)", async (kind, how) => {
        stopAfterStripe()
        const loseAnswer = how === 'resend', three = kind.startsWith('3.54')
        const sale = three ? await threeLines('captured', { loseAnswer }) : await sell('captured', [1001], { loseAnswer, lines: [1000] })
        expect((await money(sale.entry)).pending).toBeCloseTo(three ? 3.5343 : 10, 6)
        await recordedOnce(sale, three ? 3.54 : 10.01, how)
      })

    it("F6 captures a held payment once when the till's total is above Medusa's", async () => {
      const sale = await threeLines('uncertain')
      expect(fakeStripe.counters.captures).toBe(0)
      await recordedOnce(sale, 3.54)
    })

    it("F7 records nothing when the till's total is above Medusa's and the order was marked as paid", async () => {
      stopAfterStripe()
      const sale = await threeLines('captured')
      await payByHand(sale.entry, (await money(sale.entry)).pending)
      await leftToPerson(sale, 'received')
    })

    it.each([false, true])('F8 counts the tax of a sale priced without tax (marked as paid: %s)', async paid => {
      stopAfterStripe()
      const sale = await sell('captured', [1190], { lines: [1000], prepare: withoutTax(1000, 190) })
      if (!paid) return recordedOnce(sale, 11.9)
      await payByHand(sale.entry, 11.9)
      await leftToPerson(sale, 'received')
    })

    it.each([[2, 1498, 0], [2, 1498, 10], [2, 1498, 0.02], [-2, 1502, 0], [-2, 1502, 10]])(
      'F9 leaves the cash rounding of %i out of the full amount (%i, %d paid by hand)', async (minor, exact, byHand) => {
        const regions = container.resolve(Modules.REGION)
        await regions.updateRegions(data.regionId, { metadata: { tally_cash_rounding_increment: '0.05' } })
        stopAfterStripe()
        const sale = await sell('captured', [1000], { cashMinor: 500, lines: [exact], prepare: payload => {
          payload.subtotalMinor = Math.round(exact / 1.19)
          payload.taxMinor = exact - payload.subtotalMinor
          payload.cashRoundings = [{ paymentId: payload.payments[1].clientPaymentId, minor }]
        } })
        await regions.updateRegions(data.regionId, { metadata: { tally_cash_rounding_increment: '' } })
        if (!byHand) return recordedOnce(sale, 10, 'sweep', [(exact - 1000) / 100])
        await payByHand(sale.entry, byHand)
        await leftToPerson(sale, 'received')
      })

    it('F10 does not count the total of an order edit that was undone', async () => {
      stopAfterStripe()
      const sale = await sell('captured', [500]), { orderId } = sale.entry
      await addItem(sale.entry)
      await (container.resolve(Modules.ORDER) as any).revertLastVersion(orderId)
      const versions = await pg()('order_summary').where({ order_id: orderId }).orderBy('version')
      expect(versions.map(({ version, totals, deleted_at }: any) => [version, totals.current_order_total, !!deleted_at])).toEqual([[1, 5, false], [2, 5, false], [3, 10.95, true]])
      await payByHand(sale.entry, 5)
      await leftToPerson(sale, 'received')
    })

    it.each([0, 10, 0.001])('F11 compares amounts of a currency with three decimals (%d paid by hand)', byHand => inCurrency('kwd', async () => {
      stopAfterStripe()
      const sale = await sell('captured', [10000], { currency: 'KWD' })
      if (!byHand) return recordedOnce(sale, 10)
      await payByHand(sale.entry, byHand)
      await leftToPerson(sale, 'received')
    }))

    /** Changes the till's figures in the order's metadata; without `totals` they are removed. */
    const setTillTotals = async ({ orderId }: Entry, totals?: object) => {
      const { metadata: { tally_pos_totals: _, ...metadata } } = await pg()('order').where({ id: orderId }).first('metadata')
      await pg()('order').where({ id: orderId }).update({ metadata: { ...metadata, ...(totals && { tally_pos_totals: totals }) } })
    }
    it.each([['no figures', undefined], ['a broken figure', { settlement: { totalMinor: '2000' } }]])("F12 goes by Medusa's total when the till left %s", async (_kind, totals) => {
      for (const paid of [false, true]) {
        fakeStripe.reset()
        fakeStripe.addReader('tmr_A', { location: 'tml_test' })
        stopAfterStripe()
        const sale = await sell()
        await setTillTotals(sale.entry, totals)
        if (paid) {
          await payByHand(sale.entry, 10)
          await leftToPerson(sale, 'received')
        } else await recordedOnce(sale, 10)
      }
    })

    it('F12 finds nothing on top when neither the till nor Medusa has a total', async () => {
      stopAfterStripe()
      const { entry } = await sell(), { id } = await paymentOf(entry)
      await payByHand(entry, 10)
      expect(await medusaRecord(container, entry.orderId, id)).toMatchObject({ onTop: true, booked: false })
      await setTillTotals(entry)
      await pg()('order_summary').where({ order_id: entry.orderId }).where('version', '>', 1).update({ deleted_at: new Date() })
      expect(await medusaRecord(container, entry.orderId, id)).toMatchObject({ onTop: false, booked: false })
    })

    it("F12 leaves room for Medusa's fractions of a minor unit, and for no more", async () => {
      stopAfterStripe()
      const { entry } = await sell(), { id } = await paymentOf(entry)
      await setTillTotals(entry)
      for (const [total, onTop] of [['9.9963', false], ['9.994', true]] as const) {
        for (const { id: summary, totals } of await pg()('order_summary').where({ order_id: entry.orderId }).where('version', '>', 1))
          await pg()('order_summary').where({ id: summary }).update({ totals: {
            ...totals, current_order_total: Number(total), raw_current_order_total: { value: total, precision: 20 },
          } })
        expect(await medusaRecord(container, entry.orderId, id)).toMatchObject({ onTop, booked: false })
      }
    })

    const UNREACHED = 'Medusa did not finish a capture that never reached Stripe. The payment is captured again.'
    /** A sale that stopped after Medusa saved its capture row and before Stripe was asked: Stripe still holds the money. */
    async function stoppedBeforeStripe(options?: SaleOptions) {
      const sale = await sell('uncertain', [1000], options)
      await (container.resolve(Modules.PAYMENT) as any).createCaptures({ payment: (await paymentOf(sale.entry)).id, amount: 10 })
      expect(await picture(sale.entry)).toEqual(stoppedA)
      expect(fakeStripe.intent(sale.pi)).toMatchObject({ status: 'requires_capture', amount_received: 0 })
      return sale
    }

    it.each(['sweep', 'resend'] as Look[])('F13 F14 captures a payment whose old capture never reached Stripe, once and after ten minutes (%s)', async how => {
      const lines = linesAbout(), sale = await stoppedBeforeStripe({ loseAnswer: how === 'resend' }), { entry, pi } = sale
      const ids = await captureIds(entry)
      await age(entry, 9)
      // A resend answers the sale, so only one look can be a resend.
      if (how === 'sweep') await sweep()
      expect(await picture(entry)).toEqual(stoppedA)
      expect(await captureIds(entry)).toEqual(ids)
      expect(lines(pi, UNREACHED)).toEqual([])
      expect(fakeStripe.counters.captures).toBe(0)
      await recordedOnce(sale, 10, how)
      await checkRecorded(entry)
      expect(await captureIds(entry)).not.toEqual(ids)
      expect(lines(pi, UNREACHED)).toEqual([`tally terminal: ${pi}: ${UNREACHED}`])
      expect(lines(pi, AGAIN)).toEqual([])
    })

    it('F15 leaves a capture that never reached Stripe to a person when the order was marked as paid', async () => {
      const lines = linesAbout(), sale = await stoppedBeforeStripe()
      await payByHand(sale.entry, 10)
      await leftToPerson(sale, 'held')
      expect(fakeStripe.counters.captures).toBe(0)
      expect(lines(sale.pi, UNREACHED)).toEqual([])
    })

    // A card payment that waits for a person is charged and recorded by no check, also when the order has room for it later.
    type Needs = 'received' | 'held'
    const resolve = ({ clientPaymentId }: Entry, action: 'record' | 'end') =>
      require('../../.medusa/server/src/scripts/tally-terminal-resolve').default({ container, args: [clientPaymentId, action, 'Sam'] }) as Promise<void>
    const refusal = (entry: Entry, action: 'record' | 'end') => resolve(entry, action).then(() => 'no refusal', (error: Error) => error.message)
    const waits = async (entry: Entry) => {
      const { capture_state, needs_person, hold_released } = await leg(entry).first()
      return [capture_state, needs_person, hold_released]
    }
    /** A sale somebody marked as paid, whose card payment a sweep then left to a person. The till has no answer yet, so it can send the sale again. */
    async function waiting(needs: Needs) {
      if (needs === 'received') stopAfterStripe()
      const sale = await sell(needs === 'held' ? 'uncertain' : 'captured', [1000], { loseAnswer: true })
      await payByHand(sale.entry, 10)
      await age(sale.entry)
      await sweep()
      expect(await waits(sale.entry)).toEqual(['uncertain', needs, null])
      return sale
    }
    /** These looks leave the payment to a person, say so each time, and change nothing in Medusa or at Stripe. */
    async function stays(sale: Sold, needs: Needs, looks: Look[] = ['sweep', 'sweep', 'resend']) {
      const { entry, pi } = sale, lines = linesAbout(), said = () => lines(pi, 'tally terminal: order')
      const books = async () => [fakeStripe.counters.captures, await picture(entry), await captureIds(entry), { ...fakeStripe.counters }]
      const before = await books(), earlier = said().length
      for (const how of looks) {
        const answer = await look(how, sale)
        expect(await books()).toEqual(before)
        expect(await waits(entry)).toEqual(['uncertain', needs, null])
        // The answer may also say that the order's total is another one by now.
        if (answer) expect(answer.warnings.filter(({ code }: { code: string }) => code !== 'total_mismatch')).toEqual([unconfirmed(entry, pi)])
      }
      expect(said().slice(earlier)).toEqual(looks.map(() => settledLine(entry, pi)))
    }

    it.each(['held', 'received'] as Needs[])('T2 T13 no check takes a waiting card payment after the other payment was refunded, and end works (%s)', async needs => {
      const sale = await waiting(needs), { entry } = sale, held = needs === 'held'
      await refundOther(entry, 10)
      await stays(sale, needs)
      const before = await money(entry), row = held ? 'failed' : 'captured'
      expect(before).toEqual({ captures: held ? [] : [10], transactions: [['refund', -10], capture(10)], paid: 10, pending: 0, row: 'uncertain', needs })
      await resolve(entry, 'end')
      await sweep()
      expect(await waits(entry)).toEqual([row, null, held ? false : null])
      expect(await money(entry)).toEqual({ ...before, row, needs: null })
      expect(fakeStripe.counters).toMatchObject({ captures: held ? 0 : 1, intentCancels: 0, refunds: 0 })
    })

    it.each(['held', 'received'] as Needs[])('T4 a look that Stripe did not answer keeps the payment waiting (%s)', async needs => {
      const sale = await waiting(needs), { entry, pi } = sale
      await refundOther(entry, 10)
      const before = await picture(entry), lines = linesAbout(), counters = { ...fakeStripe.counters }
      fakeStripe.failNext(`/v1/payment_intents/${pi}`, 'network')
      await sweep()
      expect(lines(pi, 'could not be checked, nothing is recorded: Stripe did not answer')).toHaveLength(1)
      expect(await waits(entry)).toEqual(['uncertain', needs, null])
      expect([await picture(entry), fakeStripe.counters]).toEqual([before, counters])
      await stays(sale, needs)
    })

    it.each([['T5', 2, 'received'], ['T6', 1, 'received'], ['T5', 2, 'held'], ['T6', 1, 'held']] as Array<[string, number, Needs]>)(
      '%s no check takes a waiting card payment after %i items were added (%s)', async (_row, quantity, needs) => {
        const sale = await waiting(needs), { entry, pi } = sale
        await addItem(entry, quantity)
        const before = await money(entry)
        expect(before).toMatchObject({ transactions: [capture(10)], paid: 10, needs })
        expect(before.pending).toBeCloseTo(5.95 * quantity, 6)
        if (needs === 'received') return stays(sale, needs)
        // Medusa cancels the hold itself when an item is added.
        expect(fakeStripe.intent(pi).status).toBe('canceled')
        await sweep()
        expect(await waits(entry)).toEqual(['failed', null, true])
        expect(await money(entry)).toEqual({ ...before, row: 'failed', needs: null })
        expect(fakeStripe.counters.captures).toBe(0)
      })

    it('T8 a hold that was captured in the Stripe Dashboard waits as money received, and record books it once', async () => {
      const sale = await waiting('held'), { entry, pi } = sale, lines = linesAbout()
      fakeStripe.setIntentStatus(pi, 'succeeded')
      await refundOther(entry, 10)
      await stays(sale, 'received')
      const [line] = lines(pi, 'tally terminal: order').slice(-1)
      for (const words of ['Stripe has already taken the money', `${entry.clientPaymentId} end <your name>`, `${entry.clientPaymentId} record <your name>`]) expect(line).toContain(words)
      // A status that says nothing new never turns money received back into a hold.
      for (const status of ['requires_capture', 'processing']) {
        fakeStripe.setIntentStatus(pi, status)
        await stays(sale, 'received', ['sweep'])
      }
      fakeStripe.setIntentStatus(pi, 'succeeded')
      await resolve(entry, 'record')
      await sweep()
      expect(await money(entry)).toMatchObject({ captures: [10], transactions: [['refund', -10], capture(10), capture(10)], row: 'captured', needs: null })
      expect(fakeStripe.counters.captures).toBe(0)
    })

    it.each(['held', 'received'] as Needs[])('T12 a record that was interrupted keeps the payment waiting until a second one finishes it (%s)', async needs => {
      const sale = await waiting(needs), { entry } = sale
      stopAfterStripe()
      expect(await refusal(entry, 'record')).toBe(`Card payment ${entry.clientPaymentId} is not recorded yet and still waits for a person. Run this command again in ten minutes`)
      expect(await waits(entry)).toEqual(['uncertain', needs, null])
      expect(await refusal(entry, 'record')).toBe(`Card payment ${entry.clientPaymentId} has a capture in Medusa that may still be running; nothing changed. Run this again in ten minutes`)
      expect(await waits(entry)).toEqual(['uncertain', needs, null])
      await refundOther(entry, 10)
      await age(entry)
      await stays(sale, 'received')
      await resolve(entry, 'record')
      await sweep()
      expect(await money(entry)).toMatchObject({ captures: [10], transactions: [['refund', -10], capture(10), capture(10)], row: 'captured', needs: null })
      expect(fakeStripe.counters).toMatchObject({ captures: 1, intentCancels: 0, refunds: 0 })
    })

    it.each(['held', 'received'] as Needs[])('T14 two waiting card payments both stay, and end ends only the one it names (%s first)', async first => {
      // The first card is only held, with a capture row that never reached Stripe; the second one is taken.
      stopAfterStripe(2)
      const { entries, pis, command } = await sell('uncertain', [1000, 1000], { loseAnswer: true })
      expect(pis.map(pi => fakeStripe.intent(pi).status)).toEqual(['requires_capture', 'succeeded'])
      // The store reads the rows by id.
      if (first === 'received') await leg(entries[0]).update({ id: `zz_${randomUUID()}` })
      const order = await pg()('tally_terminal_payment').where({ order_id: entries[0].orderId }).orderBy('id')
      expect(order.map((found: any) => found.payment_intent_id)).toEqual(first === 'held' ? pis : [...pis].reverse())
      await payByHand(entries[0], 20)
      for (const entry of entries) await age(entry)
      await sweep()
      await refundOther(entries[0], 20)
      const state = async () => [await money(entries[0]), await money(entries[1]), { ...fakeStripe.counters }], before = await state()
      expect(before).toMatchObject([{ row: 'uncertain', needs: 'held' }, { row: 'uncertain', needs: 'received' }, { captures: 1 }])
      expect(before[0]).toMatchObject({ transactions: [['refund', -20], capture(20)], paid: 20, pending: 0 })
      for (const how of ['sweep', 'resend', 'sweep']) {
        if (how === 'sweep') await sweep()
        else expect((await resend(command)).warnings).toEqual(expect.arrayContaining(entries.map((entry, index) => unconfirmed(entry, pis[index]))))
        expect(await state()).toEqual(before)
      }
      const named = first === 'held' ? 0 : 1, ended = [...before] as any[]
      ended[named] = { ...ended[named], row: named ? 'captured' : 'failed', needs: null }
      await resolve(entries[named], 'end')
      await sweep()
      expect(await state()).toEqual(ended)
    })

    it.each(['held', 'received'] as Needs[])('T15 a card payment no person was asked about is taken once when the first look finds room (%s)', async needs => {
      if (needs === 'received') stopAfterStripe()
      const { entry } = await sell(needs === 'held' ? 'uncertain' : 'captured')
      await payByHand(entry, 10)
      await refundOther(entry, 10)
      await age(entry)
      for (const action of ['record', 'end'] as const) await expect(resolve(entry, action)).rejects.toThrow('it is not waiting for a person; nothing changed')
      for (const _ of [1, 2]) {
        await sweep()
        expect(await money(entry)).toEqual({ captures: [10], transactions: [['refund', -10], capture(10), capture(10)], paid: 20, pending: -10, row: 'captured', needs: null })
        expect(fakeStripe.counters).toMatchObject({ captures: 1, intentCancels: 0, refunds: 0 })
      }
    })

    it.each(['requires_payment_method', 'requires_action'])('T16 a waiting payment that Stripe has no money for stays, and record closes it without a charge (%s)', async status => {
      const sale = await waiting('held'), { entry, pi } = sale
      fakeStripe.setIntentStatus(pi, status)
      await stays(sale, 'held', ['sweep', 'resend'])
      await check(entry, 'unknown')
      const before = await money(entry)
      expect(await refusal(entry, 'end')).toBe(`Card payment ${entry.clientPaymentId} is ${status} at Stripe, so it can't be ended; nothing changed`)
      expect(await money(entry)).toEqual(before)
      await resolve(entry, 'record')
      for (const _ of [1, 2]) {
        expect(await waits(entry)).toEqual(['failed', null, true])
        expect(await money(entry)).toEqual({ captures: [], transactions: [capture(10)], paid: 10, pending: 0, row: 'failed', needs: null })
        expect(fakeStripe.intent(pi)).toMatchObject({ status: 'canceled', amount_received: 0 })
        expect(fakeStripe.counters).toMatchObject({ captures: 0, intentCancels: 1, refunds: 0 })
        await sweep()
      }
    })

    /** Everything about a waiting payment that a refused command must leave alone. */
    const untouched = async (entry: Entry) => [await leg(entry).first(), await paymentOf(entry), await picture(entry), await captureIds(entry), { ...fakeStripe.counters }]
    /** The next sweep settles a payment that is on the order in two parts, next to the 10.00 paid by hand. */
    async function settledInParts(entry: Entry) {
      for (const _ of [1, 2]) {
        await sweep()
        expect(await waits(entry)).toEqual(['captured', null, null])
        expect(await money(entry)).toMatchObject({ captures: [4, 6], transactions: [capture(4), capture(6), capture(10)], paid: 20 })
        expect(fakeStripe.counters).toMatchObject({ captures: 1, intentCancels: 0, refunds: 0 })
      }
    }

    it('T17 a waiting payment captured in two parts in Medusa Admin is settled once the interrupted second one is ten minutes old', async () => {
      const { entry } = await waiting('held'), id = entry.clientPaymentId
      expect(await adminPost(entry, 'capture', { amount: 4 })).toBe(200)
      stopBeforeTransaction()
      expect(await adminPost(entry, 'capture', { amount: 6 })).toBeGreaterThanOrEqual(400)
      const parts = await picture(entry)
      expect(parts).toMatchObject({ captures: [4, 6], transactions: [capture(4), capture(10)], capturedAt: true, row: 'uncertain', outcome: 'unknown' })
      for (const minutes of [0, 9]) {
        await age(entry, minutes)
        await sweep()
        expect([await picture(entry), await waits(entry)]).toEqual([parts, ['uncertain', 'held', null]])
        const before = await untouched(entry)
        expect(await refusal(entry, 'end')).toBe(`Order ${entry.orderId} has card payment ${id} already: the store looks at it again at its next check; nothing changed`)
        expect(await refusal(entry, 'record')).toBe(`Card payment ${id} has a capture in Medusa that may still be running; nothing changed. Run this again in ten minutes`)
        expect(await untouched(entry)).toEqual(before)
      }
      await age(entry)
      await settledInParts(entry)
    })

    it('T18 a waiting payment of which only a part was captured in Medusa Admin is settled once the rest is captured there', async () => {
      const { entry } = await waiting('held')
      expect(await adminPost(entry, 'capture', { amount: 4 })).toBe(200)
      const part = await picture(entry), counters = { ...fakeStripe.counters }
      expect(part).toMatchObject({ captures: [4], transactions: [capture(4), capture(10)], capturedAt: false, row: 'uncertain', outcome: 'unknown' })
      for (const minutes of [0, 11]) {
        await age(entry, minutes)
        const before = await untouched(entry)
        for (const action of ['end', 'record'] as const) {
          expect(await refusal(entry, action)).toBe(`Only a part of card payment ${entry.clientPaymentId} is on order ${entry.orderId}; nothing changed. Capture the rest in Medusa Admin, then the next check settles it`)
          expect(await untouched(entry)).toEqual(before)
        }
        await sweep()
        expect([await picture(entry), await waits(entry), fakeStripe.counters]).toEqual([part, ['uncertain', 'held', null], counters])
      }
      expect(await adminPost(entry, 'capture', { amount: 6 })).toBe(200)
      await settledInParts(entry)
    })

    it('T19 a waiting payment whose second part was stopped after Stripe took the money stays, and Medusa Admin refuses the rest', async () => {
      const { entry } = await waiting('held')
      expect(await adminPost(entry, 'capture', { amount: 4 })).toBe(200)
      stopAfterStripe()
      expect(await adminPost(entry, 'capture', { amount: 6 })).toBeGreaterThanOrEqual(400)
      await age(entry)
      const part = await picture(entry), captures = await captureIds(entry), counters = { ...fakeStripe.counters }
      expect(part).toMatchObject({ captures: [4, 6], transactions: [capture(4), capture(10)], capturedAt: false, row: 'uncertain', outcome: 'unknown' })
      expect(await adminPost(entry, 'capture', { amount: 6 })).toBeGreaterThanOrEqual(400)
      for (const action of ['end', 'record'] as const) expect(await refusal(entry, action)).toContain('nothing changed')
      for (const _ of [1, 2]) await sweep()
      expect([await picture(entry), await captureIds(entry), await waits(entry)]).toEqual([part, captures, ['uncertain', 'held', null]])
      expect(fakeStripe.counters).toMatchObject({ captures: counters.captures, intentCancels: 0, refunds: 0 })
    })
  },
})
