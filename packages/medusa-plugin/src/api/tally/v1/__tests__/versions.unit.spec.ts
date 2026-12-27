import { readFileSync } from 'node:fs'
import path from 'node:path'
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils'
import { TALLY_DISPLAY_MODULE } from '../../../../modules/tally-display'
import { TALLY_LEDGER_MODULE } from '../../../../modules/tally-ledger'
import { approvalThresholdMinor, DEFAULT_APPROVAL_THRESHOLD_MINOR, LINE_TAX, MEDUSA_VERSION, PLUGIN_CONTRACT, PLUGIN_VERSION, registerVersionAccepted,
  SUPPORTED_ORDER_CREATE_VERSIONS, SUPPORTED_ORDER_REFUND_VERSIONS, SUPPORTED_REGISTER_VERSIONS, TAX_ROUNDING } from '../versions'
import { GET } from '../info/route'

// The ServerCapabilities.taxRounding contract (TallyUI #309): /info tells the till to round tax the way the store does.
describe('TAX_ROUNDING', () => {
  it('is per order, half away from zero', () => {
    expect(TAX_ROUNDING).toEqual({ granularity: 'per_order', mode: 'half_away_from_zero' })
  })
})

it('supports order.create versions 1 through 12 and 17 and lineTax is { none: false, classes: false }', () => {
  expect(SUPPORTED_ORDER_CREATE_VERSIONS).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 17])
  expect(LINE_TAX).toEqual({ none: false, classes: false })
})

it.each([[undefined, 500], [0, 0], [250, 250], [-1, 500], [1.5, 500], [Infinity, 500], [NaN, 500],
  [Number.MAX_SAFE_INTEGER + 1, 500]])('normalises approval threshold %s to %s', (value, expected) => {
  expect(DEFAULT_APPROVAL_THRESHOLD_MINOR).toBe(500)
  expect(approvalThresholdMinor(value === undefined ? {} : { approvalThresholdMinor: value })).toBe(expected)
})

it('accepts supported register versions, subject to the optional minimum', () => {
  expect(SUPPORTED_REGISTER_VERSIONS).toEqual([1, 2, 3, 4, 5, 7, 8])
  for (const version of [1, 2, 3, 4, 5, 7, 8]) expect(registerVersionAccepted(version, {})).toBe(true)
  for (const version of [1, 2]) expect(registerVersionAccepted(version, { minRegisterContract: 3 })).toBe(false)
  for (const version of [3, 4, 5, 7, 8]) expect(registerVersionAccepted(version, { minRegisterContract: 3 })).toBe(true)
  expect(registerVersionAccepted(6, {})).toBe(false)
  expect(registerVersionAccepted(6, { minRegisterContract: 3 })).toBe(false)
})

it('PLUGIN_VERSION is the package.json version', () => {
  const manifest = JSON.parse(readFileSync(path.resolve(__dirname, '../../../../../package.json'), 'utf8'))
  expect(PLUGIN_VERSION).toBe(manifest.version)
  expect(PLUGIN_VERSION).toMatch(/^\d+\.\d+\.\d+/)
})

it("MEDUSA_VERSION is the store's @medusajs/medusa version", () => {
  expect(MEDUSA_VERSION).toBe(require('@medusajs/medusa/package.json').version)
  expect(MEDUSA_VERSION).toMatch(/^\d+\.\d+\.\d+/)
})

// The connector gates allChannels=true on plugin contract 4 or later; the app gates Refund on 5 (ADR 0026).
it('V1: advertises plugin contract 40 and order.refund [1, 2] on /info', async () => {
  expect(PLUGIN_CONTRACT).toBe(40)
  expect(SUPPORTED_ORDER_REFUND_VERSIONS).toEqual([1, 2])
  const req = { scope: { resolve: () => ({ getPluginOptions: () => ({}), customerDisplay: () => undefined }) } }
  const res = { json: jest.fn() }
  await GET(req as unknown as Parameters<typeof GET>[0], res as unknown as Parameters<typeof GET>[1])
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ pluginContract: 40, pluginVersion: PLUGIN_VERSION, medusaVersion: MEDUSA_VERSION, cashRounding: true, chargeTaxMode: true,
    contracts: { 'order.create': SUPPORTED_ORDER_CREATE_VERSIONS, register: SUPPORTED_REGISTER_VERSIONS, 'order.refund': [1, 2] } }))
})

// ADR 0027: /info names a set-up reader's provider and currencies, never its key, location or readers.
describe('/info terminal', () => {
  const terminal = { providerId: 'pp_stripe_terminal', locationId: 'tml_secret_location', readerIds: ['tmr_secret_reader'] }
  const stripe = (options: Record<string, unknown>) => ({ modules: { [Modules.PAYMENT]: { options: { providers: [
    { resolve: '@medusajs/medusa/payment-stripe', id: 'terminal', options } ] } } } })
  async function info(pluginOptions: Record<string, unknown>, config = stripe({ apiKey: 'sk_test_secret', capture: false })) {
    const listRegions = jest.fn(async () => [{ currency_code: 'EUR' }, { currency_code: 'usd' }, { currency_code: 'eur' }])
    const services: Record<string, unknown> = {
      [TALLY_LEDGER_MODULE]: { getPluginOptions: () => pluginOptions },
      [TALLY_DISPLAY_MODULE]: { customerDisplay: () => undefined },
      [ContainerRegistrationKeys.CONFIG_MODULE]: config,
      [Modules.REGION]: { listRegions },
    }
    const req = { scope: { resolve: (key: string) => services[key] } }
    const res = { json: jest.fn() }
    await GET(req as unknown as Parameters<typeof GET>[0], res as unknown as Parameters<typeof GET>[1])
    return res.json.mock.calls[0][0] as Record<string, unknown>
  }

  it('no terminal option: info silent', async () => {
    const body = await info({})
    expect(body).not.toHaveProperty('terminal')
    expect(body.contracts).not.toHaveProperty(['payment.outcomes'])
    expect(await info({ terminal }, stripe({ apiKey: 'sk_test_secret', capture: true }))).not.toHaveProperty('terminal')
    expect(await info({ terminal }, stripe({ capture: false }))).not.toHaveProperty('terminal')
    expect(await info({ terminal: { ...terminal, providerId: 'pp_stripe_other' } })).not.toHaveProperty('terminal')
  })

  it('info advertises terminal', async () => {
    const body = await info({ terminal })
    expect(body.contracts).toHaveProperty(['payment.outcomes'], [1])
    expect(body.terminal).toEqual({ provider: 'stripe', currency: ['eur', 'usd'] })
    expect(JSON.stringify(body)).not.toMatch(/sk_test|tml_|tmr_|apiKey|locationId|readerIds/)
  })
})
