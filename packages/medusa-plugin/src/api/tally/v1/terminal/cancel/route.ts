import type { MedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { cancelLeg } from '../terminal-service'

/** Stops the reader and cancels one card leg's hold (ADR 0027 section 2). */
export async function POST(req: MedusaRequest, res: MedusaResponse) {
  res.status(200).json(await cancelLeg(req.scope, req.body))
}
