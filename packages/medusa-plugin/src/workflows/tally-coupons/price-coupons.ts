import type { AddItemAdjustmentAction, MedusaContainer, PromotionDTO } from '@medusajs/framework/types'
import { BigNumber, MathBN, Modules } from '@medusajs/framework/utils'
import { escapeLike } from '../tally-order-create/customer-email'
import type { CouponContext } from './coupon-context'
import { roundCouponLines } from './coupon-line-rounding'

export type CouponStoreCode = 'not_found' | 'not_active' | 'not_applicable' | 'limit_reached' | 'budget_exceeded' | 'amount_mismatch'
export type CouponPriced = {
  code: string; ok: true; couponId: string; promotionCode: string
  lines: Array<{ lineId: string; amountMinor: number }>
  actions: AddItemAdjustmentAction[]
}
export type CouponRefused = { code: string; ok: false; storeCode: CouponStoreCode; message: string }
export type CouponPricing = CouponPriced | CouponRefused

// Medusa spreads order-target promotions across the lines; shipping is not sold at the till.
export const TILL_COUPON_TARGETS = ['items', 'order']

export const messages = {
  not_found: "This coupon code isn't known to the store.",
  not_active: "This coupon isn't active right now.",
  expired: 'This coupon has expired.',
  not_applicable: "This coupon doesn't apply to this sale.",
  limit_reached: 'This coupon has been used up.',
  budget_exceeded: "This coupon's budget has run out.",
}

export async function priceCoupons(
  container: MedusaContainer, context: CouponContext, codes: string[],
): Promise<CouponPricing[]> {
  const promotions = container.resolve(Modules.PROMOTION)
  const resolved: Array<CouponRefused | { code: string; promotion: PromotionDTO }> = []
  const seenPromotionIds = new Set<string>()
  const now = Date.now()
  for (const code of codes) {
    const matches = await promotions.listPromotions({ code: { $ilike: escapeLike(code) } }, {
      relations: ['application_method', 'campaign', 'campaign.budget'], take: null,
    })
    const promotion = matches.find(match => match.code === code) ?? (matches.length === 1 ? matches[0] : undefined)
    if (!promotion) {
      resolved.push({ code, ok: false, storeCode: 'not_found', message: messages.not_found })
      continue
    }
    if (seenPromotionIds.has(promotion.id)) {
      resolved.push({ code, ok: false, storeCode: 'not_applicable', message: 'This coupon is already on this sale.' })
      continue
    }
    seenPromotionIds.add(promotion.id)
    const campaign = promotion.campaign
    if (promotion.status !== 'active' ||
      (campaign?.starts_at && new Date(campaign.starts_at).getTime() > now)) {
      resolved.push({ code, ok: false, storeCode: 'not_active', message: messages.not_active })
    } else if (campaign?.ends_at && new Date(campaign.ends_at).getTime() < now) {
      resolved.push({ code, ok: false, storeCode: 'not_active', message: messages.expired })
    } else if (!TILL_COUPON_TARGETS.includes(promotion.application_method?.target_type ?? '')) {
      resolved.push({ code, ok: false, storeCode: 'not_applicable', message: "This coupon can't be used at the till yet" })
    } else {
      // Medusa prices buyget per line like any items coupon; the picker omits it because its row cannot describe the deal.
      resolved.push({ code, promotion })
    }
  }
  type BudgetTotal = number | ReturnType<typeof MathBN.add>
  let refused = false
  const check = (result: typeof resolved[number], computed: Awaited<ReturnType<typeof promotions.computeActions>>,
    budgetTotals: Map<string, BudgetTotal>) => {
    if ('ok' in result) return result
    const { code, promotion } = result
    const actionsForCode = computed.filter(action => action.code === promotion.code)
    const storeCode = actionsForCode.some(action => action.action === 'promotionLimitExceeded') ? 'limit_reached'
      : actionsForCode.some(action => action.action === 'campaignBudgetExceeded') ? 'budget_exceeded' : undefined
    const actions = actionsForCode.filter((action): action is AddItemAdjustmentAction => action.action === 'addItemAdjustment')
    if (storeCode) {
      if (storeCode === 'budget_exceeded') refused = true
      return { code, ok: false, storeCode, message: messages[storeCode] } satisfies CouponRefused
    }
    const budget = promotion.campaign?.budget
    if (actions.length && budget?.limit && (budget.type === 'spend' || budget.type === 'usage')) {
      let running: BudgetTotal = budgetTotals.get(budget.id) ?? budget.used ?? 0
      for (const amount of budget.type === 'usage' ? [1] : actions.map(action => action.amount)) {
        const sum = MathBN.add(running, amount)
        if (MathBN.gt(sum, budget.limit)) {
          refused = true
          return { code, ok: false, storeCode: 'budget_exceeded', message: messages.budget_exceeded } satisfies CouponRefused
        }
        running = budget.type === 'spend' ? new BigNumber(sum).numeric : sum
      }
      // Counting a code whose shares later round to zero can over-refuse compared with Medusa, never over-accept.
      budgetTotals.set(budget.id, running)
    }
    return { code, promotion, actions }
  }
  const run = async (entries: typeof resolved) => {
    const computed = await promotions.computeActions(
      entries.flatMap(result => 'promotion' in result ? [result.promotion.code!] : []),
      context.compute, { prevent_auto_promotions: true },
    )
    const budgetTotals = new Map<string, BudgetTotal>()
    return entries.map(result => check(result, computed, budgetTotals))
  }
  const checked = await run(resolved)
  if (refused) {
    const kept: number[] = []
    for (const [index, result] of resolved.entries()) {
      if ('ok' in result) continue
      const indices = [...kept, index]
      const trial = await run(indices.map(position => resolved[position]))
      const candidate = trial[kept.length]
      if ('ok' in candidate) checked[index] = candidate
      else if (trial.some(entry => 'ok' in entry)) {
        // Within one pricing, a kept code can only be refused for budget due to line base the candidate takes. If another sale uses up the kept code's usage limit between trials, we still report budget_exceeded for the candidate; completion refuses the sale, so nothing is over-accepted.
        checked[index] = { code: result.code, ok: false, storeCode: 'budget_exceeded', message: messages.budget_exceeded }
      } else {
        indices.forEach((position, offset) => { checked[position] = trial[offset] })
        kept.push(index)
      }
    }
  }
  const taken = new Map<string, number>()
  const price = (result: typeof checked[number]): CouponPricing => {
    if (!('actions' in result)) return result
    const { code, promotion, actions } = result
    const exact = actions.map(action => {
      const line = context.lines.find(line => line.lineId === action.item_id)!
      const item = context.compute.items!.find(item => item.id === action.item_id)!
      let amount = MathBN.convert(action.amount)
      if (!!action.is_tax_inclusive !== line.taxInclusive) {
        const ratio = line.taxInclusive ? MathBN.div(item.original_total, item.subtotal)
          : MathBN.div(item.subtotal, item.original_total)
        amount = MathBN.mult(amount, ratio)
      }
      return { amount: amount.toString(), capMinor: Math.max(0, line.netMinor - (taken.get(line.lineId) ?? 0)) }
    })
    const lines = roundCouponLines(exact, context.decimals).map((amountMinor, index) => ({
      lineId: actions[index].item_id, amountMinor,
    })).filter(line => line.amountMinor !== 0)
    if (!lines.length) return { code, ok: false, storeCode: 'not_applicable', message: messages.not_applicable }
    for (const { lineId, amountMinor } of lines) taken.set(lineId, (taken.get(lineId) ?? 0) + amountMinor)
    return { code, ok: true, couponId: promotion.id, promotionCode: promotion.code!, lines, actions }
  }
  const ordered = checked.map((result, index) => ({ result, index, code: 'promotion' in result ? result.promotion.code! : result.code }))
  ordered.sort((left, right) => left.code < right.code ? -1 : left.code > right.code ? 1 : 0)
  const results: CouponPricing[] = []
  for (const { result, index } of ordered) results[index] = price(result)
  return results
}
