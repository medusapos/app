// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_COUPON_COLUMNS, DEFAULT_COUPON_COLUMN_ORDER, useCouponColumns } from './coupon-columns';
import { DEFAULT_CUSTOMER_COLUMNS, DEFAULT_CUSTOMER_COLUMN_ORDER, useCustomerColumns } from './customer-columns';
import { DEFAULT_ORDER_COLUMNS, DEFAULT_ORDER_COLUMN_ORDER, useOrderColumns } from './order-columns';
import { DEFAULT_PRODUCTS_AREA_COLUMNS, DEFAULT_PRODUCTS_AREA_COLUMN_ORDER, useProductsAreaColumns } from './products-area-columns';

const store = 'https://store.test';
const ann = 'ann@shop.test';
const bob = 'bob@shop.test';
const storage = window.sessionStorage;
afterEach(() => { cleanup(); storage.clear(); });

function columnCase<Settings, Id extends string>(
  area: string, useColumns: (storage: Storage, url: string, email: string) => {
    settings: Settings; order: Id[]; save: (next: Settings) => void; saveOrder: (next: Id[]) => void; reset: () => void;
  },
  settings: Settings, order: Id[], hide: keyof Settings,
) {
  const hidden = { ...settings, [hide]: false };
  const moved = [...order.slice(1), order[0]];
  return {
    area, defaults: { settings, order }, changed: { settings: hidden, order: moved },
    useLayout(email: string) {
      const columns = useColumns(storage, store, email);
      return {
        layout: { settings: columns.settings, order: columns.order },
        hide: () => columns.save(hidden), show: () => columns.save(settings),
        move: () => columns.saveOrder(moved), reset: columns.reset,
      };
    },
  };
}

describe.each([
  columnCase('order', useOrderColumns, DEFAULT_ORDER_COLUMNS, DEFAULT_ORDER_COLUMN_ORDER, 'cashier'),
  columnCase('products-area', useProductsAreaColumns, DEFAULT_PRODUCTS_AREA_COLUMNS, DEFAULT_PRODUCTS_AREA_COLUMN_ORDER, 'price'),
  columnCase('customer', useCustomerColumns, DEFAULT_CUSTOMER_COLUMNS, DEFAULT_CUSTOMER_COLUMN_ORDER, 'email'),
  columnCase('coupon', useCouponColumns, DEFAULT_COUPON_COLUMNS, DEFAULT_COUPON_COLUMN_ORDER, 'usage'),
])('$area columns', ({ area, defaults, changed, useLayout }) => {
  const key = `medusapos.${area}-columns.${store}`;
  const orderKey = `medusapos.${area}-column-order.${store}`;
  const mount = (email: string) => renderHook((current: string) => useLayout(current), { initialProps: email });
  const seed = () => {
    storage.setItem(key, JSON.stringify(changed.settings));
    storage.setItem(orderKey, JSON.stringify(changed.order));
  };

  it('keeps switches and order separate across cashier changes and remounts', () => {
    const hook = mount('Ann@Shop.test ');
    act(() => { hook.result.current.hide(); hook.result.current.move(); });
    expect(hook.result.current.layout).toEqual(changed);
    expect(storage.getItem(key + '|' + ann)).toBe(JSON.stringify(changed.settings));
    expect(storage.getItem(orderKey + '|' + ann)).toBe(JSON.stringify(changed.order));
    expect(storage.getItem(key)).toBeNull();
    expect(storage.getItem(orderKey)).toBeNull();
    hook.rerender(bob);
    expect(hook.result.current.layout).toEqual(defaults);
    hook.unmount();
    expect(mount(ann).result.current.layout).toEqual(changed);
  });

  it('inherits both store values and keeps the store order after changing a switch', () => {
    seed();
    const a = mount(ann);
    const b = mount(bob);
    expect(a.result.current.layout).toEqual(changed);
    expect(b.result.current.layout).toEqual(changed);
    act(() => a.result.current.show());
    expect(a.result.current.layout).toEqual({ settings: defaults.settings, order: changed.order });
    expect(b.result.current.layout).toEqual(changed);
    expect(storage.getItem(key)).toBe(JSON.stringify(changed.settings));
    expect(storage.getItem(orderKey)).toBe(JSON.stringify(changed.order));
  });

  it('stores restored defaults over both inherited values across remounts', () => {
    seed();
    const a = mount(ann);
    act(() => a.result.current.reset());
    expect(a.result.current.layout).toEqual(defaults);
    a.unmount();
    expect(mount(ann).result.current.layout).toEqual(defaults);
    expect(mount(bob).result.current.layout).toEqual(changed);
  });

  it('reads and writes the store keys for a blank email', () => {
    seed();
    const hook = mount('   ');
    expect(hook.result.current.layout).toEqual(changed);
    act(() => hook.result.current.reset());
    expect(storage.getItem(key)).toBe(JSON.stringify(defaults.settings));
    expect(storage.getItem(orderKey)).toBe(JSON.stringify(defaults.order));
  });

  it.each(['{', 'true'])('uses defaults for unreadable own values (%s) even with a store layout', (raw) => {
    seed();
    storage.setItem(key + '|' + ann, raw);
    storage.setItem(orderKey + '|' + ann, raw);
    expect(mount(ann).result.current.layout).toEqual(defaults);
  });
});
