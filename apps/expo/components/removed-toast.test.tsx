// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { RESTORE_STALE, type SaleRemoval, type useSale } from '@tallyui/pos';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { REMOVED_TOAST_MS, removedFromCartText, useRemovedFromCart } from './removed-toast';

type Sale = ReturnType<typeof useSale>;
function setup() {
  let rows = [
    { kind: 'line', id: 'shirt', item: { name: 'Shirt' } },
    { kind: 'fee', id: 'wrap', item: { name: 'Gift wrap' } },
    { kind: 'shipping', id: 'post', item: { name: 'Postage' } },
  ];
  const drop = (id: string) => { rows = rows.filter(row => row.id !== id); };
  const fake = {
    order: { id: 'first' },
    removal: vi.fn((kind: SaleRemoval['kind'], id: string) => rows.find(row => row.kind === kind && row.id === id) ?? null),
    remove: vi.fn(drop),
    removeFee: (id: string) => { drop(id); return 'fee result'; },
    removeShipping: (id: string) => { drop(id); return 'shipping result'; },
    setQuantity: vi.fn((id: string, quantity: number) => { if (quantity <= 0) drop(id); return null; }),
    restore: vi.fn<Sale['restore']>(() => null),
  };
  const sale = fake as unknown as Sale;
  return { fake, sale, ...renderHook((input: Sale) => useRemovedFromCart(input), { initialProps: sale }) };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

it('shows the removed line’s name in the v2 message', () => {
  const { result } = setup();
  act(() => result.current.sale.remove('shirt'));
  expect(result.current.toast).toMatchObject({ kind: 'removed', name: 'Shirt' });
  expect(removedFromCartText('Shirt')).toBe('Shirt removed from cart');
});

it('does not announce a remove that leaves the row in place', () => {
  const { fake, result } = setup();
  fake.remove.mockImplementation(() => {});
  act(() => result.current.sale.remove('shirt'));
  expect(result.current.toast).toBeNull();
});

it.each([
  ['removeFee', 'wrap', 'Gift wrap', 'fee result'], ['removeShipping', 'post', 'Postage', 'shipping result'],
] as const)('%s keeps its return value and announces the charge name', (method, id, name, value) => {
  const { result } = setup();
  act(() => { expect(result.current.sale[method](id)).toBe(value); });
  expect(result.current.toast).toMatchObject({ kind: 'removed', name });
});

it('tracks zero quantity but does not take a removal for a positive quantity', () => {
  const { fake, result } = setup();
  act(() => { result.current.sale.setQuantity('shirt', 2); });
  expect(fake.setQuantity).toHaveBeenCalledWith('shirt', 2);
  expect(fake.removal).not.toHaveBeenCalled();
  expect(result.current.toast).toBeNull();
  act(() => { result.current.sale.setQuantity('shirt', 0); });
  expect(result.current.toast).toMatchObject({ kind: 'removed', name: 'Shirt' });
});

it('restores the captured removal on the latest sale and closes on success', () => {
  const { fake, sale, result, rerender } = setup();
  const removal = fake.removal('line', 'shirt');
  act(() => result.current.sale.remove('shirt'));
  const undo = result.current.undo;
  const restore = vi.fn(() => null);
  rerender({ ...sale, restore });
  act(undo);
  expect(restore).toHaveBeenCalledWith(removal);
  expect(result.current.toast).toBeNull();
});

it('shows the restore refusal instead of success', () => {
  const { fake, result } = setup();
  fake.restore.mockReturnValue(RESTORE_STALE);
  act(() => result.current.sale.remove('shirt'));
  act(result.current.undo);
  expect(result.current.toast).toEqual({ kind: 'refused', text: RESTORE_STALE });
});

it('gives the newest removal a full four seconds before closing', () => {
  const { result } = setup();
  act(() => result.current.sale.remove('shirt'));
  act(() => { vi.advanceTimersByTime(1000); });
  act(() => { result.current.sale.removeFee('wrap'); });
  act(() => { vi.advanceTimersByTime(REMOVED_TOAST_MS - 1); });
  expect(result.current.toast).toMatchObject({ kind: 'removed', name: 'Gift wrap' });
  act(() => { vi.advanceTimersByTime(1); });
  expect(result.current.toast).toBeNull();
});

it('closes on a different order id', () => {
  const { sale, result, rerender } = setup();
  act(() => result.current.sale.remove('shirt'));
  expect(result.current.toast).not.toBeNull();
  rerender({ ...sale, order: { ...sale.order, id: 'next' } });
  expect(result.current.toast).toBeNull();
});
