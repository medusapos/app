import path from 'node:path'
import { FeatureFlag } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import { TALLY_LEDGER_MODULE } from '../../src/modules/tally-ledger'
import type TallyLedgerModuleService from '../../src/modules/tally-ledger/service'
import { fakeStripe } from '../fake-stripe'
import { moneyNotSentHarness } from './money-not-sent-harness'

jest.setTimeout(240000)
FeatureFlag.setFlag('rbac', true)

medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app'), env: { MEDUSA_FF_RBAC: 'true' },
  testSuite: ({ api, getContainer }) => {
    const { db, command, open, send, result, row, ledger, resolve, baseline, sell, refund, goodwill, medusa, paidOut, snapshot, age,
      first, adminRefund, dashboard, never, undoFailed } = moneyNotSentHarness({ api, getContainer })
    type Sale = Awaited<ReturnType<typeof sell>>
    type Item = ReturnType<typeof refund>
    const built = '../../.medusa/server/src'
    const checks = () => require(`${built}/modules/tally-terminal/refund-check`) as typeof import('../../src/modules/tally-terminal/refund-check')
    const steps = () => require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')

    async function check(sale: Sale, b: Item, paid: number, count: number, park?: { step: string; message: string; reason?: string }) {
      const current = await row(b.id), entry = await ledger(b.id), status = park ? 'needs_admin' : 'applied'
      expect(current).toMatchObject({ status, received_at: expect.any(Date) })
      expect(entry.status).toBe(status)
      expect(entry.needs_admin_reason).toStrictEqual(park ? { orderId: sale.orderId, clientRefundId: b.payload.clientRefundId,
        refundId: current.id, ...park } : null)
      expect(await paidOut(sale)).toBe(paid)
      expect(await medusa(sale)).toHaveLength(count)
    }

    async function failedReceive(sale: Sale, b = refund(sale)) {
      jest.spyOn(steps(), 'receiveStep').mockRejectedValueOnce(new Error('receive probe'))
      expect(await send(b)).toMatchObject({ code: 'needs_admin', reason: 'admin_check' })
      expect(await ledger(b.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { step: 'receive', message: 'receive probe' } })
      expect(await row(b.id)).toMatchObject({ status: 'needs_admin', received_at: null, money_started_at: null })
      return b
    }

    async function byHand(sale: Sale) {
      const id = await adminRefund(sale, 4, sale.cards[0]?.id ?? sale.system!)
      await baseline(sale.orderId, id, 'hand-made')
      return id
    }

    async function cashGoodwill(sale: Sale) {
      const cash = goodwill(sale, 400, 'cash')
      expect(await result(cash)).toMatchObject({ status: 'applied', refund: { byMethod: { cash: 400 } } })
      return (await row(cash.id)).medusa_refund_id
    }

    const repayment = (id: string, refundId: string) =>
      `Refund ${id}: Medusa refund ${refundId} was recorded after a refund on this order went unpaid, so the customer may already have this money. Work out what they are still owed. If it is all 400 of this refund, refund it in Medusa Admin and use tally-ledger-resolve apply <medusaRefundId>; if it is less, it needs a manual correction, see the operator docs`
    async function parked(sale: Sale, b: Item, refundId: string, paid = 400) {
      const current = await row(b.id)
      expect(current).toMatchObject({ money_started_at: null, medusa_refunds: [{ startedAt: null, refundId: null }] })
      await check(sale, b, paid, 1, { step: 'refund', message: repayment(current.id, refundId) })
    }

    async function settleHandRefund(sale: Sale) {
      const b = await failedReceive(sale), id = await byHand(sale)
      const receive = jest.spyOn(steps(), 'receiveStep').mockClear()
      await resolve(b.id, 'resume')
      await parked(sale, b, id)
      const { unbaselineOrderRefund } = require(`${built}/workflows/tally-order-refund/unbaseline`) as typeof import('../../src/workflows/tally-order-refund/unbaseline')
      await unbaselineOrderRefund(getContainer(), { commandId: b.id, medusaRefundId: id, who: 'Pat Lee', reason: 'paid by hand' })
      await resolve(b.id, 'apply', id)
      await check(sale, b, 400, 1)
      expect((await row(b.id)).medusa_refund_id).toBe(id)
      expect(receive).toHaveBeenCalledTimes(1)
    }

    it('R1 receives the goods and parks for a baselined card refund, then applies it once', async () => {
      await settleHandRefund(await sell())
    })

    it('R2 parks on both resumes after a partial card repayment', async () => {
      const sale = await sell(), b = await failedReceive(sale), id = await adminRefund(sale, 2)
      await baseline(sale.orderId, id)
      const receive = jest.spyOn(steps(), 'receiveStep').mockClear()
      for (let attempt = 0; attempt < 2; attempt++) {
        await resolve(b.id, 'resume')
        await parked(sale, b, id, 200)
      }
      expect(receive).toHaveBeenCalledTimes(1)
    })

    it('R3 receives the goods and parks for a baselined cash refund, then applies it once', async () => {
      await settleHandRefund(await sell(3, 400, 0))
    })

    it('R4 parks a cash return after a till goodwill refund', async () => {
      const sale = await sell(3, 400, 0), b = await failedReceive(sale), id = await cashGoodwill(sale)
      await resolve(b.id, 'resume')
      await parked(sale, b, id)
    })

    it('R5 refuses money-not-sent without writing after an Admin or till cash repayment', async () => {
      for (const repay of [byHand, cashGoodwill]) {
        const sale = await sell(3, 400, 0), b = await never(sale), id = await repay(sale)
        const before = await snapshot(sale), current = await row(b.id)
        await expect(resolve(b.id, 'resume', 'money-not-sent')).rejects.toThrow(new Error(`${repayment(current.id, id)}; nothing written`))
        expect(await snapshot(sale)).toEqual(before)
        await check(sale, b, 400, 1, { step: 'refund', reason: 'money_unconfirmed', message: expect.stringContaining('card refund interrupted') })
      }
    })

    it('R6 pays cash once on money-not-sent when nothing else was refunded', async () => {
      const sale = await sell(3, 400, 0), b = await never(sale)
      await resolve(b.id, 'resume', 'money-not-sent')
      await check(sale, b, 400, 1)
    })

    it('R7 parks after an earlier card refund failed and apply-stripe recorded a Dashboard repayment', async () => {
      const original = await sell(), { a, re } = await first(original), recorded = await row(a.id)
      fakeStripe.setRefundStatus(re, 'failed')
      await age(original, 'stripe', re, 300)
      await age(original, 'refund', recorded.medusa_refund_id, 300)
      await age(original, 'tally_refund', recorded.id, 300)
      const sale = await undoFailed(original, a.id), b = await failedReceive(sale)
      const { refundId } = await dashboard(sale, 200)
      await resolve(b.id, 'resume')
      await parked(sale, b, refundId, 200)
    })

    it('R8 skips the check on a first run and pays card, cash and split returns once on resume', async () => {
      const read = jest.spyOn(checks(), 'stripeRefundStatuses')
      const fresh = await sell(), { a } = await first(fresh)
      await check(fresh, a, 400, 1)
      expect(read).not.toHaveBeenCalled()
      for (const card of [1200, 0, 400]) {
        const sale = await sell(3, 400, card), quantity = card === 400 ? 2 : 1
        const b = await failedReceive(sale, refund(sale, quantity, quantity * 400))
        read.mockClear()
        await resolve(b.id, 'resume')
        expect(read).toHaveBeenCalledTimes(card ? 1 : 0)
        await check(sale, b, quantity * 400, quantity)
        const amounts = (await medusa(sale)).map(part => [part.payment_id, Number(part.amount)])
        if (card) expect(amounts).toContainEqual([sale.cards[0].id, 4])
        if (card !== 1200) expect(amounts).toContainEqual([sale.system, 4])
      }
    })

    async function close(sale: Sale) {
      const counted = sale.cards.length ? { cash: 100, external: 1200 } : { cash: 1300, external: 0 }
      expect(await result(command('register.session.transition', { sessionId: sale.sessionId, status: 'closed',
        at: '2026-01-01T10:00:00.000Z', counted }))).toMatchObject({ status: 'applied' })
    }

    it('R9 receives the goods and parks on move after a baselined card or cash refund', async () => {
      for (const card of [1200, 0]) {
        const sale = await sell(3, 400, card), b = await failedReceive(sale)
        await close(sale)
        const id = await byHand(sale), next = await open()
        await resolve(b.id, 'move', next.sessionId)
        expect((await row(b.id)).session_id).toBe(next.sessionId)
        await parked(sale, b, id)
      }
    })

    it('R10 checks cash again on move after money-not-sent found the session closed', async () => {
      for (const repaid of [false, true]) {
        const sale = await sell(3, 400, 0), b = await never(sale)
        await close(sale)
        await resolve(b.id, 'resume', 'money-not-sent')
        await check(sale, b, 0, 0, { step: 'session', reason: 'session_closed', message: expect.stringContaining('session_closed') })
        expect(await row(b.id)).toMatchObject({ money_started_at: null, medusa_refunds: [{ startedAt: null, refundId: null }] })
        const id = repaid ? await byHand(sale) : null, next = await open()
        await resolve(b.id, 'move', next.sessionId)
        expect((await row(b.id)).session_id).toBe(next.sessionId)
        if (id) await parked(sale, b, id)
        else await check(sale, b, 400, 1)
      }
    })

    async function interruptedClaim(sale: Sale) {
      const b = await failedReceive(sale)
      const service = getContainer().resolve<TallyLedgerModuleService>(TALLY_LEDGER_MODULE)
      jest.spyOn(service, 'assertClaim').mockRejectedValueOnce(new Error('interrupted after claim'))
      await expect(resolve(b.id, 'resume')).rejects.toThrow('interrupted after claim')
      expect(await ledger(b.id)).toMatchObject({ status: 'in_progress', needs_admin_reason: null })
      expect(await row(b.id)).toMatchObject({ status: 'in_progress', received_at: null, money_started_at: null })
      expect(await paidOut(sale)).toBe(0)
      expect(await db()('tally_command').where({ id: b.id }).update({ updated_at: db().raw("now() - interval '1 hour'") })).toBe(1)
      return b
    }

    it('R11 parks the till retry after the claim expired and an Admin refund was baselined', async () => {
      const sale = await sell(), b = await interruptedClaim(sale), id = await byHand(sale)
      expect(await send(b)).toMatchObject({ code: 'needs_admin', reason: 'admin_check' })
      await parked(sale, b, id)
    })

    it('R12 parks the till retry when Stripe cannot be read, then pays once on resume', async () => {
      const sale = await sell(), b = await interruptedClaim(sale), [card] = sale.cards
      fakeStripe.failNext('/v1/refunds', 'network', card.pi)
      expect(await send(b)).toMatchObject({ code: 'needs_admin', reason: 'admin_check' })
      await check(sale, b, 0, 0, { step: 'refund',
        message: `Refund ${(await row(b.id)).id}: Stripe could not be read for payment ${card.id}; it stays parked` })
      await resolve(b.id, 'resume')
      await check(sale, b, 400, 1)
    })

    it('R13 the pay loop catches an Admin refund made during the Stripe read', async () => {
      const sale = await sell(), b = await failedReceive(sale), [card] = sale.cards
      // The pre-claim comparison calls stripeRefundedMinor. Only the locked check calls stripeRefundStatuses.
      const module = checks(), read = module.stripeRefundStatuses
      const spy = jest.spyOn(module, 'stripeRefundStatuses').mockImplementationOnce(async (...args) => {
        const statuses = await read(...args)
        await adminRefund(sale, 4, card.id)
        return statuses
      })
      await resolve(b.id, 'resume')
      expect(spy).toHaveBeenCalledTimes(1)
      await check(sale, b, 400, 1, { step: 'refund', reason: 'refund_unrecorded',
        message: `refund_unrecorded: payment ${card.id} shows 400 refunded, tally_refund records 0` })
    })

    it('R14 an unrecorded Admin refund after the goods were received parks refund_unrecorded, not as a repayment', async () => {
      const sale = await sell(3, 400, 0), b = await failedReceive(sale), id = await byHand(sale)
      await resolve(b.id, 'resume')
      await parked(sale, b, id)
      await adminRefund(sale, 2, sale.system!)
      await resolve(b.id, 'resume')
      expect((await ledger(b.id)).needs_admin_reason).toMatchObject({ step: 'refund', reason: 'refund_unrecorded' })
      expect(await row(b.id)).toMatchObject({ status: 'needs_admin', money_started_at: null })
      expect(await paidOut(sale)).toBe(600)
    })
  },
})
