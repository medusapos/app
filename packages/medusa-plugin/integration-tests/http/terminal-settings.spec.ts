import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, FeatureFlag, Modules } from '@medusajs/framework/utils'
import { createRegionsWorkflow } from '@medusajs/medusa/core-flows'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import tallyPosRoles from '../../src/scripts/tally-pos-roles'
import { fakeStripe, installFakeStripeFetch } from '../fake-stripe'

jest.setTimeout(180000)
FeatureFlag.setFlag('rbac', true)

const url = '/admin/tally/terminal'
const till = '/tally/v1/terminal/readers'
const defaults = { readerIds: ['tmr_A', 'tmr_B'], defaultReaderId: 'tmr_A', lockToDefault: false }
const locked = { readerIds: ['tmr_C'], defaultReaderId: 'tmr_C', lockToDefault: true }

medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app'),
  env: { MEDUSA_FF_RBAC: 'true' },
  testSuite: ({ api, getContainer }) => {
    let container: MedusaContainer
    let headers: Record<string, string>
    let restoreFetch: () => void
    const stores = () => container.resolve(Modules.STORE)
    const store = async () => (await stores().listStores({}, { order: { created_at: 'ASC' }, take: 1 }))[0]

    async function loginWithRole(roleId: string) {
      const email = `pos-${randomUUID()}@example.com`
      const password = 'integration-test-password'
      const user = await container.resolve(Modules.USER).createUsers({ email })
      const auth = container.resolve(Modules.AUTH)
      const { authIdentity, error } = await auth.register('emailpass', { body: { email, password } })
      expect(error).toBeUndefined()
      await auth.updateAuthIdentities({ id: authIdentity!.id, app_metadata: { user_id: user.id } })
      await container.resolve(ContainerRegistrationKeys.LINK).create({
        [Modules.USER]: { user_id: user.id }, [Modules.RBAC]: { rbac_role_id: roleId },
      })
      const login = await api.post('/auth/user/emailpass', { email, password })
      expect(login.status).toBe(200)
      return { Authorization: `Bearer ${login.data.token}`, 'X-Tally-Protocol': '1' }
    }

    beforeAll(() => { container = getContainer(); restoreFetch = installFakeStripeFetch() })
    afterAll(() => restoreFetch())
    beforeEach(async () => {
      headers = await loginWithRole('role_super_admin')
      fakeStripe.reset()
      fakeStripe.addReader('tmr_A', { location: 'tml_test', label: 'Front counter' })
      fakeStripe.addReader('tmr_B', { location: 'tml_test', label: '', status: 'offline' })
      fakeStripe.addReader('tmr_C', { location: 'tml_test', label: 'Back office' })
      fakeStripe.addReader('tmr_D', { location: 'tml_elsewhere', label: 'Other shop' })
    })
    afterEach(async () => { await api.delete(url, { headers }) })

    it('I1 returns option settings and all readers at the location', async () => {
      const response = await api.get(url, { headers })
      expect(response.status).toBe(200)
      expect(response.data).toEqual({ configured: true, source: 'options', settings: defaults, options: defaults, readers: [
        { id: 'tmr_A', label: 'Front counter', status: 'online' }, { id: 'tmr_B', label: 'tmr_B', status: 'offline' },
        { id: 'tmr_C', label: 'Back office', status: 'online' },
      ] })
    })

    it('I2 saves the settings without replacing other metadata and applies them to the till', async () => {
      const existing = await store()
      await stores().updateStores(existing.id, { metadata: { ...existing.metadata, unrelated: 'keep' } })
      const saved = await api.put(url, locked, { headers })
      expect(saved.status).toBe(200)
      expect(saved.data).toMatchObject({ source: 'store', settings: locked, options: defaults })
      expect((await store()).metadata).toMatchObject({ unrelated: 'keep', tally_terminal: locked })
      expect((await api.get(till, { headers })).data).toEqual({
        readers: [{ id: 'tmr_C', label: 'Back office', status: 'online', default: true }], defaultReader: 'tmr_C', lockToDefault: true,
      })
    })

    it('I3 refuses a new leg on an excluded reader before creating a PaymentIntent', async () => {
      await createRegionsWorkflow(container).run({ input: { regions: [{ name: 'Euro till', currency_code: 'eur' }] } })
      await api.put(url, locked, { headers })
      const body = { clientPaymentId: randomUUID(), amountMinor: 1234, currency: 'eur', readerId: 'tmr_A' }
      const response = await api.post('/tally/v1/terminal/collect', body, { headers })
      expect(response.data).toMatchObject({ ok: false, code: 'unknown_reader' })
      expect(fakeStripe.intents()).toEqual([])
    })

    it('I4 refuses invalid, out-of-location and unverified settings without saving', async () => {
      await api.put(url, locked, { headers })
      const before = (await store()).metadata
      for (const [body, status, code] of [
        [{ readerIds: [], defaultReaderId: null, lockToDefault: false }, 400, 'invalid_settings'],
        [{ readerIds: ['tmr_D'] }, 400, 'unknown_reader'], [defaults, 503, 'store_unavailable'],
      ] as const) {
        if (status === 503) fakeStripe.failNext('/v1/terminal/readers', 'network')
        const response = await api.put(url, body, { headers, validateStatus: () => true })
        expect(response.status).toBe(status)
        expect(response.data.code).toBe(code)
        if (code === 'unknown_reader') expect(response.data.message).toContain('tmr_D')
        expect((await store()).metadata).toEqual(before)
      }
    })

    it('I5 deletes only the reader settings and restores the till options', async () => {
      const existing = await store()
      await stores().updateStores(existing.id, { metadata: { ...existing.metadata, unrelated: 'keep' } })
      await api.put(url, locked, { headers })
      const cleared = await api.delete(url, { headers })
      expect(cleared.status).toBe(200)
      expect(cleared.data).toMatchObject({ source: 'options', settings: defaults })
      expect((await store()).metadata).toEqual({ ...existing.metadata, unrelated: 'keep' })
      expect((await api.get(till, { headers })).data.readers.map(reader => reader.id)).toEqual(['tmr_A', 'tmr_B'])
    })

    it('I6 reports invalid metadata to the admin and refuses the till list', async () => {
      const existing = await store()
      await stores().updateStores(existing.id, { metadata: { ...existing.metadata, tally_terminal: { readerIds: [] } } })
      const response = await api.get(url, { headers })
      expect(response.status).toBe(200)
      expect(response.data).toMatchObject({ source: 'store', settings: null, problem: expect.stringContaining('readerIds is empty') })
      expect((await api.get(till, { headers })).data).toMatchObject({ ok: false, code: 'store_configuration' })
    })

    it('I7 authenticates reads and reserves mutations for store editors', async () => {
      expect((await api.get(url, { validateStatus: () => true })).status).toBe(401)
      await tallyPosRoles({ container, args: [] })
      const [role] = await container.resolve(Modules.RBAC).listRbacRoles({ name: 'POS cashier' })
      const cashier = { headers: await loginWithRole(role.id), validateStatus: () => true }
      expect((await api.get(url, cashier)).status).toBe(200)
      expect((await api.put(url, locked, cashier)).status).toBe(403)
      expect((await api.delete(url, cashier)).status).toBe(403)
      expect((await api.put(url, locked, { headers })).status).toBe(200)
    })

    it('I8 invalid stored settings refuse a new card leg', async () => {
      await createRegionsWorkflow(container).run({ input: { regions: [{ name: 'Euro till', currency_code: 'eur' }] } })
      const existing = await store()
      await stores().updateStores(existing.id, { metadata: { ...existing.metadata, tally_terminal: { readerIds: [] } } })
      const body = { clientPaymentId: randomUUID(), amountMinor: 1234, currency: 'eur', readerId: 'tmr_A' }
      const response = await api.post('/tally/v1/terminal/collect', body, { headers })
      expect(response.data).toMatchObject({ ok: false, code: 'store_configuration' })
      expect(fakeStripe.intents()).toEqual([])
    })
  },
})
