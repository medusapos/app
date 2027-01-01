import type { MedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { ContainerRegistrationKeys } from '@medusajs/framework/utils'
import { limitPosRoleBody, requirePosRolePermission } from '../pos-role-permission'

const remove = { resource: 'price_list', operation: 'delete' }
const create = { resource: 'product', operation: 'create' }
const update = { resource: 'product', operation: 'update' }
const posCashier = async () => ({ data: [{ name: 'POS cashier' }] })

/** Runs the check; `policies` answers Medusa's permission read, `names` the role lookup. */
async function run({ actions = [remove], roles = ['role_1'], rbac = true, policies = async () => ({ data: [] }), names = async () => ({ data: [] }), words, fields, body }: {
  words?: string, fields?: string[], body?: object,
  actions?: { resource: string, operation: string }[], roles?: string[] | null, rbac?: boolean,
  policies?: (id: string) => Promise<unknown>, names?: (ids: string[]) => Promise<unknown>,
}) {
  const graph = jest.fn(({ fields, filters }) => fields.includes('name') ? names(filters.id) : policies(filters.id))
  const services: Record<string, unknown> = {
    [ContainerRegistrationKeys.FEATURE_FLAG_ROUTER]: { isFeatureEnabled: () => rbac },
    [ContainerRegistrationKeys.QUERY]: { graph },
  }
  const next = jest.fn()
  const req = { body, auth_context: { app_metadata: roles ? { roles } : {} }, scope: { resolve: (key: string) => services[key] } }
  const check = fields ? limitPosRoleBody(update, words, fields) : requirePosRolePermission(...actions)
  const error = await check(req as unknown as MedusaRequest, {} as MedusaResponse, next).then(() => null, e => e)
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
    expect(graph).toHaveBeenLastCalledWith({ entity: 'rbac_role', fields: ['id', 'name', 'metadata', 'policies.*'], filters: { id: roles } })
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

describe('limitPosRoleBody', () => {
  const fields = ['title', 'status', 'categories']
  const product = "A POS role may change only a product's"
  const customer = "A POS role may change only a customer's"
  const roles = ['role_pos', 'role_merchant']
  const merchant = { id: roles[1], name: 'Merchant' }
  const names = async () => ({ data: [{ id: roles[0], name: 'POS manager' }, merchant] })
  it.each([
    { fields, body: { title: 'New', categories: [], status: 'draft' } }, { fields, body: {} }, { fields },
    { fields: [], rbac: false }, { words: customer, fields: ['email'], body: { metadata: {} }, rbac: false }, { fields: [], roles: null }, { fields: [], roles: [] },
  ])('passes %j without a lookup', async input => {
    const { error, next, graph } = await run(input)
    expect(error).toBeNull()
    expect(next.mock.calls).toEqual([[]])
    expect(graph).not.toHaveBeenCalled()
  })

  it.each([
    [product, fields, { title: 'New', metadata: {} }, "A POS role may change only a product's title, status and categories"],
    [customer, ['email', 'phone'], { email: 'a@example.com', metadata: {} }, "A POS role may change only a customer's email and phone"],
    ["A POS role may set only an address's", ['city', 'phone'], { customer_id: 'x' }, "A POS role may set only an address's city and phone"],
    [undefined, [], {}, 'A POS role may not do this'],
  ] as const)('says "%s" and limits a POS role to %j', async (words, allowed, body, message) => {
    const { error, next, graph } = await run({ words, fields: [...allowed], body, names: posCashier })
    expect(error).toMatchObject({ type: 'forbidden', message })
    expect(next).not.toHaveBeenCalled()
    expect(graph).toHaveBeenCalledTimes(1)
  })

  it('passes a merchant role alone', async () => {
    const { next } = await run({ fields: [], roles: [merchant.id], names: async () => ({ data: [merchant] }) })
    expect(next.mock.calls).toEqual([[]])
  })

  it.each([true, false])('uses the merchant role’s update permission (%s)', async granted => {
    const policies = async () => ({ data: [{ policies: granted ? [update] : [] }] })
    const { error, next, graph } = await run({ fields: [], roles, names, policies })
    expect(graph.mock.calls.flat()).toEqual([
      { entity: 'rbac_role', fields: ['id', 'name', 'metadata', 'policies.*'], filters: { id: roles } },
      { entity: 'rbac_role', fields: ['id', 'policies.*'], filters: { id: merchant.id } },
    ])
    if (granted) expect(next.mock.calls).toEqual([[]])
    else expect(error).toMatchObject({ type: 'forbidden' })
  })

  const down = async () => { throw new Error('database down') }
  it.each([[{ names: down }, 'database down'], [{ names: async () => ({}) }, "The login's roles could not be read"],
    [{ names, policies: down }, 'database down']] as const)('refuses a failed lookup %#', async (answers, message) => {
    const { error, next } = await run({ fields: [], roles, ...answers })
    expect(error.message).toBe(message)
    expect(next).not.toHaveBeenCalled()
  })
})

describe.each([
  { guard: 'requirePosRolePermission', fields: undefined, message: 'A POS role may not do this. Required permission: product:create, product:update' },
  { guard: 'limitPosRoleBody', fields: [], message: 'A POS role may not do this' },
])('$guard', ({ fields, message }) => {
  const input = { fields, actions: [create, update] }
  const shop = { id: 'shop', name: 'Shop' }
  const child = { id: 'role_1', name: 'Senior', policies: [
    { ...update, inherited_from_role_id: null }, { ...remove, inherited_from_role_id: 'parent' },
  ] }
  const policies = async (id: string) => ({ data: [{ policies: id === shop.id ? [create, update] : [update] }] })

  it.each(['cashier', 'manager'])('limits a marked %s role under its current name', async mark => {
    const names = jest.fn(async () => ({ data: [{ ...child, metadata: { tally_pos_role: mark } }] }))
    const { error, next } = await run({ ...input, names, policies })
    expect(error).toMatchObject({ type: 'forbidden', message })
    expect(next).not.toHaveBeenCalled()
    expect(names).toHaveBeenCalledTimes(1)
  })

  it('passes a shop role with other metadata in one lookup', async () => {
    const names = jest.fn(async () => ({ data: [{ ...shop, metadata: { tally_pos_role: 'other' },
      policies: [{ ...update, inherited_from_role_id: null }] }] }))
    const { error, next } = await run({ ...input, roles: [shop.id], names })
    expect(error).toBeNull()
    expect(next.mock.calls).toEqual([[]])
    expect(names).toHaveBeenCalledTimes(1)
  })

  it.each([
    { id: 'parent', name: 'Register', metadata: { tally_pos_role: 'cashier' } },
    { id: 'parent', name: 'POS manager' },
  ])('limits a role built on $name', async parent => {
    const names = jest.fn(async (ids: string[]) => ({ data: ids.includes(parent.id) ? [parent] : [child] }))
    const { error, next, graph } = await run({ ...input, names, policies })
    expect(error).toMatchObject({ type: 'forbidden', message })
    expect(next).not.toHaveBeenCalled()
    expect(names.mock.calls).toEqual([[[child.id]], [[parent.id]]])
    expect(graph).toHaveBeenLastCalledWith({ entity: 'rbac_role', fields: ['id', 'name', 'metadata'], filters: { id: [parent.id] } })
  })

  it('limits a role built on a POS role and a shop role', async () => {
    const parents = [{ id: 'parent', name: 'POS cashier' }, { id: 'store', name: 'Store' }]
    const both = { ...child, policies: [...child.policies, { ...update, inherited_from_role_id: 'store' }] }
    const names = async (ids: string[]) => ({ data: [both, ...parents].filter(role => ids.includes(role.id)) })
    const { error, next } = await run({ ...input, names, policies })
    expect(error).toMatchObject({ type: 'forbidden', message })
    expect(next).not.toHaveBeenCalled()
  })

  it('honours the permissions of a separate shop role', async () => {
    const parents = [{ id: 'parent', name: 'POS cashier' }, { id: 'store', name: 'Store' }]
    const roles = [child, { ...shop, policies: [{ ...update, inherited_from_role_id: 'store' }] }]
    const names = jest.fn(async (ids: string[]) => ({ data: [...roles, ...parents].filter(role => ids.includes(role.id)) }))
    const { error, next, graph } = await run({ ...input, roles: [child.id, shop.id], names, policies })
    expect(error).toBeNull()
    expect(next.mock.calls).toEqual([[]])
    if (fields) {
      expect(names.mock.calls).toEqual([[[child.id, shop.id]], [['parent', 'store']]])
      expect(graph).toHaveBeenLastCalledWith({ entity: 'rbac_role', fields: ['id', 'policies.*'], filters: { id: shop.id } })
    } else expect(names).not.toHaveBeenCalled()
  })

  it('refuses an unreadable parent role list', async () => {
    const names = async (ids: string[]) => ids.includes('parent') ? {} : { data: [child] }
    const { error, next } = await run({ ...input, names })
    expect(error.message).toBe("The login's roles could not be read")
    expect(next).not.toHaveBeenCalled()
  })

  it('refuses when no login role is returned', async () => {
    const { error, next } = await run(input)
    expect(error).toMatchObject({ type: 'forbidden', message })
    expect(next).not.toHaveBeenCalled()
  })
})

it.each([true, false])('limitPosRoleBody uses the returned role’s update permission (%s)', async granted => {
  const names = async () => ({ data: [{ id: 'shop', name: 'Shop' }] })
  const policies = jest.fn(async () => ({ data: [{ policies: granted ? [update] : [] }] }))
  const { error, next } = await run({ fields: [], roles: ['shop', 'missing'], names, policies })
  expect(policies.mock.calls).toEqual([['shop']])
  if (granted) expect(next.mock.calls).toEqual([[]])
  else expect(error).toMatchObject({ type: 'forbidden', message: 'A POS role may not do this' })
})
