import type { MedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { legStatus } from '../terminal-service'

/** The state of one card leg, from its PaymentIntent (ADR 0027 section 2). Never authorizes. */
export async function GET(req: MedusaRequest, res: MedusaResponse) {
  res.status(200).json(await legStatus(req.scope, req.query))
}
