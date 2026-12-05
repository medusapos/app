import { useEffect, useState } from 'react';
import type { ProductTraits } from '@tallyui/core';
import { hasTerm, inCategory, listCategories, listTermGroups } from '@tallyui/pos';
import { isOnSale, type SaleFilters } from './sale-filters';
import type { SessionStorage } from './session';

export type SavedFilters = SaleFilters & { categoryId: string | null };
export type SavedFilterButton = { id: string; name: string; filters: SavedFilters };
export const NO_SAVED_FILTERS: SavedFilters = { categoryId: null, onSale: false, tag: null, collection: null };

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

export function savedButtonLit(picked: SavedFilters, button: SavedFilterButton, live: SavedFilters): boolean {
  return sameFilters(live, button.filters) && sameFilters(picked, button.filters);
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
      return [{ id, name, filters: { categoryId: nonEmpty(filters?.categoryId), onSale: filters?.onSale === true,
        tag: nonEmpty(filters?.tag), collection: nonEmpty(filters?.collection) } }];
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
  return { buttons, add: (name: string, filters: SavedFilters) => {
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    save([...buttons, { id, name, filters }]);
  }, remove: (id: string) => save(buttons.filter((button) => button.id !== id)) };
}
