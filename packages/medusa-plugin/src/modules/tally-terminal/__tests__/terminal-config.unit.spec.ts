import { Modules } from '@medusajs/framework/utils'
import { paymentModuleConfig, terminalConfigProblem, type PaymentModuleConfig } from '../config'
import { stripeRegistration } from '../config'

const terminal = { providerId: 'pp_stripe_terminal', locationId: 'tml_test' }
const stripe = (options: Record<string, unknown> = {}, id = 'terminal', resolve = '@medusajs/medusa/payment-stripe') =>
  ({ resolve, id, options: { apiKey: 'sk_test_x', capture: false, ...options } })
const config = (...providers: unknown[]): PaymentModuleConfig => ({ options: { providers } } as PaymentModuleConfig)

describe('stripeRegistration', () => {
  it('matches the base and method variants to their own Stripe registration', () => {
    const entry = stripe(), providers = config(stripe({}, 'other', '@acme/pay'), entry)
    expect(stripeRegistration('pp_stripe_terminal', providers)).toBe(entry)
    expect(stripeRegistration('pp_stripe-ideal_terminal', providers)).toBe(entry)
    expect(stripeRegistration('pp_stripe_other', config(entry))).toBeUndefined()
    expect(stripeRegistration('pp_system_default', providers)).toBeUndefined()
    expect(stripeRegistration('pp_stripe_other', providers)).toBeUndefined()
  })
})

describe('terminal config check', () => {
  it('a complete setup has no problem', () => {
    expect(terminalConfigProblem({ terminal }, config(stripe()))).toBeNull()
    expect(terminalConfigProblem({ terminal }, config(stripe({}, 'terminal', '@medusajs/payment-stripe')))).toBeNull()
  })
  it('no terminal option', () => expect(terminalConfigProblem({}, config(stripe()))).toMatch(/no terminal option/))
  it('no locationId', () => {
    expect(terminalConfigProblem({ terminal: { ...terminal, locationId: '' } }, config(stripe()))).toMatch(/locationId/)
  })
  it('the provider registration is missing', () => {
    expect(terminalConfigProblem({ terminal }, undefined)).toMatch(/No @medusajs\/medusa\/payment-stripe registration/)
    expect(terminalConfigProblem({ terminal }, config(stripe({}, 'other')))).toMatch(/registration/)
    expect(terminalConfigProblem({ terminal }, config(stripe({}, 'terminal', '@acme/pay')))).toMatch(/registration/)
  })
  it('the registration has no apiKey', () => {
    expect(terminalConfigProblem({ terminal }, config(stripe({ apiKey: undefined })))).toMatch(/no apiKey/)
  })
  it('capture: true', () => expect(terminalConfigProblem({ terminal }, config(stripe({ capture: true })))).toMatch(/capture: true/))
  it('automaticPaymentMethods: true', () => {
    expect(terminalConfigProblem({ terminal }, config(stripe({ automaticPaymentMethods: true })))).toMatch(/automaticPaymentMethods/)
  })
  it('never names the API key', () => {
    const problem = terminalConfigProblem({ terminal }, config(stripe({ apiKey: 'sk_test_secret', capture: true })))
    expect(problem).not.toContain('sk_test_secret')
  })
})

describe('paymentModuleConfig', () => {
  it('reads the keyed and the listed module config', () => {
    const entry = { resolve: '@medusajs/medusa/payment', options: { providers: [stripe()] } }
    expect(paymentModuleConfig({ [Modules.PAYMENT]: entry } as never)).toBe(entry)
    expect(paymentModuleConfig([{ resolve: '@medusajs/medusa/notification' }, entry])).toBe(entry)
    expect(paymentModuleConfig(undefined)).toBeUndefined()
  })
})
