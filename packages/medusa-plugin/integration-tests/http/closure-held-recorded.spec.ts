import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import type { HeldPayment, RegisterClosureSubmitV8Payload, RegisterSessionOpenPayload } from '../../src/modules/tally-register/types'
import { loadSessionFigures } from '../../src/workflows/tally-register-command/figures'
import { seed } from './seed'

jest.setTimeout(180000)
const openedAt = '2026-01-01T08:00:00.000Z'
const closedAt = '2026-01-01T10:00:00.000Z'
const manager = { email: 'pos-held@example.com', password: 'integration-test-password' }

// medusapos/app#2020: a closure can't state less for a held payment than the store recorded. H1 to H23 are the spec's table rows.
medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app'),
  testSuite: ({ api, getContainer }) => {
    let container: MedusaContainer
    let headers: Record<string, string>
    let variantId: string

    beforeAll(async () => {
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
    afterEach(() => jest.restoreAllMocks())

    type Fields = Partial<RegisterClosureSubmitV8Payload>
    type Session = RegisterSessionOpenPayload
    type Figures = Record<string, number>
    const pg = () => container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    const command = <P>(type: string, payload: P, version = 1) =>
      ({ id: randomUUID(), type, version, payload, createdAt: openedAt, deviceId: 'test-held', attempt: 1 })
    const post = (commands: unknown[]) => api.post('/tally/v1/commands', { commands }, { headers, validateStatus: () => true })
    async function applied(...commands: unknown[]) {
      const response = await post(commands)
      expect([response.status, response.data.results?.map(result => result.status)]).toEqual([200, commands.map(() => 'applied')])
      return response.data.results
    }
    async function openDrawer(registerId: string = randomUUID()): Promise<Session> {
      const payload = { sessionId: randomUUID(), registerId, openedAt, countedFloatMinor: 1100 }
      await applied(command('register.session.open', payload, 2))
      return payload
    }
    const close = (session: Session) => command('register.session.transition',
      { sessionId: session.sessionId, status: 'closed', at: closedAt, counted: { cash: 1100 } })
    const submit = (session: Session, cash: number, fields: Fields) => command('register.closure.submit', {
      closureId: randomUUID(), sessionId: session.sessionId, registerId: session.registerId, number: 1, openedAt, closedAt,
      tillExpected: { cash }, counted: { cash }, periodSalesTotalMinor: 1000, periodRefundsTotalMinor: 0,
      perpetualSalesTotalMinor: 1000, perpetualRefundsTotalMinor: 0, unsyncedCount: 0, unsyncedTotalMinor: 0,
      softwareVersion: '1.0', orderIds: [], movementIds: [], ...fields }, 8)
    const stored = (closureId: string) => pg()('tally_register_closure').where({ id: closureId }).first()
    const figures = (session: Session) => loadSessionFigures(container, session.sessionId)
    const recount = async (closureId: string, counted: Figures) => (await api.post(`/tally/v1/closures/${closureId}/recount`,
      { correctionId: randomUUID(), counted, reason: 'recount' }, { headers })).data.closure

    const pay = (method: string, amountMinor: number, clientPaymentId: string = randomUUID()): HeldPayment => ({ clientPaymentId, method, amountMinor })
    /** A sale paid with these payments, not sent yet. They name `payer`, or no session when it is null. */
    function sale(session: Session, payments: HeldPayment[], payer: Session | null = session, version = 17) {
      const clientLineId = randomUUID()
      const totalMinor = payments.reduce((sum, payment) => sum + payment.amountMinor, 0)
      const taxMinor = Math.round(totalMinor * 19 / 119), subtotalMinor = totalMinor - taxMinor
      return command('order.create', {
        clientOrderId: randomUUID(), createdAt: openedAt, currency: 'EUR', pricesIncludeTax: true, sessionId: session.sessionId,
        lines: [{ clientLineId, variantId, quantity: 1, unitPriceMinor: totalMinor }], subtotalMinor, taxMinor, totalMinor,
        payments: payments.map(payment => ({ ...payment, ...(payer && { sessionId: payer.sessionId }) })),
        display: { currency: 'EUR', exponent: 2, taxInclusive: true, subtotalMinor: totalMinor, discountMinor: 0, taxMinor, totalMinor,
          orderDiscountMinor: 0, lines: [{ clientLineId, amountMinor: totalMinor, discounts: [] }] },
        taxByRate: [{ ratePpm: 190000, code: 'VAT', netMinor: subtotalMinor, taxMinor, grossMinor: totalMinor }],
      }, version)
    }
    async function sell(...args: Parameters<typeof sale>) {
      const order = sale(...args)
      const [placed] = await applied(order)
      return { id: placed.serverRefs.orderId as string, listed: { orderIds: [order.payload.clientOrderId] } }
    }
    const refuse = (id: string) => pg()('order').where({ id }).update({ status: 'canceled',
      metadata: pg().raw("metadata || '{\"tally_rejected\":true}'::jsonb") })

    /** Closes with this cash counted, through a manager when the variance asks for one, and proves the stored row and a later reading. */
    async function settle(session: Session, cash: number, fields: Fields, want: { expected: Figures; held: HeldPayment[] | null; read?: Figures }) {
      const variance = { cash: cash - want.expected.cash }
      let closing = submit(session, cash, fields)
      await applied(close(session))
      if (Math.abs(variance.cash) > 500) {
        const [refused] = (await post([closing])).data.results
        expect(refused).toMatchObject({ status: 'rejected', error: { code: 'register_approval_required' } })
        expect(refused.error.data.variance).toEqual(variance)
        expect(await stored(closing.payload.closureId)).toBeUndefined()
        const { data } = await api.post('/tally/v1/register-approvals', { sessionId: session.sessionId, variance, ...manager }, { headers })
        closing = submit(session, cash, { ...fields, closureId: closing.payload.closureId, approval: data.approval })
      }
      const [result] = await applied(closing)
      const row = await stored(closing.payload.closureId)
      expect({ expected: row.expected, variance: row.variance, held: row.held_payments }).toEqual({ expected: want.expected, variance, held: want.held })
      expect(row.approval_id === null).toBe(Math.abs(variance.cash) <= 500)
      expect(result.register.closure).toMatchObject({ expected: want.expected, variance })
      expect((await figures(session))!.expected).toEqual(want.read ?? want.expected)
      return { row, closing }
    }
    /** Every lookup of recorded payments from here on: the ids it was given. */
    function watchLookups() {
      const lookups: unknown[] = []
      const client = pg().client, query = client._query
      jest.spyOn(client, '_query').mockImplementation(function (this: unknown, ...args: any[]) {
        if (args[1].sql.startsWith("select metadata->'tally_payments' as payments")) lookups.push(args[1].bindings.find(Array.isArray))
        return query.apply(this, args)
      })
      return lookups
    }

    it('HR1 (H1) a held 0.01 cannot hide the 10.00 the store recorded', async () => {
      const session = await openDrawer(), x = pay('cash', 1000), { listed } = await sell(session, [x])
      const { row } = await settle(session, 1100, { ...listed, heldPayments: [{ ...x, method: 'external', amountMinor: 1 }] },
        { expected: { cash: 2100 }, held: [x] })
      expect(row.variance).toEqual({ cash: -1000 })
      expect(await figures(session)).toEqual({ expected: { cash: 2100 }, variance: { cash: -1000 }, salesCount: 1 })
    })

    it("HR2 (H2) nor when the payment is on another register's sale", async () => {
      const session = await openDrawer(), other = await openDrawer(), x = pay('cash', 1000)
      await sell(other, [x], session)
      await settle(session, 1100, { heldPayments: [{ ...x, method: 'external', amountMinor: 1 }] }, { expected: { cash: 2100 }, held: [x] })
      expect(await figures(other)).toEqual({ expected: { cash: 1100 }, salesCount: 1 })
    })

    it('HR3 (H3) a parked 20.00 stands when the sale is finished at 15.00 before the closure arrives', async () => {
      const session = await openDrawer(), x = pay('cash', 2000)
      await applied(close(session))
      const next = await openDrawer(session.registerId)
      const { listed } = await sell(next, [{ ...x, amountMinor: 1500 }], session)
      const { row } = await settle(session, 3100, { heldPayments: [x] }, { expected: { cash: 3100 }, held: [x] })
      const second = await settle(next, 1100, { ...listed, number: 2 }, { expected: { cash: 1100 }, held: null })
      expect(second.row.variance).toEqual({ cash: 0 })
      expect(await stored(row.id)).toEqual(row)
      expect((await figures(session))!.expected).toEqual({ cash: 3100 })
    })

    it.each<[string, [string, number], [string, number], Figures]>([
      ['H4', ['cash', 400], ['cash', 1000], { cash: 2100 }],
      ['H5', ['cash', 1000], ['cash', 1000], { cash: 2100 }],
      ['H6', ['external', 1000], ['cash', 1000], { cash: 2100 }],
      ['H7', ['cash', 1000], ['external', 1000], { cash: 1100, external: 1000 }],
    ])('HR4 (%s) stated %j, recorded %j', async (_row, stated, recorded, expected) => {
      const session = await openDrawer(), x = pay(...recorded), { listed } = await sell(session, [x])
      await settle(session, expected.cash, { ...listed, heldPayments: [pay(...stated, x.clientPaymentId)] }, { expected, held: [x] })
    })

    it.each(['H8: nothing', 'H9: a refused order', 'a draft', 'a payment without a readable amount'])('HR5 the stated amount stands with %s in the store', async kind => {
      const session = await openDrawer(), x = pay('cash', 600)
      if (!kind.startsWith('H8')) {
        const { id } = await sell(session, [{ ...x, amountMinor: 1000 }])
        if (kind.startsWith('H9')) await refuse(id)
        else await pg()('order').where({ id }).update(kind === 'a draft' ? { is_draft_order: true }
          : { metadata: pg().raw(`jsonb_set(metadata, '{tally_payments,0,amountMinor}', '"1000"')`) })
      }
      await settle(session, 1700, { heldPayments: [x] }, { expected: { cash: 1700 }, held: [x] })
    })

    it('HR6 (H10) a sale that arrives after the close does not change the closure', async () => {
      const session = await openDrawer(), x = pay('cash', 1000), stated = pay('external', 1, x.clientPaymentId)
      const { row } = await settle(session, 1100, { heldPayments: [stated] }, { expected: { cash: 1100, external: 1 }, held: [stated] })
      await sell(session, [x])
      expect(await figures(session)).toMatchObject({ expected: { cash: 1100, external: 1 }, variance: { cash: 0 } })
      const closure = await recount(row.id, { cash: 1000, external: 0 })
      expect(closure.expected).toEqual({ cash: 1100, external: 1 })
      expect(closure.corrections[0].figures.variance).toEqual({ cash: -100, external: -1 })
      expect(await stored(row.id)).toEqual(row)
    })

    it('HR6 (H11) an order refused after the close does not change the closure', async () => {
      const session = await openDrawer(), x = pay('cash', 1000), { id, listed } = await sell(session, [x])
      const { row } = await settle(session, 2100, { ...listed, heldPayments: [pay('external', 1, x.clientPaymentId)] }, { expected: { cash: 2100 }, held: [x] })
      await refuse(id)
      expect(await figures(session)).toMatchObject({ expected: { cash: 2100 }, variance: { cash: 0 } })
      expect(await stored(row.id)).toEqual(row)
    })

    it.each(['cash', 'external'])('HR7 (H12, H13) a left-out payment recorded as %s', async method => {
      const session = await openDrawer(), x = pay(method, 1000), { id, listed } = await sell(session, [x])
      if (method === 'external') await pg()('tally_terminal_payment').insert({ id: `tterm_${randomUUID()}`, client_payment_id: x.clientPaymentId,
        amount_minor: 1000, currency_code: 'eur', reader_id: 'tmr_A', state: 'recorded', capture_state: 'captured', order_id: id })
      await settle(session, 1100, { ...listed, heldPayments: [pay('external', 1, x.clientPaymentId)],
        leftOut: { orderIds: [], paymentIds: [x.clientPaymentId] } }, { expected: { cash: method === 'cash' ? 2100 : 1100 }, held: [x] })
    })

    it.each<[string, string, number]>([['H14', 'external', 1], ['H15', 'cash', 1000], ['exactly covered', 'cash', 1400]])('HR8 (%s) two orders carry the payment held as %s %i', async (_row, method, amountMinor) => {
      const session = await openDrawer(), x = pay('cash', 1000), y = { ...x, amountMinor: 400 }
      const first = await sell(session, [x]), second = await sell(session, [y])
      const stated = { ...x, method, amountMinor }
      await settle(session, 2500, { orderIds: [...first.listed.orderIds, ...second.listed.orderIds], heldPayments: [stated] },
        { expected: { cash: 2500 }, held: amountMinor === 1400 ? [stated] : [x, y] })
    })

    it.each([600, 1000])('HR17 one order carries the held payment twice, stated as %i', async amountMinor => {
      const session = await openDrawer(), x = pay('cash', 1000), { id, listed } = await sell(session, [x])
      const [entry] = (await pg()('order').where({ id }).first()).metadata.tally_payments
      const twice = [{ ...entry, amountMinor: 600 }, { ...entry, amountMinor: 400 }]
      await pg()('order').where({ id }).update({ metadata: pg().raw("jsonb_set(metadata, '{tally_payments}', ?::jsonb)", [JSON.stringify(twice)]) })
      await settle(session, 2100, { ...listed, heldPayments: [{ ...x, amountMinor }] },
        { expected: { cash: 2100 }, held: amountMinor === 1000 ? [x] : [{ ...x, amountMinor: 600 }, { ...x, amountMinor: 400 }] })
    })

    it("HR9 (H16) the till's figure decides for a missing sale, and the stored list still follows the store", async () => {
      const session = await openDrawer(), x = pay('cash', 1000), { listed } = await sell(session, [x])
      const fields = { orderIds: [...listed.orderIds, randomUUID()], unsyncedCount: 1, unsyncedTotalMinor: 500, heldPayments: [pay('external', 1, x.clientPaymentId)] }
      await settle(session, 1100, fields, { expected: { cash: 1100 }, held: [x], read: { cash: 2100 } })
    })

    it('HR10 (H17) a payment an earlier closure named is dropped without a lookup', async () => {
      const first = await openDrawer(), x = pay('cash', 1000), stated = pay('external', 1, x.clientPaymentId)
      await settle(first, 1100, { heldPayments: [stated] }, { expected: { cash: 1100, external: 1 }, held: [stated] })
      const session = await openDrawer(first.registerId), { listed } = await sell(session, [x])
      const lookups = watchLookups()
      await settle(session, 1100, { ...listed, number: 2, heldPayments: [stated] }, { expected: { cash: 1100 }, held: [] })
      expect(lookups).toEqual([])
    })

    it.each(['H18: cancelled in Medusa Admin', 'H19: without a session on the payment', 'H23: of a reopened register'])('HR11 counts a sale once, %s', async kind => {
      const session = await openDrawer(), x = pay('cash', 1000)
      const seller = kind.startsWith('H23') ? await openDrawer(session.registerId) : session
      const { id, listed } = await (kind.startsWith('H19') ? sell(seller, [x], null, 3) : sell(seller, [x]))
      if (kind.startsWith('H18')) await pg()('order').where({ id }).update({ status: 'canceled' })
      if (kind.startsWith('H19')) expect((await pg()('order').where({ id }).first()).metadata.tally_payments[0]).not.toHaveProperty('sessionId')
      if (kind.startsWith('H23')) expect(await pg()('tally_register_session_alias').where({ id: seller.sessionId }).first()).toMatchObject({ session_id: session.sessionId })
      await settle(session, 2100, { ...listed, heldPayments: [pay('external', 1, x.clientPaymentId)] }, { expected: { cash: 2100 }, held: [x] })
      expect((await figures(session))!.salesCount).toBe(1)
    })

    it.each([false, true])('HR12 (H20) two held payments keep their order (reversed: %s)', async reversed => {
      const session = await openDrawer(), x = pay('cash', 1000), y = pay('cash', 500), { listed } = await sell(session, [x])
      const inOrder = (rows: HeldPayment[]) => reversed ? rows.reverse() : rows
      await settle(session, 2600, { ...listed, heldPayments: inOrder([pay('external', 1, x.clientPaymentId), y]) },
        { expected: { cash: 2600 }, held: inOrder([x, y]) })
    })

    it('HR13 (H21) a closure sent again answers the stored one', async () => {
      const session = await openDrawer(), x = pay('cash', 1000), { id, listed } = await sell(session, [x])
      const { row, closing } = await settle(session, 1100, { ...listed, heldPayments: [pay('external', 1, x.clientPaymentId)] }, { expected: { cash: 2100 }, held: [x] })
      await refuse(id)
      const lookups = watchLookups()
      const { data } = await post([closing, { ...closing, id: randomUUID() }])
      expect(data.results.map(result => result.status)).toEqual(['duplicate', 'applied'])
      for (const result of data.results) expect(result.register.closure).toMatchObject({ expected: { cash: 2100 }, variance: { cash: -1000 } })
      expect(await stored(row.id)).toEqual(row)
      expect(lookups).toEqual([])
    })

    it('HR14 (H22) a recount compares with the recorded payment', async () => {
      const session = await openDrawer(), x = pay('cash', 1000), { listed } = await sell(session, [x])
      const { row } = await settle(session, 2100, { ...listed, heldPayments: [pay('external', 1, x.clientPaymentId)] }, { expected: { cash: 2100 }, held: [x] })
      const closure = await recount(row.id, { cash: 1100 })
      expect(closure.corrections[0].figures).toEqual({ counted: { cash: 1100 }, variance: { cash: -1000 } })
      expect(closure.expected).toEqual({ cash: 2100 })
      expect(await stored(row.id)).toEqual(row)
    })

    it('HR15 a sale that arrives between the reading of the orders and the lookup counts as recorded', async () => {
      const session = await openDrawer(), x = pay('cash', 1000), order = sale(session, [x])
      await applied(close(session))
      const client = pg().client, query = client._query, events: string[] = []
      jest.spyOn(client, '_query').mockImplementation(async function (this: unknown, ...args: any[]) {
        const result = await query.apply(this, args), { sql } = args[1]
        if (sql.startsWith("select metadata->'tally_payments' as payments")) events.push('lookup')
        if (sql.includes("metadata->>'tally_client_id' as client") && !events.length) {
          events.push('orders')
          await applied(order)
          events.push('sale')
        }
        return result
      })
      const closing = submit(session, 1100, { orderIds: [order.payload.clientOrderId], heldPayments: [pay('external', 1, x.clientPaymentId)] })
      const [refused] = (await post([closing])).data.results
      expect(events).toEqual(['orders', 'sale', 'lookup'])
      expect(refused).toMatchObject({ error: { code: 'register_approval_required', data: { variance: { cash: -1000 } } } })
      await settle(session, 1100, closing.payload, { expected: { cash: 2100 }, held: [x] })
    })

    it('HR16 looks up once for all held payments, and never without one', async () => {
      const lookups = watchLookups()
      for (const heldPayments of [undefined, []]) {
        await settle(await openDrawer(), 1100, heldPayments ? { heldPayments } : {}, { expected: { cash: 1100 }, held: heldPayments ?? null })
      }
      expect(lookups).toEqual([])
      const held = [pay('cash', 500), pay('external', 300)]
      await settle(await openDrawer(), 1600, { heldPayments: held }, { expected: { cash: 1600, external: 300 }, held })
      expect(lookups).toEqual([held.map(({ clientPaymentId }) => JSON.stringify([{ clientPaymentId }]))])
    })
  },
})
