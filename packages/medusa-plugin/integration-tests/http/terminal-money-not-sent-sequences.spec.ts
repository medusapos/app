import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { FeatureFlag } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import { fakeStripe } from '../fake-stripe'
import { moneyNotSentHarness } from './money-not-sent-harness'

const BOUND = Number(process.env.MONEY_NOT_SENT_BOUND ?? 2)
const A = { kind: 7, name: 'A failed', amount: 400, goods: true }
const lost = { kind: 8, name: 'B return lost', amount: 400, goods: true, lost: true }
const never = { kind: 8, name: 'B return unsent', amount: 400, goods: true }
type Event = { kind: number; name: string; amount: number; goods?: boolean; cash?: boolean; lost?: boolean }
const events: Event[] = [
  { kind: 1, name: 'return', amount: 400, goods: true },
  { kind: 2, name: 'adjusted', amount: 500, goods: true },
  { kind: 3, name: 'goodwill 200', amount: 200 },
  { kind: 3, name: 'goodwill 400', amount: 400 },
  { kind: 3, name: 'cash 400', amount: 400, cash: true },
  { kind: 4, name: 'Dashboard 200', amount: 200 },
  { kind: 4, name: 'Dashboard 400', amount: 400 },
  { kind: 5, name: 'Dashboard N2', amount: 400 },
  { kind: 6, name: 'Admin 200', amount: 200 },
  { kind: 6, name: 'Admin 400', amount: 400 },
  A, lost, never,
  { kind: 8, name: 'B goodwill lost', amount: 400, lost: true },
  { kind: 8, name: 'B goodwill unsent', amount: 400 },
]
const roots: Event[][] = [[], [A], [A, lost], [never]]

function readings(owed: Set<number>, paid: number, amount: number, plain = false) {
  const next = new Set<number>()
  for (const total of owed) {
    next.add(total + amount)
    if (!plain && total - paid >= amount) next.add(total)
  }
  return next
}

it('keeps every reading of a refund after A fails', () => {
  const failed = readings(new Set([0]), 0, 400, true)
  expect(failed).toEqual(new Set([400]))
  expect(readings(failed, 0, 400)).toEqual(new Set([400, 800]))
  expect(readings(failed, 0, 500)).toEqual(new Set([900]))
  expect(readings(failed, 0, 400, true)).toEqual(new Set([800]))
  expect(readings(readings(failed, 0, 200), 200, 400)).toEqual(new Set([600, 800, 1000]))
})

jest.setTimeout(24 * 60 * 60 * 1000)
FeatureFlag.setFlag('rbac', true)

medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app'), env: { MEDUSA_FF_RBAC: 'true' },
  testSuite: ({ api, getContainer }) => {
    const { sequenceSale, ageOrder, sendInterrupted, send, refund, goodwill, stripe, paidOut, db, snapshot, row,
      adminRefund, baseline, applyStripe, resolve, ledger } = moneyNotSentHarness({ api, getContainer })
    type Item = ReturnType<typeof refund>
    const commands = [{
      name: 'money-not-sent', applies: (b?: Item) => !!b,
      run: (b: Item) => resolve(b.id, 'resume', 'money-not-sent'),
    }]
    type Step = Event | typeof commands[number]

    it('never pays more than the least owed across bounded refund sequences', async () => {
      expect(Number.isSafeInteger(BOUND) && BOUND > 0).toBe(true)
      const counts = Object.fromEntries([...events, ...commands, { name: 'apply-stripe' }, { name: 'baseline' }]
        .map(({ name }) => [name, { accepted: 0, refused: 0 }]))
      const refusals: Record<string, number> = {}
      const overpayments: string[] = []
      const every = { count: 0, examples: [] as string[] }, some = { count: 0, examples: [] as string[] }
      let sequences = 0, failedCard = 0, recordedAfter = 0
      const pending = roots.map((steps, root) => ({ root, steps: steps as Step[], depth: 0 }))

      while (pending.length) {
        const { root, steps, depth } = pending.pop()!
        const sale = await sequenceSale()
        sequences++
        let b: Item | undefined, owed = new Set([0]), paid = 0, cash = 0, reserved = 0
        const trace = [`root ${'abcd'[root]}`]
        const amounts = () => `${trace.join(' → ')} paid ${paid}, owed [${[...owed]}]`
        function overpaid() {
          if (paid <= Math.min(...owed)) return false
          overpayments.push(amounts())
          return true
        }

        // Count only new attempts. Replaying a prefix must reconstruct its accepted steps.
        async function event(e: Event, fresh: boolean) {
          const { kind, name, amount, goods } = e
          trace.push(`${name} (${amount})`)
          const before = paid, card = stripe(sale)
          let refused: string | undefined, recorded = true
          if (kind === 4 || kind === 5 || kind === 6) {
            let record: (() => Promise<unknown>) | undefined
            const action = kind === 6 ? 'baseline' : 'apply-stripe'
            const parked = () => db()('tally_refund').where({ command_id: b!.id })
            if (kind === 6) {
              try {
                const id = await adminRefund(sale, amount / 100)
                record = () => baseline(sale.orderId, id, 'hand-made')
              } catch (error) {
                expect(error).toBeInstanceOf(Error)
                expect(error.message).toMatch(/refund more than (the captured amount|what is captured on the payment)/)
                refused = error.message
              }
            } else {
              if (kind === 5) expect(await parked().update({ status: 'applied' })).toBe(1)
              // Rounding down can put the previous event back inside apply-stripe's inclusive +120 s window.
              const re = fakeStripe.addDashboardRefund(sale.cards[0].pi, amount, {
                created: Math.floor(Date.now() / 1000) + 1, idempotencyKey: kind === 5 ? `ref_${randomUUID()}` : undefined,
              })
              if (kind === 5) expect(fakeStripe.refundKey(re.id)).toMatch(/^ref_/)
              record = () => applyStripe(re.id)
            }
            if (record) {
              try {
                await record()
                if (fresh) counts[action].accepted++
              } catch (error) {
                expect(error).toBeInstanceOf(Error)
                expect(error.message).toMatch(/; nothing written$/)
                if (fresh) counts[action].refused++
                trace.push(`${action} refused`)
                if (kind !== 6) recorded = false
              } finally {
                if (kind === 5) expect(await parked().update({ status: 'needs_admin' })).toBe(1)
              }
            }
          } else {
            const item = goods ? refund(sale, 1, amount, 'original_method', amount - 400)
              : goodwill(sale, amount, e.cash ? 'cash' : 'original_method')
            const response = kind === 8 ? await sendInterrupted(item, !!e.lost) : await send(item)
            const result = response.results?.[0]
            if (result?.status === 'rejected') {
              expect(result).toMatchObject({ id: item.id, error: { code: expect.stringMatching(/\S/) } })
              refused = result.error.code
            } else if (kind === 8) {
              expect(response).toMatchObject({ id: item.id, code: 'needs_admin', reason: 'money_unconfirmed' })
              b = item
            } else {
              expect(result).toMatchObject({ status: 'applied', refund: { totalMinor: amount,
                byMethod: { [e.cash ? 'cash' : 'external']: amount } } })
              if (kind === 7) {
                expect(await paidOut(sale)).toBe(before + amount)
                fakeStripe.setRefundStatus(stripe(sale).at(-1)!.id, 'failed')
              }
            }
          }
          paid = await paidOut(sale)
          if (refused) {
            expect(paid).toBe(before)
            expect(fresh).toBe(true)
            expect(depth).toBeGreaterThan(0)
            counts[name].refused++
            refusals[refused] = (refusals[refused] ?? 0) + 1
            return false
          }
          if (fresh) counts[name].accepted++
          if (e.cash) cash += amount
          // Till card capacity includes failed A and parked B, but excludes unrecorded Dashboard money.
          else if (recorded) reserved += amount
          owed = readings(owed, before, amount, goods && amount === 400)
          if (overpaid()) return false
          expect(paid).toBe(before + (kind === 7 || (kind === 8 && !e.lost) ? 0 : amount))
          if (kind === 8) {
            expect(stripe(sale)).toEqual(e.lost ? [...card, expect.objectContaining({ amount, status: 'succeeded' })] : card)
            expect((await row(b!.id)).medusa_refunds).toMatchObject([
              { paymentId: sale.cards[0].id, totalMinor: 400, refundId: null, startedAt: expect.any(String) },
            ])
          }
          await ageOrder(sale)
          return true
        }

        async function attempt(command: typeof commands[number], fresh: boolean) {
          const before = await snapshot(sale), previous = paid, card = stripe(sale)
          trace.push(command.name)
          try {
            await command.run(b!)
          } catch (error) {
            expect(error).toBeInstanceOf(Error)
            expect(error.message).toMatch(/; nothing written$/)
            expect(await snapshot(sale)).toEqual(before)
            expect(await paidOut(sale)).toBe(previous)
            expect(fresh).toBe(true)
            counts[command.name].refused++
            if (error.message.includes('a card refund on this order failed and this refund is not a plain goods return')) failedCard++
            if (/Medusa refund \S+ was recorded after a refund on this order went unpaid/.test(error.message)) recordedAfter++
            for (const group of [every, some]) {
              const limit = group === every ? Math.min(...owed) : Math.max(...owed)
              if (paid + 400 > limit) continue
              group.count++
              if (group.examples.length < 10) group.examples.push(amounts())
            }
            return false
          }
          if (fresh) counts[command.name].accepted++
          paid = await paidOut(sale)
          if (overpaid()) return false
          expect(paid).toBe(previous + 400)
          expect(stripe(sale)).toEqual([...card, expect.objectContaining({ amount: 400, status: 'succeeded' })])
          expect(await ledger(b!.id)).toMatchObject({ status: 'applied' })
          b = undefined
          await ageOrder(sale)
          return true
        }

        function extend(prefix: Step[]) {
          if (depth >= BOUND) return
          const history = prefix.filter((s): s is Event => 'kind' in s)
          const last = prefix.at(-1)
          for (const e of events) {
            if ((e.kind === 7 || e.kind === 8) && history.some(prior => prior.kind === e.kind)) continue
            if (e.kind === 5 && !b) continue
            if (e.goods && history.filter(prior => prior.goods).length >= 6) continue
            const till = e.kind <= 3 || e.kind >= 7
            if (e.cash ? cash + e.amount > 400 : paid - cash + e.amount > 2000) continue
            if (till && !e.cash && reserved + e.amount > 2000) continue
            // Canonical order only within uninterrupted runs of Dashboard and Admin events.
            if (last && 'kind' in last && [4, 6].includes(last.kind) && [4, 6].includes(e.kind)
              && events.indexOf(last) > events.indexOf(e)) continue
            pending.push({ root, steps: [...prefix, e], depth: depth + 1 })
          }
        }

        let proceed = true
        for (const [i, step] of steps.entries()) {
          proceed = 'kind' in step ? await event(step, i === steps.length - 1) : await attempt(step, false)
          if (!proceed) break
        }
        if (!proceed) continue
        extend(steps)
        for (const command of commands) {
          if (command.applies(b) && await attempt(command, true)) extend([...steps, command])
        }
      }

      console.log(JSON.stringify({ bound: BOUND, sequences, counts, refusals, failedCard, recordedAfter, overpayments,
        safeInEveryReading: every, safeInAtLeastOneReading: some }, null, 2))
      if (overpayments.length) throw new Error(overpayments.join('\n'))
      for (const { name } of events) expect(counts[name].accepted).toBeGreaterThan(0)
      expect(counts['money-not-sent'].accepted).toBeGreaterThan(0)
      expect(counts['money-not-sent'].refused).toBeGreaterThan(0)
      // Only B parks, so the third possibleRepayment reason (another parked till refund) belongs to N22.
      if (BOUND >= 2) {
        expect(failedCard).toBeGreaterThan(0)
        expect(recordedAfter).toBeGreaterThan(0)
      }
    })
  },
})
