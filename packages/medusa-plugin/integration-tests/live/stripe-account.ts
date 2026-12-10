import { STRIPE_API_BASE, STRIPE_API_VERSION } from '../../src/modules/tally-terminal/stripe-terminal'

export const LIVE_ENV = {
  LOCATION: 'TERMINAL_LIVE_LOCATION_ID', READER: 'TERMINAL_LIVE_READER_ID', WEBHOOK_SECRET: 'TERMINAL_LIVE_WEBHOOK_SECRET',
} as const

export function requireTestKey(): string {
  const key = process.env.STRIPE_TEST_SECRET_KEY
  if (!key || !/^(sk|rk)_test_/.test(key)) {
    throw new Error('STRIPE_TEST_SECRET_KEY must hold a Stripe test-mode key; run this through ~/.claude/bin/stripe-test-run.sh run medusapos terminal-live')
  }
  return key
}

export function stripeApi(key: string) {
  return async (method: 'GET' | 'POST', path: string, params?: Record<string, string>): Promise<{ status: number; body: any }> => {
    const form = new URLSearchParams(params), url = new URL(path, STRIPE_API_BASE)
    if (method === 'GET' && params) url.search = form.toString()
    let response: Response
    try {
      response = await fetch(url, {
        method, headers: { Authorization: `Bearer ${key}`, 'Stripe-Version': STRIPE_API_VERSION },
        body: method === 'POST' ? form : undefined,
      })
    } catch {
      throw new Error(`Stripe ${method} ${path} network error`)
    }
    if (response.status >= 500) throw new Error(`Stripe ${method} ${path} answered ${response.status}`)
    return { status: response.status, body: await response.json() }
  }
}

export async function ensureLiveTerminal(key: string): Promise<{ locationId: string; readerId: string }> {
  const stripe = stripeApi(key)
  async function request(method: 'GET' | 'POST', path: string, params: Record<string, string>) {
    const { status, body } = await stripe(method, path, params)
    if (status < 200 || status >= 300) {
      throw new Error(`Stripe ${method} ${path} answered ${status} ${body.error.code}: ${body.error.message}`.replaceAll(key, '[redacted]'))
    }
    return body
  }
  const locations = await request('GET', '/v1/terminal/locations', { limit: '100' })
  // The test account is a US account, and Stripe refuses card_present in EUR there.
  const location = locations.data.find((item: any) => item.metadata?.medusapos_live_suite === '1' && item.address?.country === 'US') ??
    await request('POST', '/v1/terminal/locations', { display_name: 'MedusaPOS live suite',
      'address[line1]': '510 Townsend St', 'address[city]': 'San Francisco', 'address[state]': 'CA',
      'address[postal_code]': '94103', 'address[country]': 'US', 'metadata[medusapos_live_suite]': '1' })
  const readers = await request('GET', '/v1/terminal/readers', { location: location.id, device_type: 'simulated_wisepos_e', limit: '100' })
  const reader = readers.data[0] ?? await request('POST', '/v1/terminal/readers', {
    registration_code: 'simulated-wpe', location: location.id, label: 'MedusaPOS live suite reader',
  })
  return { locationId: location.id, readerId: reader.id }
}
