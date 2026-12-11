// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { publishCatalogue, useCatalogueSnapshot, withdrawCatalogue, type CatalogueSnapshot } from '../lib/catalogue-snapshot';
import { createPosConnector } from '../lib/pos-connector';

const traits = createPosConnector().traits.product;
function snapshot(owner: CatalogueSnapshot['owner'], baseUrl = 'https://store.test'): CatalogueSnapshot {
  return { owner, baseUrl, products: [], traits, currency: 'EUR', status: 'ready' };
}

afterEach(() => {
  cleanup();
  for (const owner of ['sale', 'products', 'reports', 'health'] as const) withdrawCatalogue(owner);
});

it.each(['reports', 'products', 'sale'] as const)('refuses Health while %s holds the same store', (owner) => {
  const held = snapshot(owner);
  publishCatalogue(held);
  publishCatalogue(snapshot('health'));
  expect(renderHook(useCatalogueSnapshot).result.current).toBe(held);
});

it('lets Reports replace Health', () => {
  const reports = snapshot('reports');
  publishCatalogue(snapshot('health'));
  publishCatalogue(reports);
  expect(renderHook(useCatalogueSnapshot).result.current).toBe(reports);
});

it('accepts Health when nothing is held', () => {
  const health = snapshot('health');
  publishCatalogue(health);
  expect(renderHook(useCatalogueSnapshot).result.current).toBe(health);
});

it('accepts Health for a different store', () => {
  const health = snapshot('health', 'https://other.test');
  publishCatalogue(snapshot('sale'));
  publishCatalogue(health);
  expect(renderHook(useCatalogueSnapshot).result.current).toBe(health);
});

it('lets Products replace Reports but not the reverse', () => {
  const products = snapshot('products');
  publishCatalogue(snapshot('reports'));
  publishCatalogue(products);
  const { result } = renderHook(useCatalogueSnapshot);
  expect(result.current).toBe(products);
  act(() => publishCatalogue(snapshot('reports')));
  expect(result.current).toBe(products);
});
