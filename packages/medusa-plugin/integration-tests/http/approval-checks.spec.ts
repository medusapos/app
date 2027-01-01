import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, FeatureFlag, Modules } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import tallyPosRoles from '../../src/scripts/tally-pos-roles'

jest.setTimeout(180000)
FeatureFlag.setFlag('rbac', true)

const routes = [
  { route: 'device-clear-approvals', code: 'approval_rate_limited' },
  { route: 'release-approvals', code: 'approval_rate_limited' },
  { route: 'recount', code: 'approval_locked' },
]

medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app'),
  env: { MEDUSA_FF_RBAC: 'true' },
  testSuite: ({ api, getContainer }) => {
    let container: MedusaContainer
    let manager: Awaited<ReturnType<typeof makeUser>>
    let headers: Record<string, string>

    async function makeUser(name: string) {
      const [role] = await container.resolve(Modules.RBAC).listRbacRoles({ name })
      const email = `approval-${randomUUID()}@example.com`
      const password = 'integration-test-password'
      const user = await container.resolve(Modules.USER).createUsers({ email })
      const auth = container.resolve(Modules.AUTH)
      const { authIdentity, error } = await auth.register('emailpass', { body: { email, password } })
      expect(error).toBeUndefined()
      await auth.updateAuthIdentities({ id: authIdentity!.id, app_metadata: { user_id: user.id } })
      await container.resolve(ContainerRegistrationKeys.LINK).create({
        [Modules.USER]: { user_id: user.id }, [Modules.RBAC]: { rbac_role_id: role.id },
      })
      return { user, email, password }
    }
    async function signIn({ email, password }: Awaited<ReturnType<typeof makeUser>>) {
      const login = await api.post('/auth/user/emailpass', { email, password })
      expect(login.status).toBe(200)
      return { Authorization: `Bearer ${login.data.token}`, 'X-Tally-Protocol': '1' }
    }
    async function makeClosure() {
      const openedAt = '2026-01-01T08:00:00.000Z', closedAt = '2026-01-01T10:00:00.000Z'
      const sessionId = randomUUID(), registerId = randomUUID(), closureId = randomUUID()
      const counted = { cash: 950, external: 300 }
      const managerHeaders = await signIn(manager)
      function command(type: string, payload: unknown) {
        return { id: randomUUID(), type, version: 1, payload, createdAt: openedAt, deviceId: 'test-recount', attempt: 1 }
      }
      async function post(commands: unknown[]) {
        const response = await api.post('/tally/v1/commands', { commands }, { headers: managerHeaders })
        expect(response.data.results.map(result => result.status)).toEqual(commands.map(() => 'applied'))
      }
      await post([command('register.session.open', { sessionId, registerId, openedAt, countedFloatMinor: 100 })])
      await post([
        command('register.session.transition', { sessionId, status: 'closed', at: closedAt, counted }),
        command('register.closure.submit', {
          closureId, sessionId, registerId, number: 1, openedAt, closedAt, tillExpected: { cash: 1000, external: 300 }, counted,
          periodSalesTotalMinor: 0, periodRefundsTotalMinor: 0, perpetualSalesTotalMinor: 0, perpetualRefundsTotalMinor: 0,
          unsyncedCount: 0, unsyncedTotalMinor: 0, softwareVersion: '1.0', orderIds: [], movementIds: [],
        }),
      ])
      return closureId
    }
    async function approvals(route: string) {
      const endpoint = route === 'recount' ? `closures/${await makeClosure()}/recount` : route
      return (password: string, timeout = 0) => {
        const body = route === 'recount' ? {
          correctionId: randomUUID(), counted: { cash: 1000, external: 290 }, reason: 'Found a note under the tray',
          approval: { username: manager.email, password },
        } : { email: manager.email, password }
        return api.post(`/tally/v1/${endpoint}`, body, { headers, timeout, validateStatus: () => true })
      }
    }

    beforeEach(async () => {
      container = getContainer()
      await tallyPosRoles({ container, args: [] })
      headers = await signIn(await makeUser('POS cashier'))
      manager = await makeUser('POS manager')
    })
    afterEach(() => { jest.restoreAllMocks() })

    it.each(routes)('$route counts wrong answers after the caller times out', async ({ route, code }) => {
      const approve = await approvals(route)
      const auth = container.resolve(Modules.AUTH)
      const authenticate = auth.authenticate.bind(auth)
      let finish!: () => void
      const pending = new Promise<void>(resolve => { finish = resolve })
      const checks = jest.spyOn(auth, 'authenticate').mockImplementation(async (...args) => {
        await pending
        return authenticate(...args)
      })
      try {
        await Promise.all(Array.from({ length: 5 }, () =>
          expect(approve('wrong-password', 2_000)).rejects.toMatchObject({ code: 'ECONNABORTED' })))
        expect(checks).toHaveBeenCalledTimes(5)
      } finally {
        finish()
      }
      const answers = await Promise.all(checks.mock.results.map(result => result.value))
      expect(answers.map(answer => answer.success)).toEqual([false, false, false, false, false])
      expect(await approve(manager.password)).toMatchObject({ status: 429, data: { code } })
    })

    it.each(routes)('$route stops counting checks that throw while reading the manager’s name', async ({ route }) => {
      const approve = await approvals(route)
      const users = container.resolve(Modules.USER)
      const retrieve = users.retrieveUser.bind(users)
      const lookup = jest.spyOn(users, 'retrieveUser').mockImplementation(async (id, ...args) => {
        if (id === manager.user.id) throw new Error('Name unavailable')
        return retrieve(id, ...args)
      })
      for (let i = 0; i < 5; i++) expect((await approve(manager.password)).status).toBe(500)
      expect(lookup.mock.calls.filter(([id]) => id === manager.user.id)).toHaveLength(5)
      lookup.mockRestore()
      expect((await approve(manager.password)).status).toBe(200)
    })

    it.each(routes)('$route counts wrong passwords across a successful approval', async ({ route, code }) => {
      const approve = await approvals(route)
      for (let i = 0; i < 4; i++) expect((await approve('wrong-password')).status).toBe(401)
      expect((await approve(manager.password)).status).toBe(200)
      expect((await approve('wrong-password')).status).toBe(401)
      expect(await approve(manager.password)).toMatchObject({ status: 429, data: { code } })
    })
  },
})
