import type { MedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { legFind } from '../terminal-service'

/** The state of one card leg, looked up by clientPaymentId alone. */
export async function GET(req: MedusaRequest, res: MedusaResponse) {
  res.status(200).json(await legFind(req.scope, req.query))
}
