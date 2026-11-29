import { medusaProductTraits } from '@tallyui/connector-medusa';
import type { ProductTraits } from '@tallyui/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isOnSale, loadSaleFilters, loadSaleInStock, NO_SALE_FILTERS, saleTerms, saveSaleFilters, saveSaleInStock, type SaleFilters } from './sale-filters';
import type { SessionStorage } from './session';

const traits = medusaProductTraits as ProductTraits<unknown>;
const store = 'https://store.test';
const key = `medusapos.sale-filters.${store}`;

function memory(entries: [string, string][] = []): SessionStorage & { data: Map<string, string> } {
  const data = new Map(entries);
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => { data.set(k, v); }, removeItem: (k) => { data.delete(k); } };
}

describe('loadSaleFilters', () => {
  it('gives no picks for no storage, nothing stored, corrupt JSON, an array, null and a string', () => {
    expect(loadSaleFilters(null, store)).toEqual(NO_SALE_FILTERS);
    expect(loadSaleFilters(memory(), store)).toEqual(NO_SALE_FILTERS);
    for (const raw of ['{not json', '[true, "t1"]', 'null', '"t1"', '7']) {
      expect(loadSaleFilters(memory([[key, raw]]), store)).toEqual(NO_SALE_FILTERS);
    }
  });

  it('reads a stored choice back', () => {
    const picks: SaleFilters = { onSale: true, tag: 'ptag_organic', collection: 'pcol_featured' };
    const storage = memory();
    saveSaleFilters(storage, store, picks);
    expect(loadSaleFilters(storage, store)).toEqual(picks);
  });

  it('defaults each wrongly typed field on its own and keeps the others', () => {
    const load = (value: object) => loadSaleFilters(memory([[key, JSON.stringify(value)]]), store);
    const good = { onSale: true, tag: 't1', collection: 'c1' };
    expect(load({ ...good, onSale: 'yes' })).toEqual({ onSale: false, tag: 't1', collection: 'c1' });
    expect(load({ ...good, onSale: 1 })).toEqual({ onSale: false, tag: 't1', collection: 'c1' });
    expect(load({ ...good, tag: 7 })).toEqual({ onSale: true, tag: null, collection: 'c1' });
    expect(load({ ...good, tag: '' })).toEqual({ onSale: true, tag: null, collection: 'c1' });
    expect(load({ ...good, collection: { id: 'c1' } })).toEqual({ onSale: true, tag: 't1', collection: null });
    expect(load({ onSale: true })).toEqual({ onSale: true, tag: null, collection: null });
  });

  it('keeps two stores apart', () => {
    const storage = memory();
    saveSaleFilters(storage, store, { onSale: false, tag: 't1', collection: null });
    saveSaleFilters(storage, 'https://other.test', { onSale: true, tag: null, collection: 'c2' });
    expect(loadSaleFilters(storage, store)).toEqual({ onSale: false, tag: 't1', collection: null });
    expect(loadSaleFilters(storage, 'https://other.test')).toEqual({ onSale: true, tag: null, collection: 'c2' });
    expect([...storage.data.keys()].sort()).toEqual([`medusapos.sale-filters.https://other.test`, key]);
  });
});

describe('saveSaleFilters', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('warns and never throws when the storage throws', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const storage = { ...memory(), setItem: () => { throw new Error('QuotaExceededError'); } };
    expect(() => saveSaleFilters(storage, store, { onSale: true, tag: null, collection: null })).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(() => saveSaleFilters(null, store, NO_SALE_FILTERS)).not.toThrow();
  });
});

describe('loadSaleInStock / saveSaleInStock', () => {
  const stockKey = `medusapos.sale-in-stock.${store}`;
  afterEach(() => { vi.restoreAllMocks(); });

  it('starts off for missing storage, missing values, corrupt JSON and non-booleans', () => {
    expect(loadSaleInStock(null, store)).toBe(false);
    expect(loadSaleInStock(memory(), store)).toBe(false);
    for (const raw of ['{not json', '"true"', '1']) {
      expect(loadSaleInStock(memory([[stockKey, raw]]), store)).toBe(false);
    }
  });

  it('keeps true and false per store without changing the other Sale pills', () => {
    const picks = JSON.stringify({ onSale: true, tag: 't1', collection: null });
    const storage = memory([[key, picks]]);
    const other = 'https://other.test';
    saveSaleInStock(storage, store, true);
    expect(loadSaleInStock(storage, store)).toBe(true);
    expect(loadSaleInStock(storage, other)).toBe(false);
    saveSaleInStock(storage, other, true);
    saveSaleInStock(storage, store, false);
    expect(storage.getItem(stockKey)).toBe('false');
    expect(loadSaleInStock(storage, store)).toBe(false);
    expect(loadSaleInStock(storage, other)).toBe(true);
    expect(storage.getItem(key)).toBe(picks);
  });

  it('does nothing without storage and warns once when writing fails', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() => saveSaleInStock(null, store, true)).not.toThrow();
    expect(warn).not.toHaveBeenCalled();
    const storage = { ...memory(), setItem: () => { throw new Error('QuotaExceededError'); } };
    expect(() => saveSaleInStock(storage, store, true)).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

// A Medusa calculated price: `sale` below `amount` from a sale price list.
const priced = (amount: number, sale?: number, currency = 'eur') => ({ calculated_price: { currency_code: currency,
  original_amount: amount, calculated_amount: sale ?? amount, calculated_price: { price_list_type: sale === undefined ? null : 'sale' } } });
type Variant = Record<string, unknown>;
const product = (id: string, title: string, variants: Variant[], extra: Record<string, unknown> = {}) => ({ id, title, status: 'published',
  variants: variants.map((variant, i) => ({ id: `${id}-${i}`, title: `V${i}`, sku: `${id.toUpperCase()}-${i}`, ...priced(10), ...variant })), ...extra });

describe('isOnSale', () => {
  it('is true for a sale price, false for none', () => {
    expect(isOnSale(product('a', 'A', [priced(10, 8)]), traits, 'EUR')).toBe(true);
    expect(isOnSale(product('a', 'A', [priced(10)]), traits, 'EUR')).toBe(false);
    expect(isOnSale(product('a', 'A', [{ calculated_price: undefined, prices: [{ amount: 10, currency_code: 'eur' }] }]), traits, 'EUR')).toBe(false);
  });

  it('is true when only the second variant is on sale', () => {
    expect(isOnSale(product('a', 'A', [priced(10), priced(20, 15)]), traits, 'EUR')).toBe(true);
  });

  it('is false when the sale is in another currency only', () => {
    expect(isOnSale(product('a', 'A', [priced(10, 8, 'usd')]), traits, 'EUR')).toBe(false);
    expect(isOnSale(product('a', 'A', [priced(10, 8, 'usd')]), traits, 'USD')).toBe(true);
  });
});

describe('saleTerms', () => {
  const product = { tags: [{ id: 'organic', value: 'Organic' }, { id: 'seasonal', value: 'Seasonal' }], collection_id: 'featured' };
  const tags = [{ group: 'tag', groupName: 'Tag', id: 'organic', name: 'Organic' },
    { group: 'tag', groupName: 'Tag', id: 'seasonal', name: 'Seasonal' }];

  it('lists the tags followed by the titled collection', () => {
    expect(saleTerms(product, new Map([['featured', 'Featured']]))).toEqual([...tags,
      { group: 'collection', groupName: 'Collection', id: 'featured', name: 'Featured' }]);
  });

  it('omits a collection without a known title', () => {
    expect(saleTerms(product, new Map())).toEqual(tags);
  });
});
