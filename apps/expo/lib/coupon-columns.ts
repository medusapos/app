import { useCallback, useEffect, useState } from 'react';
import type { SessionStorage } from './session';

export type CouponColumn = 'active' | 'code' | 'amount' | 'type' | 'description' | 'usage' | 'expires';
export const COUPON_COLUMNS: { id: CouponColumn; label: string }[] = [
  { id: 'active', label: 'Active' }, { id: 'code', label: 'Code' },
  { id: 'amount', label: 'Amount' }, { id: 'type', label: 'Type' },
  { id: 'description', label: 'Description' }, { id: 'usage', label: 'Usage' }, { id: 'expires', label: 'Expires' },
];
export type CouponColumnSettings = Record<CouponColumn, boolean>;
export const DEFAULT_COUPON_COLUMNS: CouponColumnSettings = { active: true, code: true, amount: true, type: true, description: true, usage: true, expires: true };
const PREFIX = 'medusapos.coupon-columns.';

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
export function useCouponColumns(storage: SessionStorage | null, baseUrl: string) {
  const [settings, setSettings] = useState(() => loadCouponColumns(storage, baseUrl));
  useEffect(() => {
    const reload = () => setSettings(loadCouponColumns(storage, baseUrl));
    reload(); listeners.add(reload);
    return () => { listeners.delete(reload); };
  }, [storage, baseUrl]);
  const save = useCallback((next: CouponColumnSettings) => {
    saveCouponColumns(storage, baseUrl, next); listeners.forEach((listener) => listener());
  }, [storage, baseUrl]);
  return { settings, save, reset: useCallback(() => save(DEFAULT_COUPON_COLUMNS), [save]) };
}
