import { resolvePrice, type ProductTerm, type ProductTraits } from '@tallyui/core';
import { catalogueEntries } from '@tallyui/pos';
import { productCollectionId, productTags } from './products-area';
import type { SessionStorage } from './session';

/** The Sale's stored pills beside In Stock (kept under its own key): Medusa sale price lists, a product tag
 * id and a product collection id. */
export type SaleFilters = { onSale: boolean; tag: string | null; collection: string | null };
export const NO_SALE_FILTERS: SaleFilters = { onSale: false, tag: null, collection: null };

// One key per store on this device, apart from the Products area's chips.
const PREFIX = 'medusapos.sale-filters.';
const id = (value: unknown) => (typeof value === 'string' && value !== '' ? value : null);

/** Each field read on its own: a missing, corrupt or wrongly typed one is its default. Never throws. */
export function loadSaleFilters(storage: SessionStorage | null, baseUrl: string): SaleFilters {
  let value: unknown = null;
  try { value = JSON.parse(storage?.getItem(PREFIX + baseUrl) ?? 'null'); } catch { /* corrupt: the defaults */ }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return NO_SALE_FILTERS;
  const { onSale, tag, collection } = value as Record<string, unknown>;
  return { onSale: onSale === true, tag: id(tag), collection: id(collection) };
}

export function saveSaleFilters(storage: SessionStorage | null, baseUrl: string, filters: SaleFilters): void {
  try {
    storage?.setItem(PREFIX + baseUrl, JSON.stringify(filters));
  } catch (error) { console.warn('Could not save the Sale filters:', error); }
}

/** As in v2, In Stock starts lit unless the store has a saved false choice. */
export function loadSaleInStock(storage: SessionStorage | null, baseUrl: string): boolean {
  try { return JSON.parse(storage?.getItem(`medusapos.sale-in-stock.${baseUrl}`) ?? 'true') !== false; } catch { return true; }
}

export function saveSaleInStock(storage: SessionStorage | null, baseUrl: string, on: boolean): void {
  try { storage?.setItem(`medusapos.sale-in-stock.${baseUrl}`, JSON.stringify(on)); }
  catch (error) { console.warn('Could not save the Sale In Stock filter:', error); }
}

/** Some variant's price in `currency` comes from a Medusa sale price list (it has a `was`). */
export function isOnSale<Doc>(product: Doc, traits: ProductTraits<Doc>, currency: string): boolean {
  return catalogueEntries([product], traits, { currency }).some(({ variant }) => Boolean(resolvePrice(variant.prices, currency)?.was));
}

export function saleTerms(doc: unknown, titles: ReadonlyMap<string, string>): ProductTerm[] {
  const terms = productTags(doc).map(({ id, value }) => ({ group: 'tag', groupName: 'Tag', id, name: value }));
  const collection = productCollectionId(doc);
  const title = collection && titles.get(collection);
  if (collection && title) terms.push({ group: 'collection', groupName: 'Collection', id: collection, name: title });
  return terms;
}
