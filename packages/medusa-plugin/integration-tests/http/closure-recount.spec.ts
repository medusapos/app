import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, FeatureFlag, Modules } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import { TALLY_REGISTER_MODULE } from '../../src/modules/tally-register'
import type TallyRegisterModuleService from '../../src/modules/tally-register/service'
import tallyPosRoles from '../../src/scripts/tally-pos-roles'

jest.setTimeout(180000)

// Register RBAC before the test runner evaluates medusa-config: managers and cashiers differ by role.
FeatureFlag.setFlag('rbac', true)

const openedAt = '2026-01-01T08:00:00.000Z'
const closedAt = '2026-01-01T10:00:00.000Z'
const TILL_EXPECTED = { cash: 1000, external: 300 }
const CLOSE_COUNTED = { cash: 950, external: 300 }
const SECRET = 'Pw-9f3c-recount-SECRET'

medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app'),
  env: { MEDUSA_FF_RBAC: 'true' },
  testSuite: ({ api, getContainer }) => {
    let container: MedusaContainer
    let manager: Awaited<ReturnType<typeof makeUser>>
    let managerHeaders: Record<string, string>

    const pg = () => container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    const rawClosure = (id: string) => pg()('tally_register_closure').where({ id }).first()
    const corrections = (closureId: string) => pg()('tally_register_closure_correction').where({ closure_id: closureId })
    async function roleId(name: string) {
      return (await container.resolve(Modules.RBAC).listRbacRoles({ name }))[0].id
    }
    async function makeUser(role?: string, names = {}, password = 'integration-test-password') {
      const email = `recount-${randomUUID()}@example.com`
      const user = await container.resolve(Modules.USER).createUsers({ email, ...names })
      const auth = container.resolve(Modules.AUTH)
      const { authIdentity, error } = await auth.register('emailpass', { body: { email, password } })
      expect(error).toBeUndefined()
      await auth.updateAuthIdentities({ id: authIdentity!.id, app_metadata: { user_id: user.id } })
      if (role) await container.resolve(ContainerRegistrationKeys.LINK).create({
        [Modules.USER]: { user_id: user.id }, [Modules.RBAC]: { rbac_role_id: role },
      })
      return { user, email, password }
    }
    async function signIn(user: { email: string; password: string }) {
      const login = await api.post('/auth/user/emailpass', { email: user.email, password: user.password })
      expect(login.status).toBe(200)
      return { Authorization: `Bearer ${login.data.token}`, 'X-Tally-Protocol': '1' }
    }
    async function cashier(names = {}) {
      const user = await makeUser(await roleId('POS cashier'), names)
      return { ...user, headers: await signIn(user) }
    }
    function command<P>(type: string, payload: P) {
      return { id: randomUUID(), type, version: 1, payload, createdAt: openedAt, deviceId: 'test-recount', attempt: 1 }
    }
    async function post(commands: unknown[]) {
      const response = await api.post('/tally/v1/commands', { commands }, { headers: managerHeaders })
      expect(response.data.results.map(result => result.status)).toEqual(commands.map(() => 'applied'))
    }
    async function openSession(registerId = randomUUID()) {
      const opening = command('register.session.open', { sessionId: randomUUID(), registerId, openedAt, countedFloatMinor: 100 })
      await post([opening])
      return opening.payload
    }
    async function makeClosure(registerId = randomUUID(), number = 1) {
      const { sessionId } = await openSession(registerId)
      const closureId = randomUUID()
      await post([
        command('register.session.transition', { sessionId, status: 'closed', at: closedAt, counted: CLOSE_COUNTED }),
        command('register.closure.submit', {
          closureId, sessionId, registerId, number, openedAt, closedAt, tillExpected: TILL_EXPECTED, counted: CLOSE_COUNTED,
          periodSalesTotalMinor: 0, periodRefundsTotalMinor: 0, perpetualSalesTotalMinor: 0, perpetualRefundsTotalMinor: 0,
          unsyncedCount: 0, unsyncedTotalMinor: 0, softwareVersion: '1.0', orderIds: [], movementIds: [],
        }),
      ])
      return closureId
    }
    function recount(closureId: string, body: Record<string, unknown>, headers = managerHeaders) {
      return api.post(`/tally/v1/closures/${closureId}/recount`, {
        correctionId: randomUUID(), counted: { cash: 1000, external: 290 }, reason: 'Found a note under the tray', ...body,
      }, { headers, validateStatus: () => true })
    }
    function getClosure(closureId: string, headers = managerHeaders) {
      return api.get(`/tally/v1/closures/${closureId}`, { headers, validateStatus: () => true })
    }
    function registerApproval(sessionId: string, password: string, headers: Record<string, string>) {
      return api.post('/tally/v1/register-approvals', { sessionId, variance: { cash: -20 }, email: manager.email, password },
        { headers, validateStatus: () => true })
    }

    beforeEach(async () => {
      container = getContainer()
      await tallyPosRoles({ container, args: [] })
      manager = await makeUser(await roleId('POS manager'), { first_name: 'Ada', last_name: 'Lovelace' })
      managerHeaders = await signIn(manager)
    })

    it('T1: a manager recounts alone; variance is on the close basis and the closure row is unchanged', async () => {
      const closureId = await makeClosure()
      const before = await rawClosure(closureId)
      const response = await recount(closureId, { correctionId: 'rc-t1' })
      expect(response.status).toBe(200)
      expect(response.data.closure.corrections).toEqual([{
        id: 1, correctionId: 'rc-t1', type: 'recount', createdAt: expect.any(String),
        actor: { id: manager.user.id, name: 'Ada Lovelace' }, approver: null, reason: 'Found a note under the tray',
        figures: { counted: { cash: 1000, external: 290 }, variance: { cash: 0, external: -10 } },
      }])
      expect(response.data.closure).toMatchObject({ closureId, counted: CLOSE_COUNTED, tillExpected: TILL_EXPECTED, correctionsCount: 1 })
      const after = await rawClosure(closureId)
      expect(after).toEqual(before)
      expect([after.counted, after.variance, after.expected, after.till_expected]).toEqual([CLOSE_COUNTED, null, null, TILL_EXPECTED])
    })

    it('T1: with a stored server expected, variance is counted minus expected and tenders follow it', async () => {
      const closureId = await makeClosure()
      await pg()('tally_register_closure').where({ id: closureId }).update({ expected: JSON.stringify({ cash: 1100, external: 280 }) })
      const response = await recount(closureId, {})
      expect(response.status).toBe(200)
      expect(response.data.closure.expected).toEqual({ cash: 1100, external: 280 })
      expect(response.data.closure.corrections[0].figures.variance).toEqual({ cash: -100, external: 10 })
    })

    it('T13: recounts against the stored figure that includes cash taken on a parked sale', async () => {
      const registerId = randomUUID(), sessionId = randomUUID(), closureId = randomUUID()
      const counted = { cash: 1600 }
      const heldPayments = [{ clientPaymentId: randomUUID(), method: 'cash', amountMinor: 500 }]
      const closing = command('register.closure.submit', { closureId, sessionId, registerId, number: 1, openedAt, closedAt,
        tillExpected: { cash: 1100 }, counted, periodSalesTotalMinor: 0, periodRefundsTotalMinor: 0, perpetualSalesTotalMinor: 0,
        perpetualRefundsTotalMinor: 0, unsyncedCount: 0, unsyncedTotalMinor: 0, softwareVersion: '1.0', orderIds: [], movementIds: [], heldPayments })
      await post([command('register.session.open', { sessionId, registerId, openedAt, countedFloatMinor: 1100 }),
        command('register.session.transition', { sessionId, status: 'closed', at: closedAt, counted }), { ...closing, version: 7 }])
      const before = await rawClosure(closureId)
      expect(before).toMatchObject({ expected: { cash: 1600 }, variance: { cash: 0 }, held_payments: heldPayments })
      const response = await recount(closureId, { counted: { cash: 1500 } })
      expect(response.status).toBe(200)
      expect(response.data.closure.corrections[0].figures).toEqual({ counted: { cash: 1500 }, variance: { cash: -100 } })
      expect(await rawClosure(closureId)).toEqual(before)
    })

    it('T2: a cashier without approval is refused approval_required and nothing is written', async () => {
      const closureId = await makeClosure()
      const response = await recount(closureId, {}, (await cashier()).headers)
      expect(response.status).toBe(409)
      expect(response.data).toEqual({ code: 'approval_required', message: expect.any(String) })
      expect(await corrections(closureId)).toHaveLength(0)
    })

    it("T3: a cashier with a manager's approval recounts; actor and approver are recorded", async () => {
      const closureId = await makeClosure()
      const actor = await cashier({ first_name: 'Grace', last_name: 'Hopper' })
      const response = await recount(closureId, { approval: { username: manager.email, password: manager.password } }, actor.headers)
      expect(response.status).toBe(200)
      expect(response.data.closure.corrections[0]).toMatchObject({ id: 1,
        actor: { id: actor.user.id, name: 'Grace Hopper' }, approver: { id: manager.user.id, name: 'Ada Lovelace' } })
      const [row] = await corrections(closureId)
      expect(row).toMatchObject({ actor_id: actor.user.id, approver_id: manager.user.id, approver_name: 'Ada Lovelace' })
    })

    it('T4: a wrong password is refused approval_invalid', async () => {
      const closureId = await makeClosure()
      const response = await recount(closureId, { approval: { username: manager.email, password: 'wrong-password' } },
        (await cashier()).headers)
      expect(response.status).toBe(401)
      expect(response.data).toEqual({ code: 'approval_invalid', message: expect.any(String) })
      expect(await corrections(closureId)).toHaveLength(0)
    })

    it('T5: a non-manager approver is refused approval_forbidden', async () => {
      const closureId = await makeClosure()
      const approver = await makeUser(await roleId('POS cashier'))
      const response = await recount(closureId, { approval: { username: approver.email, password: approver.password } },
        (await cashier()).headers)
      expect(response.status).toBe(403)
      expect(response.data).toEqual({ code: 'approval_forbidden', message: expect.any(String) })
      expect(await corrections(closureId)).toHaveLength(0)
    })

    it('T6: a second recount appends a second correction and leaves the first as it was', async () => {
      const closureId = await makeClosure()
      const first = await recount(closureId, { correctionId: 'rc-t6-a' })
      expect(first.status).toBe(200)
      const firstRow = await corrections(closureId).first()
      const second = await recount(closureId, { correctionId: 'rc-t6-b', counted: { cash: 990, external: 300 }, reason: 'Again' })
      expect(second.status).toBe(200)
      expect(second.data.closure.corrections.map(c => [c.id, c.correctionId])).toEqual([[1, 'rc-t6-a'], [2, 'rc-t6-b']])
      expect(second.data.closure.corrections[0]).toEqual(first.data.closure.corrections[0])
      expect(second.data.closure.corrections[1].figures).toEqual({ counted: { cash: 990, external: 300 }, variance: { cash: -10, external: 0 } })
      expect(await pg()('tally_register_closure_correction').where({ id: firstRow.id }).first()).toEqual(firstRow)
      expect(second.data.closure.correctionsCount).toBe(2)
    })

    it('T7: a replay writes once and spends no approval; the same id with other figures is refused invalid', async () => {
      const closureId = await makeClosure()
      const actor = await cashier()
      const body = { correctionId: 'rc-t7', approval: { username: manager.email, password: manager.password } }
      expect((await recount(closureId, body, actor.headers)).status).toBe(200)
      const replay = await recount(closureId, { ...body, approval: { username: manager.email, password: 'wrong-password' } }, actor.headers)
      expect(replay.status).toBe(200)
      expect(replay.data.closure.corrections).toHaveLength(1)
      expect(await corrections(closureId)).toHaveLength(1)
      const other = await recount(closureId, { ...body, counted: { cash: 1001, external: 290 } }, actor.headers)
      expect(other.status).toBe(409)
      expect(other.data).toEqual({ code: 'invalid', message: expect.any(String) })
      expect(await corrections(closureId)).toHaveLength(1)
    })

    it('T8: unknown and soft-deleted closures answer 404; a user without tally_pos use is refused by the policy', async () => {
      for (const id of [randomUUID(), await makeClosure()]) {
        if ((await getClosure(id)).status === 200)
          await pg()('tally_register_closure').where({ id }).update({ deleted_at: new Date() })
        const get = await getClosure(id)
        const posted = await recount(id, {})
        expect([get.status, posted.status]).toEqual([404, 404])
        expect(get.data).toEqual({ code: 'not_found', message: expect.any(String) })
        expect(posted.data).toEqual(get.data)
      }
      const closureId = await makeClosure()
      const outsider = await signIn(await makeUser())
      const reference = await api.get(`/tally/v1/registers/${randomUUID()}/closures`, { headers: outsider, validateStatus: () => true })
      expect(reference.status).toBe(403)
      for (const response of [await getClosure(closureId, outsider), await recount(closureId, {}, outsider)]) {
        expect(response.status).toBe(reference.status)
        expect(response.data).toMatchObject({ type: 'forbidden', message: 'Forbidden' })
      }
      expect(await corrections(closureId)).toHaveLength(0)
    })

    it('T9: five failed recount approvals lock the recount and register approvals for that cashier', async () => {
      const closureId = await makeClosure()
      const actor = await cashier()
      for (let i = 0; i < 5; i++) expect((await recount(closureId,
        { approval: { username: manager.email, password: 'wrong-password' } }, actor.headers)).status).toBe(401)
      const locked = await recount(closureId, { approval: { username: manager.email, password: manager.password } }, actor.headers)
      expect(locked.status).toBe(429)
      expect(locked.data).toEqual({ code: 'approval_locked', message: expect.any(String) })
      const { sessionId } = await openSession()
      const approval = await registerApproval(sessionId, manager.password, actor.headers)
      expect(approval.status).toBe(429)
      expect(approval.data.code).toBe('approval_rate_limited')
      expect(await corrections(closureId)).toHaveLength(0)
    })

    it('T10: five failed register approvals lock a recount approval for that cashier', async () => {
      const closureId = await makeClosure()
      const actor = await cashier()
      const { sessionId } = await openSession()
      for (let i = 0; i < 5; i++) expect((await registerApproval(sessionId, 'wrong-password', actor.headers)).status).toBe(401)
      const locked = await recount(closureId, { approval: { username: manager.email, password: manager.password } }, actor.headers)
      expect(locked.status).toBe(429)
      expect(locked.data.code).toBe('approval_locked')
    })

    it('T10b: a recount and a release approval share the limit in both directions', async () => {
      const closureId = await makeClosure()
      const release = (password: string, headers: Record<string, string>) => api.post('/tally/v1/release-approvals',
        { email: manager.email, password }, { headers, validateStatus: () => true })
      const wrong = { approval: { username: manager.email, password: 'wrong-password' } }
      const first = await cashier()
      for (let i = 0; i < 5; i++) expect((await recount(closureId, wrong, first.headers)).status).toBe(401)
      const refused = await release(manager.password, first.headers)
      expect(refused.status).toBe(429)
      expect(refused.data.code).toBe('approval_rate_limited')
      const second = await cashier()
      for (let i = 0; i < 5; i++) expect((await release('wrong-password', second.headers)).status).toBe(401)
      const locked = await recount(closureId, { approval: { username: manager.email, password: manager.password } }, second.headers)
      expect(locked.status).toBe(429)
      expect(locked.data.code).toBe('approval_locked')
      expect(await corrections(closureId)).toHaveLength(0)
    })

    it('T11: the approver password appears in no log, body or stored row', async () => {
      const closureId = await makeClosure()
      const secretManager = await makeUser(await roleId('POS manager'), {}, SECRET)
      const secretCashier = await makeUser(await roleId('POS cashier'), {}, SECRET)
      const [first, second] = [await cashier(), await cashier()]
      const captured: string[] = []
      const keep = (chunk: unknown) => { captured.push(typeof chunk === 'string' ? chunk : String(chunk)) }
      const stdout = process.stdout.write.bind(process.stdout)
      const stderr = process.stderr.write.bind(process.stderr)
      const consoles = (['log', 'info', 'warn', 'error', 'debug'] as const).map(level => [level, console[level]] as const)
      process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => { keep(chunk); return stdout(chunk as string, ...rest as []) }) as never
      process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => { keep(chunk); return stderr(chunk as string, ...rest as []) }) as never
      for (const [level] of consoles) console[level] = (...args: unknown[]) => { keep(args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ')) }
      const responses: unknown[] = []
      try {
        const wrong = await recount(closureId, { approval: { username: manager.email, password: SECRET } }, first.headers)
        const forbidden = await recount(closureId, { approval: { username: secretCashier.email, password: SECRET } }, first.headers)
        const ok = await recount(closureId, { approval: { username: secretManager.email, password: SECRET } }, first.headers)
        for (let i = 0; i < 5; i++) await recount(closureId, { approval: { username: manager.email, password: SECRET } }, second.headers)
        const locked = await recount(closureId, { approval: { username: secretManager.email, password: SECRET } }, second.headers)
        expect([wrong.status, forbidden.status, ok.status, locked.status]).toEqual([401, 403, 200, 429])
        responses.push(...[wrong, forbidden, ok, locked].map(response => response.data))
      } finally {
        process.stdout.write = stdout as never
        process.stderr.write = stderr as never
        for (const [level, original] of consoles) console[level] = original
      }
      const rows = async (table: string) => (await pg().raw(`select row_to_json(t)::text as row from ${table} t`)).rows.map(r => r.row)
      const correctionRows = await rows('tally_register_closure_correction')
      expect(correctionRows.length).toBeGreaterThan(0)
      for (const text of [...captured, JSON.stringify(responses), ...correctionRows, ...await rows('tally_register_approval')])
        expect(text).not.toContain(SECRET)
    })

    it('T12: GET shows the corrections and correctionsCount; /info says pluginContract 17', async () => {
      const closureId = await makeClosure()
      expect((await getClosure(closureId)).data.closure).toMatchObject({ closureId, corrections: [], correctionsCount: 0 })
      const posted = await recount(closureId, { correctionId: 'rc-t12' })
      const response = await getClosure(closureId)
      expect(response.status).toBe(200)
      const { unlisted, ...closure } = response.data.closure
      expect({ closure }).toEqual(posted.data)
      expect(unlisted).toMatchObject({ sales: { count: 0 }, refunds: { count: 0 }, movements: { count: 0 } })
      expect(response.data.closure).toMatchObject({ closureId, number: 1, counted: CLOSE_COUNTED, tillExpected: TILL_EXPECTED,
        correctionsCount: 1, corrections: [{ id: 1, correctionId: 'rc-t12', type: 'recount' }] })
      expect(response.data.closure).not.toHaveProperty('variance')
      const info = await api.get('/tally/v1/info', { headers: managerHeaders })
      expect(info.data.pluginContract).toBe(41)
    })

    it("T13: the register closures list counts each closure's corrections: 0, 1 and 2", async () => {
      const registerId = randomUUID()
      const expected = [] as { closureId: string; correctionsCount: number }[]
      for (const count of [0, 1, 2]) {
        const closureId = await makeClosure(registerId, count + 1)
        for (let sequence = 1; sequence <= count; sequence++) expect((await recount(closureId, {})).status).toBe(200)
        expected.unshift({ closureId, correctionsCount: count })
      }
      const page = await api.get(`/tally/v1/registers/${registerId}/closures`, { headers: managerHeaders })
      expect(page.data.closures).toMatchObject(expected)
    })

    it("T14: the register closures list carries each closure's corrections as its own answer does, beside the filed figures", async () => {
      const registerId = randomUUID(), variance = { cash: -50, external: 0 }, ids: string[] = []
      for (const count of [0, 1, 2]) {
        const closureId = await makeClosure(registerId, count + 1)
        await pg()('tally_register_closure').where({ id: closureId }).update({ expected: JSON.stringify(TILL_EXPECTED), variance: JSON.stringify(variance) })
        for (let sequence = 1; sequence <= count; sequence++)
          expect((await recount(closureId, { reason: `Count ${sequence}`, counted: { cash: 950 + sequence * 25, external: 300 } })).status).toBe(200)
        ids.unshift(closureId)
      }
      const list = async () => (await api.get(`/tally/v1/registers/${registerId}/closures`, { headers: managerHeaders })).data.closures
      const [two, one, none] = await list()
      expect([two, one, none].map(row => row.closureId)).toEqual(ids)
      for (const row of [two, one]) expect(row.corrections).toStrictEqual((await getClosure(row.closureId)).data.closure.corrections)
      expect(two.corrections.map(c => [c.id, c.reason, c.figures.counted.cash])).toEqual([[1, 'Count 1', 975], [2, 'Count 2', 1000]])
      expect(one.corrections).toHaveLength(1)
      expect(none).not.toHaveProperty('corrections')
      for (const row of [two, one, none]) expect(row).toMatchObject({ counted: CLOSE_COUNTED, expected: TILL_EXPECTED, variance })
      await corrections(two.closureId).where({ sequence: 1 }).update({ deleted_at: new Date() })
      await corrections(one.closureId).update({ deleted_at: new Date() })
      const [left, emptied] = await list()
      expect(left).toStrictEqual({ ...two, correctionsCount: 1, corrections: [two.corrections[1]] })
      expect(emptied).toMatchObject({ closureId: one.closureId, correctionsCount: 0 })
      expect(emptied).not.toHaveProperty('corrections')
    })

    it('T15: a late recount is refused until the till has seen the first one', async () => {
      const id = await makeClosure()
      expect((await recount(id, { correctionId: 'B', afterRecount: 0 })).status).toBe(200)
      const late = await recount(id, { correctionId: 'A', afterRecount: 0, counted: CLOSE_COUNTED })
      expect(late.status).toBe(409)
      expect(late.data).toEqual({ code: 'newer_recount',
        message: 'This closure was recounted again in the meantime. Check the newest recount first.' })
      expect((await getClosure(id)).data.closure.corrections).toMatchObject([{ id: 1, correctionId: 'B' }])
      expect((await recount(id, { correctionId: 'A', afterRecount: 1, counted: CLOSE_COUNTED })).status).toBe(200)
      expect((await getClosure(id)).data.closure.corrections).toMatchObject([
        { correctionId: 'B' }, { id: 2, correctionId: 'A', figures: { counted: CLOSE_COUNTED } },
      ])
    })

    it('T16: a till that saw only the first recount cannot replace the second', async () => {
      const id = await makeClosure()
      expect((await recount(id, { correctionId: 'A', afterRecount: 0 })).status).toBe(200)
      expect((await recount(id, { correctionId: 'B', afterRecount: 1 })).status).toBe(200)
      const late = await recount(id, { correctionId: 'C', afterRecount: 1 })
      expect(late.status).toBe(409)
      expect(late.data.code).toBe('newer_recount')
      expect((await getClosure(id)).data.closure.corrections).toMatchObject([{ correctionId: 'A' }, { correctionId: 'B' }])
    })

    it('T17: replaying the first recount succeeds and leaves the second last', async () => {
      const id = await makeClosure(), first = { correctionId: 'A', afterRecount: 0, counted: TILL_EXPECTED, reason: 'First' }
      expect((await recount(id, first)).status).toBe(200)
      expect((await recount(id, { correctionId: 'B', afterRecount: 1, counted: CLOSE_COUNTED })).status).toBe(200)
      expect((await recount(id, first)).status).toBe(200)
      // The route answers known replays itself. A replay first seen under the lock must also win.
      const service = container.resolve<TallyRegisterModuleService>(TALLY_REGISTER_MODULE)
      expect(await service.appendRecount({ ...first, closureId: id, actorId: manager.user.id, actorName: 'Ada Lovelace',
        approverId: null, approverName: null })).toBe('replay')
      expect((await getClosure(id)).data.closure.corrections).toMatchObject([
        { correctionId: 'A' }, { correctionId: 'B', figures: { counted: CLOSE_COUNTED } },
      ])
    })

    it.each([{ n: 18, afterRecount: 1 }, { n: 19, afterRecount: 0 }])(
      'T$n: a late sale does not prevent a recount after $afterRecount', async ({ afterRecount }) => {
        const id = await makeClosure()
        if (afterRecount) expect((await recount(id, { correctionId: 'A', afterRecount: 0 })).status).toBe(200)
        await pg()('tally_register_closure_correction').insert({ id: randomUUID(), closure_id: id, sequence: afterRecount + 1,
          correction_id: 'sale', type: 'late_sale', actor_id: manager.user.id, actor_name: 'Ada Lovelace', reason: 'Late sale',
          figures: { expected_delta: { cash: 100 }, sales_delta: 100, refunds_delta: 0, cash_delta: 100 } })
        expect((await recount(id, { correctionId: 'B', afterRecount })).status).toBe(200)
        expect((await getClosure(id)).data.closure.corrections).toMatchObject([
          ...(afterRecount ? [{ type: 'recount', correctionId: 'A' }] : []),
          { type: 'late_sale' }, { type: 'recount', correctionId: 'B', id: afterRecount + 2 },
        ])
      })

    it('T20: an older till without afterRecount can still append a recount', async () => {
      const id = await makeClosure()
      expect((await recount(id, { correctionId: 'B', afterRecount: 0 })).status).toBe(200)
      expect((await recount(id, { correctionId: 'A' })).status).toBe(200)
      expect((await getClosure(id)).data.closure.corrections).toMatchObject([{ correctionId: 'B' }, { correctionId: 'A' }])
    })

    it('T21: a basis ahead of the store is accepted', async () => {
      const id = await makeClosure()
      expect((await recount(id, { correctionId: 'A', afterRecount: 5 })).status).toBe(200)
      expect((await getClosure(id)).data.closure.corrections).toMatchObject([{ id: 1, correctionId: 'A' }])
    })

    it.each([-1, 1.5, '1', null])('T22: invalid afterRecount %p writes nothing', async afterRecount => {
      const id = await makeClosure()
      const invalid = await recount(id, { afterRecount })
      expect(invalid.status).toBe(400)
      expect(invalid.data).toMatchObject({ code: 'invalid', message: expect.stringContaining('afterRecount') })
      expect((await getClosure(id)).data.closure.corrections).toEqual([])
    })

    it('T23: only one of two simultaneous first recounts is recorded', async () => {
      const id = await makeClosure()
      const results = await Promise.all(['A', 'B'].map(correctionId => recount(id, { correctionId, afterRecount: 0 })))
      expect(results.map(r => r.status).sort()).toEqual([200, 409])
      expect(results.find(r => r.status === 409)!.data.code).toBe('newer_recount')
      const winner = results[0].status === 200 ? 'A' : 'B'
      expect((await getClosure(id)).data.closure.corrections).toMatchObject([{ id: 1, type: 'recount', correctionId: winner }])
    })

    it('T24: recounts of another closure do not count as newer', async () => {
      const other = await makeClosure(), id = await makeClosure()
      expect((await recount(other, { correctionId: 'A', afterRecount: 0 })).status).toBe(200)
      expect((await recount(other, { correctionId: 'B', afterRecount: 1 })).status).toBe(200)
      expect((await recount(id, { correctionId: 'C', afterRecount: 0 })).status).toBe(200)
      expect((await getClosure(id)).data.closure.corrections).toMatchObject([{ id: 1, type: 'recount', correctionId: 'C' }])
    })
  },
})
