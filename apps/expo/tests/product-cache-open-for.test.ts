// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { closeProductCaches, onOpenCachesChange, openProductCacheFor, pricedCacheName, registerOpenCache } from '../lib/product-cache';

const baseUrl = 'http://localhost';
const cache = () => ({ close: async () => {}, remove: async () => {} });
afterEach(closeProductCaches);

it('finds the registered cache for its store', () => {
  const db = cache();
  registerOpenCache(pricedCacheName('medusa', baseUrl), db);
  expect(openProductCacheFor('medusa', baseUrl)).toBe(db);
});

it('does not match another store with the same URL prefix', () => {
  registerOpenCache(pricedCacheName('medusa', `${baseUrl}:9000`), cache());
  expect(openProductCacheFor('medusa', baseUrl)).toBeUndefined();
});

it('prefers the most recently registered cache for the store', () => {
  const latest = cache();
  registerOpenCache(pricedCacheName('medusa', baseUrl), cache());
  registerOpenCache(pricedCacheName('medusa', baseUrl, { region_id: 'eu' }), latest);
  expect(openProductCacheFor('medusa', baseUrl)).toBe(latest);
});

it('notifies on register and close until unsubscribed', async () => {
  const listener = vi.fn(() => openProductCacheFor('medusa', baseUrl));
  const unsubscribe = onOpenCachesChange(listener);
  const db = cache();
  const name = pricedCacheName('medusa', baseUrl);
  const close = registerOpenCache(name, db);
  await close();
  unsubscribe();
  await registerOpenCache(name, db)();
  expect(listener.mock.results.map(({ value }) => value)).toEqual([db, undefined]);
});
