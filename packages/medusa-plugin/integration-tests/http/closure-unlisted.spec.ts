import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import type { RegisterClosureSubmitV8Payload, RegisterSessionOpenPayload } from '../../src/modules/tally-register/types'
import { loadSessionFigures } from '../../src/workflows/tally-register-command/figures'
import type { Unlisted } from '../../src/workflows/tally-register-command/unlisted'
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
    const pg = () => container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    const command = <P>(type: string, payload: P, version = 1) =>
      ({ id: randomUUID(), type, version, payload, createdAt: openedAt, deviceId: 'test-register', attempt: 1 })
    async function applied(...commands: unknown[]) {
      const response = await api.post('/tally/v1/commands', { commands }, { headers, validateStatus: () => true })
      expect([response.status, response.data.results?.map(result => result.error ?? result.status)]).toEqual([200, commands.map(() => 'applied')])
      return response.data.results
    }
    async function openDrawer(registerId: string = randomUUID(), version = 1): Promise<Session> {
      const payload = { sessionId: randomUUID(), registerId, openedAt, countedFloatMinor: 1100 }
      await applied(command('register.session.open', payload, version))
      return payload
    }
    /** Reopens the session on its register, which gives it a second id. */
    const resume = (session: Session) => openDrawer(session.registerId, 2)
    /** Closes with the cash the store expects, so no manager is asked and the closure is the given number of its register. */
    async function shut(session: Session, fields: Fields = {}, cash = 1100, number = 1): Promise<string> {
      const closureId = randomUUID()
      const [, { register }] = await applied(
        command('register.session.transition', { sessionId: session.sessionId, status: 'closed', at: closedAt, counted: { cash } }),
        command('register.closure.submit', { closureId, sessionId: session.sessionId, registerId: session.registerId, number, openedAt, closedAt,
          tillExpected: { cash }, counted: { cash }, periodSalesTotalMinor: 1000, periodRefundsTotalMinor: 0,
          perpetualSalesTotalMinor: 1000 * number, perpetualRefundsTotalMinor: 0, unsyncedCount: 0, unsyncedTotalMinor: 0,
          softwareVersion: '1.0', orderIds: [], movementIds: [], ...fields }, 8))
      expect(register.closure.variance).toEqual({ cash: 0 })
      return closureId
    }
    /** A drawer whose register already has one closure, so its next closure is number 2. */
    async function secondDrawer() {
      const first = await openDrawer()
      await shut(first)
      return openDrawer(first.registerId)
    }

    type Leg = { method: 'cash' | 'external'; amountMinor: number; sessionId?: string | null }
    /** A sale of 10.00. A payment names the sale's session, the one given, or none (`null`). */
    async function sell(session: Session, legs: Leg[] = [{ method: 'cash', amountMinor: 1000 }]) {
      const payments = legs.map(({ sessionId = session.sessionId, ...leg }) => ({ clientPaymentId: randomUUID(), ...leg,
        ...(leg.method === 'external' ? { reference: 'outside-reader' } : {}), ...(sessionId ? { sessionId } : {}) }))
      const clientLineId = randomUUID(), clientOrderId = randomUUID()
      const [result] = await applied(command('order.create', {
        clientOrderId, createdAt: openedAt, currency: 'EUR', pricesIncludeTax: true, sessionId: session.sessionId,
        lines: [{ clientLineId, variantId, quantity: 1, unitPriceMinor: 1000 }], subtotalMinor: 840, taxMinor: 160, totalMinor: 1000, payments,
        display: { currency: 'EUR', exponent: 2, taxInclusive: true, subtotalMinor: 1000, discountMinor: 0, taxMinor: 160, totalMinor: 1000,
          orderDiscountMinor: 0, lines: [{ clientLineId, amountMinor: 1000, discounts: [] }] },
        taxByRate: [{ ratePpm: 190000, code: 'VAT', netMinor: 840, taxMinor: 160, grossMinor: 1000 }],
      }, 17))
      return { id: clientOrderId, orderId: result.serverRefs.orderId as string, payments, paymentIds: payments.map(payment => payment.clientPaymentId) }
    }
    type Sold = Awaited<ReturnType<typeof sell>>
    const free: Leg[] = [{ method: 'cash', amountMinor: 1000, sessionId: null }]
    async function refund(session: Session, { orderId }: Sold, status = 'applied') {
      const { data: [order] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'order', fields: ['items.id'], filters: { id: orderId } })
      const clientRefundId = randomUUID()
      await applied(command('order.refund', { clientRefundId, orderId, registerId: session.registerId, sessionId: session.sessionId,
        lines: [{ orderLineId: order.items![0]!.id, quantity: 1, restock: false }], shippingMinor: 0, adjustmentMinor: 0,
        totalMinor: 1000, destination: 'original_method', reason: 'Returned sale', createdAt: openedAt }))
      await pg()('tally_refund').where({ client_refund_id: clientRefundId }).update({ status })
      return { id: clientRefundId, orderId }
    }
    async function move(session: Session, type: 'paid_in' | 'paid_out' | 'no_sale', amountMinor: number) {
      const movementId = randomUUID()
      await applied(command('register.movement.record', { movementId, sessionId: session.sessionId, type, amountMinor, reason: 'test movement', createdAt: openedAt }))
      return { id: movementId, type, amountMinor }
    }
    const change = (sale: Sold, fields: object) => pg()('order').where({ id: sale.orderId }).update(fields)
    const draft = { status: 'draft', is_draft_order: true }
    /** Copies a row by hand, each copy a millisecond newer than the last; a copied sale keeps its till id only when `same`. */
    const copy = (table: string, id: string, count: number, same = false) => pg().raw(`insert into ?? select (jsonb_populate_record(t, jsonb_build_object(
      'id', 'copy_' || i, 'created_at', t.created_at + i * interval '1 millisecond', 'client_refund_id', 'copy_' || i,
      'metadata', (to_jsonb(t)->'metadata') || case when ? then '{}' else jsonb_build_object('tally_client_id', 'copy_' || i) end))).*
      from ?? t cross join generate_series(1, ?::int) i where t.id = ?`, [table, same, table, count, id])

    const detail = async (closureId: string) => (await api.get(`/tally/v1/closures/${closureId}`, { headers })).data.closure
    const list = async (closureId: string): Promise<Unlisted> => (await detail(closureId)).unlisted
    const sold = (sale: Sold, state: string, byMethod: Record<string, number> = { cash: 1000 }, closure = {}) => ({ orderId: sale.orderId, clientOrderId: sale.id,
      displayId: expect.stringMatching(/^\d+$/), createdAt: expect.stringMatching(/^20.*Z$/), state, byMethod, ...closure })
    const paidBack = ({ id, orderId }: { id: string; orderId: string }, state: string, closure = {}) =>
      ({ clientRefundId: id, orderId, createdAt: expect.stringMatching(/^20.*Z$/), state, byMethod: { cash: 1000 }, ...closure })
    const none = { count: 0, byMethod: {}, rows: [] }
    const nothing = { sales: none, refunds: none, movements: { count: 0, rows: [] } }

    it('UL1 lists the sales a closure left out, newest first, also one that arrived after the close', async () => {
      const full = await openDrawer(), counted = await sell(full)
      expect(await list(await shut(full, { orderIds: [counted.id] }, 2100))).toEqual(nothing)
      const session = await openDrawer()
      const missed = await sell(session), split = await sell(session, [{ method: 'cash', amountMinor: 600 }, { method: 'external', amountMinor: 400 }])
      const closureId = await shut(session)
      const late = await sell(session)
      expect(await list(closureId)).toEqual({ ...nothing, sales: { count: 3, byMethod: { cash: 2600, external: 400 },
        rows: [sold(late, 'not_listed'), sold(split, 'not_listed', { cash: 600, external: 400 }), sold(missed, 'not_listed')] } })
    })

    it.each([true, false])('UL2 names the first closure that counts a sale (it is stored first: %s)', async otherFirst => {
      const session = await openDrawer(), other = await secondDrawer(), third = await openDrawer()
      // A payment that names this session isn't counted by the closure that lists its sale.
      const elsewhere = await sell(session, free), named = await sell(session)
      const early = otherFirst ? null : await shut(session)
      const counting = await shut(other, { orderIds: [elsewhere.id, named.id] }, 2100, 2)
      const second = await shut(third, { orderIds: [elsewhere.id] })
      const row = sold(elsewhere, 'counted_elsewhere', undefined, { closureNumber: 2 })
      expect((await list(early ?? await shut(session))).sales).toEqual({ count: 1, byMethod: { cash: 1000 }, rows: [sold(named, 'not_listed'), row] })
      expect(await list(second)).toEqual({ ...nothing, sales: { ...none, rows: [row] } })
      expect(await list(counting)).toEqual(nothing)
    })

    it('UL3 lists a sale the store never finished, once, and none that it finished later or refused', async () => {
      const session = await openDrawer(), parked = await sell(session), unsent = await sell(session), later = await sell(session), refused = await sell(session)
      const again = await sell(session)
      await copy('order', later.orderId, 1, true)
      await pg()('order').where({ id: 'copy_1' }).update({ id: 'finished' })
      await copy('order', refused.orderId, 1, true)
      await change(refused, { status: 'canceled', metadata: pg().raw(`metadata || '{"tally_rejected":true}'`) })
      await pg()('order').where({ id: 'copy_1' }).update({ id: 'draft_of_refused', ...draft })
      await copy('order', again.orderId, 1, true)
      await pg()('order').where({ id: 'copy_1' }).update(draft)
      for (const sale of [unsent, later, again]) await change(sale, draft)
      await change(parked, { status: 'pending' })
      expect(await list(await shut(session, { orderIds: [parked.id, later.id] }, 2100))).toEqual({ ...nothing, sales: { count: 3, byMethod: { cash: 3000 },
        rows: [sold({ ...again, orderId: 'copy_1' }, 'unfinished'), sold(unsent, 'unfinished'), sold(parked, 'unfinished')] } })
    })

    it('UL4 counts what a reopened session received before, and reads its second id as its own', async () => {
      const session = await secondDrawer(), other = await openDrawer(), third = await openDrawer()
      const kept = await sell(session, free), elsewhere = await sell(session, free)
      await move(session, 'paid_in', 300)
      await shut(other, { orderIds: [elsewhere.id] }, 2100)
      const again = await resume(session), bare = await sell(again, free), last = await sell(again), paidIn = await move(again, 'paid_in', 50)
      expect(await list(await shut(again, {}, 2400, 2))).toEqual({ ...nothing, movements: { count: 1, rows: [paidIn] },
        sales: { count: 2, byMethod: { cash: 2000 },
          rows: [sold(last, 'not_listed'), sold(bare, 'not_listed'), sold(elsewhere, 'counted_elsewhere', undefined, { closureNumber: 1 })] } })
      const closureId = await shut(third, { orderIds: [kept.id] })
      expect((await list(closureId)).sales).toEqual({ ...none, rows: [sold(kept, 'counted_elsewhere', undefined, { closureNumber: 2 })] })
    })

    it.each([false, true])("UL5 lists only this session's payment on another session's sale (held: %s)", async held => {
      const session = await openDrawer(), other = await openDrawer()
      const sale = await sell(other, [{ method: 'cash', amountMinor: 600, sessionId: session.sessionId }, { method: 'cash', amountMinor: 400 }])
      const both = await sell(other, [300, 700].map(amountMinor => ({ method: 'cash', amountMinor, sessionId: session.sessionId })))
      const heldPayments = [[sale, 600], [both, 300]].map(([{ paymentIds }, amountMinor]: [Sold, number]) => ({ clientPaymentId: paymentIds[0], method: 'cash', amountMinor }))
      const closureId = await shut(session, held ? { heldPayments } : {}, held ? 2000 : 1100)
      await shut(other, { orderIds: [sale.id, both.id] }, 1500)
      expect(await list(closureId)).toEqual({ ...nothing, sales: held ? { count: 1, byMethod: { cash: 700 }, rows: [sold(both, 'not_listed', { cash: 700 })] }
        : { count: 2, byMethod: { cash: 1600 }, rows: [sold(both, 'not_listed'), sold(sale, 'not_listed', { cash: 600 })] } })
    })

    it('UL6 lists refunds left out, unfinished, or in another closure', async () => {
      const session = await openDrawer(), other = await secondDrawer(), sales: Sold[] = []
      for (let i = 0; i < 5; i++) sales.push(await sell(session))
      const done = await refund(session, sales[0]), missed = await refund(session, sales[1]), elsewhere = await refund(session, sales[2])
      const running = await refund(session, sales[3], 'in_progress'), parked = await refund(session, sales[4], 'needs_admin')
      const closureId = await shut(session, { orderIds: sales.map(sale => sale.id), refundIds: [done.id, parked.id] }, 5100)
      expect(await list(await shut(other, { refundIds: [elsewhere.id] }, 100, 2))).toEqual(nothing)
      expect(await list(closureId)).toEqual({ ...nothing, refunds: { count: 3, byMethod: { cash: 3000 }, rows: [paidBack(parked, 'unfinished'),
        paidBack(running, 'unfinished'), paidBack(elsewhere, 'counted_elsewhere', { closureNumber: 2 }), paidBack(missed, 'not_listed')] } })
    })

    it('UL6 a closure without refund ids counts every applied refund of its session', async () => {
      const session = await openDrawer(), sales = [await sell(session), await sell(session)]
      await refund(session, sales[0])
      const running = await refund(session, sales[1], 'in_progress')
      expect(await list(await shut(session, { orderIds: sales.map(sale => sale.id) }, 2100)))
        .toEqual({ ...nothing, refunds: { count: 1, byMethod: { cash: 1000 }, rows: [paidBack(running, 'unfinished')] } })
    })

    it('UL7 lists the pay-ins and pay-outs left out, and none that was voided', async () => {
      const session = await openDrawer()
      const paidIn = await move(session, 'paid_in', 300), paidOut = await move(session, 'paid_out', 200), listed = await move(session, 'paid_in', 70)
      const voided = await move(session, 'paid_in', 100)
      await move(session, 'no_sale', 0)
      await applied(command('register.movement.void', { movementId: randomUUID(), sessionId: session.sessionId, voids: voided.id, createdAt: openedAt }))
      expect(await list(await shut(session, { movementIds: [listed.id] }, 1170))).toEqual({ ...nothing, movements: { count: 2, rows: [paidOut, paidIn] } })
    })

    it('UL8 lists a sale an admin cancelled or archived, and nothing the closure itself left out', async () => {
      const session = await openDrawer(), canceled = await sell(session), archived = await sell(session)
      const left = await sell(session, [{ method: 'external', amountMinor: 1000 }])
      const part = await sell(session, [{ method: 'external', amountMinor: 400 }, { method: 'cash', amountMinor: 600 }])
      for (const sale of [left, part]) await pg()('tally_terminal_payment').insert({ id: `tterm_${randomUUID()}`, client_payment_id: sale.paymentIds[0],
        amount_minor: 1000, currency_code: 'eur', reader_id: 'tmr_A', state: 'recorded', capture_state: 'uncertain', order_id: sale.orderId })
      await change(canceled, { status: 'canceled' })
      await change(archived, { status: 'archived' })
      const leftOut = { orderIds: [left.id], paymentIds: [left.paymentIds[0], part.paymentIds[0]] }
      expect(await list(await shut(session, { orderIds: [left.id, part.id], leftOut }, 1700))).toEqual({ ...nothing,
        sales: { count: 2, byMethod: { cash: 2000 }, rows: [sold(archived, 'not_listed'), sold(canceled, 'not_listed')] } })
    })

    it('UL9 shows the newest 50 of 60 sales, totals all, and reads them with as many queries as one', async () => {
      const session = await openDrawer(), sale = await sell(session), closureId = await shut(session)
      const query = jest.spyOn(pg().client, 'query')
      const queries = async () => { query.mockClear(); const { sales } = await list(closureId); return { sales, count: query.mock.calls.length } }
      const one = await queries()
      expect([one.sales.count, one.count > 0]).toEqual([1, true])
      await copy('order', sale.orderId, 59)
      const sixty = await queries()
      expect(sixty.count).toBe(one.count)
      expect(sixty.sales).toMatchObject({ count: 60, byMethod: { cash: 60000 } })
      expect(sixty.sales).not.toHaveProperty('more')
      expect(sixty.sales.rows.map(row => row.orderId)).toEqual(Array.from({ length: 50 }, (_, i) => `copy_${59 - i}`))
    })

    it('UL10 answers the closure without the list when the list fails', async () => {
      const session = await openDrawer()
      await sell(session)
      const closureId = await shut(session), { unlisted, ...rest } = await detail(closureId)
      expect(unlisted.sales.count).toBe(1)
      const client = pg().client, query = client.query.bind(client)
      const warn = jest.spyOn(container.resolve(ContainerRegistrationKeys.LOGGER), 'warn')
      jest.spyOn(client, 'query').mockImplementation((connection, statement) => (statement as { sql?: string }).sql?.includes('tally_refund')
        ? Promise.reject(new Error('list query failed')) : query(connection, statement))
      expect(await detail(closureId)).toEqual(rest)
      expect(warn.mock.calls).toEqual([[expect.stringMatching(`^Closure ${closureId} is answered without unlisted: .*list query failed`)]])
    })

    it('UL11/UL12 what is missing adds up per method to the figures with everything listed, and reading changes nothing', async () => {
      const session = await openDrawer(), other = await openDrawer(), guest = await openDrawer()
      const elsewhere = await sell(session, free), listed = await sell(session)
      const split = await sell(session, [{ method: 'cash', amountMinor: 600 }, { method: 'external', amountMinor: 400 }])
      const shared = await sell(guest, [{ method: 'cash', amountMinor: 250, sessionId: session.sessionId }, { method: 'external', amountMinor: 750 }])
      const unfinished = await sell(session)
      await change(unfinished, draft)
      const back = await refund(session, listed), paidIn = await move(session, 'paid_in', 300), paidOut = await move(session, 'paid_out', 200)
      await shut(other, { orderIds: [elsewhere.id] }, 2100)
      const closureId = await shut(session, { orderIds: [listed.id], refundIds: [] }, 2100)
      const state = async () => ({ row: await pg()('tally_register_closure').where({ id: closureId }).first(), figures: await loadSessionFigures(container, session.sessionId) })
      const before = await state(), { sales, refunds, movements } = await list(closureId)
      expect(await state()).toEqual(before)
      const total: Record<string, number> = { ...before.row.expected }
      const add = (byMethod: Record<string, number>, sign = 1) => { for (const [method, amount] of Object.entries(byMethod)) total[method] = (total[method] ?? 0) + sign * amount }
      for (const row of sales.rows) if (row.state === 'not_listed') add(row.byMethod)
      for (const row of refunds.rows) if (row.state === 'not_listed') add(row.byMethod, -1)
      for (const row of movements.rows) add({ cash: row.amountMinor }, row.type === 'paid_in' ? 1 : -1)
      await pg()('tally_register_closure').where({ id: closureId }).update({ order_ids: JSON.stringify([elsewhere, listed, split, shared, unfinished].map(sale => sale.id)),
        refund_ids: JSON.stringify([back.id]), movement_ids: JSON.stringify([paidIn.id, paidOut.id]) })
      expect((await state()).figures!.expected).toEqual(total)
      expect(total).toEqual({ cash: 2050, external: 400 })
    })

    it('UL13 reads at most 1,000 of each kind and says when there are more', async () => {
      const session = await openDrawer(), listed = await sell(session), sale = await sell(session), paidIn = await move(session, 'paid_in', 5)
      const back = await refund(session, listed)
      const closureId = await shut(session, { orderIds: [listed.id], refundIds: [] }, 2100)
      const { id } = await pg()('tally_refund').where({ client_refund_id: back.id }).first('id')
      const kinds = [['order', sale.orderId], ['tally_refund', id], ['tally_register_movement', paidIn.id]]
      for (const [table, row] of kinds) await copy(table, row, 1000)
      const shape = async () => Object.values(await list(closureId)).map(({ rows, ...rest }) => ({ ...rest, rows: rows.length }))
      const full = [{ count: 1000, byMethod: { cash: 1000000 }, rows: 50 }, { count: 1000, byMethod: { cash: 1000000 }, rows: 50 }, { count: 1000, rows: 50 }]
      expect(await shape()).toEqual(full.map(kind => ({ more: true, ...kind })))
      for (const [table] of kinds) await pg()(table).where({ id: 'copy_1000' }).delete()
      expect(await shape()).toEqual(full)
    })

    it("UL14 apart from the list a closure's answer is the recount's", async () => {
      const session = await openDrawer()
      await sell(session)
      const closureId = await shut(session)
      const recount = await api.post(`/tally/v1/closures/${closureId}/recount`, { correctionId: randomUUID(), counted: { cash: 1100 }, reason: 'Second count' }, { headers })
      const { unlisted, ...rest } = await detail(closureId)
      expect(unlisted.sales.count).toBe(1)
      expect(rest).toEqual(recount.data.closure)
    })

    /** The sales list with one row, which is in the totals unless another closure's number is on it. */
    const only = (sale: Sold, state: string, cash = 1000, closureNumber?: number) => ({ ...(closureNumber ? none : { count: 1, byMethod: { cash } }),
      rows: [sold(sale, state, { cash }, closureNumber ? { closureNumber } : {})] })
    const stored = async (closureId: string) => (await pg()('tally_register_closure').where({ id: closureId }).first('expected')).expected

    it("UL15 lists no unfinished sale that the till's own stored figures hold (V1, V2, V7)", async () => {
      const session = await openDrawer(), done = await sell(session), parked = await sell(session)
      await change(parked, draft)
      const closureId = await shut(session, { orderIds: [done.id, parked.id], unsyncedCount: 1 }, 3100)
      expect(await stored(closureId)).toEqual({ cash: 3100 })
      expect(await list(closureId)).toEqual(nothing)
      const third = await sell(session)
      expect(await list(closureId)).toEqual({ ...nothing, sales: only(third, 'not_listed') })
      await change(third, draft)
      expect(await list(closureId)).toEqual({ ...nothing, sales: only(third, 'unfinished') })
      await pg()('order').where({ id: third.orderId }).delete()
      await change(parked, { status: 'completed', is_draft_order: false })
      expect(await list(closureId)).toEqual(nothing)
      expect((await loadSessionFigures(container, session.sessionId))!.expected).toEqual({ cash: 3100 })
    })

    it.each([true, false])("UL16 lists an unfinished refund beside the till's own stored figures only when the closure doesn't name it (named: %s; V3, V4)", async named => {
      const session = await openDrawer(), done = await sell(session), unsynced = await sell(session)
      const parked = await refund(session, done, 'needs_admin')
      await change(unsynced, draft)
      const cash = named ? 2100 : 3100
      const closureId = await shut(session, { orderIds: [done.id, unsynced.id], refundIds: named ? [parked.id] : [], unsyncedCount: 1 }, cash)
      expect(await stored(closureId)).toEqual({ cash })
      expect(await list(closureId)).toEqual(named ? nothing : { ...nothing, refunds: { count: 1, byMethod: { cash: 1000 }, rows: [paidBack(parked, 'unfinished')] } })
    })

    it("UL17 lists what is unfinished when the store's figures were stored, also when the till's are equal (V5, V6)", async () => {
      const first = await openDrawer(), done = await sell(first), parked = await refund(first, done, 'needs_admin')
      const differs = await shut(first, { orderIds: [done.id], refundIds: [parked.id], unsyncedCount: 1, tillExpected: { cash: 1100 } }, 2100)
      expect(await stored(differs)).toEqual({ cash: 2100 })
      expect(await list(differs)).toEqual({ ...nothing, refunds: { count: 1, byMethod: { cash: 1000 }, rows: [paidBack(parked, 'unfinished')] } })
      const second = await openDrawer(), unfinished = await sell(second)
      await change(unfinished, draft)
      const equal = await shut(second, { orderIds: [unfinished.id] })
      expect(await stored(equal)).toEqual({ cash: 1100 })
      expect(await list(equal)).toEqual({ ...nothing, sales: only(unfinished, 'unfinished') })
      // A closure of an older till has no stored expected figures of the store's.
      await pg()('tally_register_closure').where({ id: equal }).update({ expected: null })
      expect(await list(equal)).toEqual(nothing)
    })

    it('UL18 totals an unfinished sale only in the closure that names it (V8)', async () => {
      const session = await openDrawer(), other = await secondDrawer(), sale = await sell(session, free)
      await change(sale, draft)
      const first = await shut(session)
      expect(await list(first)).toEqual({ ...nothing, sales: only(sale, 'unfinished') })
      const second = await shut(other, { orderIds: [sale.id] }, 1100, 2)
      expect(await list(second)).toEqual({ ...nothing, sales: only(sale, 'unfinished') })
      expect(await list(first)).toEqual({ ...nothing, sales: only(sale, 'unfinished', 1000, 2) })
    })

    it('UL18 keeps an unfinished sale without any payment in its own session, also when another closure names it', async () => {
      const session = await openDrawer(), other = await secondDrawer(), empty = await sell(session)
      await change(empty, { ...draft, metadata: pg().raw(`metadata || '{"tally_payments":[]}'`) })
      const first = await shut(session)
      await shut(other, { orderIds: [empty.id] }, 1100, 2)
      expect(await list(first)).toEqual({ ...nothing, sales: { count: 1, byMethod: {}, rows: [sold(empty, 'unfinished', {})] } })
    })

    it('UL19 totals an unfinished sale that two closures name in the one stored first (V9)', async () => {
      const session = await openDrawer(), other = await secondDrawer(), sale = await sell(session, free)
      await change(sale, draft)
      const first = await shut(session, { orderIds: [sale.id] }), second = await shut(other, { orderIds: [sale.id] }, 1100, 2)
      expect(await list(first)).toEqual({ ...nothing, sales: only(sale, 'unfinished') })
      expect(await list(second)).toEqual({ ...nothing, sales: only(sale, 'unfinished', 1000, 1) })
    })

    const mixed: Leg[] = [{ method: 'cash', amountMinor: 600 }, { method: 'cash', amountMinor: 400, sessionId: null }]
    it('UL20 splits an unfinished sale between the session its payment names and the closure that names it (V10)', async () => {
      const session = await openDrawer(), other = await secondDrawer(), sale = await sell(session, mixed)
      await change(sale, draft)
      const first = await shut(session), second = await shut(other, { orderIds: [sale.id] }, 1100, 2)
      expect(await list(first)).toEqual({ ...nothing, sales: only(sale, 'unfinished', 600) })
      expect(await list(second)).toEqual({ ...nothing, sales: only(sale, 'unfinished', 400) })
    })

    it("UL21 shows of a sale another closure counts only the money this closure doesn't count (V11)", async () => {
      const session = await openDrawer(), other = await secondDrawer(), sale = await sell(session, mixed)
      const second = await shut(other, { orderIds: [sale.id] }, 1500, 2), first = await shut(session, { orderIds: [sale.id] }, 1700)
      expect(await list(first)).toEqual({ ...nothing, sales: only(sale, 'counted_elsewhere', 400, 2) })
      expect(await list(second)).toEqual(nothing)
    })

    it('UL22 lists no sale of which nothing is missing, but one without any payment (V12, V13, V14)', async () => {
      const session = await openDrawer(), other = await secondDrawer(), held = await sell(session), empty = await sell(session)
      const left = await sell(session, [{ method: 'external', amountMinor: 1000 }])
      await pg()('tally_terminal_payment').insert({ id: `tterm_${randomUUID()}`, client_payment_id: left.paymentIds[0],
        amount_minor: 1000, currency_code: 'eur', reader_id: 'tmr_A', state: 'recorded', capture_state: 'uncertain', order_id: left.orderId })
      await change(empty, { metadata: pg().raw(`metadata || '{"tally_payments":[]}'`) })
      const closureId = await shut(session, { leftOut: { orderIds: [], paymentIds: left.paymentIds } })
      await shut(other, { heldPayments: [{ clientPaymentId: held.paymentIds[0], method: 'cash', amountMinor: 1000 }] }, 2100, 2)
      expect(await list(closureId)).toEqual({ ...nothing, sales: { count: 1, byMethod: {}, rows: [sold(empty, 'not_listed', {})] } })
    })

    /** The refunds list with one row, which is in the totals unless another closure's number is on it. */
    const onlyBack = (back: { id: string; orderId: string }, state: string, closureNumber?: number) => ({ ...nothing, refunds: {
      ...(closureNumber ? none : { count: 1, byMethod: { cash: 1000 } }), rows: [paidBack(back, state, closureNumber ? { closureNumber } : {})] } })
    /** A register's second session with a sale that its closure lists and an unfinished refund of it, and the first session of another register. */
    async function unfinishedRefund() {
      const other = await openDrawer(), session = await secondDrawer(), sale = await sell(session)
      const back = await refund(session, sale, 'needs_admin')
      return { other, session, back, close: (refundIds: string[] = [], on = session) => shut(on, { orderIds: [sale.id], refundIds }, 2100, 2) }
    }

    it.each([true, false])('UL23 totals an unfinished refund only in the closure that names it (it is stored first: %s; R1, R2, R7)', async namedFirst => {
      const { other, session, back, close } = await unfinishedRefund()
      const early = namedFirst ? null : await close()
      const first = await shut(other, { refundIds: [back.id] }), second = early ?? await close()
      expect(await list(first)).toEqual(onlyBack(back, 'unfinished'))
      expect(await list(second)).toEqual(onlyBack(back, 'unfinished', 1))
      await pg()('tally_refund').where({ client_refund_id: back.id }).update({ status: 'applied' })
      expect(await list(first)).toEqual(nothing)
      expect(await list(second)).toEqual(onlyBack(back, 'counted_elsewhere', 1))
      expect((await loadSessionFigures(container, other.sessionId))!.expected).toEqual({ cash: 100 })
      expect((await loadSessionFigures(container, session.sessionId))!.expected).toEqual({ cash: 2100 })
    })

    it('UL24 totals an unfinished refund that was moved in the closure that named it first (R3)', async () => {
      const other = await openDrawer(), session = await secondDrawer(), sale = await sell(session), back = await refund(other, sale, 'needs_admin')
      const first = await shut(other, { refundIds: [back.id] })
      await pg()('tally_refund').where({ client_refund_id: back.id }).update({ session_id: session.sessionId })
      const second = await shut(session, { orderIds: [sale.id], refundIds: [back.id] }, 2100, 2)
      // The store keeps a refund only in the first closure that names it.
      expect((await pg()('tally_register_closure').where({ id: second }).first('refund_ids')).refund_ids).toEqual([])
      expect(await list(first)).toEqual(onlyBack(back, 'unfinished'))
      expect(await list(second)).toEqual(onlyBack(back, 'unfinished', 1))
    })

    it.each([true, false])('UL25 totals an unfinished refund that no other closure names (its own does: %s; R4, R5)', async named => {
      const { other, back, close } = await unfinishedRefund()
      const first = await shut(other), second = await close(named ? [back.id] : [])
      expect(await list(first)).toEqual(nothing)
      expect(await list(second)).toEqual(onlyBack(back, 'unfinished'))
    })

    it('UL26 totals an unfinished refund made before a reopening in that session, also when a later closure names it (R6)', async () => {
      const { other, session, back, close } = await unfinishedRefund()
      const second = await close([], await resume(session))
      expect(await list(second)).toEqual(onlyBack(back, 'unfinished'))
      const later = await shut(other, { refundIds: [back.id] })
      expect(await list(second)).toEqual(onlyBack(back, 'unfinished'))
      expect(await list(later)).toEqual(onlyBack(back, 'unfinished', 2))
    })

    it("UL27 totals no unfinished refund that another till's own stored figures hold (R8)", async () => {
      const { other, back, close } = await unfinishedRefund()
      const unsynced = await sell(other, [{ method: 'external', amountMinor: 1000 }])
      await change(unsynced, draft)
      const first = await shut(other, { orderIds: [unsynced.id], refundIds: [back.id], unsyncedCount: 1 }, 100), second = await close()
      expect(await stored(first)).toEqual({ cash: 100 })
      expect(await list(first)).toEqual(nothing)
      expect(await list(second)).toEqual(onlyBack(back, 'unfinished', 1))
    })

    it('UL28 totals of two unfinished refunds only the one that no other closure names (R1, R5)', async () => {
      const { other, session, back } = await unfinishedRefund(), sale = await sell(session), unnamed = await refund(session, sale, 'needs_admin')
      await shut(other, { refundIds: [back.id] })
      const { refunds } = await list(await shut(session, { refundIds: [] }, 1100, 2))
      expect(refunds).toEqual({ count: 1, byMethod: { cash: 1000 },
        rows: [paidBack(unnamed, 'unfinished'), paidBack(back, 'unfinished', { closureNumber: 1 })] })
    })
  },
})
