import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { ContainerRegistrationKeys, FeatureFlag, Modules } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import tallyPosRoles from '../../src/scripts/tally-pos-roles'
import { expectNoAmountToPay, moneyNotSentHarness } from './money-not-sent-harness'

jest.setTimeout(240000)
FeatureFlag.setFlag('rbac', true)

const ADMIN_CHECK = 'A manager must check this refund in the store admin.'
const UNCONFIRMED = 'The store could not confirm whether this refund went through. A manager must check it in the store admin.'
const CANCELED = 'This order is canceled.'

// A refund that began and was interrupted, and whose order the till can't refund any more, sent again.
medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app'), env: { MEDUSA_FF_RBAC: 'true' },
  testSuite: ({ api, getContainer }) => {
    const { db, send, row, ledger, resolve, baseline, sell, refund, medusa, snapshot, never } = moneyNotSentHarness({ api, getContainer })
    type Sale = Awaited<ReturnType<typeof sell>>
    type Item = ReturnType<typeof refund>
    const built = '../../.medusa/server/src'
    const steps = () => require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')
    const ledgerService = () => getContainer().resolve('tally_ledger') as { takeOverStaleClaim(id: string): Promise<string | null> }

    async function login(manager: boolean) {
      const email = `waiting-${randomUUID()}@example.com`, password = 'integration-test-password', container = getContainer()
      const user = await container.resolve(Modules.USER).createUsers({ email }), auth = container.resolve(Modules.AUTH)
      const { authIdentity } = await auth.register('emailpass', { body: { email, password } })
      await auth.updateAuthIdentities({ id: authIdentity!.id, app_metadata: { user_id: user.id } })
      await tallyPosRoles({ container, args: [] })
      const [role] = await container.resolve(Modules.RBAC).listRbacRoles({ name: 'POS cashier' })
      await container.resolve(ContainerRegistrationKeys.LINK).create({ [Modules.USER]: { user_id: user.id }, [Modules.RBAC]: { rbac_role_id: manager ? 'role_super_admin' : role!.id } })
      const { data } = await api.post('/auth/user/emailpass', { email, password })
      return { Authorization: `Bearer ${data.token}`, 'X-Tally-Protocol': '1' }
    }
    const reply = async (item: Item, headers: Record<string, string>) => {
      const { status, data } = await api.post('/tally/v1/commands', { commands: [item] }, { headers, validateStatus: () => true })
      return { status, data }
    }
    async function admin(url: string, body: Record<string, unknown> = {}) {
      const response = await api.post(url, body, { headers: await login(true) })
      expect(response.status).toBe(200)
      return response.data
    }

    /** A paid and handed-over order that no till took. It stays open; the till completes its own. */
    async function webSale(quantity = 3) {
      const sale = await sell(quantity, 400, 0)
      const { metadata } = await db()('order').where({ id: sale.orderId }).first('metadata')
      await db()('order').where({ id: sale.orderId }).update({ status: 'pending', metadata: JSON.stringify(
        Object.fromEntries(Object.entries(metadata).filter(([key]) => !key.startsWith('tally_')))) })
      return sale
    }
    /** Medusa cancels an order only once its fulfilments are cancelled. */
    async function cancelInMedusa(sale: Sale) {
      const fulfillments = await db()('order_fulfillment').where({ order_id: sale.orderId }).select('fulfillment_id')
      for (const { fulfillment_id: id } of fulfillments) await admin(`/admin/orders/${sale.orderId}/fulfillments/${id}/cancel`)
      await admin(`/admin/orders/${sale.orderId}/cancel`)
    }
    const setOrder = async (sale: Sale, status: string) =>
      expect(await db()('order').where({ id: sale.orderId }).update({ status })).toBe(1)
    const age = async (item: Item) =>
      expect(await db()('tally_command').where({ id: item.id }).update({ updated_at: db().raw("now() - interval '1 hour'") })).toBe(1)

    /** The state a run leaves when it dies: the row and the command still say `in_progress`. */
    async function waiting(item: Item, status = 'in_progress') {
      expect(await db()('tally_refund').where({ command_id: item.id }).update({ status })).toBe(1)
      expect(await db()('tally_command').where({ id: item.id }).update({ status: 'in_progress', needs_admin_reason: null, result: null })).toBe(1)
      await age(item)
      return item
    }
    /** Stopped before its return began: nothing moved. */
    async function interrupted(sale: Sale, item = refund(sale)) {
      const fail = jest.spyOn(steps(), 'findOwnOpenReturn').mockRejectedValueOnce(new Error('interrupted'))
      expect(await send(item)).toMatchObject({ code: 'needs_admin' })
      fail.mockRestore()
      expect(await row(item.id)).toMatchObject({ return_id: null, received_at: null, money_started_at: null })
      return waiting(item)
    }
    async function effects(sale: Sale) {
      const returns = await db()('return').where({ order_id: sale.orderId }).orderBy('id').select('id', 'status')
      const levels = await db()('inventory_level').orderBy('id').select('id', 'stocked_quantity')
      return { returns, levels, refunds: (await medusa(sale)).map(part => [part.id, Number(part.amount)]) }
    }
    const everything = async (sale: Sale) => ({ ...await snapshot(sale), effects: await effects(sale) })
    const text = (id: string, item: Item, refusal: string) => `Refund ${id} began, was interrupted, and its order can't be refunded at the till any more: ${refusal} ` +
      "Look at the order's refunds in Medusa Admin first: cancelling an order there refunds its payments. " +
      "A card payment is paid back by its provider, and that can fail, so compare the amount there; for a manual payment it is only a record. Do not pay the customer until this refund is settled. " +
      `Run tally-ledger-resolve ${item.id} resume: it finishes the refund, or says what stops it. ` +
      `If it can't be finished, or nothing of it is owed any more, run tally-ledger-resolve ${item.id} end <who> <reason>. After that, pay by hand only what the customer is still owed. ` +
      "If neither command can settle it, read about interrupted refunds in the plugin's README before anyone pays the customer."

    /** Sends `item` again and checks that it was parked without moving money or stock. */
    async function parks(sale: Sale, item: Item, expected: { step?: string; reason?: string; message?: string }, wire: { reason: string; message: string }) {
      const headers = await login(true), before = await effects(sale), entry = await row(item.id), log = jest.spyOn(getContainer().resolve(ContainerRegistrationKeys.LOGGER), 'error')
      const answer = await reply(item, headers), logged = log.mock.calls.map(([line]) => String(line))
      log.mockRestore()
      expect(answer).toEqual({ status: 409, data: { code: 'needs_admin', id: item.id, ...wire } })
      const { updated_at: _, ...parked } = await row(item.id), { updated_at: __, ...was } = entry
      expect(parked).toEqual({ ...was, status: 'needs_admin' })
      const command = await ledger(item.id), stored = command.needs_admin_reason
      expect(command).toMatchObject({ status: 'needs_admin', result: null })
      const message = expected.message ?? stored.message
      expect(stored).toEqual({ orderId: sale.orderId, clientRefundId: item.payload.clientRefundId, refundId: entry.id,
        step: expected.step ?? 'order', message, ...(expected.reason ? { reason: expected.reason } : {}) })
      expect(logged).toEqual([`tally order.refund needs admin: command ${item.id}, refund ${entry.id}, step ${stored.step}: ${message}`])
      for (const line of [...logged, answer.data.message]) expectNoAmountToPay(line)
      expect(await effects(sale)).toEqual(before)
      return message as string
    }
    const adminCheck = { reason: 'admin_check', message: ADMIN_CHECK }
    const unconfirmed = { reason: 'money_unconfirmed', message: UNCONFIRMED }
    const inProgress = (item: Item) => ({ status: 409, data: { code: 'in_progress', id: item.id } })
    async function parkCanceled(sale: Sale, item: Item) {
      return parks(sale, item, { message: text((await row(item.id)).id, item, CANCELED) }, adminCheck)
    }

    it('W1 W4 parks a refund of an order cancelled in Medusa, and later resends keep the stored message', async () => {
      const sale = await webSale(), item = await interrupted(sale)
      await cancelInMedusa(sale)
      expect((await effects(sale)).refunds).toEqual([[expect.any(String), 12]])
      await parkCanceled(sale, item)
      const stored = await everything(sale)
      for (const manager of [false, true]) {
        expect(await reply(item, await login(manager))).toEqual({ status: 409, data: { code: 'needs_admin', id: item.id, ...adminCheck } })
        expect(await everything(sale)).toEqual(stored)
      }
    })

    it('W2 W3 writes nothing for a claim younger than the lease or a login that may not refund', async () => {
      const sale = await webSale(), item = await interrupted(sale)
      await setOrder(sale, 'canceled')
      const old = await everything(sale)
      expect(await reply(item, await login(false))).toEqual(inProgress(item))
      expect(await everything(sale)).toEqual(old)
      await db()('tally_command').where({ id: item.id }).update({ updated_at: db().raw("now() - interval '100 seconds'") })
      const young = await everything(sale)
      expect(await reply(item, await login(true))).toEqual(inProgress(item))
      expect(await everything(sale)).toEqual(young)
    })

    it('W5 ends the parked refund only once the refund of the cancelled order is explained', async () => {
      const sale = await webSale(), item = await interrupted(sale)
      await cancelInMedusa(sale)
      await parkCanceled(sale, item)
      const before = await effects(sale), [[paidBack]] = before.refunds
      await expect(resolve(item.id, 'end', 'Sam', 'order cancelled')).rejects.toThrow('that no till refund or baseline records')
      await baseline(sale.orderId, paidBack as string, 'hand-made')
      await expect(resolve(item.id, 'end', 'Sam', 'order cancelled')).rejects.toThrow(`Medusa refund ${paidBack}`)
      expect((await row(item.id)).status).toBe('needs_admin')
      await resolve(item.id, 'end', 'Sam', 'other-money', 'order cancelled')
      expect(await row(item.id)).toBeUndefined()
      const answer = await reply(item, await login(true))
      expect(answer).toMatchObject({ status: 200, data: { results: [{ id: item.id, status: 'rejected', released: true }] } })
      expect(await effects(sale)).toEqual(before)
    })

    // Cancelling takes the fulfilment's stock location away; an order of another sales channel uses the till channel's own.
    it.each([
      ['of the till\'s channel', false],
      ['of another channel', true],
    ])('W6 resume pays nothing on top of the refund Medusa made at the cancellation of an order %s', async (_name, elsewhere) => {
      const sale = await webSale()
      if (elsewhere) {
        const other = await getContainer().resolve(Modules.SALES_CHANNEL).createSalesChannels({ name: 'Another channel' })
        await db()('order').where({ id: sale.orderId }).update({ sales_channel_id: other.id })
      }
      const item = await interrupted(sale)
      await cancelInMedusa(sale)
      await parkCanceled(sale, item)
      const before = await effects(sale)
      // The cancellation also cancelled the fulfillment, whose units went back into stock: resume asks about those first (#1987).
      const { fulfillment_id: fulfillment } = await db()('order_fulfillment').where({ order_id: sale.orderId }).first()
      await resolve(item.id, 'resume')
      expect((await ledger(item.id)).needs_admin_reason).toMatchObject({ reason: 'goods_returned', message: expect.stringContaining(`Fulfillment ${fulfillment} with units`) })
      expect(await effects(sale)).toEqual(before)
      await resolve(item.id, 'return', fulfillment, 'other')
      await resolve(item.id, 'resume')
      expect(await effects(sale)).toEqual(before)
      expect(await row(item.id)).toMatchObject({ status: 'needs_admin', money_started_at: null })
      const command = await ledger(item.id)
      expect(command.status).toBe('needs_admin')
      expect(command.needs_admin_reason.message).toContain(elsewhere ? `Order with id ${sale.orderId} has been canceled` : `Order ${sale.orderId} has no stock location`)
    })

    it('W7 parks money that started and was not recorded as unconfirmed, and pays nothing again', async () => {
      const sale = await webSale(), item = refund(sale), real = steps().moneyStep
      const lost = jest.spyOn(steps(), 'moneyStep').mockImplementationOnce(async (...args) => {
        await real(...args)
        throw new Error('answer lost')
      })
      expect(await send(item)).toMatchObject({ code: 'needs_admin', reason: 'money_unconfirmed' })
      lost.mockRestore()
      await waiting(item)
      await setOrder(sale, 'canceled')
      expect((await effects(sale)).refunds).toEqual([[expect.any(String), 4]])
      await parks(sale, item, { reason: 'money_unconfirmed', message: text((await row(item.id)).id, item, CANCELED) }, unconfirmed)
    })

    it('W8 keeps the recorded part when the other part never started', async () => {
      const sale = await sell(3, 400, 800), item = await never(sale, true, refund(sale, 3, 1200))
      const plan = (await row(item.id)).medusa_refunds.map((part: { refundId: string | null }) => part.refundId ? part : { ...part, startedAt: null })
      expect(plan.map((part: { refundId: string | null }) => !!part.refundId)).toEqual([true, false])
      await db()('tally_refund').where({ command_id: item.id }).update({ medusa_refunds: JSON.stringify(plan) })
      await waiting(item)
      await setOrder(sale, 'canceled')
      const message = await parkCanceled(sale, item)
      expect((await row(item.id)).medusa_refunds).toEqual(plan)
      expect(message).not.toMatch(/nothing (was|has been) paid|no money/i)
    })

    it('W9 parks with the payment message for a provider the till cannot refund', async () => {
      const sale = await sell(3, 400, 0), item = await interrupted(sale)
      await db()('payment').where({ id: sale.system! }).update({ provider_id: 'pp_stripe_stripe' })
      const message = await parks(sale, item, { step: 'payment', reason: 'payment_provider' },
        { reason: 'payment_provider', message: "This sale's payment needs a manager to handle the refund in the store admin." })
      expect(message).toContain(`it cannot refund payment ${sale.system} (provider pp_stripe_stripe) of this sale.`)
      await expect(resolve(item.id, 'resume')).rejects.toThrow(`Refund ${(await row(item.id)).id}: ${message} Moved no money`)
    })

    it('W9 parks as unconfirmed when the payment of a started refund is unknown', async () => {
      const sale = await sell(3, 400, 0), item = await waiting(await never(sale))
      await db()('tally_refund').where({ command_id: item.id }).update({ medusa_refunds: '[]' })
      await db()('payment').where({ id: sale.system! }).update({ provider_id: 'pp_stripe_stripe' })
      await parks(sale, item, { reason: 'money_unconfirmed', message: text((await row(item.id)).id, item,
        "This sale was paid through pp_stripe_stripe, which the till can't refund.") }, unconfirmed)
    })

    it('W9 a refund from before its payments were stored is unconfirmed only while Medusa\'s refund is not recorded', async () => {
      const sale = await sell(3, 400, 0), item = await waiting(await never(sale))
      await db()('tally_refund').where({ command_id: item.id }).update({ medusa_refunds: '[]' })
      expect(await row(item.id)).toMatchObject({ money_started_at: expect.anything(), medusa_refund_id: null })
      await setOrder(sale, 'canceled')
      await parks(sale, item, { reason: 'money_unconfirmed', message: text((await row(item.id)).id, item, CANCELED) }, unconfirmed)
      await db()('tally_refund').where({ command_id: item.id }).update({ medusa_refund_id: 'ref_recorded' })
      await waiting(item)
      await parkCanceled(sale, item)
    })

    it('W9 a recorded refund whose payment is unknown still parks as unconfirmed', async () => {
      const sale = await sell(3, 400, 0), item = await waiting(await never(sale))
      await db()('tally_refund').where({ command_id: item.id }).update({ medusa_refunds: '[]', medusa_refund_id: 'ref_recorded' })
      await db()('payment').where({ id: sale.system! }).update({ provider_id: 'pp_stripe_stripe' })
      await parks(sale, item, { reason: 'money_unconfirmed', message: text((await row(item.id)).id, item,
        "This sale was paid through pp_stripe_stripe, which the till can't refund.") }, unconfirmed)
    })

    it('W10 parks while the till has no stock location, and resume finishes it once the location is back', async () => {
      const sale = await webSale(), other = await getContainer().resolve(Modules.SALES_CHANNEL).createSalesChannels({ name: 'Another channel' })
      await db()('order').where({ id: sale.orderId }).update({ sales_channel_id: other.id })
      const item = await interrupted(sale)
      const { id: location } = await db()('stock_location').where({ name: 'Berlin' }).first('id')
      const { default_sales_channel_id: channel } = await db()('store').first('default_sales_channel_id')
      await admin(`/admin/stock-locations/${location}/sales-channels`, { remove: [channel] })
      await parks(sale, item, { message: text((await row(item.id)).id, item, "This order was taken on another sales channel and the till's channel has no stock location, so the till can't take its items back.") }, adminCheck)
      await admin(`/admin/stock-locations/${location}/sales-channels`, { add: [channel] })
      await resolve(item.id, 'resume')
      expect(await ledger(item.id)).toMatchObject({ status: 'applied', needs_admin_reason: null })
      const { refunds, returns } = await effects(sale)
      expect(refunds).toEqual([[(await row(item.id)).medusa_refund_id, 4]])
      expect(returns).toEqual([{ id: (await row(item.id)).return_id, status: 'received' }])
      expect((await send(item)).results).toMatchObject([{ status: 'duplicate' }])
      expect((await effects(sale)).refunds).toEqual(refunds)
    })

    it('W11 leaves a run that is still going alone, and its result stands', async () => {
      const sale = await webSale(), item = refund(sale), real = steps().moneyStep
      let during: unknown, before: unknown, after: unknown
      jest.spyOn(steps(), 'moneyStep').mockImplementationOnce(async (...args) => {
        await setOrder(sale, 'canceled')
        await age(item)
        before = await everything(sale)
        during = await reply(item, await login(true))
        after = await everything(sale)
        return real(...args)
      })
      const { results: [done] } = await send(item)
      expect(during).toEqual(inProgress(item))
      expect(after).toEqual(before)
      expect(done).toMatchObject({ id: item.id, status: 'applied' })
      expect(await row(item.id)).toMatchObject({ status: 'applied' })
      expect((await send(item)).results).toEqual([{ ...done, status: 'duplicate' }])
      expect((await effects(sale)).refunds).toEqual([[expect.any(String), 4]])
    })

    it('W12 two resends at the same moment park it once', async () => {
      const sale = await webSale(), item = await interrupted(sale), headers = [await login(true), await login(true)]
      await setOrder(sale, 'canceled')
      const before = await effects(sale), log = jest.spyOn(getContainer().resolve(ContainerRegistrationKeys.LOGGER), 'error')
      const answers = await Promise.all(headers.map(header => reply(item, header)))
      for (const answer of answers) expect([inProgress(item), { status: 409, data: { code: 'needs_admin', id: item.id, ...adminCheck } }]).toContainEqual(answer)
      expect(log.mock.calls.filter(([line]) => String(line).startsWith('tally order.refund needs admin:'))).toHaveLength(1)
      const { id, status } = await row(item.id)
      expect(status).toBe('needs_admin')
      expect(await ledger(item.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { message: text(id, item, CANCELED) } })
      expect(await effects(sale)).toEqual(before)
    })

    it('W13 records a park that never reached the ledger', async () => {
      const sale = await webSale(), item = await waiting(await interrupted(sale), 'needs_admin')
      await setOrder(sale, 'canceled')
      await parks(sale, item, { step: 'park', reason: 'park_unrecorded',
        message: "This refund was parked, but the park did not reach the ledger. Check the order's Medusa refunds, then use tally-ledger-resolve resume or apply." },
      { reason: 'park_unrecorded', message: 'The store could not finish recording this refund. A manager must check it in the store admin.' })
    })

    async function stays(sale: Sale, item: Item, status: string) {
      const before = await effects(sale)
      expect(await reply(item, await login(true))).toEqual(inProgress(item))
      expect((await row(item.id)).status).toBe(status)
      expect(await ledger(item.id)).toMatchObject({ status: 'in_progress', needs_admin_reason: null, result: null })
      expect(await effects(sale)).toEqual(before)
    }

    it('W14 never parks a refund that is applied, also when it was applied a moment ago', async () => {
      const sale = await webSale(), done = refund(sale), item = refund(sale)
      expect((await send(done)).results).toMatchObject([{ status: 'applied' }])
      await waiting(done, 'applied')
      await interrupted(sale, item)
      await setOrder(sale, 'canceled')
      await stays(sale, done, 'applied')
      const real = ledgerService().takeOverStaleClaim.bind(ledgerService())
      jest.spyOn(ledgerService(), 'takeOverStaleClaim').mockImplementationOnce(async id => {
        await db()('tally_refund').where({ command_id: item.id }).update({ status: 'applied' })
        return real(id)
      })
      await stays(sale, item, 'applied')
    })

    it('W15 finishes the refund once when the order can be refunded, also when that changed a moment ago', async () => {
      const sale = await webSale(), item = await interrupted(sale)
      await setOrder(sale, 'canceled')
      const real = ledgerService().takeOverStaleClaim.bind(ledgerService())
      jest.spyOn(ledgerService(), 'takeOverStaleClaim').mockImplementationOnce(async id => {
        await setOrder(sale, 'pending')
        return real(id)
      })
      await stays(sale, item, 'in_progress')
      await age(item)
      expect((await send(item)).results).toMatchObject([{ id: item.id, status: 'applied' }])
      expect((await send(item)).results).toMatchObject([{ id: item.id, status: 'duplicate' }])
      expect((await effects(sale)).refunds).toEqual([[(await row(item.id)).medusa_refund_id, 4]])
    })

    it('W16 rejects a refund that never began', async () => {
      const sale = await webSale(), item = refund(sale)
      await setOrder(sale, 'canceled')
      const before = await effects(sale)
      expect((await send(item)).results).toEqual([{ id: item.id, status: 'rejected', released: true,
        error: { code: 'order_state', message: CANCELED, data: { state: 'canceled' } } }])
      expect(await row(item.id)).toBeUndefined()
      expect(await effects(sale)).toEqual(before)
    })

    it('W17 leaves the refund of another command as it is', async () => {
      const sale = await webSale(), item = await interrupted(sale), copy = { ...item, id: randomUUID() }
      await setOrder(sale, 'canceled')
      const before = await everything(sale)
      expect(await reply(copy, await login(true))).toEqual(inProgress(copy))
      expect(await ledger(copy.id)).toBeUndefined()
      expect(await everything(sale)).toEqual(before)
      await db()('tally_refund').where({ command_id: item.id }).update({ status: 'applied' })
      expect((await send(copy)).results).toMatchObject([{ id: copy.id, status: 'rejected', error: { code: 'invalid_payload' } }])
    })

    it('W18 writes the missing command first and parks it after the lease', async () => {
      const sale = await webSale(), item = await interrupted(sale)
      await setOrder(sale, 'canceled')
      await db()('tally_command').where({ id: item.id }).delete()
      await stays(sale, item, 'in_progress')
      await stays(sale, item, 'in_progress')
      await age(item)
      await parkCanceled(sale, item)
    })

    it('W19 neither resume nor end settles a refund whose goods were received before the order was cancelled', async () => {
      const sale = await webSale(), item = refund(sale)
      const fail = jest.spyOn(steps(), 'receiveStep').mockRejectedValueOnce(new Error('interrupted'))
      expect(await send(item)).toMatchObject({ code: 'needs_admin' })
      fail.mockRestore()
      await resolve(item.id, 'receive')
      expect(await row(item.id)).toMatchObject({ received_at: expect.any(Date), money_started_at: null, medusa_refund_id: null })
      await waiting(item)
      await cancelInMedusa(sale)
      await parkCanceled(sale, item)
      const before = await effects(sale), { id } = await row(item.id)
      expect(before.refunds).toEqual([[expect.any(String), 12]])
      const unmoved = async () => {
        expect(await effects(sale)).toEqual(before)
        expect(await row(item.id)).toMatchObject({ status: 'needs_admin', received_at: expect.any(Date), money_started_at: null, medusa_refund_id: null })
      }
      await resolve(item.id, 'resume')
      expect(await ledger(item.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { step: 'refund', reason: 'refund_unrecorded',
        message: `refund_unrecorded: payment ${sale.system} shows 1200 refunded, tally_refund records 0` } })
      await unmoved()
      await expect(resolve(item.id, 'end', 'Sam', 'order cancelled')).rejects.toThrow(`Refund ${id} can't be ended: its goods are already recorded.`)
      await unmoved()
    })
  },
})
