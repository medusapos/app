import { useCallback, useEffect, useState } from 'react';
import { useCashierColumnStorage } from './cashier-storage-key';
import { loadColumnOrder } from './column-order';
import type { SessionStorage } from './session';

export type CustomerColumn = 'avatar' | 'id' | 'firstName' | 'lastName' | 'email' | 'billing' | 'shipping' | 'createdAt' | 'actions';
export const CUSTOMER_COLUMNS: { id: CustomerColumn; label: string }[] = [
  { id: 'avatar', label: 'Image' }, { id: 'id', label: 'ID' }, { id: 'firstName', label: 'First Name' },
  { id: 'lastName', label: 'Last Name' }, { id: 'email', label: 'Email' }, { id: 'billing', label: 'Billing Address' },
  { id: 'shipping', label: 'Shipping Address' }, { id: 'createdAt', label: 'Date Created' }, { id: 'actions', label: 'Actions' },
];
export type CustomerColumnSettings = Record<CustomerColumn, boolean>;
export const DEFAULT_CUSTOMER_COLUMNS: CustomerColumnSettings = { avatar: true, id: false, firstName: true, lastName: true, email: true, billing: true, shipping: false, createdAt: true, actions: true };
export const DEFAULT_CUSTOMER_COLUMN_ORDER = CUSTOMER_COLUMNS.map(({ id }) => id);
const PREFIX = 'medusapos.customer-columns.';
const ORDER_PREFIX = 'medusapos.customer-column-order.';

const anyShown = (settings: CustomerColumnSettings) => CUSTOMER_COLUMNS.some(({ id }) => id !== 'actions' && settings[id]);

export function loadCustomerColumns(storage: SessionStorage | null, baseUrl: string): CustomerColumnSettings {
  try {
    const value: unknown = JSON.parse(storage?.getItem(PREFIX + baseUrl) ?? 'null');
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return DEFAULT_CUSTOMER_COLUMNS;
    const valid = Object.entries(value).every(([id, on]) =>
      CUSTOMER_COLUMNS.some((column) => column.id === id) && typeof on === 'boolean');
    // Keep Date created hidden for layouts saved before the column existed.
    const settings = { ...DEFAULT_CUSTOMER_COLUMNS, createdAt: false, ...(value as Partial<CustomerColumnSettings>) };
    return valid && anyShown(settings) ? settings : DEFAULT_CUSTOMER_COLUMNS;
  } catch { return DEFAULT_CUSTOMER_COLUMNS; }
}

export function saveCustomerColumns(storage: SessionStorage | null, baseUrl: string, settings: CustomerColumnSettings): void {
  if (!anyShown(settings)) throw new Error('At least one column must show.');
  storage?.setItem(PREFIX + baseUrl, JSON.stringify(settings));
}

const listeners = new Set<() => void>();
export function useCustomerColumns(storeStorage: SessionStorage | null, baseUrl: string, email = '') {
  const storage = useCashierColumnStorage(storeStorage, email);
  const [settings, setSettings] = useState(() => loadCustomerColumns(storage, baseUrl));
  const [order, setOrder] = useState(() => loadColumnOrder(storage, ORDER_PREFIX + baseUrl, DEFAULT_CUSTOMER_COLUMN_ORDER));
  useEffect(() => {
    const reload = () => {
      setSettings(loadCustomerColumns(storage, baseUrl));
      setOrder(loadColumnOrder(storage, ORDER_PREFIX + baseUrl, DEFAULT_CUSTOMER_COLUMN_ORDER));
    };
    reload(); listeners.add(reload);
    return () => { listeners.delete(reload); };
  }, [storage, baseUrl]);
  const save = useCallback((next: CustomerColumnSettings) => {
    saveCustomerColumns(storage, baseUrl, next); listeners.forEach((listener) => listener());
  }, [storage, baseUrl]);
  const saveOrder = useCallback((next: CustomerColumn[]) => {
    storage?.setItem(ORDER_PREFIX + baseUrl, JSON.stringify(next)); listeners.forEach((listener) => listener());
  }, [storage, baseUrl]);
  const reset = useCallback(() => { save(DEFAULT_CUSTOMER_COLUMNS); saveOrder(DEFAULT_CUSTOMER_COLUMN_ORDER); }, [save, saveOrder]);
  return { settings, save, order, saveOrder, reset };
}
