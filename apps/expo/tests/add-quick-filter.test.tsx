// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { PortalHost } from '@tallyui/primitives';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AddQuickFilter, type QuickFilterOptions } from '../components/add-quick-filter';
import type { MatchNames } from '../components/saved-filter-buttons';
import { NO_SAVED_FILTERS } from '../lib/saved-filter-buttons';

const lists: QuickFilterOptions = {
  category: [{ id: 'drinks', name: 'Drinks' }], tag: [{ id: 'local', name: 'Local' }], collection: [{ id: 'any', name: 'Summer' }],
};
const onAdd = vi.fn();
const get = (id: string) => screen.getByTestId(id);
const click = (id: string) => fireEvent.click(get(id));
const open = () => click('product-settings-add-quick-filter');
const typeName = (value: string) => fireEvent.change(get('add-quick-filter-name'), { target: { value } });
const disabled = () => get('add-quick-filter-add').getAttribute('aria-disabled') === 'true';
const matchNames = vi.fn<MatchNames>();
const mount = (options = () => lists) => render(<>
  <AddQuickFilter options={options} onAdd={onAdd} matchNames={matchNames} /><PortalHost />
</>);

// The className the nearest component above a DOM node was given (react-native-web leaves it off the DOM).
type Fiber = { type: unknown; memoizedProps?: { className?: string }; return: Fiber | null; alternate: Fiber | null };
function classes(node: Element): string[] {
  const keys = Object.keys(node);
  const host = (node as unknown as Record<string, Fiber>)[keys.find((name) => name.startsWith('__reactFiber$'))!];
  const props = (node as unknown as Record<string, unknown>)[keys.find((name) => name.startsWith('__reactProps$'))!];
  let fiber = (host.alternate && host.alternate.memoizedProps === props ? host.alternate : host).return;
  while (fiber && typeof fiber.type !== 'string' && !fiber.memoizedProps?.className) fiber = fiber.return;
  return fiber && typeof fiber.type !== 'string' ? fiber.memoizedProps!.className!.split(/\s+/) : [];
}

beforeEach(() => { matchNames.mockImplementation((filters) => filters.collection === 'any' ? ['Wine'] : ['Wine', 'Water', 'Tea', 'Coffee', 'Juice', 'Milk']); });
afterEach(() => { cleanup(); vi.clearAllMocks(); });

it('previews in the chosen Order by, and in the usual order with none', () => {
  mount(); open();
  expect(matchNames).not.toHaveBeenCalled();
  click('quick-filter-starter-low-stock');
  expect(matchNames).toHaveBeenLastCalledWith(NO_SAVED_FILTERS, undefined, { field: 'stock', dir: 'asc' });
  click('add-quick-filter-order'); click('add-quick-filter-order-price-desc');
  expect(matchNames).toHaveBeenLastCalledWith(NO_SAVED_FILTERS, undefined, { field: 'price', dir: 'desc' });
  click('add-quick-filter-order'); click('add-quick-filter-order-default');
  expect(matchNames).toHaveBeenLastCalledWith(NO_SAVED_FILTERS, undefined, null);
});

it.each([[199, '199 products match on this device', 5], [200, '200+ products match on this device', 5],
  [0, '0 products match on this device', 0]])('words a preview of %i names', (count, line, listed) => {
  matchNames.mockReturnValue(Array.from({ length: count }, (_, index) => `Item ${index}`));
  mount(); open(); click('quick-filter-start-scratch');
  expect(get('add-quick-filter-matches').textContent).toBe(line);
  expect(screen.queryAllByText(/^Item /)).toHaveLength(listed);
  expect(screen.queryAllByText('No products match right now. You can still save this button.')).toHaveLength(count ? 0 : 1);
});

it('reads options only on opening and offers starters for available lists plus scratch', () => {
  const options = vi.fn(() => ({ ...lists, tag: [] } as QuickFilterOptions));
  mount(options);
  expect(options).not.toHaveBeenCalled();
  open();
  expect(get('add-quick-filter-sheet').textContent).toContain('New quick filter');
  expect(get('quick-filter-starter-category').textContent).toContain('A category');
  expect(get('quick-filter-starter-sale-in-category').textContent).toContain('On sale in a category');
  expect(screen.queryByTestId('quick-filter-starter-tag')).toBeNull();
  expect(get('quick-filter-start-scratch').textContent).toBe('Start from scratch');
  click('add-quick-filter-close');
  options.mockReturnValue({ ...lists, category: [] });
  open();
  expect(screen.queryByTestId('quick-filter-starter-category')).toBeNull();
  expect(screen.queryByTestId('quick-filter-starter-sale-in-category')).toBeNull();
  expect(get('quick-filter-starter-tag').textContent).toContain('A tag');
  expect(get('quick-filter-start-scratch')).toBeTruthy();
  click('add-quick-filter-close');
  expect(onAdd).not.toHaveBeenCalled();
});

it('shows each starter title and description between two icons', () => {
  mount(); open();
  for (const [id, title, line] of [
    ['category', 'A category', 'One tap straight to a category'],
    ['sale-in-category', 'On sale in a category', 'Sale wines, sale shoes…'],
    ['low-stock', 'Low stock', 'Fewest left first'],
    ['tag', 'A tag', 'Gluten free, Local, Gift…'],
  ] as const) {
    const row = get(`quick-filter-starter-${id}`);
    expect(row.querySelectorAll('svg')).toHaveLength(2);
    expect(within(row).getByText(title)).toBeTruthy();
    expect(within(row).getByText(line)).toBeTruthy();
  }
  expect(get('quick-filter-start-scratch').textContent).toBe('Start from scratch');
});

it('allows Cancel but disables Add on the starters even after cancelling a valid draft', () => {
  mount(); open();
  expect(disabled()).toBe(true);
  click('add-quick-filter-cancel');
  expect(screen.queryByTestId('add-quick-filter-sheet')).toBeNull();
  expect(onAdd).not.toHaveBeenCalled();
  open(); click('quick-filter-starter-low-stock'); typeName('Nearly gone');
  expect(disabled()).toBe(false);
  click('add-quick-filter-cancel');
  open();
  expect(get('quick-filter-starter-low-stock')).toBeTruthy();
  expect(disabled()).toBe(true);
  expect(onAdd).not.toHaveBeenCalled();
});

it('waits for a category even with On sale set and saves the named conditions once', () => {
  mount(); open(); click('quick-filter-starter-sale-in-category');
  expect(get('add-quick-filter-onSale').textContent).toBe('Yes');
  expect(get('add-quick-filter-category').textContent).toBe('Choose…');
  typeName('  Sale drinks ');
  expect(get('add-quick-filter-preview').textContent).toBe('Sale drinks');
  expect(disabled()).toBe(true);
  click('add-quick-filter-category'); click('add-quick-filter-category-drinks');
  expect(disabled()).toBe(false);
  click('add-quick-filter-add');
  expect(onAdd).toHaveBeenCalledTimes(1);
  expect(onAdd).toHaveBeenCalledWith('Sale drinks', { categoryId: 'drinks', onSale: true, tag: null, collection: null }, undefined, undefined);
  expect(screen.queryByTestId('add-quick-filter-sheet')).toBeNull();
});

it('keeps the preview of a long name inside the dialog, on one line', () => {
  mount(); open(); click('quick-filter-start-scratch');
  const long = 'n'.repeat(80);
  typeName(long);
  const preview = get('add-quick-filter-preview');
  const text = preview.firstElementChild!;
  const { whiteSpace, textOverflow, overflowX } = getComputedStyle(text);
  expect(preview.textContent).toBe(long);
  expect([whiteSpace, textOverflow, overflowX]).toEqual(['nowrap', 'ellipsis', 'hidden']);
  expect(classes(preview)).toContain('max-w-full');
  expect(classes(text)).toEqual(expect.arrayContaining(['min-w-0', 'shrink']));
});

it('adds Low stock with only a stock sort and disables it in the usual order', () => {
  mount(); open(); click('quick-filter-starter-low-stock');
  expect((get('add-quick-filter-name') as HTMLInputElement).value).toBe('Low stock');
  expect(disabled()).toBe(false);
  click('add-quick-filter-add');
  expect(onAdd).toHaveBeenCalledWith('Low stock', NO_SAVED_FILTERS, undefined, { field: 'stock', dir: 'asc' });
  open(); click('quick-filter-starter-low-stock');
  click('add-quick-filter-order'); click('add-quick-filter-order-default');
  expect(disabled()).toBe(true);
});

it('requires more than a name from scratch and disables Add again after clearing the tag', () => {
  mount(); open(); click('quick-filter-start-scratch'); typeName('Local');
  expect(disabled()).toBe(true);
  click('add-quick-filter-tag'); click('add-quick-filter-tag-local');
  expect(disabled()).toBe(false);
  click('add-quick-filter-tag'); click('add-quick-filter-tag-any');
  expect(disabled()).toBe(true);
});

it('adds a button on only a search term, trimmed, and starts the next one empty', () => {
  const field = () => get('add-quick-filter-search') as HTMLInputElement;
  const type = (value: string) => fireEvent.change(field(), { target: { value } });
  mount(() => ({ category: [], tag: [], collection: [] })); open(); click('quick-filter-start-scratch'); typeName('Wines');
  expect([field().placeholder, field().getAttribute('aria-label')]).toEqual(['Enter a search term…', 'Matching the search']);
  type('  ');
  expect(disabled()).toBe(true);
  expect(matchNames).toHaveBeenLastCalledWith(NO_SAVED_FILTERS, undefined, null);
  type(' wine ');
  expect(matchNames).toHaveBeenLastCalledWith(NO_SAVED_FILTERS, 'wine', null);
  expect(disabled()).toBe(false);
  click('add-quick-filter-cancel'); open(); click('quick-filter-start-scratch');
  expect(field().value).toBe('');
  typeName('Wines'); type(' wine '); click('add-quick-filter-add');
  expect(onAdd).toHaveBeenCalledWith('Wines', NO_SAVED_FILTERS, 'wine', undefined);
});

it('ends the category wait on Any without counting it as a condition', () => {
  mount(); open(); click('quick-filter-starter-category'); typeName('Drinks');
  expect(get('add-quick-filter-category').textContent).toBe('Choose…');
  click('add-quick-filter-category'); click('add-quick-filter-category-any');
  expect(get('add-quick-filter-category').textContent).toBe('Any');
  expect(disabled()).toBe(true);
  click('add-quick-filter-onSale'); click('add-quick-filter-onSale-yes');
  expect(disabled()).toBe(false);
});

it('discards the draft on Cancel and reopens at the starters', () => {
  mount(); open(); click('quick-filter-starter-low-stock');
  click('add-quick-filter-onSale'); click('add-quick-filter-onSale-yes');
  click('add-quick-filter-cancel');
  expect(onAdd).not.toHaveBeenCalled();
  expect(screen.queryByTestId('add-quick-filter-sheet')).toBeNull();
  open(); click('quick-filter-start-scratch');
  expect((get('add-quick-filter-name') as HTMLInputElement).value).toBe('');
  expect(get('add-quick-filter-onSale').textContent).toBe('Either');
  expect(get('add-quick-filter-order').textContent).toBe("The grid's usual order");
});

it('updates the matches for a collection with id any and the separate Any choice', () => {
  mount(); open(); click('quick-filter-start-scratch');
  expect(get('add-quick-filter-matches').textContent).toBe('6 products match on this device');
  expect(screen.getByText('Juice')).toBeTruthy();
  expect(screen.queryByText('Milk')).toBeNull();
  click('add-quick-filter-collection'); fireEvent.click(screen.getByRole('option', { name: 'Summer' }));
  expect(get('add-quick-filter-matches').textContent).toBe('1 product match on this device');
  expect(screen.getByText('Wine')).toBeTruthy();
  expect(screen.queryByText('Water')).toBeNull();
  click('add-quick-filter-collection'); fireEvent.click(screen.getByRole('option', { name: 'Any' }));
  expect(get('add-quick-filter-matches').textContent).toBe('6 products match on this device');
});

const manyCategories = { ...lists, category: [{ id: 'cafe', name: 'Café drinks' }, { id: 'any', name: 'Drinks' }, { id: 'blank', name: '' }, { id: 'tea', name: 'Tea' }] };
const search = () => get('add-quick-filter-category-search') as HTMLInputElement;
const typeSearch = (value: string) => fireEvent.change(search(), { target: { value } });
const enter = () => fireEvent.keyDown(search(), { key: 'Enter' });
const names = () => screen.queryAllByRole('option').map((row) => row.textContent);
const openCategories = () => { mount(() => manyCategories); open(); click('quick-filter-starter-category'); click('add-quick-filter-category'); };
const savedCategory = () => { typeName('Mine'); click('add-quick-filter-add'); return onAdd.mock.calls[0][1].categoryId; };

it('searches category names without accents and case, and says when none fits', () => {
  openCategories();
  expect([search().placeholder, search().getAttribute('aria-label')]).toEqual(['Search categories', 'Search categories']);
  expect(names()).toEqual(['Any', 'Café drinks', 'Drinks', '', 'Tea']);
  typeSearch('CAFE');
  expect(names()).toEqual(['Café drinks']);
  typeSearch('any');
  expect(names()).toEqual([]);
  expect(get('add-quick-filter-category-none').textContent).toBe('No category found');
});

it('picks the first match on Enter, and nothing with no text or no match', () => {
  openCategories();
  for (const text of ['', '  ', 'zzz']) {
    typeSearch(text); enter();
    expect(search().value).toBe(text);
    expect(get('add-quick-filter-category').textContent).toBe('Choose…');
  }
  typeSearch('drink'); enter();
  expect(get('add-quick-filter-category').textContent).toBe('Café drinks');
  expect(savedCategory()).toBe('cafe');
});

it.each([
  ['the trigger', () => click('add-quick-filter-category')],
  ['a pick', () => click('add-quick-filter-category-tea')],
  ['Enter', enter],
  ['Escape', () => fireEvent.keyDown(search(), { key: 'Escape' })],
])('empties the search when %s closes the list', (_, close) => {
  openCategories(); typeSearch('tea'); close();
  expect(screen.queryByTestId('add-quick-filter-category-search')).toBeNull();
  click('add-quick-filter-category');
  expect(search().value).toBe('');
  expect(names()).toHaveLength(5);
});

it.each([['any', 'Drinks'], ['blank', '']])('picks the category with id %s and name "%s" itself, not Any', (id, name) => {
  openCategories();
  fireEvent.click(screen.getAllByRole('option').slice(1).find((row) => row.textContent === name)!);
  expect(get('add-quick-filter-category').textContent).toBe(name);
  expect(savedCategory()).toBe(id);
});

it.each([
  ['tag', 'Search Tags', 'No tags match.', 'Local', 'local'],
  ['collection', 'Search Collections', 'No collections match.', 'Summer', 'any'],
] as const)('searches %s and saves the match picked with Enter', (field, label, none, name, id) => {
  mount(); open(); click('quick-filter-start-scratch');
  typeName('Mine');
  const picker = `add-quick-filter-${field}`;
  click(picker);
  const input = get(`${picker}-search`) as HTMLInputElement;
  expect([input.placeholder, input.getAttribute('aria-label')]).toEqual([label, label]);
  expect(names()).toEqual(['Any', name]);
  fireEvent.change(input, { target: { value: 'zzz' } });
  expect(get(`${picker}-none`).textContent).toBe(none);
  fireEvent.change(input, { target: { value: name.slice(1).toLowerCase() } });
  expect(names()).toEqual([name]);
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(get(picker).textContent).toBe(name);
  click(picker);
  expect((get(`${picker}-search`) as HTMLInputElement).value).toBe('');
  fireEvent.keyDown(get(`${picker}-search`), { key: 'Escape' });
  click('add-quick-filter-add');
  expect(onAdd).toHaveBeenCalledWith('Mine', { ...NO_SAVED_FILTERS, [field]: id }, undefined, undefined);
});
