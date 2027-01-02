import registerModule from '../../modules/tally-register'
import { refuseRoles } from '../no-roles'

const sentence = "This version of the Tally POS plugin doesn't support Medusa's roles yet. Use the version for Medusa 2.21, or turn roles off."
/** Runs the register module's own loaders, as Medusa does at the start, with this configuration. */
const start = async (config: unknown) => {
  for (const loader of registerModule.loaders ?? []) await loader({ container: { resolve: () => config } as never })
}

describe('refuseRoles', () => {
  it('throws the sentence when roles are on', () => expect(() => refuseRoles(() => true)).toThrow(new Error(sentence)))
  it('does nothing when roles are off', () => expect(refuseRoles(() => false)).toBeUndefined())
  it('throws when the question fails', () =>
    expect(() => refuseRoles(() => { throw new Error('no answer') })).toThrow('no answer'))
})

describe('the server start', () => {
  it.each([
    ['by its name', { rbac: { resolve: '@medusajs/medusa/rbac' } }],
    ['by its name alone', { rbac: true }],
    ['under another name', { roles: { resolve: '@medusajs/medusa/rbac' } }],
    ['by its definition', { roles: { resolve: './roles', definition: { key: 'rbac' } } }],
  ])('stops when the role module is added %s', (_, modules) => expect(start({ modules })).rejects.toThrow(sentence))

  it.each([
    ['is absent', { tally_register: { resolve: './modules/tally-register' } }],
    ['is off', { rbac: false }],
    ['is disabled', { rbac: { resolve: '@medusajs/medusa/rbac', disable: true } }],
  ])('goes on when the role module %s', (_, modules) => expect(start({ modules })).resolves.toBeUndefined())

  it.each([['configuration', undefined], ['module list', {}]])('stops when there is no %s to read', (_, config) =>
    expect(start(config)).rejects.toThrow("can't tell whether roles are on"))
})
