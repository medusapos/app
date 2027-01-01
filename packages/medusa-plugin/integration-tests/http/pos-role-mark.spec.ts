import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, FeatureFlag, Modules } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import tallyPosRoles from '../../src/scripts/tally-pos-roles'

jest.setTimeout(180000)

// Register RBAC before the test runner evaluates medusa-config.
FeatureFlag.setFlag('rbac', true)

const MARK = 'tally_pos_role'
const roles = [['cashier', 'POS cashier'], ['manager', 'POS manager']] as const

medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app'),
  env: { MEDUSA_FF_RBAC: 'true' },
  testSuite: ({ api, getContainer }) => {
    let container: MedusaContainer
    let admin: Record<string, string>
    let customer: string, home: string, group: string, product: string
    beforeAll(() => { container = getContainer() })

    const rbac = () => container.resolve(Modules.RBAC)
    const script = () => tallyPosRoles({ container, args: [] })
    const role = async (filter: object) => (await rbac().listRbacRoles(filter))[0]
    const send = (method: string, url: string, data: object | undefined, headers: Record<string, string>) =>
      api.request({ method, url, data, headers, validateStatus: () => true })

    async function login(roleIds: string[]) {
      const email = `mark-${randomUUID()}@example.com`
      const password = 'integration-test-password'
      const user = await container.resolve(Modules.USER).createUsers({ email })
      const auth = container.resolve(Modules.AUTH)
      const { authIdentity } = await auth.register('emailpass', { body: { email, password } })
      await auth.updateAuthIdentities({ id: authIdentity!.id, app_metadata: { user_id: user.id } })
      for (const roleId of roleIds) {
        await container.resolve(ContainerRegistrationKeys.LINK).create({
          [Modules.USER]: { user_id: user.id }, [Modules.RBAC]: { rbac_role_id: roleId },
        })
      }
      const { data } = await api.post('/auth/user/emailpass', { email, password })
      return { headers: { Authorization: `Bearer ${data.token}`, 'X-Tally-Protocol': '1' }, userId: user.id }
    }

    /** A role of the store's own with these permissions, under the given parent roles. */
    async function shopRole(keys: string[], parents: string[] = []): Promise<string> {
      const [created] = await rbac().createRbacRoles([{ name: `Shop ${randomUUID()}` }])
      const policies = await rbac().listRbacPolicies({ key: keys })
      expect(policies).toHaveLength(keys.length)
      await rbac().createRbacRolePolicies(policies.map(policy => ({ role_id: created.id, policy_id: policy.id })))
      if (parents.length) await rbac().createRbacRoleParents(parents.map(parent_id => ({ role_id: created.id, parent_id })))
      return created.id
    }

    /** Every limited kind of write; the last ones delete, so a login that may do them all runs them once. */
    const writes = () => [
      ['POST', `/admin/customers/${customer}`, { metadata: { changed: true } }],
      ['POST', `/admin/customers/${customer}/addresses`, { metadata: { changed: true } }],
      ['POST', `/admin/customers/${customer}/addresses/${home}`, { metadata: { changed: true } }],
      ['POST', `/admin/customers/${customer}/customer-groups`, { add: [group] }],
      ['POST', `/admin/products/${product}`, { description: 'Changed' }],
      ['DELETE', `/admin/customers/${customer}/addresses/${home}`, undefined],
      ['DELETE', `/admin/products/${product}`, undefined],
      ['DELETE', `/admin/customers/${customer}`, undefined],
    ] as const
    async function statuses(headers: Record<string, string>) {
      const answers: (string | number)[][] = []
      for (const [method, url, body] of writes()) answers.push([method, url, (await send(method, url, body, headers)).status])
      return answers
    }
    const all = (status: number) => writes().map(([method, url]) => [method, url, status])
    const everyWrite = ['customer:read', 'customer:update', 'customer:delete', 'customer_address:create', 'customer_address:update',
      'customer_address:delete', 'product:read', 'product:update', 'product:delete']
    const limited = async (roleIds: string[]) => expect(await statuses((await login(roleIds)).headers)).toEqual(all(403))

    beforeEach(async () => {
      await script()
      admin = (await login(['role_super_admin'])).headers
      const post = async (url: string, body: object) => (await api.post(url, body, { headers: admin })).data
      customer = (await post('/admin/customers', { email: `old-${randomUUID()}@example.com` })).customer.id
      home = (await post(`/admin/customers/${customer}/addresses`, { city: 'Hamburg', country_code: 'de' })).customer.addresses?.[0]?.id
        ?? (await api.get(`/admin/customers/${customer}?fields=*addresses`, { headers: admin })).data.customer.addresses[0].id
      group = (await post('/admin/customer-groups', { name: `Group ${randomUUID()}` })).customer_group.id
      product = (await post('/admin/products', { title: 'Shirt', options: [{ title: 'Size', values: ['M'] }] })).product.id
    })

    describe.each(roles)('the %s role', (mark, name) => {
      it('carries its mark, and keeps its limits under a name the shop chose', async () => {
        const { id } = await role({ name })
        const renamed = await send('POST', `/admin/rbac/roles/${id}`, { name: `Kasse ${mark}` }, admin)
        expect(renamed.status).toBe(200)
        expect(await role({ id })).toMatchObject({ name: `Kasse ${mark}`, metadata: { [MARK]: mark } })
        await limited([id])
      })

      it('keeps its limits by its name when it has no mark yet', async () => {
        const { id } = await role({ name })
        await rbac().updateRbacRoles({ id, metadata: { [MARK]: '' } })
        expect((await role({ id })).metadata?.[MARK]).toBeUndefined()
        await limited([id])
      })

      it('sets its limits for a role built on it, one and two levels up, whatever edits that role is given', async () => {
        const { id } = await role({ name })
        const edits = everyWrite.filter(key => !key.endsWith(':delete'))
        const senior = await shopRole(edits, [id])
        await limited([senior])
        await limited([await shopRole(edits, [senior])])
      })

      it('lets a role built on it delete what that role is given to delete, and changes nothing else', async () => {
        const { id } = await role({ name })
        const { headers } = await login([await shopRole(everyWrite, [id])])
        expect(await statuses(headers)).toEqual(writes().map(([method, url]) => [method, url, method === 'DELETE' ? 200 : 403]))
      })

      it('sets no limits for a second role of the same login', async () => {
        const { id } = await role({ name })
        const { headers } = await login([id, await shopRole(everyWrite)])
        expect(await statuses(headers)).toEqual(all(200))
      })

      it('sets no limits for a second role beside a role built on it', async () => {
        const { id } = await role({ name })
        const { headers } = await login([await shopRole([], [id]), await shopRole(everyWrite)])
        expect(await statuses(headers)).toEqual(all(200))
      })

      it('is refused every limited write once it is deleted, also on a login that signed in before', async () => {
        const { id } = await role({ name })
        const before = await login([id])
        expect((await send('POST', `/admin/customers/${customer}`, { first_name: 'New' }, before.headers)).status).toBe(200)
        await rbac().softDeleteRbacRoles([id])
        expect(await role({ id })).toBeUndefined()
        expect(await statuses(before.headers)).toEqual(all(403))
      })

      it('changes no role, its own least of all', async () => {
        const { id } = await role({ name })
        const before = await role({ id })
        const { headers, userId } = await login([id])
        for (const body of [{ name: 'Free' }, { metadata: { [MARK]: '' } }, { metadata: { [MARK]: 'none' } }, { metadata: null },
          { name: 'Free', metadata: { [MARK]: '' } }]) {
          expect([body, (await send('POST', `/admin/rbac/roles/${id}`, body, headers)).status]).toEqual([body, 403])
        }
        const added = await rbac().listRbacPolicies({ key: ['customer:delete'] })
        expect((await send('POST', `/admin/rbac/roles/${id}/policies`, { policies: [added[0].id] }, headers)).status).toBe(403)
        expect((await send('DELETE', `/admin/rbac/roles/${id}`, undefined, headers)).status).toBe(403)
        expect((await send('POST', `/admin/rbac/roles/${id}/users`, { users: [userId] }, headers)).status).toBe(403)
        expect(await role({ id })).toEqual(before)
        expect(await statuses(headers)).toEqual(all(403))
      })

      it.each(['with its mark', 'built on it'])('gains nothing from a further role %s', async how => {
        const { id } = await role({ name })
        const { headers, userId } = await login([id])
        const further = how === 'built on it' ? await shopRole([], [id])
          : (await rbac().createRbacRoles({ name: `Own ${randomUUID()}`, metadata: { [MARK]: mark } })).id
        expect((await send('POST', `/admin/rbac/roles/${further}/users`, { users: [userId] }, headers)).status).toBe(403)
        expect((await send('POST', `/admin/users/${userId}/roles`, { roles: [further] }, headers)).status).toBe(403)
        await limited([further, id])
        expect(await statuses(headers)).toEqual(all(403))
      })
    })

    it("a role of the store's own has no limits but its permissions", async () => {
      expect(await statuses((await login([await shopRole(everyWrite)])).headers)).toEqual(all(200))
    })

    describe('tally-pos-roles', () => {
      const count = async () => (await rbac().listRbacRoles({})).length

      it('sets the mark on both roles, and a second run changes nothing', async () => {
        const before = [await role({ name: 'POS cashier' }), await role({ name: 'POS manager' })]
        expect(before.map(entry => entry.metadata)).toEqual([{ [MARK]: 'cashier' }, { [MARK]: 'manager' }])
        const roleCount = await count()
        await script()
        expect([await role({ name: 'POS cashier' }), await role({ name: 'POS manager' })]).toEqual(before)
        expect(await count()).toBe(roleCount)
      })

      it('adds the mark to a role without one and keeps its other metadata', async () => {
        const { id } = await role({ name: 'POS cashier' })
        await rbac().updateRbacRoles({ id, metadata: { [MARK]: '', shop: 'kept' } })
        expect((await role({ id })).metadata).toEqual({ shop: 'kept' })
        await script()
        expect((await role({ id })).metadata).toEqual({ shop: 'kept', [MARK]: 'cashier' })
      })

      it('finds a marked role under another name, makes no second one and adds its missing permissions', async () => {
        const { id } = await role({ name: 'POS cashier' })
        await rbac().updateRbacRoles({ id, name: 'Kasse' })
        const links = await rbac().listRbacRolePolicies({ role_id: id })
        await rbac().deleteRbacRolePolicies([links[0].id])
        const roleCount = await count()
        const info = jest.spyOn(container.resolve(ContainerRegistrationKeys.LOGGER), 'info')
        try {
          await script()
          expect(info).toHaveBeenCalledWith(`tally_pos roles: "Kasse" existing, 1 policies added (found by its mark, ${id})`)
          expect(info).toHaveBeenCalledWith('tally_pos roles: "POS manager" existing, 0 policies added')
        } finally {
          info.mockRestore()
        }
        expect(await count()).toBe(roleCount)
        expect(await role({ name: 'POS cashier' })).toBeUndefined()
        expect(await rbac().listRbacRolePolicies({ role_id: id })).toHaveLength(links.length)
      })

      describe('when the name and mark disagree', () => {
        let exitCode: typeof process.exitCode
        beforeEach(() => {
          exitCode = process.exitCode
          process.exitCode = undefined
        })
        afterEach(() => { process.exitCode = exitCode })

        async function expectStopped(ids: string[], errors = 1) {
          const state = async () => ({
            roles: (await rbac().listRbacRoles({}, { order: { id: 'ASC' } }))
              .map(({ id, name, metadata }) => ({ id, name, metadata })),
            links: await rbac().listRbacRolePolicies({}, { order: { id: 'ASC' } }),
          })
          const before = await state()
          const error = jest.spyOn(container.resolve(ContainerRegistrationKeys.LOGGER), 'error')
          try {
            await script()
            expect(await state()).toEqual(before)
            expect(process.exitCode).toBe(1)
            expect(error).toHaveBeenCalledTimes(errors)
            for (const [message] of error.mock.calls) {
              expect(message).toMatch(/^tally_pos roles:/)
              for (const id of ids) expect(message).toContain(id)
            }
            return error.mock.calls[0][0] as string
          } finally {
            error.mockRestore()
          }
        }

        it('stops when the newer of two roles with the same mark has the original name', async () => {
          const { id } = await role({ name: 'POS cashier' })
          await rbac().updateRbacRoles({ id, name: 'Kasse' })
          const newer = await rbac().createRbacRoles({ name: 'POS cashier', metadata: { [MARK]: 'cashier' } })
          await expectStopped([id, newer.id])
        })

        it('reports both conflicts when each POS role has the other mark', async () => {
          const cashier = await role({ name: 'POS cashier' })
          const manager = await role({ name: 'POS manager' })
          await rbac().updateRbacRoles({ id: cashier.id, metadata: { [MARK]: 'manager' } })
          await rbac().updateRbacRoles({ id: manager.id, metadata: { [MARK]: 'cashier' } })
          await expectStopped([cashier.id, manager.id], 2)
        })

        it('creates no manager role when the cashier roles conflict', async () => {
          const cashier = await role({ name: 'POS cashier' })
          const manager = await role({ name: 'POS manager' })
          await rbac().updateRbacRoles({ id: cashier.id, name: 'Kasse' })
          const named = await rbac().createRbacRoles({ name: 'POS cashier' })
          await rbac().softDeleteRbacRoles([manager.id])
          try {
            await expectStopped([cashier.id, named.id])
            expect(await role({ name: 'POS manager' })).toBeUndefined()
          } finally {
            await rbac().deleteRbacRoles([named.id])
            await rbac().updateRbacRoles({ id: cashier.id, name: 'POS cashier' })
            await rbac().restoreRbacRoles([manager.id])
          }
        })

        it('quotes a role name with a line break on one line', async () => {
          const { id } = await role({ name: 'POS cashier' })
          await rbac().updateRbacRoles({ id, name: 'Shop\nKasse' })
          const named = await rbac().createRbacRoles({ name: 'POS cashier' })
          const message = await expectStopped([id, named.id])
          expect(message).toContain('"Shop\\nKasse"')
          expect(message).not.toMatch(/[\r\n]/)
        })

        describe.each(roles)('the %s role', (mark, name) => {
          it.each(['no permissions', 'one permission'])('stops when another role has the original name and %s', async permissions => {
            const marked = await role({ name })
            const links = await rbac().listRbacRolePolicies({ role_id: marked.id })
            for (const [, original] of roles) {
              const { id } = await role({ name: original })
              const [link] = await rbac().listRbacRolePolicies({ role_id: id })
              await rbac().deleteRbacRolePolicies([link.id])
            }
            await rbac().updateRbacRoles({ id: marked.id, name: `Shop ${mark}` })
            const keys = permissions === 'one permission' ? ['product:delete'] : []
            const id = await shopRole(keys)
            await rbac().updateRbacRoles({ id, name })
            const message = await expectStopped([marked.id, id])
            expect(message).toContain(`"Shop ${mark}" (${marked.id}) has the ${mark} mark, but "${name}" (${id}) has the original name. Nothing was changed.`)
            expect(message).toContain('The right role is the one your staff have. Medusa Admin lists the users of each role.')
            const first = message.indexOf('First, give everyone who has the other role the right role. Then take all permissions away from the other role.')
            expect(first).toBeGreaterThan(-1)
            expect(message).toContain('Without the POS name and the mark, the plugin no longer limits it.')
            expect(message.indexOf(`If the marked role is the right one, rename "${name}" (${id}) and run the script again.`)).toBeGreaterThan(first)
            expect(message.indexOf(`If the role with the original name is the right one, an owner must remove the mark with POST /admin/rbac/roles/${marked.id}`)).toBeGreaterThan(first)
            expect((await role({ id })).metadata?.[MARK]).toBeUndefined()
            const own = await rbac().listRbacRolePolicies({ role_id: id })
            expect(own.map(link => link.policy_id)).toEqual((await rbac().listRbacPolicies({ key: keys })).map(policy => policy.id))
            if (keys.length) return

            await rbac().updateRbacRoles({ id, name: 'Other' })
            process.exitCode = undefined
            await script()
            expect(process.exitCode).not.toBe(1)
            const restored = await rbac().listRbacRolePolicies({ role_id: marked.id })
            expect(restored.map(link => link.policy_id).sort()).toEqual(links.map(link => link.policy_id).sort())
            expect(await rbac().listRbacRolePolicies({ role_id: id })).toEqual([])
            expect((await role({ id })).metadata?.[MARK]).toBeUndefined()
          })
        })

        it('takes the role with the original name once an owner removes the other mark', async () => {
          const { id } = await role({ name: 'POS cashier' })
          const links = await rbac().listRbacRolePolicies({ role_id: id })
          await rbac().deleteRbacRolePolicies(links.map(link => link.id))
          await rbac().updateRbacRoles({ id, metadata: { [MARK]: '' } })
          const other = await rbac().createRbacRoles({ name: 'Other', metadata: { [MARK]: 'cashier' } })
          await rbac().createRbacRolePolicies(links.map(link => ({ role_id: other.id, policy_id: link.policy_id })))
          const message = await expectStopped([id, other.id])
          const url = `/admin/rbac/roles/${other.id}`
          const body = { metadata: { [MARK]: '' } }
          expect(message).toContain(`POST ${url}`)
          expect(message).toContain(JSON.stringify(body))
          const permissions = await rbac().listRbacRolePolicies({ role_id: other.id })
          expect(permissions).toHaveLength(links.length)
          await rbac().deleteRbacRolePolicies(permissions.map(link => link.id))
          expect((await send('POST', url, body, admin)).status).toBe(200)
          process.exitCode = undefined
          await script()
          expect(process.exitCode).not.toBe(1)
          expect((await role({ id })).metadata?.[MARK]).toBe('cashier')
          const restored = await rbac().listRbacRolePolicies({ role_id: id })
          expect(restored.map(link => link.policy_id).sort()).toEqual(links.map(link => link.policy_id).sort())
          expect(await rbac().listRbacRolePolicies({ role_id: other.id })).toEqual([])
          expect((await role({ id: other.id })).metadata?.[MARK]).toBeUndefined()
        })

        it('stops when the role named POS manager has the cashier mark', async () => {
          const cashier = await role({ name: 'POS cashier' })
          const manager = await role({ name: 'POS manager' })
          await rbac().softDeleteRbacRoles([cashier.id])
          await rbac().updateRbacRoles({ id: manager.id, metadata: { [MARK]: 'cashier' } })
          const message = await expectStopped([manager.id])
          expect(message).toContain('POS manager')
          expect(message).toContain('cashier')
          expect(message).toContain('People who have this role keep it as POS cashier. The script then creates a new POS manager role.')
        })

        it('stops when the role named POS cashier has the manager mark', async () => {
          const cashier = await role({ name: 'POS cashier' })
          const manager = await role({ name: 'POS manager' })
          await rbac().softDeleteRbacRoles([manager.id])
          await rbac().updateRbacRoles({ id: cashier.id, metadata: { [MARK]: 'manager' } })
          const message = await expectStopped([cashier.id])
          expect(message).toContain(`"POS cashier" (${cashier.id}) has the POS cashier name and the POS manager mark.`)
          expect(message).toContain('People who have this role keep it as POS manager. The script then creates a new POS cashier role. Give it to the people who need it.')
        })
      })

      it('takes the older role when two carry the same mark', async () => {
        const { id } = await role({ name: 'POS cashier' })
        const [copy] = await rbac().createRbacRoles([{ name: 'Copy', metadata: { [MARK]: 'cashier' } }])
        await script()
        expect(await rbac().listRbacRolePolicies({ role_id: copy.id })).toEqual([])
        await rbac().updateRbacRoles({ id, name: 'Kasse' })
        await script()
        expect(await rbac().listRbacRolePolicies({ role_id: copy.id })).toEqual([])
        expect(await role({ name: 'POS cashier' })).toBeUndefined()
      })
    })
  },
})
