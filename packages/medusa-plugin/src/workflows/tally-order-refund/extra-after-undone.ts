import type { BigNumberInput } from '@medusajs/framework/types'
import { MathBN } from '@medusajs/framework/utils'
import { minorToMajor } from '../tally-order-create/money'
import type { RefundRow } from './execute'

type Row = Pick<RefundRow, 'lines' | 'total_minor' | 'money_started_at' | 'medusa_refunds'>

/** What a refund's returned goods are worth. */
const goodsMinor = (row: Row) => (row.lines ?? []).reduce((sum, line) => sum + line.netMinor + line.taxMinor, 0)
/** What a refund paid besides its returned goods. Below zero with a deduction: the order still owes the customer that much. */
const extraMinorOf = (row: Row) => Number(row.total_minor) - goodsMinor(row)

/** What the order should owe the customer when nothing was added later, below zero when the customer owes: the sale's card money never
 * captured, then every refund and every undoing in the order they happened (at the same instant the refund first, one not started last). */
function expectedMinor(rows: Row[], uncapturedMinor: number): number {
  return rows.flatMap(row => [
    { at: row.money_started_at?.getTime() ?? Infinity, goods: goodsMinor(row), extra: extraMinorOf(row), undone: 0 },
    ...(row.medusa_refunds ?? []).filter(part => part.failedAt).map(part => ({ at: Date.parse(part.failedAt!), goods: 0, extra: 0, undone: part.totalMinor })),
  ]).sort((a, b) => a.at - b.at || a.undone - b.undone)
    // Returned goods first pay off what the customer owes. An extra amount lowers what the order owes them, and never makes them owe.
    // A deduction raises what the order owes them, after paying off what they owe.
    .reduce((owed, { goods, extra, undone }) => (owed >= extra ? owed - extra : Math.min(0, owed + goods)) + undone, -uncapturedMinor)
}

/** Why an extra amount (money besides returned goods) is refused on a till sale with an undone refund and something added later, or
 * null when it may be paid. An undone refund leaves its money owed to the customer. What was added later takes its own price off that
 * until it is paid, so while it isn't, an extra amount stays within what the order still owes the customer. */
export function extraAfterUndone({ rows, extraMinor, owedMinor, pendingMinor, unbookedMajor, uncapturedMinor, decimals }: {
  rows: Row[]; extraMinor: number
  /** What the customer owes on the order, below zero when the order owes the customer. */
  owedMinor: BigNumberInput
  /** Money of earlier refunds that isn't given back yet, and money given back that isn't in the order's balance yet. */
  pendingMinor: number; unbookedMajor: BigNumberInput
  uncapturedMinor: number; decimals: number
}): string | null {
  const undone = rows.flatMap(row => row.medusa_refunds ?? []).filter(part => part.failedAt)
  if (extraMinor <= 0 || !undone.length) return null
  const first = Math.min(...undone.map(part => Date.parse(part.failedAt!)))
  // Only an extra amount gives undone money back: returned goods are paid for by their own return, and a deduction takes nothing off it.
  // A refund that hasn't started will.
  const repaidMinor = rows.filter(row => !row.money_started_at || row.money_started_at.getTime() > first).reduce((sum, row) =>
    sum + Math.max(0, extraMinorOf(row)), 0)
  const unrepaidMinor = Math.max(0, undone.reduce((sum, part) => sum + part.totalMinor, 0) - repaidMinor)
  const leftMinor = MathBN.sub(MathBN.mult(owedMinor, -1), pendingMinor, MathBN.mult(unbookedMajor, 10 ** decimals))
  // No undone money left, or the order owes what it should without the addition: nothing added later is unpaid.
  if (unrepaidMinor < 0.5 || MathBN.lt(MathBN.sub(expectedMinor(rows, uncapturedMinor), leftMinor), 0.5)) return null
  const limit = MathBN.max(0, leftMinor)
  if (MathBN.lte(MathBN.sub(extraMinor, limit), 0.5)) return null
  const limitMinor = Number(limit.toFixed(0))
  return "Something added to this order in Medusa Admin isn't paid yet. " + (limitMinor === 0 ? 'Settle that in Medusa Admin first, then refund an extra amount here.'
    : `Until that is settled there, this order can pay back at most ${minorToMajor(limitMinor, decimals)} besides returned goods.`)
}
