import type { Knex } from '@medusajs/framework/mikro-orm/knex'
import type { BigNumberInput } from '@medusajs/framework/types'
import { MathBN } from '@medusajs/framework/utils'
import { unbookedRefunds } from './credit-line-trace'
import type { RefundRow } from './execute'

type Refund = Pick<RefundRow, 'status' | 'total_minor' | 'adjustment_minor' | 'shipping_minor' | 'cash_rounding_minor'> & {
  stripe_mismatch_at: Date | null; medusa_refunds: { failedAt?: string }[]; refunds: { failedAt?: string }[]
  lines: { orderLineId: string; quantity: number }[]
}
type Version = { id: string; version: number; quantity: string; unit_price: string; back: string }
type Rows = {
  versions: Version[]
  refunds: Refund[]; credit: boolean; failed: boolean; unbooked: BigNumberInput
}

export async function roundingRows(db: Knex, order_id: string, reader: boolean): Promise<Rows> {
  const versions = await db('order_item as i').join('order_line_item as l', 'l.id', 'i.item_id')
    .where({ 'i.order_id': order_id }).whereNull('i.deleted_at')
    .whereRaw("coalesce(i.metadata, l.metadata)->>'tally_fee_uuid' is null")
    .orderBy('i.version').select('i.item_id as id', 'i.version', 'i.quantity', db.raw('coalesce(i.unit_price, l.unit_price) as unit_price'),
      db.raw('i.return_requested_quantity + i.return_received_quantity + i.return_dismissed_quantity as back'))
  return { versions, refunds: await db('tally_refund').where({ order_id }).whereNull('deleted_at')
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

/** What the till's units were worth when they came back, or null when the order's versions don't say so for certain. `worth` is a unit's gross at a price. */
function worthBack(rows: Version[], last: number, returned: number, till: BigNumberInput, outside: BigNumberInput, worth: (price: BigNumberInput) => BigNumberInput) {
  // A product added after the sale has its first row later than version 1.
  if (rows.some((row, index) => row.version !== last - rows.length + 1 + index)) return null
  const rises = rows.slice(1).map((row, index) => ({ price: row.unit_price, units: MathBN.sub(row.back, rows[index].back) })).filter(rise => !MathBN.eq(rise.units, 0))
  if (rises.some(rise => MathBN.lt(rise.units, 0)) || !MathBN.eq(MathBN.sum(...rises.map(rise => rise.units)), returned)) return null
  if (MathBN.eq(outside, 0)) return MathBN.sum(...rises.map(rise => MathBN.mult(rise.units, worth(rise.price))))
  // The versions don't say which units the till took back, so with some of both they must all have had one price.
  return MathBN.eq(till, 0) || rises.every(rise => MathBN.eq(rise.price, rises[0].price)) ? MathBN.mult(till, worth(rises[0].price)) : null
}

/** Compare the goods sold, added and returned at their exact prices, only when the sale and its refunds are accounted for. `today` counts every product at today's price. */
export function roundingOnly(sale: Sale, today = false): ReturnType<typeof MathBN.add> | null {
  const { versions, items, lines, shipping, payments, refunds } = sale
  if (!sale.tillId || !sale.firstItems.length || sale.credit || sale.failed || sale.uncapturedMinor !== 0 ||
    !MathBN.eq(sale.unbooked, 0) || sale.cashRoundings.some(entry => entry.minor !== 0) ||
    items.some(item => item.discount || item.requested !== 0) || shipping.some(method => method.ofReturn)) return null
  if (payments.some(part => !sale.salePayments.some(own => own.id === part.id) || !MathBN.eq(part.amount, MathBN.sum(...part.captures)))) return null
  if (refunds.some(row => row.status !== 'applied' || row.stripe_mismatch_at || !MathBN.eq(row.cash_rounding_minor, 0) ||
    [...row.medusa_refunds, ...row.refunds].some(entry => entry.failedAt != null))) return null
  const scale = 10 ** sale.decimals
  if (!MathBN.eq(MathBN.mult(MathBN.sum(...payments.flatMap(part => part.refunds)), scale), MathBN.sum(...refunds.map(row => row.total_minor)))) return null
  if (versions.some(row => row.version === 1 && !lines.some(line => line.id === row.id))) return null
  let original = MathBN.sum(...items.map(item => item.fee ?? 0), ...shipping.filter(method => method.first === 1).map(method => method.total))
  let added = MathBN.sum(...shipping.filter(method => method.first > 1).map(method => method.total))
  const returned = refunds.flatMap(row => row.lines)
  // Every product of the sale costs today what it was sold for; products added later don't matter here.
  const asSold = versions.every(row => row.version !== 1 || items.some(item => item.id === row.id && item.price != null && MathBN.eq(item.price, row.unit_price)))
  for (const line of lines) {
    const price = items.find(item => item.id === line.id)?.price
    const rows = versions.filter(row => row.id === line.id), before = rows.find(row => row.version === 1)
    if (price == null || line.grossMajor == null || (before && MathBN.lt(line.quantity, before.quantity))) return null
    const units = MathBN.sum(...returned.filter(entry => entry.orderLineId === line.id).map(entry => entry.quantity))
    const outside = MathBN.sub(line.returnedQuantity, units)
    if (MathBN.lt(outside, 0)) return null
    const unit = MathBN.div(line.grossMajor, line.quantity), changed = !today && rows.some(row => !MathBN.eq(row.unit_price, price))
    const scaled = changed && !MathBN.eq(price, 0)
    const worth = (at: BigNumberInput) => scaled ? MathBN.div(MathBN.mult(line.grossMajor!, at), MathBN.mult(line.quantity, price)) : unit
    const back = !changed ? MathBN.mult(unit, units)
      : scaled ? worthBack(rows, Math.max(...versions.map(row => row.version)), line.returnedQuantity, units, outside, worth) : null
    // Counted two ways, the products' rounding would stay in the figure, so the whole order is counted again at today's prices.
    if (back == null) return asSold ? roundingOnly(sale, true) : null
    const sold = MathBN.mult(worth(before?.unit_price ?? price), before?.quantity ?? 0)
    original = MathBN.add(original, sold)
    added = MathBN.add(added, MathBN.mult(unit, MathBN.sub(line.quantity, units, outside)), back, MathBN.mult(sold, -1))
  }
  if (MathBN.gt(MathBN.abs(MathBN.mult(MathBN.sub(original, ...payments.map(part => part.amount)), scale)), 0.5)) return null
  const figure = MathBN.add(MathBN.mult(added, scale), ...refunds.flatMap(row => [row.adjustment_minor, row.shipping_minor]))
  return MathBN.gt(figure, -1.5) ? figure : null
}
