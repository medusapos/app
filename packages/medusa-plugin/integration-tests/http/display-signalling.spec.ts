import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, FeatureFlag, Modules } from '@medusajs/framework/utils'
import { medusaIntegrationTestRunner } from '@medusajs/test-utils'
import { displaySignallingContract, type DisplaySignallingHarness } from '@tallyui/core/server'
import type { SyncContext } from '@tallyui/core' with { 'resolution-mode': 'import' }
import { TALLY_DISPLAY_MODULE } from '../../src/modules/tally-display'
import { DEFAULT_ICE_SERVERS, displayAdvertisement } from '../../src/modules/tally-display/ice-servers'
import { Migration20261129090000 } from '../../src/modules/tally-display/migrations/Migration20261129090000'
import type TallyDisplayModuleService from '../../src/modules/tally-display/service'
import { DISPLAY_REFUSAL_SOURCES_MAX, RETIRED_TOKENS_MAX, sha256Hex, TOKEN_OVERLAP_MS } from '../../src/modules/tally-display/service'
import tallyDisplayReset from '../../src/scripts/tally-display-reset'
import { createHttpDisplaySignalling, readDisplayInfo } from './display-signalling-client'

jest.setTimeout(180000)

// Register RBAC before the test runner evaluates medusa-config.
FeatureFlag.setFlag('rbac', true)

const TABLES = ['tally_display_device', 'tally_display_code', 'tally_display_pending', 'tally_display',
  'tally_display_signal', 'tally_display_snapshot', 'tally_display_claim_failure', 'tally_display_adoption', 'tally_display_retired_token']
const DAY = 24 * 60 * 60_000
// The contract's cashiers. The Medusa user id is the cashier id, so the registry and the adoption log name them.
const CASHIERS = [
  { cashierId: 'cashier-a', canPair: true }, { cashierId: 'cashier-b', canPair: true },
  { cashierId: 'cashier-viewer', canPair: false },
]

/** Core's own `parseDisplayAdvertisement`, run in a child node: it lives in core's ESM root, which this CommonJS suite cannot load. */
function coreParse(value: unknown): unknown {
  const code = "import { parseDisplayAdvertisement as parse } from '@tallyui/core'; " +
    'process.stdout.write(JSON.stringify(parse(JSON.parse(process.argv[1])) ?? null))'
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', code, JSON.stringify(value)],
    { cwd: path.resolve(__dirname, '../..') }).toString())
}

medusaIntegrationTestRunner({
  cwd: path.resolve(__dirname, '../plugin-app'),
  env: { MEDUSA_FF_RBAC: 'true' },
  testSuite: ({ api, getContainer }) => {
    let container: MedusaContainer
    const sessions = new Map<string, { canPair: boolean; headers: Record<string, string> }>()
    const service = () => container.resolve<TallyDisplayModuleService>(TALLY_DISPLAY_MODULE)
    const knex = () => container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    const baseUrl = () => api.defaults.baseURL as string

    // Users and roles made here are in the template the runner restores before each test.
    beforeAll(async () => {
      container = getContainer()
      const rbac = container.resolve(Modules.RBAC)
      const policies = await rbac.listRbacPolicies({ key: ['tally_pos:use', 'tally_pos:pair_display'] })
      expect(policies).toHaveLength(2)
      const [pair, viewer] = await rbac.createRbacRoles([{ name: 'Display pairer' }, { name: 'Display viewer' }])
      await rbac.createRbacRolePolicies([
        ...policies.map(policy => ({ role_id: pair.id, policy_id: policy.id })),
        { role_id: viewer.id, policy_id: policies.find(policy => policy.key === 'tally_pos:use')!.id },
      ])
      for (const { cashierId, canPair } of CASHIERS) {
        const email = `${cashierId}@example.com`
        const password = 'integration-test-password'
        await container.resolve(Modules.USER).createUsers({ id: cashierId, email } as any)
        const auth = container.resolve(Modules.AUTH)
        const { authIdentity } = await auth.register('emailpass', { body: { email, password } })
        await auth.updateAuthIdentities({ id: authIdentity!.id, app_metadata: { user_id: cashierId } })
        await container.resolve(ContainerRegistrationKeys.LINK).create({
          [Modules.USER]: { user_id: cashierId }, [Modules.RBAC]: { rbac_role_id: canPair ? pair.id : viewer.id },
        })
        const login = await api.post('/auth/user/emailpass', { email, password })
        sessions.set(cashierId, { canPair, headers: { Authorization: `Bearer ${login.data.token}`, 'X-Tally-Protocol': '1' } })
      }
    })

    const till = (cashierId: string, canPair = true): SyncContext => {
      const session = sessions.get(cashierId)
      if (!session || session.canPair !== canPair) throw new Error(`no test user ${cashierId} with canPair ${canPair}`)
      return { connectorId: 'medusa-display-test', baseUrl: baseUrl(), headers: session.headers }
    }
    // Medusa sets Express's trust proxy to 1 hop, so the X-Forwarded-For entry is req.ip.
    const display = (source: string) => ({
      baseUrl: baseUrl(),
      fetch: ((url, init) => fetch(url, { ...init, headers: { ...(init?.headers as Record<string, string>), 'X-Forwarded-For': source } })) as typeof fetch,
    })

    async function makeHarness(): Promise<DisplaySignallingHarness> {
      await knex().raw(`truncate ${TABLES.join(', ')}`)
      service().resetClock()
      service().resetDisplayRefusals()
      const rows = async (table: string) => knex().select('*').from(table).orderBy(table === 'tally_display_signal' ? 'seq' : 'id')
      return {
        signalling: createHttpDisplaySignalling(),
        till: ({ cashierId, canPair }) => till(cashierId, canPair),
        display,
        advance: async ms => service().advanceClock(ms),
        async storedText() {
          await service().prune()
          return JSON.stringify(await Promise.all(TABLES.map(rows)))
        },
        async storedCounts() {
          await service().prune()
          const count = async (table: string) => Number((await knex()(table).count('* as n'))[0].n)
          return { codes: await count('tally_display_code'), pending: await count('tally_display_pending'),
            displays: await count('tally_display'), snapshots: await count('tally_display_snapshot'),
            devices: await count('tally_display_device') }
        },
        async seedLegacyDevice(deviceId) {
          const token = randomBytes(16).toString('base64url'), displayId = randomBytes(16).toString('hex')
          const now = new Date(service().now())
          await knex()('tally_display_device').insert({ id: deviceId, key_hash: null, adopted: false, last_call_at: now })
          await knex()('tally_display').insert({ id: displayId, device_id: deviceId, name: 'Legacy', cashier_id: 'cashier-legacy',
            confirmed_at: now, token_hash: sha256Hex(token), token_expires_at: new Date(now.getTime() + 30 * DAY) })
          return { displayId, token }
        },
        adoptionLog: async () => (await knex()('tally_display_adoption').select('device_id', 'cashier_id').orderBy(['adopted_at', 'id']))
          .map((row: any) => ({ deviceId: row.device_id, cashierId: row.cashier_id })),
      }
    }

    describe('C1: TallyUI displaySignallingContract', () => {
      for (const c of displaySignallingContract(makeHarness)) it(c.name, c.run)
    })

    async function pairedDisplay(h: DisplaySignallingHarness, deviceId = 'till-a') {
      const s = h.signalling, ctx = till('cashier-a'), d = display('192.0.2.1')
      const device = { deviceId, deviceKey: (await s.registerDevice(ctx, deviceId)).deviceKey }
      const claim = await s.claim(d, { code: (await s.mint(ctx, device)).code, displayName: 'Counter' })
      await s.confirm(ctx, device, (await s.pending(ctx, device))[0].claimId)
      const collected = await s.collect(d, claim.claimSecret)
      if (collected.status !== 'paired') throw new Error('not paired')
      return { s, ctx, d, device, displayId: collected.displayId, token: collected.token }
    }
    const raw = (method: string, url: string, headers: Record<string, string> = {}, body?: unknown) =>
      fetch(`${baseUrl()}${url}`, { method, headers: { 'Content-Type': 'application/json', ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) })

    it('H1: a till route without a bearer is 401 and creates nothing; a display route needs no bearer', async () => {
      const h = await makeHarness()
      expect((await raw('POST', '/tally/v1/display-devices', { 'X-Tally-Protocol': '1' }, { deviceId: 'till-x' })).status).toBe(401)
      expect((await raw('POST', '/tally/v1/display-codes', { 'X-Tally-Device-Id': 'till-x', 'X-Tally-Device-Key': 'k' })).status).toBe(401)
      expect(await h.storedCounts()).toEqual({ codes: 0, pending: 0, displays: 0, snapshots: 0, devices: 0 })
      const collect = await raw('POST', '/tally/v1/display/collect', {}, { claimSecret: 'AAAAAAAAAAAAAAAAAAAAAA' })
      expect(collect.status).toBe(403)
      expect(await collect.json()).toEqual({ code: 'collect_refused', message: 'This pairing cannot be collected.' })
      // The plugin's own refusals are never 401, which pos reads as Medusa's session refusal.
      const device = await raw('POST', '/tally/v1/display-codes', { ...sessions.get('cashier-a')!.headers, 'X-Tally-Device-Id': 'till-x', 'X-Tally-Device-Key': 'k' })
      expect([device.status, (await device.json()).code]).toEqual([403, 'device_refused'])
      const token = await raw('GET', '/tally/v1/display/snapshot', { 'X-Tally-Display-Token': 'nope' })
      expect([token.status, (await token.json()).code]).toEqual([403, 'token_refused'])
      expect(await h.storedCounts()).toEqual({ codes: 0, pending: 0, displays: 0, snapshots: 0, devices: 0 })
    })

    it('H2: CORS preflights allow the device headers on a till route and the token header on a display route', async () => {
      for (const [url, method, headers] of [
        ['/tally/v1/display-codes', 'POST', 'authorization,x-tally-device-id,x-tally-device-key'],
        ['/tally/v1/displays/d1/snapshot', 'PUT', 'authorization,x-tally-device-id,x-tally-device-key'],
        ['/tally/v1/display/signals', 'POST', 'x-tally-display-token'],
        ['/tally/v1/display/renew', 'POST', 'x-tally-display-token'],
        ['/tally/v1/display/snapshot', 'GET', 'x-tally-display-token'],
        ['/tally/v1/display/info', 'GET', 'x-tally-display-token'],
      ]) {
        const response = await fetch(`${baseUrl()}${url}`, { method: 'OPTIONS', headers: {
          Origin: 'http://localhost', 'Access-Control-Request-Method': method, 'Access-Control-Request-Headers': headers,
        } })
        expect(response.status).toBe(204)
        expect(response.headers.get('access-control-allow-origin')).toBe('http://localhost')
        const allowed = (response.headers.get('access-control-allow-headers') ?? '').toLowerCase().split(',')
        expect(allowed).toEqual(expect.arrayContaining(headers.split(',')))
        expect(response.headers.get('access-control-allow-methods')).toContain(method)
      }
    })

    it('H3: /info advertises customerDisplay in the shape core parses, and an invalid ICE list advertises the default', async () => {
      const info = await api.get('/tally/v1/info', { headers: sessions.get('cashier-a')!.headers })
      const defaults = DEFAULT_ICE_SERVERS.map(server => ({ ...server }))
      expect(info.data.customerDisplay).toEqual({ v: 1, iceServers: defaults, snapshot: 1 })
      expect(coreParse(info.data.customerDisplay)).toEqual({ iceServers: defaults, snapshot: true })
      const warn = jest.fn()
      const invalid = displayAdvertisement({ customerDisplay: { iceServers: [{ urls: 'turn:turn.example.com', username: 'u' }] } }, warn)
      expect(invalid).toEqual({ v: 1, iceServers: defaults, snapshot: 1 })
      expect(warn).toHaveBeenCalledTimes(1)
      expect(coreParse(invalid)).toEqual({ iceServers: defaults, snapshot: true })
    })

    it('H4: a snapshot of 204 801 bytes is too_large and keeps the old one; one of 204 800 is kept', async () => {
      const { s, ctx, d, device, displayId, token } = await pairedDisplay(await makeHarness())
      const sized = (bytes: number) => ({ pad: 'x'.repeat(bytes - '{"pad":""}'.length) })
      await s.postSnapshot(ctx, device, displayId, sized(204_800))
      await expect(s.postSnapshot(ctx, device, displayId, sized(204_801))).rejects.toMatchObject({ code: 'too_large' })
      expect(JSON.stringify(await s.readSnapshot(d, token))).toBe(JSON.stringify(sized(204_800)))
    })

    it('H5: the reset script deletes the device with its displays, and the id registers again', async () => {
      const h = await makeHarness()
      const { s, ctx, d, device, token } = await pairedDisplay(h)
      await s.mint(ctx, device)
      await tallyDisplayReset({ container, args: ['till-a'] } as any)
      await expect(s.readSnapshot(d, token)).rejects.toMatchObject({ code: 'token_refused' })
      await expect(s.list(ctx, device)).rejects.toMatchObject({ code: 'device_refused' })
      expect(await h.storedCounts()).toEqual({ codes: 0, pending: 0, displays: 0, snapshots: 0, devices: 0 })
      const again = { deviceId: 'till-a', deviceKey: (await s.registerDevice(ctx, 'till-a')).deviceKey }
      expect(await s.list(ctx, again)).toEqual([])
      expect(await h.adoptionLog()).toEqual([])
    })

    it("H6: each signal inbox keeps its newest 100 messages, in order, and never another inbox's", async () => {
      const { s, ctx, d, device, displayId, token } = await pairedDisplay(await makeHarness())
      const claim = await s.claim(d, { code: (await s.mint(ctx, device)).code, displayName: 'Other' })
      await s.confirm(ctx, device, (await s.pending(ctx, device))[0].claimId)
      const other = await s.collect(d, claim.claimSecret)
      if (other.status !== 'paired') throw new Error('not paired')
      for (let i = 0; i <= 100; i++) await s.displaySendSignal(d, token, { type: 'ice', payload: String(i) })
      await s.displaySendSignal(d, other.token, { type: 'ice', payload: 'other' })
      expect(await s.receiveSignals(ctx, device)).toEqual([
        ...Array.from({ length: 100 }, (_, i) => ({ type: 'ice', payload: String(i + 1), displayId })),
        { type: 'ice', payload: 'other', displayId: other.displayId },
      ])
      await s.displaySendSignal(d, token, { type: 'ice', payload: 'late' })
      for (let i = 0; i <= 100; i++) await s.sendSignal(ctx, device, displayId, { type: 'ice', payload: String(i) })
      expect(await s.displayReceiveSignals(d, token)).toEqual(
        Array.from({ length: 100 }, (_, i) => ({ type: 'ice', payload: String(i + 1) })),
      )
      expect(await s.receiveSignals(ctx, device)).toEqual([{ type: 'ice', payload: 'late', displayId }])
    })

    async function withDisplayLock<T>(work: () => Promise<T>): Promise<T> {
      const transaction = await knex().transaction()
      try {
        await transaction.raw('select pg_advisory_xact_lock(hashtextextended(?, 0))', ['tally_display'])
        return await work()
      } finally {
        await transaction.rollback()
      }
    }

    const expectPromptRefusal = (call: Promise<unknown>, code: string) =>
      expect(Promise.race([call, delay(2000, 'timed out')])).rejects.toMatchObject({ code })

    it('H7: with a paired display, unknown and empty tokens are refused by all token calls without waiting for the lock', async () => {
      await pairedDisplay(await makeHarness())
      const source = '192.0.2.1'
      await withDisplayLock(async () => {
        for (const token of ['x'.repeat(22), '']) {
          await Promise.all([
            expectPromptRefusal(service().readSnapshot(token, source), 'token_refused'),
            expectPromptRefusal(service().readAdvertisement(token, source), 'token_refused'),
            expectPromptRefusal(service().renew(token, source), 'token_refused'),
            expectPromptRefusal(service().displayReceiveSignals(token, source), 'token_refused'),
            expectPromptRefusal(service().displaySendSignal(token, { type: 'ice', payload: 'test' }, source), 'token_refused'),
          ])
        }
      })
    })

    it('H8: an unknown claim secret is refused without waiting for the lock', async () => {
      await withDisplayLock(() => expectPromptRefusal(service().collect('x'.repeat(22), '192.0.2.1'), 'collect_refused'))
    })

    it('H9: a paired token and a pending claim secret both wait for the lock', async () => {
      const { device, token } = await pairedDisplay(await makeHarness())
      const { code } = await service().mint(device)
      const { claimSecret } = await service().claim('192.0.2.1', { code, displayName: 'Pending' })
      const { snapshot, collection } = await withDisplayLock(async () => {
        const snapshot = service().readSnapshot(token, '192.0.2.1'), collection = service().collect(claimSecret, '192.0.2.1')
        expect(await Promise.race([snapshot, collection, delay(500, 'waiting')])).toBe('waiting')
        return { snapshot, collection }
      })
      await expect(snapshot).resolves.toBeNull()
      await expect(collection).resolves.toMatchObject({ status: 'pending' })
    })

    it('H10: over-limit claims are refused without waiting for the lock', async () => {
      await makeHarness()
      const opened_at = new Date(service().now()), request = { code: 'made-up', displayName: 'Counter' }
      await knex()('tally_display_claim_failure').insert({ id: 'source:192.0.2.9', opened_at, failures: 5 })
      await withDisplayLock(() => expectPromptRefusal(service().claim('192.0.2.9', request), 'claim_refused'))
      await knex()('tally_display_claim_failure').insert({ id: 'store', opened_at: new Date(service().now() - 30_000), failures: 20 })
      await withDisplayLock(() => expectPromptRefusal(service().claim('192.0.2.10', request), 'claim_refused'))
    })

    it('H11: claims under the limit, or whose window ended (exactly now included), still wait for the lock', async () => {
      await makeHarness()
      service().advanceClock(0)
      const now = new Date(service().now()), sources = ['192.0.2.11', '192.0.2.12', '192.0.2.13']
      await knex()('tally_display_claim_failure').insert([
        { id: `source:${sources[0]}`, opened_at: now, failures: 4 },
        { id: `source:${sources[1]}`, opened_at: new Date(now.getTime() - 60_000), failures: 5 },
        { id: 'store', opened_at: new Date(now.getTime() - 60_000), failures: 20 },
      ])
      const calls = await withDisplayLock(async () => {
        const claims = sources.map(source => service().claim(source, { code: 'made-up', displayName: 'Counter' }))
        expect(await Promise.race([...claims, delay(500, 'waiting')])).toBe('waiting')
        return claims
      })
      await Promise.all(calls.map(call => expect(call).rejects.toMatchObject({ code: 'claim_refused' })))
    })

    it('H12: 20 refused token and collect calls cap a source, even for a valid token, until the window ends', async () => {
      const { token } = await pairedDisplay(await makeHarness())
      const source = '198.51.100.7', unknown = 'x'.repeat(22), refused = { code: 'token_refused' }
      service().advanceClock(0)
      for (let attempt = 0; attempt < 4; attempt++) {
        await expect(service().readSnapshot(unknown, source)).rejects.toMatchObject(refused)
        await expect(service().readSnapshot(unknown, source)).rejects.toMatchObject(refused)
        await expect(service().displayReceiveSignals('', source)).rejects.toMatchObject(refused)
        await expect(service().displaySendSignal(unknown, { type: 'ice', payload: 'test' }, source)).rejects.toMatchObject(refused)
        await expect(service().collect(unknown, source)).rejects.toMatchObject({ code: 'collect_refused' })
      }
      await withDisplayLock(async () => {
        await expectPromptRefusal(service().readSnapshot(token, source), 'rate_limited')
        await expectPromptRefusal(service().collect(unknown, source), 'rate_limited')
      })
      await expect(service().readSnapshot(token, '198.51.100.8')).resolves.toBeNull()
      service().advanceClock(60_000)
      await expect(service().readSnapshot(token, source)).resolves.toBeNull()
    })

    it('H13: a capped source gets HTTP 429 rate_limited, and the connector reads it as server', async () => {
      const { s, token } = await pairedDisplay(await makeHarness())
      const source = '198.51.100.7', headers = { 'X-Forwarded-For': source, 'x-tally-display-token': 'x'.repeat(22) }
      const snapshot = () => raw('GET', '/tally/v1/display/snapshot', headers)
      for (let attempt = 0; attempt < 20; attempt++) {
        const response = await snapshot()
        expect(response.status).toBe(403)
        expect(await response.json()).toMatchObject({ code: 'token_refused' })
      }
      const limited = await snapshot()
      expect(limited.status).toBe(429)
      expect(await limited.json()).toEqual({ code: 'rate_limited', message: 'Too many refused display requests from this address. Try again in a minute.' })
      await expect(s.readSnapshot(display(source), token)).rejects.toMatchObject({ code: 'server' })
    })

    it('H14: the cap tracks at most 10 000 sources and drops only the oldest window', async () => {
      await makeHarness()
      const module = service(), refused = { code: 'token_refused' }
      module.advanceClock(0)
      for (let attempt = 0; attempt < 20; attempt++) await expect(module.readSnapshot('', '10.0.0.1')).rejects.toMatchObject(refused)
      module.advanceClock(1)
      for (let attempt = 0; attempt < 20; attempt++) await expect(module.readSnapshot('', '10.0.0.2')).rejects.toMatchObject(refused)
      module.advanceClock(1)
      for (let index = 0; index < DISPLAY_REFUSAL_SOURCES_MAX - 1; index++) {
        await expect(module.readSnapshot('', `10.1.${index >> 8}.${index & 255}`)).rejects.toMatchObject(refused)
      }
      await expect(module.readSnapshot('', '10.0.0.2')).rejects.toMatchObject({ code: 'rate_limited' })
      await expect(module.readSnapshot('', '10.0.0.1')).rejects.toMatchObject(refused)
    })

    it('H15: a full cap drops ended windows before the oldest open one', async () => {
      await makeHarness()
      const module = service(), refused = { code: 'token_refused' }
      module.advanceClock(0)
      for (let index = 0; index < 10; index++) {
        await expect(module.readSnapshot('', `10.2.0.${index}`)).rejects.toMatchObject(refused)
      }
      module.advanceClock(60_000)
      for (let attempt = 0; attempt < 20; attempt++) await expect(module.readSnapshot('', '10.0.0.2')).rejects.toMatchObject(refused)
      module.advanceClock(1)
      for (let index = 0; index < DISPLAY_REFUSAL_SOURCES_MAX - 11; index++) {
        await expect(module.readSnapshot('', `10.3.${index >> 8}.${index & 255}`)).rejects.toMatchObject(refused)
      }
      await expect(module.readSnapshot('', '10.4.0.0')).rejects.toMatchObject(refused)
      await expect(module.readSnapshot('', '10.0.0.2')).rejects.toMatchObject({ code: 'rate_limited' })
    })

    it('H16: renew gives a 30-day life and exactly five minutes of overlap', async () => {
      const harness = await makeHarness()
      service().advanceClock(0)
      const { s, ctx, d, device, displayId, token } = await pairedDisplay(harness)
      const t0 = service().now()
      expect((await s.renew!(d, token)).expiresAt).toBe(new Date(t0 + 30 * DAY).toISOString())
      service().advanceClock(5 * 60_000 - 1)
      await s.postSnapshot(ctx, device, displayId, 'live')
      expect(await s.readSnapshot(d, token)).toBe('live')
      service().advanceClock(1)
      await expect(s.readSnapshot(d, token)).rejects.toMatchObject({ code: 'token_refused' })
      expect(await s.list(ctx, device)).toEqual([])
    })

    it('H17: a token two generations back is remembered until its own expiry', async () => {
      for (const afterExpiry of [false, true]) {
        const harness = await makeHarness()
        service().advanceClock(0)
        const { s, ctx, d, device, displayId, token } = await pairedDisplay(harness)
        const expiresAt = service().now() + 30 * DAY
        service().advanceClock(1)
        const first = await s.renew!(d, token)
        await s.readSnapshot(d, first.token)
        service().advanceClock(5 * 60_000)
        const second = await s.renew!(d, first.token)
        const retired = () => knex()('tally_display_retired_token').where({ display_id: displayId }).select('id', 'expires_at')
        const rows = await retired()
        expect(rows).toHaveLength(1)
        expect(rows[0].id).toBe(sha256Hex(token))
        expect(new Date(rows[0].expires_at).getTime()).toBe(expiresAt)
        if (afterExpiry) {
          while (service().now() <= expiresAt) {
            service().advanceClock(Math.min(10 * DAY, expiresAt + 1 - service().now()))
            await s.readSnapshot(d, second.token)
          }
          await service().prune()
          expect(await retired()).toEqual([])
        }
        await expect(s.readSnapshot(d, token)).rejects.toMatchObject({ code: 'token_refused' })
        expect((await s.list(ctx, device)).map(row => row.displayId)).toEqual(afterExpiry ? [displayId] : [])
        expect(await retired()).toEqual([])
      }
    })

    it('H18: a full retired set drops the display', async () => {
      const harness = await makeHarness()
      service().advanceClock(0)
      const { s, ctx, d, device, displayId, token } = await pairedDisplay(harness)
      await s.renew!(d, token)
      for (let retry = 0; retry < RETIRED_TOKENS_MAX; retry++) await s.renew!(d, token)
      const [{ count }] = await knex()('tally_display_retired_token').where({ display_id: displayId }).count('* as count')
      expect(Number(count)).toBe(RETIRED_TOKENS_MAX)
      await expect(s.renew!(d, token)).rejects.toMatchObject({ code: 'token_refused' })
      expect(await s.list(ctx, device)).toEqual([])
    })

    it('H19: a collected token with no recorded expiry is refused without dropping the display', async () => {
      const harness = await makeHarness()
      service().advanceClock(0)
      const { s, ctx, d, device, displayId, token } = await pairedDisplay(harness)
      await knex()('tally_display').where({ id: displayId }).update({ token_expires_at: null })
      await expect(s.readSnapshot(d, token)).rejects.toMatchObject({ code: 'token_refused' })
      await expect(s.renew!(d, token)).rejects.toMatchObject({ code: 'token_refused' })
      expect((await s.list(ctx, device)).map(row => row.displayId)).toEqual([displayId])
    })

    it('H20: a paired display reads the same advertisement as a logged-in till', async () => {
      const { ctx, d, token } = await pairedDisplay(await makeHarness())
      const info = await api.get('/tally/v1/info', { headers: ctx.headers })
      const response = await raw('GET', '/tally/v1/display/info', { 'X-Tally-Display-Token': token })
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ customerDisplay: info.data.customerDisplay })
      const customerDisplay = await readDisplayInfo(d, token)
      expect(coreParse(customerDisplay)).toEqual({ iceServers: info.data.customerDisplay.iceServers, snapshot: true })
    })

    it('H21: missing, unknown, and forgotten tokens get no ICE servers', async () => {
      const { s, ctx, device, displayId, token } = await pairedDisplay(await makeHarness())
      const expectRefusal = async (headers: Record<string, string>) => {
        const response = await raw('GET', '/tally/v1/display/info', headers)
        const body = await response.json()
        expect([response.status, body.code]).toEqual([403, 'token_refused'])
        expect(JSON.stringify(body)).not.toContain('iceServers')
      }
      await expectRefusal({})
      await expectRefusal({ 'X-Tally-Display-Token': 'x'.repeat(22) })
      await s.forget(ctx, device, displayId)
      await expectRefusal({ 'X-Tally-Display-Token': token })
    })

    it('H22: a superseded token cannot read the advertisement after its overlap', async () => {
      const { token } = await pairedDisplay(await makeHarness())
      const source = '192.0.2.1'
      service().advanceClock(0)
      await service().renew(token, source)
      service().advanceClock(TOKEN_OVERLAP_MS + 1)
      await expect(service().readAdvertisement(token, source)).rejects.toMatchObject({ code: 'token_refused' })
    })

    it('H23: 20 refused advertisement reads cap only their source until the window ends', async () => {
      const { token } = await pairedDisplay(await makeHarness())
      const source = '198.51.100.7', unknown = 'x'.repeat(22)
      service().advanceClock(0)
      for (let attempt = 0; attempt < 20; attempt++) {
        await expect(service().readAdvertisement(unknown, source)).rejects.toMatchObject({ code: 'token_refused' })
      }
      await expect(service().readAdvertisement(token, source)).rejects.toMatchObject({ code: 'rate_limited' })
      await expect(service().readAdvertisement(token, '198.51.100.8')).resolves.toEqual(service().customerDisplay())
      service().advanceClock(60_000)
      await expect(service().readAdvertisement(token, source)).resolves.toEqual(service().customerDisplay())
    })

    it('H24: replaying the unseen successor retired by a lost-answer retry drops the display', async () => {
      const { s, ctx, d, device, displayId, token } = await pairedDisplay(await makeHarness())
      service().advanceClock(0)
      const first = await s.renew!(d, token)
      const second = await s.renew!(d, token)
      expect(second.token).not.toBe(first.token)
      expect((await s.list(ctx, device)).map(row => row.displayId)).toEqual([displayId])
      await expect(s.readSnapshot(d, first.token)).rejects.toMatchObject({ code: 'token_refused' })
      expect(await s.list(ctx, device)).toEqual([])
    })

    it('H25: after overlap each token call with the still-unexpired superseded token drops the display', async () => {
      for (const call of ['readSnapshot', 'displaySendSignal', 'displayReceiveSignals', 'renew', 'readDisplayInfo'] as const) {
        const { s, ctx, d, device, displayId, token } = await pairedDisplay(await makeHarness())
        service().advanceClock(0)
        await s.renew!(d, token)
        service().advanceClock(TOKEN_OVERLAP_MS + 1)
        expect((await s.list(ctx, device)).map(row => row.displayId)).toEqual([displayId])
        const calls = {
          readSnapshot: () => s.readSnapshot(d, token),
          displaySendSignal: () => s.displaySendSignal(d, token, { type: 'ice', payload: 'test' }),
          displayReceiveSignals: () => s.displayReceiveSignals(d, token),
          renew: () => s.renew!(d, token),
          readDisplayInfo: () => readDisplayInfo(d, token),
        }
        await expect(calls[call]()).rejects.toMatchObject({ code: 'token_refused' })
        expect(await s.list(ctx, device)).toEqual([])
      }
    })

    it('H26: claiming with a superseded-past-overlap or retired token neither moves nor drops the display', async () => {
      for (const kind of ['superseded', 'retired']) {
        const { s, ctx, d, device, displayId, token } = await pairedDisplay(await makeHarness())
        service().advanceClock(0)
        const first = await s.renew!(d, token)
        let oldToken = token
        if (kind === 'retired') {
          await s.renew!(d, token)
          oldToken = first.token
        } else {
          service().advanceClock(TOKEN_OVERLAP_MS + 1)
        }
        const { code } = await s.mint(ctx, device)
        expect((await s.list(ctx, device)).map(row => row.displayId)).toEqual([displayId])
        const claim = await s.claim(d, { code, displayName: 'Second counter', token: oldToken })
        await s.confirm(ctx, device, (await s.pending(ctx, device))[0].claimId)
        const collected = await s.collect(d, claim.claimSecret)
        if (collected.status !== 'paired') throw new Error('not paired')
        expect(collected.displayId).not.toBe(displayId)
        expect((await s.list(ctx, device)).map(row => row.displayId).sort()).toEqual([displayId, collected.displayId].sort())
      }
    })

    it('H27: a superseded token past its own expiry is refused without dropping the display', async () => {
      const harness = await makeHarness()
      service().advanceClock(0)
      const { s, ctx, d, device, displayId, token } = await pairedDisplay(harness)
      service().advanceClock(30 * DAY - 60_000)
      const successor = await s.renew!(d, token)
      await s.readSnapshot(d, successor.token)
      service().advanceClock(TOKEN_OVERLAP_MS + 1)
      expect((await s.list(ctx, device)).map(row => row.displayId)).toEqual([displayId])
      await expect(s.readSnapshot(d, token)).rejects.toMatchObject({ code: 'token_refused' })
      expect((await s.list(ctx, device)).map(row => row.displayId)).toEqual([displayId])
    })

    it('H28: migrating backfills 30 days for a collected token but leaves an uncollected display without expiry', async () => {
      const { s, ctx, d, device, displayId, token } = await pairedDisplay(await makeHarness())
      const { code } = await s.mint(ctx, device)
      const { claimSecret } = await s.claim(d, { code, displayName: 'Second counter' })
      await s.confirm(ctx, device, (await s.pending(ctx, device))[0].claimId)

      const migration = new Migration20261129090000(undefined as never, undefined as never)
      const run = async (step: 'up' | 'down') => {
        migration.reset()
        await migration[step]()
        for (const sql of migration.getQueries()) await knex().raw(sql as string)
      }
      try {
        await run('down')
        await run('up')
        const { rows: [clock] } = await knex().raw("select now() + interval '30 days' as expected_expiry")
        const paired = await knex()('tally_display').where({ id: displayId }).first()
        expect(Math.abs(new Date(paired.token_expires_at).getTime() - new Date(clock.expected_expiry).getTime())).toBeLessThanOrEqual(60_000)
        expect(paired).toMatchObject({ token_seen: true, prev_token_hash: null, prev_token_expires_at: null, prev_overlap_ends_at: null })
        const uncollected = await knex()('tally_display').whereNot({ id: displayId }).first()
        expect(uncollected.token_expires_at).toBeNull()
        expect(await knex()('tally_display_retired_token').select('id')).toEqual([])

        const snapshot = { total: 42 }
        await s.postSnapshot(ctx, device, displayId, snapshot)
        expect(await s.readSnapshot(d, token)).toEqual(snapshot)
        expect((await s.list(ctx, device)).map(row => row.displayId)).toContain(displayId)
        expect(await s.collect(d, claimSecret)).toMatchObject({ status: 'paired', displayId: uncollected.id, token: expect.stringMatching(/.+/) })
        const collected = await knex()('tally_display').where({ id: uncollected.id }).first()
        expect(collected.token_expires_at).not.toBeNull()
      } finally {
        if (!(await knex().schema.hasColumn('tally_display', 'token_expires_at'))) await run('up')
      }
    })
  },
})
