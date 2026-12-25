import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, FeatureFlag, Modules } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import tallyPosRoles from '../../src/scripts/tally-pos-roles'

jest.setTimeout(180000)

// Register RBAC before the test runner evaluates medusa-config.
FeatureFlag.setFlag('rbac', true)

medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app'),
  env: { MEDUSA_FF_RBAC: 'true' },
  testSuite: ({ api, getContainer }) => {
    let container: MedusaContainer
    let cashier: Awaited<ReturnType<typeof makeUser>>
    let headers: Record<string, string>

    async function roleId(name: string) {
      return (await container.resolve(Modules.RBAC).listRbacRoles({ name }))[0].id
    }
    async function makeUser(role?: string, names = {}) {
      const email = `release-${randomUUID()}@example.com`
      const password = 'integration-test-password'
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
    async function requester({ email, password }: Awaited<ReturnType<typeof makeUser>>) {
      const login = await api.post('/auth/user/emailpass', { email, password })
      expect(login.status).toBe(200)
      return { Authorization: `Bearer ${login.data.token}`, 'X-Tally-Protocol': '1' }
    }
    function approve(body: Record<string, unknown>, actorHeaders = headers) {
      return api.post('/tally/v1/release-approvals', body, { headers: actorHeaders, validateStatus: () => true })
    }
    beforeEach(async () => {
      container = getContainer()
      await tallyPosRoles({ container, args: [] })
      cashier = await makeUser(await roleId('POS cashier'))
      headers = await requester(cashier)
    })

    it('approves a manager with the variance right alone and returns their id and name', async () => {
      const rbac = container.resolve(Modules.RBAC)
      const [role] = await rbac.createRbacRoles([{ name: `Variance approver ${randomUUID()}` }])
      const [policy] = await rbac.listRbacPolicies({ key: ['tally_pos:approve_variance'] })
      await rbac.createRbacRolePolicies([{ role_id: role.id, policy_id: policy.id }])
      const manager = await makeUser(role.id, { first_name: 'Ada', last_name: 'Lovelace' })
      const response = await approve({ email: manager.email, password: manager.password })
      expect(response.status).toBe(200)
      expect(response.data).toEqual({ approvedBy: manager.user.id, approvedByName: 'Ada Lovelace' })
      expect(response.headers['set-cookie']).toBeUndefined()
    })

    it('uses the email when an approver has no name', async () => {
      const admin = await makeUser('role_super_admin')
      const response = await approve({ email: admin.email, password: admin.password })
      expect(response.status).toBe(200)
      expect(response.data).toEqual({ approvedBy: admin.user.id, approvedByName: admin.email })
    })

    it("refuses the requesting cashier's own credentials", async () => {
      const response = await approve({ email: cashier.email, password: cashier.password })
      expect(response.status).toBe(403)
      expect(response.data).toEqual({ code: 'approval_forbidden', message: "This user can't approve a release." })
    })

    it('uses the same credential error for a wrong password and an unknown email', async () => {
      const manager = await makeUser(await roleId('POS manager'))
      const wrong = await approve({ email: manager.email, password: 'wrong-password' })
      const unknown = await approve({ email: `${randomUUID()}@example.com`, password: manager.password })
      expect([wrong.status, unknown.status]).toEqual([401, 401])
      expect(wrong.data).toEqual({ code: 'approval_invalid_credentials', message: "The manager's email or password is not correct." })
      expect(unknown.data).toEqual(wrong.data)
    })

    it('rejects missing and empty credentials', async () => {
      for (const [field, other] of [['email', 'password'], ['password', 'email']]) {
        for (const body of [{ [other]: 'value' }, { [other]: 'value', [field]: '' }]) {
          const response = await approve(body)
          expect(response.status).toBe(400)
          expect(response.data).toEqual({ code: 'invalid_payload', message: `${field}: expected a non-empty string` })
        }
      }
    })

    it('requires a token and tally_pos:use', async () => {
      const manager = await makeUser(await roleId('POS manager'))
      const body = { email: manager.email, password: manager.password }
      expect((await approve(body, { 'X-Tally-Protocol': '1' })).status).toBe(401)
      const response = await approve(body, await requester(await makeUser()))
      expect(response.status).toBe(403)
      expect(response.data).toMatchObject({ type: 'forbidden', message: 'Forbidden' })
    })
  },
})
