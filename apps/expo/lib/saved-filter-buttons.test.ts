// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import type { ProductTraits } from '@tallyui/core';
import { afterEach, expect, it, vi } from 'vitest';
import {
  dropDeadPicks, filterLabels, knownPicks, loadSavedFilterButtons, matchingProducts, NO_SAVED_FILTERS, savedButtonLit,
  saveSavedFilterButtons, tapSavedButton, useSavedFilterButtons,
} from './saved-filter-buttons';
import type { SessionStorage } from './session';

const store = 'https://store.test';
const key = `medusapos.saved-filter-buttons.${store}`;
const filters = { categoryId: 'drinks', onSale: true, tag: 'red', collection: 'summer' };
const button = { id: 'one', name: 'Summer reds', filters };
function memory(entries: [string, string][] = []): SessionStorage {
  const data = new Map(entries);
  return { getItem: (key) => data.get(key) ?? null, setItem: (key, value) => { data.set(key, value); }, removeItem: (key) => { data.delete(key); } };
}
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('starts empty for missing storage, corrupt JSON and non-arrays', () => {
  expect(loadSavedFilterButtons(null, store)).toEqual([]);
  expect(loadSavedFilterButtons(memory(), store)).toEqual([]);
  for (const raw of ['{broken', 'null', '{}', 'true']) {
    expect(loadSavedFilterButtons(memory([[key, raw]]), store)).toEqual([]);
  }
});

it('drops entries without an id or name and reads each filter independently', () => {
  const partial = { id: 'two', name: 'Drinks', filters: { ...filters, tag: [], onSale: 1, collection: '' } };
  const raw = JSON.stringify([null, {}, { ...button, name: '' }, { ...button, id: 8 }, button, partial, { id: 'three', name: 'Empty' }]);
  expect(loadSavedFilterButtons(memory([[key, raw]]), store)).toEqual([button,
    { ...partial, filters: { ...NO_SAVED_FILTERS, categoryId: 'drinks' } }, { id: 'three', name: 'Empty', filters: NO_SAVED_FILTERS }]);
});

it('round-trips buttons for this store only and warns if storage rejects a save', () => {
  const storage = memory();
  saveSavedFilterButtons(storage, store, [button]);
  expect(loadSavedFilterButtons(storage, store)).toEqual([button]);
  expect(loadSavedFilterButtons(storage, 'https://other.test')).toEqual([]);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  saveSavedFilterButtons({ ...storage, setItem: () => { throw new Error('QuotaExceededError'); } }, store, []);
  expect(warn).toHaveBeenCalledTimes(1);
});

it('loads only non-empty string searches and trims them', () => {
  const raw = JSON.stringify([' wine ', '', '  ', 7, undefined].map((search) => ({ ...button, search })));
  expect(loadSavedFilterButtons(memory([[key, raw]]), store)).toStrictEqual([{ ...button, search: 'wine' }, button, button, button, button]);
});

it('stores trimmed searches and omits cleared searches', () => {
  const storage = memory();
  const { result } = renderHook(() => useSavedFilterButtons(storage, store));
  act(() => result.current.add('Wine', filters, ' wine '));
  act(() => result.current.add('Drinks', filters, '  '));
  const stored = () => JSON.parse(storage.getItem(key)!);
  expect(stored()[0].search).toBe('wine');
  expect(stored()[1]).not.toHaveProperty('search');
  const { id } = result.current.buttons[0];
  act(() => result.current.update(id, { search: null }));
  expect(stored()[0]).not.toHaveProperty('search');
  act(() => result.current.update(id, { search: ' wine ' }));
  expect(stored()[0].search).toBe('wine');
  act(() => result.current.update(id, { search: '  ' }));
  expect(stored()[0]).not.toHaveProperty('search');
});

it('lights a button only when the trimmed query equals its saved search or the empty default', () => {
  const wine = { ...button, search: 'wine' };
  for (const query of ['wine', ' wine ']) expect(savedButtonLit(filters, wine, filters, undefined, query)).toBe(true);
  for (const query of ['', 'win']) expect(savedButtonLit(filters, wine, filters, undefined, query)).toBe(false);
  expect(savedButtonLit(filters, button, filters, undefined, '')).toBe(true);
  expect(savedButtonLit(filters, button, filters, undefined, 'wine')).toBe(false);
});

it('appends and removes in both the hook state and stored list', () => {
  const storage = memory([[key, JSON.stringify([button])]]);
  const { result } = renderHook(() => useSavedFilterButtons(storage, store));
  act(() => result.current.add('Sale drinks', filters));
  const added = result.current.buttons[1];
  expect(added).toEqual({ id: expect.any(String), name: 'Sale drinks', filters });
  expect(added.id).not.toBe(button.id);
  expect(loadSavedFilterButtons(storage, store)).toEqual([button, added]);
  act(() => result.current.remove(added.id));
  expect(result.current.buttons).toEqual([button]);
  expect(loadSavedFilterButtons(storage, store)).toEqual([button]);
});

it('applies all four picks when any differs, or clears all four when lit', () => {
  for (const key of ['categoryId', 'onSale', 'tag', 'collection'] as const) {
    expect(tapSavedButton({ ...filters, [key]: NO_SAVED_FILTERS[key] }, button)).toEqual(filters);
  }
  expect(tapSavedButton({ ...filters }, button)).toEqual(NO_SAVED_FILTERS);
});

const docs = [{ name: 'Wine', drink: true, red: true }, { name: 'Water', drink: true, red: false }, { name: 'Apple', drink: false, red: true }];
const traits = {
  getName: (doc) => doc.name, getCategories: (doc) => doc.drink ? [{ id: 'drinks', name: 'Drinks' }] : [],
  getTerms: (doc) => doc.red ? [{ group: 'tag', groupName: 'Tag', id: 'red', name: 'Red' }] : [],
} as ProductTraits<typeof docs[number]>;

it('knows categories and tags from products and collections even without titles', () => {
  expect(knownPicks([], traits, [])).toBeNull();
  expect(knownPicks(docs, traits, ['summer'])).toEqual({
    categories: new Set(['drinks']), tags: new Set(['red']), collections: new Set(['summer']),
  });
});

it('drops only missing picks once the catalogue is known', () => {
  const known = { categories: new Set(['drinks']), tags: new Set(['red']), collections: new Set(['summer']) };
  expect(dropDeadPicks(filters, null)).toBe(filters);
  expect(dropDeadPicks(filters, known)).toEqual(filters);
  for (const key of ['categoryId', 'tag', 'collection'] as const) {
    expect(dropDeadPicks({ ...filters, [key]: 'gone' }, known)).toEqual({ ...filters, [key]: null });
  }
});

it('leaves a button with a dead pick unlit and applies its remaining picks', () => {
  const live = { ...filters, tag: null };
  expect(savedButtonLit(filters, button, live)).toBe(false);
  expect(tapSavedButton(filters, button, live)).toEqual(live);
});

it('matches category and tag together and looks up their display names', () => {
  const picks = { ...NO_SAVED_FILTERS, categoryId: 'drinks', tag: 'red' };
  expect(matchingProducts(docs, picks, traits, 'EUR')).toEqual([docs[0]]);
  expect(filterLabels(docs, picks, traits)).toEqual({ category: 'Drinks', tag: 'Red', collection: null });
  expect(filterLabels(docs, { ...picks, categoryId: 'gone', tag: 'missing' }, traits)).toEqual({ category: null, tag: null, collection: null });
});

it('loads a stored Order by that is one of the offered orders', () => {
  const sorted = { ...button, sort: { field: 'price', dir: 'desc' } };
  expect(loadSavedFilterButtons(memory([[key, JSON.stringify([sorted])]]), store)).toEqual([sorted]);
});

it('drops an unknown, badly directed or non-object Order by and still loads the button', () => {
  for (const sort of [{ field: 'popularity', dir: 'desc' }, { field: 'price', dir: 'up' }, { field: 'sku', dir: 'asc' }, 'price', 7, null, []]) {
    const [loaded] = loadSavedFilterButtons(memory([[key, JSON.stringify([{ ...button, sort }])]]), store);
    expect(loaded).toEqual(button);
    expect('sort' in loaded).toBe(false);
  }
});

it('updates the name, the filters and the Order by, and a null sort removes it', () => {
  const storage = memory([[key, JSON.stringify([button, { ...button, id: 'two' }])]]);
  const { result } = renderHook(() => useSavedFilterButtons(storage, store));
  act(() => result.current.update('one', { name: 'Reds' }));
  act(() => result.current.update('one', { filters: { ...filters, tag: null } }));
  act(() => result.current.update('one', { sort: { field: 'price', dir: 'asc' } }));
  const updated = { ...button, name: 'Reds', filters: { ...filters, tag: null }, sort: { field: 'price', dir: 'asc' } };
  expect(result.current.buttons).toEqual([updated, { ...button, id: 'two' }]);
  act(() => result.current.update('one', { name: 'Reds again' }));
  expect(result.current.buttons[0].sort).toEqual({ field: 'price', dir: 'asc' });
  expect(loadSavedFilterButtons(storage, store)[0]).toEqual({ ...updated, name: 'Reds again' });
  act(() => result.current.update('one', { sort: null }));
  expect('sort' in result.current.buttons[0]).toBe(false);
  expect(loadSavedFilterButtons(storage, store)).toEqual([{ ...button, name: 'Reds again', filters: { ...filters, tag: null } },
    { ...button, id: 'two' }]);
});

it('lights a button with an Order by only while that sort is in force', () => {
  const sorted = { ...button, sort: { field: 'price', dir: 'desc' } } as const;
  expect(savedButtonLit(filters, sorted, filters, { field: 'price', dir: 'desc' })).toBe(true);
  expect(savedButtonLit(filters, sorted, filters, { field: 'price', dir: 'asc' })).toBe(false);
  expect(savedButtonLit(filters, sorted, filters, { field: 'name', dir: 'desc' })).toBe(false);
  expect(savedButtonLit(filters, sorted, filters)).toBe(true);
  expect(savedButtonLit(filters, button, filters, { field: 'name', dir: 'asc' })).toBe(true);
  expect(savedButtonLit({ ...filters, tag: null }, sorted, filters, { field: 'price', dir: 'desc' })).toBe(false);
});

it('stores and reloads a sort-only button and lights it only for its sort with no picks', () => {
  const storage = memory();
  const { result } = renderHook(() => useSavedFilterButtons(storage, store));
  const sort = { field: 'stock', dir: 'asc' } as const;
  act(() => result.current.add('Low stock', NO_SAVED_FILTERS, undefined, sort));
  const [low] = result.current.buttons;
  expect(low).toEqual({ id: expect.any(String), name: 'Low stock', filters: NO_SAVED_FILTERS, sort });
  expect(loadSavedFilterButtons(storage, store)).toEqual([low]);
  expect(savedButtonLit(NO_SAVED_FILTERS, low, NO_SAVED_FILTERS, { ...sort })).toBe(true);
  expect(savedButtonLit(NO_SAVED_FILTERS, low, NO_SAVED_FILTERS, { ...sort, dir: 'desc' })).toBe(false);
  expect(savedButtonLit(NO_SAVED_FILTERS, low, NO_SAVED_FILTERS)).toBe(false);
  expect(savedButtonLit(NO_SAVED_FILTERS, low, NO_SAVED_FILTERS, null)).toBe(false);
  expect(savedButtonLit({ ...NO_SAVED_FILTERS, onSale: true }, low, NO_SAVED_FILTERS, sort)).toBe(false);
  expect(savedButtonLit(filters, { ...button, sort }, filters)).toBe(true);
});
