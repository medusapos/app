import { describe, expect, it } from 'vitest';
import { createOrderBuilder } from '@tallyui/pos';
import { isOpenOrderStale, markUnfinished, openOrderAge, openOrderItems, openOrderState, otherCashiersSales } from '../lib/open-order-row';

it('marks only matching unfinished drafts and preserves sale order', () => {
  const sales = ['ordinary', 'restarted', 'other'].map(id => ({
    id, itemCount: 1, totalMinor: 1000, paidMinor: 0, balanceDueMinor: 1000, current: false,
  }));
  const marked = markUnfinished(sales, [
    { id: 'restarted', unfinished: { sessionId: 'previous', at: '2026-01-01T10:00:00Z' } }, { id: 'ordinary' },
  ]);
  expect(marked).toStrictEqual([sales[0], { ...sales[1], unfinished: true }, sales[2]]);
  for (const index of [0, 2]) {
    expect(marked[index]).toBe(sales[index]);
    expect(marked[index]).not.toHaveProperty('unfinished');
  }
});

it("keeps only other cashiers' parked sales, in openSales' order, never the sale on the till", () => {
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
  builder.addLine({ productId: 'shirt', name: 'Shirt', unitPrice: { amount: 1000, currency: 'EUR' } });
  const order = builder.getSnapshot();
  const draft = (id: string, parkedBy?: string) => ({ id, parkedBy, source: 'local' as const, itemCount: 1, totalMinor: 1000, parkedAt: '2026-01-01T10:00:00Z' });
  const unfinished = { sessionId: 'previous', at: '2026-01-01T10:00:00Z' };
  const parked = [{ ...draft('o-10', 'eve@store.test'), unfinished }, draft('o-9', 'ben@store.test'), draft('o-1', 'me@store.test'),
    draft('o-2'), draft(order.id, 'ben@store.test')];
  const others = otherCashiersSales(order, parked, 'me@store.test', { 'ben@store.test': 'Ben Baker' });
  expect(others.map(({ id, cashierName, unfinished: mark }) => [id, cashierName, mark])).toEqual([
    ['o-9', 'Ben Baker', undefined], ['o-10', 'eve@store.test', true],
  ]);
});

describe('openOrderItems', () => {
  const shirt = { name: 'Shirt', quantity: 1 };
  const hats = { name: 'Hat', quantity: 2 };
  const tea = { name: 'Tea', quantity: 0.5 };

  it('counts entries for the prefix and shows only quantities other than one', () => {
    expect(openOrderItems({ lines: [shirt], itemCount: 1 })).toBe('Shirt');
    expect(openOrderItems({ lines: [shirt, hats], itemCount: 3 })).toBe('Shirt, Hat ×2');
    expect(openOrderItems({ lines: [shirt, hats, tea], itemCount: 3.5 })).toBe('3 items · Shirt, Hat ×2, Tea ×0.5');
  });

  it.each([{ lines: undefined }, { lines: [] }])('uses the first item and count for %j', ({ lines }) => {
    expect(openOrderItems({ lines, itemCount: 1, firstItem: 'Shirt' })).toBe('Shirt');
    expect(openOrderItems({ lines, itemCount: 3, firstItem: 'Shirt' })).toBe('3 items · Shirt');
  });
});

describe('isOpenOrderStale', () => {
  const nowMs = Date.parse('2026-01-01T12:00:00Z');
  it.each([
    ['2026-01-01T11:01:00Z', false], ['2026-01-01T11:00:00Z', true],
    [undefined, false], ['invalid', false],
  ] as const)('for start %s returns %s', (since, expected) => {
    expect(isOpenOrderStale(since, nowMs)).toBe(expected);
  });
});

describe('openOrderAge', () => {
  const parkedAt = '2026-01-01T00:00:00Z';
  const start = Date.parse(parkedAt);

  it('distinguishes a sale without a park time from an unparseable time', () => {
    expect(openOrderAge(undefined, start)).toBe('now');
    expect(openOrderAge('invalid', start)).toBeUndefined();
  });

  it.each([
    [30, 'now'], [-60, 'now'], [60, '1 min'], [59 * 60 + 59, '59 min'],
    [3600, '1 h'], [23 * 3600 + 59 * 60, '23 h'], [24 * 3600, '1 d'], [50 * 3600, '2 d'],
  ] as const)('at %i elapsed seconds shows %s', (seconds, expected) => {
    expect(openOrderAge(parkedAt, start + seconds * 1000)).toBe(expected);
  });
});

describe('openOrderState', () => {
  it.each([
    [false, false, 500, 'Unfinished'], [false, false, 0, 'Unfinished'],
    [false, true, 500, 'On the till'], [true, false, 500, 'Paid · awaiting store'],
  ] as const)('unfinished with awaitingStore=%s, current=%s and paid=%i shows %s', (awaitingStore, current, paidMinor, expected) => {
    expect(openOrderState({ unfinished: true, awaitingStore, current, paidMinor, balanceDueMinor: 1000 })).toBe(expected);
  });

  it.each([
    [true, true, 1000, 0, 'Paid · awaiting store'],
    [true, false, 500, 1000, 'Paid · awaiting store'],
    [false, true, 1000, 0, 'On the till'],
  ] as const)('awaitingStore=%s, current=%s, paid=%i and due=%i shows %s', (awaitingStore, current, paidMinor, balanceDueMinor, expected) => {
    expect(openOrderState({ awaitingStore, current, paidMinor, balanceDueMinor })).toBe(expected);
  });

  it.each([
    [false, 0, 'Parked'], [false, 500, 'Partly paid'],
    [true, 0, 'On the till'], [true, 500, 'On the till'],
  ] as const)('current=%s and paid=%i shows %s', (current, paidMinor, expected) => {
    expect(openOrderState({ current, paidMinor, balanceDueMinor: 1000 })).toBe(expected);
  });
});
