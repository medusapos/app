import type { CashMovement, Closure, DrawerTerms } from '@tallyui/pos';

export type StripChip = {
  key: 'float' | 'cash-sales' | 'cash-refunds' | 'late-refunds' | 'paid-in' | 'paid-in-0' | 'paid-in-1' | 'paid-out';
  label: string; amountMinor: number; op: '+' | '−' | null;
};

type StripMovement = Pick<CashMovement, 'id' | 'type' | 'amountMinor' | 'reason' | 'voids' | 'voided_by'>;

const withReason = (name: string, { reason }: StripMovement) => [name, reason.trim()].filter(Boolean).join(' · ');

/** As v2's till-strip.tsx, one or two pay-ins and a single pay-out show their reason; more fold into a count.
 *  The figures are the terms': movements that don't agree with them name nothing. */
export function registerStripEquation(terms: DrawerTerms, movements: readonly StripMovement[] = []): {
  chips: StripChip[]; expectedMinor: number;
} {
  const standing = (type: 'paid_in' | 'paid_out') => movements.filter((row) =>
    row.type === type && !row.voided_by && !movements.some((entry) => entry.voids === row.id));
  const payIns = standing('paid_in');
  const namesPayIns = payIns.length <= 2 && payIns.length === terms.paidIn.count
    && payIns.reduce((sum, row) => sum + row.amountMinor, 0) === terms.paidIn.amountMinor;
  const payOuts = standing('paid_out').filter((row) => row.amountMinor === terms.paidOut.amountMinor);
  const chips: StripChip[] = [
    { key: 'float', label: 'Opening float', amountMinor: terms.floatMinor, op: null },
    { key: 'cash-sales', label: `Cash sales · ${terms.cashSales.count}`, amountMinor: terms.cashSales.amountMinor, op: '+' },
  ];
  if (terms.cashRefunds.count > 0) chips.push({
    key: 'cash-refunds', label: `Cash refunds · ${terms.cashRefunds.count}`, amountMinor: terms.cashRefunds.amountMinor, op: '−',
  });
  // Cash handed back for an earlier session's refund: expected.cash is less by it, so the chips must show it.
  if (terms.lateCashRefunds.count > 0) chips.push({
    key: 'late-refunds', label: `Late refunds · ${terms.lateCashRefunds.count}`,
    amountMinor: terms.lateCashRefunds.amountMinor, op: '−',
  });
  if (namesPayIns) payIns.forEach((row, index) => chips.push({
    key: payIns.length === 1 ? 'paid-in' : index === 0 ? 'paid-in-0' : 'paid-in-1',
    label: withReason('Paid in', row), amountMinor: row.amountMinor, op: '+',
  }));
  else if (terms.paidIn.count > 0) chips.push({
    key: 'paid-in', label: `Paid in · ${terms.paidIn.count}`, amountMinor: terms.paidIn.amountMinor, op: '+',
  });
  if (terms.paidOut.count > 0) chips.push({
    key: 'paid-out', label: terms.paidOut.count === 1 && payOuts.length === 1
      ? withReason('Paid out', payOuts[0]!) : `Paid out · ${terms.paidOut.count}`, amountMinor: terms.paidOut.amountMinor, op: '−',
  });
  return { chips, expectedMinor: terms.expected.cash ?? 0 };
}

/** The drawer count a closed register's strip shows, cash only as in v2's till-strip.tsx; null where it shows none. */
export function registerStripClosedFigures({ active, blind, lastClosure }: {
  active: boolean; blind?: boolean; lastClosure?: Pick<Closure, 'expected' | 'counted' | 'variance'> | null;
}): { expectedMinor: number; countedMinor: number; varianceMinor: number } | null {
  const countedMinor = lastClosure?.counted.cash;
  if (active || blind === true || !lastClosure || countedMinor == null) return null;
  return { expectedMinor: lastClosure.expected.cash ?? 0, countedMinor, varianceMinor: lastClosure.variance.cash ?? 0 };
}
