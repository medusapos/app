import type { AuthenticatedMedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { mayEditOrders, mayEditProducts } from '../../../../policies/manager'

export async function GET(req: AuthenticatedMedusaRequest, res: MedusaResponse) {
  const userId = req.auth_context?.actor_id
  // editProducts is a TallyUI CASHIER_PERMISSIONS key. editOrders is the app's own key.
  res.status(200).json({ permissions: {
    editProducts: await mayEditProducts(req.scope, userId),
    editOrders: await mayEditOrders(req.scope, userId),
  } })
}
