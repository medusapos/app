// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { DEFAULT_COUPON_COLUMNS, DEFAULT_COUPON_COLUMN_ORDER, loadCouponColumns, saveCouponColumns, useCouponColumns } from '../lib/coupon-columns';
import type { SessionStorage } from '../lib/session';

function memoryStorage(): SessionStorage {
  const items = new Map<string, string>();
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => { items.set(key, value); },
    removeItem: (key) => { items.delete(key); },
  };
}

const store = 'https://store.test';
const key = 'medusapos.coupon-columns.' + store;

describe('coupon columns', () => {
  it('C1 loads every column shown when nothing is saved', () => {
    expect(loadCouponColumns(memoryStorage(), store)).toEqual({ active: true, code: true, amount: true, type: true, description: true, usage: true, expires: true });
  });

  it('C2 falls back to the defaults for bad JSON, an unknown key or a non-boolean', () => {
    const storage = memoryStorage();
    for (const raw of ['{', 'null', 'true', '[]', '{"active":false,"foo":true}', '{"active":"false"}']) {
      storage.setItem(key, raw);
      expect(loadCouponColumns(storage, store)).toEqual(DEFAULT_COUPON_COLUMNS);
    }
  });

  it('C3 keeps Code shown even when the saved value hides it', () => {
    const storage = memoryStorage();
    storage.setItem(key, '{"code":false,"active":false}');
    expect(loadCouponColumns(storage, store)).toEqual({ ...DEFAULT_COUPON_COLUMNS, active: false });
    saveCouponColumns(storage, store, { ...DEFAULT_COUPON_COLUMNS, code: false });
    expect(JSON.parse(storage.getItem(key)!)).toEqual(DEFAULT_COUPON_COLUMNS);
  });

  it("C4 saves per store: a layout saved for one store does not change another's", () => {
    const storage = memoryStorage();
    const layout = { ...DEFAULT_COUPON_COLUMNS, description: false };
    saveCouponColumns(storage, store, layout);
    expect(loadCouponColumns(storage, store)).toEqual(layout);
    expect(loadCouponColumns(storage, 'https://other.test')).toEqual(DEFAULT_COUPON_COLUMNS);
  });

  it('starts in the original order with every column shown', () => {
    const storage = memoryStorage();
    const hook = renderHook(() => useCouponColumns(storage, store));
    expect(DEFAULT_COUPON_COLUMN_ORDER).toEqual(['active', 'code', 'amount', 'type', 'description', 'usage', 'expires']);
    expect(hook.result.current.order).toEqual(DEFAULT_COUPON_COLUMN_ORDER);
    expect(hook.result.current.settings).toEqual(DEFAULT_COUPON_COLUMNS);
    hook.unmount();
  });

  it.each([
    ['{', DEFAULT_COUPON_COLUMN_ORDER],
    ['["expires","code","code","unknown","type","description","usage","active"]',
      ['expires', 'code', 'amount', 'type', 'description', 'usage', 'active']],
  ] as const)('loads the stored column order %s', (value, expected) => {
    const storage = memoryStorage();
    storage.setItem('medusapos.coupon-column-order.' + store, value);
    const hook = renderHook(() => useCouponColumns(storage, store));
    expect(hook.result.current.order).toEqual(expected);
    hook.unmount();
  });

  it('saves the order per store and resets both order and switches', () => {
    const storage = memoryStorage();
    const mount = (url: string) => renderHook(() => useCouponColumns(storage, url));
    const first = mount(store);
    const order = [...DEFAULT_COUPON_COLUMN_ORDER].reverse();
    act(() => first.result.current.saveOrder(order));
    expect(first.result.current.order).toEqual(order);
    act(() => first.result.current.save({ ...DEFAULT_COUPON_COLUMNS, usage: false }));
    first.unmount();
    const other = mount('https://other.test');
    expect(other.result.current.order).toEqual(DEFAULT_COUPON_COLUMN_ORDER);
    other.unmount();
    const again = mount(store);
    expect(again.result.current.order).toEqual(order);
    expect(again.result.current.settings.usage).toBe(false);
    act(() => again.result.current.reset());
    expect(again.result.current.order).toEqual(DEFAULT_COUPON_COLUMN_ORDER);
    expect(again.result.current.settings).toEqual(DEFAULT_COUPON_COLUMNS);
    again.unmount();
  });
});
