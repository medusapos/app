import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import type { RegisterClosureSubmitV7Payload, RegisterSessionOpenPayload } from '../../src/modules/tally-register/types'
import { seed } from './seed'

jest.setTimeout(180000)
const openedAt = '2026-01-01T08:00:00.000Z'
const closedAt = '2026-01-01T10:00:00.000Z'

medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app'),
  testSuite: ({ api, getContainer }) => {
    let container: MedusaContainer
    let headers: Record<string, string>
    let manager: Awaited<ReturnType<typeof makeUser>>
    let opening: ReturnType<typeof open>

    async function makeUser() {
      const email = `approval-close-${randomUUID()}@example.com`
      const password = 'integration-test-password'
      const user = await container.resolve(Modules.USER).createUsers({ email })
      const auth = container.resolve(Modules.AUTH)
      const { authIdentity, error } = await auth.register('emailpass', { body: { email, password } })
      expect(error).toBeUndefined()
      await auth.updateAuthIdentities({ id: authIdentity!.id, app_metadata: { user_id: user.id } })
      return { user, email, password }
    }
    function command<P>(type: string, payload: P) {
      return { id: randomUUID(), type, version: 3, payload, createdAt: openedAt, deviceId: 'test-approval-close', attempt: 1 }
    }
    function open(registerId: string = randomUUID()) {
      return command('register.session.open', { sessionId: randomUUID(), registerId, openedAt, countedFloatMinor: 1100 })
    }
    function close(sessionId: string) {
      return command('register.session.transition', { sessionId, status: 'closed', at: closedAt, counted: { cash: 1601 } })
    }
    function closure(session: RegisterSessionOpenPayload = opening.payload, overrides: Partial<RegisterClosureSubmitV7Payload> = {}) {
      return command<RegisterClosureSubmitV7Payload>('register.closure.submit', {
        closureId: randomUUID(), sessionId: session.sessionId, registerId: session.registerId, number: 1, openedAt, closedAt,
        tillExpected: { cash: 1100 }, counted: { cash: 1601 }, periodSalesTotalMinor: 1000, periodRefundsTotalMinor: 0,
        perpetualSalesTotalMinor: 1000, perpetualRefundsTotalMinor: 0, unsyncedCount: 0, unsyncedTotalMinor: 0,
        softwareVersion: '1.0', orderIds: [], movementIds: [], ...overrides,
      })
    }
    // A placed POS cash sale in the session, the same way registers.spec.ts places one (its sale helper).
    function sale(variantId: string, sessionId: string) {
      const clientLineId = randomUUID()
      return command('order.create', {
        clientOrderId: randomUUID(), createdAt: openedAt, currency: 'EUR', pricesIncludeTax: true, sessionId,
        lines: [{ clientLineId, variantId, quantity: 1, unitPriceMinor: 1000 }],
        subtotalMinor: 840, taxMinor: 160, totalMinor: 1000,
        payments: [{ clientPaymentId: randomUUID(), method: 'cash', amountMinor: 1000, tenderedMinor: 1200, changeMinor: 200 }],
        display: { currency: 'EUR', exponent: 2, taxInclusive: true, subtotalMinor: 1000,
          discountMinor: 0, taxMinor: 160, totalMinor: 1000, orderDiscountMinor: 0,
          lines: [{ clientLineId, amountMinor: 1000, discounts: [] }] },
        taxByRate: [{ ratePpm: 190000, code: 'VAT', netMinor: 840, taxMinor: 160, grossMinor: 1000 }],
      })
    }
    async function post(commands: unknown[]) {
      const response = await api.post('/tally/v1/commands', { commands }, { headers })
      expect(response.status).toBe(200)
      return response.data.results
    }
    async function approve(sessionId = opening.payload.sessionId, variance: Record<string, number> = { cash: 501 }) {
      const response = await api.post('/tally/v1/register-approvals', {
        sessionId, variance, email: manager.email, password: manager.password,
      }, { headers })
      expect(response.status).toBe(200)
      return response.data.approval as string
    }
    function approvalRow(approval: string) {
      return container.resolve(ContainerRegistrationKeys.PG_CONNECTION)('tally_register_approval')
        .where({ token_hash: createHash('sha256').update(approval).digest('hex') })
    }
    beforeEach(async () => {
      container = getContainer()
      const cashier = await makeUser()
      const login = await api.post('/auth/user/emailpass', { email: cashier.email, password: cashier.password })
      expect(login.status).toBe(200)
      headers = { Authorization: `Bearer ${login.data.token}`, 'X-Tally-Protocol': '1' }
      manager = await makeUser()
      opening = open()
      expect((await post([opening, close(opening.payload.sessionId)])).map(result => result.status)).toEqual(['applied', 'applied'])
    })

    it('T2: 6.00 on the cart before closing and 4.00 at checkout after closing need no approval', async () => {
      const first = opening.payload
      const paid = { clientPaymentId: randomUUID(), method: 'cash', amountMinor: 600 }
      const firstClose = { ...closure(first, { heldPayments: [paid], counted: { cash: 1700 }, tillExpected: { cash: 1700 } }), version: 7 }
      const [firstResult] = await post([firstClose])
      expect(firstResult).toMatchObject({ status: 'applied', register: { closure: { approvalVerified: false, expected: { cash: 1700 }, variance: { cash: 0 } } } })
      const second = open(first.registerId)
      const { variantB } = await seed(container)
      const order = sale(variantB, second.payload.sessionId)
      const split = { ...order, version: 17, payload: { ...order.payload, payments: [{ ...paid, sessionId: first.sessionId },
        { clientPaymentId: randomUUID(), method: 'cash', amountMinor: 400, sessionId: second.payload.sessionId }] } }
      const secondClose = { ...closure(second.payload, { number: 2, orderIds: [order.payload.clientOrderId],
        tillExpected: { cash: 1500 }, counted: { cash: 1500 }, heldPayments: [] }), version: 7 }
      const results = await post([second, split, close(second.payload.sessionId), secondClose])
      expect(results.map(row => row.status)).toEqual(['applied', 'applied', 'applied', 'applied'])
      expect(results[3].register.closure).toMatchObject({ approvalVerified: false, expected: { cash: 1500 }, variance: { cash: 0 } })
      const rows = await container.resolve(ContainerRegistrationKeys.PG_CONNECTION)('tally_register_closure')
        .where({ register_id: first.registerId }).orderBy('number').select('expected', 'variance', 'held_payments', 'approval_id')
      expect(rows).toEqual([{ expected: { cash: 1700 }, variance: { cash: 0 }, held_payments: [paid], approval_id: null },
        { expected: { cash: 1500 }, variance: { cash: 0 }, held_payments: [], approval_id: null }])
    })

    it('T12: with a missing sale the till decides the gate even for a payment another drawer already claimed', async () => {
      const paid = { clientPaymentId: randomUUID(), method: 'cash', amountMinor: 600 }
      const firstClose = { ...closure(opening.payload, { heldPayments: [paid], counted: { cash: 1700 } }), version: 7 }
      expect((await post([firstClose]))[0].status).toBe('applied')
      const second = open(opening.payload.registerId)
      const closing = { ...closure(second.payload, { number: 2, orderIds: [randomUUID()], unsyncedCount: 1, unsyncedTotalMinor: 400,
        heldPayments: [paid], tillExpected: { cash: 2100 }, counted: { cash: 2150 } }), version: 7 }
      const results = await post([second, close(second.payload.sessionId), closing])
      expect(results.map(row => row.status)).toEqual(['applied', 'applied', 'applied'])
      expect(await container.resolve(ContainerRegistrationKeys.PG_CONNECTION)('tally_register_closure').where({ id: closing.payload.closureId }).first())
        .toMatchObject({ held_payments: [], expected: { cash: 2100 }, variance: { cash: 50 }, approval_id: null })
    })

    it('requires approval for cash variance 501 and returns the payload variance', async () => {
      const closing = closure(opening.payload, { tillExpected: { cash: 1100, external: 20 }, counted: { cash: 1601 } })
      expect((await post([closing]))[0]).toEqual({ id: closing.id, status: 'rejected', error: {
        code: 'register_approval_required', message: 'A manager approval is needed for this variance.',
        data: { sessionId: opening.payload.sessionId, thresholdMinor: 500, variance: { cash: 501 } },
      } })
    })

    it.each([500, -500])('accepts cash variance %s without approval', async variance => {
      const closing = closure(opening.payload, { counted: { cash: 1100 + variance, external: 2000 } })
      expect((await post([closing]))[0]).toMatchObject({ status: 'applied', register: { closure: { approvalVerified: false } } })
    })

    it('verifies the proof, records its manager on the closure and session, and consumes it once', async () => {
      const approval = await approve()
      const closing = closure(opening.payload, { approval, approvedBy: 'someone-else' })
      expect((await post([closing]))[0]).toMatchObject({ status: 'applied', register: { closure: { approvalVerified: true } } })
      const row = await approvalRow(approval).first()
      expect(row.used_at).not.toBeNull()
      expect(row).toMatchObject({ used_by_command_id: closing.id, closure_id: closing.payload.closureId })
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      expect(await knex('tally_register_closure').where({ id: closing.payload.closureId }).first())
        .toMatchObject({ approved_by: manager.user.id, approval_id: row.id })
      expect(await knex('tally_register_session').where({ id: opening.payload.sessionId }).first())
        .toMatchObject({ approved_by: manager.user.id })
    })

    it.each(['unknown', 'used', 'expired', 'session_mismatch', 'variance_mismatch'])('refuses an approval with reason %s', async reason => {
      let approval = 'made-up-proof'
      if (reason === 'used' || reason === 'session_mismatch') {
        const other = open()
        expect((await post([other, close(other.payload.sessionId)])).map(result => result.status)).toEqual(['applied', 'applied'])
        approval = await approve(other.payload.sessionId)
        if (reason === 'used') {
          expect((await post([closure(other.payload, { approval })]))[0].status).toBe('applied')
          await approvalRow(approval).update({ expires_at: '2020-01-01T00:00:00Z' })
        }
      } else if (reason !== 'unknown') {
        approval = await approve(opening.payload.sessionId, { cash: reason === 'variance_mismatch' ? 502 : 501 })
        if (reason === 'expired') await approvalRow(approval).update({ expires_at: '2020-01-01T00:00:00Z' })
      }
      const closing = closure(opening.payload, { approval })
      expect((await post([closing]))[0]).toEqual({ id: closing.id, status: 'rejected', error: {
        code: 'register_approval_invalid', message: 'This manager approval cannot be used.', data: expect.objectContaining({ reason }),
      } })
      if (reason !== 'unknown' && reason !== 'used') expect(await approvalRow(approval).first())
        .toMatchObject({ used_at: null, used_by_command_id: null, closure_id: null })
    })

    it('a closure whose tillExpected.cash differs from the server\'s expected cash by more than the threshold, with unsyncedCount 0, requires approval with the server variance', async () => {
      const closing = closure(opening.payload, { tillExpected: { cash: 100 }, counted: { cash: 100 } })
      expect((await post([closing]))[0]).toEqual({ id: closing.id, status: 'rejected', error: {
        code: 'register_approval_required', message: 'A manager approval is needed for this variance.',
        data: { sessionId: opening.payload.sessionId, thresholdMinor: 500, variance: { cash: -1000 } },
      } })
    })

    it('an approval for the till\'s own variance is refused when the server\'s differs', async () => {
      const approval = await approve(opening.payload.sessionId, { cash: 0 })
      const closing = closure(opening.payload, { approval, tillExpected: { cash: 100 }, counted: { cash: 100 } })
      const [refused] = await post([closing])
      expect(refused).toMatchObject({ status: 'rejected', error: { code: 'register_approval_invalid' } })
      expect(refused.error.data).toEqual({ reason: 'variance_mismatch', variance: { cash: -1000 } })
    })

    it('a used proof\'s refusal carries the server variance, so the till re-requests approval for it', async () => {
      const other = open()
      expect((await post([other, close(other.payload.sessionId)])).map(result => result.status)).toEqual(['applied', 'applied'])
      const approval = await approve(other.payload.sessionId, { cash: 501 })
      expect((await post([closure(other.payload, { approval })]))[0].status).toBe('applied')
      const closing = closure(opening.payload, { approval, tillExpected: { cash: 100 }, counted: { cash: 100 } })
      const [refused] = await post([closing])
      expect(refused).toMatchObject({ status: 'rejected', error: { code: 'register_approval_invalid' } })
      expect(refused.error.data).toEqual({ reason: 'used', variance: { cash: -1000 } })
    })

    it('refuses a contract 3 closure whose counted leaves out cash as invalid_payload', async () => {
      const closing = closure(opening.payload, { tillExpected: { cash: 1100 }, counted: { external: 0 } })
      expect((await post([closing]))[0]).toMatchObject({ status: 'rejected', error: {
        code: 'invalid_payload', message: 'payload.counted.cash: expected a safe integer; a contract 3 closure counts the cash drawer',
      } })
    })

    it('with unsyncedCount above 0 the till\'s figures decide', async () => {
      const closing = closure(opening.payload, { tillExpected: { cash: 100 }, counted: { cash: 100 },
        unsyncedCount: 1, unsyncedTotalMinor: 1000, orderIds: [randomUUID()] })
      expect((await post([closing]))[0]).toMatchObject({ status: 'applied', register: { closure: { approvalVerified: false } } })
    })

    // Desk ruling 2026-11-23: an unsynced claim is checked against the closure's own orderIds.
    async function syncedSession(seeded?: Awaited<ReturnType<typeof seed>>) {
      const data = seeded ?? await seed(container)
      const session = open()
      const placed = sale(data.variantB, session.payload.sessionId)
      expect((await post([session, placed, close(session.payload.sessionId)])).map(result => result.status))
        .toEqual(['applied', 'applied', 'applied'])
      return { session, placed, data }
    }

    it('with unsyncedCount above 0 but every orderIds sale held by the server, the server\'s figures decide', async () => {
      const { session, placed } = await syncedSession()
      const closing = closure(session.payload, { tillExpected: { cash: 1100 }, counted: { cash: 1100 },
        unsyncedCount: 1, unsyncedTotalMinor: 1000, orderIds: [placed.payload.clientOrderId] })
      expect((await post([closing]))[0]).toEqual({ id: closing.id, status: 'rejected', error: {
        code: 'register_approval_required', message: 'A manager approval is needed for this variance.',
        data: { sessionId: session.payload.sessionId, thresholdMinor: 500, variance: { cash: -1000 } },
      } })
    })

    it('with unsyncedCount above 0 and an orderIds sale the server lacks, the till\'s figures still decide', async () => {
      const { session, placed } = await syncedSession()
      const closing = closure(session.payload, { tillExpected: { cash: 1100 }, counted: { cash: 1100 },
        unsyncedCount: 1, unsyncedTotalMinor: 1000, orderIds: [placed.payload.clientOrderId, randomUUID()] })
      expect((await post([closing]))[0]).toMatchObject({ status: 'applied', register: { closure: { approvalVerified: false } } })
    })

    // The till holds the sale's 1000 cash and counts it in its own expected; the server counts no placed sale.
    function placedRow(placed: ReturnType<typeof sale>) {
      return container.resolve(ContainerRegistrationKeys.PG_CONNECTION)('order')
        .whereRaw("metadata->>'tally_client_id' = ?", [placed.payload.clientOrderId])
    }

    it('with unsyncedCount above 0 and an orderIds sale the server holds only as a draft, the till\'s figures decide', async () => {
      const { session, placed } = await syncedSession()
      await placedRow(placed).update({ status: 'draft', is_draft_order: true })
      const closing = closure(session.payload, { tillExpected: { cash: 2100 }, counted: { cash: 2100 },
        unsyncedCount: 1, unsyncedTotalMinor: 1000, orderIds: [placed.payload.clientOrderId] })
      expect((await post([closing]))[0]).toMatchObject({ status: 'applied', register: { closure: { approvalVerified: false } } })
    })

    it("H1 an unsynced contract-3 close answers the till's judged figures, the same as GET /tally/v1/closures/:id", async () => {
      const { session, placed } = await syncedSession()
      await placedRow(placed).update({ status: 'draft', is_draft_order: true })
      const closing = closure(session.payload, { tillExpected: { cash: 2100 }, counted: { cash: 2100 },
        unsyncedCount: 1, unsyncedTotalMinor: 1000, orderIds: [placed.payload.clientOrderId] })
      const [result] = await post([closing])
      expect(result.status).toBe('applied')
      const { serverClosureId, expected, variance } = result.register.closure
      expect(expected).toEqual({ cash: 2100 })
      expect(variance).toEqual({ cash: 0 })
      const response = await api.get(`/tally/v1/closures/${serverClosureId}`, { headers, validateStatus: () => true })
      expect(response.status).toBe(200)
      expect(expected).toEqual(response.data.closure.expected)
      expect(variance).toEqual(response.data.closure.variance)
    })

    it('with unsyncedCount above 0 and an orderIds sale the server refused, the server\'s figures decide', async () => {
      const { session, placed } = await syncedSession()
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      await placedRow(placed).update({ status: 'canceled', metadata: knex.raw("metadata || '{\"tally_rejected\": true}'::jsonb") })
      const closing = closure(session.payload, { tillExpected: { cash: 2100 }, counted: { cash: 2100 },
        unsyncedCount: 1, unsyncedTotalMinor: 1000, orderIds: [placed.payload.clientOrderId] })
      // A refused sale was never placed, so the server expects only the 1100 float and the drawer's extra 1000 is its variance.
      expect((await post([closing]))[0]).toEqual({ id: closing.id, status: 'rejected', error: {
        code: 'register_approval_required', message: 'A manager approval is needed for this variance.',
        data: { sessionId: session.payload.sessionId, thresholdMinor: 500, variance: { cash: 1000 } },
      } })
    })

    // Review of #536: the refused branch stays inside the orderIds filter, so a refused order elsewhere holds nothing.
    it('with unsyncedCount above 0, an unrelated refused order does not hold an orderIds sale the server lacks', async () => {
      const unrelated = await syncedSession()
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      await placedRow(unrelated.placed).update({ status: 'canceled', metadata: knex.raw("metadata || '{\"tally_rejected\": true}'::jsonb") })
      const { session, placed } = await syncedSession(unrelated.data)
      const closing = closure(session.payload, { tillExpected: { cash: 1100 }, counted: { cash: 1100 },
        unsyncedCount: 1, unsyncedTotalMinor: 1000, orderIds: [placed.payload.clientOrderId, randomUUID()] })
      expect((await post([closing]))[0]).toMatchObject({ status: 'applied', register: { closure: { approvalVerified: false } } })
    })

    // Review of #536: a sale refused and later placed has two accounted rows, and its id still counts once.
    it('with unsyncedCount above 0, an orderIds sale with a refused and a placed row does not hold a missing sale', async () => {
      const { session, placed } = await syncedSession()
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      const { display_id: _displayId, ...row } = await placedRow(placed).first()
      await knex('order').insert({ ...row, id: `order_${randomUUID()}`, status: 'canceled',
        metadata: { ...row.metadata, tally_rejected: true } })
      expect(await placedRow(placed)).toHaveLength(2)
      const closing = closure(session.payload, { tillExpected: { cash: 1100 }, counted: { cash: 1100 },
        unsyncedCount: 1, unsyncedTotalMinor: 1000, orderIds: [placed.payload.clientOrderId, randomUUID()] })
      expect((await post([closing]))[0]).toMatchObject({ status: 'applied', register: { closure: { approvalVerified: false } } })
    })

    it('with unsyncedCount above 0 and an empty orderIds, the server\'s figures decide', async () => {
      const closing = closure(opening.payload, { tillExpected: { cash: 100 }, counted: { cash: 100 },
        unsyncedCount: 1, unsyncedTotalMinor: 1000, orderIds: [] })
      expect((await post([closing]))[0]).toEqual({ id: closing.id, status: 'rejected', error: {
        code: 'register_approval_required', message: 'A manager approval is needed for this variance.',
        data: { sessionId: opening.payload.sessionId, thresholdMinor: 500, variance: { cash: -1000 } },
      } })
    })

    it('an approval for the server variance closes it', async () => {
      const approval = await approve(opening.payload.sessionId, { cash: -1000 })
      const closing = closure(opening.payload, { approval, tillExpected: { cash: 100 }, counted: { cash: 100 } })
      expect((await post([closing]))[0]).toMatchObject({ status: 'applied', register: { closure: { approvalVerified: true } } })
    })

    it('a synced sale counts in the server\'s expected cash', async () => {
      const data = await seed(container)
      const session = open()
      const placed = sale(data.variantB, session.payload.sessionId)
      expect((await post([session, placed, close(session.payload.sessionId)])).map(result => result.status))
        .toEqual(['applied', 'applied', 'applied'])
      const closing = closure(session.payload, { tillExpected: { cash: 2100 }, counted: { cash: 2100 },
        orderIds: [placed.payload.clientOrderId] })
      expect((await post([closing]))[0]).toMatchObject({ status: 'applied', register: { closure: {
        approvalVerified: false, expected: { cash: 2100 }, variance: { cash: 0 } } } })
    })

    it('refuses a proof whose variance has an extra key', async () => {
      const approval = await approve(opening.payload.sessionId, { cash: 501, external: 0 })
      expect((await post([closure(opening.payload, { approval })]))[0]).toMatchObject({ status: 'rejected', error: {
        code: 'register_approval_invalid', data: { reason: 'variance_mismatch' },
      } })
    })

    it('refuses an invalid proof even under the threshold', async () => {
      const closing = closure(opening.payload, { approval: 'made-up-proof', counted: { cash: 1100 } })
      expect((await post([closing]))[0]).toMatchObject({ status: 'rejected', error: {
        code: 'register_approval_invalid', data: { reason: 'unknown' },
      } })
    })

    it('uses a valid proof under the threshold, comparing variance without key order', async () => {
      const approval = await approve(opening.payload.sessionId, { external: 2, cash: 0 })
      const closing = closure(opening.payload, { approval, counted: { cash: 1100, external: 2 } })
      expect((await post([closing]))[0]).toMatchObject({ status: 'applied', register: { closure: { approvalVerified: true } } })
      expect(await approvalRow(approval).first()).toMatchObject({ used_by_command_id: closing.id, closure_id: closing.payload.closureId })
      expect((await approvalRow(approval).first()).used_at).not.toBeNull()
    })

    it('stores a refusal and replays it even after the proof expires', async () => {
      const approval = await approve(opening.payload.sessionId, { cash: 502 })
      const closing = closure(opening.payload, { approval })
      const first = await post([closing])
      expect(first[0]).toMatchObject({ status: 'rejected', error: { code: 'register_approval_invalid', data: { reason: 'variance_mismatch' } } })
      await approvalRow(approval).update({ expires_at: '2020-01-01T00:00:00Z' })
      expect(await post([closing])).toEqual(first)
    })

    it('recovers a required-approval refusal on the closed session with a new command and the same closure id', async () => {
      const closing = closure()
      const refused = await post([closing])
      expect(refused[0]).toMatchObject({ status: 'rejected', error: { code: 'register_approval_required' } })
      const approval = await approve()
      const replacement = { ...closing, id: randomUUID(), payload: { ...closing.payload, approval } }
      expect((await post([replacement]))[0]).toMatchObject({ status: 'applied', register: { closure: {
        serverClosureId: closing.payload.closureId, approvalVerified: true,
      } } })
      expect(await post([closing])).toEqual(refused)
    })

    it('replays applied commands and answers an existing closure before checking a used and expired proof', async () => {
      const approval = await approve()
      const closing = closure(opening.payload, { approval })
      const [applied] = await post([closing])
      expect(applied.status).toBe('applied')
      await approvalRow(approval).update({ expires_at: '2020-01-01T00:00:00Z' })
      expect(await post([closing])).toEqual([{ ...applied, status: 'duplicate' }])
      const retry = { ...closing, id: randomUUID() }
      expect(await post([retry])).toEqual([{ ...applied, id: retry.id }])
      expect((await approvalRow(approval).first()).used_by_command_id).toBe(closing.id)
    })

    it('leaves a proof unused after a number refusal, then uses it for the correct number', async () => {
      const approval = await approve()
      const closing = closure(opening.payload, { approval, number: 2 })
      expect((await post([closing]))[0]).toMatchObject({ status: 'rejected', error: { code: 'register_closure_number_invalid' } })
      expect(await approvalRow(approval).first()).toMatchObject({ used_at: null, used_by_command_id: null, closure_id: null })
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      expect(await knex('tally_register_closure').where({ id: closing.payload.closureId })).toHaveLength(0)
      expect((await knex('tally_register_session').where({ id: opening.payload.sessionId }).first()).approved_by).toBeNull()
      const corrected = { ...closing, id: randomUUID(), payload: { ...closing.payload, number: 1 } }
      expect((await post([corrected]))[0]).toMatchObject({ status: 'applied', register: { closure: { approvalVerified: true } } })
      expect(await approvalRow(approval).first()).toMatchObject({ used_by_command_id: corrected.id, closure_id: closing.payload.closureId })
    })

    it('the closures history returns the stored expected and variance of a closure the store judged', async () => {
      const closing = closure(opening.payload, { tillExpected: { cash: 1500 }, counted: { cash: 1100 } })
      expect((await post([closing]))[0].status).toBe('applied')
      const history = await api.get(`/tally/v1/registers/${opening.payload.registerId}/closures`, { headers })
      expect(history.data.closures).toEqual([expect.objectContaining({ closureId: closing.payload.closureId,
        expected: { cash: 1100 }, variance: { cash: 0 }, tillExpected: { cash: 1500 } })])

      const other = open()
      const legacy = { ...closure(other.payload, { approvedBy: 'recorded-manager' }), version: 2 }
      expect((await post([other, close(other.payload.sessionId), legacy])).map(result => result.status))
        .toEqual(['applied', 'applied', 'applied'])
      const olderHistory = await api.get(`/tally/v1/registers/${other.payload.registerId}/closures`, { headers })
      const [row] = olderHistory.data.closures
      expect(row.closureId).toBe(legacy.payload.closureId)
      expect(row).not.toHaveProperty('expected')
      expect(row).not.toHaveProperty('variance')
    })

    it('keeps contract 2 over-threshold closes unverified and records approvedBy as sent', async () => {
      const closing = { ...closure(opening.payload, { approvedBy: 'recorded-manager' }), version: 2 }
      const [result] = await post([closing])
      expect(result.status).toBe('applied')
      expect(result.register.closure).not.toHaveProperty('approvalVerified')
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      expect(await knex('tally_register_closure').where({ id: closing.payload.closureId }).first())
        .toMatchObject({ approved_by: 'recorded-manager', approval_id: null })
    })

    it('refuses approval in a contract 2 closure as invalid_payload', async () => {
      const approval = await approve()
      const closing = { ...closure(opening.payload, { approval }), version: 2 }
      expect((await post([closing]))[0]).toMatchObject({ status: 'rejected', error: {
        code: 'invalid_payload', message: 'payload.approval: unknown field for register.closure.submit version 2',
      } })
      expect((await approvalRow(approval).first()).used_at).toBeNull()
    })

    it('uses the canonical session when both the approval and closure name a resumed v2 alias', async () => {
      const canonical = { ...open(), version: 2 }
      const alias = { ...open(canonical.payload.registerId), version: 2 }
      const results = await post([canonical, alias, close(alias.payload.sessionId)])
      expect(results.map(result => result.status)).toEqual(['applied', 'applied', 'applied'])
      expect(results[1].register.resumed).toEqual({ fromSessionId: alias.payload.sessionId })
      const closing = closure(alias.payload)
      expect((await post([closing]))[0]).toMatchObject({ status: 'rejected', error: { code: 'register_approval_required',
        data: { sessionId: alias.payload.sessionId, thresholdMinor: 500, variance: { cash: 501 } },
      } })
      const approval = await approve(alias.payload.sessionId)
      const retry = { ...closing, id: randomUUID(), payload: { ...closing.payload, approval } }
      expect((await post([retry]))[0]).toMatchObject({ status: 'applied', register: { closure: { approvalVerified: true } } })
      const row = await approvalRow(approval).first()
      expect(row).toMatchObject({ session_id: canonical.payload.sessionId, used_by_command_id: retry.id })
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      expect(await knex('tally_register_closure').where({ id: closing.payload.closureId }).first())
        .toMatchObject({ session_id: canonical.payload.sessionId, approval_id: row.id })
    })
  },
})
