import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import { TALLY_LEDGER_MODULE } from '../../src/modules/tally-ledger'
import type TallyLedgerModuleService from '../../src/modules/tally-ledger/service'
import { TALLY_REGISTER_MODULE } from '../../src/modules/tally-register'
import type TallyRegisterModuleService from '../../src/modules/tally-register/service'
import type { RegisterClosureSubmitV8Payload, RegisterSessionOpenPayload } from '../../src/modules/tally-register/types'
import { sweepTerminalLegs } from '../../src/modules/tally-terminal/sweep'
import { loadSessionFigures } from '../../src/workflows/tally-register-command/figures'
import { fakeStripe, installFakeStripeFetch } from '../fake-stripe'
import { seed } from './seed'

jest.setTimeout(180000)
const openedAt = '2026-01-01T08:00:00.000Z'
const closedAt = '2026-01-01T10:00:00.000Z'
const manager = { email: 'pos-admin@example.com', password: 'integration-test-password' }

medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app'),
  testSuite: ({ api, getContainer }) => {
    let container: MedusaContainer
    let headers: Record<string, string>
    let restoreFetch: () => void
    let variantId: string

    beforeAll(async () => {
      restoreFetch = installFakeStripeFetch()
      container = getContainer()
      variantId = (await seed(container)).variantB
      const user = await container.resolve(Modules.USER).createUsers({ email: manager.email })
      const auth = container.resolve(Modules.AUTH)
      const { authIdentity, error } = await auth.register('emailpass', { body: manager })
      expect(error).toBeUndefined()
      await auth.updateAuthIdentities({ id: authIdentity!.id, app_metadata: { user_id: user.id } })
      const login = await api.post('/auth/user/emailpass', manager)
      headers = { Authorization: `Bearer ${login.data.token}`, 'X-Tally-Protocol': '1' }
    })
    afterAll(() => restoreFetch())
    beforeEach(() => {
      fakeStripe.reset()
      fakeStripe.addReader('tmr_A', { location: 'tml_test' })
    })
    afterEach(() => jest.restoreAllMocks())

    type Fields = Partial<RegisterClosureSubmitV8Payload>
    type Session = RegisterSessionOpenPayload
    const pg = () => container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    const command = <P>(type: string, payload: P, version = 1) =>
      ({ id: randomUUID(), type, version, payload, createdAt: openedAt, deviceId: 'test-register', attempt: 1 })
    const post = (commands: unknown[]) => api.post('/tally/v1/commands', { commands }, { headers, validateStatus: () => true })
    async function applied(...commands: unknown[]) {
      const response = await post(commands)
      expect([response.status, response.data.results?.map(result => result.status)]).toEqual([200, commands.map(() => 'applied')])
      return response.data.results
    }
    async function openDrawer(registerId: string = randomUUID()): Promise<Session> {
      const payload = { sessionId: randomUUID(), registerId, openedAt, countedFloatMinor: 1100 }
      await applied(command('register.session.open', payload))
      return payload
    }
    const close = (session: Session) => command('register.session.transition',
      { sessionId: session.sessionId, status: 'closed', at: closedAt, counted: { cash: 1100 } })
    const submit = (session: Session, cash: number, fields: Fields, version = 8, number = 1) => command('register.closure.submit', {
      closureId: randomUUID(), sessionId: session.sessionId, registerId: session.registerId, number, openedAt, closedAt,
      tillExpected: { cash }, counted: { cash }, periodSalesTotalMinor: 1000, periodRefundsTotalMinor: 0,
      perpetualSalesTotalMinor: 1000 * number, perpetualRefundsTotalMinor: 0, unsyncedCount: 0, unsyncedTotalMinor: 0,
      softwareVersion: '1.0', orderIds: [], movementIds: [], ...fields }, version)
    const stored = (closureId: string) => pg()('tally_register_closure').where({ id: closureId }).first()
    const figures = (session: Session) => loadSessionFigures(container, session.sessionId)

    // Closes without an approval, and proves the stored figures are the ones read back afterwards.
    async function settle(session: Session, cash: number, fields: Fields, version = 8, number = 1) {
      const closing = submit(session, cash, fields, version, number)
      const [, result] = await applied(close(session), closing)
      const row = await stored(closing.payload.closureId)
      expect(result.register.closure).toMatchObject({ expected: row.expected, variance: row.variance })
      expect(row.approval_id).toBeNull()
      const read = await figures(session)
      expect(read).toMatchObject({ expected: row.expected, variance: row.variance })
      return { row, salesCount: read!.salesCount }
    }
    // The close stops for a manager with this variance, and with the approval stores these figures.
    async function settleApproved(session: Session, cash: number, fields: Fields, variance: number) {
      const closing = submit(session, cash, fields)
      const [, refused] = (await post([close(session), closing])).data.results
      expect(refused).toMatchObject({ status: 'rejected', error: { code: 'register_approval_required', data: { variance: { cash: variance } } } })
      const auth = await api.post('/tally/v1/register-approvals', { sessionId: session.sessionId, variance: { cash: variance }, ...manager }, { headers })
      await applied(submit(session, cash, { ...fields, closureId: closing.payload.closureId, approval: auth.data.approval }))
      const row = await stored(closing.payload.closureId), read = await figures(session)
      expect(read).toMatchObject({ expected: row.expected, variance: { cash: variance } })
      return { row, salesCount: read!.salesCount }
    }
    async function returned(session: Session, closureId: string) {
      const list = await api.get(`/tally/v1/registers/${session.registerId}/closures`, { headers })
      const detail = await api.get(`/tally/v1/closures/${closureId}`, { headers })
      return [list.data.closures.find(row => row.closureId === closureId), detail.data.closure]
        .map(({ leftOut, latePayments }) => ({ ...(leftOut && { leftOut }), ...(latePayments && { latePayments }) }))
    }

    type Leg = { method: 'cash' | 'external' | 'card'; amountMinor: number; id?: string }
    /** A sale of 10.00. A `card` leg is taken on the store's reader; unless `captured`, the store can't tell whether Stripe captured it. `failed`: Stripe refused the capture. */
    async function sell(session: Session, legs: Leg[], captured: boolean | 'failed' = false) {
      const payments: { clientPaymentId: string; method: 'cash' | 'external'; amountMinor: number; reference?: string; sessionId: string }[] = []
      for (const { method, amountMinor, id: clientPaymentId = randomUUID() } of legs) {
        let reference = method === 'external' ? 'outside-reader' : undefined
        if (method === 'card') {
          const collect = await api.post('/tally/v1/terminal/collect', { clientPaymentId, amountMinor, currency: 'eur', readerId: 'tmr_A' }, { headers })
          reference = collect.data.paymentIntentId as string
          fakeStripe.present('tmr_A', '4242424242424242')
          const query = new URLSearchParams({ clientPaymentId, paymentIntentId: reference })
          expect((await api.get(`/tally/v1/terminal/status?${query}`, { headers })).data).toMatchObject({ state: 'authorized' })
          if (!captured) fakeStripe.failNextCapture({ kind: 'network' })
          if (captured === 'failed') fakeStripe.failNextCapture({ kind: 'refused', intentStatus: 'canceled' })
        }
        payments.push({ clientPaymentId, method: method === 'cash' ? 'cash' : 'external', amountMinor, ...(reference ? { reference } : {}), sessionId: session.sessionId })
      }
      const clientLineId = randomUUID(), clientOrderId = randomUUID()
      const order = command('order.create', {
        clientOrderId, createdAt: openedAt, currency: 'EUR', pricesIncludeTax: true, sessionId: session.sessionId,
        lines: [{ clientLineId, variantId, quantity: 1, unitPriceMinor: 1000 }], subtotalMinor: 840, taxMinor: 160, totalMinor: 1000, payments,
        display: { currency: 'EUR', exponent: 2, taxInclusive: true, subtotalMinor: 1000, discountMinor: 0, taxMinor: 160, totalMinor: 1000,
          orderDiscountMinor: 0, lines: [{ clientLineId, amountMinor: 1000, discounts: [] }] },
        taxByRate: [{ ratePpm: 190000, code: 'VAT', netMinor: 840, taxMinor: 160, grossMinor: 1000 }],
      }, 17)
      await applied(order)
      const card = payments[legs.findIndex(leg => leg.method === 'card')]?.clientPaymentId
      if (card) expect((await reader(card)).capture_state).toBe(captured === 'failed' ? 'failed' : captured ? 'captured' : 'uncertain')
      return { orderIds: [clientOrderId], payments, paymentIds: payments.map(payment => payment.clientPaymentId), card }
    }
    const card: Leg[] = [{ method: 'card', amountMinor: 1000 }], cash: Leg[] = [{ method: 'cash', amountMinor: 1000 }]
    const reader = (clientPaymentId: string) => pg()('tally_terminal_payment').where({ client_payment_id: clientPaymentId }).first()
    /** Writes a reader row by hand for one of the sale's payments: recorded on the sale's own order unless `fields` say otherwise. */
    async function addReaderRow(sale: Pick<Sold, 'orderIds' | 'paymentIds'>, index: number, fields = {}) {
      const order = await pg()('order').whereRaw("metadata->>'tally_client_id' = any(?)", [sale.orderIds]).first('id')
      await pg()('tally_terminal_payment').insert({ id: `tterm_${randomUUID()}`, client_payment_id: sale.paymentIds[index], amount_minor: 1000,
        currency_code: 'eur', reader_id: 'tmr_A', state: 'recorded', capture_state: 'captured', order_id: order?.id ?? null, ...fields })
    }
    const captures = async (clientPaymentId: string) => pg()('capture').whereNull('deleted_at').whereIn('payment_id',
      pg()('payment').select('id').where({ payment_session_id: (await reader(clientPaymentId)).payment_session_id }))
    async function captureLate(clientPaymentId: string) {
      await sweepTerminalLegs(container)
      expect((await reader(clientPaymentId)).capture_state).toBe('captured')
      expect(await captures(clientPaymentId)).toHaveLength(1)
    }
    type Sold = Awaited<ReturnType<typeof sell>>
    const leaving = (sale: Sold, paymentIds = [sale.card!]): Fields => ({ orderIds: sale.orderIds, leftOut: { orderIds: sale.orderIds, paymentIds } })
    const late = (sale: Sold, session: Session, fields = {}) => ({ clientOrderId: sale.orderIds[0], clientPaymentId: sale.card!,
      sessionId: session.sessionId, state: 'captured' as const, amountMinor: 1000, ...fields })
    const none = { expected: { cash: 1100 }, variance: { cash: 0 } }

    it('OB1 leaves out an unconfirmed card payment and its sale without asking for a manager', async () => {
      const session = await openDrawer(), sale = await sell(session, card)
      expect(await figures(session)).toEqual({ expected: { cash: 1100, external: 1000 }, salesCount: 1 })
      const { row, salesCount } = await settle(session, 1100, leaving(sale))
      expect(row).toMatchObject({ ...none, left_out: leaving(sale).leftOut, late_payments: null })
      expect(salesCount).toBe(0)
      const { leftOut } = leaving(sale)
      expect(await returned(session, row.id)).toEqual([{ leftOut }, { leftOut }])
    })

    it.each([false, true])('OB2 a capture moves no closure (captured before the close: %s)', async captured => {
      const session = await openDrawer(), sale = await sell(session, card, captured)
      const { row, salesCount } = await settle(session, 1100, leaving(sale))
      expect(row).toMatchObject(none)
      expect(salesCount).toBe(0)
      const next = await openDrawer(session.registerId)
      if (!captured) await captureLate(sale.card!)
      expect(await stored(row.id)).toEqual(row)
      expect(await figures(session)).toEqual({ ...none, salesCount: 0 })
      expect(await figures(next)).toEqual({ expected: { cash: 1100 }, salesCount: 0 })
      const latePayments = [late(sale, session)]
      const second = await settle(next, 1100, { latePayments }, 8, 2)
      expect(second.row).toMatchObject({ ...none, late_payments: latePayments })
    })

    it('OB3 stores and returns a late payment without counting it', async () => {
      const session = await openDrawer(), sale = await sell(session, card)
      await settle(session, 1100, leaving(sale))
      const next = await openDrawer(session.registerId)
      await captureLate(sale.card!)
      const latePayments = [late(sale, session)]
      const { row, salesCount } = await settle(next, 1100, { latePayments }, 8, 2)
      expect(row).toMatchObject({ ...none, left_out: null, late_payments: latePayments })
      expect(salesCount).toBe(0)
      expect(await returned(next, row.id)).toEqual([{ latePayments }, { latePayments }])
    })

    it('OB4 keeps the cash of a split sale whose card payment is left out', async () => {
      const session = await openDrawer()
      const sale = await sell(session, [{ method: 'cash', amountMinor: 400 }, { method: 'card', amountMinor: 600 }])
      const { row, salesCount } = await settle(session, 1500, leaving(sale))
      expect(row).toMatchObject({ expected: { cash: 1500 }, variance: { cash: 0 } })
      expect(row.expected).not.toHaveProperty('external')
      expect(salesCount).toBe(0)
    })

    it.each(['cash', 'cash with a recorded reader payment'])('OB5 a till cannot leave out %s', async kind => {
      const session = await openDrawer(), sale = await sell(session, cash)
      if (kind !== 'cash') await addReaderRow(sale, 0)
      const { row } = await settleApproved(session, 1100, leaving(sale, sale.paymentIds), -1000)
      expect(row).toMatchObject({ expected: { cash: 2100 }, variance: { cash: -1000 }, approval_id: expect.any(String) })
    })

    it.each(['an external payment the reader never took', 'an external payment whose reader row was deleted', 'an unknown id'])('OB5 ignores %s', async kind => {
      const unknown = kind === 'an unknown id'
      const session = await openDrawer()
      const sale = await sell(session, unknown ? cash : [{ method: 'cash', amountMinor: 600 }, { method: 'external', amountMinor: 400 }])
      if (kind.endsWith('deleted')) await addReaderRow(sale, 1, { amount_minor: 400, deleted_at: new Date() })
      const { row } = await settleApproved(session, 1100, leaving(sale, unknown ? [randomUUID()] : sale.paymentIds), unknown ? -1000 : -600)
      expect(row.expected).toEqual(unknown ? { cash: 2100 } : { cash: 1700, external: 400 })
    })

    it('OB6 ignores an order the closure does not list, and never takes money out with a listed one', async () => {
      const session = await openDrawer(), other = await openDrawer()
      const own = await sell(session, cash), foreign = await sell(other, cash), before = await figures(other)
      const { row, salesCount } = await settle(session, 2100, { orderIds: own.orderIds, leftOut: { orderIds: foreign.orderIds, paymentIds: [] } })
      expect(row).toMatchObject({ expected: { cash: 2100 }, variance: { cash: 0 } })
      expect(salesCount).toBe(1)
      expect(await figures(other)).toEqual(before)
      const listed = await settle(other, 2100, leaving(foreign, []))
      expect(listed.row).toMatchObject({ expected: { cash: 2100 }, variance: { cash: 0 } })
      expect(listed.salesCount).toBe(0)
      // A sale the closure counts without listing it (received before the register was opened again) stays counted.
      const reopened = await openDrawer(), earlier = await sell(reopened, cash)
      await applied(command('register.session.open', { ...reopened, sessionId: randomUUID() }, 2))
      const kept = await settle(reopened, 2100, { orderIds: [], leftOut: { orderIds: earlier.orderIds, paymentIds: [] } })
      expect([kept.row.expected, kept.salesCount]).toEqual([{ cash: 2100 }, 1])
    })

    it('OB7 counts a left-out held payment in neither closure', async () => {
      const session = await openDrawer(), sale = await sell(session, card)
      const heldPayments = sale.payments.map(({ clientPaymentId, method, amountMinor }) => ({ clientPaymentId, method, amountMinor }))
      const { row, salesCount } = await settle(session, 1100, { heldPayments, leftOut: { orderIds: [], paymentIds: [sale.card!] } })
      expect(row).toMatchObject({ ...none, held_payments: heldPayments })
      expect(salesCount).toBe(0)
      const next = await openDrawer(session.registerId)
      // Also when the finished sale's payment names no session: only S's claim keeps it out of T then.
      await pg()('order').whereRaw("metadata->>'tally_client_id' = ?", sale.orderIds)
        .update({ metadata: pg().raw("jsonb_set(metadata, '{tally_payments,0}', (metadata->'tally_payments'->0) - 'sessionId')") })
      const second = await settle(next, 1100, { orderIds: sale.orderIds }, 8, 2)
      expect(second.row).toMatchObject(none)
      expect(await figures(session)).toEqual({ ...none, salesCount: 0 })
    })

    it('OB8 keeps the figures without the fields, and refuses both below version 8', async () => {
      const rows: Record<string, unknown>[] = []
      for (const version of [7, 8]) {
        const session = await openDrawer(), sale = await sell(session, card)
        const refused = (await post([submit(session, 1100, { ...leaving(sale), latePayments: [] }, 7)])).data.results[0]
        expect(refused).toMatchObject({ status: 'rejected', error: { code: 'invalid_payload' } })
        for (const field of ['leftOut', 'latePayments']) expect(refused.error.message).toContain(`payload.${field}: unknown field`)
        const { row, salesCount } = await settle(session, 1100, { orderIds: sale.orderIds }, version)
        expect(row).toMatchObject({ expected: { cash: 1100, external: 1000 }, left_out: null, late_payments: null })
        expect(salesCount).toBe(1)
        expect(await returned(session, row.id)).toEqual([{}, {}])
        const { id, session_id, register_id, order_ids, created_at, updated_at, ...rest } = row
        rows.push(rest)
      }
      expect(rows[1]).toEqual(rows[0])
    })

    it('OB9 stores one closure for a replay and for a retry after a crash', async () => {
      const session = await openDrawer(), sale = await sell(session, card)
      const closing = submit(session, 1100, { ...leaving(sale), latePayments: [] })
      await applied(close(session))
      const ledger = container.resolve<TallyLedgerModuleService>(TALLY_LEDGER_MODULE)
      const service = container.resolve<TallyRegisterModuleService>(TALLY_REGISTER_MODULE)
      jest.spyOn(service, 'submitClosure').mockRejectedValueOnce(new Error('crash before the insert'))
      expect((await post([closing])).status).toBe(503)
      expect(await stored(closing.payload.closureId)).toBeUndefined()
      jest.spyOn(ledger, 'complete').mockRejectedValueOnce(new Error('crash after the insert'))
      expect((await post([closing])).status).toBe(503)
      const row = await stored(closing.payload.closureId)
      expect(row).toMatchObject({ ...none, left_out: leaving(sale).leftOut, late_payments: [] })
      await captureLate(sale.card!)
      const [answer] = await applied(closing)
      expect(answer.register.closure).toMatchObject(none)
      expect((await post([closing])).data.results).toEqual([{ ...answer, status: 'duplicate' }])
      expect(await pg()('tally_register_closure').where({ session_id: session.sessionId })).toEqual([row])
    })

    it('OB10 compares a recount after a late capture with the stored expected', async () => {
      const session = await openDrawer(), sale = await sell(session, card)
      const { row } = await settle(session, 1100, leaving(sale))
      await captureLate(sale.card!)
      const recount = (counted: Record<string, number>) => api.post(`/tally/v1/closures/${row.id}/recount`,
        { correctionId: randomUUID(), counted, reason: 'recount' }, { headers, validateStatus: () => true })
      // The stored figures have no external payment, so a recount can't name that method.
      expect((await recount({ cash: 1000, external: 1000 })).status).toBe(400)
      expect((await recount({ cash: 1000 })).data.closure.corrections[0].figures.variance).toEqual({ cash: -100 })
      expect(await stored(row.id)).toEqual(row)
    })

    it('OB11 the two closures and the late payment add up to the money captured', async () => {
      const session = await openDrawer(), sale = await sell(session, card)
      const first = await settle(session, 1100, leaving(sale))
      await captureLate(sale.card!)
      const next = await openDrawer(session.registerId), kept = await sell(next, card, true)
      const second = await settle(next, 1100, { orderIds: kept.orderIds, latePayments: [late(sale, session)] }, 8, 2)
      const [s, t] = [await stored(first.row.id), await stored(second.row.id)]
      const taken = [...await captures(sale.card!), ...await captures(kept.card!)].reduce((sum, row) => sum + Math.round(Number(row.amount) * 100), 0)
      const lateMinor = t.late_payments.reduce((sum, line) => sum + line.amountMinor, 0)
      expect([s.expected.external ?? 0, t.expected.external ?? 0, lateMinor, taken]).toEqual([0, 1000, 1000, 2000])
    })

    it('OB12 stores a line that takes a sale back without changing either closure', async () => {
      const session = await openDrawer(), sale = await sell(session, cash)
      const first = await settle(session, 2100, { orderIds: sale.orderIds })
      const next = await openDrawer(session.registerId)
      const latePayments = [late(sale, session, { clientPaymentId: sale.paymentIds[0], state: 'failed', amountMinor: 0, saleCount: -1,
        taxRates: [{ ratePpm: 190000, code: 'VAT', netMinor: -840, taxMinor: -160 }] })]
      const { row, salesCount } = await settle(next, 1100, { latePayments }, 8, 2)
      expect(row).toMatchObject({ ...none, late_payments: latePayments })
      expect(salesCount).toBe(0)
      expect(await returned(next, row.id)).toEqual([{ latePayments }, { latePayments }])
      expect(await stored(first.row.id)).toEqual(first.row)
      expect(await figures(session)).toEqual({ expected: { cash: 2100 }, variance: { cash: 0 }, salesCount: 1 })
    })

    const outside: Leg[] = [{ method: 'external', amountMinor: 1000 }]
    const kept = { expected: { cash: 1100, external: 1000 }, variance: { cash: 0 } }

    it.each(['find', 'collect', 'pending', 'authorized', 'declined', 'cancelled'])('OB13 keeps an outside payment whose reader row comes from: %s', async from => {
      const session = await openDrawer(), sale = await sell(session, outside), [clientPaymentId] = sale.paymentIds
      expect(await reader(clientPaymentId)).toBeUndefined()
      if (from === 'find') {
        const { data } = await api.get(`/tally/v1/terminal/find?clientPaymentId=${clientPaymentId}`, { headers })
        expect(data).toMatchObject({ ok: false, code: 'unknown_payment' })
      } else if (from === 'collect') {
        const { data } = await api.post('/tally/v1/terminal/collect', { clientPaymentId, amountMinor: 1000, currency: 'eur', readerId: 'tmr_A' }, { headers })
        expect(data).toMatchObject({ ok: true, state: 'pending' })
      } else await addReaderRow(sale, 0, { state: from, capture_state: 'none' })
      expect(await reader(clientPaymentId)).toMatchObject({ state: from === 'find' ? 'cancelled' : from === 'collect' ? 'pending' : from })
      const { row, salesCount } = await settle(session, 1100, leaving(sale, sale.paymentIds))
      expect(row).toMatchObject(kept)
      expect(salesCount).toBe(0)
    })

    it('OB13 a reader payment recorded on one order leaves the same id on another order counted', async () => {
      const session = await openDrawer(), first = await sell(session, outside)
      const second = await sell(session, [{ method: 'cash', amountMinor: 400 }, { method: 'card', amountMinor: 600, id: first.paymentIds[0] }])
      const orderIds = [...first.orderIds, ...second.orderIds]
      const { row, salesCount } = await settle(session, 1500, { orderIds, leftOut: { orderIds, paymentIds: [second.card!] } })
      // The second order's 6.00 is out, the first order's 10.00 stays.
      expect(row).toMatchObject({ expected: { cash: 1500, external: 1000 }, variance: { cash: 0 } })
      expect(salesCount).toBe(0)
    })

    it.each(['cancelled', 'no'])('OB13 keeps a held payment with a reader row in state: %s', async state => {
      const session = await openDrawer(), clientPaymentId = randomUUID()
      if (state !== 'no') await addReaderRow({ orderIds: [], paymentIds: [clientPaymentId] }, 0, { state, capture_state: 'none' })
      const { row } = await settle(session, 1100, { heldPayments: [{ clientPaymentId, method: 'external', amountMinor: 1000 }],
        leftOut: { orderIds: [], paymentIds: [clientPaymentId] } })
      expect(row).toMatchObject(kept)
    })

    it('OB13 leaves out a reader payment whose capture failed', async () => {
      const session = await openDrawer(), sale = await sell(session, card, 'failed')
      expect(await figures(session)).toEqual({ expected: { cash: 1100, external: 1000 }, salesCount: 1 })
      const { row, salesCount } = await settle(session, 1100, leaving(sale))
      expect(row).toMatchObject(none)
      expect(salesCount).toBe(0)
    })
  },
})
