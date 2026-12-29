// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PortalHost } from '@tallyui/primitives';
import { afterEach, expect, it, vi } from 'vitest';
import { SavedFilterArea, SavedFilterBar, type MatchNames } from '../components/saved-filter-buttons';
import { NO_SAVED_FILTERS, type SavedFilterButton, type SavedFilters } from '../lib/saved-filter-buttons';
import type { ProductSort } from '@tallyui/pos';

const current = { ...NO_SAVED_FILTERS, categoryId: 'drinks', onSale: true };
const button = { id: 'one', name: 'Sale drinks', filters: current };
const onAdd = vi.fn(), onApply = vi.fn(), onRemove = vi.fn(), onUpdate = vi.fn(), onCustomise = vi.fn();
const matchNames = vi.fn<MatchNames>((filters, search) => filters.onSale || search === 'wine' ? ['Wine'] : ['Wine', 'Water', 'Tea', 'Coffee', 'Juice', 'Milk']);
const get = (id: string) => screen.getByTestId(id);
const click = (id: string) => fireEvent.click(get(id));
const typeName = (value: string) => fireEvent.change(get('save-as-name'), { target: { value } });

afterEach(() => { cleanup(); vi.clearAllMocks(); });

type Options = { picked?: SavedFilters; livePicks?: (filters: SavedFilters) => SavedFilters; sort?: ProductSort | null; query?: string };
const bar = (picks: SavedFilters = current, buttons: SavedFilterButton[] = [], options: Options = {}) => <>
  <SavedFilterBar buttons={buttons} current={picks} {...options} labels={{ category: 'Drinks', tag: null, collection: null }}
    labelsOf={(filters) => ({ category: filters.categoryId && 'Drinks', tag: filters.tag && 'Red', collection: null })}
    matchNames={matchNames}
    onAdd={onAdd} onApply={onApply} onRemove={onRemove} onUpdate={onUpdate} onCustomise={onCustomise} /><PortalHost /></>;
const mount = (...args: Parameters<typeof bar>) => render(bar(...args));

// react-native-web drops className without the styling plugin, so read it off the component that was given it.
type Fiber = { type: unknown; memoizedProps?: { className?: string }; return: Fiber | null };
function classes(node: Element): string[] {
  let fiber: Fiber | null = (node as unknown as Record<string, Fiber>)[Object.keys(node).find((name) => name.startsWith('__reactFiber$'))!].return;
  while (fiber && !fiber.memoizedProps?.className) fiber = fiber.return;
  return fiber?.memoizedProps?.className?.split(/\s+/) ?? [];
}

async function longPress(element: HTMLElement) {
  fireEvent.mouseDown(element, { button: 0, buttons: 1 });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)); });
  fireEvent.mouseUp(element, { button: 0 });
  fireEvent.click(element);
}

it('hides the bookmark when all four filters are off', () => {
  mount(NO_SAVED_FILTERS);
  expect(screen.queryByTestId('save-as-button')).toBeNull();
});

it('opens with active rows checked and saves both with the trimmed name', async () => {
  mount(); click('save-as-button');
  expect(get('save-as-sheet')).toBeTruthy();
  expect(screen.getAllByRole('checkbox')).toHaveLength(2);
  expect(screen.getByRole('checkbox', { name: 'In category: Drinks' }).getAttribute('aria-checked')).toBe('true');
  expect(screen.getByRole('checkbox', { name: 'On Sale' }).getAttribute('aria-checked')).toBe('true');
  expect(get('save-as-preview').textContent).toBe('e.g. Sale wines');
  await waitFor(() => expect(document.activeElement).toBe(get('save-as-name')));
  expect(get('save-as-add').getAttribute('aria-disabled')).toBe('true');
  typeName('  Sale drinks ');
  expect(get('save-as-preview').textContent).toBe('Sale drinks');
  click('save-as-add');
  expect(onAdd).toHaveBeenCalledWith('Sale drinks', current);
  expect(screen.queryByTestId('save-as-sheet')).toBeNull();
});

it('shows an icon beside each Save as condition checkbox', () => {
  mount({ ...current, tag: 'red', collection: 'summer' }, [], { query: 'wine' });
  click('save-as-button');
  for (const key of ['category', 'onSale', 'tag', 'collection', 'search']) {
    expect(get(`save-as-row-${key}`).nextElementSibling?.querySelector('svg')).toBeTruthy();
  }
});

it('previews the ticked filters, displays at most five names and saves just the kept category', () => {
  mount(); click('save-as-button'); typeName('Drinks');
  expect(get('save-as-matches').textContent).toBe('1 product match on this device');
  click('save-as-row-onSale');
  expect(get('save-as-matches').textContent).toBe('6 products match on this device');
  for (const name of ['Wine', 'Water', 'Tea', 'Coffee', 'Juice']) expect(screen.getByText(name)).toBeTruthy();
  expect(screen.queryByText('Milk')).toBeNull();
  click('save-as-add');
  expect(onAdd).toHaveBeenCalledWith('Drinks', { ...current, onSale: false });
});

it('disables Add when nothing is ticked and resets the sheet after cancel', () => {
  mount(); click('save-as-button'); typeName('Discard');
  click('save-as-row-category'); click('save-as-row-onSale');
  expect(get('save-as-add').getAttribute('aria-disabled')).toBe('true');
  click('save-as-cancel'); click('save-as-button');
  expect((get('save-as-name') as HTMLInputElement).value).toBe('');
  expect(get('save-as-row-onSale').getAttribute('aria-checked')).toBe('true');
  expect(get('save-as-row-category').getAttribute('aria-checked')).toBe('true');
  click('save-as-close');
  expect(onAdd).not.toHaveBeenCalled();
});

it('applies an unlit button, replacing other picks', () => {
  mount({ ...NO_SAVED_FILTERS, tag: 'organic' }, [button]);
  expect(get('saved-filter-0').getAttribute('aria-pressed')).toBe('false');
  click('saved-filter-0');
  expect(onApply).toHaveBeenCalledWith(current, undefined, '');
});

it('clears all four filters when the button is lit', () => {
  mount(current, [button]);
  expect(get('saved-filter-0').getAttribute('aria-pressed')).toBe('true');
  click('saved-filter-0');
  expect(onApply).toHaveBeenCalledWith(NO_SAVED_FILTERS, undefined, '');
});

it('removes a quick filter only after confirmation, without applying the filters', async () => {
  mount(NO_SAVED_FILTERS, [button]);
  await longPress(get('saved-filter-0'));
  expect(screen.getAllByRole('menuitem')).toHaveLength(3);
  expect(get('saved-filter-remove').textContent).toBe('Remove from bar');
  expect(screen.getAllByRole('separator')).toContain(get('saved-filter-remove').previousElementSibling);
  click('saved-filter-remove');
  expect(onRemove).not.toHaveBeenCalled();
  const dialog = get('delete-quick-filter');
  expect(dialog.textContent).toContain('Delete quick filter?');
  expect(dialog.textContent).toContain('This removes the quick filter from the filter bar.');
  expect(get('delete-quick-filter-confirm').textContent).toBe('Delete');
  click('delete-quick-filter-cancel');
  expect(screen.queryByTestId('delete-quick-filter')).toBeNull();
  expect(onRemove).not.toHaveBeenCalled();
  await longPress(get('saved-filter-0'));
  click('saved-filter-remove');
  click('delete-quick-filter-confirm');
  expect(onRemove).toHaveBeenCalledTimes(1);
  expect(onRemove).toHaveBeenCalledWith(button.id);
  expect(onApply).not.toHaveBeenCalled();
});

it('identifies same-name buttons by position and applies the second one', () => {
  const second = { ...button, id: 'two', filters: { ...current, onSale: false } };
  mount(current, [button, second]);
  expect(get('saved-filter-0').textContent).toBe('Sale drinks');
  expect(get('saved-filter-1').textContent).toBe('Sale drinks');
  click('saved-filter-1');
  expect(onApply).toHaveBeenCalledWith(second.filters, undefined, '');
});

it('does not light a button with a dead tag, and applies its remaining picks', () => {
  const picked = { ...current, tag: 'gone' };
  mount(picked, [{ ...button, filters: picked }], { picked, livePicks: (filters) => ({ ...filters, tag: null }) });
  expect(get('saved-filter-0').getAttribute('aria-pressed')).toBe('false');
  click('saved-filter-0');
  expect(onApply).toHaveBeenCalledWith(current, undefined, '');
});

it('omits a dead tag from both the sheet and the saved filters', () => {
  mount({ ...current, tag: 'gone' }, [], { livePicks: (filters) => ({ ...filters, tag: null }) });
  click('save-as-button');
  expect(screen.queryByTestId('save-as-row-tag')).toBeNull();
  typeName('Sale drinks'); click('save-as-add');
  expect(onAdd).toHaveBeenCalledWith('Sale drinks', current);
});

it('lights and clears a stored On Sale pick that is not in effect', () => {
  const picked = { ...NO_SAVED_FILTERS, onSale: true };
  mount(NO_SAVED_FILTERS, [{ ...button, filters: picked }], { picked });
  expect(get('saved-filter-0').getAttribute('aria-pressed')).toBe('true');
  click('saved-filter-0');
  expect(onApply).toHaveBeenCalledWith(NO_SAVED_FILTERS, undefined, '');
});

const sorted: SavedFilterButton = { ...button, sort: { field: 'price', dir: 'desc' } };
async function openEditor(edit: SavedFilterButton = button) {
  const view = mount(NO_SAVED_FILTERS, [edit]);
  await longPress(get('saved-filter-0'));
  click('saved-filter-edit');
  return view;
}

it('long press lists Edit before Remove from bar and opens no sheet', async () => {
  mount(NO_SAVED_FILTERS, [button]);
  await longPress(get('saved-filter-0'));
  expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Edit "Sale drinks"', 'Customise filter bar', 'Remove from bar']);
  expect(screen.queryByTestId('edit-quick-filter-sheet')).toBeNull();
  expect(onApply).not.toHaveBeenCalled();
});

it('Customise filter bar asks the app for its filter bar settings once, without applying', async () => {
  mount(NO_SAVED_FILTERS, [button]);
  await longPress(get('saved-filter-0'));
  click('saved-filter-customise');
  expect(onCustomise).toHaveBeenCalledTimes(1);
  expect(onApply).not.toHaveBeenCalled();
  expect(screen.queryByTestId('edit-quick-filter-sheet')).toBeNull();
});

it('Edit opens the editor on the button\'s name, its conditions ticked and the usual order, without applying', async () => {
  await openEditor();
  expect(get('edit-quick-filter-sheet')).toBeTruthy();
  expect(screen.getByText('Edit “Sale drinks”')).toBeTruthy();
  expect((get('edit-quick-filter-name') as HTMLInputElement).value).toBe('Sale drinks');
  expect(screen.getByRole('checkbox', { name: 'In category: Drinks' }).getAttribute('aria-checked')).toBe('true');
  expect(screen.getByRole('checkbox', { name: 'On Sale' }).getAttribute('aria-checked')).toBe('true');
  expect(screen.getAllByRole('checkbox')).toHaveLength(2);
  expect(get('edit-quick-filter-matches').textContent).toBe('1 product match on this device');
  expect(get('edit-quick-filter-order').textContent).toBe('The grid\'s usual order');
  click('edit-quick-filter-done');
  expect(screen.queryByTestId('edit-quick-filter-sheet')).toBeNull();
  expect(onApply).not.toHaveBeenCalled();
  expect(onUpdate).not.toHaveBeenCalled();
});

it('saves each trimmed name as it is typed and nothing for an empty field', async () => {
  await openEditor();
  fireEvent.change(get('edit-quick-filter-name'), { target: { value: '  Wine deals ' } });
  expect(onUpdate).toHaveBeenCalledWith('one', { name: 'Wine deals' });
  onUpdate.mockClear();
  fireEvent.change(get('edit-quick-filter-name'), { target: { value: '   ' } });
  expect(onUpdate).not.toHaveBeenCalled();
  click('edit-quick-filter-close');
  expect(screen.queryByTestId('edit-quick-filter-sheet')).toBeNull();
});

it('saves an unticked condition, puts it back when ticked again, and keeps the last one ticked', async () => {
  const view = await openEditor();
  click('edit-quick-filter-row-onSale');
  const categoryOnly = { ...current, onSale: false };
  expect(onUpdate).toHaveBeenLastCalledWith('one', { filters: categoryOnly });
  view.rerender(bar(NO_SAVED_FILTERS, [{ ...button, filters: categoryOnly }]));
  expect(get('edit-quick-filter-row-onSale').getAttribute('aria-checked')).toBe('false');
  expect(get('edit-quick-filter-row-category').getAttribute('aria-disabled')).toBe('true');
  expect(get('edit-quick-filter-matches').textContent).toBe('6 products match on this device');
  click('edit-quick-filter-row-onSale');
  expect(onUpdate).toHaveBeenLastCalledWith('one', { filters: current });
});

it('saves the picked Order by, and the usual order as no sort', async () => {
  await openEditor();
  click('edit-quick-filter-order'); click('edit-quick-filter-order-price-asc');
  expect(onUpdate).toHaveBeenLastCalledWith('one', { sort: { field: 'price', dir: 'asc' } });
  cleanup();
  await openEditor(sorted);
  expect(get('edit-quick-filter-order').textContent).toBe('Price, high to low');
  click('edit-quick-filter-order'); click('edit-quick-filter-order-default');
  expect(onUpdate).toHaveBeenLastCalledWith('one', { sort: null });
});

it('Edit previews in the button\'s Order by as it changes, and Save as button in no order of its own', async () => {
  const view = await openEditor(sorted);
  expect(matchNames).toHaveBeenLastCalledWith(current, undefined, sorted.sort);
  view.rerender(bar(NO_SAVED_FILTERS, [{ ...sorted, sort: { field: 'stock', dir: 'asc' } }]));
  expect(matchNames).toHaveBeenLastCalledWith(current, undefined, { field: 'stock', dir: 'asc' });
  cleanup();
  mount(current, [sorted], { sort: sorted.sort }); click('save-as-button');
  expect(matchNames).toHaveBeenLastCalledWith(current, undefined, undefined);
});

it('lights a button with an Order by only once the grid\'s sort matches it', () => {
  const view = mount(current, [sorted], { sort: { field: 'name', dir: 'asc' } });
  expect(get('saved-filter-0').getAttribute('aria-pressed')).toBe('false');
  view.rerender(bar(current, [sorted], { sort: { field: 'price', dir: 'desc' } }));
  expect(get('saved-filter-0').getAttribute('aria-pressed')).toBe('true');
});

it('applies a button\'s Order by when it turns on and no sort when it turns off', () => {
  const view = mount(NO_SAVED_FILTERS, [sorted]);
  click('saved-filter-0');
  expect(onApply).toHaveBeenLastCalledWith(current, { field: 'price', dir: 'desc' }, '');
  view.rerender(bar(current, [sorted], { sort: { field: 'price', dir: 'desc' } }));
  click('saved-filter-0');
  expect(onApply).toHaveBeenLastCalledWith(NO_SAVED_FILTERS, undefined, '');
  expect(onApply.mock.lastCall).toHaveLength(3);
});

it('turns on a button whose filters match but whose Order by is not in force, with its sort', () => {
  mount(current, [sorted], { sort: { field: 'name', dir: 'desc' } });
  expect(get('saved-filter-0').getAttribute('aria-pressed')).toBe('false');
  click('saved-filter-0');
  expect(onApply).toHaveBeenCalledWith(current, { field: 'price', dir: 'desc' }, '');
  expect(onApply).not.toHaveBeenCalledWith(NO_SAVED_FILTERS, undefined, '');
});

it('offers a search-only bookmark but saves the search only when ticked', () => {
  mount(NO_SAVED_FILTERS, [], { query: 'wine' });
  click('save-as-button'); typeName('Wines');
  expect(get('save-as-row-search').getAttribute('aria-checked')).toBe('false');
  expect(get('save-as-add').getAttribute('aria-disabled')).toBe('true');
  click('save-as-row-search');
  expect(get('save-as-matches').textContent).toBe('1 product match on this device');
  click('save-as-add');
  expect(onAdd).toHaveBeenCalledWith('Wines', NO_SAVED_FILTERS, 'wine');
  click('save-as-button');
  expect(get('save-as-row-search').getAttribute('aria-checked')).toBe('false');
});

it('saves just the picks when the search is not ticked', () => {
  mount(current, [], { query: 'wine' });
  click('save-as-button'); typeName('Drinks'); click('save-as-add');
  expect(onAdd.mock.lastCall).toStrictEqual(['Drinks', current]);
});

it('saves the ticked picks and the ticked search together', () => {
  mount(current, [], { query: 'wine' });
  click('save-as-button'); typeName('Sale drinks wine');
  click('save-as-row-search'); click('save-as-add');
  expect(onAdd).toHaveBeenCalledWith('Sale drinks wine', current, 'wine');
});

it('applies the saved search and clears it on a second tap', () => {
  const wine = { ...button, search: 'wine' };
  const view = mount(current, [wine]);
  click('saved-filter-0');
  expect(onApply).toHaveBeenLastCalledWith(current, undefined, 'wine');
  view.rerender(bar(current, [wine], { query: 'wine' }));
  expect(get('saved-filter-0').getAttribute('aria-pressed')).toBe('true');
  click('saved-filter-0');
  expect(onApply).toHaveBeenLastCalledWith(NO_SAVED_FILTERS, undefined, '');
});

it('leaves matching picks unlit during a search and clears the search on tap', () => {
  mount(current, [button], { query: 'tea' });
  expect(get('saved-filter-0').getAttribute('aria-pressed')).toBe('false');
  click('saved-filter-0');
  expect(onApply).toHaveBeenCalledWith(current, undefined, '');
});

const drinks = { ...NO_SAVED_FILTERS, categoryId: 'drinks' };
const term = () => get('edit-quick-filter-search') as HTMLInputElement;
const typeTerm = (value: string) => fireEvent.change(term(), { target: { value } });
const locked = (row: string) => get(`edit-quick-filter-row-${row}`).getAttribute('aria-disabled') === 'true';

it('saves a changed search as it is typed, and none once blank beside another condition', async () => {
  const view = await openEditor({ ...button, filters: drinks, search: 'wine' });
  expect([term().value, term().placeholder, term().getAttribute('aria-label')]).toEqual(['wine', 'Enter a search term…', 'Matching the search']);
  expect(get('edit-quick-filter-matches').textContent).toBe('1 product match on this device');
  expect(locked('category')).toBe(false);
  typeTerm(' red wine ');
  expect(onUpdate.mock.lastCall).toStrictEqual(['one', { search: 'red wine' }]);
  typeTerm('  ');
  expect(onUpdate.mock.lastCall).toStrictEqual(['one', { search: null }]);
  expect(locked('category')).toBe(true);
  view.rerender(bar(NO_SAVED_FILTERS, [{ ...button, filters: drinks }]));
  expect(get('edit-quick-filter-matches').textContent).toBe('6 products match on this device');
});

it('holds a blank search while it is the only condition, until a condition or an Order by takes its place', async () => {
  const wine = { ...button, filters: drinks, search: 'wine' };
  const view = await openEditor(wine);
  click('edit-quick-filter-row-category');
  expect(onUpdate.mock.lastCall).toStrictEqual(['one', { filters: NO_SAVED_FILTERS }]);
  view.rerender(bar(NO_SAVED_FILTERS, [{ ...wine, filters: NO_SAVED_FILTERS }]));
  onUpdate.mockClear();
  typeTerm('');
  expect(onUpdate).not.toHaveBeenCalled();
  expect(term().value).toBe('');
  click('edit-quick-filter-row-category');
  expect(onUpdate.mock.lastCall).toStrictEqual(['one', { filters: drinks, search: null }]);
  click('edit-quick-filter-order'); click('edit-quick-filter-order-price-asc');
  expect(onUpdate.mock.lastCall).toStrictEqual(['one', { sort: { field: 'price', dir: 'asc' }, search: null }]);
});

it('lets a button with only an Order by gain and lose a search', async () => {
  const view = await openEditor({ ...sorted, filters: NO_SAVED_FILTERS });
  typeTerm('wine');
  expect(onUpdate.mock.lastCall).toStrictEqual(['one', { search: 'wine' }]);
  view.rerender(bar(NO_SAVED_FILTERS, [{ ...sorted, filters: NO_SAVED_FILTERS, search: 'wine' }]));
  typeTerm('');
  expect(onUpdate.mock.lastCall).toStrictEqual(['one', { search: null }]);
});

it('always shows the conditions heading, and hides the usual order only when the sort is all the button holds', async () => {
  const view = await openEditor({ ...sorted, filters: NO_SAVED_FILTERS });
  expect(screen.getByText('Show products that are…')).toBeTruthy();
  click('edit-quick-filter-order');
  expect(get('edit-quick-filter-order-stock-asc')).toBeTruthy();
  expect(screen.queryByText("The grid's usual order")).toBeNull();
  view.unmount();
  await openEditor(sorted);
  expect(screen.getByText('Show products that are…')).toBeTruthy();
  click('edit-quick-filter-order');
  expect(get('edit-quick-filter-order-default').textContent).toBe("The grid's usual order");
});

const inBody = (body: string, id: string) => get(body).contains(get(id));

it('Save as button scrolls its fields and keeps the title row and the foot outside', () => {
  mount(); click('save-as-button');
  for (const id of ['save-as-name', 'save-as-matches']) expect(inBody('save-as-body', id), id).toBe(true);
  for (const id of ['save-as-close', 'save-as-cancel', 'save-as-add']) expect(inBody('save-as-body', id), id).toBe(false);
});

it('Edit quick filter scrolls its fields and keeps the title row and the foot outside', async () => {
  await openEditor();
  for (const id of ['edit-quick-filter-name', 'edit-quick-filter-matches']) expect(inBody('edit-quick-filter-body', id), id).toBe(true);
  for (const id of ['edit-quick-filter-close', 'edit-quick-filter-done']) expect(inBody('edit-quick-filter-body', id), id).toBe(false);
});

// react-native-web's numberOfLines={1}: one line that ends in an ellipsis.
const oneLine = (id: string) => {
  const { whiteSpace, textOverflow, overflowX } = getComputedStyle(get(id).firstElementChild!);
  return [whiteSpace, textOverflow, overflowX];
};

it('keeps an 80-character name on one line no wider than the bar, and says the whole name', async () => {
  const long = 'Sale drinks '.repeat(7).slice(0, 80);
  let measure = () => {};
  vi.stubGlobal('ResizeObserver', class {
    constructor(private notify: (entries: { target: Element }[]) => void) {}
    observe(target: Element) { if (target === get('area')) measure = () => this.notify([{ target }]); }
    unobserve() {}
  });
  try {
    render(<SavedFilterArea testID="area">{bar(current, [{ ...button, name: long }])}</SavedFilterArea>);
    expect(get('saved-filter-0').style.maxWidth).toBe('');
    // The catalogue's width less TallyUI's header padding, as the split leaves it.
    for (const [width, max] of [[360, '336px'], [500, '476px']] as const) {
      Object.defineProperties(get('area'), { offsetWidth: { value: width, configurable: true }, offsetHeight: { value: 600, configurable: true } });
      await act(async () => { measure(); await new Promise((done) => setTimeout(done, 0)); });
      expect(get('saved-filter-0').style.maxWidth).toBe(max);
    }
    expect(oneLine('saved-filter-0')).toEqual(['nowrap', 'ellipsis', 'hidden']);
    expect(screen.getByRole('button', { name: long })).toBe(get('saved-filter-0'));
    click('save-as-button'); typeName(long);
    expect(get('save-as-preview').textContent).toBe(long);
    expect(oneLine('save-as-preview')).toEqual(['nowrap', 'ellipsis', 'hidden']);
    expect(classes(get('save-as-preview'))).toContain('max-w-full');
    for (const id of ['saved-filter-0', 'save-as-preview']) expect(classes(get(id).firstElementChild!)).toEqual(expect.arrayContaining(['min-w-0', 'shrink']));
  } finally { vi.unstubAllGlobals(); }
});
