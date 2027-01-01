import type { Knex } from '@medusajs/framework/mikro-orm/knex'
import type { BigNumberInput } from '@medusajs/framework/types'
import { MathBN } from '@medusajs/framework/utils'
import { unbookedRefunds } from './credit-line-trace'
import type { RefundRow } from './execute'

type Refund = Pick<RefundRow, 'status' | 'total_minor' | 'adjustment_minor' | 'shipping_minor' | 'cash_rounding_minor'> & {
  stripe_mismatch_at: Date | null; medusa_refunds: { failedAt?: string }[]; refunds: { failedAt?: string }[]
  lines: { orderLineId: string; quantity: number }[]
}
type Rows = {
  sold: { id: string; quantity: string; unit_price: string }[]
  refunds: Refund[]; credit: boolean; failed: boolean; unbooked: BigNumberInput
}

export async function roundingRows(db: Knex, order_id: string, reader: boolean): Promise<Rows> {
  const sold = await db('order_item as i').join('order_line_item as l', 'l.id', 'i.item_id')
    .where({ 'i.order_id': order_id, 'i.version': 1 }).whereNull('i.deleted_at')
    .whereRaw("coalesce(i.metadata, l.metadata)->>'tally_fee_uuid' is null")
    .select('i.item_id as id', 'i.quantity', db.raw('coalesce(i.unit_price, l.unit_price) as unit_price'))
  return { sold, refunds: await db('tally_refund').where({ order_id }).whereNull('deleted_at')
    .select('status', 'lines', 'total_minor', 'adjustment_minor', 'shipping_minor', 'cash_rounding_minor', 'stripe_mismatch_at', 'medusa_refunds', 'refunds'),
    credit: !!await db('order_credit_line').where({ order_id }).first('id'),
    failed: reader && !!await db('tally_terminal_payment').where({ order_id, capture_state: 'failed' }).first('id'),
    unbooked: await unbookedRefunds(db, order_id) }
}

type Sale = Rows & {
  decimals: number; tillId?: string; firstItems: { item_id: string; version: number }[]
  items: { id: string; price?: string; requested: number; discount: boolean; fee?: string }[]
  lines: { id: string; quantity: number; returnedQuantity: number; grossMajor?: string }[]
  shipping: { total: string; first: number; ofReturn: boolean }[]
  cashRoundings: { minor: number }[]; uncapturedMinor: number; salePayments: { id: string }[]
  payments: { id: string; amount: string; captures: string[]; refunds: string[] }[]
}

/** Compare goods at their sold prices only when the sale and its refunds are accounted for. */
export function roundingOnly(sale: Sale) {
  const { sold, items, lines, shipping, payments, refunds } = sale
  if (!sale.tillId || !sale.firstItems.length || sale.credit || sale.failed || sale.uncapturedMinor !== 0 ||
    !MathBN.eq(sale.unbooked, 0) || sale.cashRoundings.some(entry => entry.minor !== 0) ||
    items.some(item => item.discount || item.requested !== 0) || shipping.some(method => method.ofReturn)) return null
  if (payments.some(part => !sale.salePayments.some(own => own.id === part.id) || !MathBN.eq(part.amount, MathBN.sum(...part.captures)))) return null
  if (refunds.some(row => row.status !== 'applied' || row.stripe_mismatch_at || !MathBN.eq(row.cash_rounding_minor, 0) ||
    [...row.medusa_refunds, ...row.refunds].some(entry => entry.failedAt != null))) return null
  const scale = 10 ** sale.decimals
  if (!MathBN.eq(MathBN.mult(MathBN.sum(...payments.flatMap(part => part.refunds)), scale), MathBN.sum(...refunds.map(row => row.total_minor)))) return null
  if (sold.some(row => !lines.some(line => line.id === row.id))) return null
  let original = MathBN.sum(...items.map(item => item.fee ?? 0), ...shipping.filter(method => method.first === 1).map(method => method.total))
  let added = MathBN.sum(...shipping.filter(method => method.first > 1).map(method => method.total))
  const returned = refunds.flatMap(row => row.lines)
  for (const line of lines) {
    const price = items.find(item => item.id === line.id)?.price
    const before = sold.find(row => row.id === line.id)
    if (price == null || line.grossMajor == null || (before && (!MathBN.eq(price, before.unit_price) || MathBN.lt(line.quantity, before.quantity)))) return null
    const units = MathBN.sum(...returned.filter(entry => entry.orderLineId === line.id).map(entry => entry.quantity))
    const outside = MathBN.sub(line.returnedQuantity, units)
    if (MathBN.lt(outside, 0)) return null
    const unit = MathBN.div(line.grossMajor, line.quantity)
    original = MathBN.add(original, MathBN.mult(unit, before?.quantity ?? 0))
    added = MathBN.add(added, MathBN.mult(unit, MathBN.sub(line.quantity, before?.quantity ?? 0, outside)))
  }
  if (MathBN.gt(MathBN.abs(MathBN.mult(MathBN.sub(original, ...payments.map(part => part.amount)), scale)), 0.5)) return null
  const figure = MathBN.add(MathBN.mult(added, scale), ...refunds.flatMap(row => [row.adjustment_minor, row.shipping_minor]))
  return MathBN.gt(figure, -1.5) ? figure : null
}
