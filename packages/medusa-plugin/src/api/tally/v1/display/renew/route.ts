import type { MedusaRequest as Req, MedusaResponse as Res } from '@medusajs/framework/http'
import { answered, displaySide } from '../../display-errors'

/** Renew the display token with a short overlap (ADR-096). */
export const POST = (req: Req, res: Res) => answered(res, 200, async () => {
  const { service, token, source } = displaySide(req)
  return service.renew(token, source)
})
