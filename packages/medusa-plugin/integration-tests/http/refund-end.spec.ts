import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { ContainerRegistrationKeys, FeatureFlag, Modules } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import { fakeStripe } from '../fake-stripe'
import { moneyNotSentHarness } from './money-not-sent-harness'

jest.setTimeout(240000)
FeatureFlag.setFlag('rbac', true)

const TILL_MESSAGE = 'A manager ended this refund in the store. Nothing was paid or returned for it. If the customer is still owed money, start a new refund.'
const REST = "The rest includes this refund's amount for the units that came back and any shipping or adjustment in it. Take off any money or store credit already given back for it. If other goods were given instead of those units, or a fee or delivery charge was added to the order, take off what they cost too, less any extra money the customer paid for them. If nothing is left, pay nothing."
const REQUESTED = 'A return that is only requested puts its units into stock when it is received.'
const WHO = 'Sam', WHY = 'covered by another refund'

// #1985: `tally-ledger-resolve <commandId> end <who> <reason…>`. Refund A is one unit of a sale of 3 × 10.00, stopped before its goods were received.
medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app'), env: { MEDUSA_FF_RBAC: 'true' },
  testSuite: ({ api, getContainer }) => {
    const { db, command, sell, refund, goodwill, open, row, ledger, send, result, resolve, baseline, medusa, stripe, snapshot, adminRefund, never, age } =
      moneyNotSentHarness({ api, getContainer })
    type Sale = Awaited<ReturnType<typeof sell>>
    type Item = ReturnType<typeof refund>
    const steps = () => require('../../.medusa/server/src/workflows/tally-order-refund/workflow') as typeof import('../../src/workflows/tally-order-refund/workflow')
    const execute = () => require('../../.medusa/server/src/workflows/tally-order-refund/execute') as typeof import('../../src/workflows/tally-order-refund/execute')
    const figures = (sale: Sale) => (require('../../.medusa/server/src/workflows/tally-register-command/figures') as
      typeof import('../../src/workflows/tally-register-command/figures')).loadSessionFigures(getContainer(), sale.sessionId)
    const cashSale = () => sell(3, 1000, 0)
    const unit = (sale: Sale) => refund(sale, 1, 1000)
    const returns = (sale: Sale) => db()('return').where({ order_id: sale.orderId })
    const theReturn = (id: string) => db()('return').where({ id }).first()
    const setRow = (item: Item, fields: Record<string, unknown>) => db()('tally_refund').where({ command_id: item.id }).update(fields)
    let headers: Record<string, string>, location: string
    beforeEach(async () => {
      const { email } = await db()('user').whereLike('email', 'refund-%@example.com').first('email')
      const login = await api.post('/auth/user/emailpass', { email, password: 'integration-test-password' })
      headers = { Authorization: `Bearer ${login.data.token}` }
      location = (await db()('stock_location').where({ name: 'Berlin' }).first('id')).id
    })
    async function post(url: string, body: Record<string, unknown> = {}) {
      const response = await api.post(url, body, { headers })
      expect(response.status).toBe(200)
      return response.data
    }
    const items = (id: string, quantity: number) => ({ items: [{ id, quantity }] })
    async function receive(id: string, lineId: string, quantity: number) {
      await post(`/admin/returns/${id}/receive`)
      if (quantity) await post(`/admin/returns/${id}/receive-items`, items(lineId, quantity))
      await post(`/admin/returns/${id}/receive/confirm`)
    }
    async function askAgain(sale: Sale, id: string) {
      await post(`/admin/returns/${id}/receive`)
      await post(`/admin/returns/${id}/request-items`, items(sale.lineId, 1))
      await post(`/admin/returns/${id}/request`)
    }
    async function deleteReturn(id: string) {
      await post(`/admin/returns/${id}/receive`)
      expect((await api.delete(`/admin/returns/${id}/request`, { headers })).status).toBe(200)
    }
    async function adminReturn(sale: Sale, quantity = 1) {
      const { return: { id } } = await post('/admin/returns', { order_id: sale.orderId, location_id: location })
      await post(`/admin/returns/${id}/request-items`, items(sale.lineId, quantity))
      await post(`/admin/returns/${id}/request`)
      await receive(id, sale.lineId, quantity)
      return id as string
    }
    async function stop(sale: Sale, item = unit(sale), step: 'return' | 'receive' = 'return') {
      const fail = jest.spyOn(steps(), step === 'return' ? 'findOwnOpenReturn' : 'receiveStep').mockRejectedValueOnce(new Error('interrupted'))
      expect(await send(item)).toMatchObject({ id: item.id, code: 'needs_admin', reason: 'admin_check' })
      expect(fail).toHaveBeenCalledTimes(1)
      fail.mockRestore()
      expect(await row(item.id)).toMatchObject({ status: 'needs_admin', return_id: step === 'return' ? null : expect.any(String),
        received_at: null, money_started_at: null })
      return item
    }
    /** A stopped after its return was requested; `own` is that return. */
    async function requested(sale: Sale, item = unit(sale)) {
      await stop(sale, item, 'receive')
      return { item, own: (await row(item.id)).return_id as string }
    }
    const beginOwn = async (sale: Sale, item: Item) => steps().beginReturn(getContainer(), {
      orderId: sale.orderId, locationId: location, note: 'Wrong size', refundRowId: (await row(item.id)).id })
    async function stock() {
      const levels = await db()('inventory_level').where({ location_id: location }).select('stocked_quantity')
      return levels.reduce((total, level) => total + Number(level.stocked_quantity), 0)
    }
    async function effects(sale: Sale) {
      return { stock: await stock(), returns: (await returns(sale)).map(r => [r.id, r.status, Boolean(r.deleted_at)]).sort(),
        money: (await medusa(sale)).map(r => [r.id, Number(r.amount)]), stripe: stripe(sale) }
    }
    const paid = async (sale: Sale) => (await medusa(sale)).reduce((sum, part) => sum + Number(part.amount), 0)
    /** Everything the store holds about the order, byte for byte. */
    async function everything(sale: Sale) {
      const order = { order_id: sale.orderId }, table = (name: string) => db()(name).where(order).orderBy('id')
      return { ...await snapshot(sale), effects: await effects(sale), order: await db()('order').where({ id: sale.orderId }).first(),
        returns: await table('return'), items: await db()('return_item').whereIn('return_id', returns(sale).select('id')).orderBy('id'),
        changes: await table('order_change'), lines: await table('order_item'), summaries: await table('order_summary'), credits: await table('order_credit_line') }
    }
    async function printed(run: () => Promise<unknown>) {
      const log = jest.spyOn(getContainer().resolve(ContainerRegistrationKeys.LOGGER), 'info')
      try {
        await run()
        return log.mock.calls.map(([text]) => text).join('\n')
      } finally { log.mockRestore() }
    }
    const end = (item: Item) => resolve(item.id, 'end', WHO, ...WHY.split(' '))
    // A Medusa workflow can throw a plain object, which rejects.toThrow doesn't take for an error.
    const failure = (run: () => Promise<unknown>) => run().then(() => undefined, error => error as Error)

    async function refused(sale: Sale, item: { id: string }, reason: RegExp, words = [WHO, WHY]) {
      const before = await everything(sale), entry = await ledger(item.id)
      expect((await failure(() => resolve(item.id, 'end', ...words)))?.message).toMatch(reason)
      expect(await everything(sale)).toEqual(before)
      expect(await ledger(item.id)).toEqual(entry)
    }

    /** Ends the refund and checks all that `end` may and may not change. `released` are its own returns that Medusa must let go, `putBack` its cancelled fulfillments. */
    async function ended(sale: Sale, item: Item, released: string[] = [], hits: string[] = [], putBack: string[] = []) {
      const before = await everything(sale), prior = await row(item.id), entry = await ledger(item.id)
      const provider = jest.spyOn(globalThis, 'fetch'), money = jest.spyOn(steps(), 'moneyStep'), goods = jest.spyOn(steps(), 'receiveStep')
      const text = await printed(() => hits.length ? resolve(item.id, 'end', WHO, 'other-money', ...WHY.split(' ')) : end(item))
      for (const call of [provider, money, goods]) {
        expect(call).not.toHaveBeenCalled()
        call.mockRestore()
      }
      const after = await everything(sale)
      const kept = <T extends { returns: unknown[][] }>(all: T) => ({ ...all, returns: all.returns.filter(([id]) => !released.includes(id as string)) })
      expect(kept(after.effects)).toEqual(kept(before.effects))
      for (const id of released) {
        const { status, deleted_at, canceled_at } = await theReturn(id)
        expect(status === 'canceled' ? canceled_at : deleted_at).toEqual(expect.any(Date))
        expect(text).toContain(`Its own return ${id} was cancelled in Medusa.`)
      }
      if (!released.length) {
        const { tally: _tally, commands: _commands, ...rest } = before
        expect(after).toMatchObject(rest)
        expect(text).not.toContain('was cancelled in Medusa.')
      }
      // Every other refund of the order stays as it was.
      expect(after.tally).toEqual(before.tally.filter(part => part.id !== prior.id))
      expect(await row(item.id)).toBeUndefined()
      const stored = { id: item.id, status: 'rejected', released: true, error: { code: 'platform_error', message: TILL_MESSAGE,
        data: { platformCode: 'TALLY_ADMIN_REJECTED', platformMessage: TILL_MESSAGE, orderId: sale.orderId } } }
      expect(await ledger(item.id)).toEqual({ ...entry, status: 'rejected', result: stored, updated_at: expect.any(Date),
        needs_admin_reason: { ...entry.needs_admin_reason, ended: { who: WHO, reason: WHY, at: expect.any(String), refund: JSON.parse(JSON.stringify(prior)),
          ...(hits.length ? { otherMoney: expect.arrayContaining(hits) } : {}) } } })
      for (const part of [prior.id, item.id, sale.orderId, `ended by ${WHO}: ${WHY}`, 'This command moved no money and no stock.'])
        expect(text).toContain(part)
      const returnThem = `If the customer was already paid for these goods and no return in Medusa holds them, return them in Medusa Admin without a refund before anyone refunds them again. ${REQUESTED}`
      const goodsAdvice = putBack.length ? `If the customer was already paid for these goods, settle only this refund's units in Medusa Admin before anyone refunds them again. Medusa put the units of cancelled fulfillment ${putBack.join(' and ')} back into stock when it was cancelled: don't return those, take this refund's units among them off the order with an order edit, unless one already did. Return those that are part of another fulfillment that still stands, without a refund, unless a return in Medusa already holds them. ${REQUESTED}` : returnThem
      const shipping = "If the customer was already paid for its shipping or adjustment, don't refund that again."
      const card = 'A refund in Medusa Admin on a card payment sends the money again.'
      const hasGoods = prior.lines.length > 0, hasOther = !hasGoods || Number(prior.shipping_minor) !== 0 || Number(prior.adjustment_minor) !== 0
      expect(text.includes(goodsAdvice)).toBe(hasGoods)
      expect(text.includes(putBack.length ? returnThem : "don't return those")).toBe(false)
      expect(text.includes(shipping)).toBe(hasOther)
      expect(text.endsWith([...(hasGoods ? [goodsAdvice] : []), ...(hasOther ? [shipping] : []), card].join(' '))).toBe(true)
      expect(await send(item)).toEqual({ results: [stored] })
      expect((await everything(sale)).effects).toEqual(after.effects)
      return text
    }

    /** The till refunds `quantity` units: received and paid once. */
    async function refunds(sale: Sale, quantity: number, unitMinor = 1000) {
      const start = await stock(), before = await paid(sale), item = refund(sale, quantity, quantity * unitMinor)
      expect(await result(item)).toMatchObject({ status: 'applied', refund: { totalMinor: quantity * unitMinor } })
      expect(await result(item)).toMatchObject({ status: 'duplicate' })
      expect(await stock()).toBe(start + quantity)
      expect(await paid(sale)).toBeCloseTo(before + quantity * unitMinor / 100, 2)
      expect(await theReturn((await row(item.id)).return_id)).toMatchObject({ status: 'received' })
      return item
    }
    /** Resumes it into `goods_returned`. The message names `end`, or `same` when that can record the goods. */
    async function goodsParked(item: Item, words = 'end <who> <reason>') {
      await resolve(item.id, 'resume')
      const entry = await ledger(item.id)
      expect(entry).toMatchObject({ status: 'needs_admin', needs_admin_reason: { reason: 'goods_returned' } })
      expect(entry.needs_admin_reason.message).toContain(`tally-ledger-resolve ${item.id} ${words}`)
      return entry.needs_admin_reason.message as string
    }

    it('E1 (rows 1, 2): ends a refund with no return, and the till then refunds all three units once', async () => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale)
      expect(await result(refund(sale, 3, 3000))).toMatchObject({ status: 'rejected' })
      await ended(sale, item)
      expect(await effects(sale)).toEqual({ stock: start, returns: [], money: [], stripe: [] })
      await refunds(sale, 3)
      expect(await paid(sale)).toBe(30)
      expect(await stock()).toBe(start + 3)
    })

    /** An amount without goods goes straight to the money step, so its start is taken back by hand. */
    async function amountOnly(sale: Sale, minor = 500) {
      const item = await never(sale, false, goodwill(sale, minor, 'original_method'))
      const { medusa_refunds } = await row(item.id)
      await setRow(item, { money_started_at: null, medusa_refunds: JSON.stringify(medusa_refunds.map(part => ({ ...part, startedAt: null }))) })
      return item
    }

    it('E1 (row 25): ends a refund without goods', async () => {
      const sale = await cashSale(), item = await amountOnly(sale)
      await ended(sale, item)
      expect(await effects(sale)).toMatchObject({ returns: [], money: [] })
      await refunds(sale, 3)
    })

    /** An Admin return that received a unit an hour ago. */
    async function oldReturn(sale: Sale) {
      const id = await adminReturn(sale)
      expect(await db()('order_change').where({ return_id: id }).update({ confirmed_at: db().raw("confirmed_at - interval '1 hour'") })).toBeGreaterThan(0)
      return id
    }

    it('E3 (#2008): Medusa Admin paid it and had its goods before it began, so `end` names `same`', async () => {
      const sale = await cashSale(), start = await stock(), back = await oldReturn(sale), item = await stop(sale)
      const money = await adminRefund(sale, 10, sale.system), run = `tally-ledger-resolve ${item.id}`
      await refused(sale, item, new RegExp(`record it: run ${run} receive, or run ${run} return <returnId> same when a return in Medusa already has them, then run ${run} apply <medusaRefundId>\\. If it is not,`))
      await resolve(item.id, 'return', back, 'same')
      await resolve(item.id, 'apply', money)
      expect(await row(item.id)).toMatchObject({ status: 'applied', return_id: back, received_at: expect.any(Date) })
      expect(await result(item)).toMatchObject({ status: 'duplicate' })
      expect(await effects(sale)).toEqual({ stock: start + 1, returns: [[back, 'received', false]], money: [[money, 10]], stripe: [] })
    })

    it('E4 (#2008): the same for a refund without goods names `apply` alone', async () => {
      const sale = await cashSale()
      await oldReturn(sale)
      const item = await amountOnly(sale), run = `tally-ledger-resolve ${item.id}`
      await adminRefund(sale, 5, sale.system)
      await refused(sale, item, new RegExp(`in exactly its amount on that payment, record it: run ${run} apply <medusaRefundId>\\. If it is not, run .* other-money <reason>\\. If it is this refund's money in another amount, or receive can't record the goods, leave this refund parked\\. Nothing written\\.$`))
    })

    it('E2 (row 3): cancels its own requested return, and all three units can be refunded', async () => {
      const sale = await cashSale(), start = await stock(), { item, own } = await requested(sale)
      await ended(sale, item, [own])
      expect(await theReturn(own)).toMatchObject({ status: 'canceled', canceled_at: expect.any(Date) })
      expect(await stock()).toBe(start)
      await refunds(sale, 3)
      expect(await paid(sale)).toBe(30)
      expect(await stock()).toBe(start + 3)
    })

    it.each(['begun', 'begun and recorded', 'orphan', 'being received'])('E2 (row 4): cancels its own open return (%s)', async state => {
      const sale = await cashSale(), start = await stock()
      let item: Item, own: string
      if (state === 'being received') {
        ({ item, own } = await requested(sale))
        await post(`/admin/returns/${own}/receive`)
      } else {
        item = await stop(sale)
        own = await beginOwn(sale, item)
        if (state === 'begun and recorded') await setRow(item, { return_id: own })
        if (state === 'orphan') expect(await db()('order_change').where({ return_id: own }).update({ deleted_at: new Date() })).toBe(1)
        expect(await theReturn(own)).toMatchObject({ status: 'open', deleted_at: null })
      }
      await ended(sale, item, [own])
      expect(await stock()).toBe(start)
      expect(await db()('order_change').where({ return_id: own }).whereIn('status', ['pending', 'requested']).whereNull('deleted_at')).toEqual([])
      await refunds(sale, 3)
    })

    it.each(['cancelled', 'deleted', 'missing'])('E2 (row 30): its own return was %s before anything came back', async state => {
      const sale = await cashSale(), { item, own } = await requested(sale)
      if (state === 'deleted') await deleteReturn(own)
      else await post(`/admin/returns/${own}/cancel`)
      if (state === 'missing') await setRow(item, { return_id: 'return_missing' })
      expect((await row(item.id)).return_id).toBe(state === 'missing' ? 'return_missing' : own)
      await ended(sale, item)
      // Medusa keeps counting the unit of a deleted return, so only two are left then.
      if (state === 'deleted') expect(await result(refund(sale, 3, 3000))).toMatchObject({ status: 'rejected' })
      await refunds(sale, state === 'deleted' ? 2 : 3)
    })

    it('E2: its own return was finished in Admin with no unit; the parked message names end', async () => {
      const sale = await cashSale(), start = await stock(), { item, own } = await requested(sale)
      await receive(own, sale.lineId, 0)
      const { status } = await theReturn(own)
      expect(['received', 'partially_received']).toContain(status)
      if (status === 'received') expect(await goodsParked(item)).toContain('was finished in Medusa with fewer units than this refund has.')
      await ended(sale, item, [own])
      expect(await stock()).toBe(start)
      await refunds(sale, 3)
    })

    it('E3 (row 5): another till refund covered the unit', async () => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale), other = await refunds(sale, 1)
      const covered = await row(other.id), entry = await ledger(other.id)
      await goodsParked(item)
      expect(await result(refund(sale, 2, 2000))).toMatchObject({ status: 'rejected' })
      await ended(sale, item)
      expect(await row(other.id)).toEqual(covered)
      expect(await ledger(other.id)).toEqual(entry)
      expect(await result(refund(sale, 3, 3000))).toMatchObject({ status: 'rejected' })
      await refunds(sale, 2)
      expect(await paid(sale)).toBe(30)
      expect(await stock()).toBe(start + 3)
    })

    it.each([false, true])('E3 (rows 6, 7): Medusa Admin returned and paid the unit (marked other before: %s)', async other => {
      const [sale, plain] = [await cashSale(), await cashSale()], start = await stock(), item = await stop(sale)
      const back = await adminReturn(sale), money = await adminRefund(sale, 10, sale.system)
      await goodsParked(item, `return ${back} same`)
      if (other) await resolve(item.id, 'return', back, 'other')
      expect(await reviewMoney(sale, item, [unrecordedMoney(sale.system!, '10.00')])).toContain(`Medusa shows 10.00 refunded on payment ${sale.system} that no till refund or baseline records; this command left it as it is.`)
      expect(await effects(sale)).toEqual({ stock: start + 1, returns: [[back, 'received', false]], money: [[money, 10]], stripe: [] })
      // The next till refund gets the answer of an order that Admin refunded and the till never touched.
      await adminReturn(plain)
      await adminRefund(plain, 10, plain.system)
      const [next, control] = [await send(unit(sale)), await send(unit(plain))]
      const answer = ({ results: [first], ...rest }: { results: any[] }) => ({ ...rest, status: first.status, code: first.error?.code, total: first.refund?.totalMinor })
      expect(control.results).toHaveLength(1)
      expect(answer(next)).toEqual(answer(control))
      expect(await paid(sale)).toBe(await paid(plain))
    })

    it("E3 (row 26): another parked refund stays as it is, and its resume sees the ended refund's unit as free", async () => {
      const sale = await cashSale(), start = await stock(), other = await stop(sale, refund(sale, 2, 2000)), { item, own } = await requested(sale)
      expect(await goodsParked(other)).toContain(`Return ${own} belongs to till refund`)
      const parked = await row(other.id), entry = await ledger(other.id)
      await ended(sale, item, [own])
      expect(await row(other.id)).toEqual(parked)
      expect(await ledger(other.id)).toEqual(entry)
      await resolve(other.id, 'resume')
      expect(await row(other.id)).toMatchObject({ status: 'applied' })
      await refunds(sale, 1)
      expect(await paid(sale)).toBe(30)
      expect(await stock()).toBe(start + 3)
    })

    const goodsBack = (own: string, words = '1 of its 1 units') => new RegExp(`can't be ended: its own return ${own} brought back ${words}\\. .* Nothing written\\.$`)
    it('E4 (row 8): refuses once its goods are recorded', async () => {
      const sale = await cashSale(), { item } = await requested(sale)
      await resolve(item.id, 'receive')
      expect(await row(item.id)).toMatchObject({ status: 'needs_admin', received_at: expect.any(Date) })
      await refused(sale, item, new RegExp(`its goods are already recorded\\. .*tally-ledger-resolve ${item.id} resume.*tally-ledger-resolve ${item.id} apply`))
      // The mark alone is enough, whatever Medusa shows.
      const second = await stop(sale)
      await setRow(second, { received_at: new Date() })
      await refused(sale, second, /its goods are already recorded/)
    })

    it.each(['received', 'requested again', 'deleted', 'not on the row'])('E4 (row 9): refuses when its own return brought the unit back (%s)', async state => {
      const sale = await cashSale(), start = await stock(), { item, own } = await requested(sale)
      await receive(own, sale.lineId, 1)
      if (state === 'requested again') await askAgain(sale, own)
      if (state === 'deleted') await deleteReturn(own)
      if (state === 'not on the row') await setRow(item, { return_id: null })
      expect(await theReturn(own)).toMatchObject(state === 'requested again' ? { status: 'requested' } : state === 'deleted' ? { deleted_at: expect.any(Date) } : { status: 'received' })
      await refused(sale, item, goodsBack(own))
      expect(await stock()).toBe(start + 1)
    })

    it.each(['partly received', 'deleted'])('E4 (row 9): refuses when one of its two units came back (%s)', async state => {
      const sale = await cashSale(), { item, own } = await requested(sale, refund(sale, 2, 2000))
      await receive(own, sale.lineId, 1)
      if (state === 'deleted') await deleteReturn(own)
      await refused(sale, item, goodsBack(own, '1 of its 2 units'))
      await refused(sale, item, state === 'deleted' ? /leave this refund parked and settle the rest in Medusa Admin/ : /Receive the rest in Medusa Admin, then run .* resume\. If the rest does not come back, leave this refund parked/)
    })

    it('Z12: refuses end after both units came back on separate receipts', async () => {
      const sale = await cashSale(), start = await stock(), { item, own } = await requested(sale, refund(sale, 2, 2000))
      await receive(own, sale.lineId, 1)
      await receive(own, sale.lineId, 1)
      await refused(sale, item, new RegExp(`its own return ${own} brought back 2 of its 2 units\\. Run tally-ledger-resolve ${item.id} resume: it pays`))
      expect(await effects(sale)).toEqual({ stock: start + 2, returns: [[own, 'partially_received', false]], money: [], stripe: [] })
    })

    it('E4 (row 10): refuses after the Admin return was recorded with same', async () => {
      const sale = await cashSale(), item = await stop(sale), back = await adminReturn(sale)
      await goodsParked(item, `return ${back} same`)
      await resolve(item.id, 'return', back, 'same')
      await refused(sale, item, /its goods are already recorded/)
    })

    const moneyStarted = /its money has started or been recorded\. Run tally-ledger-resolve \S+ resume\..* apply <medusaRefundId>.* adopt-stripe <re_id> <who>/
    it('E5 (row 11): refuses once its money started, which the store writes before it calls the provider', async () => {
      const sale = await cashSale(), item = goodwill(sale, 500, 'original_method')
      let written: Awaited<ReturnType<typeof row>>
      const pay = jest.spyOn(steps(), 'moneyStep').mockImplementationOnce(async () => {
        // Another connection sees it, so it is committed.
        written = await row(item.id)
        throw new Error('card refund interrupted')
      })
      expect(await send(item)).toMatchObject({ code: 'needs_admin', reason: 'money_unconfirmed' })
      pay.mockRestore()
      expect(written!).toMatchObject({ money_started_at: expect.any(Date), medusa_refund_id: null, medusa_refunds: [{ startedAt: expect.any(String), refundId: null }] })
      await refused(sale, item, moneyStarted)
    })

    it('E5 (row 12): refuses with one of two parts recorded and the other not started', async () => {
      const sale = await sell(3, 1000, 600), item = await never(sale, true, goodwill(sale, 900, 'original_method'))
      const { medusa_refunds: plan } = await row(item.id)
      expect(plan).toEqual([expect.objectContaining({ refundId: expect.any(String) }), expect.objectContaining({ refundId: null })])
      await setRow(item, { medusa_refunds: JSON.stringify([plan[0], { ...plan[1], startedAt: null }]) })
      await refused(sale, item, moneyStarted)
    })

    it.each(['money_started_at', 'medusa_refund_id', 'startedAt', 'refundId'])('E5: %s alone is enough to refuse', async field => {
      const sale = await cashSale(), item = await stop(sale), { medusa_refunds: plan } = await row(item.id)
      await setRow(item, field === 'money_started_at' ? { money_started_at: new Date() } : field === 'medusa_refund_id' ? { medusa_refund_id: 'ref_recorded' }
        : { medusa_refunds: JSON.stringify(plan.map(part => ({ ...part, [field]: field === 'startedAt' ? new Date().toISOString() : 'ref_recorded' }))) })
      await refused(sale, item, moneyStarted)
    })

    it.each(['parked by a resume', 'its own requested return', 'its own return, not on the row'])('E6 (rows 13, 14): unrecorded money needs a baseline and acknowledgement (%s)', async state => {
      const sale = await cashSale(), { item } = state === 'parked by a resume' ? { item: await stop(sale) } : await requested(sale)
      let own: string | null = (await row(item.id)).return_id
      if (state === 'its own return, not on the row') await setRow(item, { return_id: null })
      const money = await adminRefund(sale, 10, sale.system)
      if (state === 'parked by a resume') {
        await resolve(item.id, 'resume')
        expect(await ledger(item.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { reason: 'refund_unrecorded' } })
        // The resume had begun its return before it saw the money.
        own = (await row(item.id)).return_id
      }
      const run = `tally-ledger-resolve ${item.id}`
      await refused(sale, item, new RegExp(`Medusa shows 10\\.00 refunded on payment ${sale.system} that no till refund or baseline records\\. If that is this refund's money, in exactly its amount on that payment, and its goods came back, record it: run ${run} receive, or run ${run} return <returnId> same when a return in Medusa already has them, then run ${run} apply <medusaRefundId>\\. If it is not, run tally-refunds baseline ${sale.orderId} <medusaRefundId> hand-made <reason>, then ${run} end <who> other-money <reason>\\. If it is this refund's money in another amount, its goods did not come back, or neither command can record the goods, leave this refund parked\\. Nothing written\\.$`))
      await baseline(sale.orderId, money, 'hand-made')
      expect(await reviewMoney(sale, item, [baselineMoney(money, '10.00')], [own!])).not.toContain('Medusa shows')
      expect(await paid(sale)).toBe(10)
    })

    it('E6: unrecorded money of a refund without goods is recorded by `apply` alone', async () => {
      const sale = await cashSale(), item = await never(sale, false, goodwill(sale, 500, 'cash')), { medusa_refunds: plan } = await row(item.id)
      await setRow(item, { money_started_at: null, medusa_refunds: JSON.stringify(plan.map(part => ({ ...part, startedAt: null }))) })
      await adminRefund(sale, 5, sale.system)
      const run = `tally-ledger-resolve ${item.id}`
      await refused(sale, item, new RegExp(`in exactly its amount on that payment, record it: run ${run} apply <medusaRefundId>\\. If it is not, run .* other-money <reason>\\. If it is this refund's money in another amount, or receive can't record the goods, leave this refund parked\\. Nothing written\\.$`))
    })

    async function webSale() {
      const { api_key: key } = await post('/admin/api-keys', { title: 'Storefront', type: 'publishable' })
      await post(`/admin/api-keys/${key.id}/sales-channels`, { add: [(await db()('store').first()).default_sales_channel_id] })
      const store = { headers: { 'x-publishable-api-key': key.token } }
      const { data: { cart } } = await api.post('/store/carts', { region_id: (await db()('region').where({ name: 'Europe' }).first()).id,
        email: 'web@example.com', items: [{ variant_id: (await db()('product_variant').where({ sku: 'A' }).first()).id, quantity: 3 }],
        shipping_address: { first_name: 'Web', last_name: 'Order', address_1: 'Alexanderplatz 3', city: 'Berlin', postal_code: '10178', country_code: 'de' } }, store)
      const option = await db()('shipping_option as o').join('service_zone as z', 'z.id', 'o.service_zone_id').where('z.name', 'Berlin Germany').first('o.id')
      await api.post(`/store/carts/${cart.id}/shipping-methods`, { option_id: option.id }, store)
      const { data: { payment_collection } } = await api.post('/store/payment-collections', { cart_id: cart.id }, store)
      await api.post(`/store/payment-collections/${payment_collection.id}/payment-sessions`, { provider_id: 'pp_system_default' }, store)
      const { data: completed } = await api.post(`/store/carts/${cart.id}/complete`, {}, store)
      expect(completed.type).toBe('order')
      const { data: [order] } = await getContainer().resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'order',
        fields: ['items.id', 'payment_collections.payments.id'], filters: { id: completed.order.id } })
      const ids = order.payment_collections!.flatMap(c => c!.payments!.map(p => p!.id))
      const sale: Sale = { ...await open(), orderId: completed.order.id, ids, system: ids[0], cards: [], lineId: order.items![0]!.id }
      await post(`/admin/payments/${sale.system}/capture`)
      await post(`/admin/orders/${sale.orderId}/fulfillments`, { location_id: location, ...items(sale.lineId, 3) })
      return sale
    }

    it.each(['web order', 'card sale'])('E7 (row 15): ends a refund of a %s without asking a provider', async kind => {
      const sale = kind === 'web order' ? await webSale() : await sell(3, 1000, 3000)
      const item = await stop(sale, kind === 'web order' ? refund(sale, 1, 1190) : unit(sale))
      if (kind === 'web order') await db()('payment').where({ id: sale.system }).update({ provider_id: 'pp_stripe_stripe' })
      await ended(sale, item)
      expect(await effects(sale)).toMatchObject({ returns: [], money: [], stripe: [] })
    })

    it('E7 (row 16): the unit of an ended web order refund is returned and paid once', async () => {
      const sale = await webSale(), start = await stock(), { item, own } = await requested(sale, refund(sale, 1, 1190))
      await ended(sale, item, [own])
      await refunds(sale, 1, 1190)
      expect(await paid(sale)).toBe(11.9)
      expect(await stock()).toBe(start + 1)
    })

    it.each([false, true])('E8 (row 17): a closed session keeps its figures (the closure names the refund: %s)', async named => {
      const sale = await cashSale(), item = await stop(sale), { sessionId, registerId } = sale
      const { metadata } = await db()('order').where({ id: sale.orderId }).first('metadata')
      const openedAt = '2026-01-01T08:00:00.000Z', closedAt = '2026-01-01T18:00:00.000Z', counted = { cash: 3100 }
      expect(await result(command('register.session.transition', { sessionId, status: 'closed', at: closedAt, counted }))).toMatchObject({ status: 'applied' })
      expect(await result(command('register.closure.submit', { closureId: randomUUID(), sessionId, registerId, number: 1, openedAt, closedAt, counted,
        tillExpected: counted, periodSalesTotalMinor: 3000, periodRefundsTotalMinor: 0, perpetualSalesTotalMinor: 3000, perpetualRefundsTotalMinor: 0,
        unsyncedCount: 0, unsyncedTotalMinor: 0, softwareVersion: '1.0', orderIds: [metadata.tally_client_id], movementIds: [],
        refundIds: named ? [item.payload.clientRefundId] : [] }, 7))).toMatchObject({ status: 'applied' })
      await resolve(item.id, 'resume')
      expect((await ledger(item.id)).needs_admin_reason.reason).toBe('session_closed')
      const closure = () => db()('tally_register_closure').where({ session_id: sessionId })
      const before = await figures(sale), stored = await closure()
      expect(before).toMatchObject({ expected: { cash: 3100 } })
      expect(stored).toEqual([expect.objectContaining({ refund_ids: named ? [item.payload.clientRefundId] : [] })])
      await ended(sale, item)
      expect(await figures(sale)).toEqual(before)
      expect(await closure()).toEqual(stored)
    })

    it('E9 (rows 18, 19, 29): the till gets the stored refusal, also for a cancelled order and a login that may not refund', async () => {
      const sale = await cashSale(), item = await stop(sale)
      await ended(sale, item)
      const { result: stored } = await ledger(item.id), before = await effects(sale)
      expect(stored).toMatchObject({ status: 'rejected', released: true })
      expect(JSON.stringify(stored)).not.toMatch(new RegExp(`${WHO}|${WHY}`))
      const email = `cashier-${randomUUID()}@example.com`, password = 'integration-test-password', auth = getContainer().resolve(Modules.AUTH)
      const user = await getContainer().resolve(Modules.USER).createUsers({ email })
      const { authIdentity } = await auth.register('emailpass', { body: { email, password } })
      await auth.updateAuthIdentities({ id: authIdentity!.id, app_metadata: { user_id: user.id } })
      await require('../../.medusa/server/src/scripts/tally-pos-roles').default({ container: getContainer(), args: [] })
      const [role] = await getContainer().resolve(Modules.RBAC).listRbacRoles({ name: 'POS cashier' })
      await getContainer().resolve(ContainerRegistrationKeys.LINK).create({
        [Modules.USER]: { user_id: user.id }, [Modules.RBAC]: { rbac_role_id: role.id } })
      const login = await api.post('/auth/user/emailpass', { email, password })
      const as = (body: Item) => api.post('/tally/v1/commands', { commands: [body] },
        { headers: { Authorization: `Bearer ${login.data.token}`, 'X-Tally-Protocol': '1' }, validateStatus: () => true })
      expect((await as(unit(sale))).data.results).toEqual([expect.objectContaining({ error: expect.objectContaining({ code: 'forbidden' }) })])
      expect((await as(item)).data).toEqual({ results: [stored] })
      expect(await result({ ...item, payload: { ...item.payload, totalMinor: 900 } })).toEqual({ id: item.id, status: 'rejected', error: {
        code: 'idempotency_mismatch', message: `Command ${item.id} was already used for a different payload.` } })
      // Medusa refuses to cancel a fulfilled order, so its status is set by hand.
      await db()('order').where({ id: sale.orderId }).update({ status: 'canceled', canceled_at: new Date() })
      expect(await send(item)).toEqual({ results: [stored] })
      expect((await as(item)).data).toEqual({ results: [stored] })
      expect(await effects(sale)).toEqual(before)
      expect(await row(item.id)).toBeUndefined()
    })

    it("E10 (row 20): stays parked with Medusa's reason when its own return can't be cancelled", async () => {
      const sale = await cashSale(), { item, own } = await requested(sale)
      await post('/admin/order-edits', { order_id: sale.orderId })
      await refused(sale, item, new RegExp(`stays parked: Medusa did not cancel its return ${own}: .*already has an existing active order change`))
      expect((await api.delete(`/admin/order-edits/${sale.orderId}`, { headers })).status).toBe(200)
      await ended(sale, item, [own])
    })

    it.each(['end', 'resume'])('E10 (row 21): stopped after its return was cancelled, then %s', async next => {
      const sale = await cashSale(), start = await stock(), { item, own } = await requested(sale)
      const before = await snapshot(sale), cancel = steps().cancelUnreceivedReturn, writes: string[] = []
      const observe = ({ sql }: { sql: string }) => { if (/^(update|delete from) "tally_(refund|command)"/.test(sql)) writes.push(sql) }
      jest.spyOn(steps(), 'cancelUnreceivedReturn').mockImplementationOnce(async (...args) => {
        await cancel(...args)
        throw new Error('stopped after Medusa cancelled the return')
      })
      db().on('query', observe)
      try {
        expect((await failure(() => end(item)))?.message).toContain('stopped after Medusa cancelled the return')
      } finally { db().off('query', observe) }
      expect(writes).toEqual([])
      expect(await snapshot(sale)).toEqual(before)
      const cancelled = { stock: start, returns: [[own, 'canceled', false]], money: [], stripe: [] }
      expect(await effects(sale)).toEqual(cancelled)
      if (next === 'resume') {
        await resolve(item.id, 'resume')
        expect(await ledger(item.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { step: 'return' } })
        expect(await row(item.id)).toMatchObject({ received_at: null, money_started_at: null })
        expect(await effects(sale)).toEqual(cancelled)
      }
      await ended(sale, item)
      await refunds(sale, 3)
    })

    it('E11 (row 22): waits for no lock, and refuses during a resume', async () => {
      const sale = await cashSale(), { item } = await requested(sale)
      await db().transaction(async trx => {
        await trx.raw("select pg_advisory_xact_lock(hashtext('tally_refund'), hashtext(?))", [sale.orderId])
        await refused(sale, item, new RegExp(`^A refund of order ${sale.orderId} is in progress; try again$`))
      })
      const real = steps().receiveStep
      let release = () => {}, started = () => {}
      const held = new Promise<void>(done => { release = done }), running = new Promise<void>(done => { started = done })
      jest.spyOn(steps(), 'receiveStep').mockImplementationOnce(async (...args) => {
        started()
        await held
        return real(...args)
      })
      const resumed = resolve(item.id, 'resume')
      await running
      try { await refused(sale, item, new RegExp(`still running; run tally-ledger-resolve ${item.id} resume first; nothing written$`)) } finally {
        release()
        await resumed
      }
      expect(await row(item.id)).toMatchObject({ status: 'applied' })
      expect(await paid(sale)).toBe(10)
      await refused(sale, item, /applied, not needs_admin/)
    })

    it.each(['end', 'resume'])('E11 (row 22): a second %s during an end moves nothing, and the refund ends once', async second => {
      const sale = await cashSale(), start = await stock(), { item, own } = await requested(sale), cancel = steps().cancelUnreceivedReturn
      let release = () => {}, started = () => {}
      const held = new Promise<void>(done => { release = done }), running = new Promise<void>(done => { started = done })
      const spy = jest.spyOn(steps(), 'cancelUnreceivedReturn').mockImplementationOnce(async (...args) => {
        started()
        await held
        return cancel(...args)
      })
      const first = end(item)
      await running
      const other = failure(() => second === 'end' ? end(item) : resolve(item.id, 'resume'))
      // A second end is refused at once. A resume waits for the rows the end holds.
      if (second === 'end') expect((await other)?.message).toMatch(/is in progress; try again/)
      else expect(await Promise.race([other.then(() => 'done'), new Promise(done => setTimeout(done, 500, 'waiting'))])).toBe('waiting')
      release()
      await first
      const refusal = await other
      expect(refusal?.message).toEqual(expect.any(String))
      expect(spy).toHaveBeenCalledTimes(1)
      expect(await row(item.id)).toBeUndefined()
      expect(await ledger(item.id)).toMatchObject({ status: 'rejected', result: { released: true }, needs_admin_reason: { ended: { who: WHO } } })
      expect(await effects(sale)).toEqual({ stock: start, returns: [[own, 'canceled', false]], money: [], stripe: [] })
      await refunds(sale, 3)
    })

    it.each(['row', 'command', 'started money'])('E11: reads the %s again under the lock', async changed => {
      const sale = await cashSale(), item = await stop(sale), lock = execute().takeOrderLock
      jest.spyOn(execute(), 'takeOrderLock').mockImplementationOnce(async (...args) => {
        if (changed === 'row') await setRow(item, { status: 'in_progress' })
        else if (changed === 'command') await db()('tally_command').where({ id: item.id }).update({ status: 'in_progress' })
        else await setRow(item, { money_started_at: new Date() })
        return lock(...args)
      })
      expect((await failure(() => end(item)))?.message).toMatch(changed === 'started money' ? moneyStarted : /changed: it is not an order\.refund parked needs_admin; nothing written/)
      expect(await row(item.id)).toMatchObject({ order_id: sale.orderId })
      expect((await ledger(item.id)).needs_admin_reason.ended).toBeUndefined()
      expect((await ledger(item.id)).status).toBe(changed === 'command' ? 'in_progress' : 'needs_admin')
    })

    it('E12 (rows 23, 24): refuses commands that are not a parked order.refund, and a missing name or reason', async () => {
      const sale = await cashSale(), item = await stop(sale)
      for (const words of [[], [WHO], [WHO, ' '], [' ', WHY]]) await refused(sale, item, /^Usage: .*end <who> \[other-money\] <reason> for an order\.refund; nothing written$/, words)
      await db()('tally_command').where({ id: item.id }).update({ status: 'in_progress' })
      await refused(sale, item, new RegExp(`run tally-ledger-resolve ${item.id} resume first`))
      await db()('tally_command').where({ id: item.id }).update({ status: 'needs_admin' })
      const other = unit(sale)
      expect(await result(other)).toMatchObject({ status: 'applied' })
      await refused(sale, other, /applied, not needs_admin; nothing written/)
      await ended(sale, item)
      await refused(sale, item, /rejected, not needs_admin; nothing written/)
      const create = await db()('tally_command').where({ type: 'order.create' }).first('id')
      await db()('tally_command').where({ id: create.id }).update({ status: 'needs_admin' })
      await refused(sale, create, /end is for an order\.refund; nothing written/)
    })

    it('E13 (rows 27, 28, store half): once ended, no resend and no command starts the refund again', async () => {
      const sale = await cashSale(), item = await stop(sale)
      await ended(sale, item)
      const entry = await ledger(item.id), before = await everything(sale)
      for (const [action, ...words] of [['resume'], ['resume', 'money-not-sent'], ['receive'], ['apply', 'ref_any'], ['move'], ['reject'], ['return', 'return_any', 'same']])
        expect((await failure(() => resolve(item.id, action, ...words)))?.message).toMatch(/rejected, not needs_admin; nothing written/)
      expect(await send(item)).toEqual({ results: [entry.result] })
      expect(await ledger(item.id)).toEqual(entry)
      expect(await everything(sale)).toEqual(before)
    })

    const baselineAdvice = (sale: Sale) => `Until that money is recorded, the till may refuse further refunds of this order: run tally-refunds baseline ${sale.orderId} <medusaRefundId> hand-made <reason>.`
    const unrecordedMoney = (payment: string, amount: string) => `Medusa shows ${amount} refunded on payment ${payment} that no till refund or baseline records`
    const baselineMoney = (id: string, amount: string) => `Medusa refund ${id} (${amount}) was recorded on this order after this refund began`
    const tillMoney = (id: string, amount: string, status: string) => `Till refund ${id} (${amount}, ${status}) is not a plain goods return`
    async function credit(sale: Sale, amount: number) {
      await post(`/admin/orders/${sale.orderId}/credit-lines`, { amount, reference: 'refund', reference_id: sale.orderId })
      const { id } = await db()('order_credit_line').where({ order_id: sale.orderId, amount, reference: 'refund' }).orderBy('version').first()
      return `Credit line ${id} (${amount.toFixed(2)}) was added to this order`
    }
    /** The refund's own open returns, as the refusal names them. */
    const named = (own: string[]) => own.length ? ` (${own.join(' and ')})` : ''
    function cancelledAdvice(item: Item, ids: string[], own: string[]) {
      const run = `tally-ledger-resolve ${item.id}`
      return `If that money was for this refund, don't return units again that were part of cancelled fulfillment ${ids.join(' and ')}: Medusa put them back into stock when it was cancelled. If all of this refund's units are part of another fulfillment that still stands, run ${ids.map(id => `${run} return ${id} other`).join(' and ')}, then ${run} end <who> <reason> again. If not, the till could pay them again: leave this refund parked, or settle only this refund's units in Medusa Admin. Return those that are part of another fulfillment that still stands, without a refund, unless a return other than this refund's own${named(own)} already holds them (if Medusa refuses, cancel this refund's own return${named(own)} there first). ${REQUESTED} Take the others off the order with an order edit, unless one already did. After an order edit, later refunds of this order may have to go through Medusa Admin too. Once that is done, or if the money was for something else, run ${run} end <who> other-money <reason>. Nothing written.`
    }
    async function reviewMoney(sale: Sale, item: Item, hits: string[], released?: string[], putBack: string[] = []) {
      const before = await everything(sale), own = await row(item.id)
      expect(own.status).toBe('needs_admin')
      const openReturn = before.returns.find(found => found.id === own.return_id && !found.deleted_at), openIds = released ?? (openReturn ? [openReturn.id] : [])
      const why = (await failure(() => end(item)))?.message
      for (const hit of hits) expect(why).toContain(hit)
      const run = `tally-ledger-resolve ${item.id} end <who> other-money <reason>.`
      const plain = own.lines.length > 0 && Number(own.shipping_minor) === 0 && Number(own.adjustment_minor) === 0
      expect(why).toContain(plain && putBack.length ? cancelledAdvice(item, putBack, openIds) : plain
        ? `If that money was for this refund, make sure first that a return in Medusa other than this refund's own${named(openIds)} holds its goods, or the till could pay it again: if there is none, return them in Medusa Admin without a refund (if Medusa refuses, cancel this refund's own return${named(openIds)} there first), or leave this refund parked. ${REQUESTED} Then, or if the money was for something else, run ${run} Nothing written.`
        : `If that money was for this refund, leave this refund parked: once it is ended, the till could pay it again. If it was for something else, run ${run} Nothing written.`)
      expect(await everything(sale)).toEqual(before)
      const text = await ended(sale, item, openIds, hits, putBack)
      const audit = (await ledger(item.id)).needs_admin_reason.ended
      expect([...audit.otherMoney].sort()).toEqual([...hits].sort())
      expect(why).toContain(`Refund ${own.id} can't be ended: ${audit.otherMoney.join('; ')}. If that money was for this refund,`)
      const sentences = audit.otherMoney.map((hit: string) => hit.startsWith('Medusa shows') ? `${hit}; this command left it as it is.` : `${hit}.`)
      expect(text).toContain(sentences.join(' '))
      for (const hit of hits) expect(text.split(hit)).toHaveLength(2)
      if (openReturn) expect(await theReturn(openReturn.id)).toMatchObject({ status: 'canceled' })
      return text
    }

    it.each(['requested', 'finished', 'no own return', 'old credit'])('E14: store credit with %s', async state => {
      const sale = await cashSale(), item = state === 'no own return' ? await stop(sale) : (await requested(sale)).item
      const { return_id: own } = await row(item.id)
      await adminReturn(sale)
      const hit = await credit(sale, -2)
      if (state === 'old credit') {
        await db()('order_credit_line').where({ order_id: sale.orderId }).update({ created_at: db().raw("created_at - interval '10 minutes'") })
        expect(await ended(sale, item, [own])).not.toContain(hit)
        return
      }
      if (state === 'finished') {
        await receive(own, sale.lineId, 0)
        expect(await theReturn(own)).toMatchObject({ status: 'partially_received' })
        // An empty receipt is partial. Exercise the finished state with zero of A's units.
        await returns(sale).where({ id: own }).update({ status: 'received' })
      }
      expect(await reviewMoney(sale, item, [hit])).not.toContain(baselineAdvice(sale))
    })

    it('E15: names every credit and goodwill refund, and saves each in the audit', async () => {
      const sale = await cashSale(), item = await stop(sale), hits: string[] = []
      for (const amount of [100, 200]) {
        const other = goodwill(sale, amount, 'cash')
        expect(await result(other)).toMatchObject({ status: 'applied' })
        hits.push(tillMoney((await row(other.id)).id, (amount / 100).toFixed(2), 'applied'))
      }
      await adminReturn(sale)
      hits.push(await credit(sale, -2), await credit(sale, -1))
      await reviewMoney(sale, item, hits)
    })

    it.each(['goodwill', 'old goodwill', 'shipping', 'adjustment'])('E16: checks the time and goods of a %s till refund', async kind => {
      const sale = await cashSale(), item = await stop(sale)
      if (kind === 'shipping' || kind === 'adjustment') {
        const other = await stop(sale, refund(sale, 1, 1100, 'cash', 100))
        // The cash fixture has no shipping charge. Keep the same total and put its extra euro in shipping.
        if (kind === 'shipping') await setRow(other, { adjustment_minor: 0, shipping_minor: 100 })
        await reviewMoney(sale, item, [tillMoney((await row(other.id)).id, '11.00', 'needs_admin')])
      } else {
        const other = goodwill(sale, 300, 'cash')
        expect(await result(other)).toMatchObject({ status: 'applied' })
        const paid = await row(other.id), hit = tillMoney(paid.id, '3.00', 'applied')
        if (kind === 'old goodwill') {
          const opened = (await row(item.id)).created_at
          await age(sale, 'tally_refund', paid.id, 61, opened)
          await age(sale, 'refund', paid.medusa_refund_id, 61, opened)
          expect(await ended(sale, item)).not.toContain(hit)
        } else await reviewMoney(sale, item, [hit])
      }
    })

    it.each(['applied', 'parked'])('E17: a later %s plain goods refund leaves end available', async state => {
      const sale = await cashSale(), item = await stop(sale)
      const other = state === 'applied' ? await refunds(sale, 1) : await stop(sale)
      expect(await ended(sale, item)).not.toContain((await row(other.id)).id)
    })

    it.each([false, true])('E18: web order with an Admin return and money (another till row remains: %s)', async remains => {
      const sale = await webSale(), item = await stop(sale, refund(sale, 1, 1190))
      if (remains) await stop(sale, refund(sale, 1, 1190))
      await adminReturn(sale)
      const money = await adminRefund(sale, 11.9, sale.system)
      const text = await reviewMoney(sale, item, [unrecordedMoney(sale.system!, '11.90')])
      expect(text).toContain(baselineAdvice(sale))
      if (!remains) {
        await refunds(sale, 2, 1190)
        expect(await result(refund(sale, 1, 1190))).toMatchObject({ status: 'rejected', error: { code: 'quantity_exceeds' } })
        const { metadata } = await db()('order').where({ id: sale.orderId }).first()
        expect(metadata.tally_refund_baselines).toEqual(expect.arrayContaining([expect.objectContaining({ refundId: money })]))
      }
    })

    it('E19: on a till order the printed baseline command enables the next refund', async () => {
      const sale = await cashSale(), item = await stop(sale)
      await adminReturn(sale)
      const money = await adminRefund(sale, 10, sale.system)
      const text = await reviewMoney(sale, item, [unrecordedMoney(sale.system!, '10.00')])
      expect(text).toContain(unrecordedMoney(sale.system!, '10.00'))
      expect(text).toContain(baselineAdvice(sale))
      expect(await result(unit(sale))).toMatchObject({ status: 'rejected', error: { code: 'order_state', data: { reason: 'refunded_outside_till' } } })
      await baseline(sale.orderId, money, 'hand-made')
      await refunds(sale, 1)
    })

    it.each(['web', 'second payment'])('E20: unrecorded money without outside goods takes precedence on %s', async kind => {
      const sale = kind === 'web' ? await webSale() : await sell(3, 1000, 1500)
      const { item, own } = await requested(sale, refund(sale, 1, kind === 'web' ? 1190 : 1000))
      const order = await execute().loadRefundOrder(getContainer(), sale.orderId)
      const payment = order!.payments[kind === 'web' ? 0 : 1].id
      const money = await adminRefund(sale, 1, payment)
      for (const words of [[WHO, WHY], [WHO, 'other-money', WHY]]) {
        await refused(sale, item, new RegExp(`Medusa shows 1\\.00 refunded on payment ${payment}.*end <who> other-money <reason>\\. If it is this refund's money in another amount, its goods did not come back, or neither command can record the goods, leave this refund parked\\. Nothing written\\.$`), words)
      }
      await baseline(sale.orderId, money, 'hand-made')
      expect(await reviewMoney(sale, item, [baselineMoney(money, '1.00')], [own])).not.toContain(baselineAdvice(sale))
    })

    it.each(['other-money', 'other-moneybag'])('E21: parses %s with no money found', async word => {
      const sale = await cashSale(), item = await stop(sale)
      await refused(sale, item, /^Usage: .*end <who> \[other-money\] <reason>/, [WHO, 'other-money'])
      const text = await printed(() => resolve(item.id, 'end', WHO, word, WHY))
      const reason = word === 'other-money' ? WHY : `${word} ${WHY}`
      expect(text).toContain(`ended by ${WHO}: ${reason}.`)
      expect(text).not.toMatch(/Credit line |Till refund |Until that money|Medusa shows/)
      const { ended: audit } = (await ledger(item.id)).needs_admin_reason
      expect(audit.reason).toBe(reason)
      expect(audit).not.toHaveProperty('otherMoney')
    })

    it.each(['received', 'partially_received', 'one back'])('E22: resume gives the next step for own return with %s', async state => {
      const sale = await cashSale(), { item, own } = await requested(sale, refund(sale, 2, 2000))
      await receive(own, sale.lineId, state === 'one back' ? 1 : 0)
      expect(await theReturn(own)).toMatchObject({ status: 'partially_received' })
      if (state === 'received') await returns(sale).where({ id: own }).update({ status: state })
      const run = `tally-ledger-resolve ${item.id}`
      const next = state === 'received' ? `Run ${run} end <who> <reason>. If the customer is still owed money, start a new refund on the till after it.`
        : state === 'one back' ? `1 of its 2 units are back. If the customer brings the rest, receive it in Medusa and run ${run} resume. If not, leave this refund parked and settle the rest in Medusa Admin. ${REST}`
        : `If the customer brought its units, receive them in Medusa and run ${run} resume. If not, run ${run} end <who> <reason>, and if the customer is still owed money, start a new refund on the till after it.`
      const status = state === 'received' ? 'was finished in Medusa with fewer units than this refund has' : 'is partly received in Medusa'
      expect(await goodsParked(item, state === 'one back' ? 'resume' : 'end <who> <reason>')).toBe(`Return ${own} of this refund ${status}. This run moved no money and no stock. ${next}`)
    })

    it('E23: asks about a differently sized Dashboard refund recorded by the apply-stripe script', async () => {
      const sale = await sell(3, 1000, 3000), item = await stop(sale)
      const re = fakeStripe.addDashboardRefund(sale.cards[0].pi, 321)
      expect(re.status).toBe('succeeded')
      await require('../../.medusa/server/src/scripts/tally-refunds').default({ container: getContainer(), args: ['apply-stripe', re.id] })
      const [money] = await medusa(sale)
      expect(money.metadata.stripe_refund_id).toBe(re.id)
      expect(await reviewMoney(sale, item, [baselineMoney(money.id, '3.21')])).not.toContain(baselineAdvice(sale))
    })

    it('E24: dates a baseline by the refund, allowing 60 seconds of clock skew', async () => {
      const sale = await cashSale(), money = await adminRefund(sale, 2, sale.system)
      await baseline(sale.orderId, money, 'hand-made')
      const earlier = { created_at: db().raw("created_at - interval '3 hours'"), updated_at: db().raw("updated_at - interval '3 hours'") }
      await db()('order').where({ id: sale.orderId }).update(earlier)
      await db()('payment').whereIn('id', sale.ids).update(earlier)
      for (const table of ['refund', 'capture']) await db()(table).whereIn('payment_id', sale.ids).update(earlier)
      for (const table of ['order_summary', 'order_transaction', 'order_change', 'order_credit_line'])
        await db()(table).where({ order_id: sale.orderId }).update(earlier)
      const { item, own } = await requested(sale), opened = (await row(item.id)).created_at.getTime()
      const record = db()('refund').where({ id: money }), { created_at: old } = await record.clone().first()
      for (const offset of [1000, -60_000]) {
        await record.clone().update({ created_at: new Date(opened + offset) })
        await refused(sale, item, new RegExp(`Medusa refund ${money} .*was recorded on this order after this refund began`))
      }
      await record.update({ created_at: old })
      expect(await ended(sale, item, [own])).not.toContain(money)
    })

    it('E25: a deleted baselined refund is no evidence of money', async () => {
      const sale = await cashSale(), { item, own } = await requested(sale)
      const money = await adminRefund(sale, 1, sale.system)
      await baseline(sale.orderId, money, 'hand-made')
      await db()('refund').where({ id: money }).update({ deleted_at: new Date() })
      expect(await ended(sale, item, [own])).not.toContain(money)
    })

    it('E26: names every credit, till refund, baseline and unrecorded payment in that order', async () => {
      const sale = await cashSale(), item = await stop(sale)
      const other = goodwill(sale, 100, 'cash')
      expect(await result(other)).toMatchObject({ status: 'applied' })
      await adminReturn(sale)
      const creditHit = await credit(sale, -1), tillHit = tillMoney((await row(other.id)).id, '1.00', 'applied')
      const baselined: string[] = []
      for (const amount of [2, 3]) {
        const money = await adminRefund(sale, amount, sale.system)
        await baseline(sale.orderId, money, 'hand-made')
        baselined.push(baselineMoney(money, amount.toFixed(2)))
      }
      await adminRefund(sale, 1, sale.system)
      const extra = unrecordedMoney(sale.system!, '1.00')
      const text = await reviewMoney(sale, item, [creditHit, tillHit, ...baselined, extra])
      const { otherMoney } = (await ledger(item.id)).needs_admin_reason.ended
      expect(otherMoney).toEqual([creditHit, tillHit, expect.any(String), expect.any(String), extra])
      expect(text).toContain(baselineAdvice(sale))
    })

    it.each(['medusa_refund_id', 'medusa_refunds'])('E27: a baseline also named by another till row in %s is counted only there', async field => {
      const sale = await cashSale(), item = await stop(sale)
      const other = field === 'medusa_refund_id' ? await refunds(sale, 1) : goodwill(sale, 100, 'cash')
      if (field === 'medusa_refunds') expect(await result(other)).toMatchObject({ status: 'applied' })
      const paid = await row(other.id), money = paid.medusa_refund_id
      expect(money).toEqual(expect.any(String))
      // baseline refuses till-owned money. Seed the overlap and leave only one of the two links on the till row.
      const order = db()('order').where({ id: sale.orderId }), { metadata } = await order.clone().first('metadata')
      await order.update({ metadata: { ...metadata, tally_refund_baselines: [{ refundId: money, amountMinor: Number(paid.total_minor),
        at: new Date().toISOString(), reason: 'by hand' }] } })
      if (field === 'medusa_refund_id') {
        await setRow(other, { medusa_refunds: '[]' })
        expect(await ended(sale, item)).not.toContain(money)
      } else {
        expect(paid.medusa_refunds).toContainEqual(expect.objectContaining({ refundId: money }))
        await setRow(other, { medusa_refund_id: null })
        expect(await reviewMoney(sale, item, [tillMoney(paid.id, '1.00', 'applied')])).not.toContain(money)
      }
    })

    async function resumeOlder(sale: Sale, other: Item, ...words: string[]) {
      const item = await stop(sale), opened = (await row(item.id)).created_at
      await age(sale, 'tally_refund', (await row(other.id)).id, 61, opened)
      await resolve(other.id, 'resume', ...words)
      const paid = await row(other.id)
      expect(paid).toMatchObject({ status: 'applied', medusa_refund_id: expect.any(String) })
      return { item, opened, paid }
    }

    it.each([['E33', 'live'], ['E36', 'deleted']])('%s: older goodwill with a %s Medusa refund paid after A began', async (_case, state) => {
      const sale = await cashSale(), other = await never(sale, false, goodwill(sale, 200, 'cash'))
      const { item, paid } = await resumeOlder(sale, other, 'money-not-sent')
      if (state === 'live') await reviewMoney(sale, item, [baselineMoney(paid.medusa_refund_id, '2.00')])
      else {
        expect(await db()('refund').where({ id: paid.medusa_refund_id }).update({ deleted_at: new Date() })).toBe(1)
        expect(await ended(sale, item)).not.toContain(paid.medusa_refund_id)
      }
    })

    it.each(['both parts', 'only the second part'])('E34: older goodwill with %s paid since A began', async state => {
      const sale = await sell(3, 1000, 600), other = await never(sale, false, goodwill(sale, 900, 'original_method'))
      const { item, opened, paid } = await resumeOlder(sale, other, 'money-not-sent')
      expect(paid.medusa_refunds).toHaveLength(2)
      const [first, second] = paid.medusa_refunds
      expect(first.paymentId).not.toBe(second.paymentId)
      const firstHit = baselineMoney(first.refundId, (first.totalMinor / 100).toFixed(2))
      const secondHit = baselineMoney(second.refundId, (second.totalMinor / 100).toFixed(2))
      if (state === 'only the second part') {
        await age(sale, 'refund', first.refundId, 61, opened)
        expect(await reviewMoney(sale, item, [secondHit])).not.toContain(first.refundId)
      } else {
        // Tie the payment times so the audit must put the refund ids in order.
        expect(await db()('refund').whereIn('id', [first.refundId, second.refundId]).update({ created_at: opened })).toBe(2)
        const hits = [firstHit, secondHit].sort()
        await reviewMoney(sale, item, hits)
        expect((await ledger(item.id)).needs_admin_reason.ended.otherMoney).toEqual(hits)
      }
    })

    it('E35: an older plain return of another unit paid after A began is exempt', async () => {
      const sale = await cashSale(), other = await stop(sale)
      const { item, paid } = await resumeOlder(sale, other)
      expect(await ended(sale, item)).not.toContain(paid.medusa_refund_id)
    })

    it.each(['till', 'web', 'deleted'])("E28: a credit with only the parked refund's own return (%s)", async state => {
      const sale = state === 'web' ? await webSale() : await cashSale()
      const { item, own } = await requested(sale, refund(sale, 1, state === 'web' ? 1190 : 1000))
      if (state === 'deleted') await deleteReturn(own)
      expect(await theReturn(own)).toMatchObject(state === 'deleted' ? { deleted_at: expect.any(Date) } : { status: 'requested', deleted_at: null })
      // Admin requires a negative pending difference for a negative credit. Keep all other goods on the order.
      const { version } = await db()('order').where({ id: sale.orderId }).first('version'), id = randomUUID()
      await db()('order_credit_line').insert({ id, order_id: sale.orderId, version, amount: -2, raw_amount: { value: '-2', precision: 20 } })
      await reviewMoney(sale, item, [`Credit line ${id} (-2.00) was added to this order`])
    })

    async function shippingSale(): Promise<Sale> {
      const session = await open(), clientLineId = randomUUID(), clientShippingId = randomUUID()
      const { id: variantId } = await db()('product_variant').where({ sku: 'A' }).first('id')
      const sale = command('order.create', { clientOrderId: randomUUID(), createdAt: '2026-01-01T08:00:00.000Z',
        currency: 'EUR', pricesIncludeTax: false, sessionId: session.sessionId, lines: [{ clientLineId, variantId, quantity: 3, unitPriceMinor: 1000 }],
        shipping: [{ clientShippingId, name: 'Delivery', amountMinor: 500, taxStatus: 'taxable', taxMinor: 95 }],
        subtotalMinor: 3000, taxMinor: 665, totalMinor: 4165, payments: [{ clientPaymentId: randomUUID(), method: 'cash', amountMinor: 4165 }],
        display: { currency: 'EUR', exponent: 2, taxInclusive: false, subtotalMinor: 3000, discountMinor: 0, taxMinor: 665, totalMinor: 4165,
          orderDiscountMinor: 0, lines: [{ clientLineId, amountMinor: 3000, discounts: [] }], shipping: [{ clientShippingId, amountMinor: 500 }] },
        taxByRate: [{ ratePpm: 190000, code: 'VAT', netMinor: 3500, taxMinor: 665, grossMinor: 4165 }] }, 5)
      const created = await result(sale)
      expect(created).toMatchObject({ status: 'applied', serverRefs: { totalMinor: 4165 } })
      const order = (await execute().loadRefundOrder(getContainer(), created.serverRefs.orderId))!
      return { ...session, orderId: order.id, lineId: order.lines[0].id, ids: [order.payment!.id], system: order.payment!.id, cards: [] }
    }

    it.each(['shipping', 'adjustment', 'no lines'])('E29: a credit on a refund with %s has the non-goods advice', async kind => {
      const sale = kind === 'shipping' ? await shippingSale() : await cashSale()
      const goods = kind === 'shipping' ? refund(sale, 1, 1785) : refund(sale, 1, 1100, 'cash', 100)
      if (kind === 'shipping') goods.payload.shippingMinor = 595
      const item = kind === 'no lines' ? await amountOnly(sale) : await stop(sale, goods)
      await adminReturn(sale)
      await reviewMoney(sale, item, [await credit(sale, -1)])
    })

    it('E30: names an applied cash refund of shipping with its status', async () => {
      const sale = await shippingSale(), item = await stop(sale, refund(sale, 1, 1190))
      const other = refund(sale, 1, 1785, 'cash')
      other.payload.shippingMinor = 595
      expect(await result(other)).toMatchObject({ status: 'applied', refund: { totalMinor: 1785, byMethod: { cash: 1785 } } })
      expect(await paid(sale)).toBe(17.85)
      await reviewMoney(sale, item, [tillMoney((await row(other.id)).id, '17.85', 'applied')])
    })

    it('E31: names a parked goodwill refund with its status', async () => {
      const sale = await cashSale(), item = await stop(sale)
      const other = await never(sale, false, goodwill(sale, 200, 'cash'))
      await reviewMoney(sale, item, [tillMoney((await row(other.id)).id, '2.00', 'needs_admin')])
    })

    it('E32: ends a refund of goods and shipping with no other money found', async () => {
      const sale = await shippingSale(), item = refund(sale, 1, 1785)
      item.payload.shippingMinor = 595
      await stop(sale, item)
      expect(await ended(sale, item)).not.toContain(baselineAdvice(sale))
    })

    /** medusapos/app#1987: Medusa Admin cancels the sale's one fulfillment and fulfills `again` units. */
    async function cancelFulfillment(sale: Sale, again: number) {
      const start = await stock(), { fulfillment_id: id } = await db()('order_fulfillment').where({ order_id: sale.orderId }).first()
      await post(`/admin/orders/${sale.orderId}/fulfillments/${id}/cancel`)
      if (again) await post(`/admin/orders/${sale.orderId}/fulfillments`, { location_id: location, ...items(sale.lineId, again) })
      expect(await stock()).toBe(start + 3 - again)
      return id as string
    }

    it.each(['paid in Admin', 'not paid', 'web order'])('L1: ends a refund whose fulfillment was cancelled (%s)', async state => {
      const web = state === 'web order', sale = web ? await webSale() : await cashSale(), start = await stock()
      const item = await stop(sale, web ? refund(sale, 1, 1190) : unit(sale)), again = web ? 0 : 2, id = await cancelFulfillment(sale, again)
      expect(await goodsParked(item, `return ${id} other`)).toContain(`Fulfillment ${id} with units of this refund's lines was cancelled.`)
      const money = state === 'paid in Admin' ? await adminRefund(sale, 10, sale.system) : null
      if (money) await reviewMoney(sale, item, [unrecordedMoney(sale.system!, '10.00')], undefined, [id])
      else await ended(sale, item, [], [], [id])
      expect(await effects(sale)).toEqual({ stock: start + 3 - again, returns: [], money: money ? [[money, 10]] : [], stripe: [] })
    })

    it.each(['noted other', 'one of two noted', 'both listed', 'return listed', 'shipping refund'])('L3: what end advises after a cancelled fulfillment (%s)', async state => {
      const shipping = state === 'shipping refund', noted = state.includes('noted'), sale = shipping ? await shippingSale() : await cashSale()
      const goods = shipping ? refund(sale, 1, 1785) : unit(sale)
      if (shipping) goods.payload.shippingMinor = 595
      const item = await stop(sale, goods), first = await cancelFulfillment(sale, 3), ids = [first]
      if (state === 'one of two noted' || state === 'both listed') {
        const { fulfillment_id: second } = await db()('order_fulfillment').where({ order_id: sale.orderId }).whereNot({ fulfillment_id: first }).first()
        await post(`/admin/orders/${sale.orderId}/fulfillments/${second}/cancel`)
        await post(`/admin/orders/${sale.orderId}/fulfillments`, { location_id: location, ...items(sale.lineId, 3) })
        ids.push(second)
      }
      if (state === 'return listed') await adminReturn(sale)
      if (noted) await resolve(item.id, 'return', first, 'other')
      await adminRefund(sale, 10, sale.system)
      await reviewMoney(sale, item, [unrecordedMoney(sale.system!, '10.00')], undefined, noted ? ids.slice(1) : ids.sort())
    })

    it.each(['return', 'receive'] as const)('L4: the advice after a cancelled fulfillment ends a refund stopped at its %s', async step => {
      const sale = await cashSale(), item = await stop(sale, unit(sale), step), own = (await row(item.id)).return_id, id = await cancelFulfillment(sale, 2)
      const money = await adminRefund(sale, 10, sale.system), start = await stock(), edit = `/admin/order-edits/${sale.orderId}`
      const advice = new RegExp(cancelledAdvice(item, [id], own ? [own] : []).replace(/[.?()]/g, '\\$&'))
      await refused(sale, item, advice)
      await post('/admin/order-edits', { order_id: sale.orderId })
      await post(`${edit}/items/item/${sale.lineId}`, { quantity: 2 })
      await post(`${edit}/confirm`)
      expect(await stock()).toBe(start)
      await refused(sale, item, advice) // The order edit is listed now too.
      await ended(sale, item, own ? [own] : [], [unrecordedMoney(sale.system!, '10.00')], [id])
      await baseline(sale.orderId, money, 'hand-made')
      expect(await result(refund(sale, 3, 3000))).toMatchObject({ status: 'rejected',
        error: { code: 'quantity_exceeds', data: { lines: [{ orderLineId: sale.lineId, quantity: 3, refundableQuantity: 2 }] } } })
      // The payment still holds the money of three units, so the till leaves the other two to Medusa Admin.
      expect(await result(refund(sale, 2, 2000))).toMatchObject({ status: 'rejected', error: { code: 'order_state', data: { state: 'money_drift' } } })
      expect(await stock()).toBe(start)
      expect(await paid(sale)).toBe(10)
    })

    it('an other noted for another refund does not count for this one', async () => {
      const sale = await cashSale(), item = await stop(sale), id = await cancelFulfillment(sale, 2)
      const note = { refundId: 'another-refund', returnId: id, goods: 'other', at: new Date().toISOString() }
      await db()('order').where({ id: sale.orderId }).update({ metadata: db().raw("coalesce(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ tally_refund_returns: [note] })]) })
      await ended(sale, item, [], [], [id])
    })

    it('L2: a refund without goods goes on after the fulfillment was cancelled', async () => {
      const sale = await cashSale(), item = await amountOnly(sale)
      await cancelFulfillment(sale, 2)
      const before = await effects(sale)
      await resolve(item.id, 'resume')
      expect(await row(item.id)).toMatchObject({ status: 'applied' })
      expect(await effects(sale)).toEqual({ ...before, money: [[expect.any(String), 5]] })
    })
  },
})
