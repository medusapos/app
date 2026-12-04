import type { MedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils'
import { TALLY_LEDGER_MODULE } from '../../../../modules/tally-ledger'
import type TallyLedgerModuleService from '../../../../modules/tally-ledger/service'
import { saleChannelId } from '../../../../workflows/tally-order-create/sale-region'
import { COUPON_LOAD_LIMIT, tillCoupons } from './coupon-list'

export async function GET(req: MedusaRequest, res: MedusaResponse) {
  const all = req.query.all
  if (all !== undefined && all !== 'true') return res.status(400).json({ code: 'invalid_all' })
  const currency = req.query.currency
  if (currency !== undefined && (typeof currency !== 'string' || !/^[a-z]{3}$/i.test(currency))) {
    return res.status(400).json({ code: 'invalid_currency' })
  }
  const options = req.scope.resolve<TallyLedgerModuleService>(TALLY_LEDGER_MODULE).getPluginOptions()
  const channelId = await saleChannelId(req.scope.resolve(ContainerRegistrationKeys.QUERY), options)
  const promotions = await req.scope.resolve(Modules.PROMOTION).listPromotions({ ...(all ? {} : { status: ['active'] }), is_automatic: false, type: ['standard'] }, {
    relations: ['application_method', 'rules.values', 'campaign.budget'], order: { code: 'ASC' }, take: COUPON_LOAD_LIMIT,
  })
  return res.json(tillCoupons(promotions, { channelId, currency, now: Date.now(), loadTruncated: promotions.length === COUPON_LOAD_LIMIT, all: all === 'true' }))
}
