import type { MedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { ContainerRegistrationKeys } from '@medusajs/framework/utils'
import { TALLY_REGISTER_MODULE } from '../../../../../modules/tally-register'
import type TallyRegisterModuleService from '../../../../../modules/tally-register/service'
import { loadUnlisted } from '../../../../../workflows/tally-register-command/unlisted'
import { CLOSURE_NOT_FOUND, toClosureDetail } from '../recount'

/** One store closure with its corrections, oldest first (ADR-093). Any closure in the store. */
export async function GET(req: MedusaRequest, res: MedusaResponse) {
  const stored = await req.scope.resolve<TallyRegisterModuleService>(TALLY_REGISTER_MODULE).getClosureWithCorrections(req.params.id)
  if (!stored) return res.status(404).json(CLOSURE_NOT_FOUND)
  // The list only informs, so a closure is still answered without it.
  const unlisted = await loadUnlisted(req.scope, stored.session_id).catch((error: Error) =>
    void req.scope.resolve(ContainerRegistrationKeys.LOGGER).warn(`Closure ${stored.id} is answered without unlisted: ${error.message}`))
  return res.json({ closure: { ...toClosureDetail(stored), ...(unlisted ? { unlisted } : {}) } })
}
