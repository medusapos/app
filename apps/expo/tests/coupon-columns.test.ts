import { describe, expect, it } from 'vitest';
import { DEFAULT_COUPON_COLUMNS, loadCouponColumns, saveCouponColumns } from '../lib/coupon-columns';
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
});
