import type { RefundPricing } from './execute'

export type RefundQuote =
  | { ok: true; totalMinor: number; roundingMinor: number; lines: QuotedLine[] }
  | { ok: false; code: string; message: string; data?: Record<string, unknown> }

export interface QuotedLine {
  orderLineId: string
  quantity: number
  restock: boolean
  netMinor: number
  taxMinor: number
  stockOnly: boolean
}

export async function quoteRefund(priceAt: (totalMinor: number) => Promise<RefundPricing>,
  requestedTotalMinor: number): Promise<RefundQuote> {
  let priced = await priceAt(requestedTotalMinor)
  // Only a total mismatch gets a second pass. Cash rounding refusals stand as returned.
  if (!priced.ok && priced.code === 'amount_mismatch' && typeof priced.data?.serverMinor === 'number') {
    priced = await priceAt(priced.data.serverMinor)
  }
  if (!priced.ok) {
    const { code, message, data } = priced
    return { ok: false, code, message, ...(data === undefined ? {} : { data }) }
  }
  return {
    ok: true,
    totalMinor: priced.totalMinor + priced.roundingMinor,
    roundingMinor: priced.roundingMinor,
    lines: priced.lines.map(line => ({ ...line, stockOnly: line.netMinor === 0 && line.taxMinor === 0 })),
  }
}
