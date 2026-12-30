import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, Modules, PaymentWebhookEvents } from '@medusajs/framework/utils'
import { createRegionsWorkflow, processPaymentWorkflow } from '@medusajs/medusa/core-flows'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import type { CommandEnvelope, OrderCreatePayload, OrderCreatePayment } from '@tallyui/core' with { 'resolution-mode': 'import' }
import tallyTerminalSweep from '../../src/jobs/tally-terminal-sweep'
import { TALLY_TERMINAL_MODULE } from '../../src/modules/tally-terminal'
import { withTerminalLegLocks } from '../../src/modules/tally-terminal/leg-lock'
import type TallyTerminalModuleService from '../../src/modules/tally-terminal/service'
import { fakeStripe, installFakeStripeFetch } from '../fake-stripe'
import { seed } from './seed'

jest.setTimeout(180000)

// ADR 0027 section 7, the order side (PR 2a): order.create records and captures card legs collected on the fake reader.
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
      await createRegionsWorkflow(container).run({ input: { regions: [{ name: 'Dollar till', currency_code: 'usd' }] } })
    })
    afterAll(() => restoreFetch())
    beforeEach(() => {
      fakeStripe.reset()
      fakeStripe.addReader('tmr_A', { location: 'tml_test' })
      fakeStripe.addReader('tmr_B', { location: 'tml_test' })
    })
    afterEach(() => jest.restoreAllMocks())

    const pg = () => container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    const row = (clientPaymentId: string) => pg()('tally_terminal_payment').where({ client_payment_id: clientPaymentId }).first()
    const paymentsOf = (sessionId: string) => pg()('payment').where({ payment_session_id: sessionId })
    const capturesOf = async (clientPaymentId: string) => {
      const [payment] = await paymentsOf((await row(clientPaymentId)).payment_session_id)
      return payment ? pg()('capture').where({ payment_id: payment.id }).whereNull('deleted_at') : []
    }
    const liveOrders = (clientOrderId: string) => pg()('order').whereRaw("metadata->>'tally_client_id' = ?", [clientOrderId])
      .whereNull('deleted_at').whereNot('status', 'canceled')
    const terminalAnswer = async (route: 'collect' | 'cancel', body: Record<string, unknown>) => {
      const response = await api.post(`/tally/v1/terminal/${route}`, body, { headers })
      expect(response.status).toBe(200)
      return response.data
    }
    const cancel = (leg: Leg) => terminalAnswer('cancel', { clientPaymentId: leg.clientPaymentId, paymentIntentId: leg.pi })

    type Leg = { clientPaymentId: string; pi: string }
    /** A leg collected and tapped on reader A; `poll` runs the status route, which marks the row authorized. */
    async function tapped(amountMinor = 1000, currency = 'eur', poll = true): Promise<Leg> {
      const clientPaymentId = randomUUID()
      const answer = await terminalAnswer('collect', { clientPaymentId, amountMinor, currency, readerId: 'tmr_A' })
      expect(answer).toMatchObject({ ok: true, state: 'pending' })
      fakeStripe.present('tmr_A', '4242424242424242')
      const pi = answer.paymentIntentId as string
      if (poll) {
        const query = new URLSearchParams({ clientPaymentId, paymentIntentId: pi })
        expect((await api.get(`/tally/v1/terminal/status?${query}`, { headers })).data).toMatchObject({ ok: true, state: 'authorized' })
      }
      return { clientPaymentId, pi }
    }
    const card = (leg: Leg, amountMinor = 1000): OrderCreatePayment =>
      ({ clientPaymentId: leg.clientPaymentId, method: 'external', amountMinor, reference: leg.pi })
    const cashLeg = (amountMinor: number): OrderCreatePayment => ({ clientPaymentId: randomUUID(), method: 'cash', amountMinor })
    function command(overrides: Partial<OrderCreatePayload> = {}): CommandEnvelope<OrderCreatePayload> {
      const createdAt = new Date().toISOString()
      return {
        id: randomUUID(), type: 'order.create', version: 1, createdAt, deviceId: 'test-register', attempt: 1,
        payload: {
          clientOrderId: randomUUID(), createdAt, currency: 'EUR', pricesIncludeTax: true,
          lines: [{ clientLineId: randomUUID(), variantId: data.variantA, quantity: 1, unitPriceMinor: 1000 }],
          subtotalMinor: 840, taxMinor: 160, totalMinor: 1000,
          payments: [{ clientPaymentId: randomUUID(), method: 'cash', amountMinor: 1000 }],
          ...overrides,
        },
      }
    }
    const post = (envelope: CommandEnvelope<OrderCreatePayload>) =>
      api.post('/tally/v1/commands', { commands: [envelope] }, { headers, validateStatus: () => true })
    async function send(envelope: CommandEnvelope<OrderCreatePayload>) {
      const response = await post(envelope)
      expect(response.status).toBe(200)
      return response.data.results[0]
    }
    const collectionsOf = async (orderId: string) => (await container.resolve(ContainerRegistrationKeys.QUERY).graph({
      entity: 'order', filters: { id: orderId }, fields: ['payment_collections.id', 'payment_collections.amount',
        'payment_collections.status', 'payment_collections.payment_sessions.provider_id'],
    })).data[0].payment_collections
    const paymentStatus = async (orderId: string) =>
      (await api.get(`/admin/orders/${orderId}?fields=payment_status`, { headers })).data.order.payment_status
    /** A refusal before any write: no live order, no capture, the leg still held and authorized. */
    async function nothingWritten(envelope: CommandEnvelope<OrderCreatePayload>, leg: Leg) {
      expect(await liveOrders(envelope.payload.clientOrderId)).toHaveLength(0)
      expect(fakeStripe.counters).toMatchObject({ captures: 0, intentCancels: 0 })
      expect(fakeStripe.intent(leg.pi).status).toBe('requires_capture')
      expect(await row(leg.clientPaymentId)).toMatchObject({ state: 'authorized', order_id: null, capture_state: 'none' })
    }

    describe('terminal webhook guard', () => {
      const spyOnBus = () => jest.spyOn(container.resolve(Modules.EVENT_BUS), 'emit').mockResolvedValue(undefined)
      let emit: ReturnType<typeof spyOnBus>
      beforeEach(() => { emit = spyOnBus() })
      const queued = () => emit.mock.calls.flatMap(([messages]) => Array.isArray(messages) ? messages : [messages])
        .filter(message => message.name === PaymentWebhookEvents.WebhookReceived)
      const intentEvent = async (leg: Leg, type = 'payment_intent.amount_capturable_updated') => ({
        type, data: { object: { object: 'payment_intent', id: leg.pi, metadata: { session_id: (await row(leg.clientPaymentId)).payment_session_id } } },
      })
      const postEvent = async (provider: string, body: unknown) => {
        expect((await api.post(`/hooks/payment/${provider}`, body)).status).toBe(200)
      }

      it('S1: till PI webhook is answered 200 and never queued; the sale ends paid, captured once', async () => {
        const leg = await tapped()
        await postEvent('stripe_terminal', await intentEvent(leg))
        expect(queued()).toHaveLength(0)
        const result = await send(command({ payments: [card(leg)] }))
        expect(result.status).toBe('applied')
        expect(await paymentStatus(result.serverRefs.orderId)).toBe('captured')
        expect(fakeStripe.counters).toMatchObject({ captures: 1, intentCancels: 0 })
        expect(await row(leg.clientPaymentId)).toMatchObject({ state: 'recorded', capture_state: 'captured' })
      })

      it('late succeeded webhook for a till PI is never queued', async () => {
        const leg = await tapped()
        expect((await send(command({ payments: [card(leg)] }))).status).toBe('applied')
        await postEvent('stripe_terminal', await intentEvent(leg, 'payment_intent.succeeded'))
        expect(queued()).toHaveLength(0)
        expect(fakeStripe.counters.captures).toBe(1)
      })

      it('event in the window before the row has its PI id is dropped through the session', async () => {
        const leg = await tapped()
        const terminal = container.resolve<TallyTerminalModuleService>(TALLY_TERMINAL_MODULE)
        await terminal.updateTallyTerminalPayments({ id: (await row(leg.clientPaymentId)).id, payment_intent_id: null })
        await postEvent('stripe_terminal', await intentEvent(leg))
        expect(queued()).toHaveLength(0)
      })

      it('till PI event to another Stripe-family provider is dropped too', async () => {
        await postEvent('stripe-ideal_web', await intentEvent(await tapped()))
        expect(queued()).toHaveLength(0)
      })

      it('till PI event to the bare stripe provider is dropped', async () => {
        await postEvent('stripe', await intentEvent(await tapped()))
        expect(queued()).toHaveLength(0)
      })

      it('till PI event to the bare stripe-ideal provider is dropped', async () => {
        await postEvent('stripe-ideal', await intentEvent(await tapped()))
        expect(queued()).toHaveLength(0)
      })

      it('till charge event is dropped', async () => {
        const leg = await tapped()
        await postEvent('stripe_terminal', { type: 'charge.succeeded', data: { object: { object: 'charge', id: 'ch_1', payment_intent: leg.pi } } })
        expect(queued()).toHaveLength(0)
      })

      it('non-Stripe provider passes through with no lookup', async () => {
        const event = await intentEvent(await tapped())
        const lookup = jest.spyOn(container.resolve<TallyTerminalModuleService>(TALLY_TERMINAL_MODULE), 'listTallyTerminalPayments')
        await postEvent('system_default', event)
        expect(queued()).toHaveLength(1)
        expect(lookup).not.toHaveBeenCalled()
      })

      it('non-till event reaches the bus byte-identical and still passes Stripe signature verification', async () => {
        const payment = container.resolve(Modules.PAYMENT)
        const [collection] = await payment.createPaymentCollections([{ currency_code: 'eur', amount: 10 }])
        const session = await payment.createPaymentSession(collection.id, { provider_id: 'pp_system_default', currency_code: 'eur', amount: 10, data: {} })
        const payload = `{ "id" : "evt_web_1", "type": "payment_intent.succeeded",\n "data": { "object": {
          "object": "payment_intent", "id" : "pi_web_1", "metadata": { "session_id": "${session.id}" } } } }`
        const Stripe = jest.requireActual(path.resolve(__dirname, '../../node_modules/@medusajs/payment-stripe/node_modules/stripe'))
        const { webhooks } = new Stripe('sk_test_webhook')
        const secret = 'whsec_guard_test'
        const signature = webhooks.generateTestHeaderString({ payload, secret })
        expect((await api.post('/hooks/payment/stripe_terminal', payload, { headers: {
          'content-type': 'application/json', 'stripe-signature': signature,
        } })).status).toBe(200)
        const messages = queued()
        expect(messages).toHaveLength(1)
        const { rawData, headers } = (messages[0].data as { payload: { rawData: Buffer; headers: Record<string, string> } }).payload
        expect(rawData).toEqual(Buffer.from(payload))
        expect(webhooks.constructEvent(rawData, headers['stripe-signature'], secret).id).toBe('evt_web_1')
      })
    })

    it('card exact total captures once', async () => {
      const leg = await tapped()
      const result = await send(command({ payments: [card(leg)] }))
      expect(result).toMatchObject({ status: 'applied', serverRefs: { totalMinor: 1000 } })
      expect(result.warnings).toBeUndefined()
      const orderId = result.serverRefs.orderId
      const record = await row(leg.clientPaymentId)
      expect(record).toMatchObject({ state: 'recorded', order_id: orderId, capture_state: 'captured' })
      const collections = await collectionsOf(orderId)
      expect(collections).toHaveLength(1)
      expect(collections[0]).toMatchObject({ id: record.payment_collection_id, status: 'completed' })
      expect(collections[0].payment_sessions.map(session => session?.provider_id)).toEqual(['pp_stripe_terminal'])
      expect(await paymentStatus(orderId)).toBe('captured')
      expect(fakeStripe.intent(leg.pi)).toMatchObject({ status: 'succeeded', amount_received: 1000 })
      expect(fakeStripe.counters).toMatchObject({ captures: 1, intentCancels: 0 })
      expect(await capturesOf(leg.clientPaymentId)).toHaveLength(1)
    })

    it('split cash and card: two collections, each its own amount', async () => {
      // Not polled: a pending row whose PaymentIntent holds the leg passes and becomes authorized.
      const leg = await tapped(600, 'eur', false)
      const cash = cashLeg(400)
      const envelope = command({ payments: [cash, card(leg, 600)] })
      const result = await send(envelope)
      expect(result.status).toBe('applied')
      const orderId = result.serverRefs.orderId
      const record = await row(leg.clientPaymentId)
      const collections = await collectionsOf(orderId)
      expect(collections).toHaveLength(2)
      const system = collections.find(collection => collection.id !== record.payment_collection_id)!
      const terminal = collections.find(collection => collection.id === record.payment_collection_id)!
      expect(system).toMatchObject({ amount: 4, status: 'completed' })
      expect(system.payment_sessions.map(session => session?.provider_id)).toEqual(['pp_system_default'])
      expect(terminal).toMatchObject({ amount: 6, status: 'completed' })
      expect(record).toMatchObject({ state: 'recorded', capture_state: 'captured' })
      expect(fakeStripe.intent(leg.pi)).toMatchObject({ status: 'succeeded', amount_received: 600 })
      const [order] = await pg()('order').where({ id: orderId })
      expect(order.metadata.tally_payments).toEqual(envelope.payload.payments)
    })

    it.each([
      ['amount', (leg: Leg) => [{ ...card(leg, 900) }, cashLeg(100)]],
      ['reference', (leg: Leg) => [{ ...card(leg), reference: 'pi_other' }]],
      ['method', (leg: Leg) => [{ ...card(leg), method: 'card' as OrderCreatePayment['method'] }]],
    ])('card leg amount differs from its collect: refused, nothing written (%s)', async (_, payments) => {
      const leg = await tapped()
      const envelope = command({ payments: payments(leg) as OrderCreatePayload['payments'] })
      const result = await send(envelope)
      expect(result).toMatchObject({ status: 'rejected', error: { code: 'invalid_payload' } })
      expect(result.error.message).toContain(leg.clientPaymentId)
      await nothingWritten(envelope, leg)
    })

    it('card leg in another currency refused', async () => {
      const leg = await tapped(1000, 'usd')
      const envelope = command({ payments: [card(leg)] })
      expect(await send(envelope)).toMatchObject({ status: 'rejected', error: { code: 'invalid_payload' } })
      await nothingWritten(envelope, leg)
    })

    it('card leg recorded on another order refused', async () => {
      const leg = await tapped()
      const first = await send(command({ payments: [card(leg)] }))
      expect(first.status).toBe('applied')
      const second = command({ payments: [card(leg)] })
      expect(await send(second)).toMatchObject({ status: 'rejected', error: { code: 'invalid_payload' } })
      expect(await liveOrders(second.payload.clientOrderId)).toHaveLength(0)
      expect(await row(leg.clientPaymentId)).toMatchObject({ state: 'recorded', order_id: first.serverRefs.orderId })
      expect(fakeStripe.counters.captures).toBe(1)
    })

    it('card legs above the exact total refused', async () => {
      const regions = container.resolve(Modules.REGION)
      await regions.updateRegions(data.regionId, { metadata: { tally_cash_rounding_increment: '0.05' } })
      try {
        const leg = await tapped()
        const cash = cashLeg(0)
        // The exact total is 998: the card leg of 1000 is more than the sale.
        const envelope = command({ payments: [card(leg), cash], cashRoundings: [{ paymentId: cash.clientPaymentId, minor: 2 }] } as Partial<OrderCreatePayload>)
        const result = await send(envelope)
        expect(result).toMatchObject({ status: 'rejected', error: { code: 'invalid_payload' } })
        expect(result.error.message).toContain('exceed')
        await nothingWritten(envelope, leg)
      } finally {
        await regions.updateRegions(data.regionId, { metadata: { tally_cash_rounding_increment: '' } })
      }
    })

    it('capture refused: order recorded unpaid, hold released', async () => {
      const leg = await tapped()
      fakeStripe.failNextCapture({ kind: 'refused', intentStatus: 'canceled' })
      const result = await send(command({ payments: [card(leg)] }))
      expect(result.status).toBe('applied')
      expect(result.warnings).toEqual([{ code: 'payment_capture_failed', clientPaymentId: leg.clientPaymentId,
        paymentIntentId: leg.pi, holdReleased: true }])
      expect(await row(leg.clientPaymentId)).toMatchObject({ state: 'recorded', capture_state: 'failed', hold_released: true })
      expect(await paymentStatus(result.serverRefs.orderId)).not.toBe('captured')
      expect(await capturesOf(leg.clientPaymentId)).toHaveLength(0)
      expect(fakeStripe.intent(leg.pi).status).toBe('canceled')
    })

    it('receipt email lists only the cash that paid after a declined card', async () => {
      const clientPaymentId = randomUUID()
      const { paymentIntentId } = await terminalAnswer('collect', { clientPaymentId, amountMinor: 600, currency: 'eur', readerId: 'tmr_A' })
      fakeStripe.present('tmr_A', '4000000000009995')
      const query = new URLSearchParams({ clientPaymentId, paymentIntentId })
      expect((await api.get(`/tally/v1/terminal/status?${query}`, { headers })).data).toMatchObject({ ok: true, state: 'declined' })
      const result = await send(command({ payments: [cashLeg(400), cashLeg(600)] }))
      expect(result.status).toBe('applied')
      const response = await api.post(`/tally/v1/orders/${result.serverRefs.orderId}/receipt-email`, { email: 'buyer@example.com' }, { headers })
      expect(response.status).toBe(202)
      const { data: stored } = await container.resolve(Modules.NOTIFICATION).retrieveNotification(response.data.notificationId)
      expect((stored as Record<string, any>).order.payments).toEqual([400, 600].map(amountMinor =>
        ({ method: 'cash', methodId: null, amountMinor, tenderedMinor: null, changeMinor: null })))
      expect(await row(clientPaymentId)).toMatchObject({ state: 'declined', order_id: null, capture_state: 'none' })
      expect(fakeStripe.counters.captures).toBe(0)
    })

    it('receipt email lists a card payment only once it is captured', async () => {
      const split = async () => {
        const leg = await tapped(600)
        const result = await send(command({ payments: [cashLeg(400), card(leg, 600)] }))
        expect(result.status).toBe('applied')
        return { leg, orderId: result.serverRefs.orderId as string }
      }
      const emailedPayments = async (orderId: string) => {
        const response = await api.post(`/tally/v1/orders/${orderId}/receipt-email`, { email: 'buyer@example.com' }, { headers })
        expect(response.status).toBe(202)
        const { data: stored } = await container.resolve(Modules.NOTIFICATION).retrieveNotification(response.data.notificationId)
        return (stored as Record<string, any>).order.payments
      }
      const setRow = (leg: Leg, values: Record<string, unknown>) =>
        pg()('tally_terminal_payment').where({ client_payment_id: leg.clientPaymentId }).update(values)
      const cashEntry = { method: 'cash', methodId: null, amountMinor: 400, tenderedMinor: null, changeMinor: null }
      const cardEntry = { method: 'external', methodId: null, amountMinor: 600, tenderedMinor: null, changeMinor: null }
      fakeStripe.failNextCapture({ kind: 'refused', intentStatus: 'canceled' })
      const refused = await split()
      expect(await row(refused.leg.clientPaymentId)).toMatchObject({ order_id: refused.orderId, capture_state: 'failed' })
      expect(await emailedPayments(refused.orderId)).toEqual([cashEntry])
      for (const capture_state of ['none', 'uncertain']) {
        await setRow(refused.leg, { capture_state })
        expect(await emailedPayments(refused.orderId)).toEqual([cashEntry])
      }
      const captured = await split()
      expect(await row(captured.leg.clientPaymentId)).toMatchObject({ order_id: captured.orderId, capture_state: 'captured' })
      expect(await emailedPayments(captured.orderId)).toEqual([cashEntry, cardEntry])
      // The store stopped before the record reached the order.
      for (const state of ['authorized', 'cancelled', 'declined']) {
        await setRow(refused.leg, { order_id: null, capture_state: 'none', state })
        expect(await emailedPayments(refused.orderId)).toEqual([cashEntry])
      }
      // Another sale's record without an order is not even read.
      const lookup = jest.spyOn(container.resolve<TallyTerminalModuleService>(TALLY_TERMINAL_MODULE), 'listTallyTerminalPayments')
      expect(await emailedPayments(captured.orderId)).toEqual([cashEntry, cardEntry])
      expect(lookup).toHaveBeenCalledTimes(1)
      expect(await lookup.mock.results[0].value).toEqual([])
      await setRow(captured.leg, { order_id: null })
      expect(await emailedPayments(captured.orderId)).toEqual([cashEntry, cardEntry])
      // Only the order's own reader records count.
      await setRow(refused.leg, { order_id: captured.orderId })
      expect(await emailedPayments(refused.orderId)).toEqual([cashEntry, cardEntry])

      const [linked, unlinked] = [await tapped(250), await tapped(350)]
      const two = await send(command({ payments: [cashLeg(400), card(linked, 250), card(unlinked, 350)] }))
      expect(two.status).toBe('applied')
      await setRow(linked, { capture_state: 'failed' })
      await setRow(unlinked, { order_id: null, capture_state: 'none', state: 'authorized' })
      expect(await emailedPayments(two.serverRefs.orderId)).toEqual([cashEntry])

      // Without a payment id on the order nothing is read.
      lookup.mockClear()
      for (const tally_payments of [undefined, {}, [null, 'x', { clientPaymentId: 5 }]]) {
        await pg()('order').where({ id: captured.orderId }).update({ metadata: { tally_client_id: 'client-1', tally_payments } })
        expect(await emailedPayments(captured.orderId)).toEqual([])
      }
      expect(lookup).not.toHaveBeenCalled()
      lookup.mockRestore()
    })

    it('cancel also fails: holdReleased false', async () => {
      const leg = await tapped()
      fakeStripe.failNextCapture({ kind: 'refused', intentStatus: 'requires_payment_method' })
      fakeStripe.failNextIntentCancel()
      const result = await send(command({ payments: [card(leg)] }))
      expect(result.status).toBe('applied')
      expect(result.warnings).toEqual([{ code: 'payment_capture_failed', clientPaymentId: leg.clientPaymentId,
        paymentIntentId: leg.pi, holdReleased: false }])
      expect(await row(leg.clientPaymentId)).toMatchObject({ state: 'recorded', capture_state: 'failed', hold_released: false })
      expect(fakeStripe.intent(leg.pi).status).toBe('requires_payment_method')
      expect(fakeStripe.counters.intentCancels).toBe(0)
    })

    it('capture failure while processing: uncertain, hold kept', async () => {
      const leg = await tapped()
      fakeStripe.failNextCapture({ kind: 'refused', intentStatus: 'processing' })
      const result = await send(command({ payments: [card(leg)] }))
      expect(result.status).toBe('applied')
      expect(result.warnings).toEqual([{ code: 'payment_capture_uncertain', clientPaymentId: leg.clientPaymentId, paymentIntentId: leg.pi }])
      expect(await row(leg.clientPaymentId)).toMatchObject({ state: 'recorded', capture_state: 'uncertain' })
      expect(fakeStripe.intent(leg.pi).status).toBe('processing')
      expect(fakeStripe.counters).toMatchObject({ intentCancels: 0, captures: 0 })
    })

    it('capture timeout: uncertain, hold kept', async () => {
      for (const stripeDown of [false, true]) {
        const leg = await tapped()
        fakeStripe.failNextCapture({ kind: 'network' })
        // Stripe also does not answer the re-read after the capture: the hold's fate is unknown either way.
        if (stripeDown) {
          const payments = container.resolve(Modules.PAYMENT)
          const capture = payments.capturePayment.bind(payments)
          jest.spyOn(payments, 'capturePayment').mockImplementationOnce((...args: Parameters<typeof capture>) => {
            fakeStripe.failNext(`/v1/payment_intents/${leg.pi}`, 'network')
            return capture(...args)
          })
        }
        const result = await send(command({ payments: [card(leg)] }))
        expect(result.status).toBe('applied')
        expect(result.warnings).toEqual([{ code: 'payment_capture_uncertain', clientPaymentId: leg.clientPaymentId, paymentIntentId: leg.pi }])
        expect(await row(leg.clientPaymentId)).toMatchObject({ state: 'recorded', capture_state: 'uncertain' })
        expect(fakeStripe.intent(leg.pi).status).toBe('requires_capture')
      }
      expect(fakeStripe.counters).toMatchObject({ intentCancels: 0, captures: 0 })
    })

    it('order.create retry captures once', async () => {
      const leg = await tapped()
      const envelope = command({ payments: [card(leg)] })
      const first = await send(envelope)
      expect(first.status).toBe('applied')
      expect(await send(envelope)).toEqual({ ...first, status: 'duplicate' })
      expect(fakeStripe.counters.captures).toBe(1)
      expect(await capturesOf(leg.clientPaymentId)).toHaveLength(1)
    })

    it('crash before capture: resend captures once', async () => {
      const legs = require('../../.medusa/server/src/workflows/tally-order-create/terminal-legs') as typeof import('../../src/workflows/tally-order-create/terminal-legs')
      jest.spyOn(legs, 'captureTerminalLegs').mockRejectedValueOnce(new Error('crash before capture'))
      const leg = await tapped()
      const envelope = command({ payments: [card(leg)] })
      expect((await post(envelope)).status).toBe(503)
      const [order] = await liveOrders(envelope.payload.clientOrderId)
      expect(order.status).toBe('completed')
      expect(await row(leg.clientPaymentId)).toMatchObject({ state: 'recorded', order_id: order.id, capture_state: 'none' })
      expect(fakeStripe.counters.captures).toBe(0)
      const resent = await send(envelope)
      expect(resent).toMatchObject({ status: 'applied', serverRefs: { orderId: order.id } })
      expect(await row(leg.clientPaymentId)).toMatchObject({ capture_state: 'captured' })
      expect(fakeStripe.counters.captures).toBe(1)
      expect(await capturesOf(leg.clientPaymentId)).toHaveLength(1)
    })

    it('refused order leaves hold; cancel releases', async () => {
      const leg = await tapped()
      const envelope = command({ payments: [card(leg)],
        lines: [{ clientLineId: randomUUID(), variantId: 'variant_missing', quantity: 1, unitPriceMinor: 1000 }] })
      expect(await send(envelope)).toMatchObject({ status: 'rejected', error: { code: 'unknown_variant' } })
      await nothingWritten(envelope, leg)
      expect(await cancel(leg)).toMatchObject({ ok: true, state: 'cancelled' })
      expect(fakeStripe.intent(leg.pi).status).toBe('canceled')
    })

    it('cancelled leg refused payment_not_authorized', async () => {
      const leg = await tapped()
      expect(await cancel(leg)).toMatchObject({ ok: true, state: 'cancelled' })
      const envelope = command({ payments: [card(leg)] })
      expect(await send(envelope)).toEqual({ id: envelope.id, status: 'rejected', error: { code: 'payment_not_authorized',
        message: expect.any(String), data: { clientPaymentId: leg.clientPaymentId, state: 'cancelled' } } })
      expect(await liveOrders(envelope.payload.clientOrderId)).toHaveLength(0)
      // The authorization expired at Stripe while the row still says authorized: the PaymentIntent check refuses it.
      const expired = await tapped()
      fakeStripe.setIntentStatus(expired.pi, 'canceled')
      const late = command({ payments: [card(expired)] })
      expect(await send(late)).toMatchObject({ status: 'rejected', error: { code: 'payment_not_authorized',
        data: { clientPaymentId: expired.clientPaymentId, state: 'canceled' } } })
      expect(await liveOrders(late.payload.clientOrderId)).toHaveLength(0)
    })

    it('cancel racing order.create never leaves a paid order without a hold', async () => {
      // order.create is paused inside its leg lock, between its PaymentIntent read and the capture (ADR 0027 A1).
      const leg = await tapped()
      const read = fakeStripe.holdNextIntentRead(leg.pi)
      const ordering = send(command({ payments: [card(leg)] }))
      await read.reached
      expect(await cancel(leg)).toMatchObject({ ok: false, code: 'store_unavailable', retryable: true })
      expect(fakeStripe.intent(leg.pi).status).toBe('requires_capture')
      expect(fakeStripe.counters).toMatchObject({ intentCancels: 0, cancelActionCalls: 0, captures: 0 })
      expect(await row(leg.clientPaymentId)).toMatchObject({ state: 'authorized', order_id: null })
      read.release()
      expect((await ordering).status).toBe('applied')
      expect(await cancel(leg)).toMatchObject({ ok: false, code: 'payment_recorded' })
      expect(fakeStripe.intent(leg.pi).status).toBe('succeeded')
      expect(fakeStripe.counters).toMatchObject({ captures: 1, intentCancels: 0 })
      expect(await capturesOf(leg.clientPaymentId)).toHaveLength(1)
      // Both orders, run one after the other.
      const first = await tapped()
      expect((await send(command({ payments: [card(first)] }))).status).toBe('applied')
      expect(await cancel(first)).toMatchObject({ ok: false, code: 'payment_recorded' })
      expect(fakeStripe.intent(first.pi).status).toBe('succeeded')
      const second = await tapped()
      expect(await cancel(second)).toMatchObject({ ok: true, state: 'cancelled' })
      const late = command({ payments: [card(second)] })
      expect(await send(late)).toMatchObject({ status: 'rejected', error: { code: 'payment_not_authorized',
        data: { clientPaymentId: second.clientPaymentId, state: 'cancelled' } } })
      expect(fakeStripe.intent(second.pi).status).toBe('canceled')
    })

    it('failed order write keeps the hold', async () => {
      const leg = await tapped()
      jest.spyOn(container.resolve(Modules.FULFILLMENT), 'createFulfillment').mockRejectedValueOnce(new Error('fulfilment down'))
      const envelope = command({ payments: [card(leg)] })
      expect((await post(envelope)).status).toBe(503)
      await nothingWritten(envelope, leg)
      expect(await paymentsOf((await row(leg.clientPaymentId)).payment_session_id)).toHaveLength(1)
      const result = await send(envelope)
      expect(result.status).toBe('applied')
      expect(await row(leg.clientPaymentId)).toMatchObject({ state: 'recorded', capture_state: 'captured' })
      expect(fakeStripe.counters).toMatchObject({ captures: 1, intentCancels: 0 })
    })

    it('session already authorized by webhook: no second authorize', async () => {
      const leg = await tapped()
      const sessionId = (await row(leg.clientPaymentId)).payment_session_id
      await container.resolve(Modules.PAYMENT).authorizePaymentSession(sessionId, {})
      const authorizeSpy = jest.spyOn(container.resolve(Modules.PAYMENT), 'authorizePaymentSession')
      expect((await send(command({ payments: [card(leg)] }))).status).toBe('applied')
      expect(authorizeSpy).not.toHaveBeenCalled()
      expect(await paymentsOf(sessionId)).toHaveLength(1)
      expect(fakeStripe.counters).toMatchObject({ captures: 1, intentCancels: 0 })
    })

    it('late succeeded webhook records no second capture', async () => {
      const leg = await tapped()
      expect((await send(command({ payments: [card(leg)] }))).status).toBe('applied')
      const sessionId = (await row(leg.clientPaymentId)).payment_session_id
      await processPaymentWorkflow(container).run({ input: { action: 'captured', data: { session_id: sessionId, amount: 10 } } })
      expect(await capturesOf(leg.clientPaymentId)).toHaveLength(1)
      expect(fakeStripe.counters.captures).toBe(1)
    })

    it('busy leg lock: order.create in progress, nothing written', async () => {
      const leg = await tapped()
      const envelope = command({ payments: [card(leg)] })
      const response = await withTerminalLegLocks(container, [leg.clientPaymentId], () => post(envelope)) as Awaited<ReturnType<typeof post>>
      expect(response.status).toBe(409)
      expect(response.data).toEqual({ code: 'in_progress', id: envelope.id })
      await nothingWritten(envelope, leg)
      expect((await send(envelope)).status).toBe('applied')
    })

    it('Stripe down at plan check: transient', async () => {
      const leg = await tapped()
      fakeStripe.failNext(`/v1/payment_intents/${leg.pi}`, 'network')
      const envelope = command({ payments: [card(leg)] })
      const response = await post(envelope)
      expect(response.status).toBe(503)
      expect(response.data).toMatchObject({ code: 'transient', id: envelope.id })
      await nothingWritten(envelope, leg)
    })

    describe('sweeper', () => {
      const MINUTE = 60 * 1000
      const age = (leg: Leg, ms: number) => pg()('tally_terminal_payment').where({ client_payment_id: leg.clientPaymentId })
        .update({ created_at: new Date(Date.now() - ms) })
      /** A leg sent to `readerId` and never tapped: the row is pending and the reader shows its PaymentIntent. */
      async function collected(readerId: string): Promise<Leg> {
        const clientPaymentId = randomUUID()
        const answer = await terminalAnswer('collect', { clientPaymentId, amountMinor: 1000, currency: 'eur', readerId })
        expect(answer).toMatchObject({ ok: true, state: 'pending' })
        return { clientPaymentId, pi: answer.paymentIntentId }
      }
      async function uncertain(): Promise<Leg> {
        const leg = await tapped()
        fakeStripe.failNextCapture({ kind: 'network' })
        const result = await send(command({ payments: [card(leg)] }))
        expect(result.warnings).toEqual([{ code: 'payment_capture_uncertain', clientPaymentId: leg.clientPaymentId, paymentIntentId: leg.pi }])
        expect(await row(leg.clientPaymentId)).toMatchObject({ state: 'recorded', capture_state: 'uncertain' })
        return leg
      }
      async function crashedBeforeCapture(): Promise<Leg> {
        const legs = require('../../.medusa/server/src/workflows/tally-order-create/terminal-legs') as typeof import('../../src/workflows/tally-order-create/terminal-legs')
        jest.spyOn(legs, 'captureTerminalLegs').mockRejectedValueOnce(new Error('crash before capture'))
        const leg = await tapped()
        expect((await post(command({ payments: [card(leg)] }))).status).toBe(503)
        expect(await row(leg.clientPaymentId)).toMatchObject({ state: 'recorded', capture_state: 'none' })
        return leg
      }
      const sweep = () => tallyTerminalSweep(container)

      it('capture timeout: uncertain, then swept to captured once', async () => {
        const leg = await uncertain()
        expect(fakeStripe.counters.captures).toBe(0)
        await sweep()
        const record = await row(leg.clientPaymentId)
        expect(record).toMatchObject({ state: 'recorded', capture_state: 'captured' })
        expect(fakeStripe.intent(leg.pi)).toMatchObject({ status: 'succeeded', amount_received: 1000 })
        expect(await paymentStatus(record.order_id)).toBe('captured')
        await sweep()
        expect(fakeStripe.counters).toMatchObject({ captures: 1, intentCancels: 0 })
        expect(await capturesOf(leg.clientPaymentId)).toHaveLength(1)
      })

      it('crash before capture: swept to captured once', async () => {
        const leg = await crashedBeforeCapture()
        expect(fakeStripe.counters.captures).toBe(0)
        await sweep()
        await sweep()
        expect(await row(leg.clientPaymentId)).toMatchObject({ state: 'recorded', capture_state: 'captured' })
        expect(fakeStripe.counters).toMatchObject({ captures: 1, intentCancels: 0 })
        expect(await capturesOf(leg.clientPaymentId)).toHaveLength(1)
      })

      it('processing capture swept to captured once', async () => {
        const leg = await tapped()
        fakeStripe.failNextCapture({ kind: 'refused', intentStatus: 'processing' })
        expect((await send(command({ payments: [card(leg)] }))).warnings)
          .toEqual([{ code: 'payment_capture_uncertain', clientPaymentId: leg.clientPaymentId, paymentIntentId: leg.pi }])
        // Stripe finishes the capture it was processing.
        fakeStripe.setIntentStatus(leg.pi, 'succeeded')
        await sweep()
        const record = await row(leg.clientPaymentId)
        expect(record).toMatchObject({ state: 'recorded', capture_state: 'captured' })
        expect(await paymentStatus(record.order_id)).toBe('captured')
        expect(await capturesOf(leg.clientPaymentId)).toHaveLength(1)
        expect(fakeStripe.counters).toMatchObject({ captures: 0, intentCancels: 0 })
        const before = fakeStripe.counters
        await sweep()
        expect(await row(leg.clientPaymentId)).toEqual(record)
        expect(await capturesOf(leg.clientPaymentId)).toHaveLength(1)
        expect(fakeStripe.counters).toEqual(before)
        expect(fakeStripe.intent(leg.pi).status).toBe('succeeded')
      })

      it('sweeper lists only rows it may act on', async () => {
        const captured = await tapped()
        expect((await send(command({ payments: [card(captured)] }))).status).toBe('applied')
        const failed = await tapped()
        fakeStripe.failNextCapture({ kind: 'refused', intentStatus: 'canceled' })
        expect((await send(command({ payments: [card(failed)] }))).warnings).toMatchObject([{ code: 'payment_capture_failed' }])
        expect(await row(captured.clientPaymentId)).toMatchObject({ state: 'recorded', capture_state: 'captured' })
        expect(await row(failed.clientPaymentId)).toMatchObject({ state: 'recorded', capture_state: 'failed' })
        const open = await tapped()
        fakeStripe.failNextCapture({ kind: 'refused', intentStatus: 'requires_payment_method' })
        fakeStripe.failNextIntentCancel()
        expect((await send(command({ payments: [card(open)] }))).warnings).toMatchObject([{ holdReleased: false }])
        const pending = await uncertain()
        const list = jest.spyOn(container.resolve<TallyTerminalModuleService>(TALLY_TERMINAL_MODULE), 'listTallyTerminalPayments')
        await sweep()
        expect(list).toHaveBeenCalled()
        const listed = (await Promise.all(list.mock.results.map(result => result.value))).flat()
        expect(listed.filter(record => record.capture_state === 'captured' || (record.capture_state === 'failed' && record.hold_released))).toEqual([])
        expect(listed).toContainEqual(expect.objectContaining({ client_payment_id: open.clientPaymentId, capture_state: 'failed' }))
        expect(listed).toContainEqual(expect.objectContaining({ client_payment_id: pending.clientPaymentId, state: 'recorded', capture_state: 'uncertain' }))
      })

      it('stale authorized row cancelled', async () => {
        const stale = await tapped()
        const fresh = await tapped()
        await age(stale, 36 * 60 * MINUTE + MINUTE)
        await age(fresh, 36 * 60 * MINUTE - MINUTE)
        await sweep()
        expect(fakeStripe.counters).toMatchObject({ cancelActionCalls: 0, intentCancels: 1, captures: 0 })
        expect(fakeStripe.intent(stale.pi).status).toBe('canceled')
        expect(await row(stale.clientPaymentId)).toMatchObject({ state: 'cancelled', order_id: null })
        expect(fakeStripe.intent(fresh.pi).status).toBe('requires_capture')
        expect(await row(fresh.clientPaymentId)).toMatchObject({ state: 'authorized', order_id: null })
      })

      it('stale pending row released', async () => {
        const stale = await collected('tmr_A')
        const fresh = await collected('tmr_B')
        await age(stale, 15 * MINUTE + 1000)
        await age(fresh, 15 * MINUTE - 1000)
        await sweep()
        expect(fakeStripe.counters).toMatchObject({ cancelActionCalls: 1, intentCancels: 1 })
        expect(fakeStripe.reader('tmr_A').action).toBeNull()
        expect(fakeStripe.intent(stale.pi).status).toBe('canceled')
        expect(await row(stale.clientPaymentId)).toMatchObject({ state: 'cancelled' })
        expect(fakeStripe.reader('tmr_B').action).toMatchObject({ status: 'in_progress', process_payment_intent: { payment_intent: fresh.pi } })
        expect(fakeStripe.intent(fresh.pi).status).toBe('requires_payment_method')
        expect(await row(fresh.clientPaymentId)).toMatchObject({ state: 'pending' })
      })

      it('sweeper never cancels a recorded row', async () => {
        const captured = await tapped()
        expect((await send(command({ payments: [card(captured)] }))).status).toBe('applied')
        const failed = await tapped()
        fakeStripe.failNextCapture({ kind: 'refused', intentStatus: 'requires_payment_method' })
        expect((await send(command({ payments: [card(failed)] }))).warnings).toMatchObject([{ code: 'payment_capture_failed', holdReleased: true }])
        const none = await crashedBeforeCapture()
        for (const leg of [captured, failed, none]) await age(leg, 40 * 24 * 60 * MINUTE)
        const before = fakeStripe.counters
        await sweep()
        expect(fakeStripe.counters).toMatchObject({ captures: before.captures + 1, intentCancels: before.intentCancels, cancelActionCalls: 0 })
        expect(await row(captured.clientPaymentId)).toMatchObject({ state: 'recorded', capture_state: 'captured' })
        expect(fakeStripe.intent(captured.pi).status).toBe('succeeded')
        expect(await row(failed.clientPaymentId)).toMatchObject({ state: 'recorded', capture_state: 'failed' })
        expect(fakeStripe.intent(failed.pi).status).toBe('canceled')
        expect(await row(none.clientPaymentId)).toMatchObject({ state: 'recorded', capture_state: 'captured' })
        expect(fakeStripe.intent(none.pi).status).toBe('succeeded')
        expect(await capturesOf(none.clientPaymentId)).toHaveLength(1)
      })

      it('sweeper skips a busy leg', async () => {
        const busy = await uncertain()
        const stale = await tapped()
        await age(stale, 36 * 60 * MINUTE + MINUTE)
        await withTerminalLegLocks(container, [busy.clientPaymentId], () => sweep())
        expect(await row(busy.clientPaymentId)).toMatchObject({ state: 'recorded', capture_state: 'uncertain' })
        expect(fakeStripe.intent(busy.pi).status).toBe('requires_capture')
        expect(fakeStripe.counters.captures).toBe(0)
        expect(await row(stale.clientPaymentId)).toMatchObject({ state: 'cancelled' })
        expect(fakeStripe.intent(stale.pi).status).toBe('canceled')
        // The cancel side: a busy stale leg is skipped too, and the free uncertain leg is captured.
        const held = await tapped()
        await age(held, 36 * 60 * MINUTE + MINUTE)
        await withTerminalLegLocks(container, [held.clientPaymentId], () => sweep())
        expect(await row(held.clientPaymentId)).toMatchObject({ state: 'authorized' })
        expect(fakeStripe.intent(held.pi).status).toBe('requires_capture')
        expect(await row(busy.clientPaymentId)).toMatchObject({ capture_state: 'captured' })
      })

      it('sweeper survives Stripe down', async () => {
        const leg = await uncertain()
        const pending = await collected('tmr_B')
        const authorized = await tapped()
        await age(pending, 15 * MINUTE + 1000)
        await age(authorized, 36 * 60 * MINUTE + MINUTE)
        fakeStripe.failNextCapture({ kind: 'network' })
        const fetch = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'))
        await expect(sweep()).resolves.toBeUndefined()
        expect(fetch).toHaveBeenCalled()
        fetch.mockRestore()
        expect(await row(leg.clientPaymentId)).toMatchObject({ state: 'recorded', capture_state: 'uncertain' })
        expect(await row(pending.clientPaymentId)).toMatchObject({ state: 'pending' })
        expect(await row(authorized.clientPaymentId)).toMatchObject({ state: 'authorized' })
        expect(fakeStripe.counters).toMatchObject({ captures: 0, intentCancels: 0, cancelActionCalls: 0 })
        expect(fakeStripe.intent(leg.pi).status).toBe('requires_capture')
        expect(fakeStripe.intent(pending.pi).status).toBe('requires_payment_method')
        expect(fakeStripe.intent(authorized.pi).status).toBe('requires_capture')
      })
    })
  },
})
