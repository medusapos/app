import { useEffect, useState } from 'react';
import type { SessionStorage } from './session';

const fields = ['status', 'number', 'customer', 'date', 'payment', 'total'] as const;
export type OrderSortField = typeof fields[number];
export type OrderSort = { field: OrderSortField; dir: 'asc' | 'desc' };
export const isOrderSortField = (field: string): field is OrderSortField => fields.some((id) => id === field);
// v2 opens Orders on Date Created, newest first.
export const DEFAULT_ORDER_SORT: OrderSort = { field: 'date', dir: 'desc' };
const PREFIX = 'medusapos.order-sort.';

export function loadOrderSort(storage: SessionStorage | null, baseUrl: string): OrderSort {
  try {
    const sort = JSON.parse(storage?.getItem(PREFIX + baseUrl) ?? 'null');
    return sort && isOrderSortField(sort.field) && (sort.dir === 'asc' || sort.dir === 'desc') ? sort : DEFAULT_ORDER_SORT;
  } catch { return DEFAULT_ORDER_SORT; }
}

export function saveOrderSort(storage: SessionStorage | null, baseUrl: string, sort: OrderSort) {
  storage?.setItem(PREFIX + baseUrl, JSON.stringify(sort));
}

export function useOrderSort(storage: SessionStorage | null, baseUrl: string) {
  const [sort, setSort] = useState(() => loadOrderSort(storage, baseUrl));
  useEffect(() => { setSort(loadOrderSort(storage, baseUrl)); }, [storage, baseUrl]);
  return [sort, (next: OrderSort) => { saveOrderSort(storage, baseUrl, next); setSort(next); }] as const;
}
