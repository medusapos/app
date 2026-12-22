import { describe, expect, it, vi } from 'vitest';
import type { ProductTraits, VariantSummary } from '@tallyui/core';
import {
  filterProductAreaRows, filterProductAreaRowsByCategory, filterProductAreaRowsByCollection, filterProductAreaRowsByTag, filterProductAreaRowsByStockStatus,
  filterProductAreaRowsOnSale, listProductCollections, listProductTags, loadProductsAreaCategory, loadProductsAreaTag, productAreaItems, productAreaPlaceItems, productAreaProducts, productAreaRows,
  productAreaStockLine, productCollectionIds, productOptionLines, productTags, productTypeIds, productTypeValue, PRODUCTS_VARIATIONS, saveProductsAreaCategory,
  filterPlaceRowsByOptions, variantAttributes, variationsFooterAt,
  saveProductsAreaTag, STOCK_STATUS_DOTS, type ProductAreaItem, type ProductAreaRow,
} from './products-area';
import type { SessionStorage } from './session';

type Doc = { id: string; title: string; variants: VariantSummary[]; categories?: { id: string; name: string }[]; thumbnail?: string;
  tags?: unknown };
const traits = {
  getName: (doc: Doc) => doc.title,
  getImageUrl: (doc: Doc) => doc.thumbnail,
  getVariantCount: (doc: Doc) => doc.variants.length,
  getVariants: (doc: Doc) => doc.variants,
  getCategories: (doc: Doc) => doc.categories ?? [],
  getCategoryNames: (doc: Doc) => (doc.categories ?? []).map((category) => category.name),
} as unknown as ProductTraits;
const eur = (amount: number) => [{ amount, currency: 'EUR', kind: 'base' as const }];

describe('productAreaRows', () => {
  it('gives one row per variant: name, SKU, price and stock quantity', () => {
    const shirt: Doc = { id: 'shirt', title: 'Shirt', variants: [
      { id: 'shirt-one', title: 'One size', sku: 'SHIRT', barcode: '5012345678900', prices: eur(1250),
        stock: { status: 'in_stock', quantity: 7 } },
    ] };
    const mug: Doc = { id: 'mug', title: 'Mug', variants: [
      { id: 'mug-a', title: 'A', sku: 'MUG-A', prices: eur(500), stock: { status: 'in_stock', quantity: 3 } },
      { id: 'mug-b', title: 'B', sku: 'MUG-B', prices: eur(600), stock: { status: 'out_of_stock', quantity: 0 } },
    ] };
    expect(productAreaRows([shirt, mug], traits, 'EUR')).toEqual([
      { id: 'shirt-one', name: 'Shirt', sku: 'SHIRT', barcode: '5012345678900', price: '€12.50', stock: '7', stockStatus: 'in_stock',
        stockValue: 7, priceValue: 1250,
        categories: '', categoryIds: [], tagIds: [], collectionId: null, regularPrice: '€12.50', salePrice: '', onSale: false,
        type: '', attributes: '', createdAt: '', updatedAt: '' },
      { id: 'mug-a', name: 'Mug · A', sku: 'MUG-A', barcode: '', price: '€5.00', stock: '3', stockStatus: 'in_stock', categories: '',
        stockValue: 3, priceValue: 500,
        categoryIds: [], tagIds: [], collectionId: null, regularPrice: '€5.00', salePrice: '', onSale: false, type: '', attributes: '', createdAt: '', updatedAt: '' },
      { id: 'mug-b', name: 'Mug · B', sku: 'MUG-B', barcode: '', price: '€6.00', stock: '0', stockStatus: 'out_of_stock', categories: '',
        stockValue: 0, priceValue: 600,
        categoryIds: [], tagIds: [], collectionId: null, regularPrice: '€6.00', salePrice: '', onSale: false, type: '', attributes: '', createdAt: '', updatedAt: '' },
    ]);
  });

  it('labels untracked stock by status', () => {
    const statuses = ['in_stock', 'out_of_stock', 'backorder', 'unknown'] as const;
    const doc: Doc = { id: 'p', title: 'P', variants: statuses.map((status) => ({ id: status, title: status, sku: status,
      prices: eur(100), stock: { status } })) };
    expect(productAreaRows([doc], traits, 'EUR').map((row) => row.stock))
      .toEqual(['In stock', 'Out of stock', 'On backorder', '—']);
  });

  it('shows a missing SKU as empty and a missing price as a dash', () => {
    const doc: Doc = { id: 'p', title: 'Plain', variants: [{ id: 'v', prices: [], stock: { status: 'unknown' } }] };
    expect(productAreaRows([doc], traits, 'EUR')).toEqual([{ id: 'v', name: 'Plain', sku: '', barcode: '', price: '—',
      stockValue: undefined, priceValue: undefined,
      stock: '—', stockStatus: 'unknown', categories: '', categoryIds: [], tagIds: [], collectionId: null, regularPrice: '—', salePrice: '', onSale: false,
      type: '', attributes: '', createdAt: '', updatedAt: '' }]);
  });

  it("gives each row its stock status and its product's categories", () => {
    const both: Doc = { id: 'b', title: 'Both', categories: [{ id: 'c1', name: 'Drinks' }, { id: 'c2', name: 'Food' }], variants: [
      { id: 'b-1', prices: eur(100), stock: { status: 'backorder' } },
    ] };
    const none: Doc = { id: 'n', title: 'None', variants: [{ id: 'n-1', prices: eur(100), stock: { status: 'out_of_stock', quantity: 0 } }] };
    expect(productAreaRows([both, none], traits, 'EUR').map(({ id, stockStatus, categories, categoryIds }) =>
      ({ id, stockStatus, categories, categoryIds }))).toEqual([
      { id: 'b-1', stockStatus: 'backorder', categories: 'Drinks, Food', categoryIds: ['c1', 'c2'] },
      { id: 'n-1', stockStatus: 'out_of_stock', categories: '', categoryIds: [] },
    ]);
  });

  it("gives every variant row its product's thumbnail, and none without one", () => {
    const mug: Doc = { id: 'mug', title: 'Mug', thumbnail: 'https://img.test/mug.png', variants: [
      { id: 'mug-a', title: 'A', prices: eur(500), stock: { status: 'in_stock' } },
      { id: 'mug-b', title: 'B', prices: eur(600), stock: { status: 'in_stock' } },
    ] };
    const plain: Doc = { id: 'p', title: 'Plain', variants: [{ id: 'p-1', prices: eur(100), stock: { status: 'in_stock' } }] };
    expect(productAreaRows([mug, plain], traits, 'EUR').map(({ id, imageUrl }) => ({ id, imageUrl }))).toEqual([
      { id: 'mug-a', imageUrl: 'https://img.test/mug.png' },
      { id: 'mug-b', imageUrl: 'https://img.test/mug.png' },
      { id: 'p-1', imageUrl: undefined },
    ]);
    expect(productAreaRows([plain], traits, 'EUR')[0].imageUrl).toBeUndefined();
  });

  it("gives a sale variant v2's regular price, its sale price and onSale; a base-only sibling has no sale", () => {
    const mug: Doc = { id: 'mug', title: 'Mug', variants: [
      { id: 'mug-a', title: 'A', prices: [{ amount: 1000, currency: 'EUR', kind: 'base' }, { amount: 800, currency: 'EUR', kind: 'sale' }],
        stock: { status: 'in_stock' } },
      { id: 'mug-b', title: 'B', prices: eur(600), stock: { status: 'in_stock' } },
    ] };
    expect(productAreaRows([mug], traits, 'EUR').map(({ id, price, regularPrice, salePrice, onSale }) =>
      ({ id, price, regularPrice, salePrice, onSale }))).toEqual([
      { id: 'mug-a', price: '€8.00', regularPrice: '€10.00', salePrice: '€8.00', onSale: true },
      { id: 'mug-b', price: '€6.00', regularPrice: '€6.00', salePrice: '', onSale: false },
    ]);
  });

  it('counts no sale for a sale entry not below the base, or one in another currency', () => {
    const doc: Doc = { id: 'p', title: 'P', variants: [
      { id: 'above', title: 'Above', prices: [{ amount: 1000, currency: 'EUR', kind: 'base' }, { amount: 1200, currency: 'EUR', kind: 'sale' }],
        stock: { status: 'in_stock' } },
      { id: 'usd', title: 'USD', prices: [{ amount: 1000, currency: 'EUR', kind: 'base' }, { amount: 800, currency: 'USD', kind: 'sale' }],
        stock: { status: 'in_stock' } },
    ] };
    expect(productAreaRows([doc], traits, 'EUR').map(({ id, price, regularPrice, salePrice, onSale }) =>
      ({ id, price, regularPrice, salePrice, onSale }))).toEqual([
      { id: 'above', price: '€10.00', regularPrice: '€10.00', salePrice: '', onSale: false },
      { id: 'usd', price: '€10.00', regularPrice: '€10.00', salePrice: '', onSale: false },
    ]);
  });
});

describe('productAreaStockLine', () => {
  const row = (stock: string, stockStatus: ProductAreaRow['stockStatus']): ProductAreaRow => ({ id: 'v', name: 'P', sku: 'P', barcode: '',
    stockValue: undefined, priceValue: 100,
    price: '€1.00', stock, stockStatus, categories: '', categoryIds: [], tagIds: [], collectionId: null, regularPrice: '€1.00', salePrice: '', onSale: false,
    type: '', attributes: '', createdAt: '', updatedAt: '' });

  it('puts the quantity before the status when the variant has one', () => {
    expect(productAreaStockLine(row('5', 'in_stock'))).toBe('5 · In stock');
    expect(productAreaStockLine(row('0', 'out_of_stock'))).toBe('0 · Out of stock');
  });

  it('gives the status alone with no quantity', () => {
    expect(productAreaStockLine(row('On backorder', 'backorder'))).toBe('On backorder');
    expect(productAreaStockLine(row('—', 'unknown'))).toBe('—');
  });
});

describe('filterProductAreaRows', () => {
  const row = (id: string, name: string, sku: string): ProductAreaRow => ({ id, name, sku, barcode: '', price: '€1.00', stock: '1',
    stockValue: 1, priceValue: 100,
    stockStatus: 'in_stock', categories: '', categoryIds: [], tagIds: [], collectionId: null, regularPrice: '€1.00', salePrice: '', onSale: false,
    type: '', attributes: '', createdAt: '', updatedAt: '' });
  const rows = [row('1', 'E2E product 1', 'E2E-1'), row('4a', 'E2E product 4 · A', 'E2E-4'), row('4b', 'E2E product 4 · B', 'E2E-4B')];

  it('returns the same array for a blank query', () => {
    expect(filterProductAreaRows(rows, '')).toBe(rows);
    expect(filterProductAreaRows(rows, '   ')).toBe(rows);
  });

  it('matches by name', () => {
    expect(filterProductAreaRows(rows, 'product 1').map((r) => r.id)).toEqual(['1']);
  });

  it('ignores accents in product names', () => {
    const cream = row('2', 'Crème', 'C-2');
    expect(filterProductAreaRows([...rows, cream], 'creme')).toEqual([cream]);
  });

  it('matches by SKU, ignoring case', () => {
    expect(filterProductAreaRows(rows, 'e2e-4b').map((r) => r.id)).toEqual(['4b']);
  });

  it('requires every term', () => {
    expect(filterProductAreaRows(rows, 'product 4').map((r) => r.id)).toEqual(['4a', '4b']);
    expect(filterProductAreaRows(rows, '4 B').map((r) => r.id)).toEqual(['4b']);
  });

  it('gives [] with no match', () => {
    expect(filterProductAreaRows(rows, 'hat')).toEqual([]);
  });

  // v2: "finds products by name, SKU or barcode", so a scanned barcode finds its row.
  it('matches by barcode', () => {
    const scanned = [...rows, { ...row('2', 'E2E product 2', 'E2E-2'), barcode: '2000000000011' }];
    expect(filterProductAreaRows(scanned, '2000000000011').map((r) => r.id)).toEqual(['2']);
  });
});

describe('filterProductAreaRowsByCategory', () => {
  const row = (id: string, categoryIds: string[]): ProductAreaRow => ({ id, name: id, sku: id, barcode: '', price: '€1.00', stock: '1',
    stockValue: 1, priceValue: 100,
    stockStatus: 'in_stock', categories: '', categoryIds, tagIds: [], collectionId: null, regularPrice: '€1.00', salePrice: '', onSale: false,
    type: '', attributes: '', createdAt: '', updatedAt: '' });
  const rows = [row('1', ['drinks']), row('2', ['drinks', 'food']), row('3', ['food']), row('4', [])];

  it('keeps only rows in the category', () => {
    expect(filterProductAreaRowsByCategory(rows, 'food').map((r) => r.id)).toEqual(['2', '3']);
    expect(filterProductAreaRowsByCategory(rows, 'drinks').map((r) => r.id)).toEqual(['1', '2']);
    expect(filterProductAreaRowsByCategory(rows, 'hats')).toEqual([]);
  });

  it('returns the same array for no category', () => {
    expect(filterProductAreaRowsByCategory(rows, null)).toBe(rows);
    expect(filterProductAreaRowsByCategory(rows, '')).toBe(rows);
  });
});

describe('STOCK_STATUS_DOTS', () => {
  it("colours the dot as TallyUI's ProductStockBadge does", () => {
    expect(STOCK_STATUS_DOTS.in_stock).toBe('bg-success');
    expect(STOCK_STATUS_DOTS.out_of_stock).toBe('bg-destructive');
  });
});

describe('filterProductAreaRowsByStockStatus', () => {
  const row = (id: string, stockStatus: ProductAreaRow['stockStatus']): ProductAreaRow => ({ id, name: id, sku: id, barcode: '',
    stockValue: 1, priceValue: 100,
    price: '€1.00', stock: '1', stockStatus, categories: '', categoryIds: [], tagIds: [], collectionId: null, regularPrice: '€1.00', salePrice: '', onSale: false,
    type: '', attributes: '', createdAt: '', updatedAt: '' });
  const rows = [row('in', 'in_stock'), row('back', 'backorder'), row('out', 'out_of_stock'), row('unknown', 'unknown')];

  it('returns the same array when off', () => {
    expect(filterProductAreaRowsByStockStatus(rows, null)).toBe(rows);
  });

  it.each([['in_stock', 'in'], ['out_of_stock', 'out'], ['backorder', 'back']] as const)('keeps only %s rows', (status, id) => {
    expect(filterProductAreaRowsByStockStatus(rows, status).map((row) => row.id)).toEqual([id]);
  });
});

describe('filterProductAreaRowsOnSale', () => {
  const mug: Doc = { id: 'mug', title: 'Mug', variants: [
    { id: 'mug-a', title: 'A', prices: [{ amount: 1000, currency: 'EUR', kind: 'base' }, { amount: 800, currency: 'EUR', kind: 'sale' }],
      stock: { status: 'in_stock' } },
    { id: 'mug-b', title: 'B', prices: eur(600), stock: { status: 'in_stock' } },
  ] };
  const rows = productAreaRows([mug], traits, 'EUR');

  it('returns the same array when off', () => {
    expect(filterProductAreaRowsOnSale(rows, false)).toBe(rows);
  });

  it('keeps only rows on sale when on', () => {
    expect(filterProductAreaRowsOnSale(rows, true).map((r) => r.id)).toEqual(['mug-a']);
  });
});

describe('loadProductsAreaCategory / saveProductsAreaCategory', () => {
  const memory = (): SessionStorage & { data: Map<string, string> } => {
    const data = new Map<string, string>();
    return { data, getItem: (key) => data.get(key) ?? null, setItem: (key, value) => { data.set(key, value); },
      removeItem: (key) => { data.delete(key); } };
  };
  const store = 'https://store.test';

  it('round-trips a saved category id', () => {
    const storage = memory();
    saveProductsAreaCategory(storage, store, 'cat_food');
    expect(loadProductsAreaCategory(storage, store)).toBe('cat_food');
  });

  it('loads a saved null (All products) as null', () => {
    const storage = memory();
    saveProductsAreaCategory(storage, store, 'cat_food');
    saveProductsAreaCategory(storage, store, null);
    expect(loadProductsAreaCategory(storage, store)).toBeNull();
  });

  it('keeps the choice per store', () => {
    const storage = memory();
    saveProductsAreaCategory(storage, store, 'cat_food');
    expect(loadProductsAreaCategory(storage, 'https://other.test')).toBeNull();
  });

  it('loads missing, corrupt and wrong-shaped values as null', () => {
    const storage = memory();
    expect(loadProductsAreaCategory(storage, store)).toBeNull();
    for (const value of ['{', '[]', JSON.stringify({ category: 7 }), JSON.stringify({ category: '' })]) {
      storage.data.set('medusapos.products-area.' + store, value);
      expect(loadProductsAreaCategory(storage, store)).toBeNull();
    }
  });

  it('loads null from a null storage, and saving to it does nothing', () => {
    expect(loadProductsAreaCategory(null, store)).toBeNull();
    expect(() => saveProductsAreaCategory(null, store, 'cat_food')).not.toThrow();
  });

  it('loads null when getItem throws, and swallows a throwing setItem', () => {
    const fail = () => { throw new Error('denied'); };
    const broken: SessionStorage = { getItem: fail, setItem: fail, removeItem: fail };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(loadProductsAreaCategory(broken, store)).toBeNull();
    expect(() => saveProductsAreaCategory(broken, store, 'cat_food')).not.toThrow();
    expect(warn).toHaveBeenCalledWith('Could not save the Products category:', expect.any(Error));
    warn.mockRestore();
  });
});

describe('productTags', () => {
  it("keeps the document's valid { id, value } tags", () => {
    expect(productTags({ tags: [{ id: 't1', value: 'Organic', created_at: 'x' }, { id: 't2', value: 'Seasonal' }] }))
      .toEqual([{ id: 't1', value: 'Organic' }, { id: 't2', value: 'Seasonal' }]);
  });

  it('gives [] for no tags, a non-array or a null document', () => {
    expect(productTags({})).toEqual([]);
    for (const tags of ['Organic', null]) expect(productTags({ tags })).toEqual([]);
    expect(productTags(null)).toEqual([]);
  });

  it('drops entries with a missing or empty id or value', () => {
    expect(productTags({ tags: [null, 'Organic', { value: 'A' }, { id: '', value: 'B' }, { id: 'c' }, { id: 'd', value: '' },
      { id: 7, value: 'E' }, { id: 'f', value: 'Fine' }] })).toEqual([{ id: 'f', value: 'Fine' }]);
  });
});

describe('productAreaRows tags', () => {
  it("gives every variant row of a tagged product its tag ids, and [] to an untagged product's", () => {
    const mug: Doc = { id: 'mug', title: 'Mug', tags: [{ id: 't1', value: 'Organic' }, { id: 't2', value: 'Seasonal' }], variants: [
      { id: 'mug-a', title: 'A', prices: eur(500), stock: { status: 'in_stock' } },
      { id: 'mug-b', title: 'B', prices: eur(600), stock: { status: 'in_stock' } },
    ] };
    const plain: Doc = { id: 'p', title: 'Plain', variants: [{ id: 'p-1', prices: eur(100), stock: { status: 'in_stock' } }] };
    expect(productAreaRows([mug, plain], traits, 'EUR').map(({ id, tagIds }) => ({ id, tagIds }))).toEqual([
      { id: 'mug-a', tagIds: ['t1', 't2'] }, { id: 'mug-b', tagIds: ['t1', 't2'] }, { id: 'p-1', tagIds: [] },
    ]);
  });
});

describe('listProductTags', () => {
  it('lists each tag once by id, the first value seen, sorted by value naturally then by id', () => {
    expect(listProductTags([
      { tags: [{ id: 't10', value: 'Size 10' }, { id: 'tb', value: 'organic' }] },
      { tags: [{ id: 't2', value: 'Size 2' }, { id: 'tb', value: 'Renamed' }, { id: 'ta', value: 'Organic' }] },
      { title: 'untagged' }, { tags: [] },
    ])).toEqual([
      { id: 'ta', value: 'Organic' }, { id: 'tb', value: 'organic' }, { id: 't2', value: 'Size 2' }, { id: 't10', value: 'Size 10' },
    ]);
  });
});

describe('filterProductAreaRowsByTag', () => {
  const row = (id: string, tagIds: string[]): ProductAreaRow => ({ id, name: id, sku: id, barcode: '', price: '€1.00', stock: '1',
    stockValue: 1, priceValue: 100,
    stockStatus: 'in_stock', categories: '', categoryIds: [], tagIds, collectionId: null, regularPrice: '€1.00', salePrice: '', onSale: false,
    type: '', attributes: '', createdAt: '', updatedAt: '' });
  const rows = [row('1', ['organic']), row('2', ['organic', 'seasonal']), row('3', ['seasonal']), row('4', [])];

  it('returns the same array for no tag', () => {
    expect(filterProductAreaRowsByTag(rows, null)).toBe(rows);
    expect(filterProductAreaRowsByTag(rows, '')).toBe(rows);
  });

  it('keeps only rows carrying the tag', () => {
    expect(filterProductAreaRowsByTag(rows, 'organic').map((r) => r.id)).toEqual(['1', '2']);
    expect(filterProductAreaRowsByTag(rows, 'seasonal').map((r) => r.id)).toEqual(['2', '3']);
    expect(filterProductAreaRowsByTag(rows, 'gone')).toEqual([]);
  });
});

describe('loadProductsAreaTag / saveProductsAreaTag', () => {
  const memory = (): SessionStorage & { data: Map<string, string> } => {
    const data = new Map<string, string>();
    return { data, getItem: (key) => data.get(key) ?? null, setItem: (key, value) => { data.set(key, value); },
      removeItem: (key) => { data.delete(key); } };
  };
  const store = 'https://store.test';

  it('round-trips a saved tag per store, and a saved null as null', () => {
    const storage = memory();
    saveProductsAreaTag(storage, store, 'ptag_organic');
    expect(loadProductsAreaTag(storage, store)).toBe('ptag_organic');
    expect(loadProductsAreaTag(storage, 'https://other.test')).toBeNull();
    expect(storage.data.get('medusapos.products-area-tag.' + store)).toBe(JSON.stringify({ tag: 'ptag_organic' }));
    saveProductsAreaTag(storage, store, null);
    expect(loadProductsAreaTag(storage, store)).toBeNull();
  });

  it('loads missing, corrupt and wrong-shaped values as null', () => {
    const storage = memory();
    expect(loadProductsAreaTag(storage, store)).toBeNull();
    for (const value of ['{', '[]', 'null', '"ptag"', JSON.stringify({ tag: 7 }), JSON.stringify({ tag: '' })]) {
      storage.data.set('medusapos.products-area-tag.' + store, value);
      expect(loadProductsAreaTag(storage, store)).toBeNull();
    }
  });

  it('keeps the tag and the category apart', () => {
    const storage = memory();
    saveProductsAreaCategory(storage, store, 'cat_food');
    saveProductsAreaTag(storage, store, 'ptag_organic');
    expect(loadProductsAreaCategory(storage, store)).toBe('cat_food');
    expect(storage.data.get('medusapos.products-area.' + store)).toBe(JSON.stringify({ category: 'cat_food' }));
    saveProductsAreaCategory(storage, store, null);
    expect(loadProductsAreaTag(storage, store)).toBe('ptag_organic');
  });

  it('loads null from a null or throwing storage, and swallows a throwing setItem', () => {
    const fail = () => { throw new Error('denied'); };
    const broken: SessionStorage = { getItem: fail, setItem: fail, removeItem: fail };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(loadProductsAreaTag(null, store)).toBeNull();
    expect(() => saveProductsAreaTag(null, store, 'ptag_organic')).not.toThrow();
    expect(loadProductsAreaTag(broken, store)).toBeNull();
    expect(() => saveProductsAreaTag(broken, store, 'ptag_organic')).not.toThrow();
    expect(warn).toHaveBeenCalledWith('Could not save the Products tag:', expect.any(Error));
    warn.mockRestore();
  });
});

const twoOf = (a: Partial<VariantSummary>, b: Partial<VariantSummary>): Doc => ({ id: 'mug', title: 'Mug', variants: [
  { id: 'mug-a', title: 'A', prices: eur(2000), stock: { status: 'in_stock', quantity: 3 }, ...a },
  { id: 'mug-b', title: 'B', prices: eur(2500), stock: { status: 'out_of_stock', quantity: 0 }, ...b }] });

it.each([
  [{ created_at: '2021-06-02T18:00:00+02:00', updated_at: '2024-01-03T10:00:00.123Z' }, '2021-06-02T18:00:00+02:00', '2024-01-03T10:00:00.123Z'],
  [{}, '', ''],
  [{ created_at: 2020, updated_at: 2021 }, '', ''],
  [{ created_at: 'bad', updated_at: 'unreadable' }, '', ''],
])('D3 productAreaRows and productAreaProducts share readable product dates for %j', (fields, createdAt, updatedAt) => {
  const docs = [{ ...twoOf({}, {}), ...fields }];
  const expected = { createdAt, updatedAt };
  expect(productAreaRows(docs, traits, 'EUR')).toMatchObject([expected, expected]);
  expect(productAreaProducts(docs, traits, 'EUR')).toMatchObject([expected]);
});

// v2's Expanded rows: a product with several variants has a row of its own.
describe('productAreaProducts', () => {
  const shirt: Doc = { id: 'shirt', title: 'Shirt', variants: [
    { id: 'shirt-one', title: 'One size', sku: 'SHIRT', prices: eur(1250), stock: { status: 'in_stock', quantity: 7 } }] };

  it('gives no entry for a single-variant product and one for a two-variant product, with the price range', () => {
    const mug: Doc = { ...twoOf({ sku: 'MUG-A' }, { sku: 'MUG-B' }), thumbnail: 'https://img.test/mug.png',
      categories: [{ id: 'c1', name: 'Kitchen' }], tags: [{ id: 'tag_a', value: 'A' }] };
    expect(productAreaProducts([shirt], traits, 'EUR')).toEqual([]);
    expect(productAreaProducts([shirt, mug], traits, 'EUR')).toEqual([{ id: 'mug', name: 'Mug', options: [],
      optionFilters: [], variantOptions: { 'mug-a': {}, 'mug-b': {} },
      variantStock: { 'mug-a': { status: 'in_stock', quantity: 3 }, 'mug-b': { status: 'out_of_stock', quantity: 0 } },
      variants: [{ id: 'mug-a', title: 'A' }, { id: 'mug-b', title: 'B' }], sku: '', barcode: '', price: '€20.00 – €25.00',
      stockValue: 3, priceValue: 2000,
      regularPrice: '€20.00 – €25.00', salePrice: '', onSale: false,
      type: '', attributes: '', createdAt: '', updatedAt: '', stock: '3', stockStatus: 'in_stock', categories: 'Kitchen',
      categoryIds: ['c1'], tagIds: ['tag_a'], collectionId: null, imageUrl: 'https://img.test/mug.png' }]);
  });

  it('sets numeric stock and price sort values independently for variants and products', () => {
    const docs = [twoOf({}, { stock: { status: 'in_stock', quantity: 2 }, prices: eur(1500) })];
    expect(productAreaRows(docs, traits, 'EUR')[1]).toMatchObject({ stockValue: 2, priceValue: 1500 });
    expect(productAreaProducts(docs, traits, 'EUR')[0]).toMatchObject({ stockValue: 5, priceValue: 1500 });
    expect(productAreaRows(docs, traits, 'USD')[1]).toMatchObject({ stockValue: 2, priceValue: undefined });
    expect(productAreaProducts(docs, traits, 'USD')[0]).toMatchObject({ stockValue: 5, priceValue: undefined });

    const untracked = [twoOf({ stock: { status: 'in_stock' } }, {})];
    expect(productAreaRows(untracked, traits, 'EUR')[0]).toMatchObject({ stockValue: undefined, priceValue: 2000 });
    expect(productAreaProducts(untracked, traits, 'EUR')[0]).toMatchObject({ stockValue: undefined, priceValue: 2000 });
  });

  const hoodie = { id: 'hoodie', title: 'Hoodie', options: [
    { id: 'size', title: 'Size', values: ['S', 'M', 'L'].map((value) => ({ value })) },
    { id: 'color', title: 'Color', values: [{ value: 'Blue' }, { id: 'red', value: 'Red' }] },
    { id: 'fit', title: 'Fit', values: [{ value: 'Regular' }] },
  ], variants: [['M', 'Red'], ['S', 'Blue'], ['M', 'Blue']].map(([size, color]) => ({
    id: `${size}-${color}`, prices: eur(500), stock: { status: 'in_stock' }, options: [
      { option_id: 'size', value: size }, color === 'Red' ? { id: 'red', value: color } : { option_id: 'color', value: color },
      { option_id: 'fit', value: 'Regular' },
    ],
  })) };

  it('gives a product its option filters: options with two or more carried values, in option order', () => {
    const [product] = productAreaProducts([hoodie], traits, 'EUR');
    expect(product.optionFilters).toEqual([
      { id: 'size', title: 'Size', values: [{ id: 'S', value: 'S' }, { id: 'M', value: 'M' }] },
      { id: 'color', title: 'Color', values: [{ id: 'Blue', value: 'Blue' }, { id: 'Red', value: 'Red' }] },
    ]);
    expect(product.variantOptions).toEqual({
      'S-Blue': { size: 'S', color: 'Blue', fit: 'Regular' }, 'M-Red': { size: 'M', color: 'Red', fit: 'Regular' },
      'M-Blue': { size: 'M', color: 'Blue', fit: 'Regular' },
    });
  });

  it("a carried option value missing from the option's values comes after the listed ones", () => {
    const extra = { ...hoodie.variants[0], id: 'XL-Blue', options: [
      { option_id: 'size', value: 'XL' }, { option_id: 'color', value: 'Blue' },
    ] };
    const [product] = productAreaProducts([{ ...hoodie, variants: [extra, ...hoodie.variants] }], traits, 'EUR');
    const size = product.optionFilters.find(({ id }) => id === 'size');
    expect(size?.values.map(({ value }) => value)).toEqual(['S', 'M', 'XL']);
  });

  it('filterPlaceRowsByOptions narrows by every chosen option and ignores unknown choices', () => {
    const doc = { ...hoodie, variants: [...hoodie.variants, { ...hoodie.variants[0], id: 'no-options', options: [] }] };
    const [product] = productAreaProducts([doc], traits, 'EUR');
    const rows = productAreaRows([doc], traits, 'EUR');
    const filtered = (chosen: Record<string, string>) => filterPlaceRowsByOptions(rows, product, chosen);
    expect(filtered({})).toBe(rows);
    expect(filtered({ missing: 'M', color: 'Green' })).toBe(rows);
    expect(filtered({ size: 'M' }).map(({ id }) => id)).toEqual(['M-Red', 'M-Blue']);
    expect(filtered({ size: 'M', color: 'Blue', missing: 'x' }).map(({ id }) => id)).toEqual(['M-Blue']);
  });

  it('gives one price when both variants cost the same, and a dash when none resolves', () => {
    expect(productAreaProducts([twoOf({ prices: eur(500) }, { prices: eur(500) })], traits, 'EUR')[0].price).toBe('€5.00');
    const none = productAreaProducts([twoOf({ prices: [] }, { prices: [] })], traits, 'EUR')[0];
    expect([none.price, none.regularPrice]).toEqual(['—', '—']);
  });

  it("ranges the regular price over each variant's price before a sale", () => {
    const onSale = [{ amount: 1000, currency: 'EUR', kind: 'base' as const }, { amount: 800, currency: 'EUR', kind: 'sale' as const }];
    const [mug] = productAreaProducts([twoOf({ prices: onSale }, { prices: eur(600) })], traits, 'EUR');
    expect([mug.price, mug.regularPrice, mug.salePrice, mug.onSale]).toEqual(['€6.00 – €8.00', '€6.00 – €10.00', '', false]);
  });

  it('gives one line per option group from getVariantOptions, none without it, and a variant id for an untitled variant', () => {
    const withOptions = { ...traits, getVariantOptions: () => [{ name: 'Size', values: ['S', 'M'] }, { name: 'Color', values: ['Blue', 'Red'] }] };
    expect(productAreaProducts([twoOf({}, {})], withOptions as ProductTraits, 'EUR')[0].options).toEqual([
      { name: 'Size', values: ['S', 'M'] }, { name: 'Color', values: ['Blue', 'Red'] },
    ]);
    const [mug] = productAreaProducts([twoOf({}, { title: undefined })], traits, 'EUR');
    expect([mug.options, mug.variants]).toEqual([[], [{ id: 'mug-a', title: 'A' }, { id: 'mug-b', title: 'mug-b' }]]);
  });

  it('sums the stock when every variant has a quantity, else shows the status label', () => {
    expect(productAreaProducts([twoOf({ stock: { status: 'in_stock', quantity: 2 } }, { stock: { status: 'in_stock', quantity: 5 } })],
      traits, 'EUR')[0].stock).toBe('7');
    expect(productAreaProducts([twoOf({ stock: { status: 'in_stock', quantity: 2 } }, { stock: { status: 'backorder' } })],
      traits, 'EUR')[0].stock).toBe('In stock');
  });

  it('is in stock if any variant is, else on backorder, else out of stock, else unknown', () => {
    const status = (a: VariantSummary['stock']['status'], b: VariantSummary['stock']['status']) =>
      productAreaProducts([twoOf({ stock: { status: a } }, { stock: { status: b } })], traits, 'EUR')[0].stockStatus;
    expect(status('backorder', 'in_stock')).toBe('in_stock');
    expect(status('out_of_stock', 'backorder')).toBe('backorder');
    expect(status('unknown', 'out_of_stock')).toBe('out_of_stock');
    expect(status('unknown', 'unknown')).toBe('unknown');
  });
});

describe('productAreaItems', () => {
  const shirt: Doc = { id: 'shirt', title: 'Shirt', variants: [
    { id: 'shirt-one', title: 'One size', sku: 'SHIRT', prices: eur(1250), stock: { status: 'in_stock', quantity: 7 } }] };
  const mug: Doc = { id: 'mug', title: 'Mug', variants: [
    { id: 'mug-a', title: 'A', sku: 'MUG-A', prices: eur(500), stock: { status: 'in_stock', quantity: 3 } },
    { id: 'mug-b', title: 'B', sku: 'MUG-B', prices: eur(600), stock: { status: 'out_of_stock', quantity: 0 } }] };
  const rows = productAreaRows([shirt, mug], traits, 'EUR');
  const products = productAreaProducts([shirt, mug], traits, 'EUR');
  const valueOf = (item: ProductAreaItem, field: string) =>
    field === 'name' ? (item.kind === 'product' ? item.name : item.label) : undefined;
  const asc = { field: 'name', dir: 'asc' } as const;
  const open = () => true;
  const closed = () => false;
  const ids = (items: ProductAreaItem[]) => items.map((item) => item.id);

  it('keeps a single-variant row as one item with its fields, sub false and its name as label', () => {
    expect(productAreaItems(rows, products, asc, open, valueOf).find((item) => item.id === 'shirt-one'))
      .toEqual({ ...rows[0], kind: 'variant', sub: false, label: 'Shirt' });
  });

  it('gives a closed product its row only, with the count shown', () => {
    const items = productAreaItems(rows, products, asc, closed, valueOf);
    expect(ids(items)).toEqual(['mug', 'shirt-one']);
    expect(items[0]).toMatchObject({ kind: 'product', name: 'Mug', shown: 2, open: false });
  });

  it("adds an open product's sub-rows after it, labelled by the variant title", () => {
    const items = productAreaItems(rows, products, asc, (id) => id === 'mug', valueOf);
    expect(ids(items)).toEqual(['mug', 'mug-a', 'mug-b', 'shirt-one']);
    expect(items[0]).toMatchObject({ kind: 'product', open: true });
    expect(items.slice(1, 3).map((item) => item.kind === 'variant' && [item.sub, item.label, item.sku]))
      .toEqual([[true, 'A', 'MUG-A'], [true, 'B', 'MUG-B']]);
  });

  it('has no variations footer for a closed product', () => {
    const items = productAreaItems(rows, products, asc, closed, valueOf);
    expect(variationsFooterAt(items, 0)).toBeNull();
    const none = products.map((product) => ({ ...product, optionMatches: new Set<string>() }));
    expect(variationsFooterAt(productAreaItems(rows, none, asc, closed, valueOf), 0)).toBeNull();
  });

  it('puts the variations footer only on the last sub-row of an open product', () => {
    const items = productAreaItems(rows, products, asc, open, valueOf);
    expect(variationsFooterAt(items, 0)).toBeNull();
    expect(variationsFooterAt(items, 1)).toBeNull();
    expect(variationsFooterAt(items, 2)).toEqual({ productId: 'mug', shown: 2, total: 2 });
    expect(variationsFooterAt(items, 3)).toBeNull();
  });

  it('puts the variations footer on the open product when no options match', () => {
    const filtered = products.map((product) => ({ ...product, optionMatches: new Set<string>() }));
    const items = productAreaItems(rows, filtered, asc, open, valueOf);
    expect(variationsFooterAt(items, 0)).toEqual({ productId: 'mug', shown: 0, total: 2 });
  });

  it('lists only the shown variants under an open product, and leaves out a product with none shown', () => {
    const narrowed = productAreaItems(rows.filter((row) => row.id !== 'mug-a'), products, asc, open, valueOf);
    expect(ids(narrowed)).toEqual(['mug', 'mug-b', 'shirt-one']);
    expect(narrowed[0]).toMatchObject({ shown: 1 });
    expect(ids(productAreaItems(rows.filter((row) => row.id === 'shirt-one'), products, asc, open, valueOf))).toEqual(['shirt-one']);
  });

  it('under a picked stock status a product item summarises only its shown variants (#1328)', () => {
    const docs = [twoOf({}, {})];
    const rows = productAreaRows(docs, traits, 'EUR');
    const products = productAreaProducts(docs, traits, 'EUR');
    const shown = rows.filter((row) => row.id === 'mug-b');
    expect(productAreaItems(shown, products, null, open, valueOf, 'out_of_stock')[0])
      .toMatchObject({ kind: 'product', stockStatus: 'out_of_stock', stock: '0' });
    expect(productAreaItems(shown, products, null, open, valueOf)[0])
      .toMatchObject({ kind: 'product', stockStatus: 'in_stock', stock: '3' });
  });

  it("sorts name descending with each product's sub-rows directly under it, descending among themselves", () => {
    expect(ids(productAreaItems(rows, products, { field: 'name', dir: 'desc' }, open, valueOf)))
      .toEqual(['shirt-one', 'mug', 'mug-b', 'mug-a']);
  });

  it.each(['sku', 'barcode'] as const)('sorts %s as text with missing codes first ascending and last descending', (field) => {
    const docs = ['A2', 'A10', 'a1', undefined].map((code, index) => ({
      id: `product-${index}`, title: 'Shirt', variants: [
        { id: code ?? 'none', [field]: code, prices: eur(1250), stock: { status: 'in_stock' } }],
    }));
    const shown = productAreaRows(docs, traits, 'EUR');
    const codeOf = (item: ProductAreaItem) => item[field];
    expect(ids(productAreaItems(shown, [], { field, dir: 'asc' }, open, codeOf))).toEqual(['none', 'a1', 'A10', 'A2']);
    expect(ids(productAreaItems(shown, [], { field, dir: 'desc' }, open, codeOf))).toEqual(['A2', 'A10', 'a1', 'none']);
  });

  it.each(['sku', 'barcode'] as const)('keeps equal %s codes in input order ignoring case and accents', (field) => {
    const shown = ['á1', 'A1', 'A1'].map((code, i) => ({ ...rows[0], id: String(i), [field]: code }));
    const codeOf = (item: ProductAreaItem) => item[field];
    expect(ids(productAreaItems(shown, [], { field, dir: 'asc' }, open, codeOf))).toEqual(['0', '1', '2']);
    expect(ids(productAreaItems(shown, [], { field, dir: 'desc' }, open, codeOf))).toEqual(['0', '1', '2']);
  });

  it.each(['sku', 'barcode'] as const)('sorts a product as blank with its variants sorted by %s directly below', (field) => {
    const shown = rows.map((row, i) => ({ ...row, [field]: ['001', 'A2', 'A10'][i] }));
    const codeOf = (item: ProductAreaItem) => item[field];
    expect(ids(productAreaItems(shown, products, { field, dir: 'asc' }, open, codeOf)))
      .toEqual(['mug', 'mug-b', 'mug-a', 'shirt-one']);
    expect(ids(productAreaItems(shown, products, { field, dir: 'desc' }, open, codeOf)))
      .toEqual(['shirt-one', 'mug', 'mug-a', 'mug-b']);
  });

  it('sorts stock numerically with missing quantities last in both directions', () => {
    const shown = [undefined, 10, 2].map((stockValue) => ({ ...rows[0], id: String(stockValue), stockValue }));
    const stockOf = (item: ProductAreaItem) => item.stockValue;
    expect(ids(productAreaItems(shown, [], { field: 'stock', dir: 'asc' }, open, stockOf))).toEqual(['2', '10', 'undefined']);
    expect(ids(productAreaItems(shown, [], { field: 'stock', dir: 'desc' }, open, stockOf))).toEqual(['10', '2', 'undefined']);
  });

  it('keeps catalogue order with no sort', () => {
    expect(ids(productAreaItems(rows, products, null, open, valueOf))).toEqual(['shirt-one', 'mug', 'mug-a', 'mug-b']);
  });
});

// v2's Open in place: the opened product's variants fill the list as plain rows.
describe('productAreaPlaceItems', () => {
  const shirt: Doc = { id: 'shirt', title: 'Shirt', variants: [
    { id: 'shirt-one', title: 'One size', sku: 'SHIRT', prices: eur(1250), stock: { status: 'in_stock', quantity: 7 } }] };
  const mug: Doc = { id: 'mug', title: 'Mug', variants: [
    { id: 'mug-a', title: 'A', sku: 'MUG-A', prices: eur(500), stock: { status: 'in_stock', quantity: 3 } },
    { id: 'mug-b', title: 'B', sku: 'MUG-B', prices: eur(600), stock: { status: 'out_of_stock', quantity: 0 } }] };
  const rows = productAreaRows([shirt, mug], traits, 'EUR');
  const [product] = productAreaProducts([shirt, mug], traits, 'EUR');
  const valueOf = (item: ProductAreaItem, field: string) =>
    field === 'name' ? (item.kind === 'product' ? item.name : item.label) : undefined;
  const ids = (items: ProductAreaItem[]) => items.map((item) => item.id);

  it("gives only the product's shown variants, as plain rows labelled by title", () => {
    const items = productAreaPlaceItems(rows, product, { field: 'name', dir: 'asc' }, valueOf);
    expect(items).toEqual([
      { ...rows[1], kind: 'variant', sub: false, label: 'A' },
      { ...rows[2], kind: 'variant', sub: false, label: 'B' },
    ]);
    expect(ids(productAreaPlaceItems(rows.filter((row) => row.id !== 'mug-a'), product, null, valueOf))).toEqual(['mug-b']);
  });

  it('sorts them ascending and descending', () => {
    const reversed = [rows[2], rows[0], rows[1]];
    expect(ids(productAreaPlaceItems(reversed, product, { field: 'name', dir: 'asc' }, valueOf))).toEqual(['mug-a', 'mug-b']);
    expect(ids(productAreaPlaceItems(rows, product, { field: 'name', dir: 'desc' }, valueOf))).toEqual(['mug-b', 'mug-a']);
  });

  it.each(['sku', 'barcode'] as const)('sorts variants opened in place by %s as text', (field) => {
    const shown = rows.map((row, i) => ({ ...row, [field]: ['SHIRT', 'A2', 'A10'][i] }));
    const codeOf = (item: ProductAreaItem) => item[field];
    expect(ids(productAreaPlaceItems(shown, product, { field, dir: 'asc' }, codeOf))).toEqual(['mug-b', 'mug-a']);
    expect(ids(productAreaPlaceItems(shown, product, { field, dir: 'desc' }, codeOf))).toEqual(['mug-a', 'mug-b']);
    const blank = [shown[1], { ...shown[2], [field]: '' }];
    expect(ids(productAreaPlaceItems(blank, product, { field, dir: 'asc' }, codeOf))).toEqual(['mug-b', 'mug-a']);
    expect(ids(productAreaPlaceItems(blank, product, { field, dir: 'desc' }, codeOf))).toEqual(['mug-a', 'mug-b']);
  });

  it('gives nothing for an empty shown list', () => {
    expect(productAreaPlaceItems([], product, { field: 'name', dir: 'asc' }, valueOf)).toEqual([]);
  });
});

describe('PRODUCTS_VARIATIONS', () => {
  it('counts the variations, and how many of them the filters leave', () => {
    expect(PRODUCTS_VARIATIONS(2, 2)).toBe('2 variations');
    expect(PRODUCTS_VARIATIONS(1, 2)).toBe('1 of 2 variations');
    expect(PRODUCTS_VARIATIONS(1, 1)).toBe('1 variation');
  });
});

// v2's Type column: the Medusa product type's value, from the document or looked up by its type_id.
describe('product types', () => {
  type Typed = Doc & { type?: unknown; type_id?: string | null };
  const mug: Typed = { id: 'mug', title: 'Mug', type_id: 'ptyp_kitchen', variants: [
    { id: 'mug-a', title: 'A', prices: eur(500), stock: { status: 'in_stock' } },
    { id: 'mug-b', title: 'B', prices: eur(600), stock: { status: 'in_stock' } }] };
  const types = new Map([['ptyp_kitchen', 'Kitchen'], ['ptyp_apparel', 'Apparel']]);

  it("takes the document's own type value first, else the map's value for its type_id, else ''", () => {
    expect(productTypeValue({ type: { value: 'Apparel' }, type_id: 'ptyp_kitchen' }, types)).toBe('Apparel');
    expect(productTypeValue({ type: null, type_id: 'ptyp_kitchen' }, types)).toBe('Kitchen');
    expect(productTypeValue({ type: { value: '' }, type_id: 'ptyp_kitchen' }, types)).toBe('Kitchen');
    expect(productTypeValue({ type_id: 'ptyp_kitchen' })).toBe('');
    expect(productTypeValue({ type_id: 'ptyp_gone' }, types)).toBe('');
    for (const doc of [{}, null, undefined, 'x', { type: 'Apparel', type_id: 7 }]) expect(productTypeValue(doc, types)).toBe('');
  });

  it('gives every variant row of a product and its grouped product row the same type, and an untyped product none', () => {
    const plain: Typed = { id: 'p', title: 'Plain', variants: [{ id: 'p-1', prices: eur(100), stock: { status: 'in_stock' } }] };
    const own: Typed = { id: 'o', title: 'Own', type: { id: 'ptyp_apparel', value: 'Apparel' }, type_id: 'ptyp_apparel',
      variants: [{ id: 'o-1', prices: eur(100), stock: { status: 'in_stock' } }] };
    expect(productAreaRows([mug, plain, own], traits, 'EUR', types).map(({ id, type }) => ({ id, type }))).toEqual([
      { id: 'mug-a', type: 'Kitchen' }, { id: 'mug-b', type: 'Kitchen' }, { id: 'p-1', type: '' }, { id: 'o-1', type: 'Apparel' },
    ]);
    expect(productAreaProducts([mug, plain], traits, 'EUR', types).map(({ id, type, attributes }) => ({ id, type, attributes })))
      .toEqual([{ id: 'mug', type: 'Kitchen', attributes: '' }]);
    expect(productAreaRows([mug], traits, 'EUR').map(({ type }) => type)).toEqual(['', '']);
  });

  it('lists the type ids once each, sorted, skipping null, empty and missing ones', () => {
    expect(productTypeIds([{ type_id: 'ptyp_b' }, { type_id: null }, { type_id: '' }, {}, null, { type_id: 'ptyp_a' },
      { type_id: 'ptyp_b' }, { type_id: 3 }])).toEqual(['ptyp_a', 'ptyp_b']);
    expect(productTypeIds([])).toEqual([]);
  });
});

// v2's Product › Attributes line, and the grouped row's option lines, from the cached Medusa document.
describe('variant attributes and option lines', () => {
  const options = [
    { id: 'opt_size', title: 'Size', values: [{ id: 'optval_s', value: 'S' }, { id: 'optval_m', value: 'M' }] },
    { id: 'opt_color', title: 'Color', values: [{ id: 'optval_blue', value: 'Blue' }, { id: 'optval_red', value: 'Red' }] },
  ];
  const variant = (id: string, title: string, values?: unknown) =>
    ({ id, title, prices: eur(500), stock: { status: 'in_stock' }, options: values }) as VariantSummary;
  const shirt = { id: 'shirt', title: 'Shirt', options, variants: [
    variant('m-blue', 'M / Blue', [
      { id: 'optval_blue', value: 'Blue', option_id: 'opt_color' }, { id: 'optval_m', value: 'M', option_id: 'opt_size' }]),
    variant('s-red', 'S / Red', [{ id: 'optval_red', value: 'Red' }, { id: 'optval_s', value: 'S' }]),
    variant('bare', 'Bare'),
    variant('odd', 'Odd', [{ id: 'optval_x', value: 'X', option_id: 'opt_gone' }, null, { value: 7 }, { id: 'optval_m', value: 'M' }]),
  ] };

  it("joins the variant's option values in the product's option order, resolved by option_id", () => {
    expect(variantAttributes(shirt, 'm-blue')).toBe('Size: M, Color: Blue');
  });

  it('resolves a value with no option_id by its id among the options\' values', () => {
    expect(variantAttributes(shirt, 's-red')).toBe('Size: S, Color: Red');
  });

  it("takes the option a value's option_id names, even when its id is missing or not among that option's values", () => {
    const tee = { id: 'tee', title: 'Tee', options, variants: [
      variant('xl', 'XL', [{ value: 'XL', option_id: 'opt_size' }, { id: 'optval_new', value: 'Green', option_id: 'opt_color' }]),
    ] };
    expect(variantAttributes(tee, 'xl')).toBe('Size: XL, Color: Green');
  });

  it("gives '' for a variant with no options, an unknown variant or a malformed document, and skips unresolved values", () => {
    expect(variantAttributes(shirt, 'bare')).toBe('');
    expect(variantAttributes(shirt, 'missing')).toBe('');
    expect(variantAttributes(shirt, 'odd')).toBe('Size: M');
    for (const doc of [null, {}, { variants: 'x' }, { options: 'x', variants: shirt.variants }])
      expect(variantAttributes(doc, 'm-blue')).toBe('');
  });

  it("gives each variant row its attributes", () => {
    expect(productAreaRows([shirt], traits, 'EUR').map(({ id, attributes }) => ({ id, attributes }))).toEqual([
      { id: 'm-blue', attributes: 'Size: M, Color: Blue' }, { id: 's-red', attributes: 'Size: S, Color: Red' },
      { id: 'bare', attributes: '' }, { id: 'odd', attributes: 'Size: M' },
    ]);
  });

  const shirtLines = [{ name: 'Size', values: ['S', 'M'] }, { name: 'Color', values: ['Blue', 'Red'] }];

  it("builds one line per option from the document's options, values in its order", () => {
    expect(productOptionLines(shirt)).toEqual(shirtLines);
    expect(productOptionLines({ options: [{ id: 'o', title: 'Empty', values: [] }, { id: 7, title: 'Bad', values: [] }] })).toEqual([]);
    for (const doc of [null, {}, { options: 'x' }]) expect(productOptionLines(doc)).toEqual([]);
  });

  it("gives a grouped product row the document's option lines without getVariantOptions; getVariantOptions still wins", () => {
    expect(productAreaProducts([shirt], traits, 'EUR')[0].options).toEqual(shirtLines);
    const withOptions = { ...traits, getVariantOptions: () => [{ name: 'Fit', values: ['Slim'] }] } as ProductTraits;
    expect(productAreaProducts([shirt], withOptions, 'EUR')[0].options).toEqual([{ name: 'Fit', values: ['Slim'] }]);
    const noGroups = { ...traits, getVariantOptions: () => [] } as unknown as ProductTraits;
    expect(productAreaProducts([shirt], noGroups, 'EUR')[0].options).toEqual(shirtLines);
  });
});

// v2's Collections pill: the Medusa product's collection_id, titled from the store API.
describe('productCollectionIds', () => {
  it('lists the collection ids once each, sorted, dropping missing, null, empty and non-string ones', () => {
    expect(productCollectionIds([{ collection_id: 'pcol_b' }, { collection_id: null }, { collection_id: '' }, {}, null,
      { collection_id: 'pcol_a' }, { collection_id: 'pcol_b' }, { collection_id: 7 }])).toEqual(['pcol_a', 'pcol_b']);
    expect(productCollectionIds([])).toEqual([]);
  });
});

describe('listProductCollections', () => {
  it('lists only the ids a product carries that have a title, by title in natural order, then by id', () => {
    const titles = new Map([['pcol_10', 'Item 10'], ['pcol_2', 'Item 2'], ['pcol_y', 'Same'], ['pcol_x', 'Same'],
      ['pcol_unused', 'Unused']]);
    expect(listProductCollections([{ collection_id: 'pcol_10' }, { collection_id: 'pcol_y' }, { collection_id: 'pcol_untitled' },
      { collection_id: 'pcol_2' }, { collection_id: 'pcol_x' }, { collection_id: 'pcol_2' }, {}], titles)).toEqual([
      { id: 'pcol_2', value: 'Item 2' }, { id: 'pcol_10', value: 'Item 10' }, { id: 'pcol_x', value: 'Same' }, { id: 'pcol_y', value: 'Same' },
    ]);
    expect(listProductCollections([{ collection_id: 'pcol_2' }], new Map())).toEqual([]);
  });
});

describe('filterProductAreaRowsByCollection', () => {
  type InCollection = Doc & { collection_id?: unknown };
  const mug: InCollection = { id: 'mug', title: 'Mug', collection_id: 'pcol_featured', variants: [
    { id: 'mug-a', title: 'A', prices: eur(500), stock: { status: 'in_stock' } },
    { id: 'mug-b', title: 'B', prices: eur(600), stock: { status: 'in_stock' } },
  ] };
  const tea: InCollection = { id: 'tea', title: 'Tea', collection_id: 'pcol_summer', variants: [
    { id: 'tea-1', prices: eur(300), stock: { status: 'in_stock' } }] };
  const plain: InCollection = { id: 'p', title: 'Plain', variants: [{ id: 'p-1', prices: eur(100), stock: { status: 'in_stock' } }] };
  const rows = productAreaRows([mug, tea, plain], traits, 'EUR');

  it("gives every variant row its product's collection id, and null without one", () => {
    expect(rows.map(({ id, collectionId }) => ({ id, collectionId }))).toEqual([
      { id: 'mug-a', collectionId: 'pcol_featured' }, { id: 'mug-b', collectionId: 'pcol_featured' },
      { id: 'tea-1', collectionId: 'pcol_summer' }, { id: 'p-1', collectionId: null },
    ]);
  });

  it('returns the same array for no collection', () => {
    expect(filterProductAreaRowsByCollection(rows, null)).toBe(rows);
    expect(filterProductAreaRowsByCollection(rows, '')).toBe(rows);
  });

  it('keeps only rows in the collection', () => {
    expect(filterProductAreaRowsByCollection(rows, 'pcol_featured').map((r) => r.id)).toEqual(['mug-a', 'mug-b']);
    expect(filterProductAreaRowsByCollection(rows, 'pcol_summer').map((r) => r.id)).toEqual(['tea-1']);
    expect(filterProductAreaRowsByCollection(rows, 'pcol_gone')).toEqual([]);
  });
});
