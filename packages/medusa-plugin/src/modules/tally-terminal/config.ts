import type { ConfigModule, MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils'
import type { TallyPluginOptions } from '../../workflows/tally-order-create/run'

export type TerminalOptions = NonNullable<TallyPluginOptions['terminal']>
type ProviderEntry = { resolve?: unknown; id?: unknown; options?: Record<string, unknown> }
export type PaymentModuleConfig = { options?: { providers?: ProviderEntry[] } } | undefined

const STRIPE_PROVIDER_PACKAGES = ['@medusajs/medusa/payment-stripe', '@medusajs/payment-stripe']

/** The payment module's entry in the store's config, keyed (defineConfig) or listed. */
export function paymentModuleConfig(modules: ConfigModule['modules'] | unknown[] | undefined): PaymentModuleConfig {
  if (Array.isArray(modules)) {
    return modules.find(entry => (entry as { resolve?: unknown })?.resolve === '@medusajs/medusa/payment') as PaymentModuleConfig
  }
  const entry = (modules as Record<string, unknown> | undefined)?.[Modules.PAYMENT]
  return entry && typeof entry === 'object' ? entry as PaymentModuleConfig : undefined
}

// The stock Stripe provider registers as `pp_stripe_<id>` (ADR 0027 section 1).
function registration(providerId: string, config: PaymentModuleConfig): ProviderEntry | undefined {
  return config?.options?.providers?.find(provider => typeof provider?.resolve === 'string'
    && STRIPE_PROVIDER_PACKAGES.includes(provider.resolve) && `pp_stripe_${provider.id}` === providerId)
}

export function stripeRegistration(providerId: string, config: PaymentModuleConfig): ProviderEntry | undefined {
  const id = /^pp_stripe(?:-[a-z0-9]+)?_([\s\S]+)$/.exec(providerId)?.[1]
  return config?.options?.providers?.find(provider => id !== undefined && provider?.id === id
    && typeof provider.resolve === 'string' && STRIPE_PROVIDER_PACKAGES.includes(provider.resolve))
}

/** Why the store cannot run a till card reader, or null when it can. Never includes the API key. */
export function terminalConfigProblem(pluginOptions: TallyPluginOptions, config: PaymentModuleConfig): string | null {
  const terminal = pluginOptions.terminal
  if (!terminal) return 'The plugin has no terminal option.'
  if (typeof terminal.providerId !== 'string' || !terminal.providerId) return 'terminal.providerId is not set.'
  if (typeof terminal.locationId !== 'string' || !terminal.locationId) return 'terminal.locationId is not set.'
  const provider = registration(terminal.providerId, config)
  if (!provider) return `No @medusajs/medusa/payment-stripe registration gives ${terminal.providerId}.`
  if (typeof provider.options?.apiKey !== 'string' || !provider.options.apiKey) return `${terminal.providerId} has no apiKey.`
  if (provider.options.capture === true) return `${terminal.providerId} has capture: true; the store captures on order.create.`
  if (provider.options.automaticPaymentMethods === true) {
    return `${terminal.providerId} has automaticPaymentMethods: true, which a card_present PaymentIntent cannot carry.`
  }
  return null
}

export type TerminalConfig = { ok: true; options: TerminalOptions; apiKey: string } | { ok: false; problem: string }

/** The terminal option and the registration's API key, read from the store's own config (ADR 0027 section 1). */
export function terminalConfig(container: MedusaContainer, pluginOptions: TallyPluginOptions): TerminalConfig {
  const config = paymentModuleConfig(container.resolve<ConfigModule>(ContainerRegistrationKeys.CONFIG_MODULE).modules)
  const problem = terminalConfigProblem(pluginOptions, config)
  if (problem) return { ok: false, problem }
  const options = pluginOptions.terminal!
  return { ok: true, options, apiKey: registration(options.providerId, config)!.options!.apiKey as string }
}
