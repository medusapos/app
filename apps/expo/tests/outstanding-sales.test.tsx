// @vitest-environment jsdom
import { act, cleanup, render, renderHook } from '@testing-library/react';
import type { RxCollection } from 'rxdb';
import { NEVER } from 'rxjs';
import { afterEach, expect, it, vi } from 'vitest';
import { watchFresh, type PosOrder } from '@tallyui/pos';
import { mergeSales, OutstandingSalesProvider, useOutstandingSales } from '../lib/outstanding-sales';

const watches: { next: (sales: PosOrder[]) => void; unsubscribe: ReturnType<typeof vi.fn> }[] = [];
vi.mock('@tallyui/pos', () => ({
  readFresh: vi.fn(async () => []),
  watchFresh: vi.fn(() => ({
    subscribe(next: (sales: PosOrder[]) => void) {
      const unsubscribe = vi.fn();
      watches.push({ next, unsubscribe });
      return { unsubscribe };
    },
  })),
}));

const orders = { eventBulks$: NEVER } as unknown as RxCollection<PosOrder>;
const refused = { id: 'one', syncStatus: 'rejected' } as PosOrder;
const pending = { id: 'two', syncStatus: 'pending', saleId: refused.id } as PosOrder;
const successor = { id: 'three', saleId: refused.id, syncStatus: 'applied' } as PosOrder;
const seen = vi.fn<(sales: PosOrder[]) => void>();
function Probe() {
  seen(useOutstandingSales());
  return null;
}
const tree = (collection: RxCollection<PosOrder> | null) =>
  <OutstandingSalesProvider orders={collection}><Probe /></OutstandingSalesProvider>;

afterEach(() => {
  cleanup();
  watches.length = 0;
  vi.clearAllMocks();
});

it('returns the same empty list outside the provider', () => {
  const { result, rerender } = renderHook(useOutstandingSales);
  const empty = result.current;
  expect(empty).toEqual([]);
  rerender();
  expect(result.current).toBe(empty);
});

it('reads nothing without a collection', () => {
  render(tree(null));
  expect(watchFresh).not.toHaveBeenCalled();
  expect(seen).toHaveBeenLastCalledWith([]);
});

it('watches refused and pending sales and their overlapping successors once per id', () => {
  render(tree(orders));
  expect(watchFresh).toHaveBeenCalledExactlyOnceWith(orders, { selector: { syncStatus: { $in: ['rejected', 'pending'] } } });
  act(() => watches[0].next([refused, pending]));
  expect(seen).toHaveBeenLastCalledWith([refused, pending]);
  expect(watchFresh).toHaveBeenNthCalledWith(2, orders, { selector: { saleId: { $in: [refused.id] } } });
  act(() => watches[1].next([pending, successor]));
  expect(seen).toHaveBeenLastCalledWith([refused, pending, successor]);
  act(() => watches[0].next([refused]));
  expect(watchFresh).toHaveBeenCalledTimes(2);
  expect(watches[1].unsubscribe).not.toHaveBeenCalled();
  act(() => watches[0].next([]));
  expect(watches[1].unsubscribe).toHaveBeenCalledTimes(1);
  expect(seen).toHaveBeenLastCalledWith([]);
});

it('keeps the known successors while another refusal starts a new watch', () => {
  render(tree(orders));
  act(() => watches[0].next([refused]));
  act(() => watches[1].next([successor]));
  const other = { id: 'four', syncStatus: 'rejected' } as PosOrder;
  act(() => watches[0].next([refused, other]));
  expect(watches[1].unsubscribe).toHaveBeenCalledTimes(1);
  expect(seen).toHaveBeenLastCalledWith([refused, other, successor]);
});

it('drops both watches and their sales on the first render for another collection', () => {
  const view = render(tree(orders));
  act(() => watches[0].next([refused]));
  act(() => watches[1].next([successor]));
  expect(seen).toHaveBeenLastCalledWith([refused, successor]);
  seen.mockClear();
  const other = Object.create(orders) as RxCollection<PosOrder>;
  view.rerender(tree(other));
  expect(seen).toHaveBeenNthCalledWith(1, []);
  expect(watches[0].unsubscribe).toHaveBeenCalledTimes(1);
  expect(watches[1].unsubscribe).toHaveBeenCalledTimes(1);
  expect(vi.mocked(watchFresh).mock.calls[2][0]).toBe(other);
  act(() => watches[2].next([refused]));
  view.unmount();
  expect(watches[2].unsubscribe).toHaveBeenCalledTimes(1);
  expect(watches[3].unsubscribe).toHaveBeenCalledTimes(1);
});

it('keeps the recent copy of a shared id', () => {
  const recent = { ...refused, syncStatus: 'applied' as const };
  expect(mergeSales([recent], [refused, pending])).toEqual([recent, pending]);
});
