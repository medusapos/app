import type { AuthenticatedMedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { mayEditOrders, mayEditProductDetails, mayEditProducts, mayEditVariants } from '../../../../policies/manager'

export async function GET(req: AuthenticatedMedusaRequest, res: MedusaResponse) {
  const userId = req.auth_context?.actor_id
  // editProducts is a TallyUI CASHIER_PERMISSIONS key. editOrders, editVariants and editProductDetails are the app's own keys.
  res.status(200).json({ permissions: {
    editProducts: await mayEditProducts(req.scope, userId),
    editOrders: await mayEditOrders(req.scope, userId),
    editVariants: await mayEditVariants(req.scope, userId),
    editProductDetails: await mayEditProductDetails(req.scope, userId),
  } })
}
