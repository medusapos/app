import path from 'node:path'
import { Modules } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import { fakeStripe, installFakeStripeFetch } from '../fake-stripe'

jest.setTimeout(180000)

// GET /tally/v1/terminal/readers (ADR 0027 section 3) against the fake Stripe.
medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app'),
  testSuite: ({ api, getContainer }) => {
    let headers: Record<string, string>
    let restoreFetch: () => void

    beforeAll(async () => {
      restoreFetch = installFakeStripeFetch()
      const container = getContainer()
      const email = 'pos-admin@example.com'
      const password = 'integration-test-password'
      const user = await container.resolve(Modules.USER).createUsers({ email })
      const auth = container.resolve(Modules.AUTH)
      const { authIdentity, error } = await auth.register('emailpass', { body: { email, password } })
      expect(error).toBeUndefined()
      await auth.updateAuthIdentities({ id: authIdentity!.id, app_metadata: { user_id: user.id } })
      const login = await api.post('/auth/user/emailpass', { email, password })
      expect(login.status).toBe(200)
      headers = { Authorization: `Bearer ${login.data.token}`, 'X-Tally-Protocol': '1' }
    })
    afterAll(() => restoreFetch())

    beforeEach(() => {
      fakeStripe.reset()
      fakeStripe.addReader('tmr_A', { location: 'tml_test', label: 'Front counter' })
      fakeStripe.addReader('tmr_B', { location: 'tml_test', label: '', status: 'offline' })
      fakeStripe.addReader('tmr_C', { location: 'tml_test', label: 'Back office' })
      fakeStripe.addReader('tmr_D', { location: 'tml_elsewhere', label: 'Other shop' })
    })

    it("lists the location's readers in readerIds, with the default and their status", async () => {
      const response = await api.get('/tally/v1/terminal/readers', { headers })
      expect(response.status).toBe(200)
      expect(response.data).toEqual({
        readers: [
          { id: 'tmr_A', label: 'Front counter', status: 'online', default: true },
          { id: 'tmr_B', label: 'tmr_B', status: 'offline', default: false },
        ],
        defaultReader: 'tmr_A',
        lockToDefault: false,
      })
    })

    it('Stripe down answers store_configuration', async () => {
      fakeStripe.failNext('/v1/terminal/readers', 'network')
      const response = await api.get('/tally/v1/terminal/readers', { headers })
      expect(response.status).toBe(200)
      expect(response.data).toMatchObject({ ok: false, code: 'store_configuration' })
    })

    it('needs a signed-in user', async () => {
      const response = await api.get('/tally/v1/terminal/readers', { headers: { 'X-Tally-Protocol': '1' } })
        .catch((error: { response: { status: number } }) => error.response)
      expect(response.status).toBe(401)
    })
  },
})
