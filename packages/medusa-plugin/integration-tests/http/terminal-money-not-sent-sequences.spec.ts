import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { FeatureFlag } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import { fakeStripe } from '../fake-stripe'
import { moneyNotSentHarness } from './money-not-sent-harness'

// CI runs bound 1. Run bounds 2 and 3 locally.
const BOUND = Number(process.env.MONEY_NOT_SENT_BOUND ?? 1)
const PART = process.env.MONEY_NOT_SENT_PART
const EVENTS = process.env.MONEY_NOT_SENT_EVENTS
const SAMPLE = process.env.MONEY_NOT_SENT_SAMPLE
const SEED = process.env.MONEY_NOT_SENT_SEED
const A = { kind: 7, name: 'A failed', amount: 400, goods: true }
const lost = { kind: 8, name: 'B return lost', amount: 400, goods: true, lost: true }
const never = { kind: 8, name: 'B return unsent', amount: 400, goods: true }
type Event = { kind: number; name: string; amount: number; goods?: boolean; cash?: boolean; lost?: boolean }
const allEvents: Event[] = [
  { kind: 1, name: 'return', amount: 400, goods: true },
  { kind: 2, name: 'adjusted', amount: 500, goods: true },
  { kind: 3, name: 'goodwill 200', amount: 200 },
  { kind: 3, name: 'goodwill 400', amount: 400 },
  { kind: 3, name: 'cash 400', amount: 400, cash: true },
  { kind: 4, name: 'Dashboard 100', amount: 100 },
  { kind: 4, name: 'Dashboard 200', amount: 200 },
  { kind: 4, name: 'Dashboard 300', amount: 300 },
  { kind: 4, name: 'Dashboard 400', amount: 400 },
  { kind: 5, name: 'Dashboard N2', amount: 400 },
  { kind: 6, name: 'Admin 200', amount: 200 },
  { kind: 6, name: 'Admin 400', amount: 400 },
  A, lost, never,
  { kind: 8, name: 'B goodwill lost', amount: 400, lost: true },
  { kind: 8, name: 'B goodwill unsent', amount: 400 },
]
const events = EVENTS === 'split' ? allEvents.filter(e =>
  [A.name, lost.name, never.name, 'Dashboard 200', 'Dashboard 400', 'Admin 200'].includes(e.name)) : allEvents
const roots: Event[][] = [[], [A], [A, lost], [never]]

// A's goods can be returned again only once on each reading, even if two readings owe the same total.
function balances(unused: number[], used: number[] = []) {
  return { unused: new Set(unused), used: new Set(used) }
}

function readings(owed: ReturnType<typeof balances>, paid: number, amount: number, plain = false, undone = false) {
  const next = balances([])
  for (const key of ['unused', 'used'] as const) for (const total of owed[key]) {
    next[key].add(total + amount)
    if (total - paid < amount) continue
    if (!plain) next[key].add(total)
    else if (undone && key === 'unused') next.used.add(total)
  }
  return next
}

it('keeps every reading of a refund after A fails', () => {
  const failed = readings(balances([0]), 0, 400, true)
  expect(failed).toEqual(balances([400]))
  expect(readings(failed, 0, 400)).toEqual(balances([400, 800]))
  expect(readings(failed, 0, 500)).toEqual(balances([900]))
  expect(readings(failed, 0, 400, true)).toEqual(balances([800]))
  expect(readings(readings(failed, 0, 200), 200, 400)).toEqual(balances([600, 800, 1000]))
  const parked = readings(failed, 0, 400, true, true)
  expect(parked).toEqual(balances([800], [400]))
  expect(readings(parked, 0, 400, true, true)).toEqual(balances([1200], [800]))
  expect(readings(failed, 200, 400, true, true)).toEqual(balances([800]))
  expect(readings(readings(failed, 0, 400), 400, 400, true, true)).toEqual(balances([800, 1200], [800]))
})

jest.setTimeout((process.env.MONEY_NOT_SENT_BOUND === undefined ? 30 : 24 * 60) * 60 * 1000)
FeatureFlag.setFlag('rbac', true)

medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app'), env: { MEDUSA_FF_RBAC: 'true' },
  testSuite: ({ api, getContainer }) => {
    const { sequenceSale, ageOrder, sendInterrupted, send, refund, goodwill, stripe, paidOut, db, snapshot, row,
      adminRefund, baseline, applyStripe, resolve, ledger, closeFailed, finishUndo } = moneyNotSentHarness({ api, getContainer })
    type Item = ReturnType<typeof refund>
    type Sale = Awaited<ReturnType<typeof sequenceSale>>
    const commands = [{
      name: 'money-not-sent', target: 'B', payout: 400, applies: (_a: boolean, b?: Event) => !!b,
      run: (_sale: Sale, id: string) => resolve(id, 'resume', 'money-not-sent'),
    }, {
      name: 'adopt-stripe', target: 'B', payout: 0, applies: (_a: boolean, b?: Event) => !!b?.lost,
      run: (_sale: Sale, id: string, re: string) => resolve(id, 'adopt-stripe', re, 'Alex Smith'),
    }, {
      name: 'refund-failed', target: 'A', payout: 0, applies: (a: boolean) => a,
      run: finishUndo,
    }, {
      name: 'apply-stripe later', target: 'Dashboard', payout: 0,
      applies: (_a: boolean, _b: Event | undefined, unrecorded: number) => unrecorded > 0,
      run: (_sale: Sale, id: string) => applyStripe(id),
    }]
    type Step = Event | typeof commands[number]

    it('never pays more than the least owed across bounded refund sequences', async () => {
      expect(Number.isSafeInteger(BOUND) && BOUND > 0).toBe(true)
      if (EVENTS !== undefined) expect(EVENTS).toBe('split')
      if (SAMPLE !== undefined || SEED !== undefined) {
        expect(PART).toBeUndefined()
        for (const value of [SAMPLE, SEED]) {
          expect(value).toMatch(/^[1-9]\d*$/)
          expect(Number.isSafeInteger(Number(value))).toBe(true)
        }
      }
      const sample = Number(SAMPLE ?? 0), seed = Number(SEED ?? 0)
      let state = seed
      function pick(length: number) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0
        return Math.floor(state / 0x100000000 * length)
      }
      const split = PART ?? '1/1'
      expect(split).toMatch(/^[1-9]\d*\/[1-9]\d*$/)
      const [part, parts] = split.split('/').map(Number)
      expect(Number.isSafeInteger(part) && Number.isSafeInteger(parts) && part <= parts).toBe(true)
      const counts = Object.fromEntries([...events, ...commands, { name: 'apply-stripe' }, { name: 'baseline' }]
        .map(({ name }) => [name, { accepted: 0, refused: 0 }]))
      const refusals: Record<string, number> = {}
      const overpayments: string[] = []
      const undoRefusals: string[] = [], perDepth: number[] = [0]
      let dealt = 0
      const every = { count: 0, examples: [] as string[] }, some = { count: 0, examples: [] as string[] }
      let sequences = 0, failedCard = 0, recordedAfter = 0
      const pending = sample ? [] : roots.map((steps, root) => ({ root, steps: steps as Step[], depth: 0 }))
      const walks = new Set<string>()
      let remaining: Step[] | undefined, attempts = 0, walkSteps = 0

      while (pending.length || sequences < sample) {
        if (!pending.length) {
          const root = pick(roots.length)
          pending.push({ root, steps: [...roots[root]], depth: 0 })
        }
        let { root, steps, depth } = pending.pop()!
        const unrecorded = new Map<string, number>()
        let a: Item | undefined, b: Item | undefined, stripeId = '', undone = false
        let owed = balances([0]), paid = 0, cash = 0, reserved = 0
        // All roots have room for any one event. Deal their children without running the roots in other parts.
        if (!depth && part !== 1) {
          extend(steps)
          continue
        }
        let sale = await sequenceSale()
        if (!remaining) sequences++
        if (!sample) perDepth[depth] = (perDepth[depth] ?? 0) + 1
        const totals = () => [...owed.unused, ...owed.used]
        const trace = [`root ${'abcd'[root]}`]
        const amounts = () => `${trace.join(' → ')} paid ${paid}, owed [${totals()}]`
        function overpaid() {
          if (paid <= Math.min(...totals())) return false
          overpayments.push(amounts())
          return true
        }

        // Count only new attempts. Replaying a prefix must reconstruct its accepted steps.
        async function event(e: Event, fresh: boolean) {
          const { kind, name, amount, goods } = e
          trace.push(`${name} (${amount})`)
          const before = paid, card = stripe(sale)
          let refused: string | undefined, dashboardId: string | undefined, recorded = true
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
              dashboardId = re.id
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
                if (dashboardId !== undefined) {
                  unrecorded.set(dashboardId, amount)
                  recorded = false
                }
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
              if (e.lost) stripeId = stripe(sale).at(-1)!.id
            } else {
              expect(result).toMatchObject({ status: 'applied', refund: { totalMinor: amount,
                byMethod: { [e.cash ? 'cash' : 'external']: amount } } })
              if (kind === 7) {
                a = item
                expect(await paidOut(sale)).toBe(before + amount)
                const failed = stripe(sale).at(-1)!.id
                fakeStripe.setRefundStatus(failed, 'failed')
                // As for Dashboard, keep the previous event outside refund-failed's inclusive +120 s window on replay.
                fakeStripe.setRefundCreated(failed, Math.floor(Date.now() / 1000) + 1)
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
          // Card capacity includes failed A until undone and parked B, but excludes unrecorded Dashboard money.
          else if (recorded) reserved += amount
          owed = readings(owed, before, amount, goods && amount === 400, undone)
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
          if (command.target === 'Dashboard') {
            trace.push(command.name)
            const count = unrecorded.size, previous = paid
            for (const [re, amount] of unrecorded) {
              const before = await snapshot(sale)
              try {
                await command.run(sale, re, stripeId)
              } catch (error) {
                expect(error).toBeInstanceOf(Error)
                expect(error.message).toMatch(/; nothing written$/)
                expect(await snapshot(sale)).toEqual(before)
                expect(await paidOut(sale)).toBe(previous)
                continue
              }
              unrecorded.delete(re)
              reserved += amount
              paid = await paidOut(sale)
              if (overpaid()) return false
              expect(paid).toBe(previous)
              expect(stripe(sale)).toEqual(before.stripe)
            }
            if (count === unrecorded.size) {
              expect(fresh).toBe(true)
              counts[command.name].refused++
              return false
            }
            if (fresh) counts[command.name].accepted++
            await ageOrder(sale)
            return true
          }
          const undo = command.target === 'A', id = (undo ? a : b)!.id
          if (undo) await closeFailed(sale)
          else if (b!.payload.sessionId !== sale.sessionId) {
            try {
              await resolve(id, 'move', sale.sessionId)
            } catch (error) {
              expect(error).toBeInstanceOf(Error)
              expect(error.message).toMatch(/Stripe shows \d+ refunded on payment \S+, Medusa \d+; .*it stays parked; nothing written$/)
            }
            expect(await row(id)).toMatchObject({ status: 'needs_admin', session_id: sale.sessionId })
            expect(await ledger(id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { reason: 'money_unconfirmed' } })
            expect(await paidOut(sale)).toBe(paid)
          }
          const before = await snapshot(sale), previous = paid, card = stripe(sale)
          trace.push(command.name)
          try {
            const next = await command.run(sale, id, stripeId)
            if (undo) sale = next
          } catch (error) {
            expect(error).toBeInstanceOf(Error)
            expect(error.message).toMatch(/; nothing written$/)
            expect(await snapshot(sale)).toEqual(before)
            expect(await paidOut(sale)).toBe(previous)
            expect(fresh).toBe(true)
            counts[command.name].refused++
            if (undo && undoRefusals.length < 10) undoRefusals.push(`${amounts()}: ${error.message}`)
            if (!command.payout) return false
            if (error.message.includes('a card refund on this order failed and this refund is not a plain goods return')) failedCard++
            if (/Medusa refund \S+ was recorded after a refund on this order went unpaid/.test(error.message)) recordedAfter++
            for (const group of [every, some]) {
              const limit = group === every ? Math.min(...totals()) : Math.max(...totals())
              if (paid + 400 > limit) continue
              group.count++
              if (group.examples.length < 10) group.examples.push(amounts())
            }
            return false
          }
          if (fresh) counts[command.name].accepted++
          paid = await paidOut(sale)
          if (overpaid()) return false
          expect(paid).toBe(previous + command.payout)
          expect(stripe(sale)).toEqual(command.payout ? [...card, expect.objectContaining({ amount: 400, status: 'succeeded' })] : card)
          if (undo) {
            expect(sale.sessionId).not.toBe(a!.payload.sessionId)
            expect((await row(id)).medusa_refunds).toMatchObject([{ failedAt: expect.any(String) }])
            undone = true
            reserved -= A.amount
          } else {
            expect(await ledger(b!.id)).toMatchObject({ status: 'applied' })
            const applied = await row(id)
            expect(applied).toMatchObject({ status: 'applied' })
            if (!command.payout) {
              const recorded = await db()('refund').where({ id: applied.medusa_refund_id }).first()
              expect(recorded.metadata.stripe_refund_id).toBe(stripeId)
            }
            b = undefined
          }
          await ageOrder(sale)
          return true
        }

        function extend(prefix: Step[]) {
          for (const step of choices(prefix)) {
            if (!depth && dealt++ % parts !== part - 1) continue
            pending.push({ root, steps: [...prefix, step], depth: depth + 1 })
          }
        }

        function choices(prefix: Step[]) {
          const options: Step[] = []
          const history = prefix.filter((s): s is Event => 'kind' in s)
          const parked = prefix.some(s => 'target' in s && s.target === 'B') ? undefined : history.find(e => e.kind === 8)
          for (const command of commands) {
            if (command.applies(history.includes(A) && !undone, parked, unrecorded.size)) options.push(command)
          }
          if (history.length - roots[root].length >= BOUND) return options
          // Undo frees payment capacity, but the original till tender split still includes A.
          const tillCard = history.reduce((sum, e) => sum + (!e.cash && (e.kind <= 3 || e.kind >= 7) ? e.amount : 0), 0)
          const last = prefix.at(-1)
          for (const e of events) {
            if ((e.kind === 7 || e.kind === 8) && history.some(prior => prior.kind === e.kind)) continue
            if (e.kind === 5 && !parked) continue
            if (e.goods && history.filter(prior => prior.goods).length >= 6) continue
            const till = e.kind <= 3 || e.kind >= 7
            if (e.cash ? cash + e.amount > 400 : paid - cash + e.amount > 2000) continue
            if (till && !e.cash && Math.max(reserved, tillCard) + e.amount > 2000) continue
            // Canonical order only within uninterrupted runs of Dashboard and Admin events.
            if (last && 'kind' in last && [4, 6].includes(last.kind) && [4, 6].includes(e.kind)
              && events.indexOf(last) > events.indexOf(e)) continue
            options.push(e)
          }
          return options
        }

        const run = (step: Step, fresh: boolean) => 'kind' in step ? event(step, fresh) : attempt(step, fresh)
        const beforeWalk = overpayments.length
        let proceed = true
        for (const [i, step] of steps.entries()) {
          proceed = await run(step, !remaining && i === steps.length - 1)
          if (!proceed) break
        }
        if (!sample) {
          if (proceed) extend(steps)
          continue
        }
        let options = remaining ?? choices(steps)
        remaining = undefined
        while (proceed && options.length) {
          const [step] = options.splice(pick(options.length), 1)
          attempts++
          depth++
          if (await run(step, true) || overpayments.length > beforeWalk) {
            steps.push(step)
            if (overpayments.length > beforeWalk) break
            options = choices(steps)
          } else {
            depth--
            // A refused undo closes the session and a rejected lost return can leave the fake armed.
            // Rebuild this point on a fresh sale before trying any remaining choices.
            if (options.length) {
              remaining = options
              pending.push({ root, steps, depth })
            }
            break
          }
        }
        if (remaining) continue
        walks.add([root, ...steps.map(step => step.name)].join(' → '))
        walkSteps += depth
        perDepth[depth] = (perDepth[depth] ?? 0) + 1
      }

      console.log(JSON.stringify({ bound: BOUND, part: PART, sequences, perDepth, counts, refusals, undoRefusals, failedCard, recordedAfter, overpayments,
        events: EVENTS ?? 'all', sample: sample || null, seed: seed || null,
        ...(sample && { differentWalks: walks.size, walkSteps, attempts }),
        safeInEveryReading: every, safeInAtLeastOneReading: some }, null, 2))
      if (overpayments.length) throw new Error(overpayments.join('\n'))
      if (sample) expect(counts['money-not-sent'].accepted).toBeGreaterThan(0)
      if (PART !== undefined || EVENTS === 'split' || sample) return
      for (const { name } of events) expect(counts[name].accepted).toBeGreaterThan(0)
      expect(counts['refund-failed'].accepted).toBeGreaterThan(0)
      expect(counts['adopt-stripe'].accepted).toBeGreaterThan(0)
      expect(counts['money-not-sent'].accepted).toBeGreaterThan(0)
      expect(counts['money-not-sent'].refused).toBeGreaterThan(0)
      expect(counts['apply-stripe later'].refused).toBeGreaterThan(0)
      // Only B parks, so the third possibleRepayment reason (another parked till refund) is left to money-not-sent.unit.spec.ts.
      if (BOUND >= 2) {
        expect(counts['apply-stripe later'].accepted).toBeGreaterThan(0)
        expect(failedCard).toBeGreaterThan(0)
        expect(recordedAfter).toBeGreaterThan(0)
      }
    })
  },
})
