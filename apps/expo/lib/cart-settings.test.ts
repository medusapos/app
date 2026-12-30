// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_CART_SETTINGS, cartColumnOrder, loadCartSettings, saveCartSettings, sortCartLines, sortCartOrder, useCartSettings, type CartSettings } from './cart-settings';

function fakeStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
  };
}

describe('cart-settings', () => {
  it('uses the till until a cashier saves a valid value of their own', () => {
    const url = 'https://a.test';
    const key = 'medusapos.cart.https://a.test';
    const till = { ...DEFAULT_CART_SETTINGS, quickDiscounts: [25] };
    const text = JSON.stringify(till, null, 2);
    const storage = fakeStorage({ [key]: text });
    const write = vi.spyOn(storage, 'setItem');
    expect(loadCartSettings(storage, url, 'ada@test')).toEqual(till);
    saveCartSettings(storage, url, DEFAULT_CART_SETTINGS, ' Ada@Test ');
    expect(write).toHaveBeenCalledExactlyOnceWith(key + '|ada@test', JSON.stringify(DEFAULT_CART_SETTINGS));
    expect(loadCartSettings(storage, url, 'ada@test')).toEqual(DEFAULT_CART_SETTINGS);
    expect(loadCartSettings(storage, url, 'ben@test')).toEqual(till);
    expect(storage.getItem(key)).toBe(text);
    for (const broken of ['not json', '{}']) {
      storage.setItem(key + '|ada@test', broken);
      expect(loadCartSettings(storage, url, 'ada@test')).toEqual(till);
    }
  });

  it('shares saves and reads the new cashier on the first render after a switch', () => {
    const storage = fakeStorage();
    const url = 'https://a.test';
    const writer = renderHook(() => useCartSettings(storage, url, 'ada@test'));
    const sides: string[] = [];
    const reader = renderHook((email: string) => {
      sides.push(useCartSettings(storage, url, email).settings.cartSide);
    }, { initialProps: 'ada@test' });
    act(() => writer.result.current.save({ ...DEFAULT_CART_SETTINGS, cartSide: 'left' }));
    expect(sides.at(-1)).toBe('left');
    sides.length = 0;
    reader.rerender('ben@test');
    expect(sides[0]).toBe('right');
    reader.unmount();
    writer.unmount();
  });

  it('round-trips a saved value', () => {
    const storage = fakeStorage();
    const settings: CartSettings = { cartSide: 'left', openOrders: 'top', quickDiscounts: [20, 30, 40], columns: DEFAULT_CART_SETTINGS.columns,
      completeOnPaid: true, autoShowReceipt: false, sortItems: 'name', openDrawerOnMovement: true };
    saveCartSettings(storage, 'https://a.test', settings);
    expect(loadCartSettings(storage, 'https://a.test')).toEqual(settings);
  });

  it.each([[], [20], [20, 30]].map((quickDiscounts) => ({ quickDiscounts })))('round-trips $quickDiscounts', ({ quickDiscounts }) => {
    const storage = fakeStorage();
    saveCartSettings(storage, 'https://a.test', { ...DEFAULT_CART_SETTINGS, quickDiscounts });
    expect(loadCartSettings(storage, 'https://a.test').quickDiscounts).toEqual(quickDiscounts);
  });

  it('uses the defaults when nothing is stored', () => {
    expect(loadCartSettings(fakeStorage(), 'https://a.test')).toEqual(DEFAULT_CART_SETTINGS);
  });

  it('uses the defaults on corrupt JSON', () => {
    const storage = fakeStorage({ 'medusapos.cart.https://a.test': 'not json' });
    expect(loadCartSettings(storage, 'https://a.test')).toEqual(DEFAULT_CART_SETTINGS);
  });

  it.each([{ quickDiscounts: [5, 10, 15, 20] }, { quickDiscounts: [0, 10, 15] }, { cartSide: 'up' }, { openOrders: 'middle' }])(
    'uses the defaults on an invalid stored value: %j', (invalid) => {
      const storage = fakeStorage({ 'medusapos.cart.https://a.test': JSON.stringify({ ...DEFAULT_CART_SETTINGS, ...invalid }) });
      expect(loadCartSettings(storage, 'https://a.test')).toEqual(DEFAULT_CART_SETTINGS);
    },
  );

  it.each([101, 2.5, 0])('refuses to save an invalid quick discount: %s', (value) => {
    expect(() => saveCartSettings(fakeStorage(), 'https://a.test', { ...DEFAULT_CART_SETTINGS, quickDiscounts: [5, 10, value] }))
      .toThrow('Enter a whole percentage above 0 and up to 100');
  });

  for (const { position, invalid, message } of [
    { position: 'Panel', invalid: { cartSide: 'up' as never }, message: 'Panel position is not valid.' },
    { position: 'Open orders', invalid: { openOrders: 'middle' as never }, message: 'Open orders position is not valid.' },
  ]) {
    it(`refuses to save an invalid ${position} position`, () => {
      const storage = fakeStorage();
      const write = vi.spyOn(storage, 'setItem');
      const save = () => saveCartSettings(storage, 'https://a.test', { ...DEFAULT_CART_SETTINGS, ...invalid });
      expect(save).toThrow(new Error(message));
      expect(save).not.toThrow('Quick discounts must be three whole numbers from 1 to 100.');
      expect(write).not.toHaveBeenCalled();
    });
  }

  it('gives settings saved before the Columns section the default columns and keeps the rest', () => {
    const legacy = { cartSide: 'left', openOrders: 'top', quickDiscounts: [20, 30, 40] };
    const storage = fakeStorage({ 'medusapos.cart.https://a.test': JSON.stringify(legacy) });
    expect(loadCartSettings(storage, 'https://a.test')).toEqual({ ...legacy, columns: DEFAULT_CART_SETTINGS.columns, autoShowReceipt: true,
      completeOnPaid: true, sortItems: 'newest-top', openDrawerOnMovement: false });
  });

  it.each([{ total: { show: 'yes' } }, { unknown: { show: true } }, { image: { split: true } }, { price: true }, [],
    { order: ['nope'] }, { order: ['total', 'total'] }, { order: 'total' }, { regularPrice: { onSale: true } }, { total: { split: true } }])(
    'keeps the other fields and uses the default columns on invalid stored columns: %j', (columns) => {
      const stored = { cartSide: 'left', openOrders: 'top', quickDiscounts: [20, 30, 40], columns };
      const storage = fakeStorage({ 'medusapos.cart.https://a.test': JSON.stringify(stored) });
      expect(loadCartSettings(storage, 'https://a.test')).toEqual({ ...stored, columns: DEFAULT_CART_SETTINGS.columns, autoShowReceipt: true,
        completeOnPaid: true, sortItems: 'newest-top', openDrawerOnMovement: false });
    },
  );

  it('round-trips non-default columns, leaving missing flags and order missing', () => {
    const storage = fakeStorage();
    const settings: CartSettings = { ...DEFAULT_CART_SETTINGS,
      columns: { quantity: { show: true, split: true }, sku: { show: true }, subtotal: { show: true }, total: { show: false } } };
    saveCartSettings(storage, 'https://a.test', settings);
    expect(loadCartSettings(storage, 'https://a.test')).toEqual(settings);
    expect(loadCartSettings(storage, 'https://a.test').columns).not.toHaveProperty('order');
  });

  it('round-trips sale display settings and a partial column order', () => {
    const storage = fakeStorage();
    const settings: CartSettings = { ...DEFAULT_CART_SETTINGS,
      columns: { price: { show: true, onSale: false }, regularPrice: { show: true }, order: ['total', 'quantity'] } };
    saveCartSettings(storage, 'https://a.test', settings);
    expect(loadCartSettings(storage, 'https://a.test')).toEqual(settings);
  });

  it('reads back On Sale off under Total unchanged', () => {
    const columns = { total: { show: true, onSale: false } };
    const storage = fakeStorage({ 'medusapos.cart.https://a.test': JSON.stringify({ ...DEFAULT_CART_SETTINGS, columns }) });
    expect(loadCartSettings(storage, 'https://a.test').columns).toEqual(columns);
  });

  it('drops unknown and repeated ids and inserts missing columns before their default next neighbour, or last', () => {
    expect(cartColumnOrder({ order: ['total', 'nope' as never, 'price', 'total'] }))
      .toEqual(['subtotal', 'total', 'sku', 'price', 'quantity', 'image', 'name', 'regularPrice']);
  });

  it('inserts Subtotal immediately before Total in a saved order without Subtotal', () => {
    expect(cartColumnOrder({ order: ['quantity', 'total', 'image', 'name', 'sku', 'price', 'regularPrice'] }))
      .toEqual(['quantity', 'subtotal', 'total', 'image', 'name', 'sku', 'price', 'regularPrice']);
  });

  it('refuses to save invalid columns', () => {
    const columns = { total: { show: 'yes' } } as unknown as CartSettings['columns'];
    expect(() => saveCartSettings(fakeStorage(), 'https://a.test', { ...DEFAULT_CART_SETTINGS, columns }))
      .toThrow('Cart columns are not valid.');
  });

  it.each([{}, { completeOnPaid: 'no' }])('L1: defaults a missing or invalid completeOnPaid to on, keeping the rest: %j', (extra) => {
    const stored = { cartSide: 'left', openOrders: 'top', quickDiscounts: [20], columns: {}, autoShowReceipt: false, sortItems: 'price', ...extra };
    const storage = fakeStorage({ 'medusapos.cart.https://a.test': JSON.stringify(stored) });
    expect(loadCartSettings(storage, 'https://a.test')).toEqual({ ...stored, completeOnPaid: true, openDrawerOnMovement: false });
  });

  it('L2: keeps completeOnPaid off when saved off', () => {
    const storage = fakeStorage();
    saveCartSettings(storage, 'https://a.test', { ...DEFAULT_CART_SETTINGS, completeOnPaid: false });
    expect(loadCartSettings(storage, 'https://a.test').completeOnPaid).toBe(false);
  });

  it('L3: refuses to save a non-boolean completeOnPaid', () => {
    expect(() => saveCartSettings(fakeStorage(), 'https://a.test', { ...DEFAULT_CART_SETTINGS, completeOnPaid: 'no' as never }))
      .toThrow('Complete sale when paid must be on or off.');
  });

  it('shows the receipt after checkout by default, as v2 does', () => {
    expect(DEFAULT_CART_SETTINGS.autoShowReceipt).toBe(true);
  });

  it.each([{}, { autoShowReceipt: 'no' }])('loads a missing or invalid autoShowReceipt as on, keeping the rest: %j', (extra) => {
    const stored = { cartSide: 'left', openOrders: 'top', quickDiscounts: [20, 30, 40], columns: { sku: { show: true } }, ...extra };
    const storage = fakeStorage({ 'medusapos.cart.https://a.test': JSON.stringify(stored) });
    expect(loadCartSettings(storage, 'https://a.test')).toEqual({ ...stored, completeOnPaid: true, autoShowReceipt: true, sortItems: 'newest-top',
      openDrawerOnMovement: false });
  });

  it('refuses to save a non-boolean autoShowReceipt', () => {
    expect(() => saveCartSettings(fakeStorage(), 'https://a.test', { ...DEFAULT_CART_SETTINGS, autoShowReceipt: 'no' as never }))
      .toThrow('Auto show receipt must be on or off.');
  });

  it('shows the newest cart line first by default', () => {
    expect(DEFAULT_CART_SETTINGS.sortItems).toBe('newest-top');
  });

  it.each([{}, { sortItems: 'size' }])('loads a missing or invalid sortItems as newest at top, keeping the rest: %j', (extra) => {
    const stored = { cartSide: 'left', openOrders: 'top', quickDiscounts: [20, 30, 40], columns: { sku: { show: true } },
      autoShowReceipt: false, ...extra };
    const storage = fakeStorage({ 'medusapos.cart.https://a.test': JSON.stringify(stored) });
    expect(loadCartSettings(storage, 'https://a.test')).toEqual({ ...stored, completeOnPaid: true, sortItems: 'newest-top', openDrawerOnMovement: false });
  });

  it('keeps a stored newest at bottom sort and the other choices', () => {
    const stored = { cartSide: 'left', openOrders: 'top', quickDiscounts: [20, 30, 40], columns: { sku: { show: true } },
      autoShowReceipt: false, sortItems: 'newest-bottom' };
    const storage = fakeStorage({ 'medusapos.cart.https://a.test': JSON.stringify(stored) });
    expect(loadCartSettings(storage, 'https://a.test')).toEqual({ ...stored, completeOnPaid: true, openDrawerOnMovement: false });
  });

  it.each([{}, { openDrawerOnMovement: 'yes' }])('defaults a missing or invalid openDrawerOnMovement to off, keeping the rest: %j', (extra) => {
    expect(DEFAULT_CART_SETTINGS.openDrawerOnMovement).toBe(false);
    const stored = { cartSide: 'left', openOrders: 'top', quickDiscounts: [20], columns: { sku: { show: true } }, completeOnPaid: false,
      autoShowReceipt: false, sortItems: 'price', ...extra };
    const storage = fakeStorage({ 'medusapos.cart.https://a.test': JSON.stringify(stored) });
    expect(loadCartSettings(storage, 'https://a.test')).toEqual({ ...stored, openDrawerOnMovement: false });
  });

  it('refuses to save a non-boolean openDrawerOnMovement', () => {
    expect(() => saveCartSettings(fakeStorage(), 'https://a.test', { ...DEFAULT_CART_SETTINGS, openDrawerOnMovement: 'yes' as never }))
      .toThrow('Open the cash drawer for Paid in and Paid out must be on or off.');
  });

  it('refuses to save an unknown sortItems', () => {
    expect(() => saveCartSettings(fakeStorage(), 'https://a.test', { ...DEFAULT_CART_SETTINGS, sortItems: 'size' as never }))
      .toThrow('Sort items is not valid.');
  });
});

describe('sortCartLines', () => {
  // Added in this order; zebra and Zebra share a name (case-insensitive) and Apple and apple pie share a price.
  const lines = [{ id: '1', name: 'zebra', unitPriceMinor: 300 }, { id: '2', name: 'Apple', unitPriceMinor: 500 },
    { id: '3', name: 'banana', unitPriceMinor: 100 }, { id: '4', name: 'Zebra', unitPriceMinor: 700 },
    { id: '5', name: 'apple pie', unitPriceMinor: 500 }];
  const ids = (sorted: readonly { id: string }[]) => sorted.map((line) => line.id);
  const original = lines.map((line) => line.id);

  it('hands back the same array for newest at bottom', () => {
    expect(sortCartLines(lines, 'newest-bottom')).toBe(lines);
  });

  it('puts the last line added first for newest at top', () => {
    expect(ids(sortCartLines(lines, 'newest-top'))).toEqual(['5', '4', '3', '2', '1']);
    expect(ids(lines)).toEqual(original);
  });

  it('sorts A to Z by name, case-insensitive, keeping the order added on equal names', () => {
    expect(sortCartLines(lines, 'name').map((line) => line.name)).toEqual(['Apple', 'apple pie', 'banana', 'zebra', 'Zebra']);
    expect(ids(lines)).toEqual(original);
  });

  it('sorts by the price of one, lowest first, keeping the order added on equal prices', () => {
    expect(ids(sortCartLines(lines, 'price'))).toEqual(['3', '1', '2', '5', '4']);
    expect(ids(lines)).toEqual(original);
  });
});

describe('sortCartOrder', () => {
  const lineItems = [{ id: '1', name: 'Zebra', unitPriceMinor: 300 }, { id: '2', name: 'Apple', unitPriceMinor: 500 },
    { id: '3', name: 'Mango', unitPriceMinor: 100 }];
  const order = { lineItems, display: { lines: lineItems.map((line) => ({ lineId: line.id })), fees: [] }, coupons: [] };

  it('returns the original order for newest at bottom', () => {
    expect(sortCartOrder(order, 'newest-bottom')).toBe(order);
  });

  it.each(['newest-top', 'name', 'price'] as const)('aligns display rows for %s without changing the order', (sortItems) => {
    const before = structuredClone(order);
    const sorted = sortCartOrder(order, sortItems);
    expect(sorted.lineItems).toEqual(sortCartLines(before.lineItems, sortItems));
    expect(sorted.display.lines.map((row) => row.lineId)).toEqual(sorted.lineItems.map((line) => line.id));
    expect(sorted.display.fees).toBe(order.display.fees);
    expect(sorted.coupons).toBe(order.coupons);
    expect(order).toEqual(before);
  });

  it('keeps unmatched display rows last in their original order', () => {
    const [first, second, third] = order.display.lines;
    const lines = [{ lineId: 'extra' }, first, second, { lineId: 'another' }, third];
    const sorted = sortCartOrder({ ...order, display: { ...order.display, lines } }, 'newest-top');
    expect(sorted.display.lines).toEqual([third, second, first, lines[0], lines[3]]);
  });
});
