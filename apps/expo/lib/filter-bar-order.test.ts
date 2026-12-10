import { expect, it } from 'vitest';
import { DEFAULT_FILTER_BAR_ORDER, loadFilterBarOrder, saveFilterBarOrder } from './filter-bar-order';

function memoryStorage() {
  const items = new Map<string, string>();
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => { items.set(key, value); },
    removeItem: (key: string) => { items.delete(key); },
  };
}

it('keeps the order per store: a second store gets the default', () => {
  const storage = memoryStorage();
  saveFilterBarOrder(storage, 'https://store.test', ['collection', 'onSale', 'tag', 'inStock']);
  expect(loadFilterBarOrder(storage, 'https://store.test')).toEqual(['collection', 'onSale', 'tag', 'inStock']);
  expect(loadFilterBarOrder(storage, 'https://other.test')).toEqual(DEFAULT_FILTER_BAR_ORDER);
  expect(DEFAULT_FILTER_BAR_ORDER).toEqual(['inStock', 'onSale', 'tag', 'collection']);
});

it('drops unknown and repeated ids, appends missing ids in default order, and reads garbage as the default', () => {
  const storage = memoryStorage();
  const key = 'medusapos.filter-bar-order.https://store.test';
  storage.setItem(key, JSON.stringify(['tag', 'bogus', 'tag', 'onSale']));
  expect(loadFilterBarOrder(storage, 'https://store.test')).toEqual(['tag', 'onSale', 'inStock', 'collection']);
  storage.setItem(key, '{not json');
  expect(loadFilterBarOrder(storage, 'https://store.test')).toEqual(DEFAULT_FILTER_BAR_ORDER);
  storage.setItem(key, JSON.stringify({ order: ['tag'] }));
  expect(loadFilterBarOrder(storage, 'https://store.test')).toEqual(DEFAULT_FILTER_BAR_ORDER);
  expect(loadFilterBarOrder(null, 'https://store.test')).toEqual(DEFAULT_FILTER_BAR_ORDER);
});
