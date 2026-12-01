import { isDeepStrictEqual } from 'node:util'
import type { MedusaContainer } from '@medusajs/framework/types'
import { MathBN } from '@medusajs/framework/utils'
import type { OrderCreateCoupon, OrderCreatePayload } from '@tallyui/core' with { 'resolution-mode': 'import' }
import type { TallyPluginOptions } from '../tally-order-create/run'
import { buildCouponContext, withLineNets, type CouponContext, type CouponSale } from './coupon-context'
import { messages, priceCoupons, type CouponPricing, type CouponStoreCode } from './price-coupons'
import { grossDiscountCandidates, tillCouponShares } from './till-coupon-shares'

export type OrderCouponError = {
  code: 'coupon_invalid'; message: string; data: { couponCode: string; storeCode: CouponStoreCode; clientLineId?: string }
}
export type CouponWrite = {
  couponCode: string; promotionId: string; promotionCode: string
  lines: Array<{ lineId: string; amountMinor: number; taxInclusive: boolean }>
  actions: Array<{ amount: string }>
}

/** Pure. The coupon sale the payload describes, or the ruling's refusal. */
export function orderCouponSale(payload: OrderCreatePayload, version: number): { ok: true; sale: CouponSale } | { ok: false; error: OrderCouponError } {
  // Desk ruling 2026-12-01 (#781 rung 9b): v9 recovers an inclusive line's coupon base and checks shares; 6-8 keep the guard.
  if (version < 9 && payload.coupons?.length && payload.lines.some(line =>
    (line.taxInclusive ?? payload.pricesIncludeTax) === true && (line.discountMinor ?? 0) > 0)) {
    return { ok: false, error: {
      code: 'coupon_invalid', message: "This coupon can't be combined with a discount on a tax-inclusive item yet.",
      data: { couponCode: payload.coupons[0].code, storeCode: 'not_applicable' },
    } }
  }
  return { ok: true, sale: {
    currency: payload.currency,
    ...(typeof payload.locationId === 'string' ? { locationId: payload.locationId } : {}),
    ...(typeof payload.customer?.customerId === 'string' ? { customerId: payload.customer.customerId } : {}),
    lines: payload.lines.map(line => {
      const taxInclusive = line.taxInclusive ?? payload.pricesIncludeTax
      return {
        lineId: line.clientLineId,
        ...(typeof line.variantId === 'string' ? { variantId: line.variantId } : {}),
        quantity: line.quantity, taxInclusive,
        netMinor: line.unitPriceMinor * line.quantity - (taxInclusive ? 0 : line.discountMinor ?? 0),
      }
    }),
  } }
}

const MAX_ATTEMPTS = 16 // Each attempt is one full store pricing; bounds the work an ambiguous sale can cause (2^4).
type Lines = CouponContext['lines']
type Refusal = { ok: false; error: OrderCouponError }
type Attempt = { bases: number[]; pricings: CouponPricing[] }
function mismatch(couponCode: string, clientLineId?: string): OrderCouponError {
  return { code: 'coupon_invalid', message: "This coupon's amount has changed since it was applied.",
    data: { couponCode, storeCode: 'amount_mismatch', ...(clientLineId !== undefined ? { clientLineId } : {}) } }
}
export function couponBaseAttempts(payload: OrderCreatePayload, lines: Lines): Refusal | { ok: true; bases: number[][] } {
  const choices = lines.map((line, index) => line.taxInclusive && payload.lines[index].discountMinor
    ? grossDiscountCandidates(line.netMinor, payload.lines[index].discountMinor!, line.taxRatePpm).map(discount => line.netMinor - discount)
    : [line.netMinor])
  const missing = choices.findIndex(choice => !choice.length), couponCode = payload.coupons![0].code
  if (missing !== -1) return { ok: false, error: mismatch(couponCode, lines[missing].lineId) }
  if (choices.reduce((count, choice) => count * choice.length, 1) > MAX_ATTEMPTS) return { ok: false, error: {
    code: 'coupon_invalid', message: "This coupon can't be combined with discounts on this many tax-inclusive items yet.",
    data: { couponCode, storeCode: 'not_applicable', clientLineId: lines[choices.findIndex(choice => choice.length > 1)].lineId },
  } }
  return { ok: true, bases: choices.reduce<number[][]>((bases, choice) => bases.flatMap(base => choice.map(net => [...base, net])), [[]]) }
}

export function couponAmountError(coupon: OrderCreateCoupon, pricing: CouponPricing, lines: Lines, earlier: CouponWrite['lines'][] = []): OrderCouponError | null {
  if (pricing.ok === false) return {
    code: 'coupon_invalid', message: pricing.message, data: { couponCode: coupon.code, storeCode: pricing.storeCode },
  }
  if (pricing.couponId !== coupon.couponId) return {
    code: 'coupon_invalid', message: messages.not_found, data: { couponCode: coupon.code, storeCode: 'not_found' },
  }
  const modes = pricing.lines.map(priced => lines.find(line => line.lineId === priced.lineId)!.taxInclusive)
  if (modes.some(mode => mode) && modes.some(mode => !mode)) return {
    code: 'coupon_invalid', message: "This coupon can't be used at the till yet",
    data: { couponCode: coupon.code, storeCode: 'not_applicable' },
  }
  const expected = coupon.discountMinor + (modes.every(mode => mode) ? coupon.discountTaxMinor : 0)
  if (coupon.lines) {
    const { discountMinor, discountTaxMinor } = coupon, sent = coupon.lines
    const shares = tillCouponShares({ discountMinor, discountTaxMinor, earlier, priced: pricing.lines, lines: lines.map(line =>
      ({ ...line, ratePpm: line.taxRatePpm, baseMinor: line.netMinor })) })
    if (!isDeepStrictEqual(shares, sent)) {
      // A line's every entry, so a repeated or one-sided share is a difference; else the first out-of-order share.
      const of = (list: typeof sent, id: string) => list.filter(share => share.clientLineId === id)
      return mismatch(coupon.code, lines.find(line => !isDeepStrictEqual(of(sent, line.lineId), of(shares, line.lineId)))?.lineId
        ?? shares.find((share, index) => share.clientLineId !== sent[index]?.clientLineId)?.clientLineId)
    }
  }
  // Integer minor units: ADR 0025's half-minor-unit tolerance requires equality.
  if (pricing.lines.reduce((sum, line) => sum + line.amountMinor, 0) !== expected)
    return mismatch(coupon.code, coupon.lines ? pricing.lines[0]?.lineId : undefined)
  return null
}

// Pre-flight fixes the coupon amounts before the ledger claim.
export async function orderCoupons(
  container: MedusaContainer, options: TallyPluginOptions, payload: OrderCreatePayload, version: number,
): Promise<{ ok: false; error: OrderCouponError } | { ok: true; writes: CouponWrite[] }> {
  const result = orderCouponSale(payload, version)
  if (result.ok === false) return result
  const context = await buildCouponContext(container, options, result.sale)
  const coupons = payload.coupons!
  const candidates = couponBaseAttempts(payload, context.lines)
  if (!candidates.ok) return candidates
  const attempts: Attempt[] = [], codes = coupons.map(coupon => coupon.code)
  for (const bases of candidates.bases) {
    const nets = new Map(context.lines.flatMap((line, index) => line.taxInclusive ? [[line.lineId, bases[index]] as const] : []))
    attempts.push({ bases, pricings: await priceCoupons(container, withLineNets(context, nets), codes) })
  }
  return chooseCouponWrites(coupons, context.lines, attempts)
}

function attemptWrites(coupons: OrderCreateCoupon[], lines: Lines, pricings: CouponPricing[]): Refusal | { ok: true; writes: CouponWrite[] } {
  const writes: CouponWrite[] = []
  for (let i = 0; i < coupons.length; i++) {
    const error = couponAmountError(coupons[i], pricings[i], lines, writes.map(write => write.lines))
    if (error) return { ok: false, error }
    const pricing = pricings[i]
    if (pricing.ok) writes.push({ couponCode: coupons[i].code, promotionId: pricing.couponId, promotionCode: pricing.promotionCode,
      lines: pricing.lines.map(line => ({ ...line, taxInclusive: lines.find(item => item.lineId === line.lineId)!.taxInclusive })),
      actions: pricing.actions.map(action => ({ ...action, amount: MathBN.convert(action.amount).toString() })),
    })
  }
  return { ok: true, writes }
}

export function chooseCouponWrites(coupons: OrderCreateCoupon[], lines: Lines, attempts: Attempt[]) {
  let firstError: Refusal | undefined, match: { bases: number[]; writes: CouponWrite[] } | undefined
  for (const { bases, pricings } of attempts) {
    const result = attemptWrites(coupons, lines.map((line, index) => ({ ...line, netMinor: bases[index] })), pricings)
    if (!result.ok) { firstError ??= result; continue }
    if (!match) { match = { bases, writes: result.writes }; continue }
    const different = result.writes.findIndex((write, index) => !isDeepStrictEqual(write, match!.writes[index]))
    if (different !== -1) return { ok: false as const, error: mismatch(coupons[different].code,
      lines[bases.findIndex((base, index) => base !== match!.bases[index])]?.lineId) }
  }
  return match ? { ok: true as const, writes: match.writes } : firstError!
}
