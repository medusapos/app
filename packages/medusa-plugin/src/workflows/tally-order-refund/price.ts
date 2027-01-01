import { MathBN } from '@medusajs/framework/utils'
import type { OrderRefundPayload } from '@tallyui/core' with { 'resolution-mode': 'import' }

/** A decimal as digits × 10^-scale, exactly: @tallyui/connector-medusa 4.1.0 decimal() (dist/index.js:991), also for raw strings. */
function decimal(value: string | number): { digits: bigint; scale: number } {
  const match = /^(-?\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(value))
  if (!match || (typeof value === 'number' && !Number.isFinite(value))) throw new RangeError(`Not a finite decimal: ${String(value)}`)
  const [, int, frac = '', exp = '0'] = match
  const scale = frac.length - Number(exp)
  const digits = BigInt(`${int}${frac}`)
  return scale >= 0 ? { digits, scale } : { digits: digits * 10n ** BigInt(-scale), scale: 0 }
}

/** connector-medusa 4.1.0 medusaSumMinor (dist/index.js:998-1006): sum exactly, round once half away from zero. */
export function medusaSumMinor(decimals: number, add: (string | number)[], subtract: (string | number)[] = []): number {
  const terms = [...add.map(value => [decimal(value), 1n] as const), ...subtract.map(value => [decimal(value), -1n] as const)]
  const scale = Math.max(decimals, ...terms.map(([term]) => term.scale))
  let total = 0n
  for (const [term, sign] of terms) total += sign * term.digits * 10n ** BigInt(scale - term.scale)
  const divisor = 10n ** BigInt(scale - decimals)
  const rounded = ((total < 0n ? -total : total) + divisor / 2n) / divisor
  const minor = Number(total < 0n ? -rounded : rounded)
  if (!Number.isSafeInteger(minor)) throw new RangeError('minor amount exceeds safe integer range')
  return minor
}

/** The connector's line split (dist/index.js:1028-1031): net = round(gross − tax), tax = round(gross) − net. */
export function connectorSplit(gross: string | number, tax: string | number, decimals: number): { netMinor: number; taxMinor: number } {
  const netMinor = medusaSumMinor(decimals, [gross], [tax])
  return { netMinor, taxMinor: medusaSumMinor(decimals, [gross]) - netMinor }
}

/**
 * The order's line money and gross shipping (ADR 0026 decision 5). The till sees each shipping method's and fee item's own
 * rounded gross (connector-medusa 4.1.0 toMedusaStoreOrder, dist/index.js:1089 and 1082), so they are rounded per item here
 * too: one rounding over their raw sum would refuse a correct refund. Line money is null when the order has no payment.
 */
export function refundMoneyMinor(decimals: number, paymentRaw: string | number | null, shippingRaws: (string | number)[],
  feeRaws: (string | number)[]): { linesMoneyMinor: number | null; shippingMinor: number; linesMoneyExactMajor: string | null; chargeCount: number } {
  const perItem = (raws: (string | number)[]) => raws.reduce<number>((sum, raw) => sum + medusaSumMinor(decimals, [raw]), 0)
  const shippingMinor = perItem(shippingRaws)
  const linesMoneyMinor = paymentRaw === null ? null : medusaSumMinor(decimals, [paymentRaw]) - shippingMinor - perItem(feeRaws)
  let linesMoneyExactMajor: string | null = null
  if (paymentRaw !== null) {
    const [payment, ...charges] = [paymentRaw, ...shippingRaws, ...feeRaws].map(decimal)
    const scale = Math.max(payment.scale, ...charges.map(charge => charge.scale))
    let total = payment.digits * 10n ** BigInt(scale - payment.scale)
    for (const charge of charges) total -= charge.digits * 10n ** BigInt(scale - charge.scale)
    if (total >= 0n) {
      const unit = 10n ** BigInt(scale)
      const fraction = (total % unit).toString().padStart(scale, '0').replace(/0+$/, '')
      linesMoneyExactMajor = (total / unit).toString() + (fraction ? '.' + fraction : '')
    }
  }
  return { linesMoneyMinor, shippingMinor, linesMoneyExactMajor, chargeCount: shippingRaws.length + feeRaws.length }
}

/** @tallyui/pos 4.1.0 roundRatio(n, d, 'half_up') (dist/index.js:319). */
function roundHalfUp(n: bigint, d: bigint): bigint {
  const a = 2n * n + d, b = 2n * d
  return a / b - (a < 0n && a % b !== 0n ? 1n : 0n)
}

/** Units r+1..r+q of a line's figure: the cumulative share, as pos priceRefund takes it (dist/index.js:13809). */
export function shareMinor(total: number, quantity: number, refunded: number, now: number): number {
  const at = (units: number) => roundHalfUp(BigInt(units) * BigInt(total), BigInt(quantity))
  return Number(at(refunded + now) - at(refunded))
}

/** returnedQuantity: Medusa's return requested + received + dismissed on the item (#547's clamp guard; #565's refundable quantity). */
export interface RefundableLine { id: string; quantity: number; netMinor: number; taxMinor: number; returnedQuantity: number; grossMajor?: string
  /** Added to a till sale in Medusa Admin; never set on another order, or one with an exchange or a claim. */
  addedLater?: boolean }
export interface PricedLine { orderLineId: string; quantity: number; restock: boolean; netMinor: number; taxMinor: number }
export interface RefundRefusal { code: 'nothing_to_refund' | 'quantity_exceeds' | 'amount_mismatch' | 'order_state'; message: string; data?: Record<string, unknown> }

export interface PriceRefundInput {
  lines: RefundableLine[]
  /** Currency digits for scaling each line's unrounded whole-quantity grossMajor. */
  decimals?: number
  linesMoneyMinor: number | null
  linesMoneyExactMajor?: string | null
  /** The order's shipping and fee items, each of which can add up to half a minor of rounding drift. */
  chargeCount?: number
  /** The order also has shipping that was added after the sale; it is refunded in Medusa Admin. */
  shippingAddedLater?: boolean
  /** What changed on a till sale for which the customer still owes money. */
  addedUnpaid?: { product: boolean; shipping: boolean; raised: boolean }
  /** The order still holds money from a payment that is not one of its sale's; it is refunded in Medusa Admin. */
  paidLater?: boolean
  /** The sale's own payments are all card reader payments whose capture failed. */
  cardPaymentsFailed?: boolean
  /** The order's shipping, gross, in minor units. */
  shippingMinor: number
  /** What earlier refunds of this order took back; medusaRefundId null when the row recorded no Medusa refund. */
  earlier: { lines: PricedLine[]; shippingMinor: number; medusaRefundId: string | null
    /** The row's total; 0 is a stock-only return. */
    totalMinor?: number }[]
  /** What the sale's own payments took: a till sale's reader payments count only captured money, any other payment its amount. Null without a payment of its own. */
  paidMinor: number | null
  /** Medusa's refunds beyond what the tally rows and baselines record (made outside the till); 0 when there is no payment. */
  outsideRefundsMinor: number
  /** Earlier till refunds of this order whose money step started (money_started_at set) with no medusa_refund_id yet and a total above 0: their money may be in Medusa's refunded figure. */
  unrecorded: { commandId: string; totalMinor: number }[]
  /** The payment less Medusa's refunds and earlier refunds not yet sent; null when the order has no payment. */
  refundableMoneyMinor: number | null
  request: Pick<OrderRefundPayload, 'lines' | 'shippingMinor' | 'adjustmentMinor' | 'totalMinor'>
}

export function refundRoundingMinor(earlier: { lines: PricedLine[] }[], lines: Pick<RefundableLine, 'id' | 'quantity' | 'grossMajor'>[],
  decimals: number): ReturnType<typeof MathBN.max> {
  const entries = earlier.flatMap(row => row.lines)
  let total = MathBN.convert(0)
  for (const { id, quantity, grossMajor } of lines) {
    if (grossMajor === undefined || quantity === 0) continue
    const taken = entries.filter(entry => entry.orderLineId === id)
    const paid = MathBN.sum(...taken.flatMap(entry => [entry.netMinor, entry.taxMinor]))
    const units = MathBN.sum(...taken.map(entry => entry.quantity))
    const exact = MathBN.div(MathBN.mult(MathBN.mult(grossMajor, 10 ** decimals), units), quantity)
    total = MathBN.add(total, MathBN.max(-2, MathBN.min(2, MathBN.sub(paid, exact))))
  }
  return MathBN.max(0, total)
}

/** Counts earlier and requested quantities to identify the refund that takes the last units. */
export function takesEveryLine(lines: RefundableLine[], earlier: { lines: PricedLine[] }[], requestLines: { orderLineId: string; quantity: number }[]): boolean {
  if (!requestLines.length) return false
  const taken = new Map(requestLines.map(line => [line.orderLineId, line.quantity]))
  for (const row of earlier) for (const line of row.lines) taken.set(line.orderLineId, (taken.get(line.orderLineId) ?? 0) + line.quantity)
  return lines.every(line => (taken.get(line.id) ?? 0) >= line.quantity)
}

type RefundPrice = { ok: true; lines: PricedLine[]; totalMinor: number } | { ok: false; error: RefundRefusal }

/**
 * Prices an order.refund the store's way (ADR 0026 decision 5) and refuses what ADR-080 refuses. Pure. Only when the money does not fit
 * all lines, and some were added later, it prices the lines sold with the order alone (#2227); `soldLinesOnly` then marks the answer.
 * When those don't fit the money either, the answer is the one over all lines without a mark; when nothing fits, it stays the sold lines' one.
 * While something added isn't paid, a refund that gives money back for goods would settle that debt too, so it is refused (#2252).
 */
export function priceRefund(input: PriceRefundInput): RefundPrice & { soldLinesOnly?: true } {
  const price = priceLines(input)
  const unpaid = input.addedUnpaid
  if (unpaid && (price.ok ? (unpaid.shipping || unpaid.raised) && input.request.lines.length > 0 && price.totalMinor > 0
    : (unpaid.product || unpaid.shipping) && price.error.data?.state === 'money_drift')) return { ok: false, error: { code: 'order_state',
    message: "Something added to this order in Medusa Admin isn't paid yet. Settle that in Medusa Admin first, then refund here.", data: { reason: 'added_not_paid' } } }
  const added = input.lines.filter(line => line.addedLater)
  if (price.ok || price.error.data?.state !== 'money_drift' || !added.length) return price
  if (input.request.lines.some(asked => added.some(line => line.id === asked.orderLineId))) return { ok: false, error: { code: 'order_state',
    message: 'This product was added in Medusa Admin. Refund it there.', data: { reason: 'product_added_later' } } }
  const sold = priceLines({ ...input, lines: input.lines.filter(line => !line.addedLater) })
  if (sold.ok || sold.error.data?.state !== 'money_drift') return { ...sold, soldLinesOnly: true }
  const unmarked = priceLines({ ...input, lines: input.lines.map(line => ({ ...line, addedLater: false })) })
  return unmarked.ok || unmarked.error.data?.state !== 'money_drift' ? unmarked : { ...sold, soldLinesOnly: true }
}

/** Prices the request over the input's lines. */
function priceLines(input: PriceRefundInput): RefundPrice {
  const { request } = input
  // #547 (desk 2026-11-24): refused before any pricing, so the clamp serves recorded goodwill only and no return is requested.
  // #571: when the till's own unrecorded refunds cover the figure, the operator finishes those with tally-ledger-resolve instead.
  const commandIds = input.unrecorded.map(entry => entry.commandId)
  if (input.outsideRefundsMinor > 0 && input.outsideRefundsMinor <= input.unrecorded.reduce((sum, entry) => sum + entry.totalMinor, 0)) {
    return { ok: false, error: { code: 'order_state', message: `An earlier refund of this order moved money but is not recorded yet (command ${
      commandIds.join(', ')}). Finish it with tally-ledger-resolve <command> apply <medusaRefundId>, or resume, then refund again.`,
      data: { reason: 'refund_pending_resolve', outsideMinor: input.outsideRefundsMinor, commandIds } } }
  }
  if (input.outsideRefundsMinor > 0) return { ok: false, error: { code: 'order_state', message:
    'This order has a refund made outside the till (Medusa shows more refunded than the till recorded). Finish it in Medusa Admin.',
    data: { reason: 'refunded_outside_till', outsideMinor: input.outsideRefundsMinor } } }
  const nothing = { ok: false as const, error: { code: 'nothing_to_refund' as const, message: 'There is nothing to refund on this order.' } }
  const emptyRequest = request.lines.length === 0 && request.shippingMinor === 0 && request.adjustmentMinor === 0
  // #2238: a card payment that failed can stay open on the order; the sale then holds 0, not null. A return that gives no money back stays allowed.
  const onlyFailedCards = input.cardPaymentsFailed && input.paidMinor === 0 && request.totalMinor !== 0
  if ((input.refundableMoneyMinor === null || onlyFailedCards) && input.paidLater && !emptyRequest) {
    // Admin can also mark an order as paid for the failed card payment itself; then nobody paid, so that sentence can't say to refund.
    return { ok: false, error: { code: 'nothing_to_refund', message: input.refundableMoneyMinor === null && !input.cardPaymentsFailed
      ? 'This order was paid in Medusa Admin after the sale. Refund it there.'
      : "This sale's card payment failed. If the customer paid another way after that, refund it in Medusa Admin. If not, there is no money to give back." } }
  }
  if (input.refundableMoneyMinor === null || input.linesMoneyMinor === null) return nothing
  if (emptyRequest) return nothing
  const refunded = new Map<string, number>()
  for (const earlier of input.earlier) for (const line of earlier.lines) {
    refunded.set(line.orderLineId, (refunded.get(line.orderLineId) ?? 0) + line.quantity)
  }
  const exceeded: { orderLineId: string; quantity: number; refundableQuantity: number }[] = []
  const priced: PricedLine[] = []
  for (const { orderLineId, quantity, restock } of request.lines) {
    const line = input.lines.find(candidate => candidate.id === orderLineId)
    // #565: Medusa's returns count too; max, not sum, since a till refund's own return is inside Medusa's figure.
    const already = line ? Math.min(line.quantity, Math.max(refunded.get(orderLineId) ?? 0, line.returnedQuantity)) : 0
    const refundableQuantity = line ? line.quantity - already : 0
    if (!line || quantity > refundableQuantity) {
      exceeded.push({ orderLineId, quantity, refundableQuantity })
      continue
    }
    priced.push({ orderLineId, quantity, restock, netMinor: shareMinor(line.netMinor, line.quantity, already, quantity),
      taxMinor: shareMinor(line.taxMinor, line.quantity, already, quantity) })
  }
  if (exceeded.length) return { ok: false, error: { code: 'quantity_exceeds',
    message: 'A line asks for more than its refundable quantity, or is not on the order.', data: { lines: exceeded } } }
  let linesMinor = priced.reduce((sum, line) => sum + line.netMinor + line.taxMinor, 0)
  const takesAll = takesEveryLine(input.lines, input.earlier, request.lines)
  // An outside return has no till money in already, so the cap would price that unit. Keep per-unit shares for these orders.
  const { decimals } = input
  const exact = priced.length > 0 && decimals !== undefined && input.lines.every(line => line.quantity === 0 || line.grossMajor !== undefined)
  const capped = exact && input.lines.every(line => line.returnedQuantity <= (refunded.get(line.id) ?? 0))
  // With a product added later the order's lines are compared with the sale's money after an outside return too (#2252).
  const checked = capped || (exact && (input.addedUnpaid?.product || input.lines.some(line => line.addedLater)))
  const weights = new Map<string, bigint>()
  const paidRaw = input.linesMoneyExactMajor
  const paidExact = checked && paidRaw && /^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(paidRaw) ? decimal(paidRaw) : null
  const paidDivisor = 10n ** BigInt(paidExact?.scale ?? 0)
  let denominator = paidDivisor
  let exactGross = 0n
  let before = 0n
  let last = true
  if (checked) {
    // #1407: put exact per-unit gross values over a common denominator before flooring the order total.
    const scale = 10n ** BigInt(decimals)
    const units = new Map<string, { numerator: bigint; divisor: bigint }>()
    for (const { id, quantity, netMinor, taxMinor, grossMajor } of input.lines) {
      if (quantity === 0) continue
      const linePaid = BigInt(netMinor) + BigInt(taxMinor)
      const gross = typeof grossMajor === 'string' && /^\d+(\.\d+)?$/.test(grossMajor) ? decimal(grossMajor) : null
      const divisor = 10n ** BigInt(gross?.scale ?? 0)
      const basis = linePaid * divisor
      const raw = gross ? gross.digits * scale : basis
      const limit = divisor * BigInt(quantity)
      const numerator = raw < basis - limit || raw > basis + limit ? basis : raw
      units.set(id, { numerator, divisor: limit })
      let gcd = denominator, remainder = limit
      while (remainder !== 0n) [gcd, remainder] = [remainder, gcd % remainder]
      denominator = denominator / gcd * limit
    }
    const requested = new Map(priced.map(line => [line.orderLineId, line.quantity]))
    for (const { id, quantity, returnedQuantity } of input.lines) {
      const unit = units.get(id)
      if (!unit) continue
      const value = unit.numerator * (denominator / unit.divisor)
      const already = Math.min(quantity, Math.max(refunded.get(id) ?? 0, returnedQuantity))
      const now = requested.get(id) ?? 0
      exactGross += BigInt(quantity) * value
      before += BigInt(already) * value
      weights.set(id, BigInt(now) * value)
      if (already + now !== quantity) last = false
    }
  }
  const driftRefusal = { ok: false as const, error: { code: 'order_state' as const,
    message: "The order's money and its lines differ by more than rounding; an admin must look at this order.", data: { state: 'money_drift' } } }
  const paid = BigInt(input.linesMoneyMinor)
  let drift = 0n
  if (checked && !takesAll) {
    const scaledPaid = paidExact ? paidExact.digits * 10n ** BigInt(decimals) * (denominator / paidDivisor) : paid * denominator
    drift = exactGross - scaledPaid
    // Allow (lines + 1) minor plus half a minor per charge.
    if (2n * (drift < 0n ? -drift : drift) > (2n * BigInt(input.lines.length + 1) + BigInt(input.chargeCount ?? 0)) * denominator) return driftRefusal
  }
  if (capped && !takesAll) {
    const selected = [...weights.values()].reduce((sum, weight) => sum + weight, 0n)
    const already = input.earlier.reduce((sum, row) =>
      row.lines.reduce((total, line) => total + BigInt(line.netMinor) + BigInt(line.taxMinor), sum), 0n)
    const remaining = paid - already
    const minimum = selected > 0n && remaining > 0n ? 1n : 0n
    // Deduct any rounding excess so the order still covers the exact gross of unreturned units.
    const excess = drift > 0n ? drift : 0n
    const cumulative = before + selected - excess
    const difference = (cumulative > 0n ? cumulative : 0n) / denominator - already
    const refund = last || difference > remaining ? remaining : difference < minimum ? minimum : difference
    linesMinor = Number(refund)

    // Stable sort breaks equal remainders in request order without reordering priced.
    const totalWeight = selected || BigInt(priced.length)
    const shares = priced.map(line => {
      const weight = selected === 0n ? 1n : weights.get(line.orderLineId)!
      const product = refund * weight
      return { line, share: product / totalWeight, rest: product % totalWeight }
    })
    let left = refund - shares.reduce((sum, part) => sum + part.share, 0n)
    shares.sort((a, b) => a.rest === b.rest ? 0 : a.rest > b.rest ? -1 : 1)
    for (const { line, share } of shares) {
      const total = Number(share + (left > 0n ? 1n : 0n))
      if (left > 0n) left--
      line.taxMinor = Math.min(line.taxMinor, total)
      line.netMinor = total - line.taxMinor
    }
  }
  const shippingLeft = Math.max(0, input.shippingMinor - input.earlier.reduce((sum, earlier) => sum + earlier.shippingMinor, 0))
  const mismatch = (serverMinor: number, message: string) => ({ ok: false as const, error: { code: 'amount_mismatch' as const,
    message, data: { expectedMinor: request.totalMinor, serverMinor } } })
  // serverMinor is what the store would refund: the shipping capped at what is left of it, the total at the money left.
  if (request.shippingMinor > shippingLeft) {
    if (input.shippingAddedLater) return { ok: false, error: { code: 'order_state',
      message: 'This shipping was added in Medusa Admin. Refund it there.', data: { reason: 'shipping_added_later' } } }
    return mismatch(linesMinor + shippingLeft + request.adjustmentMinor, 'The shipping refunded is more than the order has left to refund.')
  }
  // Desk rulings A/B (2026-11-23): the last units take payment less gross shipping, fees and earlier line money only.
  // B/N1: the last covering net, else the largest net for a positive difference or covering largest gross's tax for a negative one.
  if (takesAll) {
    const remainderMinor = input.linesMoneyMinor - input.earlier.reduce((sum, earlier) =>
      sum + earlier.lines.reduce((total, line) => total + line.netMinor + line.taxMinor, 0), 0)
    const difference = remainderMinor - linesMinor
    let moneyDrift = Math.abs(difference) > input.lines.length
    if (capped) {
      const drift = BigInt(remainderMinor) * denominator - (exactGross - before)
      // The cumulative floor can leave one extra minor for the last units (C6 has a gap of 1.05).
      moneyDrift = (drift < 0n ? -drift : drift) > BigInt(input.lines.length + 1) * denominator
    }
    if (moneyDrift) return driftRefusal
    const covering = [...priced].reverse().find(line => line.netMinor >= Math.abs(difference))
    if (covering || difference >= 0) {
      const target = covering ?? priced.reduce((largest, line) => line.netMinor >= largest.netMinor ? line : largest)
      target.netMinor += difference
      linesMinor = remainderMinor
    } else {
      const target = priced.reduce((largest, line) => line.netMinor + line.taxMinor >= largest.netMinor + largest.taxMinor ? line : largest)
      if (target.taxMinor + difference >= 0) {
        target.taxMinor += difference
        linesMinor = remainderMinor
      } else if (capped && remainderMinor >= 0) {
        let left = -difference
        for (const field of ['netMinor', 'taxMinor'] as const) {
          if (left === 0) break
          for (const line of [...priced].sort((a, b) => b[field] - a[field])) {
            const take = Math.min(left, line[field])
            line[field] -= take
            left -= take
            if (left === 0) break
          }
        }
        linesMinor = remainderMinor
      }
    }
  }
  let totalMinor = linesMinor + request.shippingMinor + request.adjustmentMinor
  // #547 (desk 2026-11-24): an overrun no larger than the goodwill already refunded (money no row puts on a line or the
  // shipping) comes off the lines. O ≤ G is the bound because an overrun beyond G is line or shipping money an earlier row
  // already took, or a dropped N1 difference, and that must still refuse. The split is by gross: each line takes the floor
  // of O × gross ÷ Σ gross and the units left (0..n−1) go one each by largest remainder, then larger gross, then the later
  // line, so the parts add up to O exactly and none passes its gross; then net/tax within a line.
  const overMinor = totalMinor - input.refundableMoneyMinor
  const goodwillMinor = (input.paidMinor ?? 0) - input.refundableMoneyMinor - input.earlier.reduce((sum, earlier) =>
    sum + earlier.shippingMinor + earlier.lines.reduce((total, line) => total + line.netMinor + line.taxMinor, 0), 0)
  if (input.paidMinor !== null && overMinor > 0 && overMinor <= goodwillMinor && priced.length && overMinor <= linesMinor
    && input.earlier.every(earlier => earlier.medusaRefundId !== null || earlier.totalMinor === 0)
    && input.lines.every(line => line.returnedQuantity <= (refunded.get(line.id) ?? 0))) {
    const grossOf = (line: PricedLine) => line.netMinor + line.taxMinor
    const shares = priced.map((line, n) => {
      const scaled = BigInt(overMinor) * BigInt(grossOf(line))
      return { n, gross: grossOf(line), part: Number(scaled / BigInt(linesMinor)), rest: scaled % BigInt(linesMinor) }
    })
    const left = overMinor - shares.reduce((sum, share) => sum + share.part, 0)
    const byRemainder = [...shares].sort((a, b) => (a.rest === b.rest ? 0 : a.rest < b.rest ? 1 : -1) || b.gross - a.gross || b.n - a.n)
    for (const share of byRemainder.slice(0, left)) share.part += 1
    const clamped = priced.map((line, n) => {
      const part = shares[n].part
      const taxMinor = grossOf(line) === 0 ? 0 : Number(roundHalfUp(BigInt(part) * BigInt(line.taxMinor), BigInt(grossOf(line))))
      return { netMinor: line.netMinor - (part - taxMinor), taxMinor: line.taxMinor - taxMinor }
    })
    if (shares.every(share => share.part <= share.gross) && clamped.every(line => line.netMinor >= 0 && line.taxMinor >= 0)) {
      clamped.forEach((line, n) => Object.assign(priced[n], line))
      totalMinor -= overMinor
    }
  }
  if (totalMinor !== request.totalMinor) return mismatch(totalMinor, "The refund total differs from the store's.")
  // #546: lines priced at 0 with no adjustment are a stock-only return; any other 0 total still refuses.
  if (totalMinor === 0 && (!priced.length || request.adjustmentMinor !== 0)) return nothing
  if (totalMinor > input.refundableMoneyMinor) {
    return mismatch(input.refundableMoneyMinor, 'The refund is more than the money the order has left to refund.')
  }
  return { ok: true, lines: priced, totalMinor }
}
