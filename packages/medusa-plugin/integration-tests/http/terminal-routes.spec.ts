import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils'
import { createRegionsWorkflow } from '@medusajs/medusa/core-flows'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import { LEG_LOCK_WAIT_MS } from '../../src/modules/tally-terminal/leg-lock'
import { fakeStripe, installFakeStripeFetch } from '../fake-stripe'

jest.setTimeout(180000)

// ADR 0027 section 7, the route-side rows: the collect/status/cancel routes against the in-medusa fake Stripe.
medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app'),
  testSuite: ({ api, getContainer }) => {
    let container: MedusaContainer
    let headers: Record<string, string>
    let restoreFetch: () => void

    beforeAll(async () => {
      restoreFetch = installFakeStripeFetch()
      container = getContainer()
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
      await createRegionsWorkflow(container).run({ input: { regions: [
        { name: 'Euro till', currency_code: 'eur' },
        { name: 'Yen till', currency_code: 'jpy' },
        { name: 'Dinar till', currency_code: 'kwd' },
      ] } })
    })
    afterAll(() => restoreFetch())

    beforeEach(() => {
      fakeStripe.reset()
      fakeStripe.addReader('tmr_A', { location: 'tml_test', label: 'Front counter' })
      fakeStripe.addReader('tmr_B', { location: 'tml_test' })
      // At the store's location but outside its readerIds.
      fakeStripe.addReader('tmr_C', { location: 'tml_test' })
    })

    const leg = (extra: Record<string, unknown> = {}) =>
      ({ clientPaymentId: randomUUID(), amountMinor: 1234, currency: 'eur', readerId: 'tmr_A', ...extra })
    const collect = async (body: Record<string, unknown>) => {
      const response = await api.post('/tally/v1/terminal/collect', body, { headers })
      expect(response.status).toBe(200)
      return response.data
    }
    const status = async (clientPaymentId: string, paymentIntentId: string) => {
      const query = new URLSearchParams({ clientPaymentId, paymentIntentId })
      const response = await api.get(`/tally/v1/terminal/status?${query}`, { headers })
      expect(response.status).toBe(200)
      return response.data
    }
    const find = async (clientPaymentId?: string) => {
      const response = await api.get('/tally/v1/terminal/find', { headers, params: { clientPaymentId } })
      expect(response.status).toBe(200)
      return response.data
    }
    const cancel = async (clientPaymentId: string, paymentIntentId: string) => {
      const response = await api.post('/tally/v1/terminal/cancel', { clientPaymentId, paymentIntentId }, { headers })
      expect(response.status).toBe(200)
      return response.data
    }
    const pg = () => container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    const row = (clientPaymentId: string) => pg()('tally_terminal_payment').where({ client_payment_id: clientPaymentId }).first()
    const paymentsOf = (sessionId: string) => pg()('payment').where({ payment_session_id: sessionId })
    const started = async (extra: Record<string, unknown> = {}) => {
      const body = leg(extra)
      const answer = await collect(body)
      expect(answer).toEqual({ ok: true, paymentIntentId: expect.stringMatching(/^pi_/), state: 'pending' })
      return { body, pi: answer.paymentIntentId as string }
    }

    it('JPY collect: PI amount equals amountMinor', async () => {
      const { body, pi } = await started({ currency: 'jpy', amountMinor: 1500 })
      expect(fakeStripe.intent(pi)).toMatchObject({ amount: 1500, currency: 'jpy', capture_method: 'manual',
        payment_method_types: ['card_present'], status: 'requires_payment_method' })
      expect(fakeStripe.intent(pi).metadata).toMatchObject({ tally_client_payment_id: body.clientPaymentId })
      expect(fakeStripe.reader('tmr_A').action?.process_payment_intent.payment_intent).toBe(pi)
      expect(await row(body.clientPaymentId)).toMatchObject({ amount_minor: '1500', currency_code: 'jpy', state: 'pending',
        payment_intent_id: pi, reader_id: 'tmr_A' })
      const eur = await started({ amountMinor: 1234, readerId: 'tmr_B' })
      expect(fakeStripe.intent(eur.pi).amount).toBe(1234)
    })

    it('KWD amount Stripe cannot take exactly is refused and the PI cancelled', async () => {
      // Stripe's getSmallestUnit rounds a 3-decimal currency up to a multiple of 10: 1.235 KWD becomes 1240.
      const body = leg({ currency: 'kwd', amountMinor: 1235 })
      const answer = await collect(body)
      expect(answer).toMatchObject({ ok: false, code: 'store_configuration', paymentIntentId: expect.stringMatching(/^pi_/) })
      expect(fakeStripe.intent(answer.paymentIntentId)).toMatchObject({ amount: 1240, status: 'canceled' })
      // intentCancels moves only through the SDK the payment module's provider calls; the reader never saw it.
      expect(fakeStripe.counters).toMatchObject({ paymentIntentsCreated: 1, intentCancels: 1, processCalls: 0 })
      const record = await row(body.clientPaymentId)
      expect(record.state).toBe('cancelled')
      expect(await container.resolve(Modules.PAYMENT).listPaymentSessions({ id: record.payment_session_id })).toHaveLength(0)
    })

    it('KWD amount on a multiple of 10 collects', async () => {
      const { pi } = await started({ currency: 'kwd', amountMinor: 1230 })
      expect(fakeStripe.intent(pi)).toMatchObject({ amount: 1230, currency: 'kwd', status: 'requires_payment_method' })
      expect(fakeStripe.counters).toMatchObject({ processCalls: 1, intentCancels: 0 })
    })

    it('a busy leg lock answers store_unavailable, retryable', async () => {
      const { body, pi } = await started()
      const knex = pg()
      const holder = await knex.client.acquireConnection()
      const key = "hashtext('tally_terminal'), hashtext($1)"
      try {
        await holder.query(`select pg_advisory_lock(${key})`, [body.clientPaymentId])
        const begun = Date.now()
        expect(await status(body.clientPaymentId, pi))
          .toEqual({ ok: false, code: 'store_unavailable', retryable: true, message: expect.any(String) })
        const waited = Date.now() - begun
        expect(waited).toBeGreaterThanOrEqual(LEG_LOCK_WAIT_MS)
        expect(waited).toBeLessThan(LEG_LOCK_WAIT_MS + 3000)
      } finally {
        await holder.query(`select pg_advisory_unlock(${key})`, [body.clientPaymentId])
        await knex.client.releaseConnection(holder)
      }
      expect(await status(body.clientPaymentId, pi)).toEqual({ ok: true, paymentIntentId: pi, state: 'pending' })
    })

    it('retry after a lost process response does not resend', async () => {
      fakeStripe.loseNextResponse('/process_payment_intent')
      const body = leg()
      const first = await collect(body)
      expect(first).toMatchObject({ ok: false, code: 'store_unavailable', retryable: true,
        paymentIntentId: expect.stringMatching(/^pi_/) })
      const pi = first.paymentIntentId as string
      // Stripe applied the call: the reader shows the PaymentIntent.
      expect(fakeStripe.reader('tmr_A').action?.process_payment_intent.payment_intent).toBe(pi)
      expect(await collect(body)).toEqual({ ok: true, paymentIntentId: pi, state: 'pending' })
      expect(fakeStripe.counters).toMatchObject({ paymentIntentsCreated: 1, processCalls: 1, intentCancels: 0 })
      expect(fakeStripe.intent(pi).status).toBe('requires_payment_method')
    })

    it('collect in a currency not sold is invalid_payload', async () => {
      const body = leg({ currency: 'usd' })
      expect(await collect(body)).toMatchObject({ ok: false, code: 'invalid_payload' })
      expect(await collect(leg({ clientPaymentId: 'not-a-uuid' }))).toMatchObject({ ok: false, code: 'invalid_payload' })
      expect(fakeStripe.counters.paymentIntentsCreated).toBe(0)
      expect(await row(body.clientPaymentId)).toBeUndefined()
    })

    it('cancel pending releases', async () => {
      const { body, pi } = await started()
      expect(await cancel(body.clientPaymentId, pi)).toEqual({ ok: true, paymentIntentId: pi, state: 'cancelled' })
      expect(fakeStripe.counters.cancelActionCalls).toBe(1)
      expect(fakeStripe.reader('tmr_A').action).toBeNull()
      expect(fakeStripe.intent(pi).status).toBe('canceled')
      const record = await row(body.clientPaymentId)
      expect(record.state).toBe('cancelled')
      expect(await paymentsOf(record.payment_session_id)).toHaveLength(0)
      expect(await status(body.clientPaymentId, pi)).toEqual({ ok: true, paymentIntentId: pi, state: 'cancelled' })
    })

    it('cancel authorized hold', async () => {
      const { body, pi } = await started()
      fakeStripe.present('tmr_A', '4242424242424242')
      expect(await status(body.clientPaymentId, pi)).toEqual({ ok: true, paymentIntentId: pi, state: 'authorized', amountMinor: 1234 })
      expect(await cancel(body.clientPaymentId, pi)).toEqual({ ok: true, paymentIntentId: pi, state: 'cancelled' })
      expect(fakeStripe.intent(pi)).toMatchObject({ status: 'canceled', amount_capturable: 0 })
      expect(fakeStripe.counters.cancelActionCalls).toBe(0)
      expect((await row(body.clientPaymentId)).state).toBe('cancelled')
    })

    it('cancel during authorization answers pending', async () => {
      const { body, pi } = await started()
      fakeStripe.setAuthorizing('tmr_A', true)
      expect(await cancel(body.clientPaymentId, pi)).toEqual({ ok: true, paymentIntentId: pi, state: 'pending' })
      expect(fakeStripe.intent(pi).status).toBe('requires_payment_method')
      expect((await row(body.clientPaymentId)).state).toBe('pending')
      fakeStripe.setAuthorizing('tmr_A', false)
      expect(await cancel(body.clientPaymentId, pi)).toEqual({ ok: true, paymentIntentId: pi, state: 'cancelled' })
      expect(fakeStripe.intent(pi).status).toBe('canceled')
    })

    it('cancel recorded leg refused', async () => {
      const { body, pi } = await started()
      fakeStripe.present('tmr_A', '4242424242424242')
      await pg()('tally_terminal_payment').where({ client_payment_id: body.clientPaymentId }).update({ state: 'recorded' })
      const before = fakeStripe.counters
      expect(await cancel(body.clientPaymentId, pi)).toEqual({ ok: false, code: 'payment_recorded', paymentIntentId: pi })
      expect(fakeStripe.counters).toEqual(before)
      expect(fakeStripe.intent(pi).status).toBe('requires_capture')
      expect(await status(body.clientPaymentId, pi)).toEqual({ ok: false, code: 'payment_recorded', paymentIntentId: pi })
      expect(await collect(body)).toEqual({ ok: false, code: 'payment_recorded', paymentIntentId: pi })
    })

    it('collect retry is idempotent: one PI', async () => {
      const { body, pi } = await started()
      expect(await collect(body)).toEqual({ ok: true, paymentIntentId: pi, state: 'pending' })
      expect(await collect({ ...body, paymentIntentId: pi })).toEqual({ ok: true, paymentIntentId: pi, state: 'pending' })
      fakeStripe.present('tmr_A', '4242424242424242')
      expect(await collect({ ...body, paymentIntentId: pi })).toEqual({ ok: true, paymentIntentId: pi, state: 'authorized', amountMinor: 1234 })
      expect(fakeStripe.counters).toMatchObject({ paymentIntentsCreated: 1, processCalls: 1 })
      expect(await pg()('tally_terminal_payment').where({ client_payment_id: body.clientPaymentId })).toHaveLength(1)
    })

    it.each([
      ['amount', { amountMinor: 1235 }],
      ['currency', { currency: 'jpy' }],
      ['reader', { readerId: 'tmr_B' }],
      ['PaymentIntent', { paymentIntentId: 'pi_someone_else' }],
    ])('reused id with another amount refused (%s)', async (_field, change) => {
      const { body, pi } = await started()
      expect(await collect({ ...body, ...change })).toEqual({ ok: false, code: 'client_payment_id_reused', paymentIntentId: pi,
        message: expect.any(String) })
      expect(fakeStripe.counters).toMatchObject({ paymentIntentsCreated: 1, processCalls: 1 })
      expect(fakeStripe.intent(pi).status).toBe('requires_payment_method')
    })

    it('decline cancels PI', async () => {
      const { body, pi } = await started()
      fakeStripe.present('tmr_A', '4000000000009995')
      const declined = { ok: true, paymentIntentId: pi, state: 'declined', failureReason: 'insufficient_funds' }
      expect(await status(body.clientPaymentId, pi)).toEqual(declined)
      expect(fakeStripe.intent(pi).status).toBe('canceled')
      expect((await row(body.clientPaymentId)).state).toBe('declined')
      expect(await status(body.clientPaymentId, pi)).toEqual(declined)
      expect(fakeStripe.counters.intentCancels).toBe(1)
    })

    it.each([
      ['reader_offline', () => fakeStripe.setReaderStatus('tmr_A', 'offline')],
      ['reader_busy', () => fakeStripe.setAuthorizing('tmr_A', true)],
      ['unknown_reader', () => fakeStripe.failNext('/process_payment_intent', 'resource_missing')],
    ])('no-hold reader refusals cancel the PI (%s)', async (code, arrange) => {
      arrange()
      const body = leg()
      const answer = await collect(body)
      expect(answer).toMatchObject({ ok: false, code, paymentIntentId: expect.stringMatching(/^pi_/) })
      expect(fakeStripe.intent(answer.paymentIntentId).status).toBe('canceled')
      const record = await row(body.clientPaymentId)
      expect(record.state).toBe('cancelled')
      expect(await paymentsOf(record.payment_session_id)).toHaveLength(0)
      expect(await status(body.clientPaymentId, answer.paymentIntentId))
        .toEqual({ ok: true, paymentIntentId: answer.paymentIntentId, state: 'cancelled' })
    })

    it('reader timeout is not a no-hold refusal', async () => {
      fakeStripe.failNext('/process_payment_intent', 'terminal_reader_timeout')
      const body = leg()
      const answer = await collect(body)
      expect(answer).toEqual({ ok: true, paymentIntentId: expect.stringMatching(/^pi_/), state: 'pending' })
      expect(fakeStripe.intent(answer.paymentIntentId).status).toBe('requires_payment_method')
      const record = await row(body.clientPaymentId)
      expect(record).toMatchObject({ state: 'pending', processed_at: expect.any(Date) })
      expect(await status(body.clientPaymentId, answer.paymentIntentId))
        .toEqual({ ok: true, paymentIntentId: answer.paymentIntentId, state: 'pending' })
      // The reader may hold the PaymentIntent, so a retry does not send it again.
      expect(await collect(body)).toEqual({ ok: true, paymentIntentId: answer.paymentIntentId, state: 'pending' })
      expect(fakeStripe.counters.processCalls).toBe(0)
    })

    it('reader outside readerIds refused', async () => {
      const body = leg({ readerId: 'tmr_C' })
      expect(await collect(body)).toMatchObject({ ok: false, code: 'unknown_reader' })
      expect((await collect(body)).paymentIntentId).toBeUndefined()
      expect(fakeStripe.counters.paymentIntentsCreated).toBe(0)
      expect(await row(body.clientPaymentId)).toBeUndefined()
    })

    it('status never authorizes the session', async () => {
      const { body, pi } = await started()
      fakeStripe.present('tmr_A', '4242424242424242')
      expect(await status(body.clientPaymentId, pi)).toEqual({ ok: true, paymentIntentId: pi, state: 'authorized', amountMinor: 1234 })
      const record = await row(body.clientPaymentId)
      expect(record.state).toBe('authorized')
      const [session] = await container.resolve(Modules.PAYMENT)
        .listPaymentSessions({ id: record.payment_session_id }, { relations: ['payment'] })
      expect(session.payment ?? null).toBeNull()
      expect(session.authorized_at ?? null).toBeNull()
      expect(await paymentsOf(record.payment_session_id)).toHaveLength(0)
      expect(fakeStripe.intent(pi).status).toBe('requires_capture')
    })

    it('Stripe down: retryable, row kept', async () => {
      fakeStripe.failNext('/process_payment_intent', 'network')
      const body = leg()
      const answer = await collect(body)
      expect(answer).toMatchObject({ ok: false, code: 'store_unavailable', retryable: true,
        paymentIntentId: expect.stringMatching(/^pi_/) })
      expect(fakeStripe.intent(answer.paymentIntentId).status).toBe('requires_payment_method')
      expect(await row(body.clientPaymentId)).toMatchObject({ state: 'pending', processed_at: null,
        payment_intent_id: answer.paymentIntentId })
      // The retry sends the same PaymentIntent to the reader once.
      expect(await collect({ ...body, paymentIntentId: answer.paymentIntentId }))
        .toEqual({ ok: true, paymentIntentId: answer.paymentIntentId, state: 'pending' })
      expect(fakeStripe.counters).toMatchObject({ paymentIntentsCreated: 1, processCalls: 1 })
    })

    it('find answers like status', async () => {
      const { body, pi } = await started()
      const pending = await find(body.clientPaymentId)
      expect(pending).toEqual({ ok: true, paymentIntentId: pi, state: 'pending' })
      expect(await status(body.clientPaymentId, pi)).toEqual(pending)
      fakeStripe.present('tmr_A', '4242424242424242')
      const authorized = await find(body.clientPaymentId)
      expect(authorized).toEqual({ ok: true, paymentIntentId: pi, state: 'authorized', amountMinor: 1234 })
      expect(await status(body.clientPaymentId, pi)).toEqual(authorized)
    })

    it('authorized answers carry the capturable amount', async () => {
      const { body, pi } = await started()
      fakeStripe.present('tmr_A', '4242424242424242')
      fakeStripe.partialAuthorize(pi, 1000)
      const expected = { ok: true, paymentIntentId: pi, state: 'authorized', amountMinor: 1000 }
      expect(await status(body.clientPaymentId, pi)).toEqual(expected)
      expect(await find(body.clientPaymentId)).toEqual(expected)
    })

    it('find: a leg the store never saw is unknown_payment', async () => {
      expect(await find(randomUUID())).toEqual({ ok: false, code: 'unknown_payment' })
    })

    it('find: a leg with no PaymentIntent is unknown_payment', async () => {
      const clientPaymentId = randomUUID()
      await pg()('tally_terminal_payment').insert({ id: `tterm_${randomUUID()}`, client_payment_id: clientPaymentId,
        amount_minor: 1234, currency_code: 'eur', reader_id: 'tmr_A', state: 'pending', capture_state: 'none' })
      const before = fakeStripe.counters
      expect(await find(clientPaymentId)).toEqual({ ok: false, code: 'unknown_payment' })
      expect(await row(clientPaymentId)).toMatchObject({ state: 'cancelled', closed_at: expect.any(Date) })
      expect(fakeStripe.counters).toEqual(before)
    })

    it('find closes an unseen leg before collect can call Stripe', async () => {
      const id = randomUUID()
      expect(await find(id)).toEqual({ ok: false, code: 'unknown_payment' })
      const closed = await row(id)
      expect(closed).toMatchObject({ state: 'cancelled', closed_at: expect.any(Date) })
      const before = fakeStripe.counters
      expect(await collect(leg({ clientPaymentId: id }))).toEqual({ ok: false, code: 'payment_cancelled', message: expect.any(String) })
      expect(fakeStripe.counters).toEqual(before)
      expect(await find(id)).toEqual({ ok: false, code: 'unknown_payment' })
      expect(await row(id)).toEqual(closed)
    })

    it('find cancels an unlinked session before closing the leg to a collect retry', async () => {
      const { body, pi } = await started()
      const { payment_session_id } = await row(body.clientPaymentId)
      await pg()('tally_terminal_payment').where({ client_payment_id: body.clientPaymentId }).update({
        payment_intent_id: null, payment_session_id: null,
      })
      expect(await find(body.clientPaymentId)).toEqual({ ok: false, code: 'unknown_payment' })
      expect(fakeStripe.intent(pi).status).toBe('canceled')
      expect(await container.resolve(Modules.PAYMENT).listPaymentSessions({ id: payment_session_id })).toHaveLength(0)
      expect(await row(body.clientPaymentId)).toMatchObject({ state: 'cancelled', closed_at: expect.any(Date) })
      const before = fakeStripe.counters
      expect(await collect(body)).toEqual({ ok: false, code: 'payment_cancelled', message: expect.any(String) })
      expect(fakeStripe.counters).toEqual(before)
    })

    it('find does not close a leg whose PaymentIntent a collect wrote meanwhile', async () => {
      const { body, pi } = await started()
      await pg()('tally_terminal_payment').where({ client_payment_id: body.clientPaymentId }).update({
        payment_intent_id: null, payment_session_id: null,
      })
      fakeStripe.onNextIntentCancel(async () => {
        await pg()('tally_terminal_payment').where({ client_payment_id: body.clientPaymentId }).update({ payment_intent_id: pi })
      })
      expect(await find(body.clientPaymentId)).toEqual({ ok: true, paymentIntentId: pi, state: 'cancelled' })
      expect((await row(body.clientPaymentId)).closed_at).toBeNull()
    })

    it('collect cancels a PaymentIntent created past the lock without reaching the reader', async () => {
      const body = leg()
      let pi!: string
      fakeStripe.onNextIntentCreate(async createdId => {
        pi = createdId
        await pg()('tally_terminal_payment').where({ client_payment_id: body.clientPaymentId }).update({ state: 'cancelled', closed_at: new Date() })
      })
      const result = await collect(body)
      expect(result).toEqual({ ok: false, code: 'payment_cancelled', paymentIntentId: pi, message: expect.any(String) })
      expect(fakeStripe.intent(pi).status).toBe('canceled')
      expect(fakeStripe.counters.processCalls).toBe(0)
      expect(fakeStripe.reader(body.readerId).action).toBeNull()
      expect(await row(body.clientPaymentId)).toMatchObject({ state: 'cancelled', closed_at: expect.any(Date) })
    })

    it('find: a recorded leg is payment_recorded', async () => {
      const { body, pi } = await started()
      fakeStripe.present('tmr_A', '4242424242424242')
      await pg()('tally_terminal_payment').where({ client_payment_id: body.clientPaymentId }).update({ state: 'recorded' })
      expect(await find(body.clientPaymentId)).toEqual({ ok: false, code: 'payment_recorded', paymentIntentId: pi })
    })

    it('find: invalid id is invalid_payload', async () => {
      const expected = { ok: false, code: 'invalid_payload', message: 'clientPaymentId must be a UUID.' }
      expect(await find('not-a-uuid')).toEqual(expected)
      expect(await find()).toEqual(expected)
    })

    it('find under a busy leg lock answers store_unavailable', async () => {
      const { body } = await started()
      const knex = pg()
      const holder = await knex.client.acquireConnection()
      const key = "hashtext('tally_terminal'), hashtext($1)"
      try {
        await holder.query(`select pg_advisory_lock(${key})`, [body.clientPaymentId])
        expect(await find(body.clientPaymentId))
          .toEqual({ ok: false, code: 'store_unavailable', retryable: true, message: expect.any(String) })
      } finally {
        await holder.query(`select pg_advisory_unlock(${key})`, [body.clientPaymentId])
        await knex.client.releaseConnection(holder)
      }
    })

    it('a leg the store never saw is unknown_payment', async () => {
      const id = randomUUID()
      expect(await status(id, 'pi_x')).toEqual({ ok: false, code: 'unknown_payment' })
      expect(await cancel(id, 'pi_x')).toEqual({ ok: false, code: 'unknown_payment' })
      expect(await collect(leg({ clientPaymentId: id, paymentIntentId: 'pi_x' }))).toMatchObject({ ok: false, code: 'unknown_payment' })
      const { body } = await started()
      expect(await status(body.clientPaymentId, 'pi_other')).toEqual({ ok: false, code: 'unknown_payment' })
    })
  },
})
