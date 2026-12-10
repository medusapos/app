import type { MedusaContainer } from '@medusajs/framework/types'
import { Modules } from '@medusajs/framework/utils'
import { parseReaderSettings, readerSettings } from '../reader-settings'

const locked = { readerIds: ['a', 'b'], defaultReaderId: 'a', lockToDefault: true }
const options = { providerId: 'provider', locationId: 'location', ...locked }
const container = (metadata: Record<string, unknown>) => ({ resolve: (name: string) => {
  expect(name).toBe(Modules.STORE)
  return { listStores: async () => [{ id: 'store', metadata }] }
} }) as MedusaContainer

describe('reader settings', () => {
  it.each([
    [{}, {}],
    [{ readerIds: ['a', 'b'] }, { readerIds: ['a', 'b'] }],
    [{ readerIds: ['a'], defaultReaderId: 'a', lockToDefault: true }, { readerIds: ['a'], defaultReaderId: 'a', lockToDefault: true }],
    [{ defaultReaderId: 'x' }, { defaultReaderId: 'x' }],
    [{ readerIds: null, defaultReaderId: null, lockToDefault: null }, {}],
    [{ lockToDefault: false }, {}],
  ])('U1 normalises %p', (value, settings) => {
    expect(parseReaderSettings(value)).toStrictEqual({ ok: true, settings })
  })

  it.each([
    ['non-object', 'text'], ['array', []], ['unknown key', { readers: [] }], ['empty list', { readerIds: [] }],
    ['51 ids', { readerIds: Array.from({ length: 51 }, (_, index) => String(index)) }],
    ['duplicate', { readerIds: ['a', 'a'] }], ['empty id', { readerIds: [''] }], ['long id', { readerIds: ['a'.repeat(256)] }],
    ['unlisted default', { readerIds: ['a'], defaultReaderId: 'b' }], ['non-boolean lock', { lockToDefault: 'no', defaultReaderId: 'a' }],
    ['lock without default', { lockToDefault: true }],
  ])('U2 refuses %s', (_, value) => {
    expect(parseReaderSettings(value)).toMatchObject({ ok: false })
  })

  it('U3 uses the option fields when no settings are stored', async () => {
    expect(await readerSettings(container({}), options)).toStrictEqual({ ok: true, source: 'options', settings: locked })
  })

  it('U4 replaces every option field when settings are stored', async () => {
    const stored = { readerIds: ['c'] }
    expect(await readerSettings(container({ tally_terminal: stored }), options)).toStrictEqual({ ok: true, source: 'store', settings: stored })
  })

  it('U5 refuses invalid stored settings instead of using the options', async () => {
    expect(await readerSettings(container({ tally_terminal: { readerIds: [] } }), options)).toEqual({
      ok: false, problem: expect.stringMatching(/^The store's tally_terminal reader settings are invalid/),
    })
  })
})
