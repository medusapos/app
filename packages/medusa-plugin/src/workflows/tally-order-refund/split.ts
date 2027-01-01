import type { MoneyEntry, RefundPayment } from './money-plan'

/** A till tender as order.create stores it in order.metadata.tally_payments (tally-order-create/plan.ts). */
export interface TillTender { id?: unknown; method: string; amountMinor: number; tenderedMinor?: number; changeMinor?: number; capMinor?: number }
export interface SplitEntry { paymentId: string; method: string; totalMinor: number }

/** What earlier refunds gave back per tender. A reader refund that failed and was undone gave nothing: the reader's payment has that money again (#2278). */
export const givenBack = (rows: { refunds: SplitEntry[]; medusa_refunds: MoneyEntry[] }[], payments: RefundPayment[]): SplitEntry[] => rows.flatMap(row => {
  const undone = row.medusa_refunds.filter(part => part.failedAt).map(part => part.paymentId)
  return row.refunds.filter(entry => !payments.some(payment => payment.terminalClientPaymentId === entry.paymentId && undone.includes(payment.id)))
})

/**
 * Splits a refund over the sale's tenders (ADR 0026 decision 4). A tender can give back its amountMinor less what
 * earlier refunds gave back to it, never its tenderedMinor, so change is never refundable. `cash` puts it all on
 * cash; `original_method` takes non-cash tenders first in the order taken, then cash tenders, then a plain cash entry.
 * The tenders the reader didn't take (no `capMinor`) share one Medusa payment. `otherLeftMinor` is what that payment has
 * left: together they take no more than that, also when an earlier cash refund used it up, and the next tender takes the rest.
 */
export function splitRefund(input: { orderId: string; tenders: TillTender[]; earlier: SplitEntry[]; totalMinor: number;
  destination: 'original_method' | 'cash'; otherLeftMinor?: number }): { refunds: SplitEntry[]; byMethod: Record<string, number> } {
  const tenders = input.tenders.map((tender, index) => {
    const paymentId = typeof tender.id === 'string' && tender.id.length ? tender.id : `${input.orderId}:${index}`
    const given = input.earlier.filter(entry => entry.paymentId === paymentId).reduce((sum, entry) => sum + entry.totalMinor, 0)
    return { paymentId, method: tender.method, reader: tender.capMinor !== undefined, left: Math.max(0, Math.min(tender.amountMinor - given, tender.capMinor ?? Infinity)) }
  })
  const cash = tenders.filter(tender => tender.method === 'cash')
  const order = input.destination === 'cash' ? cash : [...tenders.filter(tender => tender.method !== 'cash'), ...cash]
  const refunds: SplitEntry[] = []
  let rest = input.totalMinor, otherLeft = input.otherLeftMinor ?? Infinity
  for (const tender of order) {
    // A cash destination is not capped by what the cash tenders took: the till hands cash back for card money too.
    const take = input.destination === 'cash' ? rest : Math.min(rest, tender.left, tender.reader ? Infinity : otherLeft)
    if (take > 0) refunds.push({ paymentId: tender.paymentId, method: tender.method, totalMinor: take })
    rest -= take
    if (!tender.reader) otherLeft -= take
  }
  if (rest > 0) refunds.push({ paymentId: `${input.orderId}:cash`, method: 'cash', totalMinor: rest })
  const byMethod: Record<string, number> = Object.create(null)
  for (const entry of refunds) byMethod[entry.method] = (byMethod[entry.method] ?? 0) + entry.totalMinor
  return { refunds, byMethod: { ...byMethod } }
}
