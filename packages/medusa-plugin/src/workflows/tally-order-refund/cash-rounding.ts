// Front desk ruling of 30 Nov (D2, D3): return the sale's rounding on the emptying refund only when requested.
import type { OrderRefundPayload } from '@tallyui/core' with { 'resolution-mode': 'import' }
import type { RefundRefusal } from './price'
import type { SplitEntry } from './split'

export type CashRounding = { paymentId: string; minor: number }
// Local payload type until TallyUI#1530 adds the field.
export type RefundPayloadWithRounding = OrderRefundPayload & { cashRoundingMinor?: number }
export const ROUNDING_UNPAYABLE_MESSAGE = "The till can't settle this sale's cash rounding with this refund. Refund it in Medusa Admin."

/** Reads a complete list of sale roundings so malformed metadata cannot authorize a partial handback. */
export function storedCashRoundings(metadata: unknown): CashRounding[] {
  try {
    const entries = (metadata as { tally_cash_roundings?: unknown } | null)?.tally_cash_roundings
    if (!Array.isArray(entries)) return []
    const roundings: CashRounding[] = []
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(entry))) return []
      const { paymentId, minor } = entry
      if (typeof paymentId !== 'string' || !paymentId.length || !Number.isSafeInteger(minor)) return []
      roundings.push({ paymentId, minor })
    }
    return roundings
  } catch { return [] }
}

/** Checks the requested rounding against the sale and refund history to prevent an incorrect handback. */
export function refundRoundingRefusal(input: { requestedMinor: number; storedMinor: number; emptiesLines: boolean; earlierRoundingMinor: number }): RefundRefusal | null {
  const { requestedMinor: requestedRoundingMinor, storedMinor } = input
  if (requestedRoundingMinor === 0) return null
  const mismatch = (expectedRoundingMinor: number, message: string): RefundRefusal => ({ code: 'amount_mismatch', message,
    data: { expectedRoundingMinor, requestedRoundingMinor } })
  if (storedMinor === 0) return mismatch(0, 'This sale took no cash rounding to hand back.')
  if (requestedRoundingMinor !== storedMinor) return mismatch(storedMinor, "The cash rounding differs from the sale's.")
  if (input.earlierRoundingMinor !== 0) return { code: 'order_state', message: "This sale's cash rounding was already handed back.",
    data: { reason: 'cash_rounding_refunded' } }
  if (!input.emptiesLines) return mismatch(0, "The cash rounding goes back only on the refund that takes every line's remaining quantity.")
  return null
}

/** Front desk, 30 Nov: a v2 till cannot see the split. Prefer a single payable entry; otherwise spread a negative rounding from the end.
 * A negative rounding never comes off an entry of `terminalTenderIds`: the card reader refunds that amount to the card (#2219). */
export function placeRounding(input: { orderId: string; refunds: SplitEntry[]; roundings: CashRounding[]; roundingMinor: number; terminalTenderIds?: string[] }):
  { ok: true; refunds: SplitEntry[]; byMethod: Record<string, number> } | { ok: false; error: RefundRefusal } {
  let refunds = input.refunds.map(entry => ({ ...entry }))
  placement: for (const attempt of ['preferred', 'stored', 'nonnegative-first']) {
    if (input.roundingMinor === 0) break
    const fallback = attempt !== 'preferred'
    if (fallback) refunds = input.refunds.map(entry => ({ ...entry }))
    const error: RefundRefusal = { code: 'order_state', message: ROUNDING_UNPAYABLE_MESSAGE,
      data: { reason: 'cash_rounding_unpayable' } }
    const roundings = attempt === 'nonnegative-first'
      ? [...input.roundings.filter(entry => entry.minor >= 0), ...input.roundings.filter(entry => entry.minor < 0)]
      : input.roundings
    for (const { paymentId, minor } of roundings) {
      const open = minor < 0 ? refunds.filter(entry => !input.terminalTenderIds?.includes(entry.paymentId)) : refunds
      let target = open.find(entry => entry.paymentId === paymentId) ?? [...open].reverse().find(entry => entry.method === 'cash')
      if (fallback && minor < 0 && (!target || target.totalMinor + minor < 0)) {
        target = [...open].reverse().find(entry => entry.totalMinor + minor >= 0)
      }
      if (target) target.totalMinor += minor
      else if (minor > 0 || (fallback && minor === 0)) refunds.push({ paymentId: `${input.orderId}:cash`, method: 'cash', totalMinor: minor })
      else if (minor < 0 && !fallback) continue placement
      else if (minor < 0) {
        let remaining = -minor
        for (let index = open.length - 1; index >= 0 && remaining > 0; index--) {
          const entry = open[index]
          const take = Math.min(Math.max(0, entry.totalMinor), remaining)
          entry.totalMinor -= take
          remaining -= take
        }
        if (remaining > 0) {
          if (attempt !== 'nonnegative-first') continue placement
          return { ok: false, error }
        }
      }
    }
    if (refunds.some(entry => entry.totalMinor < 0)) {
      if (attempt !== 'nonnegative-first') continue
      return { ok: false, error }
    }
    refunds = refunds.filter(entry => entry.totalMinor !== 0)
    break
  }
  const byMethod: Record<string, number> = Object.create(null)
  for (const entry of refunds) byMethod[entry.method] = (byMethod[entry.method] ?? 0) + entry.totalMinor
  return { ok: true, refunds, byMethod: { ...byMethod } }
}

/** Moves the cents only a card reader could carry to the order's own payment, the last reader first. Null when it doesn't apply.
 * The system payment holds the written-off cents, so the reader gives that much less. */
export function takeRoundingFromReaders(input: { orderId: string; refunds: SplitEntry[]; roundingMinor: number; terminalTenderIds: string[]; systemLeftMinor: number }): SplitEntry[] | null {
  const { roundingMinor, systemLeftMinor } = input
  const refunds = input.refunds.map(entry => ({ ...entry }))
  const readers = refunds.filter(entry => input.terminalTenderIds.includes(entry.paymentId))
  const sum = (entries: SplitEntry[]) => entries.reduce((total, entry) => total + entry.totalMinor, 0)
  const need = -roundingMinor - (sum(refunds) - sum(readers))
  if (roundingMinor >= 0 || need <= 0 || systemLeftMinor < -roundingMinor || sum(readers) < need) return null
  let rest = need
  for (const entry of readers.reverse()) {
    const take = Math.min(entry.totalMinor, rest)
    entry.totalMinor -= take
    rest -= take
  }
  const paymentId = `${input.orderId}:cash`
  const cash = refunds.find(entry => entry.paymentId === paymentId && entry.method === 'cash')
  if (cash) cash.totalMinor += need
  else refunds.push({ paymentId, method: 'cash', totalMinor: need })
  return refunds.filter(entry => entry.totalMinor !== 0)
}
