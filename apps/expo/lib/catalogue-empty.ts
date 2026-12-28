import { PRODUCTS_IN_STOCK_LABEL, PRODUCTS_ON_SALE_LABEL } from './products-area';

export type CatalogueEmpty = {
  /** The search as typed. */
  query: string;
  /** The picked category's name when it is a filter; an open category tile is the `place` instead. */
  category: string | null;
  onSale: boolean;
  /** In Stock switched on by the cashier, not by the setting. */
  inStock: boolean;
  tag: string | null;
  collection: string | null;
  place: string | null;
  /** The products on the till, or in the place, before any search or filter. */
  count: number;
};

/** v2's sentence for a Sale list that a search or a filter left empty (AUDIT 3). */
export function catalogueEmptyTitle({ query, category, onSale, inStock, tag, collection, place, count }: CatalogueEmpty): string {
  const search = query.trim();
  const conditions = [search && `“${search}”`, category, onSale && PRODUCTS_ON_SALE_LABEL, inStock && PRODUCTS_IN_STOCK_LABEL, tag, collection]
    .filter(Boolean).join(', ');
  if (count < 1 || !conditions) return 'Nothing here matches the filters';
  const where = place ? ` in ${place}` : '';
  return count === 1 ? `The only product${where} doesn't match ${conditions}`
    : `None of the ${count.toLocaleString()} products${where} match ${conditions}`;
}
