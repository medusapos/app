import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { ContainerRegistrationKeys, FeatureFlag } from '@medusajs/framework/utils'
import { refundPaymentWorkflow } from '@medusajs/medusa/core-flows'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import { fakeStripe } from '../fake-stripe'
import { moneyNotSentHarness } from './money-not-sent-harness'

jest.setTimeout(240000)
FeatureFlag.setFlag('rbac', true)

medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app'), env: { MEDUSA_FF_RBAC: 'true' },
  testSuite: ({ api, getContainer }) => {
    const { db, send, result, row, ledger, resolve, baseline, applyStripe, sell, refund, goodwill, medusa, stripe, snapshot, age,
      adminRefund, dashboard, never, loseThis } = moneyNotSentHarness({ api, getContainer })
    type Sale = Awaited<ReturnType<typeof sell>>
    const now = new Date('2026-12-20T14:00:00.000Z')
    function remove(commandId: string, medusaRefundId: string, who = 'Pat Lee', reason = 'wrong baseline') {
      const { unbaselineOrderRefund } = require('../../.medusa/server/src/workflows/tally-order-refund/unbaseline') as typeof import('../../src/workflows/tally-order-refund/unbaseline')
      return unbaselineOrderRefund(getContainer(), { commandId, medusaRefundId, who, reason, now })
    }
    async function refused(sale: Sale, run: () => Promise<unknown>, message: string) {
      const before = await snapshot(sale), calls = fakeStripe.counters.refunds
      const attempt = run()
      await expect(attempt).rejects.toThrow(message)
      await expect(attempt).rejects.toThrow(/; nothing written$/)
      expect(await snapshot(sale)).toEqual(before)
      expect(fakeStripe.counters.refunds).toBe(calls)
    }
    async function settled(sale: Sale, id: string, cardMinor = 0, count = 1) {
      expect(await ledger(id)).toMatchObject({ status: 'applied' })
      expect(await row(id)).toMatchObject({ status: 'applied' })
      const paid = stripe(sale), live = await medusa(sale)
      expect(paid).toHaveLength(cardMinor ? 1 : 0)
      expect(paid.reduce((sum, re) => sum + re.amount, 0)).toBe(cardMinor)
      expect(live).toHaveLength(count)
      expect(live.reduce((sum, re) => sum + Math.round(Number(re.amount) * 100), 0)).toBe(400)
    }
    async function cashBaseline(sale: Sale, minor: number) {
      await refundPaymentWorkflow(getContainer()).run({ input: { payment_id: sale.system!, amount: minor / 100, note: 'by hand' } })
      const [{ id }] = await medusa(sale)
      await baseline(sale.orderId, id, 'hand-made')
      return id as string
    }
    async function cash() {
      const sale = await sell(3, 400, 0), { id } = await never(sale)
      return { sale, id, refundId: await cashBaseline(sale, 400) }
    }
    async function stripeBaseline(two = false) {
      const sale = await sell(), other = two ? await never(sale) : null
      const { id } = await loseThis(sale, goodwill(sale, 400, 'original_method')), [re] = stripe(sale)
      expect(fakeStripe.refundKey(re.id)).toMatch(/^ref_/)
      // Reproduce a 0.7.0 apply-stripe entry by hiding the parked rows during apply-stripe.
      const parked = db()('tally_refund').where({ order_id: sale.orderId })
      expect(await parked.clone().update({ status: 'applied' })).toBe(two ? 2 : 1)
      const { refundId } = await applyStripe(re.id)
      await parked.update({ status: 'needs_admin' })
      return { sale, id, refundId, re, other }
    }
    async function partial(id: string, refundId: string, paymentId: string) {
      await expect(resolve(id, 'apply', refundId)).rejects.toThrow(new Error(
        `Recorded ${refundId} on payment ${paymentId}; run tally-ledger-resolve resume to finish the rest`))
      expect(await row(id)).toMatchObject({ status: 'needs_admin', medusa_refunds: expect.arrayContaining([expect.objectContaining({ paymentId, refundId })]) })
    }

    it('C1 removes a hand-made cash baseline and applies the one Medusa refund', async () => {
      const info = jest.spyOn(getContainer().resolve(ContainerRegistrationKeys.LOGGER), 'info')
      const { sale, id, refundId } = await cash()
      expect(info).toHaveBeenCalledWith(`tally-refunds.js unbaseline ${id} ${refundId} <who> <reason words...>`)
      expect(await remove(id, refundId)).toEqual({ orderId: sale.orderId, refundId })
      expect((await snapshot(sale)).metadata.tally_refund_baselines).toEqual([])
      await resolve(id, 'apply', refundId)
      await settled(sale, id)
    })

    it('C2 removes the till card baseline but refuses money-not-sent until apply', async () => {
      const sale = await sell(), item = refund(sale), { id } = item
      const workflow = require('../../.medusa/server/src/workflows/tally-order-refund/workflow') as typeof import('../../src/workflows/tally-order-refund/workflow')
      const original = workflow.moneyStep
      jest.spyOn(workflow, 'moneyStep').mockImplementationOnce(async (...args) => {
        await original(...args)
        throw new Error('interrupted before recording the refund id')
      })
      expect(await send(item)).toMatchObject({ code: 'needs_admin', reason: 'money_unconfirmed' })
      const [{ id: refundId }] = await medusa(sale)
      await baseline(sale.orderId, refundId, 'hand-made')
      await remove(id, refundId)
      await refused(sale, () => resolve(id, 'resume', 'money-not-sent'), 'Medusa shows a refund this row has not recorded')
      await resolve(id, 'apply', refundId)
      await settled(sale, id, 400)
    })

    it('C4 applies a ref_ Stripe baseline without a second credit line, transaction or refund', async () => {
      const { sale, id, refundId, re } = await stripeBaseline()
      const credits = () => db()('order_credit_line').where({ order_id: sale.orderId }).orderBy('id')
      const before = await snapshot(sale), lines = await credits()
      expect(lines).toHaveLength(1)
      expect(before.metadata.tally_refund_baselines[0].stripeRefundId).toBe(re.id)
      await remove(id, refundId)
      await resolve(id, 'apply', refundId)
      expect(await credits()).toEqual(lines)
      expect(await snapshot(sale)).toMatchObject({ transactions: before.transactions, refunds: before.refunds, stripe: before.stripe })
      await settled(sale, id, 400)
    })

    it('C5 U8 keeps a separate Dashboard refund baseline', async () => {
      const sale = await sell(), { id } = await loseThis(sale), { refundId } = await dashboard(sale, 400)
      await refused(sale, () => remove(id, refundId), 'separate Dashboard refund')
    })

    it('C6 U8 keeps a Stripe baseline with an unreadable event key', async () => {
      const { sale, id, refundId, re } = await stripeBaseline()
      fakeStripe.setRefundEvent(re.id, 'keyless')
      await refused(sale, () => remove(id, refundId), 'needs a manual correction; see the operator docs')
    })

    it('C7 applies the baselined card part then resumes the cash part once', async () => {
      const sale = await sell(3, 400, 150), { id } = await never(sale), refundId = await adminRefund(sale, 1.5)
      await baseline(sale.orderId, refundId, 'hand-made')
      await remove(id, refundId)
      await partial(id, refundId, sale.cards[0].id)
      await resolve(id, 'resume')
      await settled(sale, id, 150, 2)
      expect((await medusa(sale)).map(part => [part.payment_id, Number(part.amount)])).toEqual([[sale.cards[0].id, 1.5], [sale.system, 2.5]])
    })

    it('C8 logs the other parked cash refund and applies only the named command', async () => {
      const sale = await sell(3, 400, 0), other = await never(sale), { id } = await never(sale)
      const refundId = await cashBaseline(sale, 400), before = await row(other.id)
      const info = jest.spyOn(getContainer().resolve(ContainerRegistrationKeys.LOGGER), 'info')
      await remove(id, refundId)
      expect(info).toHaveBeenCalledWith(expect.stringContaining(`Refund ${before.id}, command ${other.id}`))
      await resolve(id, 'apply', refundId)
      expect(await row(other.id)).toEqual(before)
      expect(await ledger(other.id)).toMatchObject({ status: 'needs_admin' })
      await settled(sale, id)
    })

    it('C10 preserves all other entries and metadata and appends the whole removed entry', async () => {
      const { sale, id, refundId } = await cash(), { metadata } = await snapshot(sale)
      const entry = { ...metadata.tally_refund_baselines[0], detail: { source: 'Admin' } }
      const first = { ...entry, refundId: 'ref_first' }, last = { ...entry, refundId: 'ref_last' }
      const prior = { entry: first, commandId: randomUUID(), by: 'Jo', at: entry.at, removalReason: 'earlier' }
      await db()('order').where({ id: sale.orderId }).update({ metadata: { ...metadata, other: [1, 2],
        tally_refund_baselines: [first, entry, last], tally_refund_baselines_removed: [prior] } })
      const before = await snapshot(sale)
      await remove(id, refundId)
      expect(await snapshot(sale)).toEqual({ ...before, metadata: { ...before.metadata, tally_refund_baselines: [first, last],
        tally_refund_baselines_removed: [prior, { entry, commandId: id, by: 'Pat Lee', at: now.toISOString(), removalReason: 'wrong baseline' }] } })
    })

    it('C11 applies a legacy cash refund with no parts', async () => {
      const { sale, id, refundId } = await cash()
      await db()('tally_refund').where({ command_id: id }).update({ medusa_refunds: '[]' })
      await remove(id, refundId)
      await resolve(id, 'apply', refundId)
      await settled(sale, id)
    })

    it('C12 removes in a closed session, moves to an open session and applies', async () => {
      const { sale, id, refundId } = await cash(), next = randomUUID()
      const command = (type: string, payload: Record<string, unknown>) => result({ id: randomUUID(), type, version: 1,
        payload, createdAt: '2026-01-01T18:00:00.000Z', deviceId: 'test-refund', attempt: 1 })
      expect(await command('register.session.transition', { sessionId: sale.sessionId, status: 'closed',
        at: '2026-01-01T18:00:00.000Z', counted: { cash: 1300 } })).toMatchObject({ status: 'applied' })
      await remove(id, refundId)
      expect(await command('register.session.open', { sessionId: next, registerId: sale.registerId,
        openedAt: '2026-01-01T19:00:00.000Z', countedFloatMinor: 100 })).toMatchObject({ status: 'applied' })
      await resolve(id, 'move', next)
      expect(await row(id)).toMatchObject({ session_id: next, status: 'needs_admin' })
      await resolve(id, 'apply', refundId)
      await settled(sale, id)
    })

    it('C13 refuses money-not-sent until cash is applied, then pays the unsent card part once', async () => {
      const sale = await sell(3, 400, 150), { id } = await never(sale), refundId = await cashBaseline(sale, 250)
      await remove(id, refundId)
      expect(stripe(sale)).toEqual([])
      await refused(sale, () => resolve(id, 'resume', 'money-not-sent'), `Medusa refund ${refundId} was recorded after`)
      await partial(id, refundId, sale.system!)
      expect(stripe(sale)).toEqual([])
      await resolve(id, 'resume', 'money-not-sent')
      expect(stripe(sale)).toEqual([expect.objectContaining({ payment_intent: sale.cards[0].pi, amount: 150, status: 'succeeded' })])
      await settled(sale, id, 150, 2)
    })

    it('C14 U8 refuses a ref_ key outside the start window or without a start', async () => {
      const { sale, id, refundId, re } = await stripeBaseline()
      const [part] = (await row(id)).medusa_refunds
      await age(sale, 'stripe', re.id, 61, new Date(part.startedAt))
      await refused(sale, () => remove(id, refundId), 'outside -60 s/+5 min')
      fakeStripe.setRefundCreated(re.id, re.created)
      await db()('tally_refund').where({ command_id: id }).update({ medusa_refunds: JSON.stringify([{ ...part, startedAt: null }]) })
      await refused(sale, () => remove(id, refundId), 'has not started')
    })

    it('C15 U8 refuses a ref_ refund in two parked parts’ windows', async () => {
      const { sale, id, refundId, other } = await stripeBaseline(true)
      await refused(sale, () => remove(id, refundId), `command ${other!.id} could also have sent`)
    })

    it.each(['command type', 'command status', 'refund status'])('U1 refuses the wrong %s', async field => {
      const { sale, id, refundId } = await cash()
      if (field === 'refund status') await db()('tally_refund').where({ command_id: id }).update({ status: 'in_progress' })
      else await db()('tally_command').where({ id }).update(field === 'command type' ? { type: 'order.create' } : { status: 'in_progress' })
      await refused(sale, () => remove(id, refundId), 'not a parked order.refund')
    })

    it('U2 refuses duplicate baselines', async () => {
      const { sale, id, refundId } = await cash(), { metadata } = await snapshot(sale)
      metadata.tally_refund_baselines.push(metadata.tally_refund_baselines[0])
      await db()('order').where({ id: sale.orderId }).update({ metadata })
      await refused(sale, () => remove(id, refundId), 'Multiple baselines')
    })

    it('U2 refuses to remove the same entry twice', async () => {
      const { sale, id, refundId } = await cash()
      await remove(id, refundId)
      await refused(sale, () => remove(id, refundId), 'No baseline')
    })

    it('U3 refuses a deleted Medusa refund', async () => {
      const { sale, id, refundId } = await cash()
      await db()('refund').where({ id: refundId }).update({ deleted_at: db().fn.now() })
      await refused(sale, () => remove(id, refundId), 'No live refund')
    })

    it.each([{ totalMinor: 399 }, { paymentId: 'other' }, { refundId: 'ref_other' }])('U4 refuses a part with %j', async change => {
      const { sale, id, refundId } = await cash(), [part] = (await row(id)).medusa_refunds
      await db()('tally_refund').where({ command_id: id }).update({ medusa_refunds: JSON.stringify([{ ...part, ...change }]) })
      await refused(sale, () => remove(id, refundId), 'no matching unrecorded part')
    })

    it('U4 locks the order against metadata changes during the Stripe lookup', async () => {
      const { sale, id, refundId } = await stripeBaseline(), { metadata } = await snapshot(sale)
      const [entry] = metadata.tally_refund_baselines, first = { ...entry, refundId: 'ref_first' }
      await db()('order').where({ id: sale.orderId }).update({ metadata: { ...metadata, tally_refund_baselines: [first, entry] } })
      const before = await snapshot(sale)
      const events = require('../../.medusa/server/src/modules/tally-terminal/refund-event') as typeof import('../../src/modules/tally-terminal/refund-event')
      const original = events.refundIdempotencyKey
      const lookup = jest.spyOn(events, 'refundIdempotencyKey').mockImplementationOnce(async (...args) => {
        await expect(db().transaction(async trx => {
          await trx.raw("set local lock_timeout = '500ms'")
          await trx('order').where({ id: sale.orderId }).update({ metadata: { ...metadata, tally_refund_baselines: [entry, first] } })
        })).rejects.toMatchObject({ code: '55P03', message: expect.stringContaining('lock timeout') })
        return original(...args)
      })
      await remove(id, refundId)
      expect(lookup).toHaveBeenCalledTimes(1)
      expect(await snapshot(sale)).toEqual({ ...before, metadata: { ...before.metadata, tally_refund_baselines: [first],
        tally_refund_baselines_removed: [{ entry, commandId: id, by: 'Pat Lee', at: now.toISOString(), removalReason: 'wrong baseline' }] } })
    })

    it('U5 refuses money already recorded by another till refund', async () => {
      const sale = await sell(3, 400, 0), other = await never(sale), { id } = await never(sale)
      const refundId = await cashBaseline(sale, 400), [part] = (await row(other.id)).medusa_refunds
      await db()('tally_refund').where({ command_id: other.id }).update({ medusa_refunds: JSON.stringify([{ ...part, refundId }]) })
      await refused(sale, () => remove(id, refundId), 'Already recorded by refund')
    })

    it('U6 refuses before the returned lines have been received', async () => {
      const { sale, id, refundId } = await cash()
      await db()('tally_refund').where({ command_id: id }).update({ received_at: null })
      await refused(sale, () => remove(id, refundId),
        `Refund ${(await row(id)).id} has not been received. If Medusa refund ${refundId} paid for it, run tally-ledger-resolve ${id} resume to receive the goods and park again without paying, or return <returnId> same if its goods were returned in Medusa Admin. Then run this command again`)
    })

    it('U7 refuses a hand-made refund 61 seconds older than the row', async () => {
      const { sale, id, refundId } = await cash()
      await age(sale, 'refund', refundId, 61, (await row(id)).created_at)
      await refused(sale, () => remove(id, refundId), 'more than 60 seconds before')
    })

    it('U8 refuses when Stripe no longer shows success', async () => {
      const { sale, id, refundId, re } = await stripeBaseline()
      fakeStripe.setRefundStatus(re.id, 'failed')
      await refused(sale, () => remove(id, refundId), 'needs a manual correction; see the operator docs')
    })

    it('U8 refuses when the Stripe amount differs from the Medusa refund', async () => {
      const { sale, id, refundId, re } = await stripeBaseline()
      const legs = require('../../.medusa/server/src/workflows/tally-order-create/terminal-legs') as typeof import('../../src/workflows/tally-order-create/terminal-legs')
      const client = legs.stripeFor(getContainer())
      jest.spyOn(legs, 'stripeFor').mockReturnValueOnce({ ...client,
        retrieveRefund: async refund => ({ ...await client.retrieveRefund(refund), amount: re.amount + 1 }) })
      await refused(sale, () => remove(id, refundId), `Stripe refund ${re.id} needs a manual correction; see the operator docs`)
    })

    it('U9 gives the apply-stripe command for a pending credit line', async () => {
      const { sale, id, refundId, re } = await stripeBaseline()
      const { metadata } = await db()('refund').where({ id: refundId }).first('metadata')
      metadata.tally_credit_line.status = 'pending'
      await db()('refund').where({ id: refundId }).update({ metadata })
      await refused(sale, () => remove(id, refundId), `run tally-refunds apply-stripe ${re.id} to finish it`)
    })

    it('U10 checks the operator name and reason first', async () => {
      const { sale, id, refundId } = await cash()
      for (const who of [' ', 'x'.repeat(65), 'Pat\n', 'P\u2028at', 'P\u2029at']) {
        await refused(sale, () => remove(id, refundId, who), 'Give your name')
      }
      await refused(sale, () => remove(id, refundId, 'Pat', '  '), 'Give a reason')
    })

    it('U1 refuses while another transaction holds the order refund lock', async () => {
      const { sale, id, refundId } = await cash()
      await db().transaction(async trx => {
        await trx.raw("select pg_advisory_xact_lock(hashtext('tally_refund'), hashtext(?))", [sale.orderId])
        await refused(sale, () => remove(id, refundId), `Order ${sale.orderId} is busy`)
      })
    })
  },
})
