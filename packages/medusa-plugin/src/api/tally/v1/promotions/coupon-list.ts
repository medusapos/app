import type { PromotionDTO } from '@medusajs/framework/types'
import { MathBN } from '@medusajs/framework/utils'
import { TILL_COUPON_TARGETS } from '../../../../workflows/tally-coupons/price-coupons'
import { currencyDecimals, majorToMinor } from '../../../../workflows/tally-order-create/money'

// Bound the till's picker response; codes beyond it can still be typed.
export const COUPON_LIST_LIMIT = 100
// Bound database load before filtering promotions for the till.
export const COUPON_LOAD_LIMIT = 1000
// Bound the candidates one paged list request scans; beyond it the response says truncated.
export const COUPON_SCAN_LIMIT = 20000

export async function loadCouponCandidates(list: (skip: number, take: number) => Promise<PromotionDTO[]>):
  Promise<{ promotions: PromotionDTO[]; scanTruncated: boolean }> {
  const promotions: PromotionDTO[] = []
  while (promotions.length < COUPON_SCAN_LIMIT) {
    const batch = await list(promotions.length, COUPON_LOAD_LIMIT)
    promotions.push(...batch)
    if (batch.length < COUPON_LOAD_LIMIT) return { promotions, scanTruncated: false }
  }
  return { promotions, scanTruncated: true }
}

type TillCoupon = {
  code: string; label: string | null; type: 'percentage' | 'fixed'; value: number; currency: string | null; endsAt: string | null
}

type ListedCoupon = TillCoupon & {
  id: string; status: NonNullable<PromotionDTO['status']>; startsAt: string | null; usage: { used: number; limit: number | null } | null; usable: boolean
}
type ListOptions = { channelId?: string; currency?: string; now: number; loadTruncated: boolean; all?: boolean }
type CouponList<Row> = { coupons: Row[]; limit: number; truncated: boolean }

function pickerUsable({ status, campaign, limit, used }: PromotionDTO, now: number) {
  if (status !== 'active' || (campaign?.starts_at && new Date(campaign.starts_at).getTime() > now) ||
    (campaign?.ends_at && new Date(campaign.ends_at).getTime() <= now) || (limit != null && (used ?? 0) >= limit)) return false
  const budget = campaign?.budget
  if (!budget) return true
  switch (budget.type) {
    case 'usage': case 'spend': return !budget.limit || !MathBN.gte(budget.used ?? 0, budget.limit)
    case 'spend_by_attribute': return !budget.limit || !MathBN.gt(MathBN.add(budget.used ?? 0, 1), budget.limit)
    default: return false
  }
}

function matchingCoupons(promotions: PromotionDTO[], { channelId, currency, now, all = false }: Omit<ListOptions, 'loadTruncated'>, q = '') {
  let coupons: (TillCoupon | ListedCoupon)[] = []
  for (const promotion of promotions) {
    const { code, campaign, application_method: method } = promotion
    if (!code || promotion.is_automatic !== false || promotion.type === 'buyget' ||
      !method || !TILL_COUPON_TARGETS.includes(method.target_type ?? '') || method.value == null || (method.type !== 'fixed' && method.type !== 'percentage')) continue
    const usable = pickerUsable(promotion, now)
    if (!all && !usable) continue
    if (promotion.rules?.some(rule => {
      if (rule.attribute !== 'sales_channel_id') return false
      if (!channelId) return true
      const named = rule.values.some(entry => entry.value === channelId)
      return rule.operator === 'ne' ? named : (rule.operator !== 'eq' && rule.operator !== 'in') || !named
    })) continue
    if (method.currency_code && currency && method.currency_code !== currency.toLowerCase()) continue
    const unit = method.type === 'fixed' ? method.currency_code : null
    if (method.type === 'fixed' && !unit) continue
    const coupon: TillCoupon = { code, label: campaign?.name ?? null, type: method.type, currency: unit ?? null,
      value: unit ? majorToMinor(String(method.value), currencyDecimals(unit)) : Number(method.value),
      endsAt: campaign?.ends_at ? new Date(campaign.ends_at).toISOString() : null }
    if (all) {
      const budget = campaign?.budget
      const usage = promotion.limit != null ? { used: promotion.used ?? 0, limit: promotion.limit } : budget?.type === 'usage'
        ? { used: MathBN.convert(budget.used ?? 0).toNumber(), limit: budget.limit == null ? null : MathBN.convert(budget.limit).toNumber() } : null
      coupons.push({ ...coupon, id: promotion.id, status: promotion.status!, startsAt: campaign?.starts_at ? new Date(campaign.starts_at).toISOString() : null, usage, usable })
    } else coupons.push(coupon)
  }
  if (q) {
    const words = q.trim().toLowerCase().split(/\s+/)
    coupons = coupons.filter(coupon => {
      const code = coupon.code.toLowerCase()
      const label = coupon.label?.toLowerCase()
      return words.every(word => code.includes(word) || label?.includes(word))
    })
  }
  return coupons.sort((left, right) => left.code < right.code ? -1 : left.code > right.code ? 1 : 0)
}

export function tillCoupons(promotions: PromotionDTO[], options: ListOptions & { all: true }): CouponList<ListedCoupon>
export function tillCoupons(promotions: PromotionDTO[], options: ListOptions): CouponList<TillCoupon>
export function tillCoupons(promotions: PromotionDTO[], options: ListOptions) {
  const coupons = matchingCoupons(promotions, options)
  return { coupons: coupons.slice(0, COUPON_LIST_LIMIT), limit: COUPON_LIST_LIMIT, truncated: options.loadTruncated || coupons.length > COUPON_LIST_LIMIT }
}

export function tillCouponPage(promotions: PromotionDTO[], options: Omit<ListOptions, 'loadTruncated'> & {
  q: string; offset: number; pageLimit: number; scanTruncated: boolean
}) {
  const { q, offset, pageLimit, scanTruncated } = options
  const coupons = matchingCoupons(promotions, options, q)
  return { coupons: coupons.slice(offset, offset + pageLimit), count: coupons.length, offset, limit: pageLimit, truncated: scanTruncated }
}
