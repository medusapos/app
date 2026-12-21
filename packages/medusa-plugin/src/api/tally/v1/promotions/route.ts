import type { MedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import { ContainerRegistrationKeys, Modules } from '@medusajs/framework/utils'
import { TALLY_LEDGER_MODULE } from '../../../../modules/tally-ledger'
import type TallyLedgerModuleService from '../../../../modules/tally-ledger/service'
import { saleChannelId } from '../../../../workflows/tally-order-create/sale-region'
import { COUPON_LIST_LIMIT, COUPON_LOAD_LIMIT, loadCouponCandidates, tillCouponPage, tillCoupons } from './coupon-list'

export async function GET(req: MedusaRequest, res: MedusaResponse) {
  const all = req.query.all
  if (all !== undefined && all !== 'true') return res.status(400).json({ code: 'invalid_all' })
  const currency = req.query.currency
  if (currency !== undefined && (typeof currency !== 'string' || !/^[a-z]{3}$/i.test(currency))) {
    return res.status(400).json({ code: 'invalid_currency' })
  }
  const { q, offset, limit } = req.query
  if (q !== undefined && (typeof q !== 'string' || q.trim().length > 100)) {
    return res.status(400).json({ code: 'invalid_q' })
  }
  if (offset !== undefined && (typeof offset !== 'string' || !/^\d+$/.test(offset) || Number(offset) > 1000000)) {
    return res.status(400).json({ code: 'invalid_offset' })
  }
  if (limit !== undefined && (typeof limit !== 'string' || !/^\d+$/.test(limit) || Number(limit) < 1 || Number(limit) > COUPON_LIST_LIMIT)) {
    return res.status(400).json({ code: 'invalid_limit' })
  }
  const options = req.scope.resolve<TallyLedgerModuleService>(TALLY_LEDGER_MODULE).getPluginOptions()
  const channelId = await saleChannelId(req.scope.resolve(ContainerRegistrationKeys.QUERY), options)
  const service = req.scope.resolve(Modules.PROMOTION)
  const list = (skip?: number, take = COUPON_LOAD_LIMIT) => service.listPromotions({
    ...(all ? {} : { status: ['active'] }), is_automatic: false, type: ['standard'],
  }, {
    relations: ['application_method', 'rules.values', 'campaign.budget'], order: { code: 'ASC' }, take, ...(skip === undefined ? {} : { skip }),
  })
  if (q !== undefined || offset !== undefined || limit !== undefined) {
    const { promotions, scanTruncated } = await loadCouponCandidates(list)
    return res.json(tillCouponPage(promotions, { channelId, currency, now: Date.now(), all: all === 'true',
      q: q?.trim() ?? '', offset: Number(offset ?? 0), pageLimit: Number(limit ?? COUPON_LIST_LIMIT), scanTruncated }))
  }
  const promotions = await list()
  return res.json(tillCoupons(promotions, { channelId, currency, now: Date.now(), loadTruncated: promotions.length === COUPON_LOAD_LIMIT, all: all === 'true' }))
}
