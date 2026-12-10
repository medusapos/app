import type { MedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { collectLeg } from '../terminal-service'

/** Starts or resumes one card leg on the till's Stripe reader (ADR 0027 section 2). */
export async function POST(req: MedusaRequest, res: MedusaResponse) {
  res.status(200).json(await collectLeg(req.scope, req.body))
}
