import { afterEach, expect, it } from 'vitest';
import { loadAreaSort, saveAreaSort } from './area-sort';
import type { SessionStorage } from './session';

const baseUrl = 'https://store.test';
const fallback = { field: 'name', dir: 'asc' } as const;
const choice = { field: 'sku', dir: 'desc' } as const;
const isField = (field: string) => field === 'name' || field === 'sku';
const values = new Map<string, string>();
const storage: SessionStorage = { getItem: (key) => values.get(key) ?? null,
  setItem: (key, value) => { values.set(key, value); }, removeItem: (key) => { values.delete(key); } };
const load = () => loadAreaSort(storage, baseUrl, 'products', fallback, isField);
afterEach(() => values.clear());

it('uses the fallback when the item is missing', () => {
  expect(load()).toEqual(fallback);
});

it.each([
  ['bad JSON', '{'],
  ['an unknown field', '{"field":"price","dir":"asc"}'],
  ['a bad direction', '{"field":"sku","dir":"up"}'],
])('uses the fallback for %s', (_, raw) => {
  storage.setItem(`medusapos.products-sort.${baseUrl}`, raw);
  expect(load()).toEqual(fallback);
});

it('round-trips the choice only for the same store and area', () => {
  saveAreaSort(storage, baseUrl, 'products', choice);
  expect(load()).toEqual(choice);
  expect(loadAreaSort(storage, baseUrl, 'customers', fallback, isField)).toEqual(fallback);
  expect(loadAreaSort(storage, 'https://other.test', 'products', fallback, isField)).toEqual(fallback);
});

it('keeps a cleared sort as null', () => {
  saveAreaSort(storage, baseUrl, 'products', null);
  expect(storage.getItem(`medusapos.products-sort.${baseUrl}`)).toBe('null');
  expect(load()).toBeNull();
});
