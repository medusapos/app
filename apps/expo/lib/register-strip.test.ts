import { describe, expect, it } from 'vitest';
import type { DrawerTerms } from '@tallyui/pos';
import { registerStripClosedFigures, registerStripEquation } from './register-strip';

const terms: DrawerTerms = {
  floatMinor: 10000, cashSales: { amountMinor: 4500, count: 3 },
  cashRefunds: { amountMinor: 0, count: 0 }, lateCashRefunds: { amountMinor: 0, count: 0 },
  paidIn: { amountMinor: 0, count: 0 },
  paidOut: { amountMinor: 0, count: 0 }, noSales: 0, otherTenders: {}, sessionSalesMinor: 4500,
  expected: { cash: 14500 },
};

describe('registerStripEquation', () => {
  it('shows the float and cash sales, omitting unused terms', () => {
    expect(registerStripEquation(terms)).toEqual({
      chips: [
        { key: 'float', label: 'Opening float', amountMinor: 10000, op: null },
        { key: 'cash-sales', label: 'Cash sales · 3', amountMinor: 4500, op: '+' },
      ],
      expectedMinor: 14500,
    });
  });

  it('includes refunds, paid in and paid out in equation order with their counts', () => {
    const result = registerStripEquation({ ...terms,
      cashRefunds: { amountMinor: 1250, count: 1 }, lateCashRefunds: { amountMinor: 0, count: 0 },
      paidIn: { amountMinor: 500, count: 1 },
      paidOut: { amountMinor: 200, count: 2 }, expected: { cash: 13550 },
    });
    expect(result.chips).toEqual([
      { key: 'float', label: 'Opening float', amountMinor: 10000, op: null },
      { key: 'cash-sales', label: 'Cash sales · 3', amountMinor: 4500, op: '+' },
      { key: 'cash-refunds', label: 'Cash refunds · 1', amountMinor: 1250, op: '−' },
      { key: 'paid-in', label: 'Paid in · 1', amountMinor: 500, op: '+' },
      { key: 'paid-out', label: 'Paid out · 2', amountMinor: 200, op: '−' },
    ]);
  });

  it('uses expected cash directly even when it differs from the chips, or zero when missing', () => {
    expect(registerStripEquation({ ...terms, expected: { cash: 99999 } }).expectedMinor).toBe(99999);
    expect(registerStripEquation({ ...terms, expected: {} }).expectedMinor).toBe(0);
  });
});

describe('registerStripClosedFigures', () => {
  const count = (cash: number, variance: number) => ({
    expected: { cash: 10000, card: 700 }, counted: { cash, card: 0 }, variance: { cash: variance, card: -700 },
  });
  const uncounted = { expected: { cash: 10000 }, counted: { card: 700 }, variance: { card: 0 } };
  it.each([
    ['exact', { active: false, blind: false, lastClosure: count(10000, 0) }, [10000, 10000, 0]],
    ['short', { active: false, blind: false, lastClosure: count(9500, -500) }, [10000, 9500, -500]],
    ['over', { active: false, blind: false, lastClosure: count(10500, 500) }, [10000, 10500, 500]],
    ['counted as zero', { active: false, blind: false, lastClosure: count(0, -10000) }, [10000, 0, -10000]],
    ['blind', { active: false, blind: true, lastClosure: count(10000, 0) }, null],
    ['no cash count', { active: false, blind: false, lastClosure: uncounted }, null],
    ['no closure', { active: false, blind: false, lastClosure: null }, null],
    ['open or counting', { active: true, blind: false, lastClosure: count(10000, 0) }, null],
  ])('%s', (_, input, figures) => {
    expect(registerStripClosedFigures(input)).toEqual(figures && {
      expectedMinor: figures[0], countedMinor: figures[1], varianceMinor: figures[2],
    });
  });
});
