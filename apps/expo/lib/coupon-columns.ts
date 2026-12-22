import { useCallback, useEffect, useState } from 'react';
import { useCashierColumnStorage } from './cashier-storage-key';
import { loadColumnOrder } from './column-order';
import type { SessionStorage } from './session';

export type CouponColumn = 'active' | 'code' | 'amount' | 'type' | 'description' | 'usage' | 'expires';
export const COUPON_COLUMNS: { id: CouponColumn; label: string }[] = [
  { id: 'active', label: 'Active' }, { id: 'code', label: 'Code' },
  { id: 'amount', label: 'Amount' }, { id: 'type', label: 'Type' },
  { id: 'description', label: 'Description' }, { id: 'usage', label: 'Usage' }, { id: 'expires', label: 'Expires' },
];
export type CouponColumnSettings = Record<CouponColumn, boolean>;
export const DEFAULT_COUPON_COLUMNS: CouponColumnSettings = { active: true, code: true, amount: true, type: true, description: true, usage: true, expires: true };
export const DEFAULT_COUPON_COLUMN_ORDER = COUPON_COLUMNS.map(({ id }) => id);
const PREFIX = 'medusapos.coupon-columns.';
const ORDER_PREFIX = 'medusapos.coupon-column-order.';

export function loadCouponColumns(storage: SessionStorage | null, baseUrl: string): CouponColumnSettings {
  try {
    const saved: unknown = JSON.parse(storage?.getItem(PREFIX + baseUrl) ?? 'null');
    if (typeof saved !== 'object' || saved === null || Array.isArray(saved)) return DEFAULT_COUPON_COLUMNS;
    const valid = Object.entries(saved).every(([id, on]) =>
      COUPON_COLUMNS.some((column) => column.id === id) && typeof on === 'boolean');
    return valid ? { ...DEFAULT_COUPON_COLUMNS, ...saved, code: true } : DEFAULT_COUPON_COLUMNS;
  } catch { return DEFAULT_COUPON_COLUMNS; }
}

export function saveCouponColumns(storage: SessionStorage | null, baseUrl: string, settings: CouponColumnSettings): void {
  storage?.setItem(PREFIX + baseUrl, JSON.stringify({ ...settings, code: true }));
}

const listeners = new Set<() => void>();
export function useCouponColumns(storeStorage: SessionStorage | null, baseUrl: string, email = '') {
  const storage = useCashierColumnStorage(storeStorage, email);
  const [settings, setSettings] = useState(() => loadCouponColumns(storage, baseUrl));
  const [order, setOrder] = useState(() => loadColumnOrder(storage, ORDER_PREFIX + baseUrl, DEFAULT_COUPON_COLUMN_ORDER));
  useEffect(() => {
    const reload = () => {
      setSettings(loadCouponColumns(storage, baseUrl));
      setOrder(loadColumnOrder(storage, ORDER_PREFIX + baseUrl, DEFAULT_COUPON_COLUMN_ORDER));
    };
    reload(); listeners.add(reload);
    return () => { listeners.delete(reload); };
  }, [storage, baseUrl]);
  const save = useCallback((next: CouponColumnSettings) => {
    saveCouponColumns(storage, baseUrl, next); listeners.forEach((listener) => listener());
  }, [storage, baseUrl]);
  const saveOrder = useCallback((next: CouponColumn[]) => {
    storage?.setItem(ORDER_PREFIX + baseUrl, JSON.stringify(next)); listeners.forEach((listener) => listener());
  }, [storage, baseUrl]);
  const reset = useCallback(() => { save(DEFAULT_COUPON_COLUMNS); saveOrder(DEFAULT_COUPON_COLUMN_ORDER); }, [save, saveOrder]);
  return { settings, save, order, saveOrder, reset };
}
