import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, MedusaError, Modules } from '@medusajs/framework/utils'
import {
  convertDraftOrderWorkflow, createOrderPaymentCollectionWorkflow, createOrderWorkflow, markPaymentCollectionAsPaid,
  type CreateOrderWorkflowInput,
} from '@medusajs/medusa/core-flows'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import { MEDUSA_VERSION } from '../../src/api/tally/v1/versions'
import { TALLY_LEDGER_MODULE } from '../../src/modules/tally-ledger'
import type TallyLedgerModuleService from '../../src/modules/tally-ledger/service'
import { TALLY_REGISTER_MODULE } from '../../src/modules/tally-register'
import type TallyRegisterModuleService from '../../src/modules/tally-register/service'
import type { HeldPayment, RegisterClosureSubmitV7Payload, RegisterClosureSubmitPayload, RegisterSessionOpenPayload, RegisterSessionOpenV2Payload } from '../../src/modules/tally-register/types'
import { commandFingerprint } from '../../src/workflows/tally-order-create/fingerprint'
import { planOrderCreate } from '../../src/workflows/tally-order-create/plan'
import { loadSessionFigures, loadSessionRejected } from '../../src/workflows/tally-register-command/figures'
import { seed } from './seed'

jest.setTimeout(180000)
const openedAt = '2026-01-01T08:00:00.000Z'
const closedAt = '2026-01-01T10:00:00.000Z'
const counters = { lastClosureNumber: 0, perpetualSalesTotalMinor: 0, perpetualRefundsTotalMinor: 0 }

medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app'),
  testSuite: ({ api, getContainer }) => {
    let container: MedusaContainer
    let ledger: TallyLedgerModuleService
    let service: TallyRegisterModuleService
    let headers: Record<string, string>
    beforeEach(async () => {
      container = getContainer()
      ledger = container.resolve(TALLY_LEDGER_MODULE)
      service = container.resolve(TALLY_REGISTER_MODULE)
      const email = 'register-admin@example.com'
      const password = 'integration-test-password'
      const user = await container.resolve(Modules.USER).createUsers({ email })
      const auth = container.resolve(Modules.AUTH)
      const { authIdentity, error } = await auth.register('emailpass', { body: { email, password } })
      expect(error).toBeUndefined()
      await auth.updateAuthIdentities({ id: authIdentity!.id, app_metadata: { user_id: user.id } })
      const login = await api.post('/auth/user/emailpass', { email, password })
      expect(login.status).toBe(200)
      headers = { Authorization: `Bearer ${login.data.token}`, 'X-Tally-Protocol': '1' }
    })
    afterEach(() => jest.restoreAllMocks())

    function command<P>(type: string, payload: P) {
      return { id: randomUUID(), type, version: 1, payload, createdAt: openedAt, deviceId: 'test-register', attempt: 1 }
    }
    function open(registerId: string = randomUUID()) {
      return command('register.session.open', { sessionId: randomUUID(), registerId, openedAt, countedFloatMinor: 100 })
    }
    function close(sessionId: string) {
      return command('register.session.transition', { sessionId, status: 'closed', at: closedAt, counted: { cash: 100 } })
    }
    function closure(session: RegisterSessionOpenPayload, number = 1) {
      return command<RegisterClosureSubmitPayload>('register.closure.submit', {
        closureId: randomUUID(), sessionId: session.sessionId, registerId: session.registerId, number, openedAt, closedAt,
        tillExpected: { cash: 1100 }, counted: { cash: 1100 }, periodSalesTotalMinor: 1000, periodRefundsTotalMinor: 0,
        perpetualSalesTotalMinor: 1000, perpetualRefundsTotalMinor: 0, unsyncedCount: 0, unsyncedTotalMinor: 0,
        softwareVersion: '1.0', orderIds: [], movementIds: [],
      })
    }
    function post(commands: unknown[]) {
      return api.post('/tally/v1/commands', { commands }, { headers, validateStatus: () => true })
    }
    function sale(variantId: string, sessionId?: string, method = 'cash') {
      const clientLineId = randomUUID()
      return { ...command('order.create', {
        clientOrderId: randomUUID(), createdAt: openedAt, currency: 'EUR', pricesIncludeTax: true,
        ...(sessionId ? { sessionId } : {}),
        lines: [{ clientLineId, variantId, quantity: 1, unitPriceMinor: 1000 }],
        subtotalMinor: 840, taxMinor: 160, totalMinor: 1000,
        payments: [{ clientPaymentId: randomUUID(), method, amountMinor: 1000, tenderedMinor: 1200, changeMinor: 200 }],
        display: { currency: 'EUR', exponent: 2, taxInclusive: true, subtotalMinor: 1000,
          discountMinor: 0, taxMinor: 160, totalMinor: 1000, orderDiscountMinor: 0,
          lines: [{ clientLineId, amountMinor: 1000, discounts: [] }] },
        taxByRate: [{ ratePpm: 190000, code: 'VAT', netMinor: 840, taxMinor: 160, grossMinor: 1000 }],
      }), version: 3 }
    }
    function movement(sessionId: string, type: 'paid_in' | 'paid_out' | 'no_sale', amountMinor: number) {
      return command('register.movement.record', { movementId: randomUUID(), sessionId, type, amountMinor,
        reason: 'test movement', createdAt: openedAt })
    }

    it('opens a session: applied with register.session and counters, and a replay is a duplicate with the same register', async () => {
      const batch = [open()]
      const first = await post(batch)
      expect(first.status).toBe(200)
      expect(first.data.results).toEqual([{ id: batch[0].id, status: 'applied', register: {
        session: { id: batch[0].payload.sessionId, status: 'open', expected: { cash: 100 }, salesCount: 0 }, counters,
      } }])
      const replay = await post(batch)
      expect(replay.status).toBe(200)
      expect(replay.data.results).toEqual([{ ...first.data.results[0], status: 'duplicate' }])
    })

    it('a changed payload under the same command id is idempotency_mismatch', async () => {
      const opening = open()
      expect((await post([opening])).data.results[0].status).toBe('applied')
      const response = await post([{ ...opening, payload: { ...opening.payload, countedFloatMinor: 200 } }])
      expect(response.status).toBe(200)
      expect(response.data.results).toEqual([{ id: opening.id, status: 'rejected', error: {
        code: 'idempotency_mismatch', message: `Command ${opening.id} was already used for a different payload.`,
      } }])
    })

    it('a second open for the register is rejected register_session_already_open with data.sessionId, and its replay returns the same data', async () => {
      const opening = open()
      expect((await post([opening])).data.results[0].status).toBe('applied')
      const second = open(opening.payload.registerId)
      const response = await post([second])
      expect(response.status).toBe(200)
      expect(response.data.results[0]).toMatchObject({ id: second.id, status: 'rejected', error: {
        code: 'register_session_already_open', data: { sessionId: opening.payload.sessionId },
      } })
      const replay = await post([second])
      expect(replay.status).toBe(200)
      expect(replay.data.results).toEqual(response.data.results)
    })

    it('a replay of a stored rejection returns the recorded rejection after the state changes, and writes nothing', async () => {
      const opening = open()
      expect((await post([opening])).data.results[0].status).toBe('applied')
      const second = open(opening.payload.registerId)
      const response = await post([second])
      expect(response.status).toBe(200)
      expect(response.data.results[0]).toMatchObject({ id: second.id, status: 'rejected', error: {
        code: 'register_session_already_open', data: { sessionId: opening.payload.sessionId },
      } })
      const [stored] = await ledger.listTallyCommands({ id: second.id })
      expect(stored).toBeDefined()
      expect(stored.status).toBe('rejected')
      const updatedAt = stored.updated_at

      expect((await post([close(opening.payload.sessionId)])).data.results[0].status).toBe('applied')
      const replay = await post([second])
      expect(replay.status).toBe(200)
      expect(replay.data.results).toEqual(response.data.results)

      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      expect(await knex('tally_register_session').where('id', second.payload.sessionId)).toHaveLength(0)
      const [replayed] = await ledger.listTallyCommands({ id: second.id })
      expect(replayed).toBeDefined()
      expect(replayed.status).toBe(stored.status)
      expect(replayed.result).toEqual(stored.result)
      expect(replayed.updated_at).toEqual(updatedAt)
    })

    it('a movement on a closed session is rejected register_session_closed', async () => {
      const opening = open()
      const setup = await post([opening, close(opening.payload.sessionId)])
      expect(setup.data.results.map(result => result.status)).toEqual(['applied', 'applied'])
      const movement = command('register.movement.record', { movementId: randomUUID(), sessionId: opening.payload.sessionId,
        type: 'paid_out', amountMinor: 5, reason: 'payout', createdAt: closedAt })
      const response = await post([movement])
      expect(response.status).toBe(200)
      expect(response.data.results[0]).toMatchObject({ id: movement.id, status: 'rejected', error: { code: 'register_session_closed' } })
    })

    it('closure 1 is applied with closure.serverClosureId and counters; closure 3 is rejected register_closure_number_invalid with data.counters', async () => {
      const opening = open()
      const first = closure(opening.payload)
      const response = await post([opening, close(opening.payload.sessionId), first])
      expect(response.status).toBe(200)
      expect(response.data.results.map(result => result.status)).toEqual(['applied', 'applied', 'applied'])
      const expectedCounters = { ...counters, lastClosureNumber: 1, perpetualSalesTotalMinor: 1000 }
      expect(response.data.results[2]).toEqual({ id: first.id, status: 'applied', register: {
        closure: { serverClosureId: first.payload.closureId, number: 1, expected: { cash: 100 }, variance: { cash: 1000 } }, counters: expectedCounters,
      } })
      const replay = await post([first])
      expect(replay.data.results).toEqual([{ ...response.data.results[2], status: 'duplicate' }])
      const next = open(opening.payload.registerId)
      const invalid = closure(next.payload, 3)
      const rejected = await post([next, close(next.payload.sessionId), invalid])
      expect(rejected.status).toBe(200)
      expect(rejected.data.results[2]).toMatchObject({ id: invalid.id, status: 'rejected', error: {
        code: 'register_closure_number_invalid', data: { counters: expectedCounters },
      } })
      expect((await post([invalid])).data.results).toEqual([rejected.data.results[2]])
    })

    it('a second closure for the session is rejected register_closure_exists with data.closureId', async () => {
      const opening = open()
      const first = closure(opening.payload)
      const setup = await post([opening, close(opening.payload.sessionId), first])
      expect(setup.data.results.map(result => result.status)).toEqual(['applied', 'applied', 'applied'])
      const second = closure(opening.payload, 2)
      const response = await post([second])
      expect(response.status).toBe(200)
      expect(response.data.results[0]).toMatchObject({ id: second.id, status: 'rejected', error: {
        code: 'register_closure_exists', data: { closureId: first.payload.closureId },
      } })
      expect((await post([second])).data.results).toEqual(response.data.results)
    })

    it('a register payload shape error is invalid_payload and is not stored', async () => {
      const opening = open()
      const response = await post([{ ...opening, payload: { ...opening.payload, sessionId: undefined } }])
      expect(response.status).toBe(200)
      expect(response.data.results[0]).toMatchObject({ id: opening.id, status: 'rejected', error: {
        code: 'invalid_payload', message: expect.stringContaining('sessionId'),
      } })
      expect(await ledger.listTallyCommands({ id: opening.id })).toHaveLength(0)
      expect((await post([opening])).data.results[0].status).toBe('applied')
    })

    it('an unsupported register version is rejected unsupported_version with data.register 8 and is not stored', async () => {
      const opening = open()
      const response = await post([{ ...opening, version: 6 }])
      expect(response.status).toBe(200)
      expect(response.data.results[0]).toMatchObject({ id: opening.id, status: 'rejected', error: {
        code: 'unsupported_version', data: { register: 8 },
      } })
      expect(await ledger.listTallyCommands({ id: opening.id })).toHaveLength(0)
      expect((await post([opening])).data.results[0].status).toBe('applied')
    })

    it('order.create and register commands in one batch are both applied', async () => {
      const data = await seed(container)
      const sale = command('order.create', {
        clientOrderId: randomUUID(), createdAt: openedAt, currency: 'EUR', pricesIncludeTax: true,
        lines: [{ clientLineId: randomUUID(), variantId: data.variantA, quantity: 1, unitPriceMinor: 1000 }],
        subtotalMinor: 840, taxMinor: 160, totalMinor: 1000,
        payments: [{ clientPaymentId: randomUUID(), method: 'cash', amountMinor: 1000 }],
      })
      const opening = open()
      const response = await post([sale, opening])
      expect(response.status).toBe(200)
      expect(response.data.results.map(result => [result.id, result.status])).toEqual([[sale.id, 'applied'], [opening.id, 'applied']])
      expect(response.data.results[0].serverRefs.orderId).toEqual(expect.any(String))
      expect(response.data.results[1].register.session.id).toBe(opening.payload.sessionId)
    })

    it('a register write whose ledger completion failed is retried as applied, not refused', async () => {
      const opening = open()
      jest.spyOn(ledger, 'complete').mockRejectedValueOnce(new Error('completion failed'))
      const failed = await post([opening])
      expect(failed.status).toBe(503)
      expect(failed.data).toEqual({ code: 'transient', id: opening.id, message: 'Temporary failure, retry later.' })
      const stored = await service.registerState(opening.payload.registerId)
      expect(stored?.session).toEqual({ id: opening.payload.sessionId, status: 'open' })
      expect(await ledger.listTallyCommands({ id: opening.id })).toHaveLength(0)
      const retry = await post([opening])
      expect(retry.status).toBe(200)
      expect(retry.data.results).toEqual([{ id: opening.id, status: 'applied', register: {
        ...stored, session: { ...stored!.session, expected: { cash: 100 }, salesCount: 0 },
      } }])
      expect((await post([opening])).data.results).toEqual([{ ...retry.data.results[0], status: 'duplicate' }])
    })

    it('/info lists order.create 1 to 9, register 1, 2, 3, order.refund 1, the approval threshold and plugin contract 5', async () => {
      const response = await api.get('/tally/v1/info', { headers })
      expect(response.status).toBe(200)
      expect(response.data).toEqual({
        contracts: { 'order.create': [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 17], register: [1, 2, 3, 4, 5, 7, 8], 'order.refund': [1, 2], 'payment.outcomes': [1], sync: [1] },
        taxRounding: { granularity: 'per_order', mode: 'half_away_from_zero' },
        registerApproval: { thresholdMinor: 500 },
        saleChannel: { id: expect.stringMatching(/^sc_/) },
        lineTax: { none: false, classes: false },
        coupons: true,
        cashRounding: true,
        chargeTaxMode: true,
        pluginContract: 42,
        pluginVersion: require('../../package.json').version,
        medusaVersion: MEDUSA_VERSION,
        customerDisplay: { v: 1, iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }, { urls: 'stun:stun.l.google.com:19302' }], snapshot: 1 },
        terminal: { provider: 'stripe', currency: [] },
        storeTime: expect.any(String),
      })
    })

    describe('register v2 open', () => {
      function openV2(deviceId: string, payload: Partial<RegisterSessionOpenV2Payload> = {}) {
        const opening = open()
        return { ...opening, version: 2, deviceId, payload: { ...opening.payload, ...payload } }
      }

      it('after a resume, a sale naming the alias counts in the register read and the next register result, with no warning', async () => {
        const data = await seed(container)
        const opening = openV2('till-a')
        const resumed = openV2('till-a', { registerId: opening.payload.registerId })
        expect((await post([opening, resumed])).data.results.map(result => result.status)).toEqual(['applied', 'applied'])
        const result = (await post([sale(data.variantB, resumed.payload.sessionId)])).data.results[0]
        expect(result.status).toBe('applied')
        expect(result).not.toHaveProperty('warnings')
        const read = await api.get(`/tally/v1/registers/${opening.payload.registerId}`, { headers })
        expect(read.data.session).toMatchObject({ id: opening.payload.sessionId, expected: { cash: 1100 }, salesCount: 1 })
        const next = (await post([movement(opening.payload.sessionId, 'paid_in', 50)])).data.results[0]
        expect(next).toMatchObject({ status: 'applied', register: { session: { expected: { cash: 1150 }, salesCount: 1 } } })
        const again = (await post([openV2('till-a', { registerId: opening.payload.registerId })])).data.results[0]
        expect(again).toMatchObject({ status: 'applied', register: { session: { expected: { cash: 1150 }, salesCount: 1 } } })
      })

      it('GET /tally/v1/register-names gives each named till its newest name, the latest opened first; 401 without auth', async () => {
        const at = (hour: number) => ({ openedAt: `2026-01-01T${String(hour).padStart(2, '0')}:00:00.000Z` })
        const opened = await post([
          // The newer name arrives first: openedAt decides, not the order of arrival.
          openV2('till-a', { ...at(11), deviceName: ' Front ' }), openV2('till-a', { ...at(9), deviceName: 'Old front' }),
          openV2('till-a', at(13)),
          openV2('till-b', { ...at(12), deviceName: 'Back' }),
          openV2('till-c', at(14)),
          openV2('legacy', { ...at(16), deviceName: 'Legacy' }),
          openV2('till-e', { ...at(17), deviceName: 'Deleted' }),
        ])
        expect(opened.data.results.map(result => result.status)).toEqual(Array(7).fill('applied'))
        await container.resolve(ContainerRegistrationKeys.PG_CONNECTION)('tally_register_session')
          .where({ device_id: 'till-e' }).update({ deleted_at: new Date() })
        const read = await api.get('/tally/v1/register-names', { headers: { ...headers, Origin: 'http://localhost' } })
        expect(read.status).toBe(200)
        expect(read.headers['access-control-allow-origin']).toBe('http://localhost')
        expect(read.data).toEqual({ registers: [{ id: 'till-b', name: 'Back' }, { id: 'till-a', name: 'Front' }] })
        expect((await api.get('/tally/v1/register-names', { validateStatus: () => true })).status).toBe(401)
      })

      it('a sale naming a session the store never saw is applied with the register_session_unknown warning', async () => {
        const data = await seed(container)
        const sessionId = randomUUID()
        const order = sale(data.variantB, sessionId)
        const result = (await post([order])).data.results[0]
        expect(result.status).toBe('applied')
        expect(result.warnings).toEqual([{ code: 'register_session_unknown', sessionId }])
        const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
        expect(await knex('order').where({ id: result.serverRefs.orderId }).first()).toMatchObject({
          metadata: { tally_session_id: sessionId, tally_client_id: order.payload.clientOrderId },
        })
        expect((await post([order])).data.results).toEqual([{ ...result, status: 'duplicate' }])
      })

      it('a sale applied before its session opens counts on that session once the open arrives', async () => {
        const data = await seed(container)
        const opening = openV2('till-a')
        const result = (await post([sale(data.variantB, opening.payload.sessionId)])).data.results[0]
        expect(result.status).toBe('applied')
        expect(result.warnings).toEqual([{ code: 'register_session_unknown', sessionId: opening.payload.sessionId }])
        expect((await post([opening])).data.results[0].status).toBe('applied')
        const read = await api.get(`/tally/v1/registers/${opening.payload.registerId}`, { headers })
        expect(read.data.session).toMatchObject({ id: opening.payload.sessionId, expected: { cash: 1100 }, salesCount: 1 })
      })

      it('a sale naming a superseded session is applied with no warning', async () => {
        const data = await seed(container)
        const opening = openV2('till-a')
        const takeover = openV2('till-b', { registerId: opening.payload.registerId, supersedes: opening.payload.sessionId })
        expect((await post([opening, takeover])).data.results.map(result => result.status)).toEqual(['applied', 'applied'])
        const result = (await post([sale(data.variantB, opening.payload.sessionId)])).data.results[0]
        expect(result.status).toBe('applied')
        expect(result).not.toHaveProperty('warnings')
      })

      it('a rejected sale naming an alias is included in the live rejected summary', async () => {
        const data = await seed(container)
        const opening = openV2('till-a')
        const resumed = openV2('till-a', { registerId: opening.payload.registerId })
        expect((await post([opening, resumed])).data.results.map(result => result.status)).toEqual(['applied', 'applied'])
        const order = sale(data.variantB, resumed.payload.sessionId)
        const planned = planOrderCreate(order.payload as Parameters<typeof planOrderCreate>[0], {
          customer: null, commandId: order.id, salesChannelId: data.channelId,
          region: { id: data.regionId, currency_code: 'eur', country_codes: ['de', 'dk'] },
          location: { id: data.berlinId, address: { address_1: 'Alexanderplatz 1', city: 'Berlin', country_code: 'de', postal_code: '10178' } },
          variants: { [data.variantB]: { id: data.variantB } },
        })
        if (!planned.ok) throw new Error('Expected a plan')
        const { result: draft } = await createOrderWorkflow(container).run({ input: planned.plan.draftOrder as unknown as CreateOrderWorkflowInput })
        await convertDraftOrderWorkflow(container).run({ input: { id: draft.id } })
        const { result: [collection] } = await createOrderPaymentCollectionWorkflow(container).run({
          input: { order_id: draft.id, amount: order.payload.totalMinor / 100 },
        })
        await markPaymentCollectionAsPaid(container).run({ input: { order_id: draft.id, payment_collection_id: collection.id } })
        await container.resolve(Modules.PAYMENT).updatePaymentCollections(collection.id, { status: 'partially_captured' })
        const parked = await post([order])
        expect([parked.status, parked.data]).toEqual([409, { code: 'needs_admin', id: order.id, reason: 'admin_check',
          message: 'A manager must check this sale in the store admin.' }])
        const script = require('../../.medusa/server/src/scripts/tally-ledger-resolve') as typeof import('../../src/scripts/tally-ledger-resolve')
        await script.default({ container, args: [order.id, 'reject'] })
        const read = await api.get(`/tally/v1/registers/${opening.payload.registerId}`, { headers })
        expect(read.data.session).toMatchObject({ expected: { cash: 100 }, salesCount: 0,
          rejected: { count: 1, byMethod: { cash: 1000 } } })
      })

      it('a v2 open with a deviceName is applied with the plain session result', async () => {
        const opening = openV2('till-a', { deviceName: 'Till A' })
        const fingerprint = commandFingerprint(opening as never)
        const response = await post([opening])
        expect(response.status).toBe(200)
        expect(response.data.results).toEqual([{ id: opening.id, status: 'applied', register: {
          session: { id: opening.payload.sessionId, status: 'open', expected: { cash: 100 }, salesCount: 0 }, counters,
        } }])
        const [stored] = await ledger.listTallyCommands({ id: opening.id })
        expect(stored.fingerprint).toBe(fingerprint)
      })

      it('the same device opening a fresh session id resumes: applied with the live session, openedAt, openingFloatMinor, expected, salesCount and resumed; its replay is duplicate', async () => {
        const data = await seed(container)
        const opening = openV2('till-a', { deviceName: 'Till A' })
        expect((await post([opening])).data.results[0].status).toBe('applied')
        expect((await post([sale(data.variantB, opening.payload.sessionId), movement(opening.payload.sessionId, 'paid_in', 50)]))
          .data.results.map(result => result.status)).toEqual(['applied', 'applied'])
        const resumed = openV2('till-a', { registerId: opening.payload.registerId, openedAt: closedAt, countedFloatMinor: 999 })
        const response = await post([resumed])
        expect(response.status).toBe(200)
        expect(response.data.results).toEqual([{ id: resumed.id, status: 'applied', register: {
          session: { id: opening.payload.sessionId, status: 'open', openedAt, openingFloatMinor: 100,
            expected: { cash: 1150 }, salesCount: 1 }, counters, resumed: { fromSessionId: resumed.payload.sessionId },
        } }])
        const replay = await post([resumed])
        expect(replay.status).toBe(200)
        expect(replay.data.results).toEqual([{ ...response.data.results[0], status: 'duplicate' }])
      })

      it('another device is refused register_session_already_open with sessionId, registerId, openedAt, status, deviceId and deviceName', async () => {
        const opening = openV2('till-a', { deviceName: '  Till A  ' })
        expect((await post([opening])).data.results[0].status).toBe('applied')
        const second = openV2('till-b', { registerId: opening.payload.registerId })
        const response = await post([second])
        expect(response.status).toBe(200)
        expect(response.data.results).toEqual([{ id: second.id, status: 'rejected', error: {
          code: 'register_session_already_open', message: 'This register already has an open session.',
          data: { sessionId: opening.payload.sessionId, registerId: opening.payload.registerId, openedAt,
            status: 'open', deviceId: 'till-a', deviceName: 'Till A' },
        } }])
      })

      it('supersedes naming the live session is applied with register.superseded, and GET /tally/v1/registers/:id then shows the new session', async () => {
        const opening = openV2('till-a', { deviceName: 'Till A' })
        expect((await post([opening])).data.results[0].status).toBe('applied')
        const takeover = openV2('till-b', { registerId: opening.payload.registerId, deviceName: 'Till B',
          supersedes: opening.payload.sessionId, openedAt: closedAt, countedFloatMinor: 200 })
        const response = await post([takeover])
        expect(response.status).toBe(200)
        const session = { id: takeover.payload.sessionId, status: 'open', expected: { cash: 200 }, salesCount: 0 }
        expect(response.data.results).toEqual([{ id: takeover.id, status: 'applied', register: {
          session, counters, superseded: { sessionId: opening.payload.sessionId, openedAt, deviceId: 'till-a', deviceName: 'Till A' },
        } }])
        const read = await api.get(`/tally/v1/registers/${opening.payload.registerId}`, { headers })
        expect(read.status).toBe(200)
        expect(read.data).toEqual({ session, counters })
      })

      it("closure, then an open from another device, then the first till's closed transition, through the command endpoint", async () => {
        const opening = openV2('till-a', { deviceName: 'Till A' })
        expect((await post([opening])).data.results[0].status).toBe('applied')
        const next = openV2('till-b', { registerId: opening.payload.registerId, deviceName: 'Till B',
          supersedes: opening.payload.sessionId, openedAt: closedAt, countedFloatMinor: 200 })
        const steps = [closure(opening.payload), next, { ...close(opening.payload.sessionId), version: 2 }]
        const results: Record<string, any>[] = []
        for (const step of steps) results.push((await post([step])).data.results[0])
        expect(results.map(result => result.status)).toEqual(['applied', 'applied', 'applied'])
        expect(results[1].register).not.toHaveProperty('superseded')
        expect(results[2].register.session).toMatchObject({ id: opening.payload.sessionId, status: 'closed' })
        expect(JSON.stringify(results)).not.toContain('register_session_superseded')
        const read = await api.get(`/tally/v1/registers/${opening.payload.registerId}`, { headers })
        expect(read.data.session).toMatchObject({ id: next.payload.sessionId, status: 'open' })
      })

      it('after a take-over, a v2 movement on the superseded session is rejected register_session_superseded with the take-over data, is final, and the new session is unchanged', async () => {
        const opening = openV2('till-a', { deviceName: 'Till A' })
        expect((await post([opening])).data.results[0].status).toBe('applied')
        const takeover = openV2('till-b', { registerId: opening.payload.registerId, deviceName: 'Till B',
          supersedes: opening.payload.sessionId, openedAt: closedAt, countedFloatMinor: 200 })
        expect((await post([takeover])).data.results[0].status).toBe('applied')
        const before = await api.get(`/tally/v1/registers/${opening.payload.registerId}`, { headers })
        const payout = { ...movement(opening.payload.sessionId, 'paid_out', 50), version: 2 }
        const fingerprint = commandFingerprint(payout as never)
        const response = await post([payout])
        expect(response.status).toBe(200)
        expect(response.data.results).toEqual([{ id: payout.id, status: 'rejected', error: {
          code: 'register_session_superseded', message: 'This register session was taken over by another till.',
          data: { sessionId: opening.payload.sessionId, supersededAt: closedAt, newSessionId: takeover.payload.sessionId,
            deviceId: takeover.deviceId, deviceName: 'Till B' },
        } }])
        const [stored] = await ledger.listTallyCommands({ id: payout.id })
        expect(stored.status).toBe('rejected')
        expect(stored.fingerprint).toBe(fingerprint)
        const replay = await post([payout])
        expect(replay.status).toBe(200)
        expect(replay.data.results).toEqual(response.data.results)
        const after = await api.get(`/tally/v1/registers/${opening.payload.registerId}`, { headers })
        expect(after.status).toBe(200)
        expect(after.data).toEqual(before.data)
        expect(after.data.session).toMatchObject({ id: takeover.payload.sessionId, status: 'open' })
        expect(await service.listTallyRegisterMovements({ session_id: opening.payload.sessionId })).toHaveLength(0)
      })

      it('after a take-over, a v1 movement on a session opened at v2 is rejected register_session_superseded with the take-over data', async () => {
        const opening = openV2('till-a', { deviceName: 'Till A' })
        expect((await post([opening])).data.results[0].status).toBe('applied')
        const takeover = openV2('till-b', { registerId: opening.payload.registerId, deviceName: 'Till B',
          supersedes: opening.payload.sessionId, openedAt: closedAt })
        expect((await post([takeover])).data.results[0].status).toBe('applied')
        const payout = movement(opening.payload.sessionId, 'paid_out', 50)
        const response = await post([payout])
        expect(response.status).toBe(200)
        expect(response.data.results).toEqual([{ id: payout.id, status: 'rejected', error: {
          code: 'register_session_superseded', message: 'This register session was taken over by another till.',
          data: { sessionId: opening.payload.sessionId, supersededAt: closedAt, newSessionId: takeover.payload.sessionId,
            deviceId: takeover.deviceId, deviceName: 'Till B' },
        } }])
      })

      it('after a take-over, a v1 movement on a session opened at v1 is rejected register_session_superseded with the take-over data', async () => {
        const opening = open()
        expect((await post([opening])).data.results[0].status).toBe('applied')
        const takeover = openV2('till-b', { registerId: opening.payload.registerId, deviceName: 'Till B',
          supersedes: opening.payload.sessionId, openedAt: closedAt })
        expect((await post([takeover])).data.results[0].status).toBe('applied')
        const payout = movement(opening.payload.sessionId, 'paid_out', 50)
        const response = await post([payout])
        expect(response.status).toBe(200)
        expect(response.data.results).toEqual([{ id: payout.id, status: 'rejected', error: {
          code: 'register_session_superseded', message: 'This register session was taken over by another till.',
          data: { sessionId: opening.payload.sessionId, supersededAt: closedAt, newSessionId: takeover.payload.sessionId,
            deviceId: takeover.deviceId, deviceName: 'Till B' },
        } }])
      })

      it('a v1 open over a live v2 session is refused with data { sessionId } only', async () => {
        const opening = openV2('test-register', { deviceName: 'Till A' })
        expect((await post([opening])).data.results[0].status).toBe('applied')
        const second = open(opening.payload.registerId)
        const response = await post([second])
        expect(response.status).toBe(200)
        expect(response.data.results).toEqual([{ id: second.id, status: 'rejected', error: {
          code: 'register_session_already_open', message: 'This register already has an open session.',
          data: { sessionId: opening.payload.sessionId },
        } }])
      })

      it('a v1 open with deviceName is invalid_payload naming the field, and is not stored', async () => {
        const opening = open()
        const response = await post([{ ...opening, payload: { ...opening.payload, deviceName: 'Till A' } }])
        expect(response.status).toBe(200)
        expect(response.data.results).toEqual([{ id: opening.id, status: 'rejected', error: {
          code: 'invalid_payload', message: 'payload.deviceName: unknown field for register.session.open version 1',
        } }])
        expect(await ledger.listTallyCommands({ id: opening.id })).toHaveLength(0)
      })
    })

    it('records and voids a movement and replays every result through the ledger', async () => {
      const opening = open()
      const movement = command('register.movement.record', { movementId: randomUUID(), sessionId: opening.payload.sessionId,
        type: 'paid_out', amountMinor: 5, reason: 'payout', createdAt: openedAt })
      const voiding = command('register.movement.void', { movementId: randomUUID(), sessionId: opening.payload.sessionId,
        voids: movement.payload.movementId, createdAt: openedAt })
      const batch = [opening, movement, voiding]
      const response = await post(batch)
      expect(response.status).toBe(200)
      expect(response.data.results.map(result => result.status)).toEqual(['applied', 'applied', 'applied'])
      expect((await post(batch)).data.results).toEqual(response.data.results.map(result => ({ ...result, status: 'duplicate' })))
    })

    it('a split sale adds only its cash part, net of change, to the session\'s expected cash, and its external part to external', async () => {
      const data = await seed(container)
      const opening = open()
      const order = sale(data.variantB, opening.payload.sessionId)
      const split = { ...order, payload: { ...order.payload, payments: [
        { clientPaymentId: randomUUID(), method: 'external', amountMinor: 600, reference: 'card-1' },
        { clientPaymentId: randomUUID(), method: 'cash', amountMinor: 400, tenderedMinor: 500, changeMinor: 100 },
      ] } }
      const response = await post([opening, split])
      expect(response.status).toBe(200)
      expect(response.data.results.map(result => result.status)).toEqual(['applied', 'applied'])
      const read = await api.get(`/tally/v1/registers/${opening.payload.registerId}`, { headers })
      expect(read.status).toBe(200)
      expect(read.data.session.expected).toEqual({ cash: opening.payload.countedFloatMinor + 400, external: 600 })
    })

    it('live expected counts every completed order carrying the sessionId, plus float and movements', async () => {
      const data = await seed(container)
      const opening = open()
      const sessionId = opening.payload.sessionId
      const cash = sale(data.variantB, sessionId)
      const external = sale(data.variantB, sessionId, 'external')
      const unrelated = sale(data.variantB, randomUUID())
      const paidIn = movement(sessionId, 'paid_in', 200)
      const paidOut = movement(sessionId, 'paid_out', 50)
      const voided = movement(sessionId, 'paid_out', 70)
      const voiding = command('register.movement.void', { movementId: randomUUID(), sessionId,
        voids: voided.payload.movementId, createdAt: openedAt })
      const counting = command('register.session.transition', { sessionId, status: 'counting', at: closedAt })
      const batch = [opening, cash, external, unrelated, paidIn, paidOut, voided, voiding,
        movement(sessionId, 'no_sale', 0), counting]
      const response = await post(batch)
      expect(response.status).toBe(200)
      expect(response.data.results.map(result => result.status)).toEqual(batch.map(() => 'applied'))
      expect(response.data.results.filter(result => result.register).map(result => result.register.session)).toEqual([
        { id: sessionId, status: 'open', expected: { cash: 100 }, salesCount: 0 },
        ...[1300, 1250, 1180, 1250, 1250].map(cash => ({
          id: sessionId, status: 'open', expected: { cash, external: 1000 }, salesCount: 2,
        })),
        { id: sessionId, status: 'counting', expected: { cash: 1250, external: 1000 }, salesCount: 2 },
      ])
      expect((await post([opening, paidIn])).data.results).toEqual([
        { ...response.data.results[0], status: 'duplicate' }, { ...response.data.results[4], status: 'duplicate' },
      ])
    })

    it('the register read lists a rejected sale with no retry as session.rejected, live and after the closure, and leaves expected unchanged', async () => {
      const data = await seed(container)
      const opening = open()
      const { sessionId, registerId } = opening.payload
      const order = sale(data.variantB, sessionId)
      expect((await post([opening])).data.results[0].status).toBe('applied')
      const planned = planOrderCreate(order.payload as Parameters<typeof planOrderCreate>[0], {
        customer: null, commandId: order.id, salesChannelId: data.channelId,
        region: { id: data.regionId, currency_code: 'eur', country_codes: ['de', 'dk'] },
        location: { id: data.berlinId, address: { address_1: 'Alexanderplatz 1', city: 'Berlin', country_code: 'de', postal_code: '10178' } },
        variants: { [data.variantB]: { id: data.variantB } },
      })
      if (!planned.ok) throw new Error('Expected a plan')
      const { result: draft } = await createOrderWorkflow(container).run({ input: planned.plan.draftOrder as unknown as CreateOrderWorkflowInput })
      await convertDraftOrderWorkflow(container).run({ input: { id: draft.id } })
      const { result: [collection] } = await createOrderPaymentCollectionWorkflow(container).run({
        input: { order_id: draft.id, amount: order.payload.totalMinor / 100 },
      })
      await markPaymentCollectionAsPaid(container).run({ input: { order_id: draft.id, payment_collection_id: collection.id } })
      await container.resolve(Modules.PAYMENT).updatePaymentCollections(collection.id, { status: 'partially_captured' })
      const parked = await post([order])
      expect([parked.status, parked.data]).toEqual([409, { code: 'needs_admin', id: order.id, reason: 'admin_check',
        message: 'A manager must check this sale in the store admin.' }])
      expect(await ledger.retrieveTallyCommand(order.id)).toMatchObject({ status: 'needs_admin' })
      const script = require('../../.medusa/server/src/scripts/tally-ledger-resolve') as typeof import('../../src/scripts/tally-ledger-resolve')
      await script.default({ container, args: [order.id, 'reject'] })
      const live = await api.get(`/tally/v1/registers/${registerId}`, { headers })
      expect(live.data.session.rejected).toEqual({ count: 1, byMethod: { cash: 1000 } })
      expect(live.data.session.expected).toEqual({ cash: 100 })
      expect(live.data.session.salesCount).toBe(0)
      const submission = closure(opening.payload)
      submission.payload.orderIds = [order.payload.clientOrderId]
      const closed = await post([close(sessionId), submission])
      expect(closed.status).toBe(200)
      expect(closed.data.results.map(result => result.status)).toEqual(['applied', 'applied'])
      const read = await api.get(`/tally/v1/registers/${registerId}`, { headers })
      expect(read.data.session.rejected).toEqual({ count: 1, byMethod: { cash: 1000 } })
      expect(read.data.session.expected).toEqual({ cash: 100 })
    })

    it('a rejected session sale and its retry count cash once in the live and closed figures', async () => {
      const data = await seed(container)
      const opening = open()
      const sessionId = opening.payload.sessionId
      const order = sale(data.variantB, sessionId)
      expect((await post([opening])).data.results[0].status).toBe('applied')
      const planned = planOrderCreate(order.payload as Parameters<typeof planOrderCreate>[0], {
        customer: null, commandId: order.id, salesChannelId: data.channelId,
        region: { id: data.regionId, currency_code: 'eur', country_codes: ['de', 'dk'] },
        location: { id: data.berlinId, address: { address_1: 'Alexanderplatz 1', city: 'Berlin', country_code: 'de', postal_code: '10178' } },
        variants: { [data.variantB]: { id: data.variantB } },
      })
      if (!planned.ok) throw new Error('Expected a plan')
      const { result: draft } = await createOrderWorkflow(container).run({ input: planned.plan.draftOrder as unknown as CreateOrderWorkflowInput })
      await convertDraftOrderWorkflow(container).run({ input: { id: draft.id } })
      const { result: [collection] } = await createOrderPaymentCollectionWorkflow(container).run({
        input: { order_id: draft.id, amount: order.payload.totalMinor / 100 },
      })
      await markPaymentCollectionAsPaid(container).run({ input: { order_id: draft.id, payment_collection_id: collection.id } })
      await container.resolve(Modules.PAYMENT).updatePaymentCollections(collection.id, { status: 'partially_captured' })
      const parked = await post([order])
      expect([parked.status, parked.data]).toEqual([409, { code: 'needs_admin', id: order.id, reason: 'admin_check',
        message: 'A manager must check this sale in the store admin.' }])
      expect(await ledger.retrieveTallyCommand(order.id)).toMatchObject({ status: 'needs_admin' })
      const script = require('../../.medusa/server/src/scripts/tally-ledger-resolve') as typeof import('../../src/scripts/tally-ledger-resolve')
      await script.default({ container, args: [order.id, 'reject'] })
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      expect(await knex('order').where({ id: draft.id }).first()).toMatchObject({ status: 'canceled', metadata: {
        tally_rejected: true, tally_session_id: sessionId, tally_payments: order.payload.payments,
      } })
      expect(await loadSessionFigures(container, sessionId)).toEqual({ expected: { cash: 100 }, salesCount: 0 })
      const rejectedRead = await api.get(`/tally/v1/registers/${opening.payload.registerId}`, { headers })
      expect(rejectedRead.data.session.rejected).toEqual({ count: 1, byMethod: { cash: 1000 } })
      const retry = await post([{ ...order, id: randomUUID() }])
      expect([retry.status, retry.data.results[0].status]).toEqual([200, 'applied'])
      expect(retry.data.results[0].serverRefs.orderId).not.toBe(draft.id)
      expect(await loadSessionFigures(container, sessionId)).toEqual({ expected: { cash: 1100 }, salesCount: 1 })
      const retryRead = await api.get(`/tally/v1/registers/${opening.payload.registerId}`, { headers })
      expect(retryRead.data.session).not.toHaveProperty('rejected')
      const applied = await knex('order').where({ id: retry.data.results[0].serverRefs.orderId }).first()
      expect(applied.metadata).not.toHaveProperty('tally_rejected')
      const submission = closure(opening.payload)
      submission.payload.orderIds = [order.payload.clientOrderId]
      const closed = await post([close(sessionId), submission])
      expect(closed.status).toBe(200)
      expect(closed.data.results.map(result => result.status)).toEqual(['applied', 'applied'])
      expect(closed.data.results[1].register.closure).toMatchObject({ expected: { cash: 1100 }, variance: { cash: 0 } })
    })

    it('rejecting a new command for a sale marks only its parked order, and the order an admin canceled by hand still counts once', async () => {
      const data = await seed(container)
      const opening = open()
      const sessionId = opening.payload.sessionId
      const first = sale(data.variantB, sessionId)
      const applied = await post([opening, first])
      expect(applied.data.results.map(result => result.status)).toEqual(['applied', 'applied'])
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      const handCanceled = applied.data.results[1].serverRefs.orderId
      await knex('order').where({ id: handCanceled }).update({ status: 'canceled' })
      expect(await loadSessionFigures(container, sessionId)).toEqual({ expected: { cash: 1100 }, salesCount: 1 })
      const order = { ...first, id: randomUUID() }
      const planned = planOrderCreate(order.payload as Parameters<typeof planOrderCreate>[0], {
        customer: null, commandId: order.id, salesChannelId: data.channelId,
        region: { id: data.regionId, currency_code: 'eur', country_codes: ['de', 'dk'] },
        location: { id: data.berlinId, address: { address_1: 'Alexanderplatz 1', city: 'Berlin', country_code: 'de', postal_code: '10178' } },
        variants: { [data.variantB]: { id: data.variantB } },
      })
      if (!planned.ok) throw new Error('Expected a plan')
      const { result: draft } = await createOrderWorkflow(container).run({ input: planned.plan.draftOrder as unknown as CreateOrderWorkflowInput })
      await convertDraftOrderWorkflow(container).run({ input: { id: draft.id } })
      const { result: [collection] } = await createOrderPaymentCollectionWorkflow(container).run({
        input: { order_id: draft.id, amount: order.payload.totalMinor / 100 },
      })
      await markPaymentCollectionAsPaid(container).run({ input: { order_id: draft.id, payment_collection_id: collection.id } })
      await container.resolve(Modules.PAYMENT).updatePaymentCollections(collection.id, { status: 'partially_captured' })
      const parked = await post([order])
      expect([parked.status, parked.data]).toEqual([409, { code: 'needs_admin', id: order.id, reason: 'admin_check',
        message: 'A manager must check this sale in the store admin.' }])
      expect(await ledger.retrieveTallyCommand(order.id)).toMatchObject({ status: 'needs_admin', needs_admin_reason: { orderId: draft.id } })
      const script = require('../../.medusa/server/src/scripts/tally-ledger-resolve') as typeof import('../../src/scripts/tally-ledger-resolve')
      await script.default({ container, args: [order.id, 'reject'] })
      expect(await knex('order').where({ id: draft.id }).first()).toMatchObject({ status: 'canceled', metadata: { tally_rejected: true } })
      const kept = await knex('order').where({ id: handCanceled }).first()
      expect(kept.status).toBe('canceled')
      expect(kept.metadata).not.toHaveProperty('tally_rejected')
      expect(await loadSessionFigures(container, sessionId)).toEqual({ expected: { cash: 1100 }, salesCount: 1 })
      const submission = closure(opening.payload)
      submission.payload.orderIds = [first.payload.clientOrderId]
      const closed = await post([close(sessionId), submission])
      expect(closed.data.results.map(result => result.status)).toEqual(['applied', 'applied'])
      expect(closed.data.results[1].register.closure).toMatchObject({ expected: { cash: 1100 }, variance: { cash: 0 } })
    })

    it('a failed order.create leaves no session order or cash figure, and its retry counts the sale once', async () => {
      const data = await seed(container)
      const opening = open()
      const sessionId = opening.payload.sessionId
      const order = sale(data.variantB, sessionId)
      expect((await post([opening])).data.results[0].status).toBe('applied')
      const before = await loadSessionFigures(container, sessionId)
      expect(before).toEqual({ expected: { cash: 100 }, salesCount: 0 })
      jest.spyOn(container.resolve(Modules.ORDER), 'completeOrder').mockRejectedValueOnce(new Error('complete probe'))
      expect((await post([order])).status).toBe(503)
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      expect(await knex('order').whereRaw("metadata->>'tally_client_id' = ?", [order.payload.clientOrderId])).toEqual([])
      expect(await loadSessionFigures(container, sessionId)).toEqual(before)
      const retry = await post([order])
      expect([retry.status, retry.data.results[0].status]).toEqual([200, 'applied'])
      expect(await loadSessionFigures(container, sessionId)).toEqual({ expected: { cash: 1100 }, salesCount: 1 })
    })

    describe('payments across register sessions', () => {
      const pg = () => container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      async function applied(commands: unknown[]) {
        const response = await post(commands)
        expect(response.status).toBe(200)
        expect(response.data.results.map(result => result.status)).toEqual(commands.map(() => 'applied'))
        return response.data.results
      }
      async function openDrawer(registerId?: string) {
        const opening = open(registerId)
        opening.payload.countedFloatMinor = 1100
        if (registerId) opening.payload.openedAt = closedAt
        await applied([opening])
        return opening.payload
      }
      const payment = (amountMinor: number, method = 'cash'): HeldPayment => ({ clientPaymentId: randomUUID(), method, amountMinor })
      function splitSale(variant: string, sessionId: string, payments: (HeldPayment & { sessionId?: string })[], version = 17) {
        const order = sale(variant, sessionId)
        return { ...order, version, payload: { ...order.payload, payments } }
      }
      function submit(session: RegisterSessionOpenPayload, counted: Record<string, number>, fields: Partial<RegisterClosureSubmitV7Payload>) {
        const closing = closure(session)
        return { ...closing, version: 7, payload: { ...closing.payload, openedAt: session.openedAt, counted, tillExpected: counted, ...fields } }
      }
      async function settle(session: RegisterSessionOpenPayload, counted: Record<string, number>, fields: Partial<RegisterClosureSubmitV7Payload> = {}, version = 7) {
        const closing = { ...submit(session, counted, fields), version }
        const [, result] = await applied([close(session.sessionId), closing])
        const row = await pg()('tally_register_closure').where({ id: closing.payload.closureId }).first()
        expect(result.register.closure).toMatchObject({ expected: row.expected, variance: row.variance })
        expect((await loadSessionFigures(container, session.sessionId))?.expected).toEqual(row.expected)
        return row
      }

      it.each([[3, 1000], [3, 400], [7, 1000], [7, 400]])('L1: contract %i excludes a late sale with %i in cash', async (version, cash) => {
        const session = await openDrawer()
        const { variantB } = await seed(container)
        const payments = cash === 1000 ? [payment(cash)] : [payment(cash), payment(600, 'external')]
        await applied([splitSale(variantB, session.sessionId, payments)])
        const row = await settle(session, { cash: 1100 }, {}, version)
        expect(row.expected).toEqual({ cash: 1100 })
        expect(row.variance).toEqual({ cash: 0 })
        expect(row.approval_id).toBeNull()
      })

      it.each([[2100, 0], [2500, 1]])('L2: counted %i with unsyncedCount %i uses only the listed sale, including on replay', async (cash, unsyncedCount) => {
        const session = await openDrawer()
        const { variantB } = await seed(container)
        const listed = sale(variantB, session.sessionId)
        const late = splitSale(variantB, session.sessionId, [payment(400)])
        const p = late.payload
        Object.assign(p, { subtotalMinor: 336, taxMinor: 64, totalMinor: 400 })
        p.lines[0].unitPriceMinor = 400
        Object.assign(p.display, { subtotalMinor: 400, taxMinor: 64, totalMinor: 400 })
        p.display.lines[0].amountMinor = 400
        Object.assign(p.taxByRate[0], { netMinor: 336, taxMinor: 64, grossMinor: 400 })
        await applied([listed, late])
        const fields = { closureId: randomUUID(), orderIds: [listed.payload.clientOrderId], unsyncedCount, unsyncedTotalMinor: unsyncedCount * 400 }
        const row = await settle(session, { cash }, fields)
        expect(row.expected).toEqual({ cash: 2100 })
        expect(row.variance).toEqual({ cash: cash - 2100 })
        const storedRow = () => pg()('tally_register_closure as c').where({ id: row.id }).first(pg().raw('c::text as contents'))
        const before = await storedRow()
        await applied([sale(variantB, session.sessionId)])
        const [repeat] = await applied([submit(session, { cash }, fields)])
        expect(repeat.register.closure).toMatchObject({ expected: row.expected, variance: row.variance })
        expect(await storedRow()).toEqual(before)
        expect((await loadSessionFigures(container, session.sessionId, { orderIds: [], movementIds: [] }))?.expected).toEqual(row.expected)
      })

      it('L3: a listed cash sale needs approval for its shortfall, with missing and refused ids contributing nothing', async () => {
        const session = await openDrawer()
        const { variantB } = await seed(container)
        const listed = sale(variantB, session.sessionId), refused = sale(variantB, session.sessionId)
        const [, placed] = await applied([listed, refused])
        await pg()('order').where({ id: placed.serverRefs.orderId }).update({ status: 'canceled',
          metadata: pg().raw("metadata || '{\"tally_rejected\":true}'::jsonb") })
        const fields = { closureId: randomUUID(), orderIds: [listed.payload.clientOrderId, refused.payload.clientOrderId, randomUUID()] }
        const counted = { cash: 1100 }, variance = { cash: -1000 }
        const response = await post([close(session.sessionId), submit(session, counted, fields)])
        expect(response.data.results[1]).toMatchObject({ status: 'rejected', error: { code: 'register_approval_required', data: { variance } } })
        const auth = await api.post('/tally/v1/register-approvals', { sessionId: session.sessionId, variance,
          email: 'register-admin@example.com', password: 'integration-test-password' }, { headers })
        const row = await settle(session, counted, { ...fields, approval: auth.data.approval })
        expect(row).toMatchObject({ expected: { cash: 2100 }, variance, approval_id: expect.any(String) })
      })

      it('L4: an unlisted paid-in and a listed paid-out with an unlisted void contribute nothing', async () => {
        const session = await openDrawer()
        const { sessionId } = session
        const payout = movement(sessionId, 'paid_out', 200)
        await applied([movement(sessionId, 'paid_in', 300), payout, command('register.movement.void', {
          movementId: randomUUID(), sessionId, voids: payout.payload.movementId, createdAt: openedAt })])
        expect(await settle(session, { cash: 1100 }, { movementIds: [payout.payload.movementId] }))
          .toMatchObject({ expected: { cash: 1100 }, variance: { cash: 0 } })
      })

      it('L5: sessionless payments follow listed orders, including legacy sales and sales in another session', async () => {
        const session = await openDrawer(), other = await openDrawer()
        const { variantB } = await seed(container)
        const legacy = sale(variantB)
        const { display, taxByRate, ...payload } = legacy.payload
        const external = sale(variantB, other.sessionId, 'external')
        await applied([{ ...legacy, version: 1, payload }, external])
        const counted = { cash: 2100, external: 1000 }
        expect(await settle(session, counted, { orderIds: [legacy.payload.clientOrderId, external.payload.clientOrderId] }))
          .toMatchObject({ expected: counted, variance: { cash: 0, external: 0 } })
      })

      it.each([true, false])('L6: a payment on the next session’s sale counts only when held (held=%s)', async held => {
        const first = await openDrawer()
        await applied([close(first.sessionId)])
        const next = await openDrawer(first.registerId)
        const { variantB } = await seed(container)
        const paid = payment(600)
        const [placed] = await applied([splitSale(variantB, next.sessionId, [{ ...paid, sessionId: first.sessionId }, { ...payment(400), sessionId: next.sessionId }])])
        const warn = jest.spyOn(container.resolve(ContainerRegistrationKeys.LOGGER), 'warn')
        const counted = { cash: held ? 1700 : 1100 }
        expect(await settle(first, counted, { heldPayments: held ? [paid] : [] })).toMatchObject({ expected: counted, variance: { cash: 0 } })
        expect(warn.mock.calls).toEqual(held ? [] : [[`Closure for session ${first.sessionId} omitted payments on 1 other order(s): ${placed.serverRefs.orderId}`]])
      })

      it('L7: a listed refund reduces expected cash even when its late sale is unlisted', async () => {
        const session = await openDrawer()
        const { variantA } = await seed(container)
        const [placed] = await applied([sale(variantA, session.sessionId)])
        const orderId = placed.serverRefs.orderId as string
        const { data: [stored] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'order',
          fields: ['items.id'], filters: { id: orderId } })
        const clientRefundId = randomUUID()
        await applied([command('order.refund', { clientRefundId, orderId, registerId: session.registerId, sessionId: session.sessionId,
          lines: [{ orderLineId: stored.items![0]!.id, quantity: 1, restock: false }], shippingMinor: 0, adjustmentMinor: 0,
          totalMinor: 1000, destination: 'original_method', reason: 'Returned sale', createdAt: openedAt })])
        expect(await settle(session, { cash: 100 }, { refundIds: [clientRefundId], periodRefundsTotalMinor: 1000 }))
          .toMatchObject({ expected: { cash: 100 }, variance: { cash: 0 } })
      })

      async function resume(session: RegisterSessionOpenPayload) {
        const alias = { ...open(session.registerId), version: 2 }
        const [result] = await applied([alias])
        expect(result.register.resumed).toEqual({ fromSessionId: alias.payload.sessionId })
        return { ...session, sessionId: alias.payload.sessionId }
      }

      it.each([[7, 3400], [7, 2100], [3, 3400]])('M1: contract %i with %i counted keeps earlier cash at the approval gate', async (version, cash) => {
        const session = await openDrawer()
        const { variantB } = await seed(container)
        await applied([sale(variantB, session.sessionId), movement(session.sessionId, 'paid_in', 300)])
        const alias = await resume(session)
        const last = sale(variantB, alias.sessionId)
        await applied([last])
        const fields = { orderIds: [last.payload.clientOrderId] }
        if (cash === 2100) {
          const closing = submit(alias, { cash }, fields)
          const response = await post([close(alias.sessionId), closing])
          expect(response.data.results[1]).toMatchObject({ status: 'rejected',
            error: { code: 'register_approval_required', data: { variance: { cash: -1300 } } } })
          expect(await pg()('tally_register_closure').where({ id: closing.payload.closureId }).first()).toBeUndefined()
        } else {
          expect(await settle(version === 3 ? session : alias, { cash }, fields, version))
            .toMatchObject({ expected: { cash }, variance: { cash: 0 } })
        }
      })

      it('M2: warns only about omitted sales and payments received from the resume onwards', async () => {
        const session = await openDrawer(), other = await openDrawer()
        const { variantB } = await seed(container)
        const [early] = await applied([sale(variantB, session.sessionId)])
        const alias = await resume(session)
        const [late, foreign] = await applied([sale(variantB, alias.sessionId), splitSale(variantB, other.sessionId,
          [{ ...payment(600), sessionId: alias.sessionId }, payment(400)])])
        // Put both sales in the same millisecond, on opposite sides of the strict cutoff.
        await pg().raw(`update tally_register_session_alias set created_at = date_trunc('milliseconds', created_at)
          + interval '500 microseconds' where id = ?`, [alias.sessionId])
        await pg().raw(`update "order" o set created_at = case when o.id = ? then a.created_at - interval '1 microsecond'
          else a.created_at end from tally_register_session_alias a where a.id = ? and o.id in (?, ?)`,
        [early.serverRefs.orderId, alias.sessionId, early.serverRefs.orderId, late.serverRefs.orderId])
        const warn = jest.spyOn(container.resolve(ContainerRegistrationKeys.LOGGER), 'warn')
        expect(await settle(alias, { cash: 2100 })).toMatchObject({ expected: { cash: 2100 }, variance: { cash: 0 } })
        expect(warn.mock.calls).toEqual([[`Closure for session ${alias.sessionId} omitted 1 session order(s): ${late.serverRefs.orderId}`],
          [`Closure for session ${alias.sessionId} omitted payments on 1 other order(s): ${foreign.serverRefs.orderId}`]])
      })

      it('M3: each resume includes sales from every preceding session id', async () => {
        const session = await openDrawer()
        const { variantB } = await seed(container)
        await applied([sale(variantB, session.sessionId)])
        const first = await resume(session)
        await applied([sale(variantB, first.sessionId)])
        const second = await resume(session)
        const last = sale(variantB, second.sessionId)
        await applied([last])
        expect(await settle(second, { cash: 4100 }, { orderIds: [last.payload.clientOrderId] }))
          .toMatchObject({ expected: { cash: 4100 }, variance: { cash: 0 } })
        expect((await loadSessionFigures(container, session.sessionId))?.salesCount).toBe(3)
      })

      it.each(['before', 'listed after', 'claimed elsewhere'])('M4: cash refund %s the resume', async timing => {
        const session = await openDrawer()
        const { variantA } = await seed(container)
        const [placed] = await applied([sale(variantA, session.sessionId)])
        const orderId = placed.serverRefs.orderId as string
        const { data: [stored] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'order',
          fields: ['items.id'], filters: { id: orderId } })
        const clientRefundId = randomUUID()
        if (timing === 'listed after') await resume(session)
        await applied([command('order.refund', { clientRefundId, orderId, registerId: session.registerId, sessionId: session.sessionId,
          lines: [{ orderLineId: stored.items![0]!.id, quantity: 1, restock: false }], shippingMinor: 0, adjustmentMinor: 0,
          totalMinor: 1000, destination: 'original_method', reason: 'Returned sale', createdAt: openedAt })])
        if (timing === 'claimed elsewhere') await settle(await openDrawer(), { cash: 100 }, { refundIds: [clientRefundId] })
        const orderIds: string[] = []
        if (timing !== 'listed after') {
          const alias = await resume(session)
          const last = sale(variantA, alias.sessionId)
          await applied([last])
          orderIds.push(last.payload.clientOrderId)
        }
        const cash = timing === 'before' ? 2100 : timing === 'listed after' ? 1100 : 3100
        expect(await settle(session, { cash }, { orderIds, refundIds: timing === 'listed after' ? [clientRefundId] : [],
          periodRefundsTotalMinor: 1000 })).toMatchObject({ expected: { cash }, variance: { cash: 0 } })
        expect((await loadSessionFigures(container, session.sessionId))?.refundsTotalMinor).toBe(1000)
      })

      it.each([true, false])('M5: earlier cash movements respect a later void (void=%s)', async voided => {
        const session = await openDrawer()
        const entry = movement(session.sessionId, voided ? 'paid_in' : 'paid_out', voided ? 300 : 200)
        await applied([entry])
        const alias = await resume(session)
        if (voided) await applied([command('register.movement.void', { sessionId: alias.sessionId, movementId: randomUUID(),
          voids: entry.payload.movementId, createdAt: openedAt })])
        const warn = jest.spyOn(container.resolve(ContainerRegistrationKeys.LOGGER), 'warn')
        const cash = voided ? 1100 : 900
        expect(await settle(alias, { cash })).toMatchObject({ expected: { cash }, variance: { cash: 0 } })
        expect(warn).not.toHaveBeenCalled()
      })

      it.each([false, true])('M6: a payment received on another drawer’s sale counts once (held=%s)', async held => {
        const session = await openDrawer(), other = await openDrawer()
        const { variantB } = await seed(container)
        const paid = payment(600)
        await applied([splitSale(variantB, other.sessionId, [{ ...paid, sessionId: session.sessionId }, payment(400)])])
        await resume(session)
        const warn = jest.spyOn(container.resolve(ContainerRegistrationKeys.LOGGER), 'warn')
        expect(await settle(session, { cash: 1700 }, { heldPayments: held ? [paid] : [] }))
          .toMatchObject({ expected: { cash: 1700 }, variance: { cash: 0 } })
        expect((await loadSessionFigures(container, session.sessionId))?.salesCount).toBe(0)
        expect(warn).not.toHaveBeenCalled()
      })

      it.each(['listed', 'legacy', 'refused'])('M7: an earlier %s sale keeps its contribution', async kind => {
        const session = await openDrawer()
        const { variantB } = await seed(container)
        const order = kind === 'legacy' ? sale(variantB, session.sessionId)
          : splitSale(variantB, session.sessionId, [{ ...payment(1000), sessionId: session.sessionId }])
        const [placed] = await applied([order])
        if (kind === 'refused') await pg()('order').where({ id: placed.serverRefs.orderId }).update({ status: 'canceled',
          metadata: pg().raw("metadata || '{\"tally_rejected\":true}'::jsonb") })
        const alias = await resume(session)
        const cash = kind === 'refused' ? 1100 : 2100
        expect(await settle(alias, { cash }, { orderIds: kind === 'listed' ? [order.payload.clientOrderId] : [] }))
          .toMatchObject({ expected: { cash }, variance: { cash: 0 } })
        expect((await loadSessionFigures(container, session.sessionId))?.salesCount).toBe(kind === 'refused' ? 0 : 1)
        if (kind === 'refused') expect(await loadSessionRejected(container, alias.sessionId)).toEqual({ count: 1, byMethod: { cash: 1000 } })
      })

      it('M8: a sale arriving after close leaves the resumed drawer’s later reading unchanged', async () => {
        const session = await openDrawer()
        const { variantB } = await seed(container)
        await applied([sale(variantB, session.sessionId), movement(session.sessionId, 'paid_in', 300)])
        const alias = await resume(session), listed = sale(variantB, alias.sessionId)
        await applied([listed])
        expect(await settle(session, { cash: 3400 }, { orderIds: [listed.payload.clientOrderId] }))
          .toMatchObject({ expected: { cash: 3400 }, variance: { cash: 0 } })
        await applied([sale(variantB, session.sessionId)])
        expect(await loadSessionFigures(container, alias.sessionId)).toEqual({ expected: { cash: 3400 }, variance: { cash: 0 }, salesCount: 2 })
      })

      it('M9: a listed sale counts each payment naming the alias', async () => {
        const session = await openDrawer(), alias = await resume(session)
        const { variantB } = await seed(container)
        const order = splitSale(variantB, session.sessionId, [400, 600].map(amount => ({ ...payment(amount), sessionId: alias.sessionId })))
        await applied([order])
        expect(await settle(session, { cash: 2100 }, { orderIds: [order.payload.clientOrderId] }))
          .toMatchObject({ expected: { cash: 2100 }, variance: { cash: 0 } })
        expect((await loadSessionFigures(container, alias.sessionId))?.salesCount).toBe(1)
      })

      it('M10: only an applied close warns, naming outstanding cash movements and at most twenty sales', async () => {
        const session = await openDrawer()
        const { sessionId } = session
        const { variantB } = await seed(container)
        const sales = await applied(Array.from({ length: 21 }, () => sale(variantB, sessionId)))
        const paidIn = movement(sessionId, 'paid_in', 300), paidOut = movement(sessionId, 'paid_out', 200)
        const voided = movement(sessionId, 'paid_in', 100), listed = movement(sessionId, 'paid_in', 100)
        await applied([paidIn, paidOut, voided, listed, movement(sessionId, 'no_sale', 0), command('register.movement.void',
          { movementId: randomUUID(), sessionId, voids: voided.payload.movementId, createdAt: openedAt })])
        const fields = { movementIds: [listed.payload.movementId] }
        const warn = jest.spyOn(container.resolve(ContainerRegistrationKeys.LOGGER), 'warn')
        const refused = await post([close(sessionId), submit(session, { cash: 0 }, fields)])
        expect(refused.data.results[1]).toMatchObject({ status: 'rejected', error: { code: 'register_approval_required' } })
        expect(warn).not.toHaveBeenCalled()
        await applied([submit(session, { cash: 1200 }, fields)])
        const ids = sales.map(row => row.serverRefs.orderId).sort().slice(0, 20)
        const movements = [paidIn.payload.movementId, paidOut.payload.movementId].sort()
        expect(warn.mock.calls).toEqual([[`Closure for session ${sessionId} omitted 21 session order(s): ${ids.join(', ')}`],
          [`Closure for session ${sessionId} omitted 2 cash movement(s): ${movements.join(', ')}`]])
      })

      it('M10: a failed warning query still returns an applied closure', async () => {
        const session = await openDrawer()
        const client = pg().client
        const query = client.query.bind(client)
        let failed = false
        jest.spyOn(client, 'query').mockImplementation((connection, statement) => {
          if ((statement as { sql?: string }).sql?.includes('count(*) over () as total')) {
            failed = true
            return Promise.reject(new Error('warning query failed'))
          }
          return query(connection, statement)
        })
        expect(await settle(session, { cash: 1100 })).toMatchObject({ expected: { cash: 1100 }, variance: { cash: 0 } })
        expect(failed).toBe(true)
      })

      it('N1/N4: only the first closure counts a listed sale, including when backfill marks it refused', async () => {
        const first = await openDrawer(), second = await openDrawer()
        const { variantB } = await seed(container)
        const order = sale(variantB, second.sessionId)
        const [placed] = await applied([order])
        const orderId = placed.serverRefs.orderId
        const fields = { orderIds: [order.payload.clientOrderId] }, counted = { cash: 2100 }, variance = { cash: 1000 }
        const firstRow = await settle(first, counted, fields)
        expect(await loadSessionFigures(container, second.sessionId)).toEqual({ expected: counted, salesCount: 1 })
        const closing = submit(second, counted, fields)
        const response = await post([close(second.sessionId), closing])
        expect(response.data.results[1]).toMatchObject({ status: 'rejected', error: { code: 'register_approval_required', data: { variance } } })
        const auth = await api.post('/tally/v1/register-approvals', { sessionId: second.sessionId, variance,
          email: 'register-admin@example.com', password: 'integration-test-password' }, { headers })
        const approved = { ...closing, id: randomUUID(), payload: { ...closing.payload, approval: auth.data.approval } }
        const [stored] = await applied([approved])
        expect(stored.register.closure).toMatchObject({ expected: { cash: 1100 }, variance, approvalVerified: true })
        expect(await loadSessionFigures(container, first.sessionId)).toEqual({ expected: counted, salesCount: 1, variance: { cash: 0 } })
        expect(await loadSessionFigures(container, second.sessionId)).toEqual({ expected: { cash: 1100 }, salesCount: 0, variance })

        await pg()('order').where({ id: orderId }).update({ status: 'canceled' })
        await pg()('tally_command').where({ id: order.id }).update({ status: 'rejected', result: { error: {
          code: 'platform_error', data: { platformCode: 'TALLY_ADMIN_REJECTED', orderId } } } })
        const info = jest.spyOn(container.resolve(ContainerRegistrationKeys.LOGGER), 'info')
        const script = require('../../.medusa/server/src/scripts/tally-ledger-backfill-rejected') as typeof import('../../src/scripts/tally-ledger-backfill-rejected')
        for (const args of [[], ['apply']]) {
          info.mockClear()
          await script.default({ container, args })
          expect(info).toHaveBeenCalledWith(`tally_ledger_backfill_rejected: session ${first.sessionId} (closed): expected cash 2100 -> 1100; salesCount 1 -> 0; variance cash 0 -> 1000; orders ${orderId}`)
          expect(info).toHaveBeenCalledWith(`tally_ledger_backfill_rejected: session ${second.sessionId} (closed): expected cash 1100 -> 1100; salesCount 0 -> 0; variance cash 1000 -> 1000; orders ${orderId}`)
        }
        expect(await loadSessionRejected(container, first.sessionId)).toEqual({ count: 1, byMethod: { cash: 1000 } })
        expect(await loadSessionRejected(container, second.sessionId)).toEqual({ count: 0, byMethod: {} })
        const [resent] = await applied([submit(first, counted, { ...fields, closureId: firstRow.id })])
        expect(resent.register.closure).toMatchObject({ expected: counted, variance: { cash: 0 } })
      })

      it('N2: a closure filed under an alias counts its own listed sale under both session ids', async () => {
        const session = await openDrawer(), alias = await resume(session)
        const { variantB } = await seed(container)
        const order = sale(variantB, alias.sessionId)
        await applied([order])
        await settle(alias, { cash: 2100 }, { orderIds: [order.payload.clientOrderId] })
        for (const { sessionId } of [session, alias]) {
          expect(await loadSessionFigures(container, sessionId)).toEqual({ expected: { cash: 2100 }, salesCount: 1, variance: { cash: 0 } })
        }
      })

      it.each([0, 400])('N3: the named payment follows its session when %i is sessionless', async sessionless => {
        const first = await openDrawer(), second = await openDrawer()
        const { variantB } = await seed(container)
        const named = { ...payment(1000 - sessionless), sessionId: second.sessionId }
        const order = splitSale(variantB, second.sessionId, sessionless ? [named, payment(sessionless)] : [named])
        await applied([order])
        const fields = { orderIds: [order.payload.clientOrderId] }
        expect((await settle(first, { cash: 1100 + sessionless }, fields)).expected).toEqual({ cash: 1100 + sessionless })
        const expected = { cash: 2100 - sessionless }
        await settle(second, expected, fields)
        expect(await loadSessionFigures(container, second.sessionId)).toEqual({ expected, salesCount: sessionless ? 0 : 1, variance: { cash: 0 } })
      })

      async function cashRefund(session: RegisterSessionOpenPayload, orderId: string) {
        const { data: [stored] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'order',
          fields: ['items.id'], filters: { id: orderId } })
        const clientRefundId = randomUUID()
        await applied([command('order.refund', { clientRefundId, orderId, registerId: session.registerId, sessionId: session.sessionId,
          lines: [{ orderLineId: stored.items![0]!.id, quantity: 1, restock: false }], shippingMinor: 0, adjustmentMinor: 0,
          totalMinor: 1000, destination: 'original_method', reason: 'Returned sale', createdAt: openedAt })])
        return clientRefundId
      }

      async function refusedAtTen(session: RegisterSessionOpenPayload, fields: Partial<RegisterClosureSubmitV7Payload>) {
        const closing = submit(session, { cash: 2100 }, fields)
        const response = await post([close(session.sessionId), closing])
        expect(response.data.results[1]).toMatchObject({ status: 'rejected',
          error: { code: 'register_approval_required', data: { variance: { cash: 1000 } } } })
        return closing
      }

      async function refused(session: RegisterSessionOpenPayload, cash: number, difference: number, fields: Partial<RegisterClosureSubmitV7Payload>) {
        const response = await post([close(session.sessionId), submit(session, { cash }, fields)])
        expect(response.data.results[1]).toMatchObject({ status: 'rejected',
          error: { code: 'register_approval_required', data: { variance: { cash: difference } } } })
      }

      async function approved(session: RegisterSessionOpenPayload, cash: number, difference: number, fields: Partial<RegisterClosureSubmitV7Payload>) {
        const closing = submit(session, { cash }, fields), variance = { cash: difference }
        const auth = await api.post('/tally/v1/register-approvals', { sessionId: session.sessionId, variance,
          email: 'register-admin@example.com', password: 'integration-test-password' }, { headers })
        const [stored] = await applied([{ ...closing, payload: { ...closing.payload, approval: auth.data.approval } }])
        expect(stored.register.closure).toMatchObject({ expected: { cash: cash - difference }, variance })
      }

      // Both closures read after the fact: the reopened session under each of its ids.
      async function reads(ids: RegisterSessionOpenPayload[], cash: number, salesCount: number, counted = cash) {
        for (const { sessionId } of ids) {
          expect(await loadSessionFigures(container, sessionId)).toMatchObject({ expected: { cash }, salesCount, variance: { cash: counted - cash } })
        }
      }

      // What a reopened session received before the reopening belongs to its closure, listed or not: the first closure that has it counts it.
      // P3 pins a limit the README names: a sale unfinished at that close counts only in a later reading.
      it.each(['the reopened session', 'the reopened session, listing it,', 'the other session'])('P1: a sale from before the reopening that another closure lists, %s closed first', async first => {
        const session = await openDrawer(), other = await openDrawer()
        const { variantB } = await seed(container)
        const order = sale(variantB, session.sessionId)
        await applied([order])
        const alias = await resume(session), fields = { orderIds: [order.payload.clientOrderId] }
        const [winner, loser] = first === 'the other session' ? [other, alias] : [alias, other]
        await settle(winner, { cash: 2100 }, first === 'the reopened session' ? {} : fields)
        await refused(loser, 2100, 1000, loser === other ? fields : {})
        await settle(loser, { cash: 1100 }, loser === other ? fields : {})
        await reads(winner === alias ? [session, alias] : [other], 2100, 1)
        await reads(loser === alias ? [session, alias] : [other], 1100, 0)
      })

      it('P2: a refund from before the reopening that a later closure names stays with the reopened session', async () => {
        const session = await openDrawer(), other = await openDrawer()
        const { variantA } = await seed(container)
        const [placed] = await applied([sale(variantA, session.sessionId)])
        const refundIds = [await cashRefund(session, placed.serverRefs.orderId as string)]
        const alias = await resume(session)
        const row = await settle(alias, { cash: 1100 }, { refundIds: [] })
        await refused(other, 100, -1000, { refundIds })
        await settle(other, { cash: 1100 }, { refundIds })
        await reads([session, alias], 1100, 1)
        await reads([other], 1100, 0)
        expect(await pg()('tally_register_closure').where({ id: row.id }).first()).toEqual(row)
      })

      it('P3: a sale unfinished at the reopened session’s close stops it at +10.00 without a warning and counts later', async () => {
        const session = await openDrawer()
        const { variantB } = await seed(container)
        const [placed] = await applied([sale(variantB, session.sessionId)])
        const order = () => pg()('order').where({ id: placed.serverRefs.orderId })
        await order().update({ status: 'draft', is_draft_order: true })
        const alias = await resume(session)
        const warn = jest.spyOn(container.resolve(ContainerRegistrationKeys.LOGGER), 'warn')
        const closing = await refusedAtTen(alias, {}), variance = { cash: 1000 }
        const auth = await api.post('/tally/v1/register-approvals', { sessionId: alias.sessionId, variance,
          email: 'register-admin@example.com', password: 'integration-test-password' }, { headers })
        const [stored] = await applied([{ ...closing, id: randomUUID(), payload: { ...closing.payload, approval: auth.data.approval } }])
        expect(stored.register.closure).toMatchObject({ expected: { cash: 1100 }, variance })
        expect(warn).not.toHaveBeenCalled()
        await order().update({ status: 'completed', is_draft_order: false })
        expect(await loadSessionFigures(container, session.sessionId)).toEqual({ expected: { cash: 2100 }, salesCount: 1, variance: { cash: 0 } })
      })

      // The status is written by hand, as in Q3.
      it('P3: a refund unfinished at the reopened session’s close comes off its later reading', async () => {
        const session = await openDrawer()
        const { variantA } = await seed(container)
        const [placed] = await applied([sale(variantA, session.sessionId)])
        const refund = () => pg()('tally_refund').where({ client_refund_id: clientRefundId })
        const clientRefundId = await cashRefund(session, placed.serverRefs.orderId as string)
        await refund().update({ status: 'needs_admin' })
        const alias = await resume(session)
        expect(await settle(alias, { cash: 2100 }, { refundIds: [] })).toMatchObject({ expected: { cash: 2100 }, variance: { cash: 0 } })
        await refund().update({ status: 'applied' })
        expect(await loadSessionFigures(container, session.sessionId)).toMatchObject({ expected: { cash: 1100 }, variance: { cash: 1000 } })
      })

      it('P4: a sale listed by an earlier contract 1 closure does not count again', async () => {
        const first = await openDrawer(), second = await openDrawer()
        const { variantB } = await seed(container)
        const order = sale(variantB, second.sessionId), orderIds = [order.payload.clientOrderId]
        await applied([order])
        const old = closure(first)
        await applied([close(first.sessionId), { ...old, version: 1, payload: { ...old.payload, openedAt: first.openedAt, orderIds } }])
        expect((await pg()('tally_register_closure').where({ session_id: first.sessionId }).first()).expected).toBeNull()
        await refusedAtTen(second, { orderIds })
      })

      it.each(['refund', 'movement'])('P5: a %s received exactly at the reopening does not count unlisted', async kind => {
        const session = await openDrawer()
        const { variantA } = await seed(container)
        const [placed] = await applied([sale(variantA, session.sessionId)])
        const entry = movement(session.sessionId, 'paid_in', 300)
        const id = kind === 'refund' ? await cashRefund(session, placed.serverRefs.orderId as string) : entry.payload.movementId
        if (kind === 'movement') await applied([entry])
        const alias = await resume(session)
        const { rowCount } = await pg().raw(`update ${kind === 'refund' ? 'tally_refund' : 'tally_register_movement'} r set created_at = a.created_at
          from tally_register_session_alias a where a.id = ? and r.${kind === 'refund' ? 'client_refund_id' : 'id'} = ?`, [alias.sessionId, id])
        expect(rowCount).toBe(1)
        expect(await settle(alias, { cash: 2100 }, { refundIds: [] })).toMatchObject({ expected: { cash: 2100 }, variance: { cash: 0 } })
      })

      it('Q1: a refund another closure named before the reopened session closed stays with that closure', async () => {
        const session = await openDrawer(), other = await openDrawer()
        const { variantA } = await seed(container)
        const [placed] = await applied([sale(variantA, session.sessionId)])
        const refundIds = [await cashRefund(session, placed.serverRefs.orderId as string)]
        const alias = await resume(session)
        await settle(other, { cash: 100 }, { refundIds })
        await settle(alias, { cash: 2100 }, { refundIds: [] })
        await reads([session, alias], 2100, 1)
        await reads([other], 100, 0)
      })

      it('Q2: a sale unfinished at the reopened session’s close counts there later, not at the closure that lists it', async () => {
        const session = await openDrawer(), other = await openDrawer()
        const { variantB } = await seed(container)
        const order = sale(variantB, session.sessionId), fields = { orderIds: [order.payload.clientOrderId] }
        const [placed] = await applied([order])
        const row = () => pg()('order').where({ id: placed.serverRefs.orderId })
        await row().update({ status: 'draft', is_draft_order: true })
        const alias = await resume(session)
        await settle(alias, { cash: 1100 })
        await row().update({ status: 'completed', is_draft_order: false })
        await refused(other, 2100, 1000, fields)
        await settle(other, { cash: 1100 }, fields)
        await reads([session, alias], 2100, 1, 1100)
        await reads([other], 1100, 0)
      })

      // The status is written by hand. No command finishes a refund on a session with a closure (Q9); only the order lock lost at the
      // very end of a run, after its last check, leaves this state.
      it('Q3: a refund unfinished at the reopened session’s close comes off there later, not off the closure that names it', async () => {
        const session = await openDrawer(), other = await openDrawer()
        const { variantA } = await seed(container)
        const [placed] = await applied([sale(variantA, session.sessionId)])
        const refundIds = [await cashRefund(session, placed.serverRefs.orderId as string)]
        const row = () => pg()('tally_refund').where({ client_refund_id: refundIds[0] })
        await row().update({ status: 'needs_admin' })
        const alias = await resume(session)
        await settle(alias, { cash: 2100 }, { refundIds: [] })
        await row().update({ status: 'applied' })
        await refused(other, 100, -1000, { refundIds })
        await settle(other, { cash: 1100 }, { refundIds })
        await reads([session, alias], 1100, 1, 2100)
        await reads([other], 1100, 0)
      })

      it('Q9: a refund the reopened session’s close left unfinished can only finish on an open session, which then counts it', async () => {
        const session = await openDrawer(), other = await openDrawer()
        const { variantA } = await seed(container)
        const [placed] = await applied([sale(variantA, session.sessionId)])
        const workflow = require('../../.medusa/server/src/workflows/tally-order-refund/workflow') as typeof import('../../src/workflows/tally-order-refund/workflow')
        const { default: script } = require('../../.medusa/server/src/scripts/tally-ledger-resolve') as typeof import('../../src/scripts/tally-ledger-resolve')
        jest.spyOn(workflow, 'receiveStep').mockRejectedValueOnce(new Error('receive probe'))
        await expect(cashRefund(session, placed.serverRefs.orderId as string)).rejects.toThrow()
        const row = () => pg()('tally_refund').where({ order_id: placed.serverRefs.orderId }).first()
        const { command_id: id, client_refund_id: refundId } = await row()
        expect(await row()).toMatchObject({ status: 'needs_admin', session_id: session.sessionId, money_started_at: null })
        const alias = await resume(session)
        await settle(alias, { cash: 2100 }, { refundIds: [] })

        await script({ container, args: [id, 'resume'] } as never).catch(() => undefined)
        expect(await row()).toMatchObject({ status: 'needs_admin', session_id: session.sessionId, money_started_at: null })
        expect((await ledger.retrieveTallyCommand(id)).needs_admin_reason).toMatchObject({ reason: 'session_closed' })
        await reads([session, alias], 2100, 1)

        await script({ container, args: [id, 'move', other.sessionId] } as never)
        expect(await row()).toMatchObject({ status: 'applied', session_id: other.sessionId })
        await refused(other, 1100, 1000, { refundIds: [refundId] })
        await settle(other, { cash: 100 }, { refundIds: [refundId] })
        await reads([session, alias], 2100, 1)
        await reads([other], 100, 0)
      })

      // A limit by decision (README, "Known limit for a refund that was finished before the register was opened again"): the store can't tell this
      // honest late payout from the same refund paid twice, so the next close stops too. Changing these figures is a decision, not a fix.
      it('Q10: a refund finished before the reopening but paid out after its close stops both closes, at +10.00 and at -10.00', async () => {
        const session = await openDrawer(), other = await openDrawer()
        const { variantA } = await seed(container)
        const [placed] = await applied([sale(variantA, session.sessionId)])
        const refundIds = [await cashRefund(session, placed.serverRefs.orderId as string)]
        const alias = await resume(session)
        await refused(alias, 2100, 1000, { refundIds: [] })
        await approved(alias, 2100, 1000, { refundIds: [] })
        await reads([session, alias], 1100, 1, 2100)
        await refused(other, 100, -1000, { refundIds })
        await approved(other, 100, -1000, { refundIds })
        await reads([other], 1100, 0, 100)
        await reads([session, alias], 1100, 1, 2100)
      })

      it.each(['sale after', 'sale exactly at', 'refund exactly at'])('Q4: a %s the reopening goes to the closure that has it', async kind => {
        const session = await openDrawer(), other = await openDrawer()
        const { variantA } = await seed(container)
        const early = kind === 'sale after' ? await resume(session) : null
        const order = sale(variantA, session.sessionId)
        const [placed] = await applied([order])
        const orderId = placed.serverRefs.orderId as string
        const refundIds = kind === 'refund exactly at' ? [await cashRefund(session, orderId)] : []
        const alias = early ?? await resume(session)
        if (!early) await pg().raw(`update ${refundIds.length ? 'tally_refund' : '"order"'} r set created_at = a.created_at
          from tally_register_session_alias a where a.id = ? and r.id = (${refundIds.length ? 'select id from tally_refund where client_refund_id = ?' : '?'})`,
        [alias.sessionId, refundIds[0] ?? orderId])
        const [kept, taken] = refundIds.length ? [2100, 100] : [1100, 2100]
        await settle(alias, { cash: kept }, { refundIds: [] })
        await settle(other, { cash: taken }, refundIds.length ? { refundIds } : { orderIds: [order.payload.clientOrderId] })
        await reads([session, alias], kept, refundIds.length ? 1 : 0)
        await reads([other], taken, refundIds.length ? 0 : 1)
      })

      it('Q4: a closure that lists a sale of a reopened session still open counts it', async () => {
        const session = await openDrawer(), other = await openDrawer()
        const { variantB } = await seed(container)
        const order = sale(variantB, session.sessionId)
        await applied([order])
        const alias = await resume(session)
        await settle(other, { cash: 2100 }, { orderIds: [order.payload.clientOrderId] })
        expect(await loadSessionFigures(container, alias.sessionId)).toEqual({ expected: { cash: 2100 }, salesCount: 1 })
        await settle(alias, { cash: 1100 })
        await reads([session, alias], 1100, 0)
        await reads([other], 2100, 1)
      })

      it.each(['first', 'newer'])('Q5: a sale between two reopenings, stored under the session’s %s id, stays with it', async id => {
        const session = await openDrawer(), other = await openDrawer()
        const { variantB } = await seed(container)
        const between = await resume(session)
        const order = sale(variantB, (id === 'first' ? session : between).sessionId), fields = { orderIds: [order.payload.clientOrderId] }
        await applied([order])
        const alias = await resume(session)
        await settle(alias, { cash: 2100 })
        await refused(other, 2100, 1000, fields)
        await settle(other, { cash: 1100 }, fields)
        await reads([session, between, alias], 2100, 1)
        await reads([other], 1100, 0)
      })

      it('Q6: a payment that names the other session stays there when the reopened session keeps the sale', async () => {
        const session = await openDrawer(), other = await openDrawer()
        const { variantB } = await seed(container)
        const order = splitSale(variantB, session.sessionId, [{ ...payment(600), sessionId: other.sessionId }, payment(400)])
        await applied([order])
        const alias = await resume(session)
        await settle(alias, { cash: 1500 })
        await settle(other, { cash: 1700 }, { orderIds: [order.payload.clientOrderId] })
        await reads([session, alias], 1500, 1)
        await reads([other], 1700, 0)
      })

      it.each(['first', 'newer'])('Q7: backfill takes a refused sale under the session’s %s id off the reopened closure only', async id => {
        const session = await openDrawer(), other = await openDrawer(), stranger = await openDrawer()
        const { variantB } = await seed(container)
        const between = await resume(session)
        const order = sale(variantB, (id === 'first' ? session : between).sessionId)
        const [placed] = await applied([order])
        const orderId = placed.serverRefs.orderId
        // Reopened after the sale and closed first, but the sale is not its own: it takes nothing from the session that has it.
        await settle(await resume(stranger), { cash: 1100 })
        const alias = await resume(session)
        await settle(alias, { cash: 2100 })
        await settle(other, { cash: 1100 }, { orderIds: [order.payload.clientOrderId] })
        await pg()('order').where({ id: orderId }).update({ status: 'canceled' })
        await pg()('tally_command').where({ id: order.id }).update({ status: 'rejected', result: { error: {
          code: 'platform_error', data: { platformCode: 'TALLY_ADMIN_REJECTED', orderId } } } })
        const info = jest.spyOn(container.resolve(ContainerRegistrationKeys.LOGGER), 'info')
        const script = require('../../.medusa/server/src/scripts/tally-ledger-backfill-rejected') as typeof import('../../src/scripts/tally-ledger-backfill-rejected')
        for (const args of [[], ['apply']]) {
          info.mockClear()
          await script.default({ container, args })
          expect(info).toHaveBeenCalledWith(`tally_ledger_backfill_rejected: session ${session.sessionId} (closed): expected cash 2100 -> 1100; salesCount 1 -> 0; variance cash 0 -> 1000; orders ${orderId}`)
          expect(info).toHaveBeenCalledWith(`tally_ledger_backfill_rejected: session ${other.sessionId} (closed): expected cash 1100 -> 1100; salesCount 0 -> 0; variance cash 0 -> 0; orders ${orderId}`)
        }
        for (const { sessionId } of [session, alias]) expect(await loadSessionRejected(container, sessionId)).toEqual({ count: 1, byMethod: { cash: 1000 } })
        expect(await loadSessionRejected(container, other.sessionId)).toEqual({ count: 0, byMethod: {} })
        await reads([session, alias], 1100, 0, 2100)
        await reads([other], 1100, 0)
      })

      it.each([false, true])('Q8: a refund of a contract 3 closure that another closure names stays only after a reopening (reopened=%s)', async reopened => {
        const session = await openDrawer(), other = await openDrawer()
        const { variantA } = await seed(container)
        const order = sale(variantA, session.sessionId)
        const [placed] = await applied([order])
        const refundIds = [await cashRefund(session, placed.serverRefs.orderId as string)]
        const last = reopened ? await resume(session) : session
        await settle(last, { cash: 1100 }, { orderIds: [order.payload.clientOrderId] }, 3)
        await settle(other, { cash: reopened ? 1100 : 100 }, { refundIds })
        await reads([session, last], reopened ? 1100 : 2100, 1, 1100)
        await reads([other], reopened ? 1100 : 100, 0)
      })

      it('backfill reports only the earlier payment on another drawer’s sale in a resumed closure', async () => {
        const session = await openDrawer(), other = await openDrawer()
        const { variantB } = await seed(container)
        const order = splitSale(variantB, other.sessionId, [{ ...payment(600), sessionId: session.sessionId }, payment(400)])
        const [placed] = await applied([order])
        const orderId = placed.serverRefs.orderId
        await pg()('order').where({ id: orderId }).update({ status: 'canceled' })
        await pg()('tally_command').where({ id: order.id }).update({ status: 'rejected', result: { error: {
          code: 'platform_error', data: { platformCode: 'TALLY_ADMIN_REJECTED', orderId } } } })
        await resume(session)
        await settle(session, { cash: 1700 })
        const info = jest.spyOn(container.resolve(ContainerRegistrationKeys.LOGGER), 'info')
        const script = require('../../.medusa/server/src/scripts/tally-ledger-backfill-rejected') as typeof import('../../src/scripts/tally-ledger-backfill-rejected')
        for (const args of [[], ['apply']]) {
          info.mockClear()
          await script.default({ container, args })
          expect(info).toHaveBeenCalledWith(`tally_ledger_backfill_rejected: session ${session.sessionId} (closed): expected cash 1700 -> 1100; salesCount 0 -> 0; variance cash 0 -> 600; orders ${orderId}`)
        }
      })

      it('warns once for an unlisted order on a session alias, and stays silent when all sales are listed', async () => {
        const session = await openDrawer()
        const alias = { ...open(session.registerId), version: 2 }
        await applied([alias])
        const { variantB } = await seed(container)
        const [placed] = await applied([sale(variantB, alias.payload.sessionId)])
        const warn = jest.spyOn(container.resolve(ContainerRegistrationKeys.LOGGER), 'warn')
        const fields = { closureId: randomUUID() }, counted = { cash: 1100 }
        await settle(session, counted, fields)
        expect(warn.mock.calls).toEqual([[`Closure for session ${session.sessionId} omitted 1 session order(s): ${placed.serverRefs.orderId}`]])
        warn.mockClear()
        await applied([submit(session, counted, fields)])
        expect(warn).not.toHaveBeenCalled()
        const next = await openDrawer(session.registerId)
        const listed = sale(variantB, next.sessionId)
        await applied([listed])
        warn.mockClear()
        await settle(next, { cash: 2100 }, { number: 2, orderIds: [listed.payload.clientOrderId] })
        expect(warn).not.toHaveBeenCalled()
      })

      it('T1: both payments on the completed sale count at the same close', async () => {
        const session = await openDrawer()
        const { variantB } = await seed(container)
        const order = splitSale(variantB, session.sessionId, [600, 400].map(amount => ({ ...payment(amount), sessionId: session.sessionId })))
        await applied([order])
        expect(await settle(session, { cash: 2100 }, { orderIds: [order.payload.clientOrderId] }))
          .toMatchObject({ expected: { cash: 2100 }, variance: { cash: 0 }, held_payments: null })
      })

      it('finds a payment on another register’s order by its session alias without borrowing the sale', async () => {
        const first = await openDrawer()
        const alias = { ...open(first.registerId), version: 2 }
        const [resumed] = await applied([alias])
        expect(resumed.register.resumed).toEqual({ fromSessionId: alias.payload.sessionId })
        const second = await openDrawer()
        const { variantB } = await seed(container)
        const order = splitSale(variantB, second.sessionId, [{ ...payment(600), sessionId: alias.payload.sessionId }, payment(400)])
        await applied([order])
        expect(await loadSessionFigures(container, first.sessionId)).toEqual({ expected: { cash: 1700 }, salesCount: 0 })
        expect(await loadSessionFigures(container, second.sessionId)).toEqual({ expected: { cash: 1500 }, salesCount: 1 })
      })

      it.each([{ amount: 500, name: 'T3: parked at the approval limit' }, { amount: 600, name: 'T4: discarded after taking cash' }])(
        '$name', async ({ amount }) => {
          const session = await openDrawer()
          const heldPayments = [payment(amount)]
          expect(await settle(session, { cash: 1100 + amount }, { heldPayments }))
            .toMatchObject({ held_payments: heldPayments, expected: { cash: 1100 + amount }, variance: { cash: 0 } })
        })

      it.each([
        { name: 'T5: cash then external', firstMethod: 'cash', secondMethod: 'external', firstCash: 1700, secondCash: 1100 },
        { name: 'T15: external then cash', firstMethod: 'external', secondMethod: 'cash', firstCash: 1100, secondCash: 1500 },
      ])('$name', async ({ firstMethod, secondMethod, firstCash, secondCash }) => {
        const first = await openDrawer()
        const paid = payment(600, firstMethod)
        const firstExpected: Record<string, number> = firstMethod === 'cash' ? { cash: firstCash } : { cash: firstCash, external: 600 }
        expect((await settle(first, firstExpected, { heldPayments: [paid] })).expected).toEqual(firstExpected)
        const second = await openDrawer(first.registerId)
        const { variantB } = await seed(container)
        const order = splitSale(variantB, second.sessionId, [{ ...paid, sessionId: first.sessionId },
          { ...payment(400, secondMethod), sessionId: second.sessionId }])
        await applied([order])
        const secondExpected: Record<string, number> = secondMethod === 'cash' ? { cash: secondCash } : { cash: secondCash, external: 400 }
        expect((await settle(second, secondExpected, { number: 2, orderIds: [order.payload.clientOrderId] })).expected).toEqual(secondExpected)
      })

      it('T6: an older till needs approval at both closes and all the cash counts with the order', async () => {
        async function approvedClose(session: RegisterSessionOpenPayload, number: number, cash: number, variance: number, orderIds: string[]) {
          const closing = { ...submit(session, { cash }, { number, orderIds }), version: 5 }
          const response = await post([close(session.sessionId), closing])
          expect(response.data.results[1]).toMatchObject({ status: 'rejected', error: { code: 'register_approval_required',
            data: { thresholdMinor: 500, variance: { cash: variance } } } })
          const auth = await api.post('/tally/v1/register-approvals', { sessionId: session.sessionId, variance: { cash: variance },
            email: 'register-admin@example.com', password: 'integration-test-password' }, { headers })
          const [result] = await applied([{ ...closing, id: randomUUID(), payload: { ...closing.payload, approval: auth.data.approval } }])
          expect(result.register.closure).toMatchObject({ approvalVerified: true, expected: { cash: cash - variance }, variance: { cash: variance } })
          expect(await pg()('tally_register_closure').where({ id: closing.payload.closureId }).first())
            .toMatchObject({ expected: { cash: cash - variance }, variance: { cash: variance }, held_payments: null })
        }
        const first = await openDrawer()
        await approvedClose(first, 1, 1700, 600, [])
        const second = await openDrawer(first.registerId)
        const { variantB } = await seed(container)
        const order = splitSale(variantB, second.sessionId, [payment(600), payment(400)], 3)
        await applied([order])
        await approvedClose(second, 2, 1500, -600, [order.payload.clientOrderId])
      })

      it('T7: a payment attributed after the first close does not change it or increase the next close', async () => {
        const first = await openDrawer()
        const closed = await settle(first, { cash: 1100 })
        const second = await openDrawer(first.registerId)
        const { variantB } = await seed(container)
        const order = splitSale(variantB, second.sessionId, [{ ...payment(600), sessionId: first.sessionId },
          { ...payment(400), sessionId: second.sessionId }])
        await applied([order])
        expect(await settle(second, { cash: 1500 }, { number: 2, orderIds: [order.payload.clientOrderId] }))
          .toMatchObject({ expected: { cash: 1500 }, variance: { cash: 0 } })
        expect(closed.expected).toEqual({ cash: 1100 })
        expect(await pg()('tally_register_closure').where({ id: closed.id }).first()).toEqual(closed)
      })

      it('T8: a later close cannot claim the id again, even on a pre-17 order', async () => {
        const first = await openDrawer()
        const paid = payment(500)
        await settle(first, { cash: 1600 }, { heldPayments: [paid] })
        const second = await openDrawer(first.registerId)
        const { variantB } = await seed(container)
        const order = splitSale(variantB, second.sessionId, [paid, payment(500)], 3)
        await applied([order])
        expect(await settle(second, { cash: 2100 }, { number: 2, heldPayments: [paid], orderIds: [order.payload.clientOrderId] }))
          .toMatchObject({ held_payments: [], expected: { cash: 1600 }, variance: { cash: 500 } })
      })

      it('T8: simultaneous closes on different registers store and count exactly one claim', async () => {
        const sessions = [await openDrawer(), await openDrawer()]
        const paid = payment(500)
        await applied(sessions.map(session => close(session.sessionId)))
        // Probe the real lock while the gate is loading, even if the HTTP requests happen to run serially.
        const figuresInput = service.figuresInput.bind(service)
        const locked: boolean[] = []
        jest.spyOn(service, 'figuresInput').mockImplementation(async (...args) => {
          const input = await figuresInput(...args)
          if (input && !input.closure) {
            const { rows } = await pg().raw("select pg_try_advisory_xact_lock(hashtext('tally_register_closure.held_payments')) as available")
            locked.push(!rows[0].available)
          }
          return input
        })
        const closes = sessions.map(session => submit(session, { cash: 1600 }, { heldPayments: [paid] }))
        await Promise.all(closes.map(closing => applied([closing])))
        expect(locked).toEqual([true, true])
        const rows = await pg()('tally_register_closure').whereIn('id', closes.map(row => row.payload.closureId))
        expect(rows.map(row => [row.held_payments, row.expected, row.variance])).toEqual(expect.arrayContaining([
          [[paid], { cash: 1600 }, { cash: 0 }], [[], { cash: 1100 }, { cash: 500 }],
        ]))
      })

      it('T9: the recorded method and amount replace a smaller named one on the listed order', async () => {
        const session = await openDrawer()
        const { variantB } = await seed(container)
        const paid = payment(1000)
        const order = splitSale(variantB, session.sessionId, [{ ...paid, sessionId: session.sessionId }])
        await applied([order])
        const heldPayments = [{ ...paid, method: 'external', amountMinor: 600 }]
        const expected = { cash: 2100 }
        expect((await settle(session, expected, { heldPayments, orderIds: [order.payload.clientOrderId] })).expected).toEqual(expected)
      })

      it('T10: the finishing session reports only its part of an admin-rejected order', async () => {
        const first = await openDrawer()
        const paid = payment(600)
        await settle(first, { cash: 1700 }, { heldPayments: [paid] })
        const second = await openDrawer(first.registerId)
        const { variantB } = await seed(container)
        const order = splitSale(variantB, second.sessionId, [{ ...paid, sessionId: first.sessionId }, { ...payment(400), sessionId: second.sessionId }])
        const [placed] = await applied([order])
        const knex = pg()
        await knex('order').where({ id: placed.serverRefs.orderId }).update({ status: 'canceled',
          metadata: knex.raw("metadata || '{\"tally_rejected\": true}'::jsonb") })
        const read = () => api.get(`/tally/v1/registers/${second.registerId}`, { headers })
        expect((await read()).data.session.rejected).toEqual({ count: 1, byMethod: { cash: 400 } })
        await settle(second, { cash: 1100 }, { number: 2, orderIds: [order.payload.clientOrderId] })
        expect((await read()).data.session.rejected).toEqual({ count: 1, byMethod: { cash: 400 } })
      })

      it('T11: refunding the whole sale reduces the second drawer and preserves the first close', async () => {
        const first = await openDrawer()
        const paid = payment(600)
        const closed = await settle(first, { cash: 1700 }, { heldPayments: [paid] })
        const second = await openDrawer(first.registerId)
        const { variantA } = await seed(container)
        const order = splitSale(variantA, second.sessionId, [{ ...paid, sessionId: first.sessionId }, { ...payment(400), sessionId: second.sessionId }])
        const [placed] = await applied([order])
        const orderId = placed.serverRefs.orderId as string
        const { data: [stored] } = await container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: 'order',
          fields: ['items.id'], filters: { id: orderId } })
        await applied([command('order.refund', { clientRefundId: randomUUID(), orderId, registerId: second.registerId, sessionId: second.sessionId,
          lines: [{ orderLineId: stored.items![0]!.id, quantity: 1, restock: false }], shippingMinor: 0, adjustmentMinor: 0,
          totalMinor: 1000, destination: 'original_method', reason: 'Returned sale', createdAt: openedAt })])
        expect(await settle(second, { cash: 500 }, { number: 2, orderIds: [order.payload.clientOrderId], periodRefundsTotalMinor: 1000 }))
          .toMatchObject({ expected: { cash: 500 }, variance: { cash: 0 } })
        expect(closed.expected).toEqual({ cash: 1700 })
        expect(await pg()('tally_register_closure').where({ id: closed.id }).first()).toEqual(closed)
      })

      it('T14: the refused coupon sale contributes its named cash and the reopened sale can reuse the payment id', async () => {
        const first = await openDrawer()
        const { variantB } = await seed(container)
        const paid = payment(900)
        const order = splitSale(variantB, first.sessionId, [{ ...paid, sessionId: first.sessionId }])
        const share = { clientLineId: order.payload.lines[0].clientLineId, discountMinor: 84, discountTaxMinor: 16 }
        const refused = { ...order, payload: { ...order.payload, coupons: [{ code: 'UNKNOWN', couponId: 'missing',
          discountMinor: 84, discountTaxMinor: 16, lines: [share] }], subtotalMinor: 756, taxMinor: 144, totalMinor: 900,
          display: { ...order.payload.display, discountMinor: 100, taxMinor: 144, totalMinor: 900, coupons: [{ code: 'UNKNOWN', amountMinor: 100 }] },
          taxByRate: [{ ratePpm: 190000, code: 'VAT', netMinor: 756, taxMinor: 144, grossMinor: 900 }] } }
        expect((await post([refused])).data.results[0]).toMatchObject({ status: 'rejected', error: { code: 'coupon_invalid' } })
        expect(await settle(first, { cash: 2000 }, { heldPayments: [paid], orderIds: [refused.payload.clientOrderId] }))
          .toMatchObject({ expected: { cash: 2000 }, variance: { cash: 0 } })
        const second = await openDrawer(first.registerId)
        const replacement = splitSale(variantB, second.sessionId, [...order.payload.payments, { ...payment(100), sessionId: second.sessionId }])
        await applied([replacement])
        expect(await settle(second, { cash: 1200 }, { number: 2, orderIds: [replacement.payload.clientOrderId] }))
          .toMatchObject({ expected: { cash: 1200 }, variance: { cash: 0 } })
      })

      it('T16: cancelling a parked payment pays out of the second drawer', async () => {
        const first = await openDrawer()
        expect((await settle(first, { cash: 1600 }, { heldPayments: [payment(500)] })).expected).toEqual({ cash: 1600 })
        const second = await openDrawer(first.registerId)
        const payout = movement(second.sessionId, 'paid_out', 500)
        await applied([payout])
        expect(await settle(second, { cash: 600 }, { number: 2, movementIds: [payout.payload.movementId] }))
          .toMatchObject({ expected: { cash: 600 }, variance: { cash: 0 } })
      })
    })

    it("closure expected counts the closure's orderIds, including an order sent without sessionId, and excludes a session order not in orderIds", async () => {
      const data = await seed(container)
      const opening = open()
      const sessionId = opening.payload.sessionId
      const included = sale(data.variantB, sessionId)
      const withoutSession = sale(data.variantB)
      const otherSession = sale(data.variantB, randomUUID(), 'external')
      const excluded = sale(data.variantB, sessionId)
      const submission = closure(opening.payload)
      submission.payload.orderIds = [included, withoutSession, otherSession].map(order => order.payload.clientOrderId)
      const batch = [opening, included, withoutSession, otherSession, excluded, close(sessionId), submission]
      const response = await post(batch)
      expect(response.status).toBe(200)
      expect(response.data.results.map(result => result.status)).toEqual(batch.map(() => 'applied'))
      expect(response.data.results[6].register.closure).toEqual({ serverClosureId: submission.payload.closureId,
        number: 1, expected: { cash: 2100, external: 1000 }, variance: { cash: -1000 } })
      const after = await post([close(sessionId)])
      expect(after.data.results[0].register.session).toEqual({ id: sessionId, status: 'closed',
        expected: { cash: 2100, external: 1000 }, salesCount: 3 })
      const read = await api.get(`/tally/v1/registers/${opening.payload.registerId}`, { headers })
      expect(read.data.session).toEqual(after.data.results[0].register.session)
    })

    it.each([
      { action: 'archiving', status: 'archived' },
      { action: 'cancelling', status: 'canceled' },
    ])('$action an order after the closure changes neither the live nor the closed figure', async ({ status }) => {
      const data = await seed(container)
      const opening = open()
      const liveOpening = open()
      const sessionId = opening.payload.sessionId
      const liveSessionId = liveOpening.payload.sessionId
      const order = sale(data.variantB, sessionId)
      const liveOrder = sale(data.variantB, liveSessionId)
      const batch = [opening, liveOpening, order, liveOrder]
      const response = await post(batch)
      expect(response.status).toBe(200)
      expect(response.data.results.map(result => result.status)).toEqual(batch.map(() => 'applied'))
      const read = await api.get(`/tally/v1/registers/${opening.payload.registerId}`, { headers })
      expect(read.data.session).toEqual({ id: sessionId, status: 'open', expected: { cash: 1100 }, salesCount: 1 })
      const liveBefore = await loadSessionFigures(container, liveSessionId)
      expect(liveBefore).toEqual({ expected: read.data.session.expected, salesCount: 1 })
      const submission = closure(opening.payload)
      submission.payload.orderIds = [order.payload.clientOrderId]
      const closed = await post([close(sessionId), submission])
      expect(closed.status).toBe(200)
      expect(closed.data.results.map(result => result.status)).toEqual(['applied', 'applied'])
      const closedBefore = await loadSessionFigures(container, sessionId)
      expect(closedBefore).toEqual({ ...liveBefore, variance: { cash: 0 } })
      expect(closed.data.results[1].register.closure.expected).toEqual(closedBefore!.expected)
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      await knex('order').whereIn('id', response.data.results.slice(2).map(result => result.serverRefs.orderId))
        .update({ status })
      expect(await loadSessionFigures(container, sessionId)).toEqual(closedBefore)
      expect(await loadSessionFigures(container, liveSessionId)).toEqual(liveBefore)
    })

    it("closure variance is counted minus server expected over counted's keys, and the till's tillExpected and counted are stored unchanged", async () => {
      const data = await seed(container)
      const opening = open()
      const sessionId = opening.payload.sessionId
      const cash = sale(data.variantB, sessionId)
      const external = sale(data.variantB, sessionId, 'external')
      const submission = closure(opening.payload)
      submission.payload.orderIds = [cash, external].map(order => order.payload.clientOrderId)
      submission.payload.tillExpected = { cash: 9000, external: 8000 }
      submission.payload.counted = { cash: 1050 }
      const batch = [opening, cash, external, close(sessionId), submission]
      const response = await post(batch)
      expect(response.status).toBe(200)
      expect(response.data.results.map(result => result.status)).toEqual(batch.map(() => 'applied'))
      const expectedClosure = { serverClosureId: submission.payload.closureId, number: 1,
        expected: { cash: 1100, external: 1000 }, variance: { cash: -50 } }
      expect(response.data.results[4].register.closure).toEqual(expectedClosure)
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      const stored = await knex('tally_register_closure').where('id', submission.payload.closureId).first()
      expect(stored.till_expected).toEqual(submission.payload.tillExpected)
      expect(stored.counted).toEqual(submission.payload.counted)
      expect(stored.expected).toBeNull()
      expect(stored.variance).toBeNull()
      const retry = await post([{ ...submission, id: randomUUID(), payload: {
        ...submission.payload, counted: { cash: 9999 }, tillExpected: { cash: 9999 },
      } }])
      expect(retry.data.results[0].register.closure).toEqual(expectedClosure)
      expect(await knex('tally_register_closure').where('id', submission.payload.closureId).first()).toEqual(stored)
    })

    it('a closure.submit counting a voucher is refused unstored as invalid_payload, and no closure is stored (ruling 17)', async () => {
      const opening = open()
      const submission = closure(opening.payload)
      submission.payload.counted = { cash: 1100, voucher: 0 }
      const response = await post([opening, close(opening.payload.sessionId), submission])
      expect(response.status).toBe(200)
      expect(response.data.results.map(result => result.status)).toEqual(['applied', 'applied', 'rejected'])
      expect(response.data.results[2]).toEqual({ id: submission.id, status: 'rejected', error: {
        code: 'invalid_payload', message: 'payload.counted.voucher: expected a payment method (cash or external)',
      } })
      expect(await ledger.listTallyCommands({ id: submission.id }, { withDeleted: true })).toHaveLength(0)
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      expect(await knex('tally_register_closure').where('id', submission.payload.closureId)).toHaveLength(0)
    })

    it('a closure.submit with envelope.priority is refused unstored as invalid_payload, and no closure is stored (ruling 17)', async () => {
      const opening = open()
      const submission = { ...closure(opening.payload), priority: 1 }
      const response = await post([opening, close(opening.payload.sessionId), submission])
      expect(response.status).toBe(200)
      expect(response.data.results.map(result => result.status)).toEqual(['applied', 'applied', 'rejected'])
      expect(response.data.results[2]).toEqual({ id: submission.id, status: 'rejected', error: {
        code: 'invalid_payload', message: 'envelope.priority: unknown field for register.closure.submit version 1',
      } })
      expect(await ledger.listTallyCommands({ id: submission.id }, { withDeleted: true })).toHaveLength(0)
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      expect(await knex('tally_register_closure').where('id', submission.payload.closureId)).toHaveLength(0)
    })

    it('a closure.submit whose payload.closedAt is over 24 hours ahead, between two good commands, is refused alone, unstored (TallyUI #325)', async () => {
      const opening = open()
      const submission = closure(opening.payload)
      submission.payload.closedAt = new Date(Date.now() + 24 * 60 * 60 * 1000 + 60000).toISOString()
      const beforeRequest = Date.now()
      const response = await post([opening, submission, close(opening.payload.sessionId)])
      const afterRequest = Date.now()
      expect(response.status).toBe(200)
      expect(response.data.results.map(result => result.status)).toEqual(['applied', 'rejected', 'applied'])
      const pattern = /^payload\.closedAt must be a time from 2020-01-01T00:00:00Z to (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ)$/
      expect(response.data.results[1]).toEqual({ id: submission.id, status: 'rejected', error: { code: 'invalid_payload',
        message: expect.stringMatching(pattern) } })
      const upperBound = Date.parse(pattern.exec(response.data.results[1].error.message)![1])
      expect(upperBound).toBeGreaterThanOrEqual(Math.floor((beforeRequest + 24 * 60 * 60 * 1000) / 1000) * 1000)
      expect(upperBound).toBeLessThanOrEqual(Math.floor((afterRequest + 24 * 60 * 60 * 1000) / 1000) * 1000)
      expect(await ledger.listTallyCommands({ id: submission.id }, { withDeleted: true })).toHaveLength(0)
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      expect(await knex('tally_register_closure').where('id', submission.payload.closureId)).toHaveLength(0)
    })

    it('refuses a zone-less payload.closedAt before writing a ledger row', async () => {
      const submission = closure(open().payload)
      submission.payload.closedAt = '2026-09-30T12:00:00'
      const response = await post([submission])
      expect(response.status).toBe(200)
      expect(response.data.results).toEqual([{ id: submission.id, status: 'rejected', error: {
        code: 'invalid_payload', message: 'payload.closedAt must be an RFC 3339 time with Z or an offset',
      } }])
      expect(await ledger.listTallyCommands({ id: submission.id }, { withDeleted: true })).toHaveLength(0)
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      expect(await knex('tally_register_closure').where('id', submission.payload.closureId)).toHaveLength(0)
    })

    it.each(['2019-12-31T23:59:59.999Z', 'invalid', '2026-09-30T12:00:00'])(
      'shape wins over client-time format and bounds (%s) for a closure with an unknown payload field', async value => {
        const submission = closure(open().payload)
        const response = await post([{ ...submission, payload: { ...submission.payload,
          closedAt: value, unknown: true } }])
        expect(response.status).toBe(200)
        expect(response.data.results).toEqual([{ id: submission.id, status: 'rejected', error: {
          code: 'invalid_payload', message: 'payload.unknown: unknown field for register.closure.submit version 1' +
            (value === 'invalid' ? '; payload.closedAt: expected a valid date' : ''),
        } }])
        expect(await ledger.listTallyCommands({ id: submission.id }, { withDeleted: true })).toHaveLength(0)
      })

    it('an applied closure resent with an envelope.createdAt before 2020 answers duplicate, because the replay read comes first', async () => {
      const opening = open()
      const submission = closure(opening.payload)
      const applied = await post([opening, close(opening.payload.sessionId), submission])
      expect(applied.data.results.map(result => result.status)).toEqual(['applied', 'applied', 'applied'])
      const response = await post([{ ...submission, attempt: 2, createdAt: '2019-12-31T23:59:59.999Z' }])
      expect(response.status).toBe(200)
      expect(response.data.results).toEqual([{ ...applied.data.results[2], status: 'duplicate' }])
    })

    it('an orderId the server has not received is missing from the closure figure, and no extra field appears', async () => {
      const data = await seed(container)
      const opening = open()
      const sessionId = opening.payload.sessionId
      const received = sale(data.variantB, sessionId)
      const late = sale(data.variantB)
      const submission = closure(opening.payload)
      submission.payload.orderIds = [received, late].map(order => order.payload.clientOrderId)
      submission.payload.tillExpected = { cash: 2100 }
      submission.payload.unsyncedCount = 1
      submission.payload.unsyncedTotalMinor = 1000
      const response = await post([opening, received, close(sessionId), submission])
      expect(response.status).toBe(200)
      expect(response.data.results.map(result => result.status)).toEqual(['applied', 'applied', 'applied', 'applied'])
      expect(response.data.results[3].register).toEqual({
        closure: { serverClosureId: submission.payload.closureId, number: 1, expected: { cash: 1100 }, variance: { cash: 0 } },
        counters: { ...counters, lastClosureNumber: 1, perpetualSalesTotalMinor: 1000 },
      })
      const url = `/tally/v1/registers/${opening.payload.registerId}`
      expect((await api.get(url, { headers })).data.session).toEqual({ id: sessionId, status: 'closed',
        expected: { cash: 1100 }, salesCount: 1 })
      expect((await post([late])).data.results[0].status).toBe('applied')
      expect((await api.get(url, { headers })).data.session).toEqual({ id: sessionId, status: 'closed',
        expected: { cash: 2100 }, salesCount: 2 })
      expect((await post([submission])).data.results).toEqual([{ ...response.data.results[3], status: 'duplicate' }])
      const refreshed = await post([{ ...submission, id: randomUUID() }])
      expect(refreshed.data.results[0].register.closure).toEqual({ serverClosureId: submission.payload.closureId,
        number: 1, expected: { cash: 2100 }, variance: { cash: -1000 } })
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      const stored = await knex('tally_register_closure').where('id', submission.payload.closureId).first()
      expect(stored.unsynced_count).toBe(1)
      expect(Number(stored.unsynced_total_minor)).toBe(1000)
      expect(stored.till_expected).toEqual({ cash: 2100 })
      expect(stored.counted).toEqual({ cash: 1100 })
      expect(stored.expected).toBeNull()
      expect(stored.variance).toBeNull()
    })

    it('a movement recorded before the closure but absent from movementIds is excluded from the closure figure', async () => {
      const data = await seed(container)
      const opening = open()
      const sessionId = opening.payload.sessionId
      const included = movement(sessionId, 'paid_in', 200)
      const stranded = movement(sessionId, 'paid_in', 300)
      const voided = movement(sessionId, 'paid_out', 70)
      const voiding = command('register.movement.void', { movementId: randomUUID(), sessionId,
        voids: voided.payload.movementId, createdAt: openedAt })
      const submission = closure(opening.payload)
      submission.payload.movementIds = [included.payload.movementId, voided.payload.movementId]
      expect((await post([sale(data.variantB, sessionId)])).data.results[0].status).toBe('applied')
      const batch = [opening, included, stranded, voided, voiding, close(sessionId), submission]
      const response = await post(batch)
      expect(response.status).toBe(200)
      expect(response.data.results.map(result => result.status)).toEqual(batch.map(() => 'applied'))
      expect(response.data.results[5].register.session).toEqual({ id: sessionId, status: 'closed',
        expected: { cash: 1600 }, salesCount: 1 })
      expect(response.data.results[6].register.closure).toEqual({ serverClosureId: submission.payload.closureId,
        number: 1, expected: { cash: 300 }, variance: { cash: 800 } })
      const read = await api.get(`/tally/v1/registers/${opening.payload.registerId}`, { headers })
      expect(read.data.session).toEqual({ id: sessionId, status: 'closed', expected: { cash: 300 }, salesCount: 0 })
    })

    it('GET /tally/v1/registers/{id} returns the open session with expected and salesCount and the counters; 404 for an unknown register; 401 without auth', async () => {
      const data = await seed(container)
      const opening = open()
      const response = await post([opening, sale(data.variantB, opening.payload.sessionId)])
      expect(response.data.results.map(result => result.status)).toEqual(['applied', 'applied'])
      const url = `/tally/v1/registers/${opening.payload.registerId}`
      const read = await api.get(url, { headers: { ...headers, Origin: 'http://localhost' } })
      expect(read.status).toBe(200)
      expect(read.headers['access-control-allow-origin']).toBe('http://localhost')
      expect(read.headers['access-control-allow-credentials']).toBe('true')
      expect(read.data).toEqual({ session: { id: opening.payload.sessionId, status: 'open',
        expected: { cash: 1100 }, salesCount: 1 }, counters })
      const unknown = await api.get(`/tally/v1/registers/${randomUUID()}`, { headers, validateStatus: () => true })
      expect(unknown.status).toBe(404)
      expect(unknown.data).toEqual({ message: 'Unknown register' })
      expect((await api.get(url, { validateStatus: () => true })).status).toBe(401)
    })

    describe('closure history', () => {
      async function closeDay(opening: ReturnType<typeof open>, number: number, businessDay?: string, closedBy?: string) {
        const submission = closure(opening.payload, number)
        if (businessDay !== undefined) submission.payload.businessDay = businessDay
        if (closedBy !== undefined) submission.payload.closedBy = closedBy
        const response = await post([opening, close(opening.payload.sessionId), submission])
        expect(response.data.results.map(result => result.status)).toEqual(['applied', 'applied', 'applied'])
        return submission
      }

      it("a v5 closure's countNote is stored cleaned and returned on GET closures rows and GET /tally/v1/closures/{id}; a v5 closure without one has no countNote key", async () => {
        const registerId = randomUUID()
        const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
        const cleaned = '<b>&"quotes"</b>\nverified'
        for (const [number, countNote] of [[1, '<b>&"quotes"</b>\n\u0007verified'], [2, undefined]] as const) {
          const opening = open(registerId)
          const submission = closure(opening.payload, number)
          const payload = { ...submission.payload, counted: { cash: 100 }, tillExpected: { cash: 100 },
            ...(countNote === undefined ? {} : { countNote }) }
          const response = await post([opening, close(opening.payload.sessionId), { ...submission, version: 5, payload }])
          expect(response.data.results.map(result => result.status)).toEqual(['applied', 'applied', 'applied'])
          expect(await knex('tally_register_closure').where('id', payload.closureId).select('count_note'))
            .toEqual([{ count_note: countNote === undefined ? null : cleaned }])
          const list = await api.get(`/tally/v1/registers/${registerId}/closures`, { headers })
          const detail = await api.get(`/tally/v1/closures/${payload.closureId}`, { headers })
          for (const row of [list.data.closures[0], detail.data.closure]) {
            expect(row.closureId).toBe(payload.closureId)
            if (countNote === undefined) expect(row).not.toHaveProperty('countNote')
            else expect(row.countNote).toBe(cleaned)
          }
        }
      })

      it('a v4 closure carrying countNote is rejected invalid_payload and not stored', async () => {
        const opening = open()
        const submission = closure(opening.payload)
        const response = await post([opening, close(opening.payload.sessionId), { ...submission, version: 4,
          payload: { ...submission.payload, counted: { cash: 100 }, countNote: 'counted twice' } }])
        expect(response.data.results.map(result => result.status)).toEqual(['applied', 'applied', 'rejected'])
        expect(response.data.results[2]).toMatchObject({ id: submission.id, error: { code: 'invalid_payload' } })
        const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
        expect(await knex('tally_register_closure').where('id', submission.payload.closureId)).toHaveLength(0)
      })

      it('GET /tally/v1/registers/{id}/closures lists closures newest first with the stored figures and pages with limit and before; 404 unknown register, 400 bad limit, 401 without auth', async () => {
        const registerId = randomUUID()
        const session1 = open(registerId)
        Object.assign(session1.payload, { storeKey: 'store-a', openedBy: 'user_opener' })
        const closure1 = await closeDay(session1, 1)
        await closeDay(open(registerId), 2)
        await closeDay(open(registerId), 3)
        await closeDay(open(), 1)
        const url = `/tally/v1/registers/${registerId}/closures`
        const read = await api.get(url, { headers: { ...headers, Origin: 'http://localhost' } })
        expect(read.status).toBe(200)
        expect(read.headers['access-control-allow-origin']).toBe('http://localhost')
        expect(read.headers['access-control-allow-credentials']).toBe('true')
        expect(read.data.more).toBe(false)
        expect(read.data.closures.map(c => c.number)).toEqual([3, 2, 1])
        expect(read.data.closures[2]).toEqual({
          correctionsCount: 0,
          openingFloatMinor: 100,
          closureId: closure1.payload.closureId, sessionId: session1.payload.sessionId, registerId, number: 1,
          openedAt, closedAt, openedBy: 'user_opener', storeKey: 'store-a', approvalVerified: false,
          tillExpected: { cash: 1100 }, counted: { cash: 1100 }, periodSalesTotalMinor: 1000, periodRefundsTotalMinor: 0,
          perpetualSalesTotalMinor: 1000, perpetualRefundsTotalMinor: 0, unsyncedCount: 0, unsyncedTotalMinor: 0,
          softwareVersion: '1.0', orderIds: [], movementIds: [],
        })
        const firstPage = await api.get(`${url}?limit=2`, { headers })
        expect(firstPage.data.closures.map(c => c.number)).toEqual([3, 2])
        expect(firstPage.data.more).toBe(true)
        const secondPage = await api.get(`${url}?limit=2&before=2`, { headers })
        expect(secondPage.data.closures.map(c => c.number)).toEqual([1])
        expect(secondPage.data.more).toBe(false)
        const unknown = await api.get(`/tally/v1/registers/${randomUUID()}/closures`, { headers, validateStatus: () => true })
        expect(unknown.status).toBe(404)
        expect(unknown.data).toEqual({ message: 'Unknown register' })
        const badLimit = await api.get(`${url}?limit=0`, { headers, validateStatus: () => true })
        expect(badLimit.status).toBe(400)
        expect(badLimit.data).toEqual({ message: 'limit must be an integer from 1 to 100' })
        expect((await api.get(url, { validateStatus: () => true })).status).toBe(401)
      })

      it('GET /tally/v1/registers/{id}/closures filters by business day with from and to, inclusive; a closure without businessDay counts on its openedAt date', async () => {
        const registerId = randomUUID()
        await closeDay(open(registerId), 1)
        await closeDay(open(registerId), 2, '2026-01-02')
        await closeDay(open(registerId), 3, '2026-01-03')
        const url = `/tally/v1/registers/${registerId}/closures`
        const day = await api.get(`${url}?from=2026-01-02&to=2026-01-02`, { headers })
        expect(day.data.closures.map(c => c.number)).toEqual([2])
        expect(day.data.closures[0].businessDay).toBe('2026-01-02')
        const from = await api.get(`${url}?from=2026-01-02`, { headers })
        expect(from.data.closures.map(c => c.number)).toEqual([3, 2])
        const to = await api.get(`${url}?to=2026-01-01`, { headers })
        expect(to.data.closures.map(c => c.number)).toEqual([1])
        expect(to.data.closures[0]).not.toHaveProperty('businessDay')
        const reversed = await api.get(`${url}?from=2026-01-03&to=2026-01-02`, { headers, validateStatus: () => true })
        expect(reversed.status).toBe(400)
        expect(reversed.data).toEqual({ message: 'from must not be after to' })
      })

      it('GET /tally/v1/registers/{id}/closures narrows to one cashier with cashier, pages within it, and an unknown cashier is an empty page', async () => {
        const registerId = randomUUID()
        await closeDay(open(registerId), 1, undefined, 'user_a')
        await closeDay(open(registerId), 2, undefined, 'user_b')
        await closeDay(open(registerId), 3, undefined, 'user_a')
        await closeDay(open(registerId), 4, undefined, 'user_a')
        await closeDay(open(), 1, undefined, 'user_a')
        const url = `/tally/v1/registers/${registerId}/closures`
        const all = await api.get(`${url}?cashier=user_a`, { headers })
        expect(all.data.closures.map(c => c.number)).toEqual([4, 3, 1])
        expect(all.data.more).toBe(false)
        expect(all.data.closures.map(c => c.closedBy)).toEqual(['user_a', 'user_a', 'user_a'])
        const firstPage = await api.get(`${url}?cashier=user_a&limit=2`, { headers })
        expect(firstPage.data.closures.map(c => c.number)).toEqual([4, 3])
        expect(firstPage.data.more).toBe(true)
        const secondPage = await api.get(`${url}?cashier=user_a&limit=2&before=3`, { headers })
        expect(secondPage.data.closures.map(c => c.number)).toEqual([1])
        expect(secondPage.data.more).toBe(false)
        const other = await api.get(`${url}?cashier=user_b`, { headers })
        expect(other.data.closures.map(c => c.number)).toEqual([2])
        const nobody = await api.get(`${url}?cashier=nobody`, { headers })
        expect(nobody.status).toBe(200)
        expect(nobody.data).toEqual({ closures: [], more: false })
        const empty = await api.get(`${url}?cashier=`, { headers, validateStatus: () => true })
        expect(empty.status).toBe(400)
        expect(empty.data).toEqual({ message: 'cashier must be a user id' })
      })
    })

    it('a state-dependent refusal is invalid_payload and is not stored, so a resend after the fix applies', async () => {
      const opening = open()
      const recording = movement(opening.payload.sessionId, 'paid_in', 50)
      const response = await post([recording])
      expect(response.status).toBe(200)
      expect(response.data.results).toEqual([{ id: recording.id, status: 'rejected', error: { code: 'invalid_payload', message: 'unknown session' } }])
      expect(await ledger.listTallyCommands({ id: recording.id })).toHaveLength(0)
      expect((await post([opening])).data.results[0].status).toBe('applied')
      const resend = await post([recording])
      expect(resend.status).toBe(200)
      expect(resend.data.results[0]).toMatchObject({ id: recording.id, status: 'applied' })
    })

    it('a register command whose claim was lost before the write is in_progress and writes nothing', async () => {
      const opening = open()
      jest.spyOn(ledger, 'assertClaim').mockRejectedValueOnce(new MedusaError(MedusaError.Types.CONFLICT, 'claim lost'))
      const response = await post([opening])
      expect(response.status).toBe(409)
      expect(response.data).toEqual({ code: 'in_progress', id: opening.id })
      const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      expect(await knex('tally_register_session').where('id', opening.payload.sessionId)).toHaveLength(0)
      expect(await ledger.listTallyCommands({ id: opening.id })).toHaveLength(0)
    })

    describe('step order: a recorded id answers its recorded result before the version and shape rules', () => {
      // Records `result` for `envelope` directly, as a command the server accepted before ruling 17 could be.
      async function record(envelope: { id: string; type: string; version: number; payload: unknown },
        result: Parameters<TallyLedgerModuleService['complete']>[2]) {
        const fingerprint = commandFingerprint(envelope as unknown as Parameters<typeof commandFingerprint>[0])
        const claim = await ledger.claim({ id: envelope.id, type: envelope.type, fingerprint })
        if (!claim.claimed) throw new Error('Expected a fresh claim')
        await ledger.complete(envelope.id, claim.claimToken, { ...result, id: envelope.id })
      }
      async function closeDay() {
        const opening = open()
        const submission = closure(opening.payload)
        const response = await post([opening, close(opening.payload.sessionId), submission])
        expect(response.data.results.map(result => result.status)).toEqual(['applied', 'applied', 'applied'])
        return { opening, submission, applied: response.data.results[2] }
      }

      it.each([
        { label: 'an unknown field', change: (payload: RegisterClosureSubmitPayload) => ({ ...payload, note: 'end of day' }), version: 1 },
        { label: 'an unknown counted key', change: (payload: RegisterClosureSubmitPayload) => ({ ...payload, counted: { cash: 1100, card: 0 } }), version: 1 },
        { label: 'an unsupported version', change: (payload: RegisterClosureSubmitPayload) => payload, version: 2 },
      ])('a close recorded as applied, resent with $label, answers duplicate with its recorded result', async ({ change, version }) => {
        const { submission, applied } = await closeDay()
        const resend = { ...submission, id: randomUUID(), version, payload: change(submission.payload) }
        await record(resend, applied)
        const response = await post([resend])
        expect(response.status).toBe(200)
        expect(response.data.results).toEqual([{ ...applied, id: resend.id, status: 'duplicate' }])
      })

      it('a close recorded as rejected, resent with an unknown field, answers its recorded rejection', async () => {
        const { opening } = await closeDay()
        const second = closure(opening.payload, 2)
        const rejected = (await post([second])).data.results[0]
        expect(rejected).toMatchObject({ status: 'rejected', error: { code: 'register_closure_exists' } })
        const resend = { ...second, id: randomUUID(), payload: { ...second.payload, note: 'end of day' } }
        await record(resend, rejected)
        const response = await post([resend])
        expect(response.status).toBe(200)
        expect(response.data.results).toEqual([{ ...rejected, id: resend.id }])
      })
    })
  },
})
