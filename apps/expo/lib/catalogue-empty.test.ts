import { expect, it } from 'vitest';
import { catalogueEmptyTitle, type CatalogueEmpty } from './catalogue-empty';

const none: CatalogueEmpty = { query: '', category: null, onSale: false, inStock: false, tag: null, collection: null, place: null, count: 42 };
const title = (change: Partial<CatalogueEmpty>) => catalogueEmptyTitle({ ...none, ...change });

it.each<[string, Partial<CatalogueEmpty>, string]>([
  ['the search as typed, without outer spaces', { query: '  red shirt ' }, 'None of the 42 products match “red shirt”'],
  ['every condition in order', { query: 'a', category: 'Fruit', onSale: true, inStock: true, tag: 'Organic', collection: 'Summer' },
    'None of the 42 products match “a”, Fruit, On Sale, In Stock, Organic, Summer'],
  ['filters without a search', { onSale: true, tag: 'Organic' }, 'None of the 42 products match On Sale, Organic'],
  ['a place', { query: 'a', place: 'Fruit', count: 2 }, 'None of the 2 products in Fruit match “a”'],
  ['one product', { query: 'a', count: 1 }, "The only product doesn't match “a”"],
  ['one product in a place', { onSale: true, place: 'Fruit', count: 1 }, "The only product in Fruit doesn't match On Sale"],
  ['a large count, written like the other counts', { query: 'a', count: 12345 }, `None of the ${(12345).toLocaleString()} products match “a”`],
  ['no products', { query: 'a', count: 0 }, 'Nothing here matches the filters'],
  ['no condition with a name', { query: '  ' }, 'Nothing here matches the filters'],
])('names %s', (_, change, expected) => { expect(title(change)).toBe(expected); });
