import type { Knex } from '@medusajs/framework/mikro-orm/knex'
import { minorToMajor } from '../tally-order-create/money'
import type { RefundOrder, RefundRow } from './execute'
import { medusaSumMinor, shareMinor, takeOffLines, type PricedLine, type PriceRefundInput, type RefundableLine, type RefundPrice } from './price'

/** What stays open on an order part-paid with store credit once a refund is made. */
export interface OpenFigures { openStoreCreditMinor: number; openPaymentMinor: number }

/** Set only on an order not made at a till that was part-paid with store credit. */
export interface OrderStoreCredit { soldMinor: number; givenBackMinor: number
  /** Units per line on a return that is not received yet. */
  requested: Record<string, number> }

export type StoreCreditInput = OrderStoreCredit & {
  /** Deductions of earlier refunds. */
  deductedMinor: number
  /** Some units are only requested for return in Medusa Admin. */
  requestedInAdmin: boolean
}

export async function orderStoreCredit(db: Knex, orderId: string, decimals: number,
  items: ({ id: string; detail?: { return_requested_quantity?: unknown } | null } | null)[]): Promise<OrderStoreCredit | undefined> {
  const { rows: [row] } = await db.raw(`select coalesce(sum(a.value) filter (where c.version = 1), 0)::text as sold,
      coalesce(sum(-a.value) filter (where c.version = o.version and a.value < 0 and c.metadata->>'created_in_version' is not null), 0)::text as back
    from order_credit_line c join "order" o on o.id = c.order_id cross join lateral (select (c.raw_amount->>'value')::numeric as value) a
    where c.order_id = ? and c.deleted_at is null`, [orderId])
  const soldMinor = medusaSumMinor(decimals, [row.sold])
  return soldMinor > 0 ? { soldMinor, givenBackMinor: medusaSumMinor(decimals, [row.back]),
    requested: Object.fromEntries(items.flatMap(item => item ? [[item.id, Number(item.detail?.return_requested_quantity ?? 0)]] : [])) } : undefined
}

/** ADR 0026, amendment of 2027-01-02: what the store credit and the payment still hold beyond what the customer keeps. */
function openFigures(credit: OrderStoreCredit, lines: RefundableLine[], backOf: (line: RefundableLine) => number,
  money: { cardLeftMinor: number; shippingKeptMinor: number; deductedMinor: number }): OpenFigures & { takesRest: boolean } {
  const kept = lines.map(line => ({ line, back: Math.min(line.quantity, backOf(line)) })).filter(({ line, back }) => back < line.quantity)
  const goodsKeptMinor = kept.reduce((sum, { line, back }) => sum + shareMinor(line.netMinor, line.quantity, back, line.quantity - back)
    + shareMinor(line.taxMinor, line.quantity, back, line.quantity - back), 0)
  const creditMinor = credit.soldMinor - credit.givenBackMinor
  const leftMinor = money.cardLeftMinor + creditMinor - goodsKeptMinor - money.shippingKeptMinor - money.deductedMinor
  const openStoreCreditMinor = Math.max(0, Math.min(creditMinor, leftMinor))
  return { takesRest: kept.length === 0, openStoreCreditMinor, openPaymentMinor: Math.max(0, leftMinor - openStoreCreditMinor) }
}

export const deductedMinor = (adjustments: (string | number)[]): number => adjustments.reduce<number>((sum, minor) => sum + Math.max(0, -Number(minor)), 0)

/** Prices a refund of an order part-paid with store credit, once its quantities are checked. */
export function priceStoreCredit(input: PriceRefundInput, credit: StoreCreditInput, priced: PricedLine[], refunded: Map<string, number>): RefundPrice {
  const { request } = input
  const refuse = (message: string, data: Record<string, unknown>): RefundPrice => ({ ok: false, error: { code: 'order_state', message, data } })
  if (credit.requestedInAdmin) return refuse('Some items of this order are on a return in Medusa Admin that is not received yet. Receive or cancel that return there, then refund here.',
    { reason: 'return_requested' })
  if (input.paidLater) return refuse('Another payment of this order still holds money. Refund that payment in Medusa Admin, then refund here.', { reason: 'other_payment' })

  const moneyLeftMinor = input.refundableMoneyMinor!
  const priceMinor = priced.reduce((sum, line) => sum + line.netMinor + line.taxMinor, 0)
  const shippingLeftMinor = Math.max(0, input.shippingMinor - input.earlier.reduce((sum, row) => sum + row.shippingMinor, 0))
  const shippingMinor = Math.min(request.shippingMinor, shippingLeftMinor)
  const roomMinor = moneyLeftMinor - shippingMinor - request.adjustmentMinor
  const totalMinor = Math.min(priceMinor, roomMinor) + shippingMinor + request.adjustmentMinor
  const now = new Map(request.lines.map(line => [line.orderLineId, line.quantity]))
  const { takesRest, ...open } = openFigures(credit, input.lines,
    line => Math.max(refunded.get(line.id) ?? 0, line.returnedQuantity - (credit.requested[line.id] ?? 0)) + (now.get(line.id) ?? 0),
    { cardLeftMinor: moneyLeftMinor - totalMinor, shippingKeptMinor: shippingLeftMinor - shippingMinor,
      deductedMinor: credit.deductedMinor + deductedMinor([request.adjustmentMinor]) })
  if (!takesRest && (priceMinor > 0 || request.shippingMinor > 0 || request.adjustmentMinor !== 0)) return refuse(
    'This order was partly paid with store credit. The till can refund it once everything left on it comes back. Refund part of it in Medusa Admin.', { state: 'store_credit' })
  if (roomMinor < 0) return refuse('The payment has less money left than the shipping and the extra amount asked. Leave the shipping or the extra amount out, then refund again.',
    { reason: 'not_enough_money_left' })
  if (totalMinor < 0) return refuse('The deduction is more than this refund gives back. Make it smaller, then refund again.', { reason: 'deduction_too_large' })
  if (totalMinor === 0 && (!priced.length || request.adjustmentMinor !== 0)) {
    return { ok: false, error: { code: 'nothing_to_refund', message: 'There is nothing to refund on this order.' } }
  }

  const { openStoreCreditMinor, openPaymentMinor } = request
  if (takesRest && (openStoreCreditMinor === undefined || openPaymentMinor === undefined)) {
    const major = (minor: number) => minorToMajor(minor, input.decimals ?? 2)
    return refuse(`After this refund ${major(open.openStoreCreditMinor)} stays open as store credit${open.openPaymentMinor
      ? ` and ${major(open.openPaymentMinor)} stays open on the payment` : ''}. Settle that in Medusa Admin. This till can't show the amount yet: update the app, then refund again.`,
    { state: 'store_credit_open', ...open })
  }
  const message = request.shippingMinor > shippingLeftMinor ? 'The shipping refunded is more than the order has left to refund.'
    : totalMinor !== request.totalMinor ? "The refund total differs from the store's."
      : (openStoreCreditMinor ?? open.openStoreCreditMinor) !== open.openStoreCreditMinor || (openPaymentMinor ?? open.openPaymentMinor) !== open.openPaymentMinor
        ? "The amount that stays open differs from the store's." : null
  if (message) return { ok: false, error: { code: 'amount_mismatch', message, data: { expectedMinor: request.totalMinor, serverMinor: totalMinor, ...open } } }
  return { ok: true, lines: takeOffLines(priced, Math.max(0, priceMinor - roomMinor), priceMinor), totalMinor, open }
}

/** The store credit that stays open once every refund the till started is paid; `unpaidMinor` is what those still have to pay. */
export function openAfterRefunds(order: RefundOrder, credit: OrderStoreCredit, rows: RefundRow[], unpaidMinor: number): number {
  const taken = (id: string) => rows.flatMap(row => row.lines).reduce((sum, line) => sum + (line.orderLineId === id ? line.quantity : 0), 0)
  return openFigures(credit, order.lines, line => Math.max(taken(line.id), line.returnedQuantity), {
    cardLeftMinor: order.salePayments.reduce((sum, part) => sum + part.capturedMinor - part.refundedMinor, 0) - unpaidMinor,
    shippingKeptMinor: Math.max(0, order.shippingMinor - rows.reduce((sum, row) => sum + Number(row.shipping_minor), 0)),
    deductedMinor: deductedMinor(rows.map(row => row.adjustment_minor)),
  }).openStoreCreditMinor
}
