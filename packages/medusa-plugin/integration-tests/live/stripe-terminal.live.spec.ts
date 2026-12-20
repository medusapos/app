import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, Modules, PaymentWebhookEvents } from '@medusajs/framework/utils'
import { updateRegionsWorkflow, updateStoresWorkflow } from '@medusajs/medusa/core-flows'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import { stripeTerminal, StripeTerminalError } from '../../src/modules/tally-terminal/stripe-terminal'
import { seed } from '../http/seed'
import { LIVE_ENV, requireTestKey, stripeApi } from './stripe-account'

jest.setTimeout(600_000)
const key = requireTestKey(), stripe = stripeApi(key), terminal = stripeTerminal(key), readerId = process.env[LIVE_ENV.READER]!
const openedAt = '2026-01-01T08:00:00.000Z'

async function until<T>(label: string, fn: () => T | undefined | Promise<T | undefined>, timeoutMs: number, intervalMs = 1000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await fn()
    if (value !== undefined) return value
    await sleep(intervalMs)
  }
  throw new Error(`timed out waiting for ${label}`)
}

medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app-live'),
  testSuite: ({ api, getContainer }) => {
    let container: MedusaContainer, data: Awaited<ReturnType<typeof seed>>, headers: Record<string, string>
    let listener: ChildProcessWithoutNullStreams, emits: jest.SpyInstance
    const listenLog: string[] = []
    beforeAll(async () => {
      container = getContainer()
      data = await seed(container)
      const query = container.resolve(ContainerRegistrationKeys.QUERY)
      const { data: [store] } = await query.graph({ entity: 'store', fields: ['id'] })
      await updateStoresWorkflow(container).run({ input: { selector: { id: store.id }, update: {
        supported_currencies: [{ currency_code: 'usd', is_default: true }, { currency_code: 'eur' }],
      } } })
      await updateRegionsWorkflow(container).run({ input: { selector: { id: data.regionId }, update: { currency_code: 'usd' } } })
      const email = `live-${randomUUID()}@example.com`, password = 'integration-test-password'
      const user = await container.resolve(Modules.USER).createUsers({ email })
      const auth = container.resolve(Modules.AUTH)
      const { authIdentity, error } = await auth.register('emailpass', { body: { email, password } })
      expect(error).toBeUndefined()
      await auth.updateAuthIdentities({ id: authIdentity!.id, app_metadata: { user_id: user.id } })
      const login = await api.post('/auth/user/emailpass', { email, password })
      expect(login.status).toBe(200)
      headers = { Authorization: `Bearer ${login.data.token}`, 'X-Tally-Protocol': '1' }
      const bus = container.resolve(Modules.EVENT_BUS)
      emits = jest.spyOn(bus, 'emit')
      listener = spawn('stripe', ['listen', '--forward-to', `${api.defaults.baseURL}/hooks/payment/stripe_terminal`, '--events',
        'payment_intent.created,payment_intent.amount_capturable_updated,payment_intent.succeeded,payment_intent.canceled,payment_intent.payment_failed',
        '--skip-update'], { env: { ...process.env, STRIPE_API_KEY: key } })
      for (const input of [listener.stdout, listener.stderr]) {
        createInterface({ input }).on('line', line => listenLog.push(line.replaceAll(key, '[redacted]').replace(/whsec_[A-Za-z0-9]+/g, '[redacted]')))
      }
      await until('stripe listen Ready!', () => listenLog.find(line => line.includes('Ready!')), 60_000)
        .catch(error => { throw new Error(`${error.message}\n${listenLog.slice(-20).join('\n')}`) })
    })
    afterAll(async () => {
      if (listener?.pid && listener.exitCode === null && listener.signalCode === null) {
        const exited = once(listener, 'exit')
        listener.kill('SIGTERM')
        await exited
      }
    })

    const db = () => container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    const row = (clientPaymentId: string) => db()('tally_terminal_payment').where({ client_payment_id: clientPaymentId }).first()
    const pi = async (id: string) => (await stripe('GET', `/v1/payment_intents/${id}`)).body
    async function forwardedEvent(type: string, piId: string) {
      const event = await until(`Stripe ${type} for ${piId}`, async () => {
        const { status, body } = await stripe('GET', '/v1/events', { type, limit: '50' })
        expect(status).toBe(200)
        return body.data.find((item: any) => item.data.object.id === piId)
      }, 60_000)
      return until(`delivery of ${event.id}`, () => {
        for (const line of listenLog) {
          const match = /<--\s+\[(\d{3})\]\s+POST\s+\S+\s+\[(evt_[A-Za-z0-9]+)\]/.exec(line)
          if (match?.[2] === event.id) return Number(match![1])
        }
      }, 60_000)
    }
    const webhookMessagesFor = (piId: string) => emits.mock.calls.flatMap(([messages]) => Array.isArray(messages) ? messages : [messages])
      .filter(message => message.name === PaymentWebhookEvents.WebhookReceived && message.data.payload.data.data.object.id === piId)

    async function tap(cardNumber: string) {
      const clientPaymentId = randomUUID()
      const { data: collect } = await api.post('/tally/v1/terminal/collect', { clientPaymentId, amountMinor: 1000, currency: 'usd', readerId }, { headers })
      expect(collect).toMatchObject({ ok: true, state: 'pending' })
      await terminal.presentPaymentMethod(readerId, cardNumber)
      const query = new URLSearchParams({ clientPaymentId, paymentIntentId: collect.paymentIntentId })
      const answer = await until(`terminal status for ${clientPaymentId}`, async () => {
        const { data: status } = await api.get(`/tally/v1/terminal/status?${query}`, { headers })
        return status.state !== 'pending' ? status : undefined
      }, 30_000)
      return { clientPaymentId, pi: collect.paymentIntentId as string, answer }
    }
    type Leg = Awaited<ReturnType<typeof tap>>
    const command = (type: string, payload: Record<string, unknown>, version = 1) => ({ id: randomUUID(), type, version, payload, createdAt: openedAt, deviceId: 'test-live', attempt: 1 })
    const result = async (item: ReturnType<typeof command>) => (await api.post('/tally/v1/commands', { commands: [item] }, { headers })).data.results[0]
    const sessionId = randomUUID(), registerId = randomUUID()
    async function orderCreate(leg: Leg) {
      expect(await result(command('register.session.open', { sessionId, registerId, openedAt, countedFloatMinor: 100 }))).toMatchObject({ status: 'applied' })
      const clientLineId = randomUUID(), subtotalMinor = 840, taxMinor = 160, totalMinor = 1000
      return result(command('order.create', { clientOrderId: randomUUID(), createdAt: openedAt, currency: 'USD', pricesIncludeTax: true, sessionId,
        lines: [{ clientLineId, variantId: data.variantA, quantity: 1, unitPriceMinor: 1000 }], subtotalMinor, taxMinor, totalMinor,
        payments: [{ clientPaymentId: leg.clientPaymentId, method: 'external', amountMinor: 1000, reference: leg.pi }],
        display: { currency: 'USD', exponent: 2, taxInclusive: true, subtotalMinor: 1000, discountMinor: 0, taxMinor, totalMinor, orderDiscountMinor: 0,
          lines: [{ clientLineId, amountMinor: 1000, discounts: [] }] }, taxByRate: [{ ratePpm: 190000, code: 'VAT', netMinor: subtotalMinor, taxMinor, grossMinor: totalMinor }] }, 3))
    }
    async function sale(leg: Leg) {
      const created = await orderCreate(leg)
      expect(created).toMatchObject({ status: 'applied', serverRefs: { totalMinor: 1000 } })
      const orderId: string = created.serverRefs.orderId
      const { data: [order] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'order', filters: { id: orderId },
        fields: ['items.id', 'payment_collections.payments.id', 'payment_collections.payments.provider_id'] })
      const payments = order.payment_collections!.flatMap(collection => collection!.payments!)
      expect(payments).toMatchObject([{ provider_id: 'pp_stripe_terminal' }])
      return { orderId, lineId: order.items![0]!.id, cardPaymentId: payments[0]!.id, ids: payments.map(part => part!.id) }
    }
    type Sale = Awaited<ReturnType<typeof sale>>
    const refund = (sale: Sale, quantity: number, totalMinor: number) => result(command('order.refund', { clientRefundId: randomUUID(), orderId: sale.orderId,
      sessionId, registerId, lines: [{ orderLineId: sale.lineId, quantity, restock: true }], shippingMinor: 0, adjustmentMinor: 0, totalMinor,
      destination: 'original_method', reason: 'Wrong size', createdAt: openedAt }))
    const amounts = async (sale: Sale) => (await db()('refund').whereIn('payment_id', sale.ids).whereNull('deleted_at').select('payment_id', 'amount'))
      .map(part => [part.payment_id, Number(part.amount)])
    const applied = { status: 'applied', refund: { totalMinor: 1000, byMethod: { external: 1000 } } }
    async function refunds(id: string) {
      const { status, body } = await stripe('GET', '/v1/refunds', { payment_intent: id })
      expect(status).toBe(200)
      return body.data
    }

    it("L1 approve: one terminal payment captured; the till PI's webhook is dropped with no payment side effect", async () => {
      const leg = await tap('4242424242424242')
      expect(leg.answer).toMatchObject({ ok: true, state: 'authorized' })
      expect(await forwardedEvent('payment_intent.amount_capturable_updated', leg.pi)).toBe(200)
      await sleep(7000)
      const session = (await row(leg.clientPaymentId)).payment_session_id
      expect(await db()('payment').where({ payment_session_id: session })).toHaveLength(0)
      expect(await db()('payment_session').where({ id: session }).first()).toMatchObject({ authorized_at: null })
      expect(webhookMessagesFor(leg.pi)).toHaveLength(0)
      const { cardPaymentId } = await sale(leg)
      expect(await pi(leg.pi)).toMatchObject({ status: 'succeeded', amount_received: 1000 })
      const captures = await db()('capture').where({ payment_id: cardPaymentId }).whereNull('deleted_at').select('amount')
      expect(captures.reduce((sum, part) => sum + Number(part.amount), 0)).toBe(10)
      expect(await row(leg.clientPaymentId)).toMatchObject({ state: 'recorded', capture_state: 'captured' })
      const processAgain = terminal.processPaymentIntent(readerId, leg.pi)
      await expect(processAgain).rejects.toBeInstanceOf(StripeTerminalError)
      await expect(processAgain).rejects.toMatchObject({ code: 'intent_invalid_state' })
    })

    it('L10 approve then cancel: PI cancelled, order.create refused payment_not_authorized', async () => {
      const leg = await tap('4242424242424242')
      expect(leg.answer).toMatchObject({ ok: true, state: 'authorized' })
      const { data: answer } = await api.post('/tally/v1/terminal/cancel', { clientPaymentId: leg.clientPaymentId, paymentIntentId: leg.pi }, { headers })
      expect(answer).toMatchObject({ ok: true, state: 'cancelled' })
      expect((await pi(leg.pi)).status).toBe('canceled')
      expect(await orderCreate(leg)).toMatchObject({ status: 'rejected', error: { code: 'payment_not_authorized', data: { clientPaymentId: leg.clientPaymentId, state: 'cancelled' } } })
      expect(await stripe('POST', `/v1/payment_intents/${leg.pi}/capture`)).toMatchObject({ status: 400, body: { error: { code: 'payment_intent_unexpected_state' } } })
    })

    it('L17 insufficient funds: declined, PI cancelled', async () => {
      const leg = await tap('4000000000009995')
      expect(leg.answer).toMatchObject({ ok: true, state: 'declined', failureReason: 'insufficient_funds' })
      await until('declined PI cancellation', async () => (await pi(leg.pi)).status === 'canceled' ? true : undefined, 30_000)
    })

    it('L20 refund: one Stripe refund for the total', async () => {
      const leg = await tap('4242424242424242'), sold = await sale(leg)
      expect(await refund(sold, 1, 1000)).toMatchObject(applied)
      expect(await amounts(sold)).toEqual([[sold.cardPaymentId, 10]])
      const observed = await until('one succeeded Stripe refund', async () => {
        const rows = await refunds(leg.pi)
        return rows.length === 1 && rows[0].status === 'succeeded' ? rows : undefined
      }, 60_000)
      expect(observed).toMatchObject([{ amount: 1000, status: 'succeeded' }])
    })

    it('L23 refund_fail: Stripe fails the refund later, Medusa still shows it refunded (gap #1108)', async () => {
      const leg = await tap('4000000000005126'), sold = await sale(leg)
      expect(await refund(sold, 1, 1000)).toMatchObject(applied)
      let seen: any[] = []
      const failed = await until('failed Stripe refund', async () => {
        seen = await refunds(leg.pi)
        return seen.find(refund => refund.status === 'failed')
      }, 300_000).catch(() => {
        const list = seen.map(refund => `${refund.id} ${refund.status} ${refund.failure_reason ?? '-'} ${refund.amount}`).join(', ')
        throw new Error(`timed out waiting for failed Stripe refund; refunds seen: ${list || 'none'}`)
      })
      expect(failed).toMatchObject({ status: 'failed', failure_reason: 'expired_or_canceled_card', amount: 1000 })
      // ADR 0027 R4 gap: Medusa maps no charge.refund.updated status failed; medusapos/app#1108 detects it.
      expect(await amounts(sold)).toEqual([[sold.cardPaymentId, 10]])
    })

    it('L24 a refund Stripe paid and Medusa lost is adopted once, proven by the real event key', async () => {
      const leg = await tap('4242424242424242'), sold = await sale(leg)
      const item = command('order.refund', { clientRefundId: randomUUID(), orderId: sold.orderId, sessionId, registerId,
        lines: [{ orderLineId: sold.lineId, quantity: 1, restock: true }], shippingMinor: 0, adjustmentMinor: 0, totalMinor: 1000,
        destination: 'original_method', reason: 'Wrong size', createdAt: openedAt })
      const provider = container.resolve<any>(Modules.PAYMENT).paymentProviderService_
      const real = provider.refundPayment.bind(provider)
      let medusaRefundId: string | undefined
      const spy = jest.spyOn(provider, 'refundPayment').mockImplementationOnce(async (providerId, input: any) => {
        await real(providerId, input)
        medusaRefundId = input.context.idempotency_key
        throw new Error('Lost Stripe refund response')
      })
      try {
        const answer = await api.post('/tally/v1/commands', { commands: [item] }, { headers, validateStatus: () => true })
        expect(spy.mock.calls.length).toBe(1)
        expect(answer.data).toMatchObject({ code: 'needs_admin', reason: 'money_unconfirmed' })
      } finally {
        spy.mockRestore()
      }

      const payment = { payment_id: sold.cardPaymentId }
      expect((await db()('refund').where(payment)).length).toBe(0)
      const paid = await until('one succeeded Stripe refund', async () => {
        const rows = await refunds(leg.pi)
        return rows.length === 1 && rows[0].status === 'succeeded' ? rows[0] : undefined
      }, 60_000)
      expect(paid.amount).toBe(1000)
      const event = await until('Stripe refund.created', async () => {
        const { status, body } = await stripe('GET', '/v1/events', { type: 'refund.created', limit: '50' })
        expect(status).toBe(200)
        return body.data.find((item: any) => item.data.object.id === paid.id)
      }, 60_000)
      const eventKey = event.request?.idempotency_key
      expect(eventKey?.startsWith('ref_')).toBe(true)
      expect(eventKey === medusaRefundId).toBe(true)
      expect((await db()('refund').where({ id: eventKey })).length).toBe(0)

      const { adoptStripeRefund } = require('../../.medusa/server/src/workflows/tally-order-refund/adopt-stripe')
      const input = { commandId: item.id, stripeRefundId: paid.id, who: 'Live suite' }
      const log = jest.spyOn(container.resolve(ContainerRegistrationKeys.LOGGER), 'info').mockImplementation(() => undefined)
      try {
        expect(await adoptStripeRefund(container, input)).toMatchObject({ partial: false, amountMinor: 1000 })
        expect(await db()('tally_command').where({ id: item.id }).first('status')).toEqual({ status: 'applied' })
        expect(await db()('tally_refund').where({ command_id: item.id }).first('status')).toEqual({ status: 'applied' })
        const rows = await db()('refund').where(payment)
        expect(rows.length).toBe(1)
        expect(rows[0].deleted_at).toBeNull()
        expect(Number(rows[0].amount)).toBe(10)
        expect(rows[0].metadata.stripe_refund_id).toBe(paid.id)
        expect(rows[0].metadata.tally_adopted.idempotencyKey === eventKey).toBe(true)
        expect((await refunds(leg.pi)).map((row: any) => row.id)).toEqual([paid.id])
        await expect(adoptStripeRefund(container, input)).rejects.toThrow()
        const remaining = await db()('refund').where(payment).select('id', 'deleted_at')
        expect(remaining.length).toBe(1)
        expect(remaining[0].id === rows[0].id).toBe(true)
        expect(remaining[0].deleted_at).toBeNull()
        expect((await refunds(leg.pi)).map((row: any) => row.id)).toEqual([paid.id])
      } finally {
        log.mockRestore()
      }
    })

    it('R3 Stripe refuses automatic_payment_methods with payment_method_types; the fake matches', async () => {
      const { status, body } = await stripe('POST', '/v1/payment_intents', { amount: '1000', currency: 'usd', 'payment_method_types[]': 'card_present',
        capture_method: 'manual', 'automatic_payment_methods[enabled]': 'true' })
      console.log(`R3: Stripe answered ${status} ${body.error?.type} ${body.error?.code}: ${body.error?.message}`.replaceAll(key, '[redacted]'))
      expect(status).toBe(400)
      expect(body.error.code).toBeUndefined()
      expect(body.error.message).toBe('You cannot enable `automatic_payment_methods` and specify `payment_method_types`.')
    })

    it("webhook: a non-till PaymentIntent's event passes the guard to Medusa's bus", async () => {
      const { status, body } = await stripe('POST', '/v1/payment_intents', { amount: '500', currency: 'usd', 'payment_method_types[]': 'card',
        payment_method: 'pm_card_visa', confirm: 'true', 'metadata[medusapos_live_suite]': '1' })
      expect(status).toBe(200)
      expect(body.status).toBe('succeeded')
      expect(await forwardedEvent('payment_intent.succeeded', body.id)).toBe(200)
      await until('non-till webhook on the bus', () => webhookMessagesFor(body.id).length >= 1 ? true : undefined, 15_000)
    })
  },
})
