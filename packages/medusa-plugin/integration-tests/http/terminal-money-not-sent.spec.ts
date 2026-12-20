import { randomUUID } from 'node:crypto'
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
    const { db, command, open, send, result, row, ledger, resolve, baseline, sell, refund, goodwill, medusa, stripe, paidOut, snapshot, age,
      first, adminRefund, dashboard, never, loseThis, undoFailed } = moneyNotSentHarness({ api, getContainer })
    type Sale = Awaited<ReturnType<typeof sell>>
    type Item = ReturnType<typeof refund>

    async function failFirst(sale: Sale) {
      const { a, re } = await first(sale)
      fakeStripe.setRefundStatus(re, 'failed')
      const recorded = await row(a.id)
      await age(sale, 'stripe', re, 300)
      await age(sale, 'refund', recorded.medusa_refund_id, 300)
      await age(sale, 'tally_refund', recorded.id, 300)
      return a
    }
    const recordedAfter = (id: string) => `Medusa refund ${id} was recorded after a refund on this order went unpaid`
    async function refused(sale: Sale, b: Item, owed: number, reasons: string[], stripeCheck = false) {
      const before = await snapshot(sale), paid = await paidOut(sale), parked = await row(b.id)
      const messages = reasons.map(reason => stripeCheck ? `Refund ${parked.id}: ${reason}; it stays parked; nothing written` :
        `Refund ${parked.id}: ${reason}, so the customer may already have this money. Work out what they are still owed. If it is all 400 of this refund, refund it in Medusa Admin and use tally-ledger-resolve apply <medusaRefundId>; if it is less, it needs a manual correction, see the operator docs; nothing written`)
      const error = await resolve(b.id, 'resume', 'money-not-sent').catch((err: Error) => err)
      expect(error).toBeInstanceOf(Error)
      expect(messages).toContain(error.message)
      expect(await snapshot(sale)).toEqual(before)
      expect(await paidOut(sale)).toBe(paid)
      expect(paid).toBeLessThanOrEqual(owed)
    }
    async function pays(sale: Sale, b: Item, owed: number, unpaid = 400, card = sale.cards[0]) {
      const before = stripe(sale)
      await resolve(b.id, 'resume', 'money-not-sent')
      expect(stripe(sale)).toEqual([...before, expect.objectContaining({ payment_intent: card.pi, amount: unpaid, status: 'succeeded' })])
      expect(await ledger(b.id)).toMatchObject({ status: 'applied' })
      expect(await paidOut(sale)).toBe(owed)
    }
    async function parts(sale: Sale, amounts: number[]) {
      const reasons: string[] = []
      for (const minor of amounts) reasons.push(recordedAfter((await dashboard(sale, minor)).refundId))
      return reasons
    }

    it('N1 refuses two Dashboard repayments of 200 after A failed and B was lost', async () => {
      const sale = await sell()
      await failFirst(sale)
      const b = await loseThis(sale)
      await refused(sale, b, 800, await parts(sale, [200, 200]))
    })

    it('N2 refuses a 400 Dashboard repayment using a Medusa-style key after A failed and B was lost', async () => {
      const sale = await sell()
      await failFirst(sale)
      const b = await loseThis(sale), parked = db()('tally_refund').where({ command_id: b.id })
      // As in S50, reproduce a 0.7.0 baseline that today's apply-stripe would refuse.
      expect(await parked.clone().update({ status: 'applied' })).toBe(1)
      const { refundId, re } = await dashboard(sale, 400, `ref_${randomUUID()}`)
      expect(await parked.clone().update({ status: 'needs_admin' })).toBe(1)
      expect(fakeStripe.refundKey(re)).toMatch(/^ref_/)
      await refused(sale, b, 800, [recordedAfter(refundId)])
    })

    it.each([{ amounts: [100, 100, 200] }, { amounts: [100, 300] }])('N3 refuses Dashboard repayments of $amounts', async ({ amounts }) => {
      const sale = await sell()
      await failFirst(sale)
      const b = await loseThis(sale)
      await refused(sale, b, 800, await parts(sale, amounts))
    })

    it.each([{ amounts: [400] }, { amounts: [200, 200] }])('N4 refuses hand-made Admin repayments of $amounts', async ({ amounts }) => {
      const sale = await sell()
      await failFirst(sale)
      const b = await loseThis(sale), reasons: string[] = []
      for (const minor of amounts) {
        const id = await adminRefund(sale, minor / 100)
        await baseline(sale.orderId, id, 'hand-made')
        reasons.push(recordedAfter(id))
      }
      await refused(sale, b, 800, reasons)
    })

    it('N5 refuses a replacement recorded after A failed but before B was made', async () => {
      const sale = await sell()
      await failFirst(sale)
      const b = await loseThis(sale), reasons: string[] = []
      // Set the replacement between A and B, beyond the allowance around B alone.
      for (const minor of [200, 200]) {
        const { re, refundId } = await dashboard(sale, minor)
        await age(sale, 'refund', refundId, 120)
        await age(sale, 'stripe', re, 120)
        reasons.push(recordedAfter(refundId))
      }
      await refused(sale, b, 800, reasons)
    })

    it('N6 refuses after cash goodwill repaid A and B was lost', async () => {
      const sale = await sell(3, 400, 800)
      await failFirst(sale)
      const cash = goodwill(sale, 400, 'cash')
      expect(await result(cash)).toMatchObject({ status: 'applied', refund: { byMethod: { cash: 400 } } })
      const b = await loseThis(sale)
      await refused(sale, b, 800, [recordedAfter((await row(cash.id)).medusa_refund_id)])
    })

    it('N7 refuses when the lost goodwill card refund B could itself repay A', async () => {
      const sale = await sell()
      await failFirst(sale)
      const b = await loseThis(sale, goodwill(sale, 400, 'original_method'))
      await refused(sale, b, 400, ['a card refund on this order failed and this refund is not a plain goods return'])
    })

    it('N8 refuses an unsent B repaid by one Dashboard refund of 400', async () => {
      const sale = await sell(), b = await never(sale), [card] = sale.cards
      fakeStripe.addDashboardRefund(card.pi, 400)
      await refused(sale, b, 400, [`Stripe shows 400 refunded on payment ${card.id}, Medusa 0; check both in Medusa Admin and the Stripe dashboard`], true)
    })
    it.each([{ amounts: [200, 200] }, { amounts: [200] }])('N8 refuses an unsent B repaid by $amounts from the Dashboard', async ({ amounts }) => {
      const sale = await sell(), b = await never(sale)
      await refused(sale, b, 400, await parts(sale, amounts))
    })

    it('N9 pays an unsent B once with no other refunds', async () => {
      const sale = await sell()
      await pays(sale, await never(sale), 400)
    })

    it('N10 pays once after a separate Dashboard refund more than a minute before B', async () => {
      const sale = await sell(), { re, refundId } = await dashboard(sale, 200)
      await age(sale, 'stripe', re, 120)
      await age(sale, 'refund', refundId, 120)
      await pays(sale, await never(sale), 600)
    })

    it('N11 refuses a separate Dashboard refund after B parked', async () => {
      const sale = await sell(), b = await never(sale)
      await refused(sale, b, 600, await parts(sale, [200]))
    })

    it('N12 pays B once after another unit was returned', async () => {
      const sale = await sell(), b = await never(sale)
      expect(await result(refund(sale))).toMatchObject({ status: 'applied' })
      await pays(sale, b, 800)
    })

    it('N13 refuses a subsequent goods return with a 100 adjustment', async () => {
      const sale = await sell(), b = await never(sale), adjusted = refund(sale, 1, 500, 'original_method', 100)
      expect(await result(adjusted)).toMatchObject({ status: 'applied' })
      await refused(sale, b, 900, [recordedAfter((await row(adjusted.id)).medusa_refund_id)])
    })

    it('N14 refuses a Dashboard repayment on card 2 even though B uses only card 1', async () => {
      // Card 2 was taken first. Undo A in Medusa so the Dashboard repayment balances that card.
      const original = await sell(3, 400, 400, 800), [card2, card1] = original.cards
      const a = await failFirst(original), sale = await undoFailed(original, a.id)
      const replacement = await dashboard(sale, 400)
      expect(replacement.paymentId).toBe(card2.id)
      await age(sale, 'refund', replacement.refundId, 120)
      await age(sale, 'stripe', replacement.re, 120)
      const b = await never(sale)
      expect((await row(b.id)).medusa_refunds).toMatchObject([{ paymentId: card1.id, refundId: null }])
      await refused(sale, b, 800, [recordedAfter(replacement.refundId)])
    })

    it('N15 refuses a mismatch on card 2 even though B uses only card 1', async () => {
      const sale = await sell(3, 400, 400, 800), [card2, card1] = sale.cards
      await failFirst(sale)
      const b = await never(sale)
      expect((await row(b.id)).medusa_refunds).toMatchObject([{ paymentId: card1.id, refundId: null }])
      await refused(sale, b, 800, [`Stripe shows 0 refunded on payment ${card2.id}, Medusa 400; check both in Medusa Admin and the Stripe dashboard`], true)
    })

    it('N16 refuses when Stripe is unreadable for the card B does not use', async () => {
      const sale = await sell(3, 400, 800, 400), b = await never(sale), [card1, card2] = sale.cards
      expect((await row(b.id)).medusa_refunds).toMatchObject([{ paymentId: card1.id, refundId: null }])
      fakeStripe.failNext('/v1/refunds', 'network', card2.pi)
      await refused(sale, b, 400, [`Stripe could not be read for payment ${card2.id}`], true)
    })

    it('N17 refuses a repayment between B’s original row and its latest money start', async () => {
      const sale = await sell(), b = await never(sale), parked = await row(b.id)
      const { refundId, re } = await dashboard(sale, 200)
      const start = new Date(parked.medusa_refunds[0].startedAt)
      await age(sale, 'tally_refund', parked.id, 240, start)
      await age(sale, 'refund', refundId, 120, start)
      await age(sale, 'stripe', re, 120, start)
      await refused(sale, b, 400, [recordedAfter(refundId)])
    })

    it.each([59, 61])('N18 Dashboard refund %i seconds before B', async seconds => {
      const sale = await sell(), { refundId, re } = await dashboard(sale, 200)
      const b = await never(sale), opened = (await row(b.id)).created_at
      await age(sale, 'refund', refundId, seconds, opened)
      await age(sale, 'stripe', re, seconds, opened)
      if (seconds === 59) await refused(sale, b, 600, [recordedAfter(refundId)])
      else await pays(sale, b, 600)
    })

    it('N19 pays 1200 for 800 owed when a plain return of another unit disguised the repayment', async () => {
      const sale = await sell()
      await failFirst(sale)
      expect(await result(refund(sale))).toMatchObject({ status: 'applied' })
      const b = await loseThis(sale)
      expect(await paidOut(sale)).toBe(800)
      // The extra goods return makes the books say 1200 is owed. Nothing recorded can tell the difference.
      await pays(sale, b, 1200)
    })

    it('N20 pays only the unsent part on card 2 once card 1 is recorded', async () => {
      const sale = await sell(3, 400, 200, 1000), b = await never(sale, true), [card1, card2] = sale.cards
      expect((await row(b.id)).medusa_refunds).toMatchObject([
        { paymentId: card1.id, totalMinor: 200, refundId: expect.any(String) },
        { paymentId: card2.id, totalMinor: 200, refundId: null, startedAt: expect.any(String) },
      ])
      await pays(sale, b, 400, 200, card2)
    })

    it('N21 refuses an unsent cash return repaid by card goodwill', async () => {
      const sale = await sell(3, 400, 400), b = await never(sale, false, refund(sale, 1, 400, 'cash'))
      expect((await row(b.id)).medusa_refunds).toMatchObject([{ paymentId: sale.system, refundId: null }])
      const card = goodwill(sale, 400, 'original_method')
      expect(await result(card)).toMatchObject({ status: 'applied', refund: { byMethod: { external: 400 } } })
      await refused(sale, b, 400, [recordedAfter((await row(card.id)).medusa_refund_id)])
    })

    it('N22 refuses a cash remainder repaid by a hand-made Admin cash refund', async () => {
      const sale = await sell(3, 400, 400), b = await never(sale, true, refund(sale, 2, 800))
      expect((await row(b.id)).medusa_refunds).toMatchObject([
        { paymentId: sale.cards[0].id, totalMinor: 400, refundId: expect.any(String) },
        { paymentId: sale.system, totalMinor: 400, refundId: null, startedAt: expect.any(String) },
      ])
      const id = await adminRefund(sale, 4, sale.system!)
      await baseline(sale.orderId, id, 'hand-made')
      await refused(sale, b, 800, [recordedAfter(id)])
    })

    it('N23 pays an unsent cash return once without refunding the card', async () => {
      const sale = await sell(3, 400, 400), b = await never(sale, false, refund(sale, 1, 400, 'cash'))
      await resolve(b.id, 'resume', 'money-not-sent')
      expect(await ledger(b.id)).toMatchObject({ status: 'applied' })
      expect(await medusa(sale)).toMatchObject([{ payment_id: sale.system }])
      expect(stripe(sale)).toEqual([])
      expect(await paidOut(sale)).toBe(400)
    })

    it('N24 refuses an unsent cash return until Stripe can be read, then pays once', async () => {
      const sale = await sell(3, 400, 400), b = await never(sale, false, refund(sale, 1, 400, 'cash')), [card] = sale.cards
      fakeStripe.failNext('/v1/refunds', 'network', card.pi)
      await refused(sale, b, 400, [`Stripe could not be read for payment ${card.id}`], true)
      await resolve(b.id, 'resume', 'money-not-sent')
      expect(await ledger(b.id)).toMatchObject({ status: 'applied' })
      expect(await medusa(sale)).toMatchObject([{ payment_id: sale.system }])
      expect(stripe(sale)).toEqual([])
      expect(await paidOut(sale)).toBe(400)
    })

    it('N25 holds the order lock from the Stripe check through payment', async () => {
      const sale = await sell(), b = await never(sale), built = '../../.medusa/server/src'
      const checks = require(`${built}/modules/tally-terminal/refund-check`) as typeof import('../../src/modules/tally-terminal/refund-check')
      const steps = require(`${built}/workflows/tally-order-refund/workflow`) as typeof import('../../src/workflows/tally-order-refund/workflow')
      const read = checks.stripeRefundStatuses, pay = steps.moneyStep
      let acquired = false, acquiredAtPayment: boolean | undefined, waiting: Promise<void> | undefined
      const other = await db().transaction()
      try {
        jest.spyOn(checks, 'stripeRefundStatuses').mockImplementationOnce(async (...args) => {
          waiting = other.raw("select pg_advisory_xact_lock(hashtext('tally_refund'), hashtext(?))", [sale.orderId])
            .then(() => { acquired = true })
          return read(...args)
        })
        jest.spyOn(steps, 'moneyStep').mockImplementationOnce(async (...args) => {
          acquiredAtPayment = acquired
          return pay(...args)
        })
        await pays(sale, b, 400)
        expect(acquiredAtPayment).toBe(false)
        await waiting
        expect(acquired).toBe(true)
      } finally { await other.rollback() }
    })

    it('N26 keeps the old money start after a crash following the claim and parks the expired retry', async () => {
      const sale = await sell(), b = await never(sale), parked = await row(b.id)
      const service = getContainer().resolve<TallyLedgerModuleService>(TALLY_LEDGER_MODULE)
      jest.spyOn(service, 'assertClaim').mockRejectedValueOnce(new Error('interrupted after claim'))
      await expect(resolve(b.id, 'resume', 'money-not-sent')).rejects.toThrow('interrupted after claim')
      expect(await ledger(b.id)).toMatchObject({ status: 'in_progress', needs_admin_reason: null })
      expect(await row(b.id)).toMatchObject({ status: 'in_progress', money_started_at: parked.money_started_at, medusa_refunds: parked.medusa_refunds })
      expect(await paidOut(sale)).toBe(0)
      expect(await db()('tally_command').where({ id: b.id }).update({ updated_at: db().raw("now() - interval '1 hour'") })).toBe(1)
      expect(await send(b)).toMatchObject({ code: 'needs_admin', reason: 'money_unconfirmed' })
      expect(await ledger(b.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { reason: 'money_unconfirmed' } })
      expect(await paidOut(sale)).toBe(0)
      expect(await medusa(sale)).toEqual([])
    })

    it('N27 parks after a move from a closed session and refuses a Dashboard repayment', async () => {
      const sale = await sell(), b = await never(sale), parked = await row(b.id)
      expect(await result(command('register.session.transition', { sessionId: sale.sessionId, status: 'closed',
        at: '2026-01-01T10:00:00.000Z', counted: { cash: 100, external: 1200 } }))).toMatchObject({ status: 'applied' })
      await resolve(b.id, 'resume', 'money-not-sent')
      expect(await ledger(b.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { reason: 'session_closed' } })
      expect(await row(b.id)).toMatchObject({ money_started_at: parked.money_started_at, medusa_refunds: parked.medusa_refunds })
      expect(await paidOut(sale)).toBe(0)
      const reasons = await parts(sale, [200]), next = await open()
      await resolve(b.id, 'move', next.sessionId)
      expect(await row(b.id)).toMatchObject({ status: 'needs_admin', session_id: next.sessionId })
      expect(await ledger(b.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { reason: 'money_unconfirmed' } })
      expect(await paidOut(sale)).toBe(200)
      await refused(sale, b, 400, reasons)
    })

    it('N28 refuses after cash goodwill was handed out that Medusa has not recorded yet', async () => {
      const sale = await sell(3, 400, 800)
      await failFirst(sale)
      const b = await loseThis(sale), cash = await never(sale, false, goodwill(sale, 400, 'cash')), parked = await row(cash.id)
      expect(parked.medusa_refunds).toMatchObject([{ paymentId: sale.system, refundId: null }])
      await refused(sale, b, 800, [`till refund ${parked.id} is not a plain goods return and was made after a refund on this order went unpaid`])
    })
  },
})
