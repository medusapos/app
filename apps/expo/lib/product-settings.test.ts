// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_CATALOGUE_TABLE_COLUMNS, DEFAULT_TILE_FIELDS } from '@tallyui/pos';
import { DEFAULT_PRODUCT_SETTINGS, loadProductSettings, saveProductSettings, useProductSettings } from './product-settings';

function fakeStorage() {
  const store = new Map<string, string>();
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
  };
}
afterEach(cleanup);
const tableColumns = DEFAULT_CATALOGUE_TABLE_COLUMNS;

describe('product-settings', () => {
  it('round-trips settings under a separate key per store', () => {
    const storage = fakeStorage();
    const tileFields = { ...DEFAULT_TILE_FIELDS, price: false, sku: true };
    saveProductSettings(storage, 'https://a.test', { variations: 'popover', tileFields, browse: 'chips', tableColumns, filterBar: { hidden: [] } });
    expect(JSON.parse(storage.getItem('medusapos.product-settings.https://a.test')!)).toEqual({ variations: 'popover', tileFields, browse: 'chips', tableColumns, filterBar: { hidden: [] } });
    expect(loadProductSettings(storage, 'https://a.test')).toEqual({ variations: 'popover', tileFields, browse: 'chips', tableColumns, filterBar: { hidden: [] } });
    expect(loadProductSettings(storage, 'https://b.test')).toEqual(DEFAULT_PRODUCT_SETTINGS);
  });

  it('loads a value saved before Tile Fields with its variations and the default tile fields', () => {
    const storage = fakeStorage();
    storage.setItem('medusapos.product-settings.https://a.test', '{"variations":"popover"}');
    expect(loadProductSettings(storage, 'https://a.test')).toEqual({ variations: 'popover', tileFields: DEFAULT_TILE_FIELDS, browse: 'chips', tableColumns, filterBar: { hidden: [] } });
  });

  it('loads a value saved before Browse by with its variations and tile fields, on product tiles', () => {
    const storage = fakeStorage();
    const tileFields = { ...DEFAULT_TILE_FIELDS, price: false };
    storage.setItem('medusapos.product-settings.https://a.test', JSON.stringify({ variations: 'popover', tileFields }));
    expect(loadProductSettings(storage, 'https://a.test')).toEqual({ variations: 'popover', tileFields, browse: 'chips', tableColumns, filterBar: { hidden: [] } });
  });

  it('round-trips Browse by Categories per store', () => {
    const storage = fakeStorage();
    storage.setItem('medusapos.product-settings.https://a.test', '{"browse":"tiles"}');
    const tiles = loadProductSettings(storage, 'https://a.test');
    expect(tiles).toEqual({ ...DEFAULT_PRODUCT_SETTINGS, browse: 'tiles' });
    saveProductSettings(storage, 'https://a.test', tiles);
    expect(loadProductSettings(storage, 'https://a.test').browse).toBe('tiles');
    expect(loadProductSettings(storage, 'https://b.test').browse).toBe('tiles');
  });

  it('opens a new device on category tiles and keeps the chips start a stored device had (D3)', () => {
    const storage = fakeStorage();
    const key = 'medusapos.product-settings.https://a.test';
    expect(loadProductSettings(storage, 'https://a.test').browse).toBe('tiles');
    for (const [raw, browse] of [['not json', 'tiles'], ['{"variations":"popover"}', 'chips'], ['{"browse":"chips"}', 'chips'], ['{"browse":"tiles"}', 'tiles']]) {
      storage.setItem(key, raw);
      expect(loadProductSettings(storage, 'https://a.test').browse).toBe(browse);
    }
  });

  it('loads a value saved before Columns with its other fields and v2\'s column defaults', () => {
    const storage = fakeStorage();
    const tileFields = { ...DEFAULT_TILE_FIELDS, price: false };
    storage.setItem('medusapos.product-settings.https://a.test', JSON.stringify({ variations: 'popover', tileFields, browse: 'tiles' }));
    expect(loadProductSettings(storage, 'https://a.test')).toEqual({ variations: 'popover', tileFields, browse: 'tiles', tableColumns: DEFAULT_CATALOGUE_TABLE_COLUMNS, filterBar: { hidden: [] } });
    expect(DEFAULT_CATALOGUE_TABLE_COLUMNS).toEqual({
      show: { sku: false, barcode: false, type: false, stock: false, category: false },
      underName: { stock: true, sku: false, barcode: false, categories: true },
    });
  });

  it('reloads a saved SKU column per store, and fills a partial tableColumns from the defaults', () => {
    const storage = fakeStorage();
    const withSku = { ...DEFAULT_PRODUCT_SETTINGS, tableColumns: { ...tableColumns, show: { ...tableColumns.show, sku: true } } };
    saveProductSettings(storage, 'https://a.test', withSku);
    expect(loadProductSettings(storage, 'https://a.test')).toEqual(withSku);
    expect(loadProductSettings(storage, 'https://a.test').tableColumns.show.sku).toBe(true);
    expect(loadProductSettings(storage, 'https://b.test').tableColumns).toEqual(DEFAULT_CATALOGUE_TABLE_COLUMNS);
    storage.setItem('medusapos.product-settings.https://a.test', '{"tableColumns":{"show":{"type":true}}}');
    expect(loadProductSettings(storage, 'https://a.test').tableColumns).toEqual({ ...tableColumns, show: { ...tableColumns.show, type: true } });
  });

  it('fills a partial tileFields from the defaults', () => {
    const storage = fakeStorage();
    storage.setItem('medusapos.product-settings.https://a.test', '{"tileFields":{"price":false}}');
    expect(loadProductSettings(storage, 'https://a.test')).toEqual({ variations: 'list', tileFields: { ...DEFAULT_TILE_FIELDS, price: false }, browse: 'chips', tableColumns, filterBar: { hidden: [] } });
  });

  it('keeps only known filter bar ids, each once', () => {
    const storage = fakeStorage();
    storage.setItem('medusapos.product-settings.https://a.test', JSON.stringify({ browse: 'tiles', filterBar: { hidden: ['onSale', 'bogus', 'onSale'] } }));
    expect(loadProductSettings(storage, 'https://a.test').filterBar.hidden).toEqual(['onSale']);
    expect(loadProductSettings(storage, 'https://a.test').browse).toBe('tiles');
  });

  it('loads a value saved before the filter bar with nothing hidden and its other fields kept', () => {
    const storage = fakeStorage();
    const tileFields = { ...DEFAULT_TILE_FIELDS, price: false };
    storage.setItem('medusapos.product-settings.https://a.test', JSON.stringify({ variations: 'popover', tileFields, browse: 'tiles', tableColumns }));
    expect(loadProductSettings(storage, 'https://a.test')).toEqual({ variations: 'popover', tileFields, browse: 'tiles', tableColumns, filterBar: { hidden: [] } });
    storage.setItem('medusapos.product-settings.https://a.test', JSON.stringify({ browse: 'tiles', filterBar: 'x' }));
    expect(loadProductSettings(storage, 'https://a.test')).toEqual({ ...DEFAULT_PRODUCT_SETTINGS, browse: 'tiles' });
  });

  it.each([null, 'not json', 'null', '[]', '"popover"'])('defaults on missing or corrupt data: %s', (raw) => {
    const storage = fakeStorage();
    if (raw !== null) storage.setItem('medusapos.product-settings.https://a.test', raw);
    expect(loadProductSettings(storage, 'https://a.test')).toEqual(DEFAULT_PRODUCT_SETTINGS);
    expect(loadProductSettings(null, 'https://a.test')).toEqual(DEFAULT_PRODUCT_SETTINGS);
  });

  it.each(['{}', '{"variations":"unknown"}', '{"tileFields":[]}', '{"tileFields":"x"}', '{"browse":"x"}', '{"browse":true}', '{"tableColumns":[]}', '{"tableColumns":"x"}'])('defaults each unknown field of a stored object, on the chips start: %s', (raw) => {
    const storage = fakeStorage();
    storage.setItem('medusapos.product-settings.https://a.test', raw);
    expect(loadProductSettings(storage, 'https://a.test')).toEqual({ ...DEFAULT_PRODUCT_SETTINGS, browse: 'chips' });
  });

  it('saves and resets every mounted reader', () => {
    const storage = fakeStorage();
    const first = renderHook(() => useProductSettings(storage, 'https://a.test'));
    const second = renderHook(() => useProductSettings(storage, 'https://a.test'));
    act(() => first.result.current.save({ variations: 'popover', tileFields: DEFAULT_TILE_FIELDS, browse: 'tiles', tableColumns, filterBar: { hidden: [] } }));
    expect(second.result.current.settings).toEqual({ variations: 'popover', tileFields: DEFAULT_TILE_FIELDS, browse: 'tiles', tableColumns, filterBar: { hidden: [] } });
    act(() => second.result.current.reset());
    expect(first.result.current.settings).toEqual(DEFAULT_PRODUCT_SETTINGS);
    expect(second.result.current.settings).toEqual(DEFAULT_PRODUCT_SETTINGS);
    expect(loadProductSettings(storage, 'https://a.test')).toEqual(DEFAULT_PRODUCT_SETTINGS);
    expect(loadProductSettings(storage, 'https://a.test').browse).toBe('tiles');
  });
});
