import type { MedusaNextFunction, MedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import type { MedusaContainer } from '@medusajs/framework/types'
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils'
import { TALLY_LEDGER_MODULE } from '../tally-ledger'
import type TallyLedgerModuleService from '../tally-ledger/service'
import { TALLY_TERMINAL_MODULE } from './index'
import type TallyTerminalModuleService from './service'

export function tillWebhookTarget(body: unknown): { intentId: string | null; sessionId: string | null } {
  const object = (body as { data?: { object?: {
    object?: unknown; id?: unknown; payment_intent?: unknown; metadata?: { session_id?: unknown }
  } } } | null)?.data?.object
  const intentId = object?.object === 'payment_intent' ? object.id :
    typeof object?.payment_intent === 'string' && object.payment_intent.startsWith('pi_') ? object.payment_intent : null
  const sessionId = object?.metadata?.session_id
  return { intentId: typeof intentId === 'string' ? intentId : null, sessionId: typeof sessionId === 'string' && sessionId ? sessionId : null }
}

export function isStripeFamily(provider: unknown): boolean {
  return typeof provider === 'string' && /^stripe(-[a-z0-9]+)?(?:_[\s\S]+)?$/.test(provider)
}

// OXXO refunds are left to Medusa Admin.
export const isStripeFamilyProvider = (providerId: string): boolean => /^pp_stripe(?!-oxxo_)(?:-[a-z0-9]+)?_[\s\S]+$/.test(providerId)

export async function isTillWebhook(container: MedusaContainer, body: unknown): Promise<boolean> {
  const { intentId, sessionId } = tillWebhookTarget(body)
  if (!intentId) return false
  if (container.hasRegistration(TALLY_TERMINAL_MODULE)) {
    const records = container.resolve<TallyTerminalModuleService>(TALLY_TERMINAL_MODULE)
    const rows = await records.listTallyTerminalPayments({ payment_intent_id: [intentId] }, { select: ['id'], take: 1 })
    if (rows.length) return true
  }
  if (!sessionId) return false
  const providerId = container.resolve<TallyLedgerModuleService>(TALLY_LEDGER_MODULE).getPluginOptions().terminal?.providerId
  if (typeof providerId !== 'string' || !providerId) return false
  const [session] = await container.resolve(Modules.PAYMENT).listPaymentSessions({ id: sessionId }, { select: ['id', 'provider_id'], take: 1 })
  return session?.provider_id === providerId
}

// No webhook records refunds today. Any that does must take the order refund lock and check metadata.stripe_refund_id.
export const terminalWebhookGuard = async (req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction): Promise<void> => {
  if (!isStripeFamily(req.params.provider)) return next()
  try {
    if (await isTillWebhook(req.scope, req.body)) {
      res.sendStatus(200)
      return
    }
  } catch (error) {
    req.scope.resolve(ContainerRegistrationKeys.LOGGER).warn(`terminal webhook guard: lookup failed (${(error as Error).message}); answered 503`)
    res.status(503).json({ message: 'terminal webhook guard: store unavailable' })
    return
  }
  next()
}
