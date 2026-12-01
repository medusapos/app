import type { MedusaRequest as Req, MedusaResponse as Res } from '@medusajs/framework/http'
import { answered, displaySide } from '../../display-errors'

export const GET = (req: Req, res: Res) => answered(res, 200, async () => {
  const { service, token, source } = displaySide(req)
  return { customerDisplay: await service.readAdvertisement(token, source) }
})
