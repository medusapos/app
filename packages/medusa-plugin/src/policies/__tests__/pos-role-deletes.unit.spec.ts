import type { MedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { ContainerRegistrationKeys } from '@medusajs/framework/utils'
import { refusePosRoleDelete } from '../pos-role-deletes'

/** Runs the check; `policies` answers Medusa's permission read, `names` the role lookup. */
async function run({ roles = ['role_1'], rbac = true, policies = async () => ({ data: [] }), names = async () => ({ data: [] }) }: {
  roles?: string[] | null, rbac?: boolean, policies?: () => Promise<unknown>, names?: () => Promise<unknown>,
}) {
  const graph = jest.fn(({ fields }: { fields: string[] }) => fields.includes('policies.*') ? policies() : names())
  const services: Record<string, unknown> = {
    [ContainerRegistrationKeys.FEATURE_FLAG_ROUTER]: { isFeatureEnabled: () => rbac },
    [ContainerRegistrationKeys.QUERY]: { graph },
  }
  const next = jest.fn()
  const req = { auth_context: { app_metadata: roles ? { roles } : {} }, scope: { resolve: (key: string) => services[key] } }
  const error = await refusePosRoleDelete('price_list')(req as unknown as MedusaRequest, {} as MedusaResponse, next).then(() => null, e => e)
  return { error, next, graph }
}

describe('refusePosRoleDelete', () => {
  const down = async () => { throw new Error('database down') }
  it.each([
    ['the permission check throws', { policies: down }],
    ['the role lookup throws', { names: down }],
    ['the role lookup answers undefined', { names: async () => undefined }],
    ['the role lookup answers no list', { names: async () => ({ data: undefined }) }],
    ['a role is a POS role', { names: async () => ({ data: [{ name: 'Merchant' }, { name: 'POS manager' }] }) }],
  ])('refuses when %s', async (_when, answers) => {
    const { error, next } = await run(answers)
    expect(error).toBeInstanceOf(Error)
    expect(next).not.toHaveBeenCalled()
  })

  it.each([['with RBAC off', { rbac: false }], ['for a login without roles', { roles: null }], ['for an empty role list', { roles: [] }]])(
    'passes on %s, without a lookup', async (_when, login) => {
      const { error, next, graph } = await run({ ...login, names: down, policies: down })
      expect(error).toBeNull()
      expect(next.mock.calls).toEqual([[]])
      expect(graph).not.toHaveBeenCalled()
    })

  it('looks up every role of the login, wherever the POS role stands in the list', async () => {
    const roles = ['role_merchant', 'role_pos']
    const { graph } = await run({ roles })
    expect(graph).toHaveBeenLastCalledWith({ entity: 'rbac_role', fields: ['name'], filters: { id: roles } })
  })

  it("passes on for a merchant's own role", async () => {
    const { error, next } = await run({ names: async () => ({ data: [{ name: 'POS manager 2' }] }) })
    expect(error).toBeNull()
    expect(next.mock.calls).toEqual([[]])
  })
})
