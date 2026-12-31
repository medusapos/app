import type { RefundPayment } from './money-plan'

type Dated = { id: string; createdAt: Date | string }
const time = (entry: Dated) => new Date(entry.createdAt).getTime()
const oldest = <T extends Dated>(entries: T[]): T | undefined => [...entries].sort((a, b) => time(a) - time(b) || (a.id < b.id ? -1 : 1))[0]

/**
 * The payments that paid the sale; one recorded later in Medusa Admin is refunded there. A till sale has its reader payments and, when a rest
 * above 0 was left to pay, its oldest other payment. The rest is what order.create books as one payment: the tenders the reader did not take, minus
 * `roundingMinor`, the sum of the cash roundings. Without the till's tenders (null), or with an amount that is no safe integer, that payment counts.
 * Any other order has one: its oldest. `reader` has the tender of each card reader row, whatever that row's state, and its payment if that is live.
 */
export function paymentsOfSale<T extends RefundPayment & Dated>(payments: T[],
  sale: { atTill: boolean; roundingMinor: number; tenders: { id: unknown; amountMinor?: unknown }[] | null; reader: { paymentId?: string; tenderId: string }[] }): T[] {
  const byReader = (payment: T) => sale.atTill && sale.reader.some(entry => entry.paymentId === payment.id)
  const amounts = sale.tenders?.filter(tender => !sale.reader.some(entry => entry.tenderId === tender.id)).map(tender => tender.amountMinor)
  const readerOnly = sale.atTill && amounts?.every(Number.isSafeInteger) && amounts.reduce<number>((sum, minor) => sum + Number(minor), 0) - sale.roundingMinor <= 0
  const own = readerOnly ? undefined : oldest(payments.filter(payment => !byReader(payment)))
  return payments.filter(payment => payment === own || byReader(payment))
}

/**
 * Whether a shipping method was sold with the order: its first `order_shipping` version is the order's first. An order not made at a till also
 * sold what it had when its payment was made, because a draft order gets its shipping by an edit. The shipping of a return, an exchange or a
 * claim never is, whatever its version.
 */
export const soldWithOrder = (method: Dated, row: { first: number; ofReturn: boolean } | undefined, sale: { atTill: boolean; payment: Dated | null }): boolean =>
  !row?.ofReturn && (row?.first === 1 || (!sale.atTill && sale.payment !== null && time(method) <= time(sale.payment)))
