import { describe, expect, it } from 'vitest';
import type { ProductTraits, VariantSummary } from '@tallyui/core';
import {
  emptyChannelCount, PRODUCTS_NOT_IN_CHANNEL_DESCRIPTION,
  filterProductAreaRows, filterProductAreaRowsByCategory, filterProductAreaRowsByCollection, filterProductAreaRowsByTag, filterProductAreaRowsByStockStatus,
  filterProductAreaRowsOnSale, listProductCollections, listProductTags, productAreaItems, productAreaPlaceItems, productAreaProducts, productAreaRows,
  productAreaStockLine, PRODUCTS_STOCK_KIT, PRODUCTS_STOCK_PACK, reservedUnits, productCollectionIds, productOptionLines, productTags, productTypeIds, productTypeValue, PRODUCTS_VARIATIONS,
  filterPlaceRowsByOptions, PRODUCTS_SHOWING, searchOpensProduct, variantAttributes, variationsFooterAt,
  STOCK_STATUS_DOTS, type ProductAreaItem, type ProductAreaRow,
} from './products-area';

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

describe('price tax tooltips', () => {
  const pricing = { currency: 'EUR', pricesIncludeTax: true, taxRatesPpm: { default: 200000 } };
  const product = (prices: VariantSummary['prices'], id = 'p'): Doc => ({
    id, title: id, variants: [{ id: id + '-v', prices, stock: { status: 'in_stock' } }],
  });

  it.each([
    { currency: 'EUR', amount: 1200, rate: 200000, inclusive: true, expected: 'incl. €2.00 tax' },
    { currency: 'EUR', amount: 1000, rate: 200000, inclusive: false, expected: 'excl. €2.00 tax' },
    { currency: 'EUR', amount: 1200, rate: 200000, inclusive: false, taxInclusive: true, expected: 'incl. €2.00 tax' },
    { currency: 'EUR', amount: 1000, rate: 200000, inclusive: true, taxInclusive: false, expected: 'excl. €2.00 tax' },
    { currency: 'JPY', amount: 1100, rate: 100000, inclusive: true, expected: 'incl. ¥100 tax' },
    { currency: 'KWD', amount: 1150, rate: 150000, inclusive: true, expected: 'incl. KWD\u00a00.150 tax' },
    { currency: 'EUR', amount: 1, rate: 200000, inclusive: true, expected: undefined },
  ])('taxes $amount minor units of $currency (store $inclusive, price $taxInclusive)', ({ currency, amount, rate, inclusive, taxInclusive, expected }) => {
    const doc = product([{ currency, amount, kind: 'base', taxInclusive }]);
    const [row] = productAreaRows([doc], traits, currency, undefined, { currency, pricesIncludeTax: inclusive, taxRatesPpm: { default: rate } });
    expect(row.priceTaxTooltip).toBe(expected);
  });

  it.each([[70000, 'incl. €0.70 tax'], [0, undefined]] as const)("uses the variant's own rate of %i ppm", (reduced, expected) => {
    const doc = product(eur(1070));
    const getTaxClass = (item: Doc, id?: string) => item === doc && id === 'p-v' ? 'reduced' : undefined;
    const [row] = productAreaRows([doc], { ...traits, getTaxClass }, 'EUR', undefined,
      { ...pricing, taxRatesPpm: { default: 200000, reduced } });
    expect(row.priceTaxTooltip).toBe(expected);
  });

  it('taxes the current sale price', () => {
    const doc = product([...eur(2400), { currency: 'EUR', amount: 1200, kind: 'sale' }]);
    expect(productAreaRows([doc], traits, 'EUR', undefined, pricing)[0].priceTaxTooltip).toBe('incl. €2.00 tax');
  });

  it('omits the tooltip for a missing price, a tax-exempt product or missing pricing', () => {
    const doc = product(eur(1200));
    const plain = productAreaRows([doc], traits, 'EUR');
    expect(plain[0]).not.toHaveProperty('priceTaxTooltip');
    expect(productAreaRows([doc], { ...traits, getTaxStatus: () => 'none' }, 'EUR', undefined, pricing)).toStrictEqual(plain);
    const [missing] = productAreaRows([doc], traits, 'USD', undefined, { ...pricing, currency: 'USD' });
    expect(missing.price).toBe('—');
    expect(missing.priceTaxTooltip).toBeUndefined();
  });

  it('keeps the row whose tax class throws and still taxes the other rows', () => {
    const docs = ['first', 'second', 'third'].map(id => product(eur(1200), id));
    const getTaxClass = (doc: Doc) => {
      if (doc.id === 'second') throw new Error('Tax rules are loading');
      return undefined;
    };
    const rows = productAreaRows(docs, { ...traits, getTaxClass }, 'EUR', undefined, pricing);
    expect(rows.map(row => row.priceTaxTooltip)).toEqual(['incl. €2.00 tax', undefined, 'incl. €2.00 tax']);
    expect(rows[1]).toStrictEqual(productAreaRows([docs[1]], traits, 'EUR')[0]);
  });

  it('keeps the original rows when TallyUI cannot build the tax context', () => {
    const docs = [product(eur(1200))];
    expect(productAreaRows(docs, traits, 'EUR', undefined, { ...pricing, taxRatesPpm: { default: -1 } }))
      .toStrictEqual(productAreaRows(docs, traits, 'EUR'));
  });
});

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

  it('gives a row its one stock item\'s levels, or why its count is locked, and neither without a tracked item', () => {
    const levels = [{ location_id: 'a', stocked_quantity: 12, reserved_quantity: 2 }, { location_id: 'b', stocked_quantity: 1 }];
    const item = { required_quantity: 1, inventory: { location_levels: levels } };
    const fields = (variant: object) => {
      const [row] = productAreaRows([{ id: 'p', title: 'P', variants: [
        { id: 'v', prices: eur(100), stock: { status: 'in_stock', quantity: 10 }, ...variant }] }], traits, 'EUR');
      return Object.fromEntries(Object.entries(row).filter(([key]) => key === 'stockLevels' || key === 'stockLocked'));
    };
    const open = { stockLevels: [{ locationId: 'a', reserved: 2 }, { locationId: 'b', reserved: 0 }] };
    expect(fields({ manage_inventory: true, inventory_items: [item] })).toStrictEqual(open);
    expect(fields({ inventory_items: [{ inventory: item.inventory }] })).toStrictEqual(open);
    expect(fields({ inventory_items: [item, item] })).toStrictEqual({ stockLocked: PRODUCTS_STOCK_KIT });
    expect(fields({ inventory_items: [{ ...item, required_quantity: 6 }] })).toStrictEqual({ stockLocked: PRODUCTS_STOCK_PACK(6) });
    for (const none of [{}, { inventory_items: null }, { inventory_items: [] }, { inventory_items: [null] }, { inventory_items: [{ inventory: null }] },
      { manage_inventory: false, inventory_items: [item, item] }]) expect(fields(none)).toStrictEqual({});
  });

  it('counts the units reserved at the location, or all of them when no level names one', () => {
    const stockLevels = [{ locationId: 'a', reserved: 2 }, { locationId: 'b', reserved: 3 }];
    expect([reservedUnits({ stockLevels }, 'a'), reservedUnits({ stockLevels }, 'c'), reservedUnits({ stockLevels })]).toEqual([2, 0, 0]);
    expect(reservedUnits({ stockLevels: [{ reserved: 2 }, { reserved: 3 }] }, 'a')).toBe(5);
    expect(reservedUnits({}, 'a')).toBe(0);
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

describe('emptyChannelCount', () => {
  const empty = { products: [], pullState: 'synced' as const, error: undefined, unlisted: { count: 12, stale: false } };

  it('counts the products outside the channel, also after a stale check', () => {
    expect(emptyChannelCount(empty)).toBe(12);
    expect(emptyChannelCount({ ...empty, unlisted: { count: 12, stale: true } })).toBe(12);
  });

  it.each([
    ['a product in the channel', { products: [{}] }],
    ['a first pull still connecting', { pullState: 'connecting' as const }],
    ['a pull still running', { pullState: 'syncing' as const }],
    ['no pull yet', { pullState: undefined }],
    ['an error', { error: 'Failed to fetch' }],
    ['no product outside the channel', { unlisted: { count: 0, stale: false } }],
    ['no count yet', { unlisted: undefined }],
  ])('is 0 with %s', (_label, over) => {
    expect(emptyChannelCount({ ...empty, ...over })).toBe(0);
  });

  it.each([
    [1, "1 product in the store isn't in this till's sales channel. Add it to the channel in Medusa Admin."],
    [12, "12 products in the store aren't in this till's sales channel. Add them to the channel in Medusa Admin."],
    [1234, `${(1234).toLocaleString()} products in the store aren't in this till's sales channel. Add them to the channel in Medusa Admin.`],
  ])('words %i', (count, text) => {
    expect(PRODUCTS_NOT_IN_CHANNEL_DESCRIPTION(count)).toBe(text);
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

describe('searchOpensProduct', () => {
  it.each([
    ['an empty search', '  ', false], ['the full name', 'Crème Shirt', false], ['part of the name', 'shi', false],
    ['another case and no accent', 'CREME', false], ['an accent the name lacks', 'shírt', false],
    ['punctuation around a word', '"shirt",', false],    ['a SKU', 'CS-BLUE', true], ['the name plus a variation', 'shirt blue', true],
  ])('%s', (_, query, opens) => {
    expect(searchOpensProduct('Crème Shirt', query)).toBe(opens);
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

  it.each(['"mug"', 'mug,', '(blue) mug!'])('ignores punctuation around each word in %s', (query) => {
    const mug = row('mug', 'Blue Mug', 'K-20');
    expect(filterProductAreaRows([...rows, mug], query)).toEqual([mug]);
  });

  it('keeps the hyphen inside an SKU', () => {
    const mug = row('mug', 'Blue Mug', 'K-20');
    const cup = row('cup', 'Cup', 'K20');
    expect(filterProductAreaRows([mug, cup], 'K-20')).toEqual([mug]);
    expect(filterProductAreaRows([mug], 'K20')).toEqual([]);
  });

  it('returns no rows for punctuation alone', () => {
    expect(filterProductAreaRows([row('mug', 'Blue Mug!', 'K-20')], '- !')).toEqual([]);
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
    expect(filterProductAreaRowsByCategory(rows, ['food']).map((r) => r.id)).toEqual(['2', '3']);
    expect(filterProductAreaRowsByCategory(rows, ['drinks']).map((r) => r.id)).toEqual(['1', '2']);
    expect(filterProductAreaRowsByCategory(rows, ['hats'])).toEqual([]);
  });

  it('keeps rows in any of the categories, a row in both once', () => {
    expect(filterProductAreaRowsByCategory(rows, ['food', 'drinks']).map((r) => r.id)).toEqual(['1', '2', '3']);
  });

  it('returns the same array for no category', () => {
    expect(filterProductAreaRowsByCategory(rows, [])).toBe(rows);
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
  const docs = [mug, { id: 'cup', title: 'Cup', variants: [
    { ...mug.variants[1], id: 'cup-a', title: 'A' }, { ...mug.variants[1], id: 'cup-b' }] }];
  const rows = productAreaRows(docs, traits, 'EUR');
  const products = productAreaProducts(docs, traits, 'EUR');

  it('returns the same array when off', () => {
    expect(filterProductAreaRowsOnSale(rows, products, false)).toBe(rows);
  });

  it('keeps both mug variants and drops the cup with no variant on sale', () => {
    expect(filterProductAreaRowsOnSale(rows, products, true).map((r) => r.id)).toEqual(['mug-a', 'mug-b']);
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
    { id: 'material', title: 'Material', values: [{ value: 'Cotton' }] },
  ], variants: [['M', 'Red'], ['S', 'Blue'], ['M', 'Blue']].map(([size, color]) => ({
    id: `${size}-${color}`, prices: eur(500), stock: { status: 'in_stock' }, options: [
      { option_id: 'size', value: size }, color === 'Red' ? { id: 'red', value: color } : { option_id: 'color', value: color },
      { option_id: 'fit', value: 'Regular' },
    ],
  })) };

  it('gives a product its option filters: options with at least one carried value, in option order', () => {
    const [product] = productAreaProducts([hoodie], traits, 'EUR');
    expect(product.optionFilters).toEqual([
      { id: 'size', title: 'Size', values: [{ id: 'S', value: 'S' }, { id: 'M', value: 'M' }] },
      { id: 'color', title: 'Color', values: [{ id: 'Blue', value: 'Blue' }, { id: 'Red', value: 'Red' }] },
      { id: 'fit', title: 'Fit', values: [{ id: 'Regular', value: 'Regular' }] },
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
    expect([mug.price, mug.regularPrice, mug.salePrice, mug.onSale]).toEqual(['€6.00 – €8.00', '€6.00 – €10.00', '€8.00', false]);
  });

  it.each([
    { sales: [800, 500], expected: '€5.00 – €8.00' },
    { sales: [800, 800], expected: '€8.00' },
    { sales: [null, 800, null], expected: '€8.00' },
    { sales: [null, null], expected: '' },
  ])('shows "$expected" for variant sale prices $sales', ({ sales, expected }) => {
    const variants: VariantSummary[] = sales.map((amount, index) => ({
      id: `mug-${index}`, stock: { status: 'in_stock' },
      prices: amount === null ? eur(1000) : [...eur(1000), { amount, currency: 'EUR', kind: 'sale' }],
    }));
    expect(productAreaProducts([{ id: 'mug', title: 'Mug', variants }], traits, 'EUR')[0].salePrice).toBe(expected);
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

  it('sorts by name descending and keeps sub-rows in catalogue order', () => {
    expect(ids(productAreaItems(rows, products, { field: 'name', dir: 'desc' }, open, valueOf)))
      .toEqual(['shirt-one', 'mug', 'mug-a', 'mug-b']);
  });

  it('keeps sub-rows in catalogue order when shown lists them in reverse', () => {
    const shown = [rows[2], rows[0], rows[1]];
    expect(ids(productAreaItems(shown, products, null, open, valueOf))).toEqual(['mug', 'mug-a', 'mug-b', 'shirt-one']);
  });

  it('sorts by price descending and keeps sub-rows in catalogue order', () => {
    const shown = [rows[1], rows[2], rows[0]];
    expect(ids(productAreaItems(shown, products, { field: 'price', dir: 'desc' }, open, (item) => item.priceValue)))
      .toEqual(['shirt-one', 'mug', 'mug-a', 'mug-b']);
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

  it.each(['sku', 'barcode'] as const)('sorts a product as blank by %s with its variants in catalogue order below', (field) => {
    const shown = rows.map((row, i) => ({ ...row, [field]: ['001', 'A2', 'A10'][i] }));
    const codeOf = (item: ProductAreaItem) => item[field];
    expect(ids(productAreaItems(shown, products, { field, dir: 'asc' }, open, codeOf)))
      .toEqual(['mug', 'mug-a', 'mug-b', 'shirt-one']);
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
  const ids = (items: ProductAreaItem[]) => items.map((item) => item.id);

  it("gives only the product's shown variants, as plain rows labelled by title", () => {
    const items = productAreaPlaceItems(rows, product);
    expect(items).toEqual([
      { ...rows[1], kind: 'variant', sub: false, label: 'A' },
      { ...rows[2], kind: 'variant', sub: false, label: 'B' },
    ]);
    expect(ids(productAreaPlaceItems(rows.filter((row) => row.id !== 'mug-a'), product))).toEqual(['mug-b']);
  });

  it('keeps variant order even when the rows arrive reversed', () => {
    const reversed = [rows[2], rows[0], rows[1]];
    expect(ids(productAreaPlaceItems(reversed, product))).toEqual(['mug-a', 'mug-b']);
  });

  it('gives nothing for an empty shown list', () => {
    expect(productAreaPlaceItems([], product)).toEqual([]);
  });
});

it('formats both counts in the Products footer with the local number format', () => {
  expect(PRODUCTS_SHOWING(1234, 12345)).toBe(`Showing ${(1234).toLocaleString()} of ${(12345).toLocaleString()}`);
  expect(PRODUCTS_SHOWING(3, 12)).toBe('Showing 3 of 12');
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
