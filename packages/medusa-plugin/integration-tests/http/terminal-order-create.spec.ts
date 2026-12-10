import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils'
import { createRegionsWorkflow, processPaymentWorkflow } from '@medusajs/medusa/core-flows'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import type { CommandEnvelope, OrderCreatePayload, OrderCreatePayment } from '@tallyui/core' with { 'resolution-mode': 'import' }
import { withTerminalLegLocks } from '../../src/modules/tally-terminal/leg-lock'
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
      expect(await row(leg.clientPaymentId)).toMatchObject({ state: 'recorded', capture_state: 'failed' })
      expect(await paymentStatus(result.serverRefs.orderId)).not.toBe('captured')
      expect(await capturesOf(leg.clientPaymentId)).toHaveLength(0)
      expect(fakeStripe.intent(leg.pi).status).toBe('canceled')
    })

    it('cancel also fails: holdReleased false', async () => {
      const leg = await tapped()
      fakeStripe.failNextCapture({ kind: 'refused', intentStatus: 'processing' })
      const result = await send(command({ payments: [card(leg)] }))
      expect(result.status).toBe('applied')
      expect(result.warnings).toEqual([{ code: 'payment_capture_failed', clientPaymentId: leg.clientPaymentId,
        paymentIntentId: leg.pi, holdReleased: false }])
      expect(await row(leg.clientPaymentId)).toMatchObject({ state: 'recorded', capture_state: 'failed' })
      expect(fakeStripe.intent(leg.pi).status).toBe('processing')
      expect(fakeStripe.counters.intentCancels).toBe(0)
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
      // The cancel retries a busy lock answer as the till does.
      const cancelSettled = async (leg: Leg) => {
        for (;;) {
          const answer = await cancel(leg)
          if (answer.code !== 'store_unavailable') return answer
        }
      }
      const leg = await tapped()
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      let holding!: Promise<void>
      await new Promise<void>(held => { holding = withTerminalLegLocks(container, [leg.clientPaymentId], async () => { held(); await gate }) })
      const envelope = command({ payments: [card(leg)] })
      const ordering = send(envelope)
      const cancelling = cancelSettled(leg)
      await new Promise(resolve => setTimeout(resolve, 300))
      release()
      await holding
      const [order, cancelled] = await Promise.all([ordering, cancelling])
      if (order.status === 'applied') {
        expect(cancelled).toMatchObject({ ok: false, code: 'payment_recorded' })
        expect(fakeStripe.intent(leg.pi).status).toBe('succeeded')
      } else {
        expect(order).toMatchObject({ status: 'rejected', error: { code: 'payment_not_authorized' } })
        expect(cancelled).toMatchObject({ ok: true, state: 'cancelled' })
        expect(fakeStripe.intent(leg.pi).status).toBe('canceled')
        expect(await liveOrders(envelope.payload.clientOrderId)).toHaveLength(0)
      }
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
  },
})
