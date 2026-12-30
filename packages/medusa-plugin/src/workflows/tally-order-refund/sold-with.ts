import type { RefundPayment } from './money-plan'

type Dated = { id: string; createdAt: Date | string }
const time = (entry: Dated) => new Date(entry.createdAt).getTime()
const oldest = <T extends Dated>(entries: T[]): T | undefined => [...entries].sort((a, b) => time(a) - time(b) || (a.id < b.id ? -1 : 1))[0]

/**
 * The payments that paid the sale; one recorded later in Medusa Admin is refunded there. A till sale has its reader payments and, unless
 * the reader took every tender, its oldest other payment. Without the till's tenders (null) that one always counts. Any other order has one: its oldest.
 */
export function paymentsOfSale<T extends RefundPayment & Dated>(payments: T[],
  sale: { atTill: boolean; tenderIds: unknown[] | null; terminalTenderIds: unknown[] }): T[] {
  const byReader = sale.atTill && sale.tenderIds?.every(id => sale.terminalTenderIds.includes(id))
  const own = byReader ? undefined : oldest(sale.atTill ? payments.filter(payment => !payment.terminalClientPaymentId) : payments)
  return payments.filter(payment => payment === own || (sale.atTill && payment.terminalClientPaymentId))
}

/**
 * Whether a shipping method was sold with the order: its first `order_shipping` version is the order's first. An order not made at a till also
 * sold what it had when its payment was made, because a draft order gets its shipping by an edit.
 */
export const soldWithOrder = (method: Dated, firstVersion: number | undefined, sale: { atTill: boolean; payment: Dated | null }): boolean =>
  firstVersion === 1 || (!sale.atTill && sale.payment !== null && time(method) <= time(sale.payment))
