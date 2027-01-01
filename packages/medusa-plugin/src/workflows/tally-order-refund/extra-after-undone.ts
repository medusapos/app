import type { BigNumberInput } from '@medusajs/framework/types'
import { MathBN } from '@medusajs/framework/utils'
import { minorToMajor } from '../tally-order-create/money'
import { asSoldSplit, type SoldItem } from './as-sold'
import type { RefundOrder, RefundRow } from './execute'

type Row = Pick<RefundRow, 'adjustment_minor' | 'money_started_at' | 'medusa_refunds' | 'medusa_refund_id'>

/** Count only what is unpaid both on the additions that remain and on everything added before any refunds. */
export function unpaidMinor(items: SoldItem[], shipping: string[], captures: string[], refunds: string[], decimals: number) {
  const outstanding = MathBN.sum(...shipping, ...items.map(item => item.raw_total.value))
  const full = MathBN.sum(...shipping, ...items.map(item => {
    const sold = asSoldSplit(item, decimals)
    return sold.grossMajor ?? minorToMajor(sold.netMinor + sold.taxMinor, decimals)
  }))
  const grossOther = MathBN.sum(...captures), netOther = MathBN.sub(grossOther, ...refunds)
  return MathBN.mult(MathBN.max(0, MathBN.min(MathBN.sub(outstanding, netOther), MathBN.sub(full, grossOther))), 10 ** decimals)
}

/** What is still due from undone refunds. Goodwill cannot repay money undone later, even at the same instant. */
function unrepaidMinor(rows: Row[]): number {
  return rows.flatMap(row => [
    { at: row.money_started_at?.getTime() ?? Infinity, repaid: Math.max(0, Number(row.adjustment_minor)), undone: 0 },
    ...(row.medusa_refunds ?? []).filter(part => part.failedAt).map(part => ({ at: Date.parse(part.failedAt!), repaid: 0, undone: part.totalMinor })),
  ]).sort((a, b) => a.at - b.at || a.undone - b.undone)
    .reduce((due, { repaid, undone }) => Math.max(0, due - repaid) + undone, 0)
}

/** Limit only the amount besides returned goods and the sale's own shipping. */
export function extraAfterUndone({ rows, extraMinor, owedMinor, pendingMinor, unbookedMajor, unpaidMinor, adminRepaid, decimals }: {
  rows: Row[]; extraMinor: number
  /** Money of earlier refunds that isn't given back yet, and money given back that isn't in the order's balance yet. */
  pendingMinor: number; unbookedMajor: BigNumberInput
  decimals: number
} & NonNullable<RefundOrder['addedLaterBalance']>): string | null {
  if (extraMinor <= 0 || MathBN.lt(unpaidMinor, 0.5)) return null
  const unrepaid = unrepaidMinor(rows)
  if (unrepaid < 0.5) return null
  const undone = rows.flatMap(row => row.medusa_refunds ?? []).filter(part => part.failedAt)
  const first = Math.min(...undone.map(part => Date.parse(part.failedAt!)))
  const till = new Set(rows.flatMap(row => [row.medusa_refund_id, ...(row.medusa_refunds ?? []).map(part => part.refundId)]))
  const repaid = MathBN.sum(...adminRepaid.filter(refund => !till.has(refund.id) && new Date(refund.created_at).getTime() > first)
    .map(refund => refund.amountMinor))
  const leftMinor = MathBN.sub(MathBN.mult(owedMinor, -1), pendingMinor, MathBN.mult(unbookedMajor, 10 ** decimals))
  // Where the two amounts differ, the till pays up to the larger. Both can be too low: see the accepted limits in ADR 0026.
  const limit = MathBN.max(0, leftMinor, MathBN.sub(unrepaid, repaid, unpaidMinor))
  if (MathBN.lte(MathBN.sub(extraMinor, limit), 0.5)) return null
  const limitMinor = Number(limit.toFixed(0))
  const openMinor = Number(MathBN.max(0, MathBN.sub(unrepaid, repaid)).toFixed(0))
  const unpaid = "Something added to this order in Medusa Admin isn't paid yet. "
  if (limitMinor === 0) {
    if (openMinor === 0) return unpaid + "By the till's count the undone card refund has already been paid back, or a refund of it is still waiting. Check the order's refunds in Medusa Admin and at the till before anything is collected or paid."
    const open = minorToMajor(openMinor, decimals)
    return unpaid + `Collect that first. By the till's count ${open} of the undone card refund is still open, and the till can pay it back then. If the customer doesn't have to pay for what was added, a manager can refund up to ${open} in Medusa Admin instead, once: open the order and choose Refund in the payment's own menu.`
  }
  const atMost = unpaid + `Until it is, the till can pay back at most ${minorToMajor(limitMinor, decimals)} besides returned goods and the sale's own shipping.`
  if (openMinor <= limitMinor) return atMost
  const other = minorToMajor(openMinor - limitMinor, decimals)
  return atMost + ` Pay that back at the till first. By the till's count another ${other} of the undone card refund is still open after that. If the customer doesn't have to pay for what was added, a manager can then refund the ${other} in Medusa Admin, once: open the order and choose Refund in the payment's own menu.`
}
