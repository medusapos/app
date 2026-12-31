import { useCallback, useEffect, useMemo, useState } from 'react';
import type { CartColumnId, CartColumnSettings } from '@tallyui/components';
import { cashierSettingsKey } from './cashier-settings-key';
import type { SessionStorage } from './session';

export type CartSortItems = 'newest-bottom' | 'newest-top' | 'name' | 'price';
export type CartSettings = {
  cartSide: 'left' | 'right'; openOrders: 'top' | 'bottom'; quickDiscounts: number[]; columns: CartColumnSettings;
  completeOnPaid: boolean; autoShowReceipt: boolean; openDrawerOnMovement: boolean; sortItems: CartSortItems;
};

// WCPOS 2 Cart Settings defaults (cart right, open orders at the bottom, quick discounts 5/10/15).
export const DEFAULT_CART_SETTINGS: CartSettings = {
  cartSide: 'right', openOrders: 'bottom', quickDiscounts: [5, 10, 15],
  // Qty, Name, Price and Total show, with On Sale on under Price and Total; Image, SKU, Regular Price, Split and Name › SKU are off.
  columns: { quantity: { show: true, split: false }, image: { show: false }, name: { show: true, sku: false },
    sku: { show: false }, price: { show: true, onSale: true }, regularPrice: { show: false }, total: { show: true, onSale: true } },
  // Desk ruling 22q (2026-12-21) keeps "Complete sale when paid" on by default.
  completeOnPaid: true,
  // v2's "Automatically show receipt after checkout": on by default.
  autoShowReceipt: true,
  // v2's drawer setting for Paid in and Paid out: off by default.
  openDrawerOnMovement: false,
  // v2's "Sort items" default since 2026-10-12: newest line first.
  sortItems: 'newest-top',
};

const PREFIX = 'medusapos.cart.';
// v2's QUICK_KEYS.
export const QUICK_DISCOUNT_SLOTS = 3;
const isValidCartSide = (value: unknown) => value === 'left' || value === 'right';
const isValidOpenOrders = (value: unknown) => value === 'top' || value === 'bottom';
const isValidQuickDiscounts = (values: unknown) => Array.isArray(values) && values.length <= QUICK_DISCOUNT_SLOTS
  && values.every((value) => Number.isInteger(value) && value >= 1 && value <= 100);
const isValidBase = (v: unknown): v is Omit<CartSettings, 'columns' | 'completeOnPaid' | 'autoShowReceipt' | 'openDrawerOnMovement' | 'sortItems'> => {
  if (typeof v !== 'object' || v === null) return false;
  const { cartSide, openOrders, quickDiscounts } = v as CartSettings;
  return isValidCartSide(cartSide) && isValidOpenOrders(openOrders) && isValidQuickDiscounts(quickDiscounts);
};

// Mirrors the default order in TallyUI's cart-columns.tsx.
export const CART_COLUMN_IDS: CartColumnId[] = ['quantity', 'image', 'name', 'sku', 'price', 'regularPrice', 'subtotal', 'total'];
// Mirrors CART_COLUMN_DEFAULT_SHOWN in TallyUI's cart-columns.tsx.
export const CART_COLUMN_SHOWN: Record<CartColumnId, boolean> = {
  quantity: true, image: false, name: true, sku: false, price: true, regularPrice: false, subtotal: false, total: true,
};
// Mirrors cartColumnOrder in TallyUI's cart-columns.tsx.
export function cartColumnOrder(columns: CartColumnSettings): CartColumnId[] {
  const ordered = [...new Set((columns.order ?? []).filter((id) => CART_COLUMN_IDS.includes(id)))];
  for (const [index, id] of CART_COLUMN_IDS.entries()) {
    if (ordered.includes(id)) continue;
    const before = ordered.indexOf(CART_COLUMN_IDS[index + 1]);
    if (before < 0) ordered.push(id);
    else ordered.splice(before, 0, id);
  }
  return ordered;
}

// Each column's allowed flags; a missing column or flag is left for TallyUI to default.
const COLUMN_FLAGS: Record<string, string[]> = {
  quantity: ['show', 'split'], image: ['show'], name: ['show', 'sku'], sku: ['show'], price: ['show', 'onSale'], regularPrice: ['show'], subtotal: ['show'], total: ['show', 'onSale'],
};
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isValidColumns = (v: unknown): v is CartColumnSettings => isRecord(v) && Object.entries(v).every(([id, flags]) =>
  id === 'order' ? Array.isArray(flags) && flags.every((column) => CART_COLUMN_IDS.includes(column)) && new Set(flags).size === flags.length
  : Object.hasOwn(COLUMN_FLAGS, id) && isRecord(flags)
  && Object.entries(flags).every(([flag, on]) => COLUMN_FLAGS[id].includes(flag) && typeof on === 'boolean'));
const SORT_ITEMS: readonly unknown[] = ['newest-bottom', 'newest-top', 'name', 'price'] satisfies CartSortItems[];
const isValidSortItems = (v: unknown): v is CartSortItems => SORT_ITEMS.includes(v);

function readCartSettings(storage: SessionStorage | null, key: string): CartSettings | null {
  try {
    const value: unknown = JSON.parse(storage?.getItem(key) ?? 'null');
    if (!isValidBase(value)) return null;
    // Older settings keep their other choices when a column section, switch or sort setting is missing.
    const { columns, completeOnPaid, autoShowReceipt, openDrawerOnMovement, sortItems } = value as Partial<CartSettings>;
    return { ...value, columns: isValidColumns(columns) ? columns : DEFAULT_CART_SETTINGS.columns,
      completeOnPaid: typeof completeOnPaid === 'boolean' ? completeOnPaid : DEFAULT_CART_SETTINGS.completeOnPaid,
      autoShowReceipt: typeof autoShowReceipt === 'boolean' ? autoShowReceipt : DEFAULT_CART_SETTINGS.autoShowReceipt,
      openDrawerOnMovement: typeof openDrawerOnMovement === 'boolean' ? openDrawerOnMovement : DEFAULT_CART_SETTINGS.openDrawerOnMovement,
      sortItems: isValidSortItems(sortItems) ? sortItems : DEFAULT_CART_SETTINGS.sortItems };
  } catch { return null; }
}

export function loadCartSettings(storage: SessionStorage | null, baseUrl: string, email = ''): CartSettings {
  const tillKey = PREFIX + baseUrl;
  const key = cashierSettingsKey(tillKey, email);
  const cashierSettings = key === tillKey ? null : readCartSettings(storage, key);
  return cashierSettings ?? readCartSettings(storage, tillKey) ?? DEFAULT_CART_SETTINGS;
}

export function saveCartSettings(storage: SessionStorage | null, baseUrl: string, settings: CartSettings, email = ''): void {
  if (!isValidCartSide(settings?.cartSide)) throw new Error('Panel position is not valid.');
  if (!isValidOpenOrders(settings.openOrders)) throw new Error('Open orders position is not valid.');
  if (!isValidQuickDiscounts(settings.quickDiscounts)) throw new Error('Enter a whole percentage above 0 and up to 100');
  if (!isValidColumns(settings.columns)) throw new Error('Cart columns are not valid.');
  if (typeof settings.completeOnPaid !== 'boolean') throw new Error('Complete sale when paid must be on or off.');
  if (typeof settings.autoShowReceipt !== 'boolean') throw new Error('Auto show receipt must be on or off.');
  if (typeof settings.openDrawerOnMovement !== 'boolean') throw new Error('Open the cash drawer for Paid in and Paid out must be on or off.');
  if (!isValidSortItems(settings.sortItems)) throw new Error('Sort items is not valid.');
  storage?.setItem(cashierSettingsKey(PREFIX + baseUrl, email), JSON.stringify(settings));
}

// The cart's display order (v2's Sort items); a copy, never the sale's stored order. Array sort is stable, so ties keep
// the order added. Newest at bottom is the order added itself, so it hands back the same array.
export function sortCartLines<T extends { name: string; unitPriceMinor: number }>(lines: readonly T[], order: CartSortItems): readonly T[] {
  if (order === 'newest-top') return [...lines].reverse();
  if (order === 'name') return [...lines].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  if (order === 'price') return [...lines].sort((a, b) => a.unitPriceMinor - b.unitPriceMinor);
  return lines;
}

export function sortCartOrder<T extends {
  lineItems: readonly { id: string; name: string; unitPriceMinor: number }[];
  display: { lines: readonly { lineId: string }[] };
}>(order: T, sortItems: CartSortItems): T {
  const lineItems = sortCartLines(order.lineItems, sortItems);
  if (lineItems === order.lineItems) return order;
  const rank = new Map(lineItems.map((line, index) => [line.id, index]));
  const lines = [...order.display.lines].sort((left, right) =>
    (rank.get(left.lineId) ?? lineItems.length) - (rank.get(right.lineId) ?? lineItems.length));
  return { ...order, lineItems, display: { ...order.display, lines } };
}

const listeners = new Set<() => void>();
export function useCartSettings(storage: SessionStorage | null, baseUrl: string, email: string): {
  settings: CartSettings; save: (next: CartSettings) => void; reset: () => void;
} {
  const [revision, setRevision] = useState(0);
  const settings = useMemo(() => loadCartSettings(storage, baseUrl, email), [storage, baseUrl, email, revision]);
  useEffect(() => {
    const reload = () => setRevision((value) => value + 1);
    reload(); listeners.add(reload);
    return () => { listeners.delete(reload); };
  }, []);
  const save = useCallback((next: CartSettings) => {
    saveCartSettings(storage, baseUrl, next, email); listeners.forEach((listener) => listener());
  }, [storage, baseUrl, email]);
  return { settings, save, reset: useCallback(() => save(DEFAULT_CART_SETTINGS), [save]) };
}
