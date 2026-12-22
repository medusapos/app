import { useCallback, useEffect, useState } from 'react';
import { useCashierColumnStorage } from './cashier-storage-key';
import { loadColumnOrder } from './column-order';
import type { SessionStorage } from './session';

export type OrderColumn = 'status' | 'number' | 'customer' | 'customerBilling' | 'customerShipping' | 'billing' | 'shipping' | 'note' | 'date' | 'dateModified' | 'datePaid' | 'createdVia' | 'cashier' | 'register' | 'payment' | 'total' | 'receipt' | 'actions' | 'totalPayment';
export const ORDER_COLUMNS: { id: OrderColumn; label: string; parent?: OrderColumn }[] = [
  { id: 'status', label: 'Status' }, { id: 'number', label: 'Order Number' }, { id: 'customer', label: 'Customer' },
  { id: 'customerBilling', label: 'Billing Address', parent: 'customer' }, { id: 'customerShipping', label: 'Shipping Address', parent: 'customer' },
  { id: 'billing', label: 'Billing Address' },
  { id: 'shipping', label: 'Shipping Address' }, { id: 'note', label: 'Customer Note' },
  { id: 'date', label: 'Date Created' }, { id: 'dateModified', label: 'Date Modified' }, { id: 'datePaid', label: 'Date paid' },
  { id: 'createdVia', label: 'Created Via' }, { id: 'cashier', label: 'Cashier' }, { id: 'register', label: 'Register' },
  { id: 'payment', label: 'Payment Method' }, { id: 'total', label: 'Total' }, { id: 'receipt', label: 'Receipt' },
  { id: 'actions', label: 'Actions' },
  { id: 'totalPayment', label: 'Payment Method', parent: 'total' },
];
export type OrderColumnSettings = Record<OrderColumn, boolean>;
// v2 shows Billing Address and Customer Note by default, but neither address under Customer.
export const DEFAULT_ORDER_COLUMNS: OrderColumnSettings = {
  status: true, number: true, customer: true, customerBilling: false, customerShipping: false, billing: true, note: true, date: true, createdVia: true, cashier: true, payment: true, total: true, actions: true,
  // v2 has Shipping Address, Date Modified, Date paid, Register and Receipt off at first.
  shipping: false, dateModified: false, datePaid: false, register: false, receipt: false,
  // v2's Total › Payment Method starts off.
  totalPayment: false,
};
const PREFIX = 'medusapos.order-columns.';
const ORDER_PREFIX = 'medusapos.order-column-order.';
export type OrderedColumn = Exclude<OrderColumn, 'customerBilling' | 'customerShipping' | 'totalPayment'>;
export const DEFAULT_ORDER_COLUMN_ORDER = ORDER_COLUMNS.filter((column): column is { id: OrderedColumn; label: string } => !column.parent).map(({ id }) => id);

export function loadOrderColumns(storage: SessionStorage | null, baseUrl: string): OrderColumnSettings {
  try {
    const value: unknown = JSON.parse(storage?.getItem(PREFIX + baseUrl) ?? 'null');
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return DEFAULT_ORDER_COLUMNS;
    const valid = Object.entries(value).every(([id, on]) => ORDER_COLUMNS.some((column) => column.id === id) && typeof on === 'boolean');
    return valid ? { ...DEFAULT_ORDER_COLUMNS, ...value } : DEFAULT_ORDER_COLUMNS;
  } catch { return DEFAULT_ORDER_COLUMNS; }
}

export function saveOrderColumns(storage: SessionStorage | null, baseUrl: string, settings: OrderColumnSettings): void {
  storage?.setItem(PREFIX + baseUrl, JSON.stringify(settings));
}

const listeners = new Set<() => void>();
export function useOrderColumns(storeStorage: SessionStorage | null, baseUrl: string, email = '') {
  const storage = useCashierColumnStorage(storeStorage, email);
  const [settings, setSettings] = useState(() => loadOrderColumns(storage, baseUrl));
  const [order, setOrder] = useState(() => loadColumnOrder(storage, ORDER_PREFIX + baseUrl, DEFAULT_ORDER_COLUMN_ORDER));
  useEffect(() => {
    const reload = () => {
      setSettings(loadOrderColumns(storage, baseUrl));
      setOrder(loadColumnOrder(storage, ORDER_PREFIX + baseUrl, DEFAULT_ORDER_COLUMN_ORDER));
    };
    reload(); listeners.add(reload);
    return () => { listeners.delete(reload); };
  }, [storage, baseUrl]);
  const save = useCallback((next: OrderColumnSettings) => {
    saveOrderColumns(storage, baseUrl, next); listeners.forEach((listener) => listener());
  }, [storage, baseUrl]);
  const saveOrder = useCallback((next: OrderedColumn[]) => {
    storage?.setItem(ORDER_PREFIX + baseUrl, JSON.stringify(next)); listeners.forEach((listener) => listener());
  }, [storage, baseUrl]);
  const reset = useCallback(() => { save(DEFAULT_ORDER_COLUMNS); saveOrder(DEFAULT_ORDER_COLUMN_ORDER); }, [save, saveOrder]);
  return { settings, save, order, saveOrder, reset };
}
