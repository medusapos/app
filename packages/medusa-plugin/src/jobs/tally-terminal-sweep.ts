import type { MedusaContainer } from '@medusajs/framework/types'
import { sweepTerminalLegs } from '../modules/tally-terminal/sweep'
import { reconcileWebStripeRefunds } from '../modules/tally-terminal/refund-reconcile'

/** Sweeps terminal legs when enabled (ADR 0027 section 4), then checks till refunds of web Stripe payments regardless. */
export default async function tallyTerminalSweep(container: MedusaContainer) {
  try { await sweepTerminalLegs(container) } finally { await reconcileWebStripeRefunds(container) }
}

export const config = { name: 'tally-terminal-sweep', schedule: '*/15 * * * *' }
