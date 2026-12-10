import type { MedusaContainer } from '@medusajs/framework/types'
import { sweepTerminalLegs } from '../modules/tally-terminal/sweep'

/** Captures recorded card legs left uncaptured and releases stale holds (ADR 0027 section 4); a no-op without `terminal`. */
export default async function tallyTerminalSweep(container: MedusaContainer) {
  await sweepTerminalLegs(container)
}

export const config = { name: 'tally-terminal-sweep', schedule: '*/15 * * * *' }
