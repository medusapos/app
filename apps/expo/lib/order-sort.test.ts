import { afterEach, expect, it } from 'vitest';
import { DEFAULT_ORDER_SORT, loadOrderSort, saveOrderSort } from './order-sort';
import type { SessionStorage } from './session';

const baseUrl = 'https://a.test';
const choice = { field: 'number', dir: 'asc' } as const;
const values = new Map<string, string>();
const storage: SessionStorage = { getItem: (key) => values.get(key) ?? null,
  setItem: (key, value) => { values.set(key, value); }, removeItem: (key) => { values.delete(key); } };
afterEach(() => values.clear());

it('opens on Date Created, newest first', () => {
  expect(loadOrderSort(storage, baseUrl)).toEqual({ field: 'date', dir: 'desc' });
});

it('round-trips the choice per store', () => {
  saveOrderSort(storage, baseUrl, choice);
  expect(loadOrderSort(storage, baseUrl)).toEqual(choice);
  expect(loadOrderSort(storage, 'https://b.test')).toEqual(DEFAULT_ORDER_SORT);
});

it.each(['{', '{"field":"cashier","dir":"asc"}', '{"field":"date","dir":"up"}'])('rejects invalid stored sort %s', (raw) => {
  storage.setItem('medusapos.order-sort.' + baseUrl, raw);
  expect(loadOrderSort(storage, baseUrl)).toEqual(DEFAULT_ORDER_SORT);
});
