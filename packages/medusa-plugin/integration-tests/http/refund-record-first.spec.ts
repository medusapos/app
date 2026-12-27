import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, FeatureFlag, Modules } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import { TALLY_LEDGER_MODULE } from '../../src/modules/tally-ledger'
import type TallyLedgerModuleService from '../../src/modules/tally-ledger/service'
import { commandFingerprint } from '../../src/workflows/tally-order-create/fingerprint'
import tallyPosRoles from '../../src/scripts/tally-pos-roles'
import { seed } from './seed'
import { fakeStripe, installFakeStripeFetch } from '../fake-stripe'

jest.setTimeout(240000)
const openedAt = '2026-01-01T08:00:00.000Z'
const built = '../../.medusa/server/src'

type Row = Record<string, any>
type Rows = { data: Row[] }

// RBAC on, so the manager check (ADR 0026 decision 7) runs for real; registered before the runner reads medusa-config.
FeatureFlag.setFlag('rbac', true)

medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app'),
  env: { MEDUSA_FF_RBAC: 'true' },
  testSuite: ({ api, getContainer }) => {
    let container: MedusaContainer
    let headers: Record<string, string>
    let data: Awaited<ReturnType<typeof seed>>

    async function login(roleId?: string) {
      const email = `refund-${randomUUID()}@example.com`
      const password = 'integration-test-password'
      const user = await container.resolve(Modules.USER).createUsers({ email })
      const auth = container.resolve(Modules.AUTH)
      const { authIdentity, error } = await auth.register('emailpass', { body: { email, password } })
      expect(error).toBeUndefined()
      await auth.updateAuthIdentities({ id: authIdentity!.id, app_metadata: { user_id: user.id } })
      if (roleId) await container.resolve(ContainerRegistrationKeys.LINK).create({
        [Modules.USER]: { user_id: user.id }, [Modules.RBAC]: { rbac_role_id: roleId } })
      const response = await api.post('/auth/user/emailpass', { email, password })
      expect(response.status).toBe(200)
      return { Authorization: `Bearer ${response.data.token}`, 'X-Tally-Protocol': '1' }
    }
    beforeEach(async () => {
      container = getContainer()
      data = await seed(container)
      headers = await login('role_super_admin')
    })
    afterEach(() => jest.restoreAllMocks())

    function command<P>(type: string, payload: P, version = 1) {
      return { id: randomUUID(), type, version, payload, createdAt: openedAt, deviceId: 'test-refund', attempt: 1 }
    }
    function post(commands: unknown[], as = headers) {
      return api.post('/tally/v1/commands', { commands }, { headers: as, validateStatus: () => true })
    }
    async function applied(commands: unknown[]) {
      const response = await post(commands)
      expect(response.data.results?.map(result => result.status)).toEqual(commands.map(() => 'applied'))
      return response.data.results
    }
    /**
     * An open session and a 10.00 EUR sale of variant A in it, paid card 6.00 + cash 4.00 (or all cash). A till discount
     * (gross, as v3 sends it) comes off the line and the cash, with the sale's tax after it.
     */
    async function tillSale(cashOnly = false, discount?: { minor: number; taxMinor: number }, registerId: string = randomUUID()) {
      const session = { sessionId: randomUUID(), registerId }
      const cardId = randomUUID()
      const cashId = randomUUID()
      const clientLineId = randomUUID()
      const d = discount?.minor ?? 0, totalMinor = 1000 - d, taxMinor = discount?.taxMinor ?? 160
      const payments = cashOnly ? [{ clientPaymentId: cashId, method: 'cash', amountMinor: totalMinor, tenderedMinor: 1200, changeMinor: 1200 - totalMinor }]
        : [{ clientPaymentId: cardId, method: 'card', amountMinor: 600 },
          { clientPaymentId: cashId, method: 'cash', amountMinor: totalMinor - 600, tenderedMinor: 500, changeMinor: 1100 - totalMinor }]
      const sale = command('order.create', {
        clientOrderId: randomUUID(), createdAt: openedAt, currency: 'EUR', pricesIncludeTax: true, sessionId: session.sessionId,
        lines: [{ clientLineId, variantId: data.variantA, quantity: 1, unitPriceMinor: 1000, ...(d ? { discountMinor: d } : {}) }],
        ...(d ? { discountMinor: d } : {}), subtotalMinor: totalMinor - taxMinor, taxMinor, totalMinor, payments,
        display: { currency: 'EUR', exponent: 2, taxInclusive: true, subtotalMinor: 1000, discountMinor: d, taxMinor,
          totalMinor, orderDiscountMinor: 0, lines: [{ clientLineId, amountMinor: totalMinor,
            discounts: d ? [{ discountId: 'd', label: 'Till discount', amountMinor: d }] : [] }] },
        taxByRate: [{ ratePpm: 190000, code: 'VAT', netMinor: totalMinor - taxMinor, taxMinor, grossMinor: totalMinor }],
      }, 3)
      const [, created] = await applied([command('register.session.open', { ...session, openedAt, countedFloatMinor: 100 }), sale])
      const orderId = created.serverRefs.orderId as string
      const { data: [order] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({
        entity: 'order', fields: ['items.id'], filters: { id: orderId } }) as unknown as Rows
      return { ...session, sale, orderId, lineId: order.items[0].id as string, cardId, cashId }
    }
    function refund(till: Pick<Awaited<ReturnType<typeof tillSale>>, 'orderId' | 'registerId' | 'sessionId' | 'lineId'>, payload: Record<string, unknown> = {}) {
      return command('order.refund', { clientRefundId: randomUUID(), orderId: till.orderId, registerId: till.registerId,
        sessionId: till.sessionId, lines: [{ orderLineId: till.lineId, quantity: 1, restock: true }], shippingMinor: 0,
        adjustmentMinor: 0, totalMinor: 1000, destination: 'original_method', reason: 'Wrong size', createdAt: openedAt, ...payload })
    }
    async function medusaRefunds(orderId: string) {
      const { data: [order] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'order',
        fields: ['payment_collections.payments.id', 'payment_collections.payments.refunds.id', 'payment_collections.payments.refunds.amount'],
        filters: { id: orderId } }) as unknown as Rows
      return (order.payment_collections as Row[]).flatMap(collection => (collection.payments as Row[]).flatMap(payment =>
        (payment.refunds as Row[]).map(entry => ({ paymentId: payment.id, amount: Number(entry.amount) }))))
    }
    async function returns(orderId: string) {
      const { data: rows } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'return',
        fields: ['id', 'status', 'location_id', 'items.quantity', 'items.received_quantity', 'items.damaged_quantity'],
        filters: { order_id: orderId } }) as unknown as Rows
      return rows
    }
    async function stockA() {
      const { data: [level] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'inventory_level',
        fields: ['stocked_quantity'], filters: { inventory_item_id: data.inventoryA, location_id: data.berlinId } }) as unknown as Rows
      return Number(level.stocked_quantity)
    }
    const commandRow = (id: string) => container.resolve(ContainerRegistrationKeys.PG_CONNECTION)('tally_command').where({ id }).first()
    const resolve = async (id: string, ...args: string[]) => {
      const script = require(`${built}/scripts/tally-ledger-resolve`) as typeof import('../../src/scripts/tally-ledger-resolve')
      await script.default({ container, args: [id, ...args] } as never)
    }
    async function twoOfA(quantity = 2, d = 0, countedFloatMinor = 100, externalMinor = 0,
      card?: { clientPaymentId: string; method: string; reference?: string }) {
      const session = { sessionId: randomUUID(), registerId: randomUUID() }, clientLineId = randomUUID()
      const totalMinor = 1000 * quantity - d, netMinor = Math.round(totalMinor * 100 / 119), taxMinor = totalMinor - netMinor
      const cashMinor = totalMinor - externalMinor
      const sale = command('order.create', { clientOrderId: randomUUID(), createdAt: openedAt, currency: 'EUR', pricesIncludeTax: true,
        sessionId: session.sessionId, lines: [{ clientLineId, variantId: data.variantA, quantity, unitPriceMinor: 1000, ...(d ? { discountMinor: d } : {}) }],
        ...(d ? { discountMinor: d } : {}), subtotalMinor: netMinor, taxMinor, totalMinor,
        payments: card ? [{ ...card, amountMinor: 1000 }, { clientPaymentId: randomUUID(), method: 'cash', amountMinor: totalMinor - 1000 }]
          : [...(externalMinor ? [{ clientPaymentId: randomUUID(), method: 'external', amountMinor: externalMinor }] : []),
            { clientPaymentId: randomUUID(), method: 'cash', amountMinor: cashMinor, tenderedMinor: cashMinor, changeMinor: 0 }],
        display: { currency: 'EUR', exponent: 2, taxInclusive: true, subtotalMinor: 1000 * quantity, discountMinor: d, taxMinor,
          totalMinor, orderDiscountMinor: 0, lines: [{ clientLineId, amountMinor: totalMinor,
            discounts: d ? [{ discountId: 'd', label: 'Till discount', amountMinor: d }] : [] }] },
        taxByRate: [{ ratePpm: 190000, code: 'VAT', netMinor, taxMinor, grossMinor: totalMinor }] }, 3)
      const [, created] = await applied([command('register.session.open', { ...session, openedAt, countedFloatMinor }), sale])
      const orderId = created.serverRefs.orderId as string
      const { data: [order] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({
        entity: 'order', fields: ['items.id'], filters: { id: orderId } }) as unknown as Rows
      return { ...session, clientOrderId: sale.payload.clientOrderId, orderId, lineId: order.items[0].id as string }
    }
    async function webSale() {
      const till = await tillSale()
      const { data: [order] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'order',
        fields: ['metadata', 'payment_collections.payments.id'], filters: { id: till.orderId } }) as unknown as Rows
      await knexOf()('order').where({ id: till.orderId }).update({ metadata: JSON.stringify(
        Object.fromEntries(Object.entries(order.metadata).filter(([key]) => !key.startsWith('tally_')))) })
      return { ...till, paymentId: order.payment_collections[0].payments[0].id as string }
    }
    type Workflow = typeof import('../../src/workflows/tally-order-refund/workflow')
    function paused(step: 'moneyStep' | 'receiveStep' | 'requestReturn' | 'cancelOrphanReturn', dies = false) {
      const workflow = require(`${built}/workflows/tally-order-refund/workflow`) as Workflow
      const original = workflow[step] as (...args: unknown[]) => Promise<unknown>
      let entered!: () => void, release!: () => void
      const reached = new Promise<void>(resolve => { entered = resolve })
      const gate = new Promise<void>(resolve => { release = resolve })
      jest.spyOn(workflow, step).mockImplementationOnce((async (...args: unknown[]) => {
        entered()
        await gate
        if (dies) throw new Error('dead run: the step never ran')
        return original(...args)
      }) as never)
      return { reached, release }
    }
    const knexOf = () => container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    const ageClaim = (id: string) => knexOf()('tally_command').where({ id }).update({ updated_at: knexOf().raw("now() - interval '1 hour'") })
    // The backends holding the order's refund lock (takeOrderLock's two keys) in this database; `waiting`: blocked on a row lock.
    const lockHolders = async (orderId: string, waiting = false): Promise<number[]> => (await knexOf().raw(`select l.pid from pg_locks l
      join pg_stat_activity a on a.pid = l.pid where l.locktype = 'advisory' and l.granted and l.objsubid = 2
      and l.database = (select oid from pg_database where datname = current_database()) and l.classid = hashtext('tally_refund')::oid
      and l.objid = hashtext(?)::oid${waiting ? " and a.wait_event_type = 'Lock'" : ''}`, [orderId])).rows.map((r: Row) => r.pid)
    async function untilHeld(orderId: string, waiting = false) {
      for (let n = 0; n < 150; n++) {
        const pids = await lockHolders(orderId, waiting)
        if (pids.length) return pids
        await new Promise(done => setTimeout(done, 100))
      }
      throw new Error(`No run holds order ${orderId}'s refund lock`)
    }
    // #573: ends the backend holding the order's lock (a dead run's trx) and waits until the lock is free.
    async function terminateHolder(orderId: string) {
      const pids = await lockHolders(orderId)
      expect(pids).toHaveLength(1)
      expect((await knexOf().raw('select pg_terminate_backend(?) as ended', [pids[0]])).rows[0].ended).toBe(true)
      for (let n = 0; n < 50 && (await lockHolders(orderId)).length; n++) await new Promise(done => setTimeout(done, 100))
      expect(await lockHolders(orderId)).toEqual([])
    }
    // The refund row and its command, byte for byte.
    const bytes = async (commandId: string) => Promise.all(['tally_refund t where command_id', 'tally_command t where id'].map(async from =>
      (await knexOf().raw(`select row_to_json(t)::text as json from ${from} = ?`, [commandId])).rows[0]?.json))
    const splitSale = () => twoOfA(3, 0, undefined, undefined, { clientPaymentId: randomUUID(), method: 'card' })
    const cashRefund = (till: Awaited<ReturnType<typeof splitSale>>) => refund(till, { destination: 'cash' })
    const askedQuantity = (lineId: string, quantity: number) => knexOf()('order_item').where({ item_id: lineId })
      .update({ return_requested_quantity: quantity, raw_return_requested_quantity: { value: String(quantity), precision: 20 } })
    async function expectNoRefund(orderId: string, stock: number) {
      expect(await knexOf()('tally_refund').where({ order_id: orderId })).toEqual([])
      expect(await medusaRefunds(orderId)).toEqual([])
      expect(await returns(orderId)).toEqual([])
      expect(await stockA()).toBe(stock)
    }

    type Refund = ReturnType<typeof refund>
    const record = (id: string) => knexOf()('tally_refund').where({ command_id: id })
    const cmd = (id: string) => knexOf()('tally_command').where({ id })
    async function cashierLogin() {
      await tallyPosRoles({ container, args: [] })
      const [role] = await container.resolve(Modules.RBAC).listRbacRoles({ name: 'POS cashier' })
      return login(role.id)
    }
    async function busy(order: Refund, as = headers) {
      const reply = await post([order], as)
      expect([reply.status, reply.data]).toEqual([409, { code: 'in_progress', id: order.id }])
    }
    async function unchanged(order: Refund, as: Record<string, string>) {
      const before = await bytes(order.id)
      await busy(order, as)
      expect(await bytes(order.id)).toEqual(before)
    }
    async function interrupt(order: Refund) {
      const stock = await stockA(), pause = paused('receiveStep', true), first = post([order])
      try {
        await pause.reached
        await terminateHolder(order.payload.orderId)
      } finally { pause.release() }
      const reply = await first
      expect([reply.status, reply.data.code]).toEqual([503, 'transient'])
      expect(await commandRow(order.id)).toMatchObject({ status: 'in_progress' })
      const row = await record(order.id).first()
      expect(row).toMatchObject({ status: 'in_progress', received_at: null })
      expect(await effects(order.payload.orderId)).toEqual([[], [expect.objectContaining({ id: row.return_id, status: 'requested' })], stock])
    }
    const effects = async (id: string) => [await medusaRefunds(id), await returns(id), await stockA()]
    async function settled(id: string, stock: number, quantity = 1, amounts = [10]) {
      expect((await medusaRefunds(id)).map(part => part.amount).sort((a, b) => a - b)).toEqual(amounts)
      expect(await returns(id)).toEqual([expect.objectContaining({ status: 'received',
        items: [expect.objectContaining({ received_quantity: quantity })] })])
      expect(await stockA()).toBe(stock + quantity)
    }

    it.each(['till', 'web'])('F1 a cashier sees an unfinished %s refund until a manager finishes it', async origin => {
      const till = origin === 'web' ? await webSale() : await tillSale(), order = refund(till)
      const cashier = await cashierLogin(), stock = await stockA()
      await interrupt(order)
      const pending = await effects(till.orderId)
      await unchanged(order, cashier)
      await cmd(order.id).update({ updated_at: knexOf().fn.now() })
      await unchanged(order, cashier)
      await ageClaim(order.id)
      const sale = () => knexOf()('order').where({ id: till.orderId })
      const saved = await sale().first('deleted_at', 'status')
      for (const fields of [{ deleted_at: new Date() }, { status: 'canceled' }]) {
        await sale().update(fields)
        await unchanged(order, cashier)
        await sale().update(saved)
      }
      const session = () => knexOf()('tally_register_session').where({ id: till.sessionId })
      await session().update({ status: 'closed' })
      await unchanged(order, cashier)
      await session().update({ status: 'open' })
      expect(await effects(till.orderId)).toEqual(pending)
      const [result] = await applied([order])
      if (origin === 'web') expect(result.refund).toMatchObject({ ownPaymentMinor: 1000 })
      await settled(till.orderId, stock)
    })

    it.each(['missing command', 'parked record'])('F2/F3 a cashier can resend a refund with a %s', async state => {
      const till = await tillSale(), order = refund(till), cashier = await cashierLogin()
      await interrupt(order)
      const pending = await effects(till.orderId)
      if (state === 'missing command') {
        await cmd(order.id).del()
        const [before] = await bytes(order.id)
        await busy(order, cashier)
        expect((await bytes(order.id))[0]).toBe(before)
        expect(await commandRow(order.id)).toMatchObject({ status: 'in_progress', result: null })
      } else {
        await record(order.id).update({ status: 'needs_admin' })
        await unchanged(order, cashier)
        expect((await post([order])).data).toMatchObject({ code: 'needs_admin', reason: 'park_unrecorded' })
        expect(await commandRow(order.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { reason: 'park_unrecorded' } })
      }
      expect(await effects(till.orderId)).toEqual(pending)
    })

    it('F4 a cashier gets the recorded refund when its command can be claimed', async () => {
      const till = await tillSale(), order = refund(till), cashier = await cashierLogin(), stock = await stockA()
      const [result] = await applied([order]), [row] = await bytes(order.id)
      await cmd(order.id).update({ status: 'in_progress', result: null, updated_at: knexOf().fn.now() })
      await unchanged(order, cashier)
      await ageClaim(order.id)
      for (const state of ['stale', 'missing']) {
        if (state === 'missing') await cmd(order.id).del()
        expect((await post([order], cashier)).data.results).toEqual([result])
        expect(await commandRow(order.id)).toMatchObject({ status: 'applied', result })
        expect((await bytes(order.id))[0]).toBe(row)
      }
      // Change the record after the cashier's first read, before the read under the order lock.
      await cmd(order.id).del()
      const ledger = container.resolve<TallyLedgerModuleService>(TALLY_LEDGER_MODULE), claim = ledger.claim.bind(ledger)
      jest.spyOn(ledger, 'claim').mockImplementationOnce(async input => {
        await record(order.id).update({ status: 'needs_admin' })
        return claim(input)
      })
      await busy(order, cashier)
      expect(await commandRow(order.id)).toMatchObject({ status: 'in_progress' })
      expect(await record(order.id).first()).toMatchObject({ status: 'needs_admin' })
      await settled(till.orderId, stock)
    })

    it('F5 a cashier leaves the first copy’s claim alone before its refund is recorded', async () => {
      const till = await splitSale(), order = cashRefund(till), stock = await stockA(), cashier = await cashierLogin()
      const hold = await knexOf().transaction()
      await hold('tally_register_session').where({ id: till.sessionId }).forUpdate().first()
      const first = post([order])
      try {
        await untilHeld(till.orderId, true)
        expect(await commandRow(order.id)).toMatchObject({ status: 'in_progress' })
        await unchanged(order, cashier)
        await ageClaim(order.id)
        await unchanged(order, cashier)
        await expectNoRefund(till.orderId, stock)
      } finally { await hold.rollback() }
      expect((await first).data.results[0].status).toBe('applied')
      await settled(till.orderId, stock)
    })

    it('F6 a cashier reusing a refund id gets the same answer as the manager', async () => {
      const till = await tillSale(), order = refund(till), cashier = await cashierLogin(), stock = await stockA()
      await interrupt(order)
      const other = { ...order, id: randomUUID() }, row = await record(order.id).first()
      await unchanged(other, cashier)
      expect(await commandRow(other.id)).toBeUndefined()
      await applied([order])
      expect((await post([other], cashier)).data.results).toEqual([{ id: other.id, status: 'rejected', error: {
        code: 'invalid_payload', message: `clientRefundId: ${order.payload.clientRefundId} is already refund ${row.id}` } }])
      expect(await commandRow(other.id)).toBeUndefined()
      await settled(till.orderId, stock)
    })

    it.each(['resend', 'resume'])('F7 a lost connection leaves the refund listed and ready for %s', async action => {
      const restore = installFakeStripeFetch()
      try {
        fakeStripe.reset()
        let card: { clientPaymentId: string; method: string; reference: string } | undefined
        if (action === 'resend') {
          fakeStripe.addReader('tmr_A', { location: 'tml_test' })
          const clientPaymentId = randomUUID()
          const { data: collect } = await api.post('/tally/v1/terminal/collect', { clientPaymentId, amountMinor: 1000,
            currency: 'eur', readerId: 'tmr_A' }, { headers })
          fakeStripe.present('tmr_A', '4242424242424242')
          const query = new URLSearchParams({ clientPaymentId, paymentIntentId: collect.paymentIntentId })
          expect((await api.get(`/tally/v1/terminal/status?${query}`, { headers })).data.state).toBe('authorized')
          card = { clientPaymentId, method: 'external', reference: collect.paymentIntentId }
        }
        const till = await twoOfA(3, 0, undefined, undefined, card), stock = await stockA(), quantity = card ? 3 : 1
        const order = refund(till, { lines: [{ orderLineId: till.lineId, quantity, restock: true }], totalMinor: quantity * 1000 })
        await interrupt(order)
        const row = await record(order.id).first()
        const { listParkedRefunds } = require(`${built}/workflows/tally-order-refund/admin`) as typeof import('../../src/workflows/tally-order-refund/admin')
        expect((await listParkedRefunds(container)).interrupted).toEqual([expect.objectContaining({ id: row.id, command_id: order.id })])
        if (card) {
          expect(row.medusa_refunds.map(part => part.totalMinor)).toEqual([1000, 2000])
          expect((await applied([order]))[0].refund.byMethod).toEqual({ external: 1000, cash: 2000 })
          expect(fakeStripe.counters.refunds).toBe(1)
        } else await resolve(order.id, 'resume')
        expect(await commandRow(order.id)).toMatchObject({ status: 'applied' })
        await settled(till.orderId, stock, quantity, card ? [10, 20] : [10])
      } finally { restore() }
    })

    it('F8 an older copy cannot write a refund under a stored refusal', async () => {
      const till = await twoOfA(3), stock = await stockA(), order = refund(till)
      const hold = await knexOf().transaction()
      await hold.raw('lock table tally_refund in share mode')
      const first = post([order])
      let refusal: Row, saved: string[]
      try {
        const waiting = async () => (await hold.raw(`select pid from pg_locks where database =
          (select oid from pg_database where datname = current_database()) and relation = 'tally_refund'::regclass
          and mode = 'RowExclusiveLock' and not granted`)).rows
        for (let n = 0; n < 150 && !(await waiting()).length; n++) await new Promise(done => setTimeout(done, 100))
        expect(await waiting()).toHaveLength(1)
        await terminateHolder(till.orderId)
        await ageClaim(order.id)
        await askedQuantity(till.lineId, 3)
        refusal = (await post([order])).data
        expect(refusal.results).toEqual([expect.objectContaining({ status: 'rejected', released: true, error: expect.objectContaining({ code: 'quantity_exceeds' }) })])
        saved = await bytes(order.id)
      } finally { await hold.rollback() }
      const reply = await first
      expect([reply.status, reply.data]).toEqual([409, { code: 'in_progress', id: order.id }])
      await askedQuantity(till.lineId, 0)
      expect((await post([order])).data).toEqual(refusal)
      expect(await bytes(order.id)).toEqual(saved)
      await expectNoRefund(till.orderId, stock)
      await applied([refund(till, { lines: [{ orderLineId: till.lineId, quantity: 3, restock: true }], totalMinor: 3000 })])
      await settled(till.orderId, stock, 3, [30])
    })

    it.each(['finished', 'taken over'])('F8 the insert waits for a command being %s', async state => {
      const till = await tillSale(), order = refund(till), stock = await stockA()
      const hold = await knexOf().transaction()
      const ledger = container.resolve<TallyLedgerModuleService>(TALLY_LEDGER_MODULE), assertClaim = ledger.assertClaim.bind(ledger)
      const change = state === 'finished' ? { status: 'rejected', result: { id: order.id, status: 'rejected',
        error: { code: 'quantity_exceeds', message: 'No units remain.' } } } : { claim_token: randomUUID() }
      jest.spyOn(ledger, 'assertClaim').mockImplementationOnce(async (id, token) => {
        await assertClaim(id, token)
        await hold('tally_command').where({ id, claim_token: token }).update(change)
      })
      const first = post([order])
      try {
        const { rows: [{ pid }] } = await hold.raw('select pg_backend_pid() as pid')
        const waiting = async () => (await knexOf().raw(`select pid from pg_stat_activity where datname = current_database()
          and query ilike 'insert%tally_refund%' and ? = any(pg_blocking_pids(pid))`, [pid])).rows
        for (let n = 0; n < 150 && !(await waiting()).length; n++) await new Promise(done => setTimeout(done, 100))
        expect(await waiting()).toHaveLength(1)
        await hold.commit()
      } finally { if (!hold.isCompleted()) await hold.rollback() }
      const reply = await first
      expect([reply.status, reply.data]).toEqual([409, { code: 'in_progress', id: order.id }])
      expect(await commandRow(order.id)).toMatchObject(change)
      await expectNoRefund(till.orderId, stock)
    })

    it.each([false, true])('F9 a takeover before the record leaves the units available (quantity refused %s)', async refused => {
      const till = await splitSale(), order = cashRefund(till), stock = await stockA()
      const hold = await knexOf().transaction()
      await hold('tally_register_session').where({ id: till.sessionId }).forUpdate().first()
      const first = post([order])
      try {
        await untilHeld(till.orderId, true)
        await ageClaim(order.id)
        await busy(order)
        if (refused) await askedQuantity(till.lineId, 3)
      } finally { await hold.rollback() }
      const reply = await first
      if (refused) {
        expect(reply.data.results[0]).toMatchObject({ status: 'rejected', error: { code: 'quantity_exceeds' } })
        expect(reply.data.results[0]).not.toHaveProperty('released')
        await askedQuantity(till.lineId, 0)
      } else expect([reply.status, reply.data]).toEqual([409, { code: 'in_progress', id: order.id }])
      expect(await commandRow(order.id)).toBeUndefined()
      await expectNoRefund(till.orderId, stock)
      await applied([order])
      await settled(till.orderId, stock)
    })

    // Let PostgreSQL answer the cashier's first read, then hold that answer until the other writer finishes.
    function afterFirstRefundRead(order: Refund, betweenLooks: () => Promise<void>) {
      const client = knexOf().client, query = client.query.bind(client)
      const spy = jest.spyOn(client, 'query').mockImplementation(async (connection, input: Row) => {
        const answer = await query(connection, input)
        if (input.sql?.startsWith('select') && input.sql.includes('from "tally_refund"') &&
          input.bindings.includes(order.payload.clientRefundId)) {
          spy.mockRestore()
          await betweenLooks()
        }
        return answer
      })
    }

    it.each([['F10', 'applied'], ['F11', 'needs_admin']])('%s the manager finishes as %s between the cashier’s reads', async (_, status) => {
      const till = await twoOfA(2), order = refund(till), stock = await stockA(), cashier = await cashierLogin()
      if (status === 'needs_admin') {
        const workflow = require(`${built}/workflows/tally-order-refund/workflow`) as Workflow
        jest.spyOn(workflow, 'receiveStep').mockRejectedValueOnce(new Error('Receipt interrupted'))
      }
      const hold = await knexOf().transaction()
      await hold('tally_register_session').where({ id: till.sessionId }).forUpdate().first()
      const first = post([order])
      let saved: Awaited<ReturnType<typeof bytes>> | undefined
      try {
        await untilHeld(till.orderId, true)
        afterFirstRefundRead(order, async () => {
          await hold.rollback()
          await first
          saved = await bytes(order.id)
        })
        const cashierReply = await post([order], cashier)
        expect(saved).toBeDefined()
        const managerReply = await first
        expect(await bytes(order.id)).toEqual(saved)
        const again = await post([order], cashier)
        expect([cashierReply.status, cashierReply.data]).toEqual([again.status, again.data])
        if (status === 'applied') {
          expect(managerReply.data.results[0].status).toBe('applied')
          expect([cashierReply.status, cashierReply.data.results]).toEqual([200, [{ ...managerReply.data.results[0], status: 'duplicate' }]])
          expect((await post([order])).data).toEqual(cashierReply.data)
          await settled(till.orderId, stock)
        } else {
          expect([managerReply.status, managerReply.data.code]).toEqual([409, 'needs_admin'])
          expect([cashierReply.status, cashierReply.data]).toEqual([409, managerReply.data])
          expect(await medusaRefunds(till.orderId)).toEqual([])
          expect(await stockA()).toBe(stock)
        }
        expect(await record(order.id)).toEqual([expect.objectContaining({ status })])
        expect(await bytes(order.id)).toEqual(saved)
      } finally {
        if (!hold.isCompleted()) await hold.rollback()
        await first
      }
    })

    it.each(['stored refusal', 'other running command'])('F12 a cashier finds a %s without a refund record', async state => {
      const till = await twoOfA(), order = refund(till), cashier = await cashierLogin(), stock = await stockA()
      let saved: Awaited<ReturnType<typeof bytes>> | undefined
      afterFirstRefundRead(order, async () => {
        const refused = state === 'stored refusal'
        await knexOf()('tally_command').insert({ id: order.id, type: refused ? 'order.refund' : 'order.create',
          fingerprint: 'a'.repeat(64), claim_token: randomUUID(), status: refused ? 'rejected' : 'in_progress',
          result: refused ? { id: order.id, status: 'rejected', error: { code: 'quantity_exceeds', message: 'No units remain.' } } : null })
        saved = await bytes(order.id)
      })
      const reply = await post([order], cashier)
      expect([reply.status, reply.data.results]).toEqual([200, [expect.objectContaining({ id: order.id, status: 'rejected',
        error: expect.objectContaining({ code: 'forbidden', message: 'Only a manager may refund a sale.' }) })]])
      expect(await bytes(order.id)).toEqual(saved)
      await expectNoRefund(till.orderId, stock)
    })

    it('F13 another refund id cannot displace an interrupted record', async () => {
      const till = await twoOfA(3), order = refund(till), stock = await stockA()
      await interrupt(order)
      const [original] = await bytes(order.id), pending = await effects(till.orderId)
      await cmd(order.id).del()
      await busy({ ...order, payload: { ...order.payload, clientRefundId: randomUUID() } })
      expect(await record(order.id).select('client_refund_id')).toEqual([{ client_refund_id: order.payload.clientRefundId }])
      expect((await bytes(order.id))[0]).toBe(original)
      expect(await effects(till.orderId)).toEqual(pending)
      await ageClaim(order.id)
      await resolve(order.id, 'resume')
      expect(await commandRow(order.id)).toMatchObject({ status: 'applied' })
      expect(await record(order.id)).toEqual([expect.objectContaining({ client_refund_id: order.payload.clientRefundId, status: 'applied' })])
      await settled(till.orderId, stock)
    })

    it('F14 release waits for the insert after the client loses its connection', async () => {
      const till = await twoOfA(3), order = refund(till), stock = await stockA()
      const hold = await knexOf().transaction()
      await hold('tally_refund').insert({ id: 'tref_blocker', client_refund_id: order.payload.clientRefundId, command_id: 'blocker',
        order_id: 'order_blocker', session_id: till.sessionId, status: 'in_progress', lines: '[]', shipping_minor: 0, adjustment_minor: 0,
        total_minor: 0, cash_rounding_minor: 0, reason: 'block the unique index', by_method: '{}', refunds: '[]', medusa_refunds: '[]' })
      const { rows: [{ pid }] } = await hold.raw('select pg_backend_pid() as pid')
      const waiter = async (blocker: number) => {
        for (let n = 0; n < 150; n++) {
          const { rows } = await knexOf().raw(`select pid, query from pg_stat_activity where datname = current_database()
            and ? = any(pg_blocking_pids(pid))`, [blocker])
          if (rows.length) return rows[0]
          await new Promise(done => setTimeout(done, 100))
        }
        throw new Error(`No backend waited for ${blocker}`)
      }
      const client = knexOf().client, query = client.query.bind(client)
      let lose!: () => void
      const lost = new Promise<void>(done => { lose = done })
      const spy = jest.spyOn(client, 'query').mockImplementation((connection: Row, input: Row) => {
        const answer = query(connection, input)
        if (!input.sql?.startsWith('insert into tally_refund')) return answer
        return Promise.race([answer, lost.then(() => {
          const error = new Error('Connection terminated unexpectedly')
          connection.__knex__disposed = error
          connection.connection.stream.destroy()
          throw error
        })])
      })
      const first = post([order])
      try {
        const insert = await waiter(pid)
        expect(insert.query).toMatch(/^insert into tally_refund/i)
        lose()
        expect((await waiter(insert.pid)).query).toMatch(/tally_command/i)
      } finally {
        await hold.rollback()
        await first
        spy.mockRestore()
      }
      const reply = await first
      expect([reply.status, reply.data.code]).toEqual([503, 'transient'])
      expect(await commandRow(order.id)).toMatchObject({ status: 'in_progress' })
      expect(await record(order.id)).toEqual([expect.objectContaining({ status: 'in_progress' })])
      expect(await effects(till.orderId)).toEqual([[], [], stock])
      await ageClaim(order.id)
      await resolve(order.id, 'resume')
      expect(await commandRow(order.id)).toMatchObject({ status: 'applied' })
      await settled(till.orderId, stock)
    })

    it('F15 a failed record lookup during release leaves the claim intact', async () => {
      const till = await twoOfA(3), order = refund(till), stock = await stockA()
      const pause = paused('receiveStep', true), first = post([order])
      let saved: Awaited<ReturnType<typeof bytes>>
      const failure = new Error('Connection terminated unexpectedly')
      const log = jest.spyOn(container.resolve(ContainerRegistrationKeys.LOGGER), 'error')
      try {
        await pause.reached
        await terminateHolder(till.orderId)
        saved = await bytes(order.id)
        // Knex transaction clients inherit the query method from the dialect prototype.
        const dialect = Object.getPrototypeOf(knexOf().client), query = dialect.query
        jest.spyOn(dialect, 'query').mockImplementation(function (this: unknown, connection, input: Row) {
          if (input.sql?.startsWith('select "id" from "tally_refund"') && input.bindings.includes(order.id)) throw failure
          return query.call(this, connection, input)
        })
      } finally { pause.release() }
      const reply = await first
      expect([reply.status, reply.data.code]).toEqual([503, 'transient'])
      expect(log).toHaveBeenCalledWith(`Could not release command ${order.id}.`, failure)
      expect(await bytes(order.id)).toEqual(saved)
      expect(await commandRow(order.id)).toMatchObject({ status: 'in_progress' })
      expect(await medusaRefunds(till.orderId)).toEqual([])
      expect(await stockA()).toBe(stock)
    })

    // #1992: a cashier's refund that the store doesn't know is refused for good, so a late copy of it pays nothing.
    const refusedForGood = (id: string) => ({ id, status: 'rejected', released: true, error: { code: 'forbidden',
      message: 'The login that sent this refund may not refund. Nothing was paid back. A manager must make the refund again.' } })
    const answer = async (order: Refund, as = headers) => {
      const reply = await post([order], as)
      return [reply.status, reply.data]
    }
    async function expectRefused(order: Refund, as = headers) {
      expect(await answer(order, as)).toEqual([200, expect.objectContaining({ results: [refusedForGood(order.id)] })])
      expect(await commandRow(order.id)).toMatchObject({ type: 'order.refund', status: 'rejected', result: refusedForGood(order.id) })
    }
    // Runs `during` once, before the next claim or before the next stored outcome.
    function before(step: 'claim' | 'complete', during: () => Promise<unknown>) {
      const ledger = container.resolve<TallyLedgerModuleService>(TALLY_LEDGER_MODULE)
      const original = (ledger[step] as (...args: unknown[]) => Promise<unknown>).bind(ledger)
      const spy = jest.spyOn(ledger, step).mockImplementationOnce((async (...args: unknown[]) => {
        await during()
        return original(...args)
      }) as never)
      return spy
    }
    // The manager's copy, stopped after its claim and before its refund record.
    async function claimedOnly(order: Refund) {
      const hold = await knexOf().transaction()
      await hold('tally_register_session').where({ id: order.payload.sessionId }).forUpdate().first()
      const reply = post([order])
      const finish = async () => {
        if (!hold.isCompleted()) await hold.rollback()
        return (await reply).data.results?.[0]
      }
      try {
        await untilHeld(order.payload.orderId, true)
        expect(await commandRow(order.id)).toMatchObject({ status: 'in_progress' })
        expect(await record(order.id)).toEqual([])
      } catch (error) {
        await finish()
        throw error
      }
      return finish
    }

    it('L1 a refund refused for a cashier stays refused for the manager’s late copy, and a new command pays once', async () => {
      const till = await twoOfA(), order = refund(till), cashier = await cashierLogin(), stock = await stockA()
      await expectRefused(order, cashier)
      const saved = await bytes(order.id)
      await expectRefused(order)
      await expectRefused(order, cashier)
      await expectNoRefund(till.orderId, stock)
      await applied([{ ...order, id: randomUUID() }])
      await expectRefused(order)
      expect(await bytes(order.id)).toEqual(saved)
      await settled(till.orderId, stock)
    })

    it('L2 a cashier waits when the manager’s copy claims between the look and the claim', async () => {
      const till = await twoOfA(), order = refund(till), cashier = await cashierLogin(), stock = await stockA()
      let finish: Awaited<ReturnType<typeof claimedOnly>> | undefined
      before('claim', async () => { finish = await claimedOnly(order) })
      try {
        await busy(order, cashier)
        expect(finish).toBeDefined()
        expect(await commandRow(order.id)).toMatchObject({ status: 'in_progress', result: null })
      } finally { await finish?.() }
      expect(await commandRow(order.id)).toMatchObject({ status: 'applied' })
      await settled(till.orderId, stock)
    })

    it('L3 a cashier gets the recorded refund when the manager’s copy finishes between the look and the claim', async () => {
      const till = await twoOfA(), order = refund(till), cashier = await cashierLogin(), stock = await stockA()
      let result: Row | undefined
      before('claim', async () => { [result] = await applied([order]) })
      const reply = await post([order], cashier)
      expect(result).toBeDefined()
      expect([reply.status, reply.data.results]).toEqual([200, [{ ...result, status: 'duplicate' }]])
      expect(await commandRow(order.id)).toMatchObject({ status: 'applied', result })
      await settled(till.orderId, stock)
    })

    it('L4 the manager’s copy waits while the refusal is being stored, then gets it', async () => {
      const till = await twoOfA(), order = refund(till), cashier = await cashierLogin(), stock = await stockA()
      let during: unknown
      before('complete', async () => { during = await answer(order) })
      await expectRefused(order, cashier)
      expect(during).toEqual([409, { code: 'in_progress', id: order.id }])
      await expectRefused(order)
      await expectNoRefund(till.orderId, stock)
    })

    it('L5 nothing is stored when another command records the refund between the look and the claim', async () => {
      const till = await twoOfA(3), order = refund(till), cashier = await cashierLogin(), stock = await stockA()
      const other = { ...order, id: randomUUID() }
      let saved: Awaited<ReturnType<typeof bytes>> | undefined
      before('claim', async () => {
        await interrupt(order)
        saved = await bytes(order.id)
      })
      await busy(other, cashier)
      expect(saved).toBeDefined()
      expect(await commandRow(other.id)).toBeUndefined()
      expect(await bytes(order.id)).toEqual(saved)
      await applied([order])
      await settled(till.orderId, stock)
    })

    // Row 8: the other command holds the order's refund lock here, so the refusal takes no lock.
    it('L5b a refund id sent under a new command is refused while the first command runs without a record', async () => {
      const till = await twoOfA(), order = refund(till), cashier = await cashierLogin(), stock = await stockA()
      const other = { ...order, id: randomUUID() }, finish = await claimedOnly(order)
      try { await expectRefused(other, cashier) } finally { await finish() }
      expect(await commandRow(order.id)).toMatchObject({ status: 'applied' })
      await expectRefused(other)
      await settled(till.orderId, stock)
    })

    it('L6 a refused command does not take another payload', async () => {
      const till = await twoOfA(), order = refund(till), cashier = await cashierLogin(), stock = await stockA()
      await expectRefused(order, cashier)
      const saved = await bytes(order.id)
      expect((await post([{ ...order, payload: { ...order.payload, reason: 'Another reason' } }])).data.results).toEqual([
        expect.objectContaining({ id: order.id, status: 'rejected', error: expect.objectContaining({ code: 'idempotency_mismatch' }) })])
      expect(await bytes(order.id)).toEqual(saved)
      await expectNoRefund(till.orderId, stock)
    })

    it('L7 a cashier gets the refusal already stored for this refund', async () => {
      const till = await twoOfA(), order = refund(till), cashier = await cashierLogin(), stock = await stockA()
      await askedQuantity(till.lineId, 2)
      const manager = await answer(order), saved = await bytes(order.id)
      expect(manager).toEqual([200, expect.objectContaining({ results: [expect.objectContaining({ status: 'rejected', released: true,
        error: expect.objectContaining({ code: 'quantity_exceeds' }) })] })])
      expect(await answer(order, cashier)).toEqual(manager)
      expect(await bytes(order.id)).toEqual(saved)
      await expectNoRefund(till.orderId, stock)
    })

    it('L8 a refusal that cannot be stored is not given', async () => {
      const till = await twoOfA(), order = refund(till), cashier = await cashierLogin(), stock = await stockA()
      const complete = before('complete', async () => { throw new Error('Database unavailable') })
      const reply = await post([order], cashier)
      expect(complete).toHaveBeenCalledTimes(1)
      expect([reply.status, reply.data.code]).toEqual([503, 'transient'])
      expect(await commandRow(order.id)).toBeUndefined()
      await applied([order])
      await settled(till.orderId, stock)
    })

    it('L9 a claim left behind before the refusal was stored ends after its lease', async () => {
      const till = await twoOfA(), order = refund(till), cashier = await cashierLogin(), stock = await stockA()
      await cmd(order.id).insert({ id: order.id, type: order.type, status: 'in_progress', claim_token: randomUUID(),
        fingerprint: commandFingerprint(order as unknown as Parameters<typeof commandFingerprint>[0]) })
      await unchanged(order, headers)
      await ageClaim(order.id)
      await unchanged(order, cashier)
      await applied([order])
      await settled(till.orderId, stock)
    })

    it('L10 a cashier waits when the other copy gives its claim back during the claim, and nothing is stored', async () => {
      const till = await twoOfA(), order = refund(till), cashier = await cashierLogin(), stock = await stockA()
      const ledger = container.resolve<TallyLedgerModuleService>(TALLY_LEDGER_MODULE)
      let released = false
      before('claim', async () => {
        const held = await ledger.claim({ id: order.id, type: order.type,
          fingerprint: commandFingerprint(order as unknown as Parameters<typeof commandFingerprint>[0]) })
        if (!held.claimed) throw new Error('The other copy did not get the claim')
        const retrieve = ledger.retrieveTallyCommand.bind(ledger)
        jest.spyOn(ledger, 'retrieveTallyCommand').mockImplementationOnce((async (...args: Parameters<typeof retrieve>) => {
          await ledger.release(order.id, held.claimToken)
          released = true
          return retrieve(...args)
        }) as never)
      })
      await busy(order, cashier)
      expect(released).toBe(true)
      expect(await commandRow(order.id)).toBeUndefined()
      await applied([order])
      await settled(till.orderId, stock)
    })
  },
})
