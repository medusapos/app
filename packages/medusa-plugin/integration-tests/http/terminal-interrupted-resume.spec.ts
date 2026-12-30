import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { ContainerRegistrationKeys, FeatureFlag } from '@medusajs/framework/utils'
import { beginOrderEditOrderWorkflow, beginReturnOrderWorkflow, cancelBeginOrderEditWorkflow } from '@medusajs/medusa/core-flows'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import { fakeStripe } from '../fake-stripe'
import { expectNoAmountToPay, moneyNotSentHarness } from './money-not-sent-harness'

jest.setTimeout(240000)
FeatureFlag.setFlag('rbac', true)

medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app'), env: { MEDUSA_FF_RBAC: 'true' },
  testSuite: ({ api, getContainer }) => {
    const { db, command, send, result, row, ledger, resolve, baseline, open, sell, refund, medusa, paidOut, snapshot, adminRefund, never, loseThis } =
      moneyNotSentHarness({ api, getContainer })
    type Sale = Awaited<ReturnType<typeof sell>>
    type Item = ReturnType<typeof refund>
    const built = '../../.medusa/server/src'
    const steps = () => require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')

    async function failedReceive(sale: Sale) {
      const item = refund(sale)
      const receive = jest.spyOn(steps(), 'receiveStep').mockRejectedValueOnce(new Error('receive probe'))
      expect(await send(item)).toMatchObject({ code: 'needs_admin', reason: 'admin_check' })
      receive.mockRestore()
      expect(await row(item.id)).toMatchObject({ status: 'needs_admin', received_at: null, money_started_at: null })
      return item
    }

    async function interrupt(item: Item, status = 'in_progress', fresh = false) {
      expect(await db()('tally_refund').where({ command_id: item.id }).update({ status })).toBe(1)
      expect(await db()('tally_command').where({ id: item.id }).update({
        status: 'in_progress', needs_admin_reason: null, result: null,
        updated_at: fresh ? db().fn.now() : db().raw("now() - interval '1 hour'"),
      })).toBe(1)
      return item
    }

    async function checkResend(sale: Sale, item: Item, paid: number, count: number, status: string, reason?: string) {
      const check = async () => {
        expect(await paidOut(sale)).toBe(paid)
        expect(await medusa(sale)).toHaveLength(count)
        expect((await row(item.id)).status).toBe(status)
        const entry = await ledger(item.id)
        expect(entry.status).toBe(status)
        if (reason) expect(entry.needs_admin_reason.reason).toBe(reason)
        else expect(entry.needs_admin_reason).toBeNull()
        return entry.result
      }
      const stored = await check()
      if (status === 'applied') {
        expect(stored).toMatchObject({ id: item.id, status, refund: { totalMinor: 400 } })
        expect(await result(item)).toEqual({ ...stored, status: 'duplicate' })
      } else {
        expect(await send(item)).toMatchObject({ code: status, id: item.id, ...(reason && { reason }) })
      }
      expect(await check()).toEqual(stored)
    }

    it('I1 takes over a card refund, holds off a concurrent resend and pays once', async () => {
      const sale = await sell(), item = await interrupt(await failedReceive(sale))
      const previous = await ledger(item.id), receive = steps().receiveStep
      let during
      jest.spyOn(steps(), 'receiveStep').mockImplementationOnce(async (...args) => {
        during = await send(item)
        return receive(...args)
      })
      await resolve(item.id, 'resume')
      expect(during).toEqual({ code: 'in_progress', id: item.id })
      expect((await ledger(item.id)).claim_token).not.toBe(previous.claim_token)
      await checkResend(sale, item, 400, 1, 'applied')
    })

    it('I2 takes over a cash-only refund and pays once', async () => {
      const sale = await sell(3, 400, 0), item = await interrupt(await failedReceive(sale))
      await resolve(item.id, 'resume')
      await checkResend(sale, item, 400, 1, 'applied')
    })

    it('I3 parks when Admin already refunded the payment during the interruption', async () => {
      const sale = await sell(), item = await interrupt(await failedReceive(sale))
      const id = await adminRefund(sale, 4)
      await resolve(item.id, 'resume')
      expect(await medusa(sale)).toMatchObject([{ id }])
      expect(await row(item.id)).toMatchObject({ received_at: null, money_started_at: null })
      await checkResend(sale, item, 400, 1, 'needs_admin', 'refund_unrecorded')
    })

    it('I4 records the park that never reached the ledger', async () => {
      const sale = await sell(), item = await interrupt(await failedReceive(sale), 'needs_admin')
      await resolve(item.id, 'resume')
      await checkResend(sale, item, 0, 0, 'needs_admin', 'park_unrecorded')
    })

    it('I5 leaves a started card refund without a Medusa record for a person to check', async () => {
      const sale = await sell(), item = await interrupt(await never(sale))
      expect(await row(item.id)).toMatchObject({ money_started_at: expect.any(Date), medusa_refund_id: null })
      await resolve(item.id, 'resume')
      await checkResend(sale, item, 0, 0, 'needs_admin', 'money_unconfirmed')
    })

    it('I6 completes the ledger from an applied row without paying again', async () => {
      const sale = await sell(), item = refund(sale), original = await result(item)
      expect(original.status).toBe('applied')
      await interrupt(item, 'applied')
      await resolve(item.id, 'resume')
      expect((await ledger(item.id)).result).toEqual(original)
      await checkResend(sale, item, 400, 1, 'applied')
    })

    it('I7 parks a refund whose session closed during the interruption', async () => {
      const sale = await sell(3, 400, 0), item = await interrupt(await failedReceive(sale))
      expect(await result(command('register.session.transition', { sessionId: sale.sessionId, status: 'closed',
        at: '2026-01-01T10:00:00.000Z', counted: { cash: 1300, external: 0 } }))).toMatchObject({ status: 'applied' })
      await resolve(item.id, 'resume')
      expect(await row(item.id)).toMatchObject({ received_at: null, money_started_at: null })
      await checkResend(sale, item, 0, 0, 'needs_admin', 'session_closed')
    })

    it('I8 parks and reports a payment provider the till cannot refund', async () => {
      const sale = await sell(3, 400, 0), item = await interrupt(await failedReceive(sale))
      expect(await db()('payment').whereIn('id', sale.ids).update({ provider_id: 'pp_stripe_stripe' })).toBe(sale.ids.length)
      const message = providerMessage(sale.system!, 'pp_stripe_stripe', receiveFirst(item))
      const current = await row(item.id)
      await expect(resolve(item.id, 'resume')).rejects.toThrow(new Error(`Refund ${current.id}: ${message} Moved no money and no stock; it stays parked (payment_provider)`))
      const park = (await ledger(item.id)).needs_admin_reason
      expect(park).toMatchObject({ step: 'payment', message })
      expectNoAmountToPay(park.message)
      await checkResend(sale, item, 0, 0, 'needs_admin', 'payment_provider')
    })

    it('I9 refuses a fresh claim without changing it', async () => {
      const sale = await sell(), item = await interrupt(await failedReceive(sale), 'in_progress', true)
      const before = await snapshot(sale)
      await expect(resolve(item.id, 'resume')).rejects.toThrow(`Command ${item.id} is still running or started under two minutes ago; try again in two minutes; nothing written`)
      expect(await snapshot(sale)).toEqual(before)
      await checkResend(sale, item, 0, 0, 'in_progress')
    })

    it('I10 leaves a long live run holding the order lock and its old token', async () => {
      const sale = await sell(), item = await interrupt(await failedReceive(sale))
      const before = await snapshot(sale), previous = await ledger(item.id)
      await db().transaction(async trx => {
        const { rows } = await trx.raw("select pg_try_advisory_xact_lock(hashtext('tally_refund'), hashtext(?)) as locked", [sale.orderId])
        expect(rows[0].locked).toBe(true)
        await expect(resolve(item.id, 'resume')).rejects.toThrow(`A refund of order ${sale.orderId} is in progress; try again`)
        expect(await ledger(item.id)).toMatchObject({ status: 'in_progress', claim_token: previous.claim_token })
        expect(await snapshot(sale)).toEqual(before)
        await checkResend(sale, item, 0, 0, 'in_progress')
      })
    })

    it('I11 refuses money-not-sent, apply and move until plain resume', async () => {
      const sale = await sell(), item = await interrupt(await failedReceive(sale))
      const before = await snapshot(sale)
      for (const args of [['resume', 'money-not-sent'], ['apply', 'ref_1'], ['move']]) {
        await expect(resolve(item.id, ...args)).rejects.toThrow(`Command ${item.id}'s run was interrupted or is still running; run tally-ledger-resolve ${item.id} resume first; nothing written`)
        expect(await snapshot(sale)).toEqual(before)
      }
      await resolve(item.id, 'resume')
      await checkResend(sale, item, 400, 1, 'applied')
    })

    async function parkBeforeReturn(sale: Sale) {
      const item = refund(sale)
      jest.spyOn(steps(), 'findOwnOpenReturn').mockRejectedValueOnce(new Error('lookup interrupted'))
      expect(await send(item)).toMatchObject({ code: 'needs_admin', reason: 'admin_check' })
      const current = await row(item.id)
      expect(current).toMatchObject({ status: 'needs_admin', return_id: null, money_started_at: null })
      return { item, refundId: current.id as string }
    }

    const edit = (sale: Sale) => beginOrderEditOrderWorkflow(getContainer()).run({ input: { order_id: sale.orderId } })
    const endEdit = (sale: Sale) => cancelBeginOrderEditWorkflow(getContainer()).run({ input: { order_id: sale.orderId } })

    async function expectBeginRefused(sale: Sale, item: Item, refundId: string, paid: number) {
      expect(await row(item.id)).toMatchObject({ id: refundId, status: 'needs_admin', return_id: null, received_at: null, money_started_at: null })
      const entry = await ledger(item.id)
      expect(entry).toMatchObject({ status: 'needs_admin', needs_admin_reason: { refundId, step: 'return' } })
      const message = entry.needs_admin_reason.message
      expect(message).toContain('Medusa would not start the return')
      expect(message).toContain(`Order (${sale.orderId}) already has an existing active order change`)
      expect(message).toContain('This run moved no money and no stock. Confirm or cancel an open order edit.')
      expect(message).toContain(`Cancel an open return, claim or exchange of the same goods, do not receive it; finish or cancel one of other goods. Then run tally-ledger-resolve ${item.id} resume. If the same goods were already returned in Medusa, resume stops and names that return; it does not return or refund them again.`)
      expectNoAmountToPay(message)
      expect(await paidOut(sale)).toBe(paid)
    }

    it.each(['parked', 'interrupted', 'till retry', 'move'])('I12 parks the %s refund while an order edit is open, then resume pays once', async state => {
      const sale = await sell(3, 400, 800), { item, refundId } = await parkBeforeReturn(sale)
      if (state === 'interrupted' || state === 'till retry') await interrupt(item)
      await edit(sale)
      if (state === 'till retry') {
        expect(await send(item)).toMatchObject({ id: item.id, code: 'needs_admin', reason: 'admin_check' })
      } else if (state === 'move') {
        await closeSession(sale)
        const next = await open()
        await resolve(item.id, 'move', next.sessionId)
        expect((await row(item.id)).session_id).toBe(next.sessionId)
      } else {
        await resolve(item.id, 'resume')
      }
      await expectBeginRefused(sale, item, refundId, 0)
      expect(await medusa(sale)).toHaveLength(0)
      await endEdit(sale)
      await resolve(item.id, 'resume')
      await checkResend(sale, item, 400, 1, 'applied')
    })

    it('parks behind an unfinished Admin return and pays once after it is cancelled', async () => {
      const sale = await sell(), { item, refundId } = await parkBeforeReturn(sale)
      const { result: change } = await beginReturnOrderWorkflow(getContainer()).run({ input: { order_id: sale.orderId } })
      await resolve(item.id, 'resume')
      await expectBeginRefused(sale, item, refundId, 0)
      await steps().cancelReturn(getContainer(), change.return_id!)
      await resolve(item.id, 'resume')
      await checkResend(sale, item, 400, 1, 'applied')
    })

    it.each(['parked', 'interrupted', 'till retry'])('a %s refund reuses its return when Medusa cannot cancel its confirmed request', async state => {
      const sale = await sell(), { item, refundId } = await parkBeforeReturn(sale)
      if (state !== 'parked') await interrupt(item)
      const request = steps().requestReturn
      jest.spyOn(steps(), 'requestReturn').mockImplementationOnce(async (...args) => {
        await request(...args)
        throw new Error('request response lost')
      })
      if (state === 'till retry') expect(await send(item)).toMatchObject({ id: item.id, code: 'needs_admin', reason: 'admin_check' })
      else await resolve(item.id, 'resume')
      const current = await row(item.id)
      expect(current).toMatchObject({ id: refundId, status: 'needs_admin', return_id: expect.any(String), received_at: null, money_started_at: null })
      expect(await ledger(item.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { step: 'return',
        message: expect.stringContaining(`request response lost (return ${current.return_id} left open: `) } })
      expect(await paidOut(sale)).toBe(0)
      await resolve(item.id, 'resume')
      expect(await db()('return').where({ order_id: sale.orderId })).toEqual([expect.objectContaining({ id: current.return_id, status: 'received' })])
      await checkResend(sale, item, 400, 1, 'applied')
    })

    it('keeps a web refund parked across a refused return and a till retry after Admin already paid 4.00', async () => {
      const sale = await sell(3, 400, 0)
      const order = db()('order').where({ id: sale.orderId })
      const { metadata } = await order.clone().first('metadata')
      await order.update({ metadata: JSON.stringify(Object.fromEntries(Object.entries(metadata).filter(([key]) => !key.startsWith('tally_')))) })
      const { item, refundId } = await parkBeforeReturn(sale)
      const adminId = await adminRefund(sale, 4, sale.system!)
      await edit(sale)
      await resolve(item.id, 'resume')
      await expectBeginRefused(sale, item, refundId, 400)
      await endEdit(sale)
      expect(await send(item)).toMatchObject({ id: item.id, code: 'needs_admin', reason: 'admin_check' })
      await expectBeginRefused(sale, item, refundId, 400)
      await resolve(item.id, 'resume')
      await checkResend(sale, item, 400, 1, 'needs_admin', 'refund_unrecorded')
      expect(await medusa(sale)).toMatchObject([{ id: adminId }])
    })

    it('I13 lists the interrupted refund and its resume command only after the lease', async () => {
      const sale = await sell(), item = await interrupt(await failedReceive(sale), 'in_progress', true)
      const container = getContainer(), logger = jest.spyOn(container.resolve(ContainerRegistrationKeys.LOGGER), 'info')
      const list = () => require(`${built}/scripts/tally-refunds`).default({ container, args: ['list'] })
      const { listParkedRefunds } = require(`${built}/workflows/tally-order-refund/admin`) as typeof import('../../src/workflows/tally-order-refund/admin')
      await list()
      expect(logger).not.toHaveBeenCalledWith('interrupted refunds')
      expect((await listParkedRefunds(container)).interrupted).toEqual([])
      await interrupt(item)
      const { id } = await row(item.id), { updated_at } = await ledger(item.id)
      const { display_id } = await db()('order').where({ id: sale.orderId }).first('display_id')
      expect((await listParkedRefunds(container)).interrupted).toEqual([{ command_id: item.id, id, order_id: sale.orderId, display_id, updated_at }])
      await list()
      expect(logger).toHaveBeenCalledWith('interrupted refunds')
      expect(logger).toHaveBeenCalledWith(`command ${item.id}, order ${sale.orderId} (#${display_id}), refund ${id}; run tally-ledger-resolve ${item.id} resume`)
    })

    it('I14 completes an applied refund even when the order now has a refused provider', async () => {
      // The card takes the refund. The cash payment has no terminal link, so its changed provider is refused.
      const sale = await sell(3, 400, 800), item = refund(sale), original = await result(item)
      expect(original.status).toBe('applied')
      await interrupt(item, 'applied')
      expect(sale.system).toBeDefined()
      expect(await db()('payment').whereIn('id', sale.ids).update({ provider_id: 'pp_stripe_stripe' })).toBe(sale.ids.length)
      const paid = await paidOut(sale), refunds = await medusa(sale)
      await resolve(item.id, 'resume')
      const entry = await ledger(item.id)
      expect(entry.result).toEqual(original)
      expect(entry.needs_admin_reason).toBeNull()
      expect(await paidOut(sale)).toBe(paid)
      expect(await medusa(sale)).toEqual(refunds)
      await checkResend(sale, item, 400, 1, 'applied')
    })

    it('I15 parks a started card refund as unconfirmed even with a refused provider', async () => {
      const sale = await sell(3, 400, 800), item = await interrupt(await never(sale))
      expect(await row(item.id)).toMatchObject({ money_started_at: expect.any(Date), medusa_refund_id: null,
        medusa_refunds: [{ paymentId: sale.cards[0].id, startedAt: expect.any(String), refundId: null }] })
      expect(sale.system).toBeDefined()
      expect(await db()('payment').whereIn('id', sale.ids).update({ provider_id: 'pp_stripe_stripe' })).toBe(sale.ids.length)
      await resolve(item.id, 'resume')
      expect((await ledger(item.id)).needs_admin_reason).toMatchObject({ step: 'refund', reason: 'money_unconfirmed' })
      await checkResend(sale, item, 0, 0, 'needs_admin', 'money_unconfirmed')
    })

    it('I17 completes a refund whose ids are all recorded but never marked applied, even with a refused provider', async () => {
      const sale = await sell(3, 400, 800), item = refund(sale), original = await result(item)
      expect(original.status).toBe('applied')
      await interrupt(item)
      expect(await row(item.id)).toMatchObject({ status: 'in_progress', medusa_refunds: [{ refundId: expect.any(String) }] })
      expect(sale.system).toBeDefined()
      expect(await db()('payment').whereIn('id', sale.ids).update({ provider_id: 'pp_stripe_stripe' })).toBe(sale.ids.length)
      const paid = await paidOut(sale), refunds = await medusa(sale)
      await resolve(item.id, 'resume')
      const entry = await ledger(item.id)
      expect(entry.needs_admin_reason).toBeNull()
      expect(entry.result).toEqual(original)
      expect(await paidOut(sale)).toBe(paid)
      expect(await medusa(sale)).toEqual(refunds)
      expect((await row(item.id)).status).toBe('applied')
      await checkResend(sale, item, 400, 1, 'applied')
    })

    it('I18 parks an unstarted card refund after a partial repayment without paying again', async () => {
      const sale = await sell(), item = await interrupt(await failedReceive(sale)), id = await adminRefund(sale, 2)
      await baseline(sale.orderId, id)
      const paid = await paidOut(sale), refunds = await medusa(sale)
      await resolve(item.id, 'resume')
      expect(await row(item.id)).toMatchObject({ status: 'needs_admin', money_started_at: null,
        medusa_refunds: [{ paymentId: sale.cards[0].id, startedAt: null, refundId: null }] })
      expect(await ledger(item.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { step: 'refund',
        message: expect.stringContaining(`Medusa refund ${id} was recorded after a refund on this order went unpaid`) } })
      expect(await paidOut(sale)).toBe(paid)
      expect(await medusa(sale)).toEqual(refunds)
    })

    it('I16 re-parks a busy refund and pays once when the order lock is free', async () => {
      const sale = await sell(), item = refund(sale)
      jest.spyOn(steps(), 'findOwnOpenReturn').mockRejectedValueOnce(new Error('lookup interrupted'))
      expect(await send(item)).toMatchObject({ code: 'needs_admin', reason: 'admin_check' })
      expect(await row(item.id)).toMatchObject({ status: 'needs_admin', return_id: null, money_started_at: null })
      await db().transaction(async trx => {
        const { rows } = await trx.raw("select pg_try_advisory_xact_lock(hashtext('tally_refund'), hashtext(?)) as locked", [sale.orderId])
        expect(rows[0].locked).toBe(true)
        await expect(resolve(item.id, 'resume')).rejects.toThrow(`A refund of order ${sale.orderId} is in progress; try again`)
        expect(await ledger(item.id)).toMatchObject({ status: 'needs_admin',
          needs_admin_reason: { step: 'resume', message: 'The order was busy; resume again' } })
        expect((await row(item.id)).status).toBe('needs_admin')
      })
      await resolve(item.id, 'resume')
      await checkResend(sale, item, 400, 1, 'applied')
    })

    it('I17 lists only interrupted commands with a refund row after the lease', async () => {
      const sale = await sell(), item = await interrupt(await failedReceive(sale))
      const { listParkedRefunds } = require(`${built}/workflows/tally-order-refund/admin`) as typeof import('../../src/workflows/tally-order-refund/admin')
      await db()('tally_command').insert({ id: randomUUID(), type: 'order.refund', status: 'in_progress',
        fingerprint: randomUUID(), claim_token: randomUUID(), updated_at: db().raw("now() - interval '1 hour'") })
      expect((await listParkedRefunds(getContainer())).interrupted).toMatchObject([{ command_id: item.id }])
    })

    async function refuseCash(sale: Sale) {
      expect(sale.system).toBeDefined()
      expect(await db()('payment').where({ id: sale.system! }).update({ provider_id: 'pp_stripe_stripe' })).toBe(1)
    }

    it('P5 keeps a started card refund unconfirmed when the cash payment has a refused provider', async () => {
      const sale = await sell(3, 400, 800), item = await never(sale)
      await refuseCash(sale)
      await checkResend(sale, item, 0, 0, 'needs_admin', 'money_unconfirmed')
      await resolve(item.id, 'resume')
      const { message } = (await ledger(item.id)).needs_admin_reason
      expect(message).toBe("The card part goes back to the card through Stripe; the till hands nothing back for it. Check the PaymentIntent's refunds in the Stripe Dashboard and the order's refunds in Medusa. If Medusa shows this refund, use tally-ledger-resolve apply <medusaRefundId>. Use resume money-not-sent only when neither Stripe nor Medusa shows it. If Stripe shows the refund but Medusa does not, use tally-ledger-resolve adopt-stripe <re_id> <your name> to record that refund without sending money. Do not refund it again in Medusa Admin or use money-not-sent. Do this before the register session closes.")
      expect(message).not.toContain('Refund it in Medusa Admin, then')
      await checkResend(sale, item, 0, 0, 'needs_admin', 'money_unconfirmed')
    })

    it('P7 parks a started card refund as unrecorded when Admin already refunded that payment', async () => {
      const sale = await sell(3, 400, 800), item = await never(sale)
      await refuseCash(sale)
      const id = await adminRefund(sale, 4)
      await checkResend(sale, item, 400, 1, 'needs_admin', 'money_unconfirmed')
      await resolve(item.id, 'resume')
      expect(await medusa(sale)).toMatchObject([{ id, payment_id: sale.cards[0].id }])
      await checkResend(sale, item, 400, 1, 'needs_admin', 'refund_unrecorded')
    })

    it('P8 completes a parked refund with every part recorded and no new payment', async () => {
      const sale = await sell(3, 400, 800), item = refund(sale), original = await result(item)
      expect(original.status).toBe('applied')
      const recorded = await row(item.id)
      expect(recorded.medusa_refunds).toMatchObject([{ paymentId: sale.cards[0].id, refundId: expect.any(String) }])
      expect(await db()('tally_refund').where({ id: recorded.id }).update({ status: 'needs_admin' })).toBe(1)
      expect(await db()('tally_command').where({ id: item.id }).update({ status: 'needs_admin', result: null,
        needs_admin_reason: { orderId: sale.orderId, clientRefundId: recorded.client_refund_id, refundId: recorded.id,
          step: 'refund', reason: 'money_unconfirmed', message: 'Check the recorded refund' } })).toBe(1)
      await refuseCash(sale)
      await checkResend(sale, item, 400, 1, 'needs_admin', 'money_unconfirmed')
      const refunds = await medusa(sale)
      await resolve(item.id, 'resume')
      expect((await ledger(item.id)).result).toEqual(original)
      expect(await medusa(sale)).toEqual(refunds)
      await checkResend(sale, item, 400, 1, 'applied')
    })

    it('P9 moves a started card refund to an open session and keeps it unconfirmed', async () => {
      const sale = await sell(3, 400, 800), item = await never(sale)
      await refuseCash(sale)
      expect(await result(command('register.session.transition', { sessionId: sale.sessionId, status: 'closed',
        at: '2026-01-01T10:00:00.000Z', counted: { cash: 500, external: 800 } }))).toMatchObject({ status: 'applied' })
      const next = await open()
      await checkResend(sale, item, 0, 0, 'needs_admin', 'money_unconfirmed')
      await resolve(item.id, 'move', next.sessionId)
      expect((await row(item.id)).session_id).toBe(next.sessionId)
      await checkResend(sale, item, 0, 0, 'needs_admin', 'money_unconfirmed')
    })

    it.each(['parked', 'interrupted'])('P38 keeps a started card refund unpaid when the session is closed (%s)', async state => {
      const sale = await sell(3, 400, 800), item = await never(sale)
      await refuseCash(sale)
      await closeSession(sale)
      if (state === 'interrupted') await interrupt(item)
      await resolve(item.id, 'resume')
      const park = (await ledger(item.id)).needs_admin_reason
      expect(park).toMatchObject({ reason: 'session_closed', message: `session_closed: refund ${(await row(item.id)).id} did not finish before its register session closed; this run moved no money and no stock. Do not pay the customer yet: they may already have this money. Compare the payment provider's own records with the order's refunds in Medusa, check whether the customer was paid another way, and work out what they are still owed. If Medusa shows this refund, or they are still owed all of it, use tally-ledger-resolve move to take it to an open session. If a part of it is already recorded, move is refused: see medusapos/app#1494.` })
      expectNoAmountToPay(park.message)
      expect(await paidOut(sale)).toBe(0)
      expect(await medusa(sale)).toEqual([])
    })

    it('P10 refuses money-not-sent for a started card refund without changing the park', async () => {
      const sale = await sell(3, 400, 800), item = await never(sale)
      await refuseCash(sale)
      await checkResend(sale, item, 0, 0, 'needs_admin', 'money_unconfirmed')
      const before = await snapshot(sale)
      const refusal = resolve(item.id, 'resume', 'money-not-sent')
      await expect(refusal).rejects.toThrow(new Error(`Refund ${before.tally[0].id}: this sale has a payment through pp_stripe_stripe, so the plugin cannot send this refund again. ` +
        "Check the payment provider's own records and the order's refunds in Medusa. If Medusa shows the refund, use tally-ledger-resolve apply <medusaRefundId>. " +
        "If only the provider shows it, do not refund it again. For a card payment taken at the till, record it with tally-ledger-resolve adopt-stripe <stripeRefundId> <who>. " +
        "If neither shows it, check whether the customer was paid another way, and work out what they are still owed before anyone pays them. Moved no money; nothing written"))
      await refusal.catch((error: Error) => expectNoAmountToPay(error.message))
      expect(await snapshot(sale)).toEqual(before)
      await checkResend(sale, item, 0, 0, 'needs_admin', 'money_unconfirmed')
    })

    it.each(['unstarted', 'money_started_at', 'medusa_refund_id'])('P11 resumes an old interrupted refund on a refused provider without guessing (%s)', async marker => {
      const sale = await sell(3, 400, 800), item = await interrupt(await never(sale))
      await refuseCash(sale)
      expect(await db()('tally_refund').where({ command_id: item.id }).update({ medusa_refunds: '[]',
        money_started_at: marker === 'money_started_at' ? db().fn.now() : null, medusa_refund_id: marker === 'medusa_refund_id' ? 'ref_old' : null })).toBe(1)
      const paid = await paidOut(sale), refunds = await medusa(sale)
      await expect(resolve(item.id, 'resume')).rejects.toThrow(marker === 'unstarted' ? 'stays parked (payment_provider)'
        : 'this refund began before the plugin recorded which payment it is for')
      expect(await paidOut(sale)).toBe(paid)
      expect(await medusa(sale)).toEqual(refunds)
      expect(await row(item.id)).toMatchObject({ status: marker === 'unstarted' ? 'needs_admin' : 'in_progress', medusa_refunds: [] })
      expect((await ledger(item.id)).status).toBe(marker === 'unstarted' ? 'needs_admin' : 'in_progress')
    })

    it.each(['parked', 'interrupted'])('P12 names the recorded refund on a partially recorded sale (%s)', async state => {
      const sale = await sell(3, 400, 800), item = await never(sale, false, refund(sale, 3, 1200))
      const id = await adminRefund(sale, 8)
      await expect(resolve(item.id, 'apply', id)).rejects.toThrow(`Recorded ${id} on payment ${sale.cards[0].id}; run tally-ledger-resolve resume to finish the rest`)
      await refuseCash(sale)
      if (state === 'interrupted') await interrupt(item)
      const before = await row(item.id), refunds = await medusa(sale)
      expect(before.medusa_refunds).toMatchObject([
        { paymentId: sale.cards[0].id, totalMinor: 800, refundId: id },
        { paymentId: sale.system, totalMinor: 400, startedAt: null, refundId: null },
      ])
      expect(await paidOut(sale)).toBe(800)
      await expect(resolve(item.id, 'resume')).rejects.toThrow('stays parked (payment_provider)')
      const entry = await ledger(item.id)
      expect(entry).toMatchObject({ status: 'needs_admin', needs_admin_reason: { reason: 'payment_provider' } })
      const message = entry.needs_admin_reason.message
      expectNoAmountToPay(message)
      expect(message).toBe(providerMessage(sale.system!, 'pp_stripe_stripe', recordedPart(id, sale.cards[0].id)))
      expect(await row(item.id)).toEqual(state === 'parked' ? before : { ...before, status: 'needs_admin', updated_at: expect.any(Date) })
      expect(await paidOut(sale)).toBe(800)
      expect(await medusa(sale)).toEqual(refunds)
      // The test app has no pp_stripe_stripe, so the Admin refund runs on the original provider.
      const provider = (provider_id: string) => db()('payment').where({ id: sale.system! }).update({ provider_id })
      expect(await provider('pp_system_default')).toBe(1)
      const rest = await adminRefund(sale, 4, sale.system)
      expect(await provider('pp_stripe_stripe')).toBe(1)
      await resolve(item.id, 'apply', rest)
      expect((await ledger(item.id)).status).toBe('applied')
      expect(await row(item.id)).toMatchObject({ status: 'applied', medusa_refunds: [{ totalMinor: 800, refundId: id }, { totalMinor: 400, refundId: rest }] })
      expect((await medusa(sale)).map(part => part.id).sort()).toEqual([id, rest].sort())
    })

    it.each([
      [2, 'tally_refund'], [2, 'tally_command'], [1, 'tally_refund'], [1, 'tally_command'],
    ] as const)('Q1 rolls back apply with %i part(s) when %s leaves needs_admin', async (parts, table) => {
      const sale = await sell(3, 400, 800)
      const item = await never(sale, false, parts === 2 ? refund(sale, 3, 1200) : refund(sale))
      const id = await adminRefund(sale, parts === 2 ? 8 : 4)
      const before = await row(item.id), { needs_admin_reason } = await ledger(item.id)
      expect(before.medusa_refunds).toHaveLength(parts)
      let applying: Promise<Error | null> | undefined
      try {
        await db().transaction(async blocker => {
          expect(await blocker(table).where({ id: table === 'tally_refund' ? before.id : item.id })
            .update({ status: 'in_progress' })).toBe(1)
          const { rows: [{ pid }] } = await blocker.raw('select pg_backend_pid() as pid')
          applying = resolve(item.id, 'apply', id).then(() => null, (error: Error) => error)
          const deadline = Date.now() + 5000
          while (!await db()('pg_stat_activity').where({ wait_event_type: 'Lock' }).where('query', 'ilike', `update "${table}" %`)
            .whereRaw('? = any(pg_blocking_pids(pid))', [pid]).first('pid')) {
            if (Date.now() >= deadline) throw new Error(`Timed out waiting for apply to block on ${table} for command ${item.id}`)
            await new Promise(resolve => setTimeout(resolve, 25))
          }
        })
        expect(await applying).toEqual(new Error(`Command ${item.id} changed while resolving; nothing written`))
      } finally { await applying }
      expect((await row(item.id)).medusa_refunds).toEqual(before.medusa_refunds)
      expect((await ledger(item.id)).needs_admin_reason).toEqual(needs_admin_reason)
    })

    const recordInMedusa = (id: string, payment = 'that payment') =>
      `If Medusa already shows this refund's money on ${payment}, record it with tally-ledger-resolve ${id} apply <medusaRefundId>.`
    const outsideTill = ' If the customer already got any of the rest another way, for example in cash from the drawer or by bank transfer, do not run resume; leave this refund parked.'
    const manualPayment = (payment: string) => ` The one exception is cash the till already handed over for payment ${payment}: that is Medusa's manual payment, so resume only records its refund and sends no money.`
    const resumeBeforeClose = (id: string) => ` Otherwise run tally-ledger-resolve ${id} resume before the register session closes: it pays or records what is still open, or says what to check first.`

    async function expectPartialApply(item: Item, id: string, payment: string, message: string) {
      const before = (await ledger(item.id)).needs_admin_reason
      const error = await resolve(item.id, 'apply', id).then(() => null, (err: Error) => err)
      expect(error).toEqual(new Error(`Recorded ${id} on payment ${payment}; run tally-ledger-resolve resume to finish the rest. Read this first: ${message}`))
      expectNoAmountToPay(error.message)
      const park = (await ledger(item.id)).needs_admin_reason
      expect(park).toEqual({ ...before, message })
      expectNoAmountToPay(park.message)
    }

    it.each(['refund_unrecorded', 'money_unconfirmed'])('Q2 updates the %s park after apply, then resumes only the cash', async reason => {
      const sale = await sell(3, 400, 800), item = refund(sale, 3, 1200)
      if (reason === 'refund_unrecorded') {
        const receive = steps().receiveStep
        jest.spyOn(steps(), 'receiveStep').mockImplementationOnce(async (...args) => {
          await receive(...args)
          await adminRefund(sale, 8)
        })
      } else {
        const pay = steps().moneyStep
        jest.spyOn(steps(), 'moneyStep').mockImplementationOnce(async (...args) => {
          await pay(...args)
          throw new Error('card refund interrupted before recording')
        })
      }
      const response = await send(item)
      expect(response).toMatchObject({ code: 'needs_admin', reason })
      const [{ id, payment_id }] = await medusa(sale)
      expect(payment_id).toBe(sale.cards[0].id)
      if (reason === 'refund_unrecorded') expect((await row(item.id)).money_started_at).toBeNull()
      await expectPartialApply(item, id, payment_id, recordedPart(id, payment_id) + `1 of its 2 payments is not recorded yet: ${sale.system}. ` +
        recordInMedusa(item.id) + outsideTill + manualPayment(sale.system!) + resumeBeforeClose(item.id))
      expect(await send(item)).toEqual(response)
      expect(await paidOut(sale)).toBe(800)
      await resolve(item.id, 'resume')
      expect((await ledger(item.id)).status).toBe('applied')
      expect(await medusa(sale)).toMatchObject([{ id, payment_id }, { payment_id: sale.system }])
      expect(await paidOut(sale)).toBe(1200)
    })

    it('Q3 applies the manual refund first, then resumes only the card', async () => {
      const sale = await sell(3, 400, 800), item = await receivedWithoutStart(sale, refund(sale, 3, 1200))
      const cash = sale.system!, card = sale.cards[0].id, id = await adminRefund(sale, 4, cash)
      await expectPartialApply(item, id, cash, recordedPart(id, cash) + `1 of its 2 payments is not recorded yet: ${card}. ` +
        recordInMedusa(item.id) + outsideTill + resumeBeforeClose(item.id))
      expect(await paidOut(sale)).toBe(400)
      await resolve(item.id, 'resume')
      expect((await ledger(item.id)).status).toBe('applied')
      expect(await medusa(sale)).toMatchObject([{ id, payment_id: cash }, { payment_id: card, amount: '8' }])
      expect(await paidOut(sale)).toBe(1200)
    })

    it('Q4 lists both open payments, then both recorded refunds in plan order', async () => {
      const sale = await sell(3, 400, 400, 400), item = await receivedWithoutStart(sale, refund(sale, 3, 1200))
      const [first, second] = sale.cards, cash = sale.system!
      const secondId = await adminRefund(sale, 4, second.id)
      await expectPartialApply(item, secondId, second.id, recordedPart(secondId, second.id) +
        `2 of its 3 payments are not recorded yet: ${first.id}, ${cash}. ` +
        recordInMedusa(item.id, 'one of those payments') + outsideTill + manualPayment(cash) + resumeBeforeClose(item.id))
      const firstId = await adminRefund(sale, 4, first.id)
      await expectPartialApply(item, firstId, first.id,
        `Already recorded for this refund: Medusa refund ${firstId} on payment ${first.id}, Medusa refund ${secondId} on payment ${second.id}. ` +
        `1 of its 3 payments is not recorded yet: ${cash}. ` + recordInMedusa(item.id) + outsideTill + manualPayment(cash) + resumeBeforeClose(item.id))
      expect(await paidOut(sale)).toBe(800)
      await resolve(item.id, 'resume')
      expect((await ledger(item.id)).status).toBe('applied')
      expect(await medusa(sale)).toMatchObject([{ id: secondId }, { id: firstId }, { payment_id: cash, amount: '4' }])
      expect(await paidOut(sale)).toBe(1200)
    })

    it.each(['card', 'cash', 'card with unstarted cash'])('Q5 keeps the warning for a started %s refund', async state => {
      const mixed = state === 'card with unstarted cash'
      const sale = await sell(3, 400, mixed ? 400 : 800, mixed ? 400 : 0)
      const item = await never(sale, false, refund(sale, 3, 1200)), card = sale.cards[0].id, cash = sale.system!
      const started = state === 'cash' ? cash : card
      if (state === 'cash') {
        // The till attempts the card first. Model a started manual refund while the card still needs apply.
        const { medusa_refunds: plan } = await row(item.id)
        expect(plan).toMatchObject([{ paymentId: card, startedAt: expect.any(String) }, { paymentId: cash, startedAt: null }])
        plan[1].startedAt = plan[0].startedAt
        plan[0].startedAt = null
        expect(await db()('tally_refund').where({ command_id: item.id }).update({ medusa_refunds: JSON.stringify(plan) })).toBe(1)
      }
      const payment = mixed ? sale.cards[1].id : state === 'cash' ? card : cash
      const id = await adminRefund(sale, state === 'cash' ? 8 : 4, payment)
      const warning = state === 'cash'
        ? "An earlier attempt at this refund may still be running: wait a few minutes, then look at the order's refunds in Medusa. A till sale is paid through Medusa's manual payment, so Medusa only records a refund and sends no money; the till hands the money back. If Medusa shows this refund, use tally-ledger-resolve apply <medusaRefundId>. If it does not, use tally-ledger-resolve resume money-not-sent to record it. Do this before the register session closes: until then the session's expected figures leave this refund out, so the count will not match (cash shows short by the refund's cash part)."
        : "The card part goes back to the card through Stripe; the till hands nothing back for it. Check the PaymentIntent's refunds in the Stripe Dashboard and the order's refunds in Medusa. If Medusa shows this refund, use tally-ledger-resolve apply <medusaRefundId>. Use resume money-not-sent only when neither Stripe nor Medusa shows it. If Stripe shows the refund but Medusa does not, use tally-ledger-resolve adopt-stripe <re_id> <your name> to record that refund without sending money. Do not refund it again in Medusa Admin or use money-not-sent. Do this before the register session closes."
      await expectPartialApply(item, id, payment, recordedPart(id, payment) +
        (mixed ? `2 of its 3 payments are not recorded yet: ${card}, ${cash}. ` : `1 of its 2 payments is not recorded yet: ${started}. `) +
        `The refund on payment ${started} was already started. ${warning} ` +
        (mixed ? recordInMedusa(item.id, 'one of those payments') + outsideTill + manualPayment(cash) + resumeBeforeClose(item.id) : recordInMedusa(item.id)))
      const refunds = await medusa(sale), paid = await paidOut(sale)
      await resolve(item.id, 'resume')
      expect(await ledger(item.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { reason: 'money_unconfirmed', message: warning } })
      expect(await medusa(sale)).toEqual(refunds)
      expect(await paidOut(sale)).toBe(paid)
    })

    it.each(['parked', 'interrupted'])('P13 keeps a started remainder unconfirmed after the first part was paid (%s)', async state => {
      const sale = await sell(3, 400, 800), item = await never(sale, true, refund(sale, 3, 1200))
      await refuseCash(sale)
      if (state === 'interrupted') await interrupt(item)
      const refunds = await medusa(sale)
      expect((await row(item.id)).medusa_refunds).toMatchObject([
        { paymentId: sale.cards[0].id, refundId: expect.any(String) },
        { paymentId: sale.system, startedAt: expect.any(String), refundId: null },
      ])
      expect(await paidOut(sale)).toBe(800)
      await resolve(item.id, 'resume')
      await checkResend(sale, item, 800, 1, 'needs_admin', 'money_unconfirmed')
      expect(await medusa(sale)).toEqual(refunds)
    })

    it.each(['started but unpaid', 'paid only in Stripe', 'unstarted'])('P14 parks an interrupted refund on resend once its payment is refused, and moves nothing (%s)', async state => {
      const sale = await sell(3, 400, 800)
      const item = state === 'unstarted' ? await failedReceive(sale) : state === 'paid only in Stripe' ? await loseThis(sale) : await never(sale)
      await interrupt(item)
      await refuseCash(sale)
      const paid = state === 'paid only in Stripe' ? 400 : 0
      const reason = state === 'unstarted' ? 'payment_provider' : 'money_unconfirmed'
      const before = await snapshot(sale)
      expect(await paidOut(sale)).toBe(paid)
      expect(await medusa(sale)).toHaveLength(0)
      expect(await send(item)).toMatchObject({ code: 'needs_admin', id: item.id, reason })
      await checkResend(sale, item, paid, 0, 'needs_admin', reason)
      const after = await snapshot(sale)
      expect({ ...after, tally: [], commands: [] }).toEqual({ ...before, tally: [], commands: [] })
      expect(after.tally).toEqual(before.tally.map(part => ({ ...part, status: 'needs_admin', updated_at: expect.any(Date) })))
    })

    it.each(['parked', 'interrupted'])('P15 finishes a stock-only return on a refused provider (%s)', async state => {
      const sale = await sell(3, 400, 800), item = await failedReceive(sale)
      expect(await db()('tally_refund').where({ command_id: item.id }).update({
        total_minor: 0, medusa_refunds: '[]', by_method: {}, refunds: '[]',
      })).toBe(1)
      await refuseCash(sale)
      if (state === 'interrupted') await interrupt(item)
      await resolve(item.id, 'resume')
      expect(await row(item.id)).toMatchObject({ status: 'applied', received_at: expect.any(Date), money_started_at: null, medusa_refunds: [] })
      expect(await ledger(item.id)).toMatchObject({ status: 'applied', result: { status: 'applied', refund: { totalMinor: 0, byMethod: {}, refunds: [] } } })
      expect(await medusa(sale)).toHaveLength(0)
      expect(await paidOut(sale)).toBe(0)
    })

    it('P16 completes an old applied refund that never recorded its payments, even with a refused provider', async () => {
      const sale = await sell(3, 400, 800), item = refund(sale), original = await result(item)
      expect(original.status).toBe('applied')
      await interrupt(item, 'applied')
      expect(await db()('tally_refund').where({ command_id: item.id }).update({ medusa_refunds: '[]' })).toBe(1)
      expect(await row(item.id)).toMatchObject({ status: 'applied', medusa_refund_id: expect.any(String) })
      expect(await db()('payment').whereIn('id', sale.ids).update({ provider_id: 'pp_stripe_stripe' })).toBe(sale.ids.length)
      const paid = await paidOut(sale), refunds = await medusa(sale)
      await resolve(item.id, 'resume')
      expect(await ledger(item.id)).toMatchObject({ status: 'applied', needs_admin_reason: null, result: original })
      expect(await paidOut(sale)).toBe(paid)
      expect(await medusa(sale)).toEqual(refunds)
    })

    it('P22 restores a missing command on resend and lets resume take over the stale claim', async () => {
      const sale = await sell(3, 400, 800), item = await interrupt(await never(sale))
      const original = await ledger(item.id)
      expect(await db()('tally_command').where({ id: item.id }).delete()).toBe(1)
      await refuseCash(sale)
      const before = await snapshot(sale)
      expect(await send(item)).toEqual({ code: 'in_progress', id: item.id })
      const claim = await ledger(item.id)
      expect(claim).toMatchObject({ status: 'in_progress', type: item.type, fingerprint: original.fingerprint, claim_token: expect.any(String) })
      expect(await snapshot(sale)).toEqual({ ...before, commands: [claim] })
      expect(await send(item)).toEqual({ code: 'in_progress', id: item.id })
      expect(await snapshot(sale)).toEqual({ ...before, commands: [claim] })
      expect(await db()('tally_command').where({ id: item.id }).update({ updated_at: db().raw("now() - interval '1 hour'") })).toBe(1)
      await resolve(item.id, 'resume')
      await checkResend(sale, item, 0, 0, 'needs_admin', 'money_unconfirmed')
    })

    it.each(['unfinished', 'applied'])('P23 resends a clientRefundId under a new command while the refund is %s', async state => {
      const sale = await sell(3, 400, 800), item = state === 'unfinished' ? await loseThis(sale) : refund(sale)
      if (state === 'applied') expect(await result(item)).toMatchObject({ status: 'applied' })
      await refuseCash(sale)
      const before = await snapshot(sale), resend = { ...item, id: randomUUID() }
      if (state === 'unfinished') {
        expect(await send(resend)).toEqual({ code: 'in_progress', id: resend.id })
      } else {
        expect(await result(resend)).toMatchObject({ id: resend.id, status: 'rejected', error: { code: 'invalid_payload',
          message: `clientRefundId: ${item.payload.clientRefundId} is already refund ${before.tally[0].id}` } })
      }
      expect(await ledger(resend.id)).toBeUndefined()
      expect(await snapshot(sale)).toEqual(before)
    })

    async function adminCashRefund(sale: Sale) {
      expect(await db()('payment').where({ id: sale.system! }).update({ provider_id: 'pp_system_default' })).toBe(1)
      try { return await adminRefund(sale, 4, sale.system) }
      finally { await refuseCash(sale) }
    }

    async function receivedWithoutStart(sale: Sale, item = refund(sale)) {
      await never(sale, false, item)
      const current = await row(item.id)
      expect(current.received_at).toBeInstanceOf(Date)
      expect(current.medusa_refunds[0]).toMatchObject({ startedAt: expect.any(String), refundId: null })
      current.medusa_refunds[0].startedAt = null
      expect(await db()('tally_refund').where({ id: current.id }).update({
        money_started_at: null, medusa_refunds: JSON.stringify(current.medusa_refunds),
      })).toBe(1)
      return item
    }

    async function firstCardRecorded(sale: Sale, major: number, refuseCashPayment = true) {
      const item = await never(sale, false, refund(sale, 3, 1200)), id = await adminRefund(sale, major)
      await expect(resolve(item.id, 'apply', id)).rejects.toThrow(`Recorded ${id} on payment ${sale.cards[0].id}`)
      if (refuseCashPayment) await refuseCash(sale)
      return { item, id }
    }

    async function closeSession(sale: Sale) {
      expect(await result(command('register.session.transition', { sessionId: sale.sessionId, status: 'closed',
        at: '2026-01-01T10:00:00.000Z', counted: { cash: 500, external: 800 } }))).toMatchObject({ status: 'applied' })
    }

    async function resumeRefusal(sale: Sale, item: Item, state: string, reason: string): Promise<string> {
      if (state === 'interrupted') await interrupt(item)
      const refunds = await medusa(sale), paid = await paidOut(sale)
      await expect(resolve(item.id, 'resume')).rejects.toThrow(`stays parked (${reason})`)
      expect(await medusa(sale)).toEqual(refunds)
      expect(await paidOut(sale)).toBe(paid)
      const entry = await ledger(item.id)
      expect(entry).toMatchObject({ status: 'needs_admin', needs_admin_reason: { step: reason === 'session_closed' ? 'session' : 'payment', reason } })
      const { message } = entry.needs_admin_reason
      expectNoAmountToPay(message)
      return message
    }

    const outsideSentence = (payment: string) => `refund_unrecorded: Medusa shows more refunded on payment ${payment} than the till recorded.`
    const outsideMessage = (payment: string) => outsideSentence(payment) + ' Do not refund it again. '
    const recordedPart = (id: string, payment: string) => `Already recorded for this refund: Medusa refund ${id} on payment ${payment}. `
    const closedMessage = 'The register session has closed, so no command can record the rest. See medusapos/app#1494. '
    function providerMessage(payment: string, provider = 'pp_stripe_stripe', details = '') {
      return `The plugin cannot send this refund, because it cannot refund payment ${payment} (provider ${provider}) of this sale. ` +
        "The customer may already have all or part of this money. Compare the payment provider's own records for every payment of this sale with the order's refunds in Medusa, and work out what the customer is still owed before anyone pays them. " +
        details + "What can be recorded, and how: see payment_provider in the plugin's README."
    }

    const receiveFirst = (item: Item) => `The returned goods are not recorded yet: run tally-ledger-resolve ${item.id} receive first. `

    it.each(['parked', 'interrupted'])('P17 refuses another payment before the goods were received (%s)', async state => {
      const sale = await sell(3, 400, 800), item = await failedReceive(sale)
      await refuseCash(sale)
      const id = await adminRefund(sale, 4)
      const message = await resumeRefusal(sale, item, state, 'refund_unrecorded')
      expect(message).toBe(outsideMessage(sale.cards[0].id) + providerMessage(sale.system!, 'pp_stripe_stripe', receiveFirst(item)))
      const parked = await row(item.id), commandBefore = await ledger(item.id)
      await expect(resolve(item.id, 'apply', id)).rejects.toThrow(new Error(`Refund ${parked.id} has not been received; run tally-ledger-resolve ${item.id} receive first, or return <returnId> same if its goods were returned in Medusa Admin`))
      expect(await row(item.id)).toEqual(parked)
      expect(await ledger(item.id)).toEqual(commandBefore)
    })

    it.each(['parked', 'interrupted'])('P17 records the exact Admin refund after the goods were received (%s)', async state => {
      const sale = await sell(3, 400, 800), item = await receivedWithoutStart(sale)
      await refuseCash(sale)
      const id = await adminRefund(sale, 4)
      expect(await resumeRefusal(sale, item, state, 'refund_unrecorded')).toBe(outsideMessage(sale.cards[0].id) + providerMessage(sale.system!))
      await resolve(item.id, 'apply', id)
      expect(await row(item.id)).toMatchObject({ status: 'applied', medusa_refunds: [{ refundId: id }] })
      expect((await medusa(sale)).map(part => part.id)).toEqual([id])
    })

    it.each(['parked', 'interrupted'])('P18 moves an unstarted refund before paying on a closed session (%s)', async state => {
      const sale = await sell(3, 400, 400, 400), item = await failedReceive(sale)
      await unlinkSecondCard(sale)
      await closeSession(sale)
      const message = await resumeRefusal(sale, item, state, 'session_closed')
      expect(message).toBe(`session_closed: refund ${(await row(item.id)).id} did not finish before its register session closed. Do not pay the customer yet. Use tally-ledger-resolve move first to take this refund to an open session.`)
      fakeStripe.addDashboardRefund(sale.cards[0].pi, 400)
      expect(await send(item)).toMatchObject({ code: 'needs_admin', reason: 'session_closed', message: 'The register session closed before this refund was finished here.' })
    })

    it.each(['parked', 'interrupted'])('P19 keeps showing the outside refund until it is applied (%s)', async state => {
      const sale = await sell(3, 400, 800), { item, id } = await firstCardRecorded(sale, 8)
      const rest = await adminCashRefund(sale)
      const message = await resumeRefusal(sale, item, state, 'refund_unrecorded')
      expect(message).toBe(outsideMessage(sale.system!) + providerMessage(sale.system!, 'pp_stripe_stripe', recordedPart(id, sale.cards[0].id)))
      expect(await resumeRefusal(sale, item, 'parked', 'refund_unrecorded')).toBe(message)
      await resolve(item.id, 'apply', rest)
      expect(await row(item.id)).toMatchObject({ status: 'applied', medusa_refunds: [{ refundId: id }, { refundId: rest }] })
      expect((await medusa(sale)).map(part => part.id).sort()).toEqual([id, rest].sort())
    })

    it.each(['parked', 'interrupted'])('P20 recognizes a payment made after the session closed (%s)', async state => {
      const sale = await sell(3, 400, 800), { item, id } = await firstCardRecorded(sale, 8)
      await closeSession(sale)
      const message = await resumeRefusal(sale, item, state, 'session_closed')
      const recorded = recordedPart(id, sale.cards[0].id)
      expect(message).toBe(providerMessage(sale.system!, 'pp_stripe_stripe', recorded + closedMessage))
      await adminCashRefund(sale)
      expect(await resumeRefusal(sale, item, state, 'refund_unrecorded')).toBe(
        outsideMessage(sale.system!) + providerMessage(sale.system!, 'pp_stripe_stripe', recorded))
    })

    it.each(['parked', 'interrupted'])('P21 lists the recorded parts after each Admin refund (%s)', async state => {
      const sale = await sell(3, 400, 400, 400), { item, id } = await firstCardRecorded(sale, 4)
      const [first, second] = sale.cards
      const before = await resumeRefusal(sale, item, state, 'payment_provider')
      expect(before).toBe(providerMessage(sale.system!, 'pp_stripe_stripe', recordedPart(id, first.id)))
      const next = await adminRefund(sale, 4, second.id)
      const message = await resumeRefusal(sale, item, state, 'refund_unrecorded')
      expect(message).toBe(outsideMessage(second.id) + before)
      await expect(resolve(item.id, 'apply', next)).rejects.toThrow(`Recorded ${next} on payment ${second.id}`)
      const after = await resumeRefusal(sale, item, state, 'payment_provider')
      expect(after).toBe(providerMessage(sale.system!, 'pp_stripe_stripe',
        `Already recorded for this refund: Medusa refund ${id} on payment ${first.id}, Medusa refund ${next} on payment ${second.id}. `))
    })

    it('P24 refuses to record either half of a split Admin refund', async () => {
      const sale = await sell(3, 400, 800), item = await receivedWithoutStart(sale)
      await refuseCash(sale)
      const ids = [await adminRefund(sale, 2), await adminRefund(sale, 2)]
      const message = await resumeRefusal(sale, item, 'parked', 'refund_unrecorded')
      expect(message).toBe(outsideMessage(sale.cards[0].id) + providerMessage(sale.system!))
      const before = await snapshot(sale)
      for (const id of ids) {
        await expect(resolve(item.id, 'apply', id)).rejects.toThrow(`Refund ${id} is 200, refund ${before.tally[0].id} is 400; nothing written`)
        expect(await snapshot(sale)).toEqual(before)
      }
      expect(await resumeRefusal(sale, item, 'parked', 'refund_unrecorded')).toBe(message)
    })

    it('P25 restores a missing command when the order was canceled after the refund began', async () => {
      const sale = await sell(3, 400, 800), item = await interrupt(await never(sale))
      const original = await ledger(item.id)
      expect(await db()('tally_command').where({ id: item.id }).delete()).toBe(1)
      expect(await db()('order').where({ id: sale.orderId }).update({ canceled_at: db().fn.now(), status: 'canceled' })).toBe(1)
      const before = await snapshot(sale)
      expect(await send(item)).toEqual({ code: 'in_progress', id: item.id })
      const claim = await ledger(item.id)
      expect(claim).toMatchObject({ status: 'in_progress', type: item.type, fingerprint: original.fingerprint, claim_token: expect.any(String) })
      expect(await snapshot(sale)).toEqual({ ...before, commands: [claim] })
    })

    async function unlinkSecondCard(sale: Sale) {
      expect(await db()('tally_terminal_payment').where({ payment_intent_id: sale.cards[1].pi, state: 'recorded' })
        .update({ state: 'authorized' })).toBe(1)
    }

    const refusedCardMessage = (sale: Sale, details = '') => providerMessage(sale.cards[1].id, 'pp_stripe_terminal', details)

    it.each(['parked', 'interrupted'])('P26 identifies the refused provider and recognizes a refund on the wrong card (%s)', async state => {
      const sale = await sell(3, 400, 400, 400), item = await receivedWithoutStart(sale)
      await unlinkSecondCard(sale)
      const message = await resumeRefusal(sale, item, state, 'payment_provider')
      expect(message).toBe(refusedCardMessage(sale))
      const wrong = sale.cards[1].id, id = await adminRefund(sale, 4, wrong)
      const outside = await resumeRefusal(sale, item, state, 'refund_unrecorded')
      expect(outside).toBe(outsideMessage(wrong) + refusedCardMessage(sale))
      const before = await snapshot(sale)
      await expect(resolve(item.id, 'apply', id)).rejects.toThrow(`Refund ${id} is not a refund of order ${sale.orderId}'s payment; nothing written`)
      expect(await snapshot(sale)).toEqual(before)
      expect(await resumeRefusal(sale, item, 'parked', 'refund_unrecorded')).toBe(outside)
      expect(await medusa(sale)).toMatchObject([{ id, payment_id: wrong }])
    })

    it.each(['parked', 'interrupted'])('P26 applies the refund on the first card (%s)', async state => {
      const sale = await sell(3, 400, 400, 400), item = await receivedWithoutStart(sale)
      await unlinkSecondCard(sale)
      expect(await resumeRefusal(sale, item, state, 'payment_provider')).toBe(refusedCardMessage(sale))
      const id = await adminRefund(sale, 4)
      await resolve(item.id, 'apply', id)
      expect(await row(item.id)).toMatchObject({ status: 'applied', medusa_refunds: [{ paymentId: sale.cards[0].id, refundId: id }] })
      expect(await medusa(sale)).toMatchObject([{ id }])
    })

    it.each(['parked', 'interrupted'])('P26 explains an unreceived refund before and after the Admin payment (%s)', async state => {
      const sale = await sell(3, 400, 400, 400), item = await failedReceive(sale)
      await unlinkSecondCard(sale)
      const message = await resumeRefusal(sale, item, state, 'payment_provider')
      expect(message).toBe(refusedCardMessage(sale, receiveFirst(item)))
      await adminRefund(sale, 4)
      expect(await resumeRefusal(sale, item, state, 'refund_unrecorded')).toBe(outsideMessage(sale.cards[0].id) + message)
    })

    it.each(['parked', 'interrupted'])('P27 moves a closed refund before recording the Admin payment (%s)', async state => {
      const sale = await sell(3, 400, 400, 400), item = await receivedWithoutStart(sale)
      await unlinkSecondCard(sale)
      const id = await adminRefund(sale, 4)
      await closeSession(sale)
      expect(await resumeRefusal(sale, item, state, 'refund_unrecorded')).toBe(outsideMessage(sale.cards[0].id) + refusedCardMessage(sale))
      expect(await send(item)).toMatchObject({ code: 'needs_admin', reason: 'refund_unrecorded' })
      const next = await open()
      await expect(resolve(item.id, 'move', next.sessionId)).rejects.toThrow('stays parked (refund_unrecorded)')
      const message = (await ledger(item.id)).needs_admin_reason.message
      expectNoAmountToPay(message)
      expect(message).toBe(outsideMessage(sale.cards[0].id) + refusedCardMessage(sale))
      expect((await row(item.id)).session_id).toBe(next.sessionId)
      await resolve(item.id, 'apply', id)
      expect(await row(item.id)).toMatchObject({ status: 'applied', medusa_refunds: [{ refundId: id }] })
      expect(await medusa(sale)).toMatchObject([{ id }])
    })

    it.each(['parked', 'interrupted'])('P28 names the recorded part and each payment with an unrecorded refund (%s)', async state => {
      const sale = await sell(3, 400, 400, 400), { item, id } = await firstCardRecorded(sale, 4, false)
      await unlinkSecondCard(sale)
      const [first, second] = sale.cards
      const message = await resumeRefusal(sale, item, state, 'payment_provider')
      expect(message).toBe(providerMessage(second.id, 'pp_stripe_terminal', recordedPart(id, first.id)))
      await adminRefund(sale, 4, second.id)
      await adminRefund(sale, 4, sale.system!)
      const outside = await resumeRefusal(sale, item, state, 'refund_unrecorded')
      for (const payment of [second.id, sale.system!]) expect(outside).toContain(outsideSentence(payment))
      expect(outside.split(' Do not refund it again. ')).toEqual([expect.any(String), message])
    })

    async function resendPartialOnClosedSession(state: string, refuse: boolean) {
      const sale = await sell(3, 400, 400, 400), item = await receivedWithoutStart(sale, refund(sale, 3, 1200))
      const id = await adminRefund(sale, 4)
      await expect(resolve(item.id, 'apply', id)).rejects.toThrow(`Recorded ${id} on payment ${sale.cards[0].id}`)
      await closeSession(sale)
      if (refuse) {
        await unlinkSecondCard(sale)
        const message = await resumeRefusal(sale, item, state, 'session_closed')
        expect(message).toBe(providerMessage(sale.cards[1].id, 'pp_stripe_terminal', recordedPart(id, sale.cards[0].id) + closedMessage))
      } else {
        await resolve(item.id, 'resume')
        expect(await ledger(item.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { reason: 'session_closed' } })
      }
      expect(await row(item.id)).toMatchObject({ money_started_at: null, medusa_refund_id: null, medusa_refunds: [
        { startedAt: null, refundId: id }, { startedAt: null, refundId: null }, { startedAt: null, refundId: null },
      ] })
      const answer = await send(item)
      expect(answer).toMatchObject({ code: 'needs_admin', reason: 'money_unconfirmed' })
      expect(answer.message).not.toContain('no money')
      expect(await medusa(sale)).toMatchObject([{ id }])
    }

    it.each(['parked', 'interrupted'])('P28 reports a recorded part without a start mark on a closed session (%s)', async state => {
      await resendPartialOnClosedSession(state, true)
    })

    it('P28 reports the recorded part when all payment providers are accepted', async () => {
      await resendPartialOnClosedSession('parked', false)
    })

    it('P29 counts a previous till refund on the same card', async () => {
      const sale = await sell(3, 400, 800)
      expect(await result(refund(sale))).toMatchObject({ status: 'applied' })
      const item = await receivedWithoutStart(sale)
      await refuseCash(sale)
      expect(await resumeRefusal(sale, item, 'parked', 'payment_provider')).toBe(providerMessage(sale.system!))
    })

    it('P30 restores the command of an applied refund after its provider changes', async () => {
      const sale = await sell(3, 400, 800), item = refund(sale), original = await result(item)
      expect(original.status).toBe('applied')
      const refunds = await medusa(sale), paid = await paidOut(sale)
      expect(await db()('tally_command').where({ id: item.id }).delete()).toBe(1)
      await refuseCash(sale)
      expect(await send(item)).toEqual({ code: 'in_progress', id: item.id })
      expect(await ledger(item.id)).toMatchObject({ status: 'in_progress', claim_token: expect.any(String) })
      expect(await db()('tally_command').where({ id: item.id }).update({ updated_at: db().raw("now() - interval '1 hour'") })).toBe(1)
      await resolve(item.id, 'resume')
      expect(await ledger(item.id)).toMatchObject({ status: 'applied', result: original })
      expect(await medusa(sale)).toEqual(refunds)
      expect(await paidOut(sale)).toBe(paid)
    })


    describe.each([true, false])('goods received: %s', received => {
      it.each(['parked', 'interrupted'])('P31 distinguishes baselined and unrecorded refunds (%s)', async state => {
        const sale = await sell(3, 400, 800), item = received ? await receivedWithoutStart(sale) : await failedReceive(sale)
        await refuseCash(sale)
        const card = sale.cards[0].id, first = await adminRefund(sale, 4)
        await baseline(sale.orderId, first, 'hand-made')
        const message = await resumeRefusal(sale, item, state, 'payment_provider')
        expect(message).toBe(providerMessage(sale.system!, 'pp_stripe_stripe', received ? '' : receiveFirst(item)))
        const second = await adminRefund(sale, 4)
        const outside = await resumeRefusal(sale, item, state, 'refund_unrecorded')
        expect(outside).toBe(outsideMessage(card) + message)
        if (received) {
          await resolve(item.id, 'apply', second)
          expect(await row(item.id)).toMatchObject({ status: 'applied', medusa_refund_id: second })
          expect((await ledger(item.id)).status).toBe('applied')
        }
        expect((await medusa(sale)).map(part => part.id).sort()).toEqual([first, second].sort())
      })
    })

    it.each(['parked', 'interrupted'])('P32 checks a baselined remainder after the session closed (%s)', async state => {
      const sale = await sell(3, 400, 400, 400), { item, id } = await firstCardRecorded(sale, 4, false)
      await unlinkSecondCard(sale)
      const cash = await adminRefund(sale, 4, sale.system!)
      await baseline(sale.orderId, cash, 'hand-made')
      await closeSession(sale)
      const message = await resumeRefusal(sale, item, state, 'session_closed')
      expect(message).toBe(providerMessage(sale.cards[1].id, 'pp_stripe_terminal', recordedPart(id, sale.cards[0].id) + closedMessage))
      expect((await medusa(sale)).map(part => part.id).sort()).toEqual([id, cash].sort())
    })

    it('P33 checks the same baselined card payment for both parked refunds', async () => {
      const sale = await sell(3, 400, 800), first = await receivedWithoutStart(sale), second = await receivedWithoutStart(sale)
      await refuseCash(sale)
      for (const item of [first, second]) expect(await row(item.id)).toMatchObject({ status: 'needs_admin',
        medusa_refunds: [{ paymentId: sale.cards[0].id, totalMinor: 400, startedAt: null, refundId: null }] })
      const id = await adminRefund(sale, 4)
      await baseline(sale.orderId, id, 'hand-made')
      for (const item of [first, second]) expect(await resumeRefusal(sale, item, 'parked', 'payment_provider')).toBe(providerMessage(sale.system!))
      expect(await medusa(sale)).toMatchObject([{ id }])
    })

    describe.each([true, false])('goods received: %s', received => {
      it.each(['parked', 'interrupted'])('P34 asks for comparison when Stripe shows another refund or cannot be read (%s)', async state => {
        const sale = await sell(3, 400, 800), item = received ? await receivedWithoutStart(sale) : await failedReceive(sale)
        await refuseCash(sale)
        fakeStripe.addDashboardRefund(sale.cards[0].pi, 400)
        const message = await resumeRefusal(sale, item, state, 'payment_provider')
        expect(message).toBe(providerMessage(sale.system!, 'pp_stripe_stripe', received ? '' : receiveFirst(item)))
        fakeStripe.failNext('/v1/refunds', 'network', sale.cards[0].pi)
        expect(await resumeRefusal(sale, item, state, 'payment_provider')).toBe(message)
        expect(await medusa(sale)).toEqual([])
      })
    })

    it.each(['parked', 'interrupted'])('P35 keeps the park reasons when the old payment is unknown (%s)', async state => {
      const sale = await sell(3, 400, 800), item = await receivedWithoutStart(sale)
      await refuseCash(sale)
      expect(await db()('tally_refund').where({ command_id: item.id }).update({ medusa_refunds: '[]', money_started_at: null, medusa_refund_id: null })).toBe(1)
      const before = await row(item.id)
      expect(before).toMatchObject({ received_at: expect.any(Date), medusa_refunds: [], money_started_at: null, medusa_refund_id: null })
      const message = await resumeRefusal(sale, item, state, 'payment_provider')
      expect(message).toBe(providerMessage(sale.system!))
      expect(await row(item.id)).toEqual(state === 'parked' ? before : { ...before, updated_at: expect.any(Date) })
      expect(await medusa(sale)).toEqual([])
      await closeSession(sale)
      expect(await resumeRefusal(sale, item, state, 'session_closed')).toContain('Do not pay the customer yet. Use tally-ledger-resolve move first')
      await adminRefund(sale, 4)
      expect(await resumeRefusal(sale, item, state, 'refund_unrecorded')).toBe(outsideMessage(sale.cards[0].id) + message)
    })

    it.each([true, false])('P39 sends an older refund to receive only when the sale has a manual payment (%s)', async manual => {
      const sale = manual ? await sell(3, 400, 400, 400) : await sell(3, 400, 800), item = await failedReceive(sale)
      await (manual ? unlinkSecondCard(sale) : refuseCash(sale))
      expect(await db()('tally_refund').where({ command_id: item.id }).update({ medusa_refunds: '[]' })).toBe(1)
      expect(await resumeRefusal(sale, item, 'parked', 'payment_provider'))
        .toBe(manual ? refusedCardMessage(sale, receiveFirst(item)) : providerMessage(sale.system!))
    })

    it.each(['parked', 'interrupted'])('P37 checks a baselined refund when the old payment is unknown (%s)', async state => {
      const sale = await sell(3, 400, 800), item = await receivedWithoutStart(sale)
      await refuseCash(sale)
      expect(await db()('tally_refund').where({ command_id: item.id }).update({ medusa_refunds: '[]', money_started_at: null, medusa_refund_id: null })).toBe(1)
      const id = await adminRefund(sale, 4)
      await baseline(sale.orderId, id, 'hand-made')
      const message = await resumeRefusal(sale, item, state, 'payment_provider')
      expect(message).toBe(providerMessage(sale.system!))
      expect(await medusa(sale)).toMatchObject([{ id }])
    })

    it.each(['parked', 'interrupted'])('P36 explains both outside refunds after one part was recorded (%s)', async state => {
      const sale = await sell(4, 400, 800, 400), { item, id } = await firstCardRecorded(sale, 8)
      const card = sale.cards[1].id, match = await adminRefund(sale, 4, card), cash = await adminCashRefund(sale)
      const message = await resumeRefusal(sale, item, state, 'refund_unrecorded')
      for (const payment of [card, sale.system!]) expect(message).toContain(outsideSentence(payment))
      expect(message.split(' Do not refund it again. ')).toEqual([expect.any(String), providerMessage(sale.system!, 'pp_stripe_stripe', recordedPart(id, sale.cards[0].id))])
      expect((await medusa(sale)).map(part => part.id).sort()).toEqual([id, match, cash].sort())
    })
  },
})
