import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { FeatureFlag } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import { expectNoAmountToPay, moneyNotSentHarness } from './money-not-sent-harness'

jest.setTimeout(240000)
FeatureFlag.setFlag('rbac', true)

// `tally-ledger-resolve <commandId> receive` (#1972). The sale is 3 x 4.00, paid 4.00 cash and 8.00 by card; the refund gives
// one unit back in cash. `refuseCard` turns the card into a payment the plugin doesn't refund, so `resume` can't run.
medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app'), env: { MEDUSA_FF_RBAC: 'true' },
  testSuite: ({ api, getContainer }) => {
    const { db, command, send, result, row, ledger, resolve, baseline, open, sell, refund, medusa, stripe, snapshot, adminRefund } =
      moneyNotSentHarness({ api, getContainer })
    type Sale = Awaited<ReturnType<typeof sell>>
    type Item = ReturnType<typeof refund>
    const built = '../../.medusa/server/src'
    const steps = () => require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')
    const receiving = () => require(`${built}/workflows/tally-order-refund/receive`) as typeof import('../../src/workflows/tally-order-refund/receive')
    const execute = () => require(`${built}/workflows/tally-order-refund/execute`) as typeof import('../../src/workflows/tally-order-refund/execute')
    const goods = () => require(`${built}/workflows/tally-order-refund/goods-returned`) as typeof import('../../src/workflows/tally-order-refund/goods-returned')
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
    async function adminReceive(id: string, lineId: string, quantity: number) {
      await post(`/admin/returns/${id}/receive`)
      await post(`/admin/returns/${id}/receive-items`, items(lineId, quantity))
      await post(`/admin/returns/${id}/receive/confirm`)
    }
    async function adminRequest(sale: Sale, quantity: number) {
      const { return: { id } } = await post('/admin/returns', { order_id: sale.orderId, location_id: location })
      await post(`/admin/returns/${id}/request-items`, items(sale.lineId, quantity))
      await post(`/admin/returns/${id}/request`)
      return id as string
    }
    async function adminReturn(sale: Sale, quantity = 1) {
      const id = await adminRequest(sale, quantity)
      await adminReceive(id, sale.lineId, quantity)
      return id
    }
    const edit = (sale: Sale) => post('/admin/order-edits', { order_id: sale.orderId })
    const endEdit = async (sale: Sale) =>
      expect((await api.delete(`/admin/order-edits/${sale.orderId}`, { headers })).status).toBe(200)

    /** Deletes a return in Admin, which leaves its received units counted. */
    async function deleteReturn(id: string) {
      await post(`/admin/returns/${id}/receive`)
      expect((await api.delete(`/admin/returns/${id}/request`, { headers })).status).toBe(200)
    }
    /** Requests units again on a return, which makes it `requested` whatever it already received. */
    async function askAgain(sale: Sale, id: string, quantity = 1) {
      await post(`/admin/returns/${id}/receive`)
      await post(`/admin/returns/${id}/request-items`, items(sale.lineId, quantity))
      await post(`/admin/returns/${id}/request`)
      expect((await db()('return').where({ id }).first('status')).status).toBe('requested')
    }

    const mixedSale = () => sell(3, 400, 800), cashSale = () => sell(3, 400, 0)
    const unit = (sale: Sale) => refund(sale, 1, 400, 'cash')
    async function refuseCard(sale: Sale) {
      expect(await db()('tally_terminal_payment').where({ payment_intent_id: sale.cards[0].pi, state: 'recorded' })
        .update({ state: 'authorized' })).toBe(1)
    }
    async function stop(sale: Sale, item = unit(sale), step: 'findOwnOpenReturn' | 'requestReturn' | 'receiveStep' = 'findOwnOpenReturn') {
      const fail = jest.spyOn(steps(), step).mockRejectedValueOnce(new Error('interrupted'))
      expect(await send(item)).toMatchObject({ id: item.id, code: 'needs_admin', reason: 'admin_check' })
      expect(fail).toHaveBeenCalledTimes(1)
      fail.mockRestore()
      expect(await row(item.id)).toMatchObject({ status: 'needs_admin', received_at: null, money_started_at: null,
        return_id: step === 'findOwnOpenReturn' ? null : expect.any(String) })
      return item
    }
    async function stock() {
      const levels = await db()('inventory_level').where({ location_id: location }).select('stocked_quantity')
      return levels.reduce((total, level) => total + Number(level.stocked_quantity), 0)
    }
    async function effects(sale: Sale) {
      const returns = await db()('return').where({ order_id: sale.orderId }).whereNull('deleted_at')
      return { stock: await stock(), returns: returns.map(part => [part.id, part.status]).sort(),
        money: (await medusa(sale)).map(part => [part.id, Number(part.amount)]), stripe: stripe(sale) }
    }
    /** Ends the database connection that holds the order's refund lock. */
    async function loseLock(sale: Sale) {
      const { rows } = await db().raw("select pid from pg_locks where locktype = 'advisory' and granted and pid <> pg_backend_pid() and ((classid::bigint << 32) | objid::bigint) = ((hashtext('tally_refund')::bigint & 4294967295) << 32 | (hashtext(?)::bigint & 4294967295))", [sale.orderId])
      expect(rows).toHaveLength(1)
      await db().raw('select pg_terminate_backend(?)', [rows[0].pid])
    }
    const reasonOf = async (item: Item) => (await ledger(item.id)).needs_admin_reason

    /** `receive` records the goods from one return, moves no money and leaves the refund parked under the same code, but for `goods_returned`. */
    async function received(sale: Sale, item: Item, stockDelta = 1, returnDelta = 1, status: 'received' | 'requested' | 'deleted' = 'received') {
      const before = await effects(sale), prior = await row(item.id), command = await ledger(item.id)
      const money = jest.spyOn(steps(), 'moneyStep')
      await resolve(item.id, 'receive')
      expect(money).not.toHaveBeenCalled()
      money.mockRestore()
      const after = await effects(sale), current = await row(item.id)
      expect(after).toMatchObject({ stock: before.stock + stockDelta, money: before.money, stripe: before.stripe })
      expect(after.returns).toHaveLength(before.returns.length + returnDelta)
      if (status !== 'deleted') expect(after.returns).toContainEqual([current.return_id, status])
      expect(current).toEqual({ ...prior, return_id: current.return_id, received_at: expect.any(Date), updated_at: expect.any(Date) })
      // Only a return that is gone from Medusa or cancelled there, with no unit back on it, is replaced.
      if (status === 'deleted' || before.returns.some(([id, status]) => id === prior.return_id && status !== 'canceled')) expect(current.return_id).toBe(prior.return_id)
      else expect(before.returns.map(([id]) => id)).not.toContain(current.return_id)
      const entry = await ledger(item.id), { reason, ...rest } = command.needs_admin_reason
      expect(entry).toEqual({ ...command, updated_at: expect.any(Date), needs_admin_reason: { ...rest, ...(reason && reason !== 'goods_returned' && { reason }), step: 'refund',
        message: `Goods recorded from return ${current.return_id} for refund ${prior.id}. This command moved no money. If the customer is still owed this refund, run tally-ledger-resolve ${item.id} resume: it pays. If Medusa already shows this refund's money, run tally-ledger-resolve ${item.id} apply <medusaRefundId>. If the customer was already paid another way, run neither: leave this refund parked; a manager can end it on the till that made it.` } })
      expectNoAmountToPay(entry.needs_admin_reason.message)
      return current.return_id as string
    }
    /** The run throws and changes neither Medusa nor the refund's row and command. */
    async function refused(sale: Sale, run: () => Promise<unknown>, reason: string | RegExp) {
      const before = await snapshot(sale), medusaBefore = await effects(sale)
      // A Medusa workflow can throw a plain object, which rejects.toThrow doesn't take for an error.
      const failure = await run().then(() => undefined, error => error)
      expect(failure?.message).toMatch(reason)
      expect(await snapshot(sale)).toEqual(before)
      expect(await effects(sale)).toEqual(medusaBefore)
    }
    /** Exactly one payment in all (4.00 a unit), on the refund's own row, and a resend answers with the stored result. */
    async function settled(sale: Sale, item: Item, id?: string) {
      const refunds = await medusa(sale)
      expect(refunds.map(part => Number(part.amount))).toEqual([Number(item.payload.totalMinor) / 100])
      if (id) expect(refunds[0].id).toBe(id)
      expect(stripe(sale)).toEqual([])
      expect(await row(item.id)).toMatchObject({ status: 'applied', medusa_refund_id: refunds[0].id, medusa_refunds: [{ refundId: refunds[0].id }] })
      expect(await ledger(item.id)).toMatchObject({ status: 'applied', needs_admin_reason: null })
      const before = await effects(sale)
      expect(await result(item)).toMatchObject({ id: item.id, status: 'duplicate' })
      expect(await effects(sale)).toEqual(before)
    }
    /** The run parks the refund again and moves nothing. */
    async function parks(sale: Sale, item: Item, action: 'receive' | 'resume', reason: Record<string, unknown>) {
      const before = await effects(sale), prior = await row(item.id)
      if (reason.reason === 'goods_returned' || !reason.reason) await resolve(item.id, action)
      else await expect(resolve(item.id, action)).rejects.toThrow(`stays parked (${reason.reason})`)
      expect(await effects(sale)).toEqual(before)
      expect(await row(item.id)).toEqual({ ...prior, updated_at: expect.any(Date) })
      const entry = await ledger(item.id)
      expect(entry).toMatchObject({ status: 'needs_admin', needs_admin_reason: { refundId: prior.id, ...reason } })
      return entry.needs_admin_reason.message as string
    }
    async function closeSession(sale: Sale) {
      expect(await result(command('register.session.transition', { sessionId: sale.sessionId, status: 'closed',
        at: '2026-01-01T10:00:00.000Z', counted: { cash: 500, external: 800 } }))).toMatchObject({ status: 'applied' })
    }

    it('R1: records the goods of a refund that resume cannot pay, then an Admin refund is applied', async () => {
      const sale = await mixedSale(), start = await stock(), item = await stop(sale)
      await refuseCard(sale)
      const told = await parks(sale, item, 'resume', { reason: 'payment_provider', step: 'payment' })
      expect(told).toContain(`The returned goods are not recorded yet: run tally-ledger-resolve ${item.id} receive first. `)
      expectNoAmountToPay(told)
      const before = await effects(sale), answer = await send(item)
      expect(answer).toMatchObject({ id: item.id, code: 'needs_admin', reason: 'payment_provider' })
      expect(await effects(sale)).toEqual(before)
      const id = await received(sale, item)
      const after = { stock: start + 1, returns: [[id, 'received']], money: [], stripe: [] }
      expect(await effects(sale)).toEqual(after)
      expect(await send(item)).toEqual(answer)
      expect(await effects(sale)).toEqual(after)
      // The same refusal as before, without the sentence about the goods.
      expect(await parks(sale, item, 'resume', { reason: 'payment_provider', step: 'payment' }))
        .toBe(told.replace(`The returned goods are not recorded yet: run tally-ledger-resolve ${item.id} receive first. `, ''))
      const paid = await adminRefund(sale, 4, sale.system)
      await resolve(item.id, 'apply', paid)
      await settled(sale, item, paid)
      expect(await effects(sale)).toEqual({ ...after, money: [[paid, 4]] })
    })

    it('R2: records the goods of a refund that was already paid in Admin, then applies it', async () => {
      const sale = await mixedSale(), start = await stock(), item = await stop(sale)
      await refuseCard(sale)
      const paid = await adminRefund(sale, 4, sale.system)
      const told = await parks(sale, item, 'resume', { reason: 'refund_unrecorded', step: 'payment' })
      expect(told).toContain(`run tally-ledger-resolve ${item.id} receive first`)
      await refused(sale, () => resolve(item.id, 'apply', paid), `has not been received; run tally-ledger-resolve ${item.id} receive first, or return <returnId> same`)
      const id = await received(sale, item)
      await resolve(item.id, 'apply', paid)
      await settled(sale, item, paid)
      expect(await effects(sale)).toEqual({ stock: start + 1, returns: [[id, 'received']], money: [[paid, 4]], stripe: [] })
    })

    it('R3: a baselined Admin refund is recorded after receive, unbaseline and apply', async () => {
      const sale = await mixedSale(), start = await stock(), item = await stop(sale)
      await refuseCard(sale)
      const paid = await adminRefund(sale, 4, sale.system)
      await baseline(sale.orderId, paid, 'hand-made')
      await parks(sale, item, 'resume', { reason: 'payment_provider', step: 'payment' })
      const { unbaselineOrderRefund } = require(`${built}/workflows/tally-order-refund/unbaseline`) as typeof import('../../src/workflows/tally-order-refund/unbaseline')
      const unbaseline = () => unbaselineOrderRefund(getContainer(), { commandId: item.id, medusaRefundId: paid, who: 'Pat Lee', reason: 'wrong baseline', now: new Date() })
      await refused(sale, unbaseline, `run tally-ledger-resolve ${item.id} receive first`)
      const id = await received(sale, item)
      await unbaseline()
      await resolve(item.id, 'apply', paid)
      await settled(sale, item, paid)
      expect(await effects(sale)).toEqual({ stock: start + 1, returns: [[id, 'received']], money: [[paid, 4]], stripe: [] })
    })

    it('R4: receives the return the refund already requested', async () => {
      const sale = await mixedSale(), item = await stop(sale, unit(sale), 'receiveStep')
      await refuseCard(sale)
      const { return_id: own } = await row(item.id)
      expect((await effects(sale)).returns).toEqual([[own, 'requested']])
      // Another failure leaves the refund parked with the same open return.
      jest.spyOn(steps(), 'receiveStep').mockRejectedValueOnce(new Error('receive probe'))
      await refused(sale, () => resolve(item.id, 'receive'), /Medusa did not record its goods: receive probe\. This command moved no money; the refund stays parked/)
      expect(await received(sale, item, 1, 0)).toBe(own)
    })

    it.each(['the till', 'Medusa Admin'])('R5: writes down a return that %s already received', async by => {
      const sale = await mixedSale(), start = await stock(), item = unit(sale)
      if (by === 'Medusa Admin') {
        await stop(sale, item, 'receiveStep')
        await adminReceive((await row(item.id)).return_id, sale.lineId, 1)
      } else {
        const real = steps().receiveStep
        jest.spyOn(steps(), 'receiveStep').mockImplementationOnce(async (...args) => {
          await real(...args)
          throw new Error('interrupted after Medusa received')
        })
        expect(await send(item)).toMatchObject({ code: 'needs_admin', reason: 'admin_check' })
      }
      await refuseCard(sale)
      expect(await row(item.id)).toMatchObject({ received_at: null })
      expect(await stock()).toBe(start + 1)
      await received(sale, item, 0, 0)
      expect(await stock()).toBe(start + 1)
    })

    it('R6: refuses goods already recorded and a refund without goods', async () => {
      const sale = await mixedSale(), item = await stop(sale)
      await refuseCard(sale)
      await received(sale, item)
      await refused(sale, () => resolve(item.id, 'receive'), `Refund ${(await row(item.id)).id}'s goods are already recorded; nothing written`)
      const other = await cashSale(), goodwill = refund(other, 0, 400, 'cash', 400)
      jest.spyOn(steps(), 'moneyStep').mockRejectedValueOnce(new Error('interrupted'))
      expect(await send(goodwill)).toMatchObject({ code: 'needs_admin', reason: 'money_unconfirmed' })
      await refused(other, () => resolve(goodwill.id, 'receive'), `Refund ${(await row(goodwill.id)).id} has no goods; nothing written`)
      await refused(other, () => resolve(goodwill.id, 'receive', 'now'), /^Usage: .*\|receive\|/)
    })

    it('R7: keeps the refund parked when an order edit is open', async () => {
      const sale = await mixedSale(), start = await stock(), item = await stop(sale)
      await refuseCard(sale)
      await parks(sale, item, 'resume', { reason: 'payment_provider', step: 'payment' })
      const prior = await row(item.id), command = await ledger(item.id)
      await edit(sale)
      const failure = await resolve(item.id, 'receive').then(() => undefined, error => error)
      expect(failure?.message).toContain(`Refund ${prior.id}: Medusa did not record its goods: `)
      expect(failure.message).toContain('This command moved no money; the refund stays parked.')
      expect(failure.message).toContain(`run tally-ledger-resolve ${item.id} receive again`)
      expectNoAmountToPay(failure.message)
      expect(await row(item.id)).toEqual({ ...prior, updated_at: expect.any(Date) })
      expect(prior).toMatchObject({ status: 'needs_admin', return_id: null, received_at: null })
      expect(await ledger(item.id)).toEqual(command)
      const after = await effects(sale)
      expect(after).toMatchObject({ stock: start, money: [], stripe: [] })
      expect(after.returns.filter(([, status]) => status !== 'canceled')).toEqual([])
      await endEdit(sale)
      await received(sale, item)
      expect(await stock()).toBe(start + 1)
    })

    it('R7: cancels its own return when Medusa refuses it because Admin took all units meanwhile', async () => {
      const sale = await mixedSale(), start = await stock(), item = await stop(sale), real = steps().beginReturn
      await refuseCard(sale)
      const prior = await row(item.id), command = await ledger(item.id)
      let outside = ''
      jest.spyOn(steps(), 'beginReturn').mockImplementationOnce(async (...args) => {
        outside = await adminRequest(sale, 3)
        return real(...args)
      })
      const failure = await resolve(item.id, 'receive').then(() => undefined, error => error)
      expect(failure?.message).toContain(`Refund ${prior.id}: Medusa did not record its goods: `)
      expect(await row(item.id)).toEqual({ ...prior, updated_at: expect.any(Date) })
      expect(prior).toMatchObject({ status: 'needs_admin', return_id: null, received_at: null })
      expect(await ledger(item.id)).toEqual(command)
      const after = await effects(sale)
      expect(after).toMatchObject({ stock: start, money: [], stripe: [] })
      expect(after.returns.filter(([, status]) => status !== 'canceled')).toEqual([[outside, 'requested']])
      // The goods check sees that return now.
      expect(await parks(sale, item, 'receive', { reason: 'goods_returned', step: 'return' })).toContain(`Return ${outside} is requested.`)
    })

    // Medusa takes a request for more units than were sold once the others are received, so the plugin's own check stops it.
    it('R7: receives nothing when all units were received in Admin after the first check', async () => {
      const sale = await mixedSale(), start = await stock(), item = await stop(sale), real = steps().beginReturn
      await refuseCard(sale)
      let outside = ''
      jest.spyOn(steps(), 'beginReturn').mockImplementationOnce(async (...args) => {
        outside = await adminReturn(sale, 3)
        return real(...args)
      })
      await resolve(item.id, 'receive')
      const own = (await row(item.id)).return_id
      expect(await row(item.id)).toMatchObject({ status: 'needs_admin', return_id: expect.any(String), received_at: null })
      expect(await reasonOf(item)).toMatchObject({ reason: 'goods_returned', step: 'receive', message: expect.stringContaining(`Return ${outside} is received.`) })
      expect((await reasonOf(item)).message).toContain(`Leave this refund's return ${own} open and do not receive it.`)
      expect(await effects(sale)).toEqual({ stock: start + 3, returns: [[outside, 'received'], [own, 'requested']].sort(), money: [], stripe: [] })
      // The manager can still record Admin's return, which cancels the refund's own one.
      await resolve(item.id, 'return', outside, 'same')
      expect(await row(item.id)).toMatchObject({ return_id: outside, received_at: expect.any(Date) })
      expect((await effects(sale)).returns).toEqual([[outside, 'received'], [own, 'canceled']].sort())
    })

    it('R8: only one of two receives runs, and a second one after it finds the goods recorded', async () => {
      const sale = await mixedSale(), item = await stop(sale), real = steps().requestReturn
      await refuseCard(sale)
      let second: Error | undefined
      jest.spyOn(steps(), 'requestReturn').mockImplementationOnce(async (...args) => {
        second = await resolve(item.id, 'receive').then(() => undefined, (error: Error) => error)
        return real(...args)
      })
      await received(sale, item)
      expect(second?.message).toBe(`A refund of order ${sale.orderId} is in progress; try again`)
    })

    it('R8: reads the refund again once it holds the lock', async () => {
      const sale = await mixedSale(), item = await stop(sale), real = execute().takeOrderLock
      await refuseCard(sale)
      // Another receive finishes between the first look at the refund and the lock.
      const lock = jest.spyOn(execute(), 'takeOrderLock').mockImplementationOnce(async (...args) => {
        await received(sale, item)
        return real(...args)
      })
      await expect(resolve(item.id, 'receive')).rejects.toThrow('goods are already recorded; nothing written')
      expect(lock.mock.calls.length).toBeGreaterThan(1)
      expect((await effects(sale)).returns).toEqual([[(await row(item.id)).return_id, 'received']])
    })

    it('R8: receive and resume of the same order do not run together', async () => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale), other = await stop(sale)
      const real = steps().receiveStep, refusals: string[] = []
      const note = (error: Error) => { refusals.push(error.message) }
      jest.spyOn(steps(), 'receiveStep').mockImplementationOnce(async (...args) => {
        await resolve(item.id, 'receive').catch(note)
        await receiving().receiveRefundGoods(getContainer(), item.id).catch(note)
        await resolve(other.id, 'receive').catch(note)
        return real(...args)
      })
      await resolve(item.id, 'resume')
      expect(refusals).toEqual([
        `Command ${item.id}'s run was interrupted or is still running; run tally-ledger-resolve ${item.id} resume first; nothing written`,
        `A refund of order ${sale.orderId} is in progress; try again`, `A refund of order ${sale.orderId} is in progress; try again`])
      await settled(sale, item)
      expect(await effects(sale)).toMatchObject({ stock: start + 1, returns: [[(await row(item.id)).return_id, 'received']] })
      expect(await row(other.id)).toMatchObject({ status: 'needs_admin', return_id: null, received_at: null })
    })

    it('R8: stops before the next write when it no longer holds the lock', async () => {
      const sale = await mixedSale(), start = await stock(), item = await stop(sale), real = steps().requestReturn
      await refuseCard(sale)
      jest.spyOn(steps(), 'requestReturn').mockImplementationOnce(async (...args) => {
        await real(...args)
        const { rows } = await db().raw("select pid from pg_locks where locktype = 'advisory' and granted and pid <> pg_backend_pid() and ((classid::bigint << 32) | objid::bigint) = ((hashtext('tally_refund')::bigint & 4294967295) << 32 | (hashtext(?)::bigint & 4294967295))", [sale.orderId])
        expect(rows).toHaveLength(1)
        await db().raw('select pg_terminate_backend(?)', [rows[0].pid])
      })
      await expect(resolve(item.id, 'receive')).rejects.toThrow()
      const own = (await row(item.id)).return_id
      expect(await row(item.id)).toMatchObject({ status: 'needs_admin', return_id: expect.any(String), received_at: null })
      expect((await ledger(item.id)).status).toBe('needs_admin')
      expect(await effects(sale)).toEqual({ stock: start, returns: [[own, 'requested']], money: [], stripe: [] })
      expect(await received(sale, item, 1, 0)).toBe(own)
    })

    it.each(['refundable', 'refused'])('R9: records goods after the register session closed (card %s)', async card => {
      const sale = await mixedSale(), item = await stop(sale)
      if (card === 'refused') await refuseCard(sale)
      await closeSession(sale)
      const closed = async () => card === 'refused' ? parks(sale, item, 'resume', { reason: 'session_closed', step: 'session' })
        : (await resolve(item.id, 'resume'), (await reasonOf(item)).message as string)
      const told = await closed()
      expect(await reasonOf(item)).toMatchObject({ reason: 'session_closed' })
      expect(await send(item)).toMatchObject({ code: 'needs_admin', reason: 'session_closed' })
      await edit(sale)
      const prior = await row(item.id), entry = await ledger(item.id), before = await effects(sale)
      const failure = await resolve(item.id, 'receive').then(() => undefined, error => error)
      expect(failure?.message).toContain(`Refund ${prior.id}: Medusa did not record its goods: `)
      expect(await row(item.id)).toEqual({ ...prior, updated_at: expect.any(Date) })
      expect(await ledger(item.id)).toEqual(entry)
      expect(entry).toMatchObject({ status: 'needs_admin', needs_admin_reason: { reason: 'session_closed' } })
      expect(await effects(sale)).toEqual(before)
      await endEdit(sale)
      await received(sale, item)
      expect(await reasonOf(item)).toMatchObject({ reason: 'session_closed', step: 'refund' })
      const after = await effects(sale)
      expect(await closed()).toBe(told)
      expect(await effects(sale)).toEqual(after)
      const next = await open()
      if (card === 'refundable') {
        await resolve(item.id, 'move', next.sessionId)
        await settled(sale, item)
      } else await expect(resolve(item.id, 'move', next.sessionId)).rejects.toThrow('stays parked (payment_provider)')
      expect((await row(item.id)).session_id).toBe(next.sessionId)
      expect(await effects(sale)).toMatchObject({ stock: after.stock, returns: after.returns })
    })

    it('R10: applies an Admin refund of an ordinary sale after receive', async () => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale), paid = await adminRefund(sale, 4, sale.system)
      const id = await received(sale, item)
      await resolve(item.id, 'apply', paid)
      await settled(sale, item, paid)
      expect(await effects(sale)).toMatchObject({ stock: start + 1, returns: [[id, 'received']] })
    })

    it('R10: resume pays an ordinary sale once after receive', async () => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale), id = await received(sale, item)
      await resolve(item.id, 'resume')
      await settled(sale, item)
      expect(await effects(sale)).toMatchObject({ stock: start + 1, returns: [[id, 'received']] })
    })

    it('R10: resume still looks for unrecorded money before it receives', async () => {
      const sale = await cashSale(), item = await stop(sale, unit(sale), 'receiveStep')
      await adminRefund(sale, 4, sale.system)
      await resolve(item.id, 'resume')
      expect(await reasonOf(item)).toMatchObject({ reason: 'refund_unrecorded', step: 'receive' })
      expect((await effects(sale)).returns).toEqual([[(await row(item.id)).return_id, 'requested']])
      expect((await row(item.id)).received_at).toBeNull()
    })

    it('R11: does not restock a line the till marked as not restocked', async () => {
      const sale = await mixedSale(), start = await stock(), item = unit(sale)
      item.payload.lines = [{ orderLineId: sale.lineId, quantity: 1, restock: false }]
      await stop(sale, item)
      await refuseCard(sale)
      await received(sale, item, 0)
      expect(await stock()).toBe(start)
    })

    it('R12: refuses an interrupted refund and an order.create', async () => {
      const sale = await mixedSale(), item = await stop(sale)
      await refuseCard(sale)
      await db()('tally_refund').where({ command_id: item.id }).update({ status: 'in_progress' })
      await db()('tally_command').where({ id: item.id }).update({ status: 'in_progress', needs_admin_reason: null })
      await refused(sale, () => resolve(item.id, 'receive'), `run tally-ledger-resolve ${item.id} resume first; nothing written`)
      await refused(sale, () => receiving().receiveRefundGoods(getContainer(), item.id), 'is not an order.refund parked needs_admin; nothing written')
      const { id } = await db()('tally_command').where({ type: 'order.create' }).first('id')
      expect(await db()('tally_command').where({ id }).update({ status: 'needs_admin' })).toBe(1)
      const entry = await ledger(id)
      await refused(sale, () => resolve(id, 'receive'), `Command ${id} is an order.create; receive is for an order.refund; nothing written`)
      expect(await ledger(id)).toEqual(entry)
    })

    it.each([false, true])('R13: apply explains a refund without parts on a sale without a manual payment (goods received: %s)', async done => {
      const sale = await mixedSale(), item = await stop(sale)
      if (done) await received(sale, item)
      expect(await db()('tally_refund').where({ command_id: item.id }).update({ medusa_refunds: '[]' })).toBe(1)
      expect(await db()('payment').where({ id: sale.system! }).update({ provider_id: 'pp_stripe_stripe' })).toBe(1)
      const paid = await adminRefund(sale, 4)
      await refused(sale, () => resolve(item.id, 'apply', paid), /began before the plugin recorded which payment it is for, and the sale has no manual payment .*; nothing written$/)
    })

    it('R14: parks on a unit returned in Admin, and records those goods by `same`', async () => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale), id = await adminReturn(sale)
      const message = await parks(sale, item, 'receive', { reason: 'goods_returned', step: 'return' })
      expect(message).toContain(`Return ${id} is received.`)
      expect(message).toContain('This run moved no money and no stock.')
      expect(await parks(sale, item, 'resume', { reason: 'goods_returned', step: 'return' })).toBe(message)
      await resolve(item.id, 'return', id, 'same')
      await refused(sale, () => resolve(item.id, 'receive'), 'goods are already recorded; nothing written')
      const paid = await adminRefund(sale, 4, sale.system)
      await resolve(item.id, 'apply', paid)
      await settled(sale, item, paid)
      expect(await effects(sale)).toEqual({ stock: start + 1, returns: [[id, 'received']], money: [[paid, 4]], stripe: [] })
    })

    it('R14: receives its own unit after the Admin return was marked `other`', async () => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale), id = await adminReturn(sale)
      await parks(sale, item, 'receive', { reason: 'goods_returned', step: 'return' })
      await resolve(item.id, 'return', id, 'other')
      const own = await received(sale, item)
      expect(own).not.toBe(id)
      expect(await effects(sale)).toEqual({ stock: start + 2, returns: [[id, 'received'], [own, 'received']].sort(), money: [], stripe: [] })
    })

    it('R14: sees a unit returned in Admin after its own return was requested', async () => {
      const sale = await mixedSale(), item = await stop(sale, unit(sale), 'receiveStep')
      await refuseCard(sale)
      const id = await adminReturn(sale), own = (await row(item.id)).return_id
      const message = await parks(sale, item, 'receive', { reason: 'goods_returned', step: 'receive' })
      expect(message).toContain(`Return ${id} is received.`)
      expect(message).toContain(`Leave this refund's return ${own} open and do not receive it.`)
    })

    it('R15: parks on its own return partly received in Medusa', async () => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale, refund(sale, 2, 800, 'cash'), 'receiveStep')
      const id = (await row(item.id)).return_id
      await adminReceive(id, sale.lineId, 1)
      const message = await parks(sale, item, 'receive', { reason: 'goods_returned', step: 'receive' })
      expect(message).toContain(`Return ${id} of this refund is partly received in Medusa.`)
      expect(await parks(sale, item, 'resume', { reason: 'goods_returned', step: 'receive' })).toBe(message)
      expect(await effects(sale)).toEqual({ stock: start + 1, returns: [[id, 'partially_received']], money: [], stripe: [] })
    })

    it('R16: records the goods after an Admin credit, and resume does not pay', async () => {
      const sale = await cashSale(), item = await stop(sale)
      // Medusa takes a credit only while it owes something, so another unit went back in Admin first.
      const other = await adminReturn(sale)
      await parks(sale, item, 'receive', { reason: 'goods_returned', step: 'return' })
      await resolve(item.id, 'return', other, 'other')
      await post(`/admin/orders/${sale.orderId}/credit-lines`, { amount: -4, reference: 'refund', reference_id: sale.orderId })
      const { id: credit } = await db()('order_credit_line').where({ order_id: sale.orderId, reference: 'refund' }).first('id')
      await received(sale, item)
      const message = await parks(sale, item, 'resume', { step: 'refund' })
      expect(message).toContain(`Credit line ${credit} was added to this order after the refund began`)
      expect(await medusa(sale)).toEqual([])
    })

    it('R17: begins a new return when its own was cancelled in Medusa Admin, then resume pays once', async () => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale, unit(sale), 'receiveStep')
      const { return_id: own } = await row(item.id)
      await post(`/admin/returns/${own}/cancel`)
      expect(await parks(sale, item, 'resume', { step: 'return' })).toBe(`Return ${own} is canceled. This run moved no money and no stock. Run tally-ledger-resolve ${item.id} receive: it begins a new return, records the goods and pays nothing. If the customer is still owed this refund, run tally-ledger-resolve ${item.id} resume after it.`)
      expect((await reasonOf(item)).reason).toBeUndefined()
      expect((await row(item.id)).return_id).toBe(own)
      const id = await received(sale, item), returns = [[own, 'canceled'], [id, 'received']].sort()
      expect(id).not.toBe(own)
      expect(await effects(sale)).toEqual({ stock: start + 1, returns, money: [], stripe: [] })
      await resolve(item.id, 'resume')
      await settled(sale, item)
      expect(await effects(sale)).toMatchObject({ stock: start + 1, returns })
    })

    it.each(['gone', 'still open'])('R18: finishes after it cancelled its own return and lost the lock (Admin return %s)', async obstacle => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale), { beginReturn, cancelReturn } = steps()
      let outside = ''
      jest.spyOn(steps(), 'beginReturn').mockImplementationOnce(async (...args) => {
        outside = await adminRequest(sale, 3)
        return beginReturn(...args)
      })
      const cancel = jest.spyOn(steps(), 'cancelReturn').mockImplementationOnce(async (...args) => {
        await cancelReturn(...args)
        await loseLock(sale)
      })
      await expect(resolve(item.id, 'receive')).rejects.toThrow()
      expect(cancel).toHaveBeenCalledTimes(1)
      // The refund still names the return that Medusa no longer has.
      const { return_id: own } = await row(item.id)
      expect(own).toBe(cancel.mock.calls[0][1])
      expect(await db()('return').where({ id: own }).whereNull('deleted_at')).toEqual([])
      const before = await effects(sale)
      expect(before).toEqual({ stock: start, returns: [[outside, 'requested']], money: [], stripe: [] })
      if (obstacle === 'still open') {
        await resolve(item.id, 'receive')
        expect(await effects(sale)).toEqual(before)
        expect(await row(item.id)).toMatchObject({ status: 'needs_admin', return_id: null, received_at: null, money_started_at: null })
        const { message, ...reason } = await reasonOf(item)
        expect(reason).toMatchObject({ reason: 'goods_returned', step: 'return' })
        expect(message).toContain(`Return ${outside} is requested.`)
        expect(message).not.toContain(own)
      }
      await post(`/admin/returns/${outside}/cancel`)
      const id = await received(sale, item)
      await resolve(item.id, 'resume')
      await settled(sale, item)
      expect(await effects(sale)).toMatchObject({ stock: start + 1, returns: [[outside, 'canceled'], [id, 'received']].sort() })
    })

    // R9 checks that another code, `session_closed`, stays.
    it('R19: drops the code `goods_returned` once the goods are recorded', async () => {
      const sale = await cashSale(), item = await stop(sale), id = await adminReturn(sale)
      const next = `un tally-ledger-resolve ${item.id} resume, or tally-ledger-resolve ${item.id} receive if the customer was already paid: it records the goods and pays nothing.`
      expect(await parks(sale, item, 'receive', { reason: 'goods_returned', step: 'return' }))
        .toMatch(new RegExp(`After all listed returns are marked other or cancelled, r${next}$`))
      await resolve(item.id, 'return', id, 'other')
      expect(await reasonOf(item)).toMatchObject({ reason: 'goods_returned', step: 'return', message: `R${next} Resume will return one more unit and pay for it. Receive will return one more unit too, and pay nothing. Use other only when the customer brought back a second unit.` })
      await received(sale, item)
      expect(await reasonOf(item)).not.toHaveProperty('reason')
      expect(await reasonOf(item)).toMatchObject({ step: 'refund', message: expect.stringContaining('Goods recorded from return') })
      expect(await send(item)).toMatchObject({ id: item.id, code: 'needs_admin', reason: 'admin_check' })
    })

    it.each(['requested', 'open'])('R20: keeps a return an earlier run began when Medusa refuses (%s)', async status => {
      const sale = await cashSale(), start = await stock()
      if (status === 'open') jest.spyOn(steps(), 'cancelReturn').mockRejectedValueOnce(new Error('cancel interrupted'))
      const item = await stop(sale, unit(sale), status === 'open' ? 'requestReturn' : 'receiveStep'), prior = await row(item.id)
      // Medusa opens no order edit beside an open return, so there it refuses because the order is cancelled.
      const cancelOrder = (canceled_at: Date | null) => db()('order').where({ id: sale.orderId }).update({ canceled_at })
      await (status === 'open' ? cancelOrder(new Date()) : edit(sale))
      const command = await ledger(item.id), before = await effects(sale), cancel = jest.spyOn(steps(), 'cancelReturn').mockClear()
      expect(before).toEqual({ stock: start, returns: [[prior.return_id, status]], money: [], stripe: [] })
      const failure = await resolve(item.id, 'receive').then(() => undefined, error => error)
      expect(failure?.message).toContain(`Refund ${prior.id}: Medusa did not record its goods: `)
      expect(failure.message).toMatch(status === 'open' ? /has been canceled/ : /already has an existing active order change/)
      expect(cancel).not.toHaveBeenCalled()
      expect(await effects(sale)).toEqual(before)
      expect(await row(item.id)).toEqual(prior)
      expect(await ledger(item.id)).toEqual(command)
      await (status === 'open' ? cancelOrder(null) : endEdit(sale))
      expect(await received(sale, item, 1, 0)).toBe(prior.return_id)
    })

    it('R21: does not receive when it loses the lock after the last goods check', async () => {
      const sale = await mixedSale(), start = await stock(), item = await stop(sale, unit(sale), 'receiveStep'), real = goods().goodsReturned
      await refuseCard(sale)
      const prior = await row(item.id), before = await effects(sale), receive = jest.spyOn(steps(), 'receiveStep')
      const check = jest.spyOn(goods(), 'goodsReturned').mockImplementationOnce(real).mockImplementationOnce(async (...args) => {
        const found = await real(...args)
        await loseLock(sale)
        return found
      })
      await expect(resolve(item.id, 'receive')).rejects.toThrow()
      expect(check).toHaveBeenCalledTimes(2)
      expect(receive).not.toHaveBeenCalled()
      expect(await effects(sale)).toEqual(before)
      expect(await row(item.id)).toEqual(prior)
      expect(await received(sale, item, 1, 0)).toBe(prior.return_id)
      expect(await stock()).toBe(start + 1)
    })

    /** A refund whose own return received one unit, in Admin or by a run that stopped before it wrote that down. */
    async function ownReceived(sale: Sale, item = unit(sale), by: 'Medusa Admin' | 'the till' = 'Medusa Admin') {
      if (by === 'the till') {
        const real = steps().receiveStep
        jest.spyOn(steps(), 'receiveStep').mockImplementationOnce(async (...args) => {
          await real(...args)
          throw new Error('interrupted after Medusa received')
        })
        expect(await send(item)).toMatchObject({ code: 'needs_admin', reason: 'admin_check' })
      } else {
        await stop(sale, item, 'receiveStep')
        await adminReceive((await row(item.id)).return_id, sale.lineId, 1)
      }
      const { return_id: own, received_at } = await row(item.id)
      expect(received_at).toBeNull()
      return { item, own: own as string }
    }

    // A run that received the goods again, or on a new return, would change the stock or the returns.
    it.each([
      ['R22', 'Medusa Admin', 'receive', 'deleted'], ['R22', 'the till', 'resume', 'deleted'],
      ['R28', 'Medusa Admin', 'receive', 'requested'], ['R28', 'the till', 'resume', 'requested'],
      ['R29', 'Medusa Admin', 'receive', 'requested, deleted'],
    ] as const)('%s: records the unit %s received, by %s, from its own return (now %s)', async (_, by, action, state) => {
      const sale = await cashSale(), start = await stock(), { item, own } = await ownReceived(sale, unit(sale), by)
      if (state !== 'deleted') await askAgain(sale, own)
      if (state !== 'requested') await deleteReturn(own)
      const returns = state === 'requested' ? [[own, 'requested']] : []
      expect(await effects(sale)).toEqual({ stock: start + 1, returns, money: [], stripe: [] })
      if (action === 'receive') await received(sale, item, 0, 0, state === 'requested' ? 'requested' : 'deleted')
      await resolve(item.id, 'resume')
      await settled(sale, item)
      expect(await effects(sale)).toMatchObject({ stock: start + 1, returns })
      expect(await row(item.id)).toMatchObject({ return_id: own, received_at: expect.any(Date) })
      expect(await db()('return').where({ order_id: sale.orderId })).toHaveLength(1)
    })

    it('R28: does not count a unit on an item deleted from its live return', async () => {
      const sale = await cashSale(), item = await stop(sale, unit(sale), 'receiveStep'), { return_id: own } = await row(item.id)
      const live = await db()('return_item').where({ return_id: own }).first()
      await db()('return_item').insert({ ...live, id: 'retitem_deleted', received_quantity: 1, raw_received_quantity: { value: '1', precision: 20 }, deleted_at: new Date() })
      expect(await received(sale, item, 1, 0)).toBe(own)
    })

    it('R30: does not record a refund with one of its two units back on a return requested again', async () => {
      const sale = await cashSale(), start = await stock(), { item, own } = await ownReceived(sale, refund(sale, 2, 800, 'cash'))
      await askAgain(sale, own)
      for (const action of ['receive', 'resume'] as const)
        expect(await parks(sale, item, action, { reason: 'goods_returned', step: 'receive' })).toContain(`Return ${own} of this refund is partly received in Medusa.`)
      expect(await effects(sale)).toEqual({ stock: start + 1, returns: [[own, 'requested']], money: [], stripe: [] })
      await adminReceive(own, sale.lineId, 1)
      // Medusa compares the last receipt with every request of the line, so it still calls the return partly received.
      expect(await effects(sale)).toEqual({ stock: start + 2, returns: [[own, 'partially_received']], money: [], stripe: [] })
      await resolve(item.id, 'resume')
      await settled(sale, item)
      expect(await effects(sale)).toMatchObject({ stock: start + 2, returns: [[own, 'partially_received']] })
    })

    it.each(['partially_received', 'received'])('R31: replaces its own return when that was confirmed empty (%s) and deleted', async status => {
      const sale = await cashSale(), start = await stock()
      if (status === 'received') jest.spyOn(steps(), 'cancelReturn').mockRejectedValueOnce(new Error('cancel interrupted'))
      const item = await stop(sale, unit(sale), status === 'received' ? 'requestReturn' : 'receiveStep'), { return_id: own } = await row(item.id)
      if (status !== 'received') await post(`/admin/returns/${own}/receive`)
      await post(`/admin/returns/${own}/receive/confirm`)
      expect(await effects(sale)).toEqual({ stock: start, returns: [[own, status]], money: [], stripe: [] })
      await deleteReturn(own)
      expect(await parks(sale, item, 'resume', { step: 'return' })).toContain(`Return ${own} is missing.`)
      expect(await received(sale, item)).not.toBe(own)
      await resolve(item.id, 'resume')
      await settled(sale, item)
      expect(await stock()).toBe(start + 1)
    })

    it('R32: applies an Admin refund after it records the unit of a deleted return', async () => {
      const sale = await cashSale(), start = await stock(), { item, own } = await ownReceived(sale)
      await deleteReturn(own)
      const paid = await adminRefund(sale, 4, sale.system)
      await received(sale, item, 0, 0, 'deleted')
      await resolve(item.id, 'apply', paid)
      await settled(sale, item, paid)
      expect(await stock()).toBe(start + 1)
    })

    it.each(['deleted', 'requested'])('R33: resume looks for unrecorded money before it records a unit already back (%s return)', async state => {
      const sale = await cashSale(), { item, own } = await ownReceived(sale)
      await (state === 'deleted' ? deleteReturn(own) : askAgain(sale, own))
      await adminRefund(sale, 4, sale.system)
      const before = await effects(sale), prior = await row(item.id)
      await resolve(item.id, 'resume')
      expect(await reasonOf(item)).toMatchObject({ reason: 'refund_unrecorded', step: 'receive' })
      expect(await effects(sale)).toEqual(before)
      expect(await row(item.id)).toEqual({ ...prior, received_at: null, updated_at: expect.any(Date) })
    })

    it('R34: does not take a second unit of one line for the missing unit of another', async () => {
      const { variant_id: variantId } = await db()('order_line_item').where({ id: (await cashSale()).lineId }).first('variant_id')
      const { sessionId, registerId } = await open(), order = command('order.create', {}, 3)
      const lines = [2, 1].map(quantity => ({ clientLineId: randomUUID(), variantId, quantity, unitPriceMinor: 400 }))
      Object.assign(order.payload, { clientOrderId: randomUUID(), createdAt: order.createdAt, currency: 'EUR', pricesIncludeTax: true, sessionId, lines,
        subtotalMinor: 1008, taxMinor: 192, totalMinor: 1200, payments: [{ clientPaymentId: randomUUID(), method: 'cash', amountMinor: 1200 }],
        display: { currency: 'EUR', exponent: 2, taxInclusive: true, subtotalMinor: 1200, discountMinor: 0, taxMinor: 192, totalMinor: 1200, orderDiscountMinor: 0,
          lines: lines.map(line => ({ clientLineId: line.clientLineId, amountMinor: line.quantity * 400, discounts: [] })) },
        taxByRate: [{ ratePpm: 190000, code: 'VAT', netMinor: 1008, taxMinor: 192, grossMinor: 1200 }] })
      const { serverRefs: { orderId } } = await result(order)
      const sold = await db()('order_item').where({ order_id: orderId }).select('item_id', 'quantity')
      const [two, one] = [2, 1].map(quantity => sold.find(line => Number(line.quantity) === quantity)!.item_id as string)
      const ids = await db()('payment as p').join('order_payment_collection as o', 'o.payment_collection_id', 'p.payment_collection_id')
        .where('o.order_id', orderId).pluck('p.id')
      const sale: Sale = { orderId, sessionId, registerId, lineId: two, cards: [], system: ids[0], ids }, start = await stock()
      const item = refund(sale, 1, 800, 'cash')
      item.payload.lines = [two, one].map(orderLineId => ({ orderLineId, quantity: 1, restock: true }))
      const { own } = await ownReceived(sale, item)
      await askAgain(sale, own)
      await adminReceive(own, two, 1)
      await deleteReturn(own)
      expect(await effects(sale)).toEqual({ stock: start + 2, returns: [], money: [], stripe: [] })
      for (const action of ['receive', 'resume'] as const)
        expect(await parks(sale, item, action, { reason: 'goods_returned', step: 'receive' })).toContain('after 1 of its 2 units came back')
    })

    it('R35: takes an Admin return as its own goods after its own requested return was deleted', async () => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale, unit(sale), 'receiveStep'), { return_id: own } = await row(item.id)
      await deleteReturn(own)
      const outside = await adminReturn(sale)
      await resolve(item.id, 'return', outside, 'same')
      await resolve(item.id, 'resume')
      await settled(sale, item)
      expect(await effects(sale)).toMatchObject({ stock: start + 1, returns: [[outside, 'received']] })
    })

    it('R36: records both units of a return that was deleted while Medusa called it partly received', async () => {
      const sale = await cashSale(), start = await stock(), { item, own } = await ownReceived(sale, refund(sale, 2, 800, 'cash'))
      await askAgain(sale, own)
      await adminReceive(own, sale.lineId, 1)
      await deleteReturn(own)
      expect(await db()('return').where({ id: own }).first('status')).toEqual({ status: 'partially_received' })
      await resolve(item.id, 'resume')
      await settled(sale, item)
      expect(await effects(sale)).toMatchObject({ stock: start + 2, returns: [] })
    })

    it('R23: keeps the refund parked when its return was deleted with one of its two units back', async () => {
      const sale = await cashSale(), start = await stock(), { item, own } = await ownReceived(sale, refund(sale, 2, 800, 'cash'))
      await deleteReturn(own)
      expect(await effects(sale)).toEqual({ stock: start + 1, returns: [], money: [], stripe: [] })
      for (const action of ['resume', 'receive', 'resume'] as const) {
        expect(await parks(sale, item, action, { reason: 'goods_returned', step: 'receive' }))
          .toBe(`Return ${own} of this refund was deleted in Medusa after 1 of its 2 units came back. This run moved no money and no stock. The rest can no longer be received on it, and no command can record this refund: leave it parked and settle the rest in Medusa Admin. The rest includes this refund's amount for the units that came back and any shipping or adjustment in it. Take off any money or store credit already given back for it. If other goods were given instead of those units, or a fee or delivery charge was added to the order, take off what they cost too, less any extra money the customer paid for them. If nothing is left, pay nothing.`)
        expect(await db()('return').where({ order_id: sale.orderId }).select('id', 'status', 'deleted_at'))
          .toEqual([{ id: own, status: 'partially_received', deleted_at: expect.any(Date) }])
      }
    })

    it('R24: replaces a deleted requested return once the other Admin return is canceled', async () => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale, unit(sale), 'receiveStep')
      const { return_id: own } = await row(item.id)
      await post(`/admin/returns/${own}/receive`)
      expect((await api.delete(`/admin/returns/${own}/request`, { headers })).status).toBe(200)
      const outside = await adminRequest(sale, 1)
      const message = await parks(sale, item, 'resume', { reason: 'goods_returned', step: 'receive' })
      expect(message).toContain(`Return ${outside} is requested.`)
      expect(message).not.toContain(own)
      await post(`/admin/returns/${outside}/cancel`)
      expect(await parks(sale, item, 'resume', { step: 'return' })).toBe(`Return ${own} is missing. This run moved no money and no stock. Run tally-ledger-resolve ${item.id} receive: it begins a new return, records the goods and pays nothing. If the customer is still owed this refund, run tally-ledger-resolve ${item.id} resume after it.`)
      expect((await reasonOf(item)).reason).toBeUndefined()
      const id = await received(sale, item)
      expect(id).not.toBe(own)
      await resolve(item.id, 'resume')
      await settled(sale, item)
      expect(await effects(sale)).toMatchObject({ stock: start + 1, returns: [[outside, 'canceled'], [id, 'received']].sort() })
    })

    it('R25: records the goods once when the refund names a nonexistent return', async () => {
      const sale = await cashSale(), item = await stop(sale)
      expect(await db()('tally_refund').where({ command_id: item.id }).update({ return_id: 'ret_missing' })).toBe(1)
      expect(await received(sale, item)).not.toBe('ret_missing')
    })

    it.each(['order edit', 'Admin return draft'])('R26: names what blocks the receive step (%s)', async obstacle => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale), real = steps().receiveStep
      let draft = ''
      jest.spyOn(steps(), 'receiveStep').mockImplementationOnce(async (...args) => {
        if (obstacle === 'order edit') await edit(sale)
        else draft = (await post('/admin/returns', { order_id: sale.orderId, location_id: location })).return.id
        return real(...args)
      })
      const failure = await resolve(item.id, 'receive').then(() => undefined, error => error)
      expect(failure?.message).toContain(`the refund stays parked. If an order edit is open, confirm or cancel it; if a return, claim or exchange was started and never finished, cancel it. Then run tally-ledger-resolve ${item.id} receive again`)
      expect(failure.message).not.toContain('Cancel an open return, claim or exchange')
      const { return_id: own } = await row(item.id)
      expect(await effects(sale)).toEqual({ stock: start, returns: [[own, 'requested'], ...(draft ? [[draft, 'open']] : [])].sort(), money: [], stripe: [] })
      if (draft) expect((await api.delete(`/admin/returns/${draft}/request`, { headers })).status).toBe(200)
      else await endEdit(sale)
      expect(await received(sale, item, 1, 0)).toBe(own)
      expect(await stock()).toBe(start + 1)
    })

    it('R27: keeps the canceled return when the lock is lost before clearing its id', async () => {
      const sale = await cashSale(), item = await stop(sale, unit(sale), 'receiveStep'), prior = await row(item.id)
      await post(`/admin/returns/${prior.return_id}/cancel`)
      const before = await effects(sale), real = execute().loadRefundOrder
      jest.spyOn(execute(), 'loadRefundOrder').mockImplementationOnce(async (...args) => {
        const order = await real(...args)
        await loseLock(sale)
        return order
      })
      await expect(resolve(item.id, 'receive')).rejects.toThrow()
      expect(await row(item.id)).toEqual(prior)
      expect(await effects(sale)).toEqual(before)
    })

    it.each([
      ['requested', 'resume'], ['requested', 'receive'], ['deleted', 'resume'], ['deleted', 'receive'],
    ] as const)('R37: an Admin return requested again, now %s, covers the card refund after %s', async (state, action) => {
      const sale = await sell(), start = await stock(), item = await stop(sale, refund(sale)), id = await adminReturn(sale)
      await askAgain(sale, id)
      if (state === 'deleted') await deleteReturn(id)
      const message = await parks(sale, item, action, { reason: 'goods_returned', step: 'return' })
      const status = state === 'deleted' ? 'deleted in Medusa after units came back on it' : 'requested'
      expect(message).toContain(`Return ${id} is ${status}. Enough units for this refund were already received on it. Do not receive them again.`)
      expect(message).not.toMatch(/in Medusa first|cancel it|or cancelled/)
      for (const goods of ['same', 'other']) expect(message).toContain(`tally-ledger-resolve ${item.id} return ${id} ${goods}`)
      const before = await effects(sale)
      await resolve(item.id, 'return', id, 'same')
      expect(await effects(sale)).toEqual(before)
      const current = await row(item.id)
      expect(current).toMatchObject({ return_id: id, received_at: expect.any(Date) })
      const { metadata } = await db()('order').where({ id: sale.orderId }).first('metadata')
      expect(metadata.tally_refund_returns).toContainEqual(expect.objectContaining({ refundId: current.id, returnId: id, goods: 'same' }))
      await resolve(item.id, 'resume')
      expect(await row(item.id)).toMatchObject({ return_id: id, status: 'applied' })
      expect(await result(item)).toMatchObject({ status: 'duplicate' })
      expect(await stock()).toBe(start + 1)
      expect(await db()('return').where({ order_id: sale.orderId }).pluck('id')).toEqual([id])
      expect(await steps().unitsBack(db(), id, current.lines)).toEqual({ back: 1, total: 1 })
      expect((await medusa(sale)).map(part => [part.payment_id, Number(part.amount)])).toEqual([[sale.cards[0].id, 4]])
      expect(stripe(sale)).toEqual([expect.objectContaining({ payment_intent: sale.cards[0].pi, amount: 400 })])
    })

    it.each(['live', 'deleted before other', 'deleted after other'])('R38: the customer brought a different unit (Admin return %s)', async state => {
      const sale = await sell(4, 400, 0), start = await stock(), item = await stop(sale), id = await adminReturn(sale)
      await askAgain(sale, id)
      if (state === 'deleted before other') await deleteReturn(id)
      expect(await parks(sale, item, 'resume', { reason: 'goods_returned' })).toContain(`return ${id} other`)
      await resolve(item.id, 'return', id, 'other')
      if (state === 'deleted after other') await deleteReturn(id)
      await resolve(item.id, 'resume')
      await settled(sale, item)
      const { return_id: own } = await row(item.id)
      expect(own).not.toBe(id)
      expect(await effects(sale)).toMatchObject({ stock: start + 2, returns: [[own, 'received'], ...(state === 'live' ? [[id, 'requested']] : [])].sort() })
    })

    it('R39: a deleted request with nothing back leaves the refund free to return its unit', async () => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale), id = await adminRequest(sale, 1)
      await deleteReturn(id)
      for (const choice of ['same', 'other'])
        await refused(sale, () => resolve(item.id, 'return', id, choice), `Return ${id} is not a confirmed Admin return of order ${sale.orderId} that this command can record; nothing written`)
      await resolve(item.id, 'resume')
      await settled(sale, item)
      expect(await effects(sale)).toMatchObject({ stock: start + 1, returns: [[(await row(item.id)).return_id, 'received']] })
    })

    /** A cash sale of two lines at 4.00 a unit. The quantities must differ. `lines` holds the order lines in the order asked for. */
    async function twoLineSale(...quantities: [number, number]) {
      const { variant_id: variantId } = await db()('order_line_item').where({ id: (await cashSale()).lineId }).first('variant_id')
      const { sessionId, registerId } = await open(), order = command('order.create', {}, 3)
      const totalMinor = (quantities[0] + quantities[1]) * 400, subtotalMinor = Math.round(totalMinor / 1.19), taxMinor = totalMinor - subtotalMinor
      const lines = quantities.map(quantity => ({ clientLineId: randomUUID(), variantId, quantity, unitPriceMinor: 400 }))
      Object.assign(order.payload, { clientOrderId: randomUUID(), createdAt: order.createdAt, currency: 'EUR', pricesIncludeTax: true, sessionId, lines,
        subtotalMinor, taxMinor, totalMinor, payments: [{ clientPaymentId: randomUUID(), method: 'cash', amountMinor: totalMinor }],
        display: { currency: 'EUR', exponent: 2, taxInclusive: true, subtotalMinor: totalMinor, discountMinor: 0, taxMinor, totalMinor, orderDiscountMinor: 0,
          lines: lines.map(line => ({ clientLineId: line.clientLineId, amountMinor: line.quantity * 400, discounts: [] })) },
        taxByRate: [{ ratePpm: 190000, code: 'VAT', netMinor: subtotalMinor, taxMinor, grossMinor: totalMinor }] })
      const { serverRefs: { orderId } } = await result(order)
      const sold = await db()('order_item').where({ order_id: orderId }).select('item_id', 'quantity')
      const ordered = quantities.map(quantity => sold.find(line => Number(line.quantity) === quantity)!.item_id as string)
      const ids = await db()('payment as p').join('order_payment_collection as o', 'o.payment_collection_id', 'p.payment_collection_id')
        .where('o.order_id', orderId).pluck('p.id')
      const sale: Sale = { orderId, sessionId, registerId, lineId: ordered[0], cards: [], system: ids[0], ids }
      return { sale, lines: ordered }
    }

    it.each(['live', 'deleted'])('R40: one unit of a two-unit refund is back on a %s Admin return', async state => {
      const sale = await sell(4, 400, 0), start = await stock(), item = await stop(sale, refund(sale, 2, 800, 'cash'))
      const id = await adminReturn(sale)
      await askAgain(sale, id)
      if (state === 'deleted') await deleteReturn(id)
      const message = await parks(sale, item, 'resume', { reason: 'goods_returned' })
      expect(message).not.toMatch(/in Medusa first|cancel it|or cancelled/)
      if (state === 'deleted') {
        expect(message).toContain(`Return ${id} is deleted in Medusa after units came back on it.`)
        expect(message).toContain(`return ${id} other`)
        expect(message).not.toMatch(/Receive only|Receive return|Receive ret_|return \S+ same/i)
        await refused(sale, () => resolve(item.id, 'return', id, 'same'), `Return ${id} has too few received units of ${sale.lineId}`)
        return
      }
      const end = `check that the customer was not already paid, settle this refund in Medusa Admin, only for the units that came back and any shipping or adjustment in it, then run tally-ledger-resolve ${item.id} end <who> <reason>.`
      expect(message).toContain(`Receive only those still missing in Medusa. If they did not come back, do not use same: ${end}`)
      await refused(sale, () => resolve(item.id, 'return', id, 'same'), `Receive only those still missing in Medusa. If they did not come back, ${end} Nothing written.`)
      await adminReceive(id, sale.lineId, 1)
      await resolve(item.id, 'return', id, 'same')
      await resolve(item.id, 'resume')
      await settled(sale, item)
      expect(await stock()).toBe(start + 2)
    })

    it('R41: three units on one line cannot cover two of that line and one of another', async () => {
      const { sale, lines: [three, one] } = await twoLineSale(3, 1)
      const item = refund(sale, 2, 1200, 'cash')
      item.payload.lines = [{ orderLineId: three, quantity: 2, restock: true }, { orderLineId: one, quantity: 1, restock: true }]
      await stop(sale, item)
      const id = await adminReturn(sale, 3)
      expect(await parks(sale, item, 'receive', { reason: 'goods_returned' })).not.toContain(`return ${id} same`)
      await refused(sale, () => resolve(item.id, 'return', id, 'same'), `too few received units of ${one}`)
    })

    it('R42: a deleted Admin return belongs to the refund that took its received unit', async () => {
      const sale = await cashSale(), first = await stop(sale), second = await stop(sale), id = await adminReturn(sale)
      await askAgain(sale, id)
      await resolve(first.id, 'return', id, 'same')
      await refused(sale, () => resolve(second.id, 'return', id, 'same'), `Receive return ${id} in Medusa first, and receive only those still missing. If they did not come back, check that the customer was not already paid, settle this refund in Medusa Admin, only for the units that came back and any shipping or adjustment in it, then run tally-ledger-resolve ${second.id} end <who> <reason>. Nothing written.`)
      await deleteReturn(id)
      const message = await parks(sale, second, 'receive', { reason: 'goods_returned' })
      expect(message).toContain(`Return ${id} belongs to till refund ${(await row(first.id)).id} (command ${first.id}).`)
      expect(message).not.toContain(`return ${id} same`)
      await refused(sale, () => resolve(second.id, 'return', id, 'same'), `too few received units of ${sale.lineId}`)
    })

    it.each(['requested', 'deleted'])('R43: the sale has no units left and the Admin return is %s', async state => {
      const sale = await sell(2, 400, 0), item = await stop(sale), id = await adminReturn(sale)
      await askAgain(sale, id)
      if (state === 'deleted') await deleteReturn(id)
      const message = await parks(sale, item, 'resume', { reason: 'goods_returned' })
      expect(message).toContain(`Order line ${sale.lineId} has 0 units left.`)
      expect(message).toContain('Enough units for this refund were already received on it. Do not receive them again.')
      expect(message).toContain(`return ${id} same`)
      expect(message).not.toMatch(/in Medusa first|cancel it|return \S+ other/)
      await resolve(item.id, 'return', id, 'same')
    })

    it.each(['requested', 'deleted'])('R44: naming the refund\'s own %s return', async state => {
      const sale = await cashSale(), start = await stock(), { item, own } = await ownReceived(sale)
      await askAgain(sale, own)
      if (state === 'deleted') await deleteReturn(own)
      const refusal = `Return ${own} is not a confirmed Admin return of order ${sale.orderId} that this command can record; nothing written`
      await refused(sale, () => resolve(item.id, 'return', own, 'other'), refusal)
      if (state === 'deleted') await refused(sale, () => resolve(item.id, 'return', own, 'same'), refusal)
      else {
        await resolve(item.id, 'return', own, 'same')
        await resolve(item.id, 'resume')
        await settled(sale, item)
        expect(await stock()).toBe(start + 1)
      }
    })

    it.each(['received', 'deleted'])('R45: resume stopped before recording its return, now %s in Admin', async state => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale), begin = steps().beginReturn
      let id: string
      jest.spyOn(steps(), 'beginReturn').mockImplementationOnce(async (...args) => {
        id = await begin(...args)
        throw new Error('interrupted before recording the begun return')
      })
      await resolve(item.id, 'resume')
      expect(await row(item.id)).toMatchObject({ status: 'needs_admin', return_id: null })
      await post(`/admin/returns/${id!}/request-items`, items(sale.lineId, 1))
      await post(`/admin/returns/${id!}/request`)
      await adminReceive(id!, sale.lineId, 1)
      if (state === 'deleted') await deleteReturn(id!)
      for (const action of ['resume', 'receive'] as const) {
        const message = await parks(sale, item, action, { reason: 'goods_returned', step: 'return' })
        expect(message).toContain(`return ${id!} same`)
      }
      await resolve(item.id, 'return', id!, 'same')
      await resolve(item.id, 'resume')
      await settled(sale, item)
      expect(await stock()).toBe(start + 1)
      expect(await db()('return').where({ order_id: sale.orderId }).pluck('id')).toEqual([id!])
    })

    it.each([['R46', 'live'], ['R47', 'deleted']])('%s: records two separate receipts on a %s Admin return', async (_, state) => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale, refund(sale, 2, 800, 'cash'))
      const id = await adminRequest(sale, 2)
      await adminReceive(id, sale.lineId, 1)
      await adminReceive(id, sale.lineId, 1)
      if (state === 'deleted') await deleteReturn(id)
      const message = await parks(sale, item, 'resume', { reason: 'goods_returned', step: 'return' })
      expect(message).toContain('Enough units for this refund were already received on it. Do not receive them again.')
      expect(message).not.toContain('Receive only')
      await resolve(item.id, 'return', id, 'same')
      expect(await row(item.id)).toMatchObject({ return_id: id, received_at: expect.any(Date) })
      await resolve(item.id, 'resume')
      await settled(sale, item)
      expect(await effects(sale)).toMatchObject({ stock: start + 2, returns: state === 'deleted' ? [] : [[id, 'partially_received']] })
    })

    it.each([['R48', 'live'], ['R49', 'deleted']])('%s: two refunds each take one receipt on a %s Admin return', async (_, state) => {
      const sale = await cashSale(), start = await stock(), first = await stop(sale), second = await stop(sale)
      const id = await adminRequest(sale, 2)
      await adminReceive(id, sale.lineId, 1)
      await adminReceive(id, sale.lineId, 1)
      if (state === 'deleted') await deleteReturn(id)
      await resolve(first.id, 'return', id, 'same')
      await resolve(first.id, 'resume')
      await settled(sale, first)
      const message = await parks(sale, second, 'resume', { reason: 'goods_returned' })
      expect(message).not.toContain('belongs to till refund')
      expect(message).toContain(`return ${id} same`)
      await resolve(second.id, 'return', id, 'same')
      await resolve(second.id, 'resume')
      const paid: [string, number][] = []
      for (const item of [first, second]) {
        const current = await row(item.id)
        expect(current).toMatchObject({ status: 'applied', return_id: id, received_at: expect.any(Date), medusa_refund_id: expect.any(String) })
        paid.push([current.medusa_refund_id, 4])
        expect(await result(item)).toMatchObject({ status: 'duplicate' })
      }
      expect(paid[0][0]).not.toBe(paid[1][0])
      expect(await effects(sale)).toEqual({ stock: start + 2, returns: state === 'deleted' ? [] : [[id, 'partially_received']], money: paid, stripe: [] })
    })

    it.each([['R50', 'live'], ['R51', 'deleted']])('%s: one receipt on a %s Admin return cannot cover two units', async (_, state) => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale, refund(sale, 2, 800, 'cash'))
      const id = await adminRequest(sale, 2)
      await adminReceive(id, sale.lineId, 1)
      if (state === 'deleted') await deleteReturn(id)
      await parks(sale, item, 'resume', { reason: 'goods_returned' })
      await refused(sale, () => resolve(item.id, 'return', id, 'same'), `Return ${id} has too few received units of ${sale.lineId}`)
      if (state === 'deleted') {
        expect(await effects(sale)).toEqual({ stock: start + 1, returns: [], money: [], stripe: [] })
        return
      }
      await adminReceive(id, sale.lineId, 1)
      await resolve(item.id, 'return', id, 'same')
      await resolve(item.id, 'resume')
      await settled(sale, item)
      expect(await effects(sale)).toMatchObject({ stock: start + 2, returns: [[id, 'partially_received']] })
    })

    it.each([['R52', 'resume'], ['R53', 'receive']])('%s: %s records both receipts on the refund\'s own return', async (_, action) => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale, refund(sale, 2, 800, 'cash'), 'receiveStep')
      const { return_id: own } = await row(item.id)
      await adminReceive(own, sale.lineId, 1)
      await adminReceive(own, sale.lineId, 1)
      await resolve(item.id, action)
      expect(await row(item.id)).toMatchObject({ return_id: own, received_at: expect.any(Date) })
      if (action === 'resume') await settled(sale, item)
      else {
        expect(await row(item.id)).toMatchObject({ status: 'needs_admin', money_started_at: null })
        expect((await effects(sale)).money).toEqual([])
      }
      expect(await effects(sale)).toMatchObject({ stock: start + 2, returns: [[own, 'partially_received']], stripe: [] })
    })

    it('R54: one sellable receipt and one damaged receipt cover both units', async () => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale, refund(sale, 2, 800, 'cash'))
      const id = await adminRequest(sale, 2)
      await adminReceive(id, sale.lineId, 1)
      await post(`/admin/returns/${id}/receive`)
      await post(`/admin/returns/${id}/dismiss-items`, items(sale.lineId, 1))
      await post(`/admin/returns/${id}/receive/confirm`)
      await resolve(item.id, 'return', id, 'same')
      await resolve(item.id, 'resume')
      await settled(sale, item)
      expect(await effects(sale)).toMatchObject({ stock: start + 1, returns: [[id, 'partially_received']] })
    })

    it('R55: a second receipt counts neither before confirmation nor after cancellation', async () => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale, refund(sale, 2, 800, 'cash'))
      const id = await adminRequest(sale, 2)
      await adminReceive(id, sale.lineId, 1)
      await post(`/admin/returns/${id}/receive`)
      await post(`/admin/returns/${id}/receive-items`, items(sale.lineId, 1))
      for (const state of ['pending', 'cancelled']) {
        if (state === 'cancelled') expect((await api.delete(`/admin/returns/${id}/receive`, { headers })).status).toBe(200)
        expect(await steps().unitsBack(db(), id, (await row(item.id)).lines)).toEqual({ back: 1, total: 2 })
        await parks(sale, item, 'resume', { reason: 'goods_returned' })
        await refused(sale, () => resolve(item.id, 'return', id, 'same'), `Return ${id} has too few received units of ${sale.lineId}`)
      }
      expect(await effects(sale)).toEqual({ stock: start + 1, returns: [[id, 'partially_received']], money: [], stripe: [] })
    })

    it.each(['change', 'action'])('R56: a deleted receipt %s contributes no units', async part => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale, refund(sale, 2, 800, 'cash'))
      const id = await adminRequest(sale, 2)
      await adminReceive(id, sale.lineId, 1)
      const receipt = await db()('order_change').where({ return_id: id, change_type: 'return_receive', status: 'confirmed' }).first('id')
      await adminReceive(id, sale.lineId, 1)
      const deleted = part === 'change' ? db()('order_change').where({ id: receipt.id })
        : db()('order_change_action').where({ order_change_id: receipt.id, action: 'RECEIVE_RETURN_ITEM' })
      expect(await deleted.update({ deleted_at: new Date() })).toBe(1)
      expect(await steps().unitsBack(db(), id, (await row(item.id)).lines)).toEqual({ back: 1, total: 2 })
      await refused(sale, () => resolve(item.id, 'return', id, 'same'), `Return ${id} has too few received units of ${sale.lineId}`)
      expect(await effects(sale)).toEqual({ stock: start + 2, returns: [[id, 'partially_received']], money: [], stripe: [] })
    })

    it('R57: resume cannot record the receipts of a canceled own return', async () => {
      const sale = await cashSale(), start = await stock(), { item, own } = await ownReceived(sale)
      // Admin refuses to cancel a return with received items.
      expect(await db()('return').where({ id: own }).update({ status: 'canceled', canceled_at: new Date() })).toBe(1)
      expect(await parks(sale, item, 'resume', { step: 'return' })).toContain(`Return ${own} is canceled.`)
      expect(await effects(sale)).toEqual({ stock: start + 1, returns: [[own, 'canceled']], money: [], stripe: [] })
    })

    it('R58: an item deleted from a live Admin return holds none of the refund\'s units', async () => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale), id = await adminRequest(sale, 1)
      expect(await db()('return_item').where({ return_id: id }).update({ deleted_at: new Date() })).toBe(1)
      await resolve(item.id, 'resume')
      await settled(sale, item)
      const { stock: now, returns } = await effects(sale)
      expect(now).toBe(start + 1)
      expect(returns).toEqual(expect.arrayContaining([[id, 'requested'], [(await row(item.id)).return_id, 'received']]))
    })

    it('a line never counts below zero', async () => {
      const sale = await cashSale(), item = await stop(sale), id = await adminRequest(sale, 1)
      await adminReceive(id, sale.lineId, 1)
      expect(await db()('order_change_action').where({ return_id: id, action: 'RECEIVE_RETURN_ITEM' })
        .update({ details: db().raw("jsonb_set(details, '{quantity}', '-1')") })).toBe(1)
      const current = await row(item.id)
      expect(await steps().unitsBack(db(), id, current.lines)).toEqual({ back: 0, total: 1 })
      const order = await execute().loadRefundOrder(getContainer(), sale.orderId)
      const { outside } = await goods().goodsReturned(getContainer(), order!, current)
      expect(outside[0].units).toEqual([expect.objectContaining({ orderLineId: sale.lineId, received: 0 })])
    })

    // Q rows: an Admin return R that already held units before the refund began. "Old" units are never the refund's goods.
    /** Moves a table's dates back, as if its row was written that many minutes earlier. */
    async function back(table: string, where: Record<string, string>, columns: string[], minutes = 60) {
      const dates = Object.fromEntries(columns.map(column => [column, db().raw("?? - ? * interval '1 minute'", [column, minutes])]))
      expect(await db()(table).where(where).update(dates)).toBeGreaterThan(0)
    }
    async function ageReturn(id: string, minutes = 60) {
      await back('order_change', { return_id: id }, ['created_at', 'requested_at', 'confirmed_at'], minutes)
      await back('return', { id }, ['created_at'], minutes)
    }
    /** Refunds the old unit in Admin before the refund begins, and baselines it. */
    async function paidEarlier(sale: Sale) {
      const id = await adminRefund(sale, 4, sale.system)
      await back('refund', { id }, ['created_at'])
      await baseline(sale.orderId, id, 'hand-made')
      return id
    }
    /** R has one old unit when the refund stops, then Admin asks for more units on it. */
    async function oldUnit(sale: Sale, { item = unit(sale), again = 1, paid = false } = {}) {
      const id = await adminReturn(sale)
      await ageReturn(id)
      const earlier = paid ? [await paidEarlier(sale)] : []
      await stop(sale, item)
      await askAgain(sale, id, again)
      return { id, item, earlier }
    }
    const ENOUGH = 'Enough units for this refund were already received on it. Do not receive them again.'
    const checkPaid = (item: Item) =>
      `check that the customer was not already paid, settle this refund in Medusa Admin, only for the units that came back and any shipping or adjustment in it, then run tally-ledger-resolve ${item.id} end <who> <reason>.`
    const LEAVE = 'leave this refund parked, check that the customer was not already paid, and settle it in Medusa Admin, only for the units that came back and any shipping or adjustment in it.'
    /** `resume` sends the manager for the missing units only, and `same` waits for them. */
    async function waits(sale: Sale, item: Item, id: string, { status = 'requested', advice = checkPaid(item) } = {}) {
      const message = await parks(sale, item, 'resume', { reason: 'goods_returned', step: 'return' })
      expect(message).toContain(`Return ${id} is ${status}. Receive only those still missing in Medusa. If they did not come back, do not use same: ${advice}`)
      expect(message).not.toMatch(/Enough units|in Medusa first|holds only part/)
      expectNoAmountToPay(message)
      await refused(sale, () => resolve(item.id, 'return', id, 'same'), `If they did not come back, ${advice} Nothing written.`)
      expect(await row(item.id)).toMatchObject({ return_id: null, received_at: null })
      return message
    }
    async function enough(sale: Sale, item: Item, id: string, status: string) {
      const message = await parks(sale, item, 'resume', { reason: 'goods_returned', step: 'return' })
      expect(message).toContain(`Return ${id} is ${status}.`)
      expect(message).toContain(`return ${id} same`)
      expect(message).not.toMatch(/Receive only|missing units/)
      if (status !== 'received') expect(message).toContain(ENOUGH)
    }
    /** The refund paid its units once, after the `earlier` payments. Medusa still owes `owed` on the order. */
    async function paidOnce(sale: Sale, item: Item, { units, owed, earlier = [] }: { units: number; owed: number; earlier?: (string | [string, number])[] }) {
      const current = await row(item.id), after = await effects(sale)
      expect(current).toMatchObject({ status: 'applied', received_at: expect.any(Date), medusa_refund_id: expect.any(String) })
      expect(after).toMatchObject({ stock: units, stripe: [],
        money: [...earlier, [current.medusa_refund_id, Number(item.payload.totalMinor) / 100]].map(paid => Array.isArray(paid) ? paid : [paid, 4]) })
      const { totals } = await db()('order_summary').where({ order_id: sale.orderId }).whereNull('deleted_at').orderBy('version', 'desc').first('totals')
      expect(-Number(totals.pending_difference)).toBeCloseTo(owed, 2)
      expect(await result(item)).toMatchObject({ id: item.id, status: 'duplicate' })
      expect(await effects(sale)).toEqual(after)
    }

    it.each([['units', 3], ['no units', 2]])('Q1: an old unit is not the refund\'s, and the missing one is still out (%s left on the sale)', async (_, quantity) => {
      const sale = await sell(quantity as number, 400, 0), start = await stock(), { id, item } = await oldUnit(sale)
      const message = await waits(sale, item, id)
      expect(message).toContain(quantity === 3
        ? `Once the missing units are received and these are this refund's goods, use tally-ledger-resolve ${item.id} return ${id} same. If they are different units,`
        : `Once the missing units are received and return ${id} holds this refund's goods, use tally-ledger-resolve ${item.id} return ${id} same. If not,`)
      expect(await effects(sale)).toEqual({ stock: start + 1, returns: [[id, 'requested']], money: [], stripe: [] })
    })

    it.each([['Q2', false], ['Q3', true]])('%s: the missing unit comes back, and the old one was refunded in Admin: %s', async (_, paid) => {
      const sale = await cashSale(), start = await stock(), { id, item, earlier } = await oldUnit(sale, { paid: paid as boolean })
      if (paid) await waits(sale, item, id)
      await adminReceive(id, sale.lineId, 1)
      await enough(sale, item, id, 'received')
      await resolve(item.id, 'return', id, 'same')
      expect(await row(item.id)).toMatchObject({ return_id: id, received_at: expect.any(Date) })
      await resolve(item.id, 'resume')
      await paidOnce(sale, item, { units: start + 2, owed: paid ? 0 : 4, earlier })
    })

    it('Q4: one of two missing units is back', async () => {
      const sale = await sell(5, 400, 0), start = await stock()
      const { id, item } = await oldUnit(sale, { item: refund(sale, 2, 800, 'cash'), again: 2 })
      await adminReceive(id, sale.lineId, 1)
      await waits(sale, item, id, { status: 'partly received' })
      expect(await effects(sale)).toEqual({ stock: start + 2, returns: [[id, 'partially_received']], money: [], stripe: [] })
    })

    it('Q5: a finished return with one old and one new unit holds only part of a two-unit refund', async () => {
      const sale = await sell(4, 400, 0), { id, item } = await oldUnit(sale, { item: refund(sale, 2, 800, 'cash') })
      await adminReceive(id, sale.lineId, 1)
      const message = await parks(sale, item, 'resume', { reason: 'goods_returned' })
      expect(message).toContain(`Return ${id} is received. It holds only part of this refund's units.`)
      expect(message).not.toContain(`return ${id} same`)
      await refused(sale, () => resolve(item.id, 'return', id, 'same'),
        new RegExp(`^Return ${id} has too few received units of ${sale.lineId}; nothing written\\. Do not use other for it if some of its units are this refund's goods\\.$`))
    })

    it('Q6: a unit received after the refund began counts when more are asked for', async () => {
      const sale = await cashSale(), start = await stock(), item = await stop(sale), id = await adminReturn(sale)
      await askAgain(sale, id)
      await enough(sale, item, id, 'requested')
      await resolve(item.id, 'return', id, 'same')
      await resolve(item.id, 'resume')
      await paidOnce(sale, item, { units: start + 1, owed: 0 })
    })

    it('Q7: a return finished before the refund began is not named, but a manager can name it', async () => {
      const sale = await cashSale(), start = await stock(), id = await adminReturn(sale)
      await ageReturn(id)
      const item = await stop(sale), order = await execute().loadRefundOrder(getContainer(), sale.orderId)
      expect(await goods().goodsReturned(getContainer(), order!, await row(item.id))).toEqual({ outside: [], noRoom: [] })
      await resolve(item.id, 'return', id, 'same')
      await resolve(item.id, 'resume')
      await paidOnce(sale, item, { units: start + 1, owed: 0 })
    })

    it('Q8: a deleted return with only an old unit does not hold the refund up', async () => {
      const sale = await cashSale(), start = await stock(), { id, item } = await oldUnit(sale)
      await deleteReturn(id)
      await refused(sale, () => resolve(item.id, 'return', id, 'same'), `Return ${id} is not a confirmed Admin return of order ${sale.orderId} that this command can record; nothing written`)
      await resolve(item.id, 'resume')
      await paidOnce(sale, item, { units: start + 2, owed: 4 })
      expect((await effects(sale)).returns).toEqual([[(await row(item.id)).return_id, 'received']])
    })

    it('Q9: a deleted return with an old and a new unit covers the refund', async () => {
      const sale = await cashSale(), start = await stock(), { id, item } = await oldUnit(sale)
      await adminReceive(id, sale.lineId, 1)
      await deleteReturn(id)
      await enough(sale, item, id, 'deleted in Medusa after units came back on it')
      await resolve(item.id, 'return', id, 'same')
      await resolve(item.id, 'resume')
      await paidOnce(sale, item, { units: start + 2, owed: 4 })
      expect((await row(item.id)).return_id).toBe(id)
    })

    it('Q10: an old unit that an earlier refund took is subtracted once', async () => {
      const sale = await cashSale(), start = await stock(), first = await stop(sale), id = await adminReturn(sale)
      await resolve(first.id, 'return', id, 'same')
      await resolve(first.id, 'resume')
      await paidOnce(sale, first, { units: start + 1, owed: 0 })
      await ageReturn(id)
      await back('tally_refund', { command_id: first.id }, ['created_at', 'updated_at', 'received_at'])
      const item = await stop(sale)
      await askAgain(sale, id)
      await adminReceive(id, sale.lineId, 1)
      await enough(sale, item, id, 'received')
      await resolve(item.id, 'return', id, 'same')
      await resolve(item.id, 'resume')
      await paidOnce(sale, item, { units: start + 2, owed: 0, earlier: [(await row(first.id)).medusa_refund_id] })
    })

    it('Q11: a line with an old unit still waits when the other line is back', async () => {
      const { sale, lines: [waiting, covered] } = await twoLineSale(3, 2), start = await stock(), id = await adminReturn(sale)
      await ageReturn(id)
      const item = refund(sale, 1, 800, 'cash')
      item.payload.lines = [waiting, covered].map(orderLineId => ({ orderLineId, quantity: 1, restock: true }))
      await stop(sale, item)
      await post(`/admin/returns/${id}/receive`)
      await post(`/admin/returns/${id}/request-items`, { items: [waiting, covered].map(line => ({ id: line, quantity: 1 })) })
      await post(`/admin/returns/${id}/request`)
      await adminReceive(id, covered, 1)
      await waits(sale, item, id, { status: 'partly received' })
      await refused(sale, () => resolve(item.id, 'return', id, 'same'), `Return ${id} has too few received units of ${waiting}.`)
      expect(await effects(sale)).toEqual({ stock: start + 2, returns: [[id, 'partially_received']], money: [], stripe: [] })
    })

    it('Q12: a receipt two minutes before the refund began counts as new', async () => {
      const sale = await cashSale(), start = await stock(), id = await adminReturn(sale)
      await ageReturn(id, 2)
      const item = await stop(sale)
      await askAgain(sale, id)
      await enough(sale, item, id, 'requested')
      await resolve(item.id, 'return', id, 'same')
      await resolve(item.id, 'resume')
      await paidOnce(sale, item, { units: start + 1, owed: 0 })
    })

    // D rows: two parked refunds on one Admin return R. Each unit counts for one of them only. D12 is Q7.
    // A sale of five, as the store prices the second of four units at 4.01 after an Admin return.
    // Medusa keeps R `partially_received` when its two requests were for different quantities.
    /** The refund records R as its goods and is paid. */
    async function take(item: Item, id: string) {
      await resolve(item.id, 'return', id, 'same')
      await resolve(item.id, 'resume')
      const current = await row(item.id)
      expect(current).toMatchObject({ status: 'applied', return_id: id, received_at: expect.any(Date), medusa_refund_id: expect.any(String) })
      return current.medusa_refund_id as string
    }
    /** Moves R and the refunds that began before now an hour back. */
    async function ageAll(id: string, refunds: Item[], minutes = 60) {
      await ageReturn(id, minutes)
      for (const { id: command_id } of refunds) await back('tally_refund', { command_id }, ['created_at', 'updated_at', 'received_at'], minutes)
    }

    it.each([['D1, D2', 5, false], ['D3', 5, true], ['D4', 3, false]])('%s: the second refund waits for its own unit (sale of %i, old unit refunded in Admin: %s)', async (_, quantity, paid) => {
      const sale = await sell(quantity as number, 400, 0), start = await stock(), id = await adminReturn(sale)
      await ageReturn(id)
      const earlier = paid ? [await paidEarlier(sale)] : [], a = await stop(sale), b = await stop(sale)
      await askAgain(sale, id, 2)
      await adminReceive(id, sale.lineId, 1)
      earlier.push(await take(a, id))
      const message = await waits(sale, b, id, { status: 'partly received' })
      expect(message.includes(`Order line ${sale.lineId} has 0 units left.`)).toBe(quantity === 3)
      expect(message).toContain(quantity === 3 ? `Once the missing units are received and return ${id} holds` : 'Once the missing units are received and these are')
      expect(await stock()).toBe(start + 2)
      await adminReceive(id, sale.lineId, 1)
      await enough(sale, b, id, 'partly received')
      await take(b, id)
      await paidOnce(sale, b, { units: start + 3, owed: paid ? 0 : 4, earlier })
    })

    it('D5: the only new unit belongs to the refund that took it', async () => {
      const sale = await sell(5, 400, 0), id = await adminReturn(sale)
      await ageReturn(id)
      const a = await stop(sale), b = await stop(sale)
      await askAgain(sale, id)
      await adminReceive(id, sale.lineId, 1)
      await take(a, id)
      const message = await parks(sale, b, 'resume', { reason: 'goods_returned' })
      expect(message).toContain(`Return ${id} belongs to till refund ${(await row(a.id)).id} (command ${a.id}).`)
      expect(message).not.toContain(`return ${id} same`)
      await refused(sale, () => resolve(b.id, 'return', id, 'same'), `Return ${id} has too few received units of ${sale.lineId}`)
    })

    // Q10 has the same units, recorded before the new one came in.
    it.each([1, 2])('D6: %i refunds that began earlier take the old units of one receipt, and the new unit is the last refund\'s', async count => {
      const sale = await sell(5, 400, 0), start = await stock(), first: Item[] = [], earlier: string[] = []
      while (first.length < count) first.push(await stop(sale))
      const id = await adminReturn(sale, count)
      await ageAll(id, first)
      const item = await stop(sale)
      await askAgain(sale, id)
      await adminReceive(id, sale.lineId, 1)
      for (const other of first) earlier.push(await take(other, id))
      await enough(sale, item, id, count === 1 ? 'received' : 'partly received')
      await take(item, id)
      await paidOnce(sale, item, { units: start + count + 1, owed: 0, earlier })
    })

    it.each([
      ['D7: one refund took a unit from before and one from after it', [2], false],
      ['D7: the same, and nobody took the oldest unit', [2], true],
      ['D9: two refunds took one unit each, and nobody took the oldest', [1, 1], true],
    ])('%s', async (_, quantities, old) => {
      const sale = await sell(5, 400, 0), start = await stock(), first: Item[] = [], earlier: [string, number][] = []
      let id = old ? await adminReturn(sale) : ''
      if (old) await ageReturn(id)
      for (const quantity of quantities as number[]) first.push(await stop(sale, refund(sale, quantity, quantity * 400, 'cash')))
      if (old) {
        await askAgain(sale, id)
        await adminReceive(id, sale.lineId, 1)
      } else id = await adminReturn(sale)
      await ageAll(id, first)
      const item = await stop(sale)
      await askAgain(sale, id, 2)
      await adminReceive(id, sale.lineId, 1)
      for (const other of first) earlier.push([await take(other, id), Number(other.payload.totalMinor) / 100])
      await waits(sale, item, id, { status: 'partly received' })
      await adminReceive(id, sale.lineId, 1)
      await enough(sale, item, id, 'partly received')
      await take(item, id)
      await paidOnce(sale, item, { units: start + (old ? 4 : 3), owed: old ? 4 : 0, earlier })
    })

    it('D8: an old unit that a manager named by hand for an earlier refund is subtracted once', async () => {
      const sale = await cashSale(), start = await stock(), id = await adminReturn(sale)
      await ageReturn(id)
      const a = await stop(sale), earlier = [await take(a, id)]
      await ageAll(id, [a], 180)
      const b = await stop(sale)
      await askAgain(sale, id)
      await adminReceive(id, sale.lineId, 1)
      await enough(sale, b, id, 'received')
      await take(b, id)
      await paidOnce(sale, b, { units: start + 2, owed: 0, earlier })
    })

    /** B's units came in after A was recorded: they are B's, so R is offered to B and pays it once. */
    async function secondIsPaid(sale: Sale, b: Item, id: string, status: string, paid: { units: number; owed: number; earlier: [string, number][] }) {
      await enough(sale, b, id, status)
      expect((await reasonOf(b)).message).not.toMatch(/belongs to till refund|eave this refund parked/)
      await take(b, id)
      await paidOnce(sale, b, paid)
    }

    it.each([
      ['D14: units to spare', 5, 1, 1],
      ['D14: units to spare, and one more is still out', 5, 1, 2],
      ['D14b: no units left', 2, 1, 1],
      ['D15: two units each', 5, 2, 2],
    ])('%s: units received two minutes after another refund was recorded are not that refund\'s', async (_, sold, each, asked) => {
      const sale = await sell(sold as number, 400, 0), start = await stock(), count = each as number, id = await adminReturn(sale, count)
      await ageReturn(id)
      const item = () => refund(sale, count, count * 400, 'cash'), a = await stop(sale, item()), b = await stop(sale, item())
      const earlier: [string, number][] = [[await take(a, id), count * 4]]
      await ageAll(id, [a, b], 2)
      await askAgain(sale, id, asked as number)
      await adminReceive(id, sale.lineId, count)
      await secondIsPaid(sale, b, id, asked === count ? 'received' : 'partly received', { units: start + 2 * count, owed: 0, earlier })
    })

    it('D16: a unit received ten seconds after another refund was recorded is not that refund\'s', async () => {
      const sale = await sell(5, 400, 0), start = await stock(), a = await stop(sale), id = await adminReturn(sale)
      await ageAll(id, [a])
      const b = await stop(sale), earlier: [string, number][] = [[await take(a, id), 4]]
      await ageAll(id, [a, b], 1 / 6)
      await askAgain(sale, id)
      await adminReceive(id, sale.lineId, 1)
      await secondIsPaid(sale, b, id, 'received', { units: start + 2, owed: 0, earlier })
    })

    /** Runs with Node's clock this many seconds ahead of the database's. The plugin and Medusa run in this process. */
    async function nodeAhead(seconds: number, run: () => Promise<void>) {
      const real = Date, now = () => real.now() + seconds * 1000
      globalThis.Date = new Proxy(real, {
        construct: (target, args, made) => Reflect.construct(target, args.length ? args : [now()], made),
        get: (target, key) => key === 'now' ? now : Reflect.get(target, key),
      })
      try { await run() } finally { globalThis.Date = real }
    }

    it('D17: the database clock is behind, and a unit received just before a refund was recorded is that refund\'s', async () => {
      const sale = await sell(5, 400, 0), id = await adminReturn(sale)
      await ageReturn(id)
      const a = await stop(sale), b = await stop(sale)
      await nodeAhead(20, async () => {
        await askAgain(sale, id, 2)
        await adminReceive(id, sale.lineId, 1)
        await resolve(a.id, 'return', id, 'same')
        await waits(sale, b, id, { status: 'partly received' })
      })
    })

    it('D18: the database clock is ahead, and a unit received just after a refund was recorded is not that refund\'s', async () => {
      const sale = await sell(5, 400, 0), start = await stock(), id = await adminReturn(sale)
      await ageReturn(id)
      const a = await stop(sale), b = await stop(sale)
      await nodeAhead(-20, async () => {
        await resolve(a.id, 'return', id, 'same')
        await askAgain(sale, id)
        await adminReceive(id, sale.lineId, 1)
        // A is recorded but not paid, so Medusa still owes its 4.00.
        await secondIsPaid(sale, b, id, 'received', { units: start + 2, owed: 4, earlier: [] })
      })
    })

    it('D19: refunds take their units in the order they were recorded, so a third refund is not given the second one\'s', async () => {
      const sale = await sell(5, 400, 0), start = await stock(), id = await adminReturn(sale)
      await ageReturn(id)
      const a = await stop(sale), b = await stop(sale), c = await stop(sale), earlier: [string, number][] = []
      await askAgain(sale, id)
      await adminReceive(id, sale.lineId, 1)
      earlier.push([await take(a, id), 4])
      await ageAll(id, [a, b, c], 2)
      await askAgain(sale, id, 2)
      await adminReceive(id, sale.lineId, 1)
      earlier.push([await take(b, id), 4])
      await refused(sale, () => resolve(c.id, 'return', id, 'same'),
        `Receive return ${id} in Medusa first, and receive only those still missing. If they did not come back, ${checkPaid(c)} Nothing written.`)
      await adminReceive(id, sale.lineId, 1)
      await take(c, id)
      await paidOnce(sale, c, { units: start + 4, owed: 4, earlier })
    })

    it('D10, D11: a unit asked for before the refund began is still out when a manager names the return', async () => {
      const sale = await sell(5, 400, 0), start = await stock(), id = await adminReturn(sale)
      await askAgain(sale, id)
      await ageReturn(id)
      const item = await stop(sale)
      await refused(sale, () => resolve(item.id, 'return', id, 'same'),
        `Receive return ${id} in Medusa first, and receive only those still missing. If they did not come back, ${checkPaid(item)} Nothing written.`)
      await adminReceive(id, sale.lineId, 1)
      await take(item, id)
      await paidOnce(sale, item, { units: start + 2, owed: 4 })
    })

    it('D13: a deleted return holds nothing for the second refund', async () => {
      const sale = await sell(5, 400, 0), start = await stock(), id = await adminReturn(sale)
      await ageReturn(id)
      const a = await stop(sale), b = await stop(sale)
      await askAgain(sale, id, 2)
      await adminReceive(id, sale.lineId, 1)
      const earlier = [await take(a, id)]
      await deleteReturn(id)
      await refused(sale, () => resolve(b.id, 'return', id, 'same'), 'nothing written')
      // As in R42, the return is still named, as the other refund's.
      const message = await parks(sale, b, 'resume', { reason: 'goods_returned' })
      expect(message).toContain(`Return ${id} belongs to till refund ${(await row(a.id)).id} (command ${a.id}).`)
      expect(message).not.toMatch(/Enough units|return \S+ same/)
      await resolve(b.id, 'return', id, 'other')
      await resolve(b.id, 'resume')
      await paidOnce(sale, b, { units: start + 3, owed: 4, earlier })
      expect((await effects(sale)).returns).toEqual([[(await row(b.id)).return_id, 'received']])
    })

    // `end` takes only a plain refund, so a refund with an adjustment is never sent to it.
    it.each(['plain', 'adjusted'])('W2: what to do when the missing unit of a refund (%s) never came back', async kind => {
      const sale = await cashSale(), item = kind === 'plain' ? unit(sale) : refund(sale, 1, 500, 'cash', 100), { id } = await oldUnit(sale, { item })
      const message = await waits(sale, item, id, { advice: kind === 'plain' ? checkPaid(item) : LEAVE })
      if (kind === 'adjusted') expect(message).not.toContain(' end <who>')
    })

    it.each(['plain', 'adjusted'])('W3: what to do when the rest of a refund (%s) never came back on a deleted return', async kind => {
      const sale = await sell(4, 400, 0), item = await stop(sale, kind === 'plain' ? refund(sale, 2, 800, 'cash') : refund(sale, 2, 900, 'cash', 100))
      const id = await adminReturn(sale)
      await askAgain(sale, id)
      await deleteReturn(id)
      const advice = kind === 'plain' ? checkPaid(item) : LEAVE
      await refused(sale, () => resolve(item.id, 'return', id, 'same'),
        `Do not use other for it if some of its units are this refund's goods. If the rest did not come back, ${advice}`)
    })
  },
})
