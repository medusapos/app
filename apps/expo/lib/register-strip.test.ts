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

describe('registerStripEquation with the movements', () => {
  const zero = { amountMinor: 0, count: 0 };
  const row = (id: string, type: 'paid_in' | 'paid_out' | 'void', amountMinor: number, reason = '', more = {}) =>
    ({ id, type, amountMinor, reason, ...more });
  const drawer = (more: Partial<DrawerTerms>): DrawerTerms => {
    const all = { ...terms, ...more };
    return { ...all, expected: { cash: all.floatMinor + all.cashSales.amountMinor - all.cashRefunds.amountMinor
      - all.lateCashRefunds.amountMinor + all.paidIn.amountMinor - all.paidOut.amountMinor } };
  };
  /** The chips after the float and cash sales, once every chip by its sign is proven to add up to Expected. */
  const chipsOf = (...input: Parameters<typeof registerStripEquation>) => {
    const { chips, expectedMinor } = registerStripEquation(...input);
    expect(chips.reduce((sum, { op, amountMinor }) => op === '−' ? sum - amountMinor : sum + amountMinor, 0)).toBe(expectedMinor);
    expect(chips.slice(0, 2).map(({ key }) => key)).toEqual(['float', 'cash-sales']);
    return chips.slice(2).map(({ key, op, label, amountMinor }) => [key, op, label, amountMinor]);
  };
  const [bank, coins] = [row('a', 'paid_in', 500, ' Change from the bank '), row('b', 'paid_in', 300, 'Coins')];
  const window = row('c', 'paid_out', 200, 'Window cleaner');
  const twoAndOne = { paidIn: { amountMinor: 800, count: 2 }, paidOut: { amountMinor: 200, count: 1 } };
  const named = [['paid-in-0', '+', 'Paid in · Change from the bank', 500], ['paid-in-1', '+', 'Paid in · Coins', 300],
    ['paid-out', '−', 'Paid out · Window cleaner', 200]];

  it('names a single pay-in', () => {
    expect(chipsOf(drawer({ paidIn: { amountMinor: 500, count: 1 } }), [bank]))
      .toEqual([['paid-in', '+', 'Paid in · Change from the bank', 500]]);
  });

  it('names two pay-ins with their own amounts, and one pay-out', () => {
    expect(chipsOf(drawer(twoAndOne), [bank, window, coins])).toEqual(named);
  });

  it('folds three pay-ins and two pay-outs', () => {
    // One of the pay-outs is 0, so the other alone has the terms' amount: the count still folds them.
    expect(chipsOf(drawer({ paidIn: { amountMinor: 900, count: 3 }, paidOut: { amountMinor: 200, count: 2 } }),
      [bank, coins, row('d', 'paid_in', 100, 'Found'), window, row('e', 'paid_out', 0, 'Milk')]))
      .toEqual([['paid-in', '+', 'Paid in · 3', 900], ['paid-out', '−', 'Paid out · 2', 200]]);
  });

  it('leaves out movements voided by voided_by or by a void row', () => {
    expect(chipsOf(drawer(twoAndOne), [bank, row('d', 'paid_in', 400, 'Wrong in', { voided_by: 'x' }), coins, window,
      row('e', 'paid_out', 200, 'Wrong out'), row('v', 'void', 200, 'Voided', { voids: 'e' })])).toEqual(named);
  });

  it.each([
    ['no movements', []],
    ['other amounts', [row('a', 'paid_in', 499, 'Bank'), row('c', 'paid_out', 201, 'Window cleaner')]],
    ['another number of pay-ins', [row('a', 'paid_in', 250, 'Bank'), row('b', 'paid_in', 250, 'Coins')]],
  ])('keeps the counts when the movements do not agree: %s', (_, movements) => {
    const input = drawer({ paidIn: { amountMinor: 500, count: 1 }, paidOut: { amountMinor: 200, count: 1 } });
    const folded = [['paid-in', '+', 'Paid in · 1', 500], ['paid-out', '−', 'Paid out · 1', 200]];
    expect(chipsOf(input, movements)).toEqual(folded);
    expect(chipsOf(input)).toEqual(folded);
  });

  it('shows late refunds on their own', () => {
    expect(chipsOf(drawer({ lateCashRefunds: { amountMinor: 700, count: 2 } }), []))
      .toEqual([['late-refunds', '−', 'Late refunds · 2', 700]]);
  });

  it('shows every term in order', () => {
    expect(chipsOf(drawer({ ...twoAndOne, cashRefunds: { amountMinor: 1250, count: 1 },
      lateCashRefunds: { amountMinor: 700, count: 1 } }), [bank, coins, window])).toEqual([
      ['cash-refunds', '−', 'Cash refunds · 1', 1250], ['late-refunds', '−', 'Late refunds · 1', 700], ...named]);
  });

  it.each(['', '   '])('drops the separator for the reason "%s"', (reason) => {
    expect(chipsOf(drawer({ paidIn: { amountMinor: 500, count: 1 }, paidOut: { amountMinor: 200, count: 1 } }),
      [row('a', 'paid_in', 500, reason), row('c', 'paid_out', 200, reason)]))
      .toEqual([['paid-in', '+', 'Paid in', 500], ['paid-out', '−', 'Paid out', 200]]);
    expect(chipsOf(drawer({ paidIn: zero }), [])).toEqual([]);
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
