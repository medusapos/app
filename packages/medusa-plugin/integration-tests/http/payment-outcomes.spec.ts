import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils'
import { capturePaymentWorkflow, refundPaymentWorkflow } from '@medusajs/medusa/core-flows'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import type { CommandEnvelope, OrderCreatePayload } from '@tallyui/core' with { 'resolution-mode': 'import' }
import { sweepTerminalLegs } from '../../src/modules/tally-terminal/sweep'
import { TALLY_TERMINAL_MODULE } from '../../src/modules/tally-terminal'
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
    async function sell(mode: Mode = 'captured') {
      const clientPaymentId = randomUUID(), clientOrderId = randomUUID(), createdAt = new Date().toISOString()
      let pi = ''
      if (mode !== 'cash' && mode !== 'external') {
        const collect = await api.post('/tally/v1/terminal/collect', { clientPaymentId, amountMinor: 1000, currency: 'eur', readerId: 'tmr_A' }, { headers })
        expect(collect.data).toMatchObject({ ok: true, state: 'pending' })
        pi = collect.data.paymentIntentId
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
          payments: [{ clientPaymentId, method: mode === 'cash' ? 'cash' : 'external', amountMinor: 1000,
            ...(mode === 'cash' ? {} : { reference: pi || 'outside-reader' }) }] },
      }
      const response = await api.post('/tally/v1/commands', { commands: [command] }, { headers, validateStatus: () => true })
      let orderId: string
      if (mode === 'none') {
        expect(response.status).toBe(503)
        const record = await row(clientPaymentId)
        expect(record).toMatchObject({ state: 'recorded', capture_state: 'none' })
        orderId = record.order_id
      } else {
        expect(response.status).toBe(200)
        expect(response.data.results[0].status).toBe('applied')
        orderId = response.data.results[0].serverRefs.orderId
      }
      return { pi, entry: { orderId, clientOrderId, clientPaymentId } }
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
      const capture = jest.spyOn(container.resolve(Modules.PAYMENT), 'capturePayment')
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
  },
})
