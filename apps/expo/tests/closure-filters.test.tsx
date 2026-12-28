// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Text } from 'react-native';
import { afterEach, expect, it, vi } from 'vitest';
import { PortalHost } from '@tallyui/primitives';
import { presetRange } from '@tallyui/pos';
import { ClosureFiltersBar, ClosureRegisterSelect } from '../components/closure-filters';
import type { ClosureFilters } from '../lib/reports';

vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));

const filters: ClosureFilters = { preset: 'today', range: presetRange('today', new Date(), 'device'), registerId: 'register-1', cashierId: null };
const registerOptions = [{ value: 'register-1', label: 'Test shop · Register 1' }, { value: 'register-2', label: 'Test shop · Register 2' }];
const cashierOptions = [{ value: 'user-1', label: 'Ana' }, { value: 'user-2', label: 'Ben' }];
const mount = (onChange = vi.fn(), value = filters) => {
  render(<><ClosureFiltersBar filters={value} onChange={onChange} cashierOptions={cashierOptions} /><PortalHost /></>);
  return onChange;
};

afterEach(cleanup);

// react-native-web drops the Tailwind classes from the DOM.
function classes(node: Element) {
  type Fiber = { memoizedProps?: { className?: string }; return: Fiber | null };
  const key = Object.keys(node).find((name) => name.startsWith('__reactFiber$'))!;
  const found: string[] = [];
  for (let fiber: Fiber | null = (node as unknown as Record<string, Fiber>)[key]; fiber; fiber = fiber.return) {
    if (fiber.memoizedProps?.className) found.push(fiber.memoizedProps.className);
  }
  return found.join(' ').split(/\s+/);
}

it('shows the period and the chosen register\'s label', () => {
  mount();
  expect(screen.getByTestId('closures-filters')).toBeTruthy();
  expect(screen.getByTestId('closures-period').textContent).toMatch(/^Today · /);
  expect(screen.getByTestId('closures-cashier').textContent).toBe('All cashiers');
  expect(screen.queryByTestId('closures-cashier-remove')).toBeNull();
});

it('a period preset calls onChange with that preset and range', async () => {
  const onChange = mount();
  fireEvent.click(screen.getByTestId('closures-period'));
  fireEvent.click(await screen.findByTestId('closures-period-yesterday'));
  expect(onChange).toHaveBeenCalledWith({ ...filters, preset: 'yesterday', range: presetRange('yesterday', new Date(), 'device') });
});

it('choosing a cashier sets cashierId and All cashiers clears it', () => {
  const onChange = mount();
  fireEvent.click(screen.getByTestId('closures-cashier'));
  fireEvent.click(screen.getByTestId('closures-cashier-option-user-2'));
  expect(onChange).toHaveBeenLastCalledWith({ ...filters, cashierId: 'user-2' });
  expect(screen.queryByTestId('closures-cashier-option-user-2')).toBeNull();
  cleanup();
  mount(onChange, { ...filters, cashierId: 'user-2' });
  expect(screen.getByTestId('closures-cashier').textContent).toBe('Ben');
  fireEvent.click(screen.getByTestId('closures-cashier'));
  fireEvent.click(screen.getByTestId('closures-cashier-option-all'));
  expect(onChange).toHaveBeenLastCalledWith({ ...filters, cashierId: null });
});

it('clears the highlighted cashier without opening the menu', () => {
  const onChange = mount(vi.fn(), { ...filters, cashierId: 'user-2' });
  expect(classes(screen.getByTestId('closures-cashier'))).toContain('bg-primary/10');
  const remove = screen.getByTestId('closures-cashier-remove');
  expect(remove.getAttribute('aria-label')).toBe('Remove');
  fireEvent.click(remove);
  expect(onChange).toHaveBeenCalledExactlyOnceWith({ ...filters, cashierId: null });
  expect(screen.queryByTestId('closures-cashier-menu')).toBeNull();
});

it('marks the current cashier in a bounded menu and only closes when picked again', () => {
  const onChange = mount(vi.fn(), { ...filters, cashierId: 'user-2' });
  fireEvent.click(screen.getByTestId('closures-cashier'));
  const menu = within(screen.getByTestId('closures-cashier-menu'));
  const options = menu.getAllByTestId(/^closures-cashier-option-/);
  expect(options.map(option => option.textContent)).toEqual(['All cashiers', 'Ana', 'Ben']);
  const chosen = menu.getByTestId('closures-cashier-option-user-2');
  expect(classes(chosen)).toContain('max-h-96');
  expect(chosen.getAttribute('role')).toBe('radio');
  expect(chosen.getAttribute('aria-checked')).toBe('true');
  fireEvent.click(chosen);
  expect(onChange).not.toHaveBeenCalled();
  expect(screen.queryByTestId('closures-cashier-menu')).toBeNull();
});

it('opens register choices outside the header row and only reports a changed selection', () => {
  const onChange = vi.fn();
  render(<><ClosureRegisterSelect value="register-1" options={registerOptions} onChange={onChange} /><PortalHost /></>);
  const trigger = screen.getByTestId('closures-register');
  expect(trigger.textContent).toBe('Test shop · Register 1');
  fireEvent.click(trigger);
  const menu = screen.getByTestId('closures-register-menu');
  expect(trigger.parentElement!.contains(menu)).toBe(false);
  const chosen = within(menu).getByRole('radio', { name: registerOptions[0].label, checked: true });
  expect(chosen).toBe(screen.getByTestId('closures-register-option-register-1'));
  fireEvent.click(chosen);
  expect(screen.queryByTestId('closures-register-menu')).toBeNull();
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.click(trigger);
  const other = screen.getByRole('radio', { name: registerOptions[1].label, checked: false });
  expect(other).toBe(screen.getByTestId('closures-register-option-register-2'));
  fireEvent.click(other);
  expect(onChange).toHaveBeenCalledExactlyOnceWith('register-2');
  expect(screen.queryByTestId('closures-register-menu')).toBeNull();
  expect(screen.queryByTestId('closures-register-option-register-2')).toBeNull();
});

it('dismisses the register menu with Escape, an outside press or a second trigger press', () => {
  const onChange = vi.fn();
  render(<><ClosureRegisterSelect value="register-1" options={registerOptions} onChange={onChange} /><PortalHost /></>);
  const trigger = screen.getByTestId('closures-register');
  for (const dismiss of [() => fireEvent.keyDown(document, { key: 'Escape' }),
    () => fireEvent.pointerDown(document.body, { pointerType: 'mouse' }), () => fireEvent.click(trigger)]) {
    fireEvent.click(trigger);
    expect(screen.getByTestId('closures-register-menu')).toBeTruthy();
    dismiss();
    expect(screen.queryByTestId('closures-register-menu')).toBeNull();
  }
  expect(onChange).not.toHaveBeenCalled();
});

it('a trailing element ends the filter row', () => {
  render(<ClosureFiltersBar filters={filters} onChange={vi.fn()} cashierOptions={cashierOptions} trailing={<Text testID="trailing">x</Text>} />);
  const row = screen.getByTestId('closures-filters');
  const trailing = within(row).getByTestId('trailing');
  expect(within(row).getByTestId('closures-cashier').compareDocumentPosition(trailing) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});
