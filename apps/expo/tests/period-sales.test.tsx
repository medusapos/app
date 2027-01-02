// @vitest-environment jsdom
// The stored sales Reports and the user sheet count: the hook with the till's real order store, or with both reads held by the test.
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { Subject } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SalesFilters } from '@tallyui/components';
import { createOrderBuilder, finalizeOrder, watchFresh, type PosOrder } from '@tallyui/pos';
import { closeOrderStores, openOrderStore } from '../lib/order-store';
import { usePeriodSales } from '../lib/period-sales';
import { salesRoomFigures } from '../lib/reports';

vi.mock('@tallyui/pos', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tallyui/pos')>();
  return { ...actual, watchFresh: vi.fn(actual.watchFresh) };
});
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));

const at = (day: number, hour = 12, year = 2027) => new Date(year, 0, day, hour).toISOString();
function sale(id: string, createdAt: string, more: Partial<PosOrder> = {}): PosOrder {
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
  builder.addLine({ productId: 'shirt', name: 'Shirt', unitPrice: { amount: 1000, currency: 'EUR' } });
  builder.addPayment({ method: 'cash', amountMinor: 1000 });
  return { ...finalizeOrder(builder.getSnapshot()), id, createdAt, syncStatus: 'applied', ...more };
}
const ids = (sales: readonly PosOrder[]) => sales.map(({ id }) => id).sort();
const count = (sales: readonly PosOrder[], from: string, to = from) => salesRoomFigures(sales, { preset: 'custom', range: { from, to },
  compare: 'previous', status: 'all', cashierId: null, registerId: null } satisfies SalesFilters, 'EUR').figures.totals.orderCount;

describe('with the till\'s own store', () => {
  let n = 0;
  let orders: Awaited<ReturnType<typeof openOrderStore>>['orders'];
  beforeEach(async () => { ({ orders } = await openOrderStore(`https://period-sales-${++n}.test`)); });
  afterEach(async () => { cleanup(); await closeOrderStores(); });
  async function read(from: string, local: PosOrder[]) {
    // `mark` is in every period here, so its arrival shows both reads have answered.
    for (const order of [...local, sale('mark', at(9))]) await orders.insert(order);
    const seen: PosOrder[][] = [];
    const view = renderHook(() => { const sales = usePeriodSales(orders, from); seen.push(sales); return sales; });
    await waitFor(() => expect(ids(view.result.current)).toContain('mark'));
    return { ...view, seen, found: () => ids(view.result.current).filter((id) => id !== 'mark') };
  }

  it('row 4: finds a sale from before the start day that was sent again on it', async () => {
    const view = await read('2027-01-03', [sale('resent', at(2), { sendAt: at(3) }), sale('older', at(2)), sale('both-older', at(1), { sendAt: at(2) })]);
    expect(view.found()).toEqual(['resent']);
    expect(count(view.result.current, '2027-01-03')).toBe(1);
  });

  it('row 5: finds a sale the clock dated 2019', async () => {
    const view = await read('2027-01-02', [sale('resent', at(1, 12, 2019), { sendAt: at(2) })]);
    expect(count(view.result.current, '2027-01-02')).toBe(1);
  });

  it('row 6: does not count it in 2019', async () => {
    const view = await read('2019-01-01', [sale('resent', at(1, 12, 2019), { sendAt: at(2) })]);
    expect(view.found()).toEqual(['resent']);
    expect(count(view.result.current, '2019-01-01', '2019-12-31')).toBe(0);
  });

  it.each<[string, Partial<PosOrder>, Partial<PosOrder>]>([
    ['the replaced sale', { createdAt: at(1), sendAt: at(3) }, { createdAt: at(3) }],
    ['the sale that replaced it', { createdAt: at(3) }, { createdAt: at(1), sendAt: at(3) }],
  ])('row 11: only the sale that stands, with the resend on %s', async (_, refused, standing) => {
    const view = await read('2027-01-03', [sale('refused', at(3), { syncStatus: 'rejected', ...refused }), sale('standing', at(3), { saleId: 'refused', ...standing })]);
    expect(view.found()).toEqual(['standing']);
  });

  it('gives a sale both reads find once', async () => {
    const view = await read('2027-01-02', [sale('resent', at(3, 6), { sendAt: at(2, 0) })]);
    expect(view.found()).toEqual(['resent']);
  });

  it('row 14: a second resend moves the sale to the next day, and it is never on both', async () => {
    const view = await read('2027-01-02', [sale('resent', at(1), { sendAt: at(2) })]);
    const perDay = (sales: PosOrder[]) => [count(sales, '2027-01-02'), count(sales, '2027-01-03')];
    expect(perDay(view.result.current)).toEqual([1, 0]);
    const before = view.seen.length;
    await orders.findOne('resent').incrementalPatch({ sendAt: at(3) });
    await waitFor(() => expect(perDay(view.result.current)).toEqual([0, 1]));
    for (const sales of view.seen.slice(before)) expect(perDay(sales).reduce((sum, day) => sum + day)).toBe(1);
  });
});

describe('the two reads', () => {
  type Read = { rows: Subject<PosOrder[]>; resends: boolean };
  let reads: Read[];
  beforeEach(async () => {
    reads = [];
    vi.mocked(watchFresh).mockClear().mockImplementation(((_orders: unknown, { selector }: { selector: object }) => {
      const rows = new Subject<PosOrder[]>();
      reads.push({ rows, resends: 'sendAt' in selector });
      return rows;
    }) as never);
  });
  afterEach(async () => {
    cleanup();
    vi.mocked(watchFresh).mockImplementation((await vi.importActual<typeof import('@tallyui/pos')>('@tallyui/pos')).watchFresh);
  });
  const mount = (from: string | null = '2027-01-02') => renderHook((props: { from: string | null; orders: never }) => usePeriodSales(props.orders, props.from),
    { initialProps: { from, orders: {} as never } });
  const answer = (index: number, ...sales: PosOrder[]) => act(() => reads[index].rows.next(sales));
  const period = sale('period', at(2)), resent = sale('resent', at(1), { sendAt: at(2) });

  it.each([['the period', 0, 1], ['the resends', 1, 0]])('gives nothing after only %s', (_, first, second) => {
    const view = mount();
    expect(reads.map(({ resends }) => resends)).toEqual([false, true]);
    answer(first, [period, resent][first]);
    expect(view.result.current).toEqual([]);
    answer(second, [period, resent][second]);
    expect(ids(view.result.current)).toEqual(['period', 'resent']);
  });

  it('another period starts only its own read, and keeps the last sales until that answers', () => {
    const view = mount();
    const { orders } = { orders: vi.mocked(watchFresh).mock.calls[0][0] as never };
    answer(0, period);
    answer(1, resent);
    view.rerender({ from: '2027-01-01', orders });
    expect(reads.map(({ resends }) => resends)).toEqual([false, true, false]);
    expect(reads.map(({ rows }) => rows.observed)).toEqual([false, true, true]);
    answer(1, resent);
    expect(ids(view.result.current)).toEqual(['period', 'resent']);
    answer(2, period, sale('earlier', at(1)));
    expect(ids(view.result.current)).toEqual(['earlier', 'period', 'resent']);
  });

  it('another store starts both reads, and never mixes the two stores', () => {
    const view = mount();
    answer(0, period);
    answer(1, resent);
    view.rerender({ from: '2027-01-02', orders: {} as never });
    answer(2, sale('other', at(2)));
    expect(ids(view.result.current)).toEqual(['period', 'resent']);
    answer(3);
    expect(ids(view.result.current)).toEqual(['other']);
  });

  it('leaves both reads when it goes, or when there is nothing to read', () => {
    const view = mount();
    const orders = vi.mocked(watchFresh).mock.calls[0][0] as never;
    view.rerender({ from: null, orders });
    expect(reads.map(({ rows }) => rows.observed)).toEqual([false, false]);
    view.rerender({ from: '2027-01-02', orders });
    expect(reads.map(({ rows }) => rows.observed)).toEqual([false, false, true, true]);
    view.unmount();
    expect(reads.some(({ rows }) => rows.observed)).toBe(false);
  });
});
