import type { AuthenticatedMedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { mayEditProducts } from '../../../../policies/manager'

export async function GET(req: AuthenticatedMedusaRequest, res: MedusaResponse) {
  const userId = req.auth_context?.actor_id
  // The keys are TallyUI CASHIER_PERMISSIONS names; the app copies them into its Cashier.
  res.status(200).json({ permissions: { editProducts: await mayEditProducts(req.scope, userId) } })
}
