// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PortalHost } from '@tallyui/primitives';
import { afterEach, expect, it, vi } from 'vitest';
import { SavedFilterBar } from '../components/saved-filter-buttons';
import { NO_SAVED_FILTERS, type SavedFilterButton, type SavedFilters } from '../lib/saved-filter-buttons';

const current = { ...NO_SAVED_FILTERS, categoryId: 'drinks', onSale: true };
const button = { id: 'one', name: 'Sale drinks', filters: current };
const onAdd = vi.fn(), onApply = vi.fn(), onRemove = vi.fn();
const get = (id: string) => screen.getByTestId(id);
const click = (id: string) => fireEvent.click(get(id));
const typeName = (value: string) => fireEvent.change(get('save-as-name'), { target: { value } });

afterEach(() => { cleanup(); vi.clearAllMocks(); });

function mount(picks: SavedFilters = current, buttons: SavedFilterButton[] = [],
  options: { picked?: SavedFilters; livePicks?: (filters: SavedFilters) => SavedFilters } = {}) {
  render(<><SavedFilterBar buttons={buttons} current={picks} {...options} labels={{ category: 'Drinks', tag: null, collection: null }}
    matchNames={(filters) => filters.onSale ? ['Wine'] : ['Wine', 'Water', 'Tea', 'Coffee', 'Juice', 'Milk']}
    onAdd={onAdd} onApply={onApply} onRemove={onRemove} /><PortalHost /></>);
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

it('opens with active rows checked and saves both with the trimmed name', () => {
  mount(); click('save-as-button');
  expect(get('save-as-sheet')).toBeTruthy();
  expect(screen.getAllByRole('checkbox')).toHaveLength(2);
  expect(screen.getByRole('checkbox', { name: 'In category: Drinks' }).getAttribute('aria-checked')).toBe('true');
  expect(screen.getByRole('checkbox', { name: 'On Sale' }).getAttribute('aria-checked')).toBe('true');
  expect(get('save-as-preview').textContent).toBe('Button name');
  expect(get('save-as-add').getAttribute('aria-disabled')).toBe('true');
  typeName('  Sale drinks ');
  expect(get('save-as-preview').textContent).toBe('Sale drinks');
  click('save-as-add');
  expect(onAdd).toHaveBeenCalledWith('Sale drinks', current);
  expect(screen.queryByTestId('save-as-sheet')).toBeNull();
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
  expect(onApply).toHaveBeenCalledWith(current);
});

it('clears all four filters when the button is lit', () => {
  mount(current, [button]);
  expect(get('saved-filter-0').getAttribute('aria-pressed')).toBe('true');
  click('saved-filter-0');
  expect(onApply).toHaveBeenCalledWith(NO_SAVED_FILTERS);
});

it('long press opens Remove from bar without applying the filters', async () => {
  mount(NO_SAVED_FILTERS, [button]);
  await longPress(get('saved-filter-0'));
  expect(screen.getAllByRole('menuitem')).toHaveLength(1);
  expect(get('saved-filter-remove').textContent).toBe('Remove from bar');
  click('saved-filter-remove');
  expect(onRemove).toHaveBeenCalledWith(button.id);
  expect(onApply).not.toHaveBeenCalled();
});

it('identifies same-name buttons by position and applies the second one', () => {
  const second = { ...button, id: 'two', filters: { ...current, onSale: false } };
  mount(current, [button, second]);
  expect(get('saved-filter-0').textContent).toBe('Sale drinks');
  expect(get('saved-filter-1').textContent).toBe('Sale drinks');
  click('saved-filter-1');
  expect(onApply).toHaveBeenCalledWith(second.filters);
});

it('does not light a button with a dead tag, and applies its remaining picks', () => {
  const picked = { ...current, tag: 'gone' };
  mount(picked, [{ ...button, filters: picked }], { picked, livePicks: (filters) => ({ ...filters, tag: null }) });
  expect(get('saved-filter-0').getAttribute('aria-pressed')).toBe('false');
  click('saved-filter-0');
  expect(onApply).toHaveBeenCalledWith(current);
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
  expect(onApply).toHaveBeenCalledWith(NO_SAVED_FILTERS);
});
