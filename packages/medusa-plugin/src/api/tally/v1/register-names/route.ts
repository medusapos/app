import type { MedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { TALLY_REGISTER_MODULE } from '../../../../modules/tally-register'
import type TallyRegisterModuleService from '../../../../modules/tally-register/service'

export async function GET(req: MedusaRequest, res: MedusaResponse) {
  const service = req.scope.resolve<TallyRegisterModuleService>(TALLY_REGISTER_MODULE)
  return res.json({ registers: await service.registerNames() })
}
