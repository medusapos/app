import { useEffect, useState } from 'react';
import type { ProductTraits } from '@tallyui/core';
import { hasTerm, inCategory, listCategories, listTermGroups, type ProductSort } from '@tallyui/pos';
import { isOnSale, type SaleFilters } from './sale-filters';
import type { SessionStorage } from './session';

export type SavedFilters = SaleFilters & { categoryId: string | null };
export type SavedFilterButton = { id: string; name: string; filters: SavedFilters; sort?: ProductSort; search?: string };
export const NO_SAVED_FILTERS: SavedFilters = { categoryId: null, onSale: false, tag: null, collection: null };

// v2's Order by labels; a null sort is the grid's usual order.
// v2's Popularity, Newest, Recently changed and Menu order are left out: the catalogue has no field to sort them by.
export const QUICK_FILTER_ORDERS: readonly { id: string; label: string; sort: ProductSort | null }[] = [
  { id: 'default', label: "The grid's usual order", sort: null },
  { id: 'name-asc', label: 'Name, A to Z', sort: { field: 'name', dir: 'asc' } },
  { id: 'name-desc', label: 'Name, Z to A', sort: { field: 'name', dir: 'desc' } },
  { id: 'price-asc', label: 'Price, low to high', sort: { field: 'price', dir: 'asc' } },
  { id: 'price-desc', label: 'Price, high to low', sort: { field: 'price', dir: 'desc' } },
  { id: 'stock-asc', label: 'Fewest left first', sort: { field: 'stock', dir: 'asc' } },
];

export const sameSort = (a: ProductSort | null | undefined, b: ProductSort | null | undefined) => a?.field === b?.field && a?.dir === b?.dir;

export function anyFilter(filters: SavedFilters): boolean {
  return !sameFilters(filters, NO_SAVED_FILTERS);
}

export function sameFilters(a: SavedFilters, b: SavedFilters): boolean {
  return a.categoryId === b.categoryId && a.onSale === b.onSale && a.tag === b.tag && a.collection === b.collection;
}

export type KnownPicks = { categories: ReadonlySet<string>; tags: ReadonlySet<string>; collections: ReadonlySet<string> };

export function knownPicks<Doc>(docs: readonly Doc[], traits: ProductTraits<Doc>, collectionIds: readonly string[]): KnownPicks | null {
  if (!docs.length) return null;
  const tags = listTermGroups(docs, traits).find(({ id }) => id === 'tag');
  return { categories: new Set(listCategories(docs, traits).map(({ id }) => id)),
    tags: new Set(tags?.terms.map(({ id }) => id)), collections: new Set(collectionIds) };
}

export function dropDeadPicks(filters: SavedFilters, known: KnownPicks | null): SavedFilters {
  if (!known) return filters;
  return { ...filters, categoryId: filters.categoryId !== null && known.categories.has(filters.categoryId) ? filters.categoryId : null,
    tag: filters.tag !== null && known.tags.has(filters.tag) ? filters.tag : null,
    collection: filters.collection !== null && known.collections.has(filters.collection) ? filters.collection : null };
}

export function savedButtonLit(picked: SavedFilters, button: SavedFilterButton, live: SavedFilters, sort?: ProductSort | null, query = ''): boolean {
  if (button.sort && !sort && !anyFilter(button.filters) && !button.search) return false;
  return sameFilters(live, button.filters) && sameFilters(picked, button.filters) && (!button.sort || !sort || sameSort(button.sort, sort))
    && query.trim() === (button.search ?? '');
}

export function tapSavedButton(current: SavedFilters, button: SavedFilterButton, live = button.filters): SavedFilters {
  return savedButtonLit(current, button, live) ? NO_SAVED_FILTERS : live;
}

export function matchingProducts<Doc>(docs: readonly Doc[], filters: SavedFilters, traits: ProductTraits<Doc>, currency: string): Doc[] {
  return docs.filter((doc) => (filters.categoryId === null || inCategory(doc, filters.categoryId, traits))
    && (!filters.onSale || isOnSale(doc, traits, currency))
    && (filters.tag === null || hasTerm(doc, 'tag', filters.tag, traits))
    && (filters.collection === null || hasTerm(doc, 'collection', filters.collection, traits)));
}

export function filterLabels<Doc>(docs: readonly Doc[], filters: SavedFilters, traits: ProductTraits<Doc>) {
  const groups = filters.tag || filters.collection ? listTermGroups(docs, traits) : [];
  const termName = (group: 'tag' | 'collection') => groups.find(({ id }) => id === group)?.terms.find(({ id }) => id === filters[group])?.name ?? null;
  return { category: filters.categoryId === null ? null : listCategories(docs, traits).find(({ id }) => id === filters.categoryId)?.name ?? null,
    tag: termName('tag'), collection: termName('collection') };
}

const PREFIX = 'medusapos.saved-filter-buttons.';
const nonEmpty = (value: unknown) => typeof value === 'string' && value !== '' ? value : null;

export function loadSavedFilterButtons(storage: SessionStorage | null, baseUrl: string): SavedFilterButton[] {
  try {
    const entries = JSON.parse(storage?.getItem(PREFIX + baseUrl) ?? 'null');
    if (!Array.isArray(entries)) return [];
    return entries.flatMap((entry) => {
      const id = nonEmpty(entry?.id), name = nonEmpty(entry?.name);
      if (!id || !name) return [];
      const filters = entry.filters;
      const search = nonEmpty(entry.search)?.trim();
      const sort = QUICK_FILTER_ORDERS.find((order) => order.sort && sameSort(order.sort, entry.sort))?.sort;
      return [{ id, name, filters: { categoryId: nonEmpty(filters?.categoryId), onSale: filters?.onSale === true,
        tag: nonEmpty(filters?.tag), collection: nonEmpty(filters?.collection) }, ...(sort ? { sort: { ...sort } } : {}), ...(search ? { search } : {}) }];
    });
  } catch { return []; }
}

export function saveSavedFilterButtons(storage: SessionStorage | null, baseUrl: string, buttons: readonly SavedFilterButton[]): void {
  try { storage?.setItem(PREFIX + baseUrl, JSON.stringify(buttons)); }
  catch (error) { console.warn('Could not save filter buttons:', error); }
}

export function useSavedFilterButtons(storage: SessionStorage | null, baseUrl: string) {
  const [buttons, setButtons] = useState(() => loadSavedFilterButtons(storage, baseUrl));
  useEffect(() => { setButtons(loadSavedFilterButtons(storage, baseUrl)); }, [storage, baseUrl]);
  const save = (next: SavedFilterButton[]) => {
    setButtons(next);
    saveSavedFilterButtons(storage, baseUrl, next);
  };
  return { buttons, add: (name: string, filters: SavedFilters, search?: string, sort?: ProductSort) => {
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    save([...buttons, { id, name, filters, ...(search?.trim() ? { search: search.trim() } : {}), ...(sort ? { sort } : {}) }]);
  }, remove: (id: string) => save(buttons.filter((button) => button.id !== id)),
  update: (id: string, patch: { name?: string; filters?: SavedFilters; sort?: ProductSort | null; search?: string | null }) => save(buttons.map((button) => {
    if (button.id !== id) return button;
    const { sort, search, ...rest } = { ...button, ...patch };
    return { ...rest, ...(sort ? { sort } : {}), ...(search?.trim() ? { search: search.trim() } : {}) };
  })) };
}
