import { formatMoney, resolvePrice, resolvePriceRange, type Money, type ProductTraits, type StockLevel, type StoreSettings } from '@tallyui/core';
import { catalogueEntries, createTaxContext, productCategories, sortProducts, taxFiguresForBasket, taxProviderProps,
  type ProductSort, type ProductSortValue, type TaxContext } from '@tallyui/pos';
import type { CatalogueSnapshot } from './catalogue-snapshot';
import { matchesWords } from './search-words';

export type ProductAreaRow = {
  id: string; name: string; sku: string; barcode: string; price: string; stock: string;
  stockValue: number | undefined; priceValue: number | undefined;
  priceTaxTooltip?: string;
  stockStatus: StockLevel['status']; categories: string; categoryIds: string[];
  // v2's Regular and Sale price: the price before a Medusa sale price list, and the sale price ('' without a sale).
  regularPrice: string; salePrice: string; onSale: boolean;
  createdAt: string; updatedAt: string;
  // The product's Medusa tag ids, shared by its variant rows.
  tagIds: string[];
  // The product's Medusa product collection id (null without one), shared by its variant rows.
  collectionId: string | null;
  // The product's primary image (Medusa's thumbnail), shared by its variant rows.
  imageUrl?: string;
  // The product's Medusa product type value ('' without one), shared by its variant rows.
  type: string;
  // The variant's option values, "Size: M, Color: Blue" in the product's option order ('' without any).
  attributes: string;
  // What its one Medusa stock item holds back for orders, per stock location.
  stockLevels?: { locationId?: string; reserved: number }[];
  // Why its count can't be typed here, for a variant made of several stock items or several units of one.
  stockLocked?: string;
};

/** The product type's value: the document's own `type.value`, else the `type_id` looked up in `types`, else ''. */
export function productTypeValue(doc: unknown, types?: ReadonlyMap<string, string>): string {
  const { type, type_id: id } = (doc ?? {}) as { type?: { value?: unknown } | null; type_id?: unknown };
  const value = type?.value;
  if (typeof value === 'string' && value !== '') return value;
  return (typeof id === 'string' && types?.get(id)) || '';
}

/** The products' non-empty `type_id`s, once each, sorted. */
export function productTypeIds(products: readonly unknown[]): string[] {
  const ids = new Set<string>();
  for (const product of products) {
    const id = (product as { type_id?: unknown } | null)?.type_id;
    if (typeof id === 'string' && id !== '') ids.add(id);
  }
  return [...ids].sort();
}

type ProductOption = { id: string; title: string; values: { id?: unknown; value: string }[] };
// The cached Medusa product's `options` ({ id, title, values: [{ id, value }] }), malformed entries dropped.
function productOptions(doc: unknown): ProductOption[] {
  const options = (doc as { options?: unknown } | null)?.options;
  if (!Array.isArray(options)) return [];
  return options.filter((option) => typeof option?.id === 'string' && typeof option.title === 'string').map((option) => ({
    id: option.id, title: option.title,
    values: Array.isArray(option.values) ? option.values.filter((value: { value?: unknown } | null) => typeof value?.value === 'string') : [],
  }));
}

/** One "<title>: <value>, <value>" line per option of the document that has values, in the document's order. */
export function productOptionLines(doc: unknown): ProductAreaProduct['options'] {
  return productOptions(doc).filter((option) => option.values.length)
    .map((option) => ({ name: option.title, values: option.values.map(({ value }) => value) }));
}

/** The variant's option values as "<title>: <value>" joined by ", " in the product's option order; a value resolves to
 * its option by `option_id`, else by its own id among the option's values, and is skipped when neither matches. */
export function variantAttributes(doc: unknown, variantId: string): string {
  const options = productOptions(doc);
  const chosen = variantOptionValues(doc, variantId, options);
  return options.filter(({ id }) => chosen.has(id)).map(({ id, title }) => `${title}: ${chosen.get(id)}`).join(', ');
}

function variantOptionValues(doc: unknown, variantId: string, options: ProductOption[]): Map<string, string> {
  const variants = (doc as { variants?: unknown } | null)?.variants;
  const values = Array.isArray(variants) ? variants.find((variant) => variant?.id === variantId)?.options : undefined;
  const chosen = new Map<string, string>();
  if (!Array.isArray(values)) return chosen;
  for (const value of values) {
    if (typeof value?.value !== 'string' || value.value === '') continue;
    const option = options.find(({ id }) => id === value.option_id)
      ?? (typeof value.id === 'string' ? options.find((candidate) => candidate.values.some(({ id }) => id === value.id)) : undefined);
    if (option && !chosen.has(option.id)) chosen.set(option.id, value.value);
  }
  return chosen;
}

export type ProductTag = { id: string; value: string };
export type ProductOptionFilter = { id: string; title: string; values: ProductTag[] };
export const PRODUCTS_OPTION_SEARCH = (title: string) => `Search ${title}`;
export const PRODUCTS_OPTION_NONE = 'No values match.';
export const PRODUCTS_NONE_WITH_OPTIONS = 'No variations have the chosen options.';

/** The Medusa product's `tags` ({ id, value }), read from the document: TallyUI's product traits have no tag accessor. */
export function productTags(doc: unknown): ProductTag[] {
  const tags = (doc as { tags?: unknown } | null)?.tags;
  if (!Array.isArray(tags)) return [];
  return tags.filter((tag): tag is ProductTag => typeof tag?.id === 'string' && tag.id !== ''
    && typeof tag.value === 'string' && tag.value !== '').map(({ id, value }) => ({ id, value }));
}

const byValue = (a: ProductTag, b: ProductTag) =>
  a.value.localeCompare(b.value, undefined, { numeric: true, sensitivity: 'base' }) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Every tag across the products, once per id (the first value seen), by value in natural order, then by id. */
export function listProductTags(products: readonly unknown[]): ProductTag[] {
  const byId = new Map<string, ProductTag>();
  for (const product of products) for (const tag of productTags(product)) if (!byId.has(tag.id)) byId.set(tag.id, tag);
  return [...byId.values()].sort(byValue);
}

/** The Medusa product's `collection_id`, or null when it is missing, empty or not a string. */
export function productCollectionId(doc: unknown): string | null {
  const id = (doc as { collection_id?: unknown } | null)?.collection_id;
  return typeof id === 'string' && id !== '' ? id : null;
}

/** The products' non-empty `collection_id`s, once each, sorted. */
export function productCollectionIds(products: readonly unknown[]): string[] {
  return [...new Set(products.map(productCollectionId).filter((id): id is string => id !== null))].sort();
}

/** The products' collections that have a title in `titles` (id → title), as `{ id, value: title }`, sorted as the tags. */
export function listProductCollections(products: readonly unknown[], titles: ReadonlyMap<string, string>): ProductTag[] {
  return productCollectionIds(products).flatMap((id) => {
    const value = titles.get(id);
    return value ? [{ id, value }] : [];
  }).sort(byValue);
}

export const PRODUCTS_ADMIN_NOTE = 'Products are read-only here. Edit names, prices and stock in Medusa Admin.';
export const PRODUCTS_EDIT_DENIED = "You don't have permission to edit products. An administrator can grant it in Medusa Admin.";
export const PRODUCTS_STOCK_KIT = 'Made up of several stock items. Count them in Medusa Admin.';
export const PRODUCTS_STOCK_PACK = (units: number) => `Uses ${units.toLocaleString()} of its stock item per sale. Count the single items in Medusa Admin.`;
export const PRODUCT_SHEET_OFFLINE = 'Changes need a connection.';

const listed = (items: string[]) => items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items.at(-1)}` : items.join('');

/** The line above the table: what this login edits here, and what stays in Medusa Admin. Stock counts need the price edit. */
export function productsAdminNote({ prices, stock, barcodes, details = false }: { prices: boolean; stock: boolean; barcodes: boolean; details?: boolean }): string {
  const counts = prices && stock;
  const here = listed([...(details ? ['names'] : []), ...(prices ? ['regular prices'] : []), ...(counts ? ['stock counts'] : []), ...(barcodes ? ['barcodes'] : [])]);
  if (!here) return PRODUCTS_ADMIN_NOTE;
  const inAdmin = listed([...(details ? [] : ['names']), prices ? 'sale prices' : 'prices', ...(counts ? [] : ['stock'])]);
  return `${here[0].toUpperCase()}${here.slice(1)} can be edited here. Edit ${inAdmin} in Medusa Admin.`;
}

export const PRODUCTS_LOADING = 'Loading the catalogue…';
// Shown when the catalogue read failed; the read's own message goes to the console.
export const PRODUCTS_LOAD_FAILED = 'The catalogue could not load.';
export const PRODUCTS_EMPTY = 'No products yet';
export const PRODUCTS_EMPTY_DESCRIPTION = 'Products you add to the store will appear here.';
export const PRODUCTS_NOT_IN_CHANNEL = 'No products in this sales channel';
export const PRODUCTS_NOT_IN_CHANNEL_DESCRIPTION = (count: number): string => count === 1
  ? "1 product in the store isn't in this till's sales channel. Add it to the channel in Medusa Admin."
  : `${count.toLocaleString()} products in the store aren't in this till's sales channel. Add them to the channel in Medusa Admin.`;
/** How many store products the till's sales channel leaves out when that is why its catalogue is empty, else 0. */
export function emptyChannelCount({ products, pullState, error, unlisted }:
  Pick<CatalogueSnapshot, 'products' | 'pullState' | 'error' | 'unlisted'>): number {
  return products.length === 0 && pullState === 'synced' && !error ? unlisted?.count ?? 0 : 0;
}
export const PRODUCTS_NONE_MATCH = (total: number, parts: string[]): string =>
  total === 1 ? `The only product doesn't match ${parts.join(', ')}` : `None of the ${total.toLocaleString()} products match ${parts.join(', ')}`;
export const PRODUCTS_IN_STOCK_LABEL = 'In Stock';
// v2's stock status pill offers these choices in this order.
export const PRODUCTS_STOCK_FILTER_OPTIONS = [
  { value: 'in_stock', label: 'In Stock' }, { value: 'out_of_stock', label: 'Out of Stock' }, { value: 'backorder', label: 'On Backorder' },
] as const;
export const PRODUCTS_ON_SALE_LABEL = 'On Sale';
export const PRODUCTS_CATEGORIES_LABEL = 'Category';
export const PRODUCTS_CATEGORIES_SEARCH = 'Search categories';
export const PRODUCTS_CATEGORIES_REMOVE = 'Remove category';
export const PRODUCTS_CATEGORIES_NONE = 'No category found';
export const PRODUCTS_TAGS_LABEL = 'Tags';
export const PRODUCTS_TAGS_SEARCH = 'Search Tags';
export const PRODUCTS_TAGS_NONE = 'No tags match.';
export const PRODUCTS_COLLECTIONS_LABEL = 'Collections';
export const PRODUCTS_COLLECTIONS_SEARCH = 'Search Collections';
export const PRODUCTS_COLLECTIONS_NONE = 'No collections match.';
// The footer under the list: rows shown after the search and chips, of the sellable catalogue's rows.
export const PRODUCTS_SHOWING = (shown: number, total: number) => `Showing ${shown.toLocaleString()} of ${total.toLocaleString()}`;
export const PRODUCTS_SCAN_MATCHES = (count: number): string =>
  count === 0 ? 'No products match' : count === 1 ? '1 product matches' : `${count.toLocaleString()} products match`;

export const STOCK_STATUS_LABELS: Record<StockLevel['status'], string> = {
  in_stock: 'In stock', out_of_stock: 'Out of stock', backorder: 'On backorder', unknown: '—',
};

/** The status dot's colour, as TallyUI's `ProductStockBadge` colours its dot. */
export const STOCK_STATUS_DOTS: Record<StockLevel['status'], string> = {
  in_stock: 'bg-success', out_of_stock: 'bg-destructive', backorder: 'bg-warning', unknown: 'bg-muted',
};

/** The phone row's stock line: "<quantity> · <status>" when the variant has a quantity, else the status alone. */
export function productAreaStockLine(row: Pick<ProductAreaRow, 'stock' | 'stockStatus'>): string {
  const label = STOCK_STATUS_LABELS[row.stockStatus];
  return row.stock === label ? label : `${row.stock} · ${label}`;
}

function variantInventory(doc: unknown, variantId: string): Pick<ProductAreaRow, 'stockLevels' | 'stockLocked'> {
  const variants = (doc as { variants?: unknown } | null)?.variants;
  const variant = Array.isArray(variants) ? variants.find((item) => item?.id === variantId) : undefined;
  if (variant?.manage_inventory === false || !Array.isArray(variant?.inventory_items)) return {};
  const items = variant.inventory_items.filter(Boolean);
  if (items.length > 1) return { stockLocked: PRODUCTS_STOCK_KIT };
  const units = Number(items[0]?.required_quantity ?? 1);
  if (units > 1) return { stockLocked: PRODUCTS_STOCK_PACK(units) };
  const levels = items[0]?.inventory?.location_levels;
  if (!Array.isArray(levels) || !levels.length) return {};
  return { stockLevels: levels.map((level) => ({
    ...(level?.location_id == null ? {} : { locationId: String(level.location_id) }), reserved: Number(level?.reserved_quantity) || 0 })) };
}

/** The units reserved at the location; levels that name no location all count, as in TallyUI's stock trait. */
export function reservedUnits({ stockLevels = [] }: Pick<ProductAreaRow, 'stockLevels'>, locationId?: string): number {
  const located = stockLevels.some((level) => level.locationId !== undefined);
  return stockLevels.reduce((sum, level) => !located || level.locationId === locationId ? sum + level.reserved : sum, 0);
}

/** One row per sellable variant, as the Sale's catalogue lists them; `types` maps a product type id to its value. */
export function productAreaRows(products: readonly unknown[], traits: ProductTraits, currency: string,
  types?: ReadonlyMap<string, string>, pricing?: StoreSettings): ProductAreaRow[] {
  let taxContext: TaxContext | undefined;
  if (pricing) {
    try { taxContext = createTaxContext(taxProviderProps(pricing)); }
    catch { /* The catalogue can still display prices without a usable rate map. */ }
  }
  return catalogueEntries([...products], traits).map(({ product, variant }) => {
    const { created_at, updated_at } = product as { created_at?: unknown; updated_at?: unknown };
    const name = traits.getName(product);
    const categories = productCategories(product, traits);
    const resolved = resolvePrice(variant.prices, currency);
    const label = (money?: Money) => (money ? formatMoney(money) : undefined) ?? '—';
    const row: ProductAreaRow = {
      id: variant.id,
      name: traits.getVariantCount(product) > 1 && variant.title ? `${name} · ${variant.title}` : name,
      sku: variant.sku ?? '',
      barcode: variant.barcode ?? '',
      price: label(resolved?.current),
      priceValue: resolved?.current.amount,
      regularPrice: label(resolved?.was ?? resolved?.current),
      salePrice: resolved?.was ? label(resolved.current) : '',
      onSale: Boolean(resolved?.was),
      createdAt: typeof created_at === 'string' && Number.isFinite(Date.parse(created_at)) ? created_at : '',
      updatedAt: typeof updated_at === 'string' && Number.isFinite(Date.parse(updated_at)) ? updated_at : '',
      stock: typeof variant.stock.quantity === 'number' ? variant.stock.quantity.toLocaleString() : STOCK_STATUS_LABELS[variant.stock.status],
      stockValue: typeof variant.stock.quantity === 'number' ? variant.stock.quantity : undefined,
      stockStatus: variant.stock.status,
      categories: categories.map((category) => category.name).join(', '),
      categoryIds: categories.map((category) => category.id),
      tagIds: productTags(product).map((tag) => tag.id),
      collectionId: productCollectionId(product),
      imageUrl: traits.getImageUrl(product),
      type: productTypeValue(product, types),
      attributes: variantAttributes(product, variant.id),
      ...variantInventory(product, variant.id),
    };
    if (!taxContext || !resolved || row.price === '—') return row;
    try {
      if (traits.getTaxStatus?.(product, variant.id) === 'none') return row;
      const ratePpm = taxContext.getTaxRatePpm(traits.getTaxClass?.(product, variant.id));
      if (ratePpm === 0) return row;
      const taxInclusive = resolved.current.taxInclusive ?? taxContext.pricesIncludeTax;
      const { taxMinor } = taxFiguresForBasket(currency, taxContext.pricesIncludeTax, [{
        unitPriceMinor: resolved.current.amount, quantity: 1, taxInclusive, taxLines: [{ ratePpm }],
      }], taxContext.rounding);
      if (taxMinor !== 0) {
        const amount = formatMoney({ amount: taxMinor, currency: resolved.current.currency });
        if (amount) row.priceTaxTooltip = `${taxInclusive ? 'incl.' : 'excl.'} ${amount} tax`;
      }
    } catch { /* The connector's tax rules may still be loading for this product. */ }
    return row;
  });
}

// v2's Expanded rows: a product with several sellable variants has a row of its own, its variants open as rows under it.
export type ProductAreaProduct = Omit<ProductAreaRow, 'sku' | 'barcode' | 'onSale' | 'attributes' | 'stockLevels' | 'stockLocked'> & {
  sku: ''; barcode: ''; onSale: false; attributes: '';
  // One "<group>: <value>, <value>" line per option group, as v2's "Size: XS, S, M".
  options: { name: string; values: string[] }[];
  optionFilters: ProductOptionFilter[];
  optionMatches?: ReadonlySet<string>;
  variantOptions: Record<string, Record<string, string>>;
  variantStock: Record<string, StockLevel>;
  // Its variant rows' ids in catalogue order, with the variant's title (its id when it has none).
  variants: { id: string; title: string }[];
};

// "€20.00 – €25.00" (an en dash), one price when the ends meet, or a dash when no variant resolves.
const rangeLabel = (range?: { min: Money; max: Money }) => {
  if (!range) return '—';
  const min = formatMoney(range.min) ?? '—';
  return range.min.amount === range.max.amount ? min : `${min} – ${formatMoney(range.max) ?? '—'}`;
};
const STATUS_ORDER: StockLevel['status'][] = ['in_stock', 'backorder', 'out_of_stock'];
function stockSummary(levels: StockLevel[]) {
  const stockStatus = STATUS_ORDER.find((status) => levels.some((level) => level.status === status)) ?? 'unknown';
  const quantities = levels.map((level) => level.quantity);
  const stockValue = quantities.every((quantity) => typeof quantity === 'number')
    ? quantities.reduce((sum: number, quantity) => sum + quantity!, 0) : undefined;
  const stock = stockValue?.toLocaleString() ?? STOCK_STATUS_LABELS[stockStatus];
  return { stockStatus, stock, stockValue };
}

/** One entry per product with more than one sellable variant; a single-variant product stays a plain variant row. */
export function productAreaProducts(products: readonly unknown[], traits: ProductTraits, currency: string,
  types?: ReadonlyMap<string, string>): ProductAreaProduct[] {
  const byProduct = new Map<unknown, ReturnType<typeof catalogueEntries>>();
  for (const entry of catalogueEntries([...products], traits)) {
    byProduct.set(entry.product, [...byProduct.get(entry.product) ?? [], entry]);
  }
  return [...byProduct].filter(([, entries]) => entries.length > 1).map(([product, entries]) => {
    const { created_at, updated_at } = product as { created_at?: unknown; updated_at?: unknown };
    const variants = entries.map(({ variant }) => variant);
    const options = productOptions(product);
    const resolved = variants.map(({ id }) => variantOptionValues(product, id, options));
    const optionFilters = options.flatMap(({ id, title, values }) => {
      const carried = new Set(resolved.flatMap((chosen) => chosen.get(id) ?? []));
      if (carried.size === 0) return [];
      const ordered = new Set([...values.map(({ value }) => value).filter((value) => carried.has(value)), ...carried]);
      return [{ id, title, values: [...ordered].map((value) => ({ id: value, value })) }];
    });
    const categories = productCategories(product, traits);
    const variantStock = Object.fromEntries(variants.map(({ id, stock }) => [id, stock]));
    // TallyUI's getVariantOptions when it gives groups; else the cached document's own options.
    const groups = traits.getVariantOptions?.(product) ?? [];
    const range = resolvePriceRange(variants, currency);
    const prices = variants.map((variant) => resolvePrice(variant.prices, currency));
    const regular = prices.flatMap((resolved) =>
      resolved ? [{ prices: [{ ...(resolved.was ?? resolved.current), kind: 'base' as const }] }] : []);
    const sale = resolvePriceRange(variants.filter((_, index) => prices[index]?.was), currency);
    return {
      id: traits.getId ? traits.getId(product) : (product as { id: string }).id,
      name: traits.getName(product),
      optionFilters, variantOptions: Object.fromEntries(variants.map(({ id }, index) => [id, Object.fromEntries(resolved[index])])),
      options: groups.length ? groups.map(({ name, values }) => ({ name, values })) : productOptionLines(product),
      variants: variants.map((variant) => ({ id: variant.id, title: variant.title || variant.id })),
      sku: '', barcode: '', onSale: false, attributes: '', type: productTypeValue(product, types),
      createdAt: typeof created_at === 'string' && Number.isFinite(Date.parse(created_at)) ? created_at : '',
      updatedAt: typeof updated_at === 'string' && Number.isFinite(Date.parse(updated_at)) ? updated_at : '',
      price: rangeLabel(range),
      priceValue: range?.min.amount,
      regularPrice: rangeLabel(resolvePriceRange(regular, currency)),
      salePrice: sale ? rangeLabel(sale) : '',
      variantStock, ...stockSummary(variants.map(({ stock }) => stock)),
      categories: categories.map((category) => category.name).join(', '),
      categoryIds: categories.map((category) => category.id),
      tagIds: productTags(product).map((tag) => tag.id),
      collectionId: productCollectionId(product),
      imageUrl: traits.getImageUrl(product),
    };
  });
}

export function filterPlaceRowsByOptions(rows: ProductAreaRow[], product: ProductAreaProduct,
  chosen: Readonly<Record<string, string>>): ProductAreaRow[] {
  const effective = Object.entries(chosen).filter(([id, value]) => product.optionFilters.some((filter) =>
    filter.id === id && filter.values.some((item) => item.id === value)));
  return effective.length ? rows.filter((row) => effective.every(([id, value]) => product.variantOptions[row.id]?.[id] === value)) : rows;
}

/** What the table and the phone list render: a product row (`shown` = its variant rows left after the filters), or a
 * variant row, `sub` under its product row, `label` being what its Product cell shows. */
export type ProductAreaItem = ({ kind: 'product' } & ProductAreaProduct & { shown: number; open: boolean })
  | ({ kind: 'variant'; sub: boolean; label: string } & ProductAreaRow);

function sortProductAreaItems(items: ProductAreaItem[], sort: ProductSort | null,
  valueOf: (item: ProductAreaItem, field: string) => ProductSortValue): ProductAreaItem[] {
  const field = sort?.field;
  if (!sort || (field !== 'sku' && field !== 'barcode')) return sortProducts(items, sort, valueOf);
  // v2 sorts codes as plain text, with blanks first ascending and digits compared one by one.
  const collator = new Intl.Collator('en', { sensitivity: 'base' });
  const direction = sort.dir === 'asc' ? 1 : -1;
  return [...items].sort((a, b) => direction * collator.compare(a[field] ?? '', b[field] ?? ''));
}

/** The filtered variant rows as v2's Expanded rows: a product row stands in for its variants, which follow it as sub-rows
 * (only those shown) while it is open. Top-level items follow `sort` and sub-rows keep catalogue order. */
export function productAreaItems(shown: ProductAreaRow[], products: ProductAreaProduct[], sort: ProductSort | null,
  isOpen: (productId: string) => boolean, valueOf: (item: ProductAreaItem, field: string) => ProductSortValue,
  stockStatus?: StockLevel['status'] | null): ProductAreaItem[] {
  const owners = new Map(products.flatMap((product) => product.variants.map((variant) => [variant.id, product] as const)));
  // Each product's shown variant rows, by product id; the product takes its first shown variant's place.
  const subRows = new Map<string, ProductAreaRow[]>();
  const top: (ProductAreaRow | ProductAreaProduct)[] = [];
  for (const row of shown) {
    const product = owners.get(row.id);
    if (!product) { top.push(row); continue; }
    if (!subRows.has(product.id)) { subRows.set(product.id, []); top.push(product); }
    if (!product.optionMatches || product.optionMatches.has(row.id)) subRows.get(product.id)!.push(row);
  }
  const items = top.map((entry): ProductAreaItem => 'variants' in entry
    ? { ...entry, ...(stockStatus ? stockSummary(subRows.get(entry.id)!.map(({ id }) => entry.variantStock[id])) : {}),
      kind: 'product', shown: subRows.get(entry.id)!.length, open: isOpen(entry.id) }
    : { ...entry, kind: 'variant', sub: false, label: entry.name });
  return sortProductAreaItems(items, sort, valueOf).flatMap((item) => {
    if (item.kind !== 'product' || !item.open) return [item];
    const byId = new Map(subRows.get(item.id)!.map((row) => [row.id, row]));
    const subs = item.variants.flatMap(({ id, title }): ProductAreaItem[] => {
      const row = byId.get(id);
      return row ? [{ ...row, kind: 'variant', sub: true, label: title }] : [];
    });
    return [item, ...subs];
  });
}

// v2's variable-product-row/variations/footer.tsx ends each expanded product with its count.
export function variationsFooterAt(items: ProductAreaItem[], index: number): { productId: string; shown: number; total: number } | null {
  const item = items[index];
  if (item.kind === 'product' ? item.shown !== 0 : !item.sub) return null;
  const next = items[index + 1];
  if (next?.kind === 'variant' && next.sub) return null;
  for (let i = index; i >= 0; i--) {
    const product = items[i];
    if (product.kind === 'product') {
      return product.open ? { productId: product.id, shown: product.shown, total: product.variants.length } : null;
    }
  }
  return null;
}

/** v2's Open in place: plain rows labelled by variant title, in the product's own order. */
export function productAreaPlaceItems(shown: ProductAreaRow[], product: ProductAreaProduct): ProductAreaItem[] {
  const rows = new Map(shown.map((row) => [row.id, row]));
  return product.variants.filter(({ id }) => rows.has(id))
    .map(({ id, title }): ProductAreaItem => ({ ...rows.get(id)!, kind: 'variant', sub: false, label: title }));
}

/** The product row's toggle: "2 variations", or "1 of 2 variations" while the filters leave fewer. */
export const PRODUCTS_VARIATIONS = (shown: number, total: number) =>
  `${shown === total ? '' : `${shown} of `}${total} ${total === 1 ? 'variation' : 'variations'}`;

/** Rows of products in any of the categories; an empty list keeps them all. */
export function filterProductAreaRowsByCategory(rows: ProductAreaRow[], categoryIds: readonly string[]): ProductAreaRow[] {
  if (!categoryIds.length) return rows;
  return rows.filter((row) => row.categoryIds.some((id) => categoryIds.includes(id)));
}

/** Rows of products carrying the tag; no tag (null or '') keeps them all. */
export function filterProductAreaRowsByTag(rows: ProductAreaRow[], tagId: string | null): ProductAreaRow[] {
  if (!tagId) return rows;
  return rows.filter((row) => row.tagIds.includes(tagId));
}

/** Rows of products in the collection; no collection (null or '') keeps them all. */
export function filterProductAreaRowsByCollection(rows: ProductAreaRow[], collectionId: string | null): ProductAreaRow[] {
  if (!collectionId) return rows;
  return rows.filter((row) => row.collectionId === collectionId);
}

/** Whether a search opens the product's row: only when its own name lacks one of the words, so a variation supplied it. */
export function searchOpensProduct(name: string, query: string): boolean {
  return !matchesWords(query, [name]);
}

/** Rows whose name, SKU or barcode holds every term of the query, ignoring case (v2: "finds products by name, SKU or
 * barcode"); an empty query keeps them all. */
export function filterProductAreaRows(rows: ProductAreaRow[], query: string): ProductAreaRow[] {
  if (!query.trim()) return rows;
  return rows.filter((row) => matchesWords(query, [row.name, row.sku, row.barcode]));
}

/** Only rows with the picked stock status; off returns the same array. */
export function filterProductAreaRowsByStockStatus(rows: ProductAreaRow[], status: StockLevel['status'] | null): ProductAreaRow[] {
  if (status === null) return rows;
  return rows.filter((row) => row.stockStatus === status);
}

/** On Sale keeps every variant of a product with a sale price on any variant. */
export function filterProductAreaRowsOnSale(rows: ProductAreaRow[], products: ProductAreaProduct[], onSaleOnly: boolean): ProductAreaRow[] {
  if (!onSaleOnly) return rows;
  const ids = new Set(rows.filter((row) => row.onSale).map((row) => row.id));
  for (const { variants } of products) {
    if (variants.some(({ id }) => ids.has(id))) variants.forEach(({ id }) => ids.add(id));
  }
  return rows.filter((row) => ids.has(row.id));
}
