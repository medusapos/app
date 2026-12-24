import type { MedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { ContainerRegistrationKeys } from '@medusajs/framework/utils'
import { requirePosRolePermission } from '../pos-role-permission'

const remove = { resource: 'price_list', operation: 'delete' }
const create = { resource: 'product', operation: 'create' }
const update = { resource: 'product', operation: 'update' }
const posCashier = async () => ({ data: [{ name: 'POS cashier' }] })

/** Runs the check; `policies` answers Medusa's permission read, `names` the role lookup. */
async function run({ actions = [remove], roles = ['role_1'], rbac = true, policies = async () => ({ data: [] }), names = async () => ({ data: [] }) }: {
  actions?: { resource: string, operation: string }[], roles?: string[] | null, rbac?: boolean, policies?: () => Promise<unknown>, names?: () => Promise<unknown>,
}) {
  const graph = jest.fn(({ fields }: { fields: string[] }) => fields.includes('policies.*') ? policies() : names())
  const services: Record<string, unknown> = {
    [ContainerRegistrationKeys.FEATURE_FLAG_ROUTER]: { isFeatureEnabled: () => rbac },
    [ContainerRegistrationKeys.QUERY]: { graph },
  }
  const next = jest.fn()
  const req = { auth_context: { app_metadata: roles ? { roles } : {} }, scope: { resolve: (key: string) => services[key] } }
  const error = await requirePosRolePermission(...actions)(req as unknown as MedusaRequest, {} as MedusaResponse, next).then(() => null, e => e)
  return { error, next, graph }
}

describe('requirePosRolePermission', () => {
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

  it.each([
    [[remove], 'A POS role may not delete this. Required permission: price_list:delete'],
    [[update], 'A POS role may not do this. Required permission: product:update'],
    [[create, update], 'A POS role may not do this. Required permission: product:create, product:update'],
  ])('names every permission of %j in the refusal', async (actions, message) => {
    const { error } = await run({ actions, names: posCashier })
    expect(error).toMatchObject({ type: 'forbidden', message })
  })

  it.each([[[create], false], [[update], false], [[create, update], true]])('two actions with only %j granted pass on: %s', async (granted, passes) => {
    const { error, next } = await run({ actions: [create, update], names: posCashier, policies: async () => ({ data: [{ policies: granted }] }) })
    expect(next).toHaveBeenCalledTimes(passes ? 1 : 0)
    if (passes) expect(error).toBeNull()
    else expect(error.message).toBe('A POS role may not do this. Required permission: product:create, product:update')
  })
})
