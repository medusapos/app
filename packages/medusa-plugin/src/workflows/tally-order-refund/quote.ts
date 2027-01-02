import type { RefundPricing } from './execute'
import type { OpenFigures } from './store-credit'

export type RefundQuote =
  | ({ ok: true; totalMinor: number; roundingMinor: number; lines: QuotedLine[] } & Partial<OpenFigures>)
  | { ok: false; code: string; message: string; data?: Record<string, unknown> }

export interface QuotedLine {
  orderLineId: string
  quantity: number
  restock: boolean
  netMinor: number
  taxMinor: number
  stockOnly: boolean
}

export async function quoteRefund(priceAt: (totalMinor: number, open?: OpenFigures) => Promise<RefundPricing>,
  requestedTotalMinor: number): Promise<RefundQuote> {
  let priced = await priceAt(requestedTotalMinor)
  // Only a total mismatch gets a second pass. Cash rounding refusals stand as returned.
  if (!priced.ok && priced.code === 'amount_mismatch' && typeof priced.data?.serverMinor === 'number') {
    const { serverMinor, openStoreCreditMinor, openPaymentMinor } = priced.data as { serverMinor: number } & Partial<OpenFigures>
    priced = openStoreCreditMinor === undefined || openPaymentMinor === undefined ? await priceAt(serverMinor)
      : await priceAt(serverMinor, { openStoreCreditMinor, openPaymentMinor })
  }
  if (!priced.ok) {
    const { code, message, data } = priced
    return { ok: false, code, message, ...(data === undefined ? {} : { data }) }
  }
  return {
    ok: true,
    totalMinor: priced.totalMinor + priced.roundingMinor,
    roundingMinor: priced.roundingMinor,
    ...priced.open,
    lines: priced.lines.map(line => ({ ...line, stockOnly: line.netMinor === 0 && line.taxMinor === 0 })),
  }
}
