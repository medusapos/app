import type { MedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { listTerminalReaders } from '../terminal-service'

/** The store's Stripe readers a till may choose from (ADR 0027 section 3). */
export async function GET(req: MedusaRequest, res: MedusaResponse) {
  res.status(200).json(await listTerminalReaders(req.scope))
}
