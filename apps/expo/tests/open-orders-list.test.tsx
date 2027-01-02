// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { OpenSale } from '@tallyui/pos';
import { OpenOrdersList, OpenOrdersStrip } from '../components/open-orders';
import { markUnfinished, type TillOpenSale } from '../lib/open-order-row';
import { installTabLayout, overflowTabs } from './tab-overflow';

const sales: OpenSale[] = [
  { id: 'guest', itemCount: 1, totalMinor: 1000, paidMinor: 0, balanceDueMinor: 1000, current: false,
    parkedAt: '2026-01-01T11:55:00Z' },
  { id: 'ada', customerName: 'Ada Lovelace', itemCount: 1, totalMinor: 1500, paidMinor: 500, balanceDueMinor: 1000,
    current: false, parkedAt: '2026-01-01T10:00:00Z' },
  { id: 'current', itemCount: 1, totalMinor: 1000, paidMinor: 0, balanceDueMinor: 1000, current: true },
];
const mount = () => render(<OpenOrdersList sales={sales} currency="EUR" onSelect={vi.fn()} onClose={vi.fn()} />);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-01T12:00:00Z'));
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

type Fiber = { type: unknown; memoizedProps?: { className?: string }; return: Fiber | null; alternate: Fiber | null };
function classes(node: Element): string[] {
  const keys = Object.keys(node);
  const host = (node as unknown as Record<string, Fiber>)[keys.find((name) => name.startsWith('__reactFiber$'))!];
  const props = (node as unknown as Record<string, unknown>)[keys.find((name) => name.startsWith('__reactProps$'))!];
  let fiber = (host.alternate && host.alternate.memoizedProps === props ? host.alternate : host).return;
  while (fiber && typeof fiber.type !== 'string' && !fiber.memoizedProps?.className) fiber = fiber.return;
  return fiber && typeof fiber.type !== 'string' ? fiber.memoizedProps!.className!.split(/\s+/) : [];
}

it('focuses the current sale on opening and leaves focus alone on ticks and sales changes', () => {
  const { rerender } = mount();
  expect(document.activeElement).toBe(screen.getByTestId('open-orders-row-current'));
  const guest = screen.getByTestId('open-orders-row-guest');
  act(() => { guest.focus(); });
  act(() => { vi.advanceTimersByTime(60_000); });
  expect(document.activeElement).toBe(guest);
  const changed = sales.map((sale) => ({ ...sale, current: sale.id === 'ada' }));
  rerender(<OpenOrdersList sales={changed} currency="EUR" onSelect={vi.fn()} onClose={vi.fn()} />);
  expect(document.activeElement).toBe(guest);
});

it('leaves focus on the body when there is no current sale', () => {
  render(<OpenOrdersList sales={[sales[0]]} currency="EUR" onSelect={vi.fn()} onClose={vi.fn()} />);
  expect(document.activeElement).toBe(document.body);
});

it('marks the current order with a primary bar and press feedback', () => {
  mount();
  const row = screen.getByTestId('open-orders-row-current');
  expect(row.getAttribute('aria-selected')).toBe('true');
  expect(classes(row)).toEqual(expect.arrayContaining(['border-l-2', 'border-l-primary', 'pl-2.5', 'bg-muted', 'active:bg-accent']));
  expect(classes(row)).not.toContain('min-h-14');
  expect(row.style.minHeight).not.toBe('');
});

it('uses a 36 px avatar, semibold name, small items and a compact trailing column', () => {
  mount();
  expect(classes(screen.getByTestId('open-orders-row-ada-avatar'))).toEqual(expect.arrayContaining(['h-9', 'w-9']));
  expect(classes(screen.getByTestId('open-orders-row-ada-who'))).toContain('font-semibold');
  expect(classes(screen.getByTestId('open-orders-row-ada-items'))).toEqual(expect.arrayContaining(['text-xs', 'text-muted-foreground']));
  expect(classes(screen.getByTestId('open-orders-row-ada-total').parentElement!)).toContain('gap-0.5');
});

it('reserves the same bar inset without highlighting a non-current order', () => {
  mount();
  const row = screen.getByTestId('open-orders-row-guest');
  expect(row.getAttribute('aria-selected')).toBe('false');
  expect(classes(row)).toEqual(expect.arrayContaining(['border-l-2', 'border-l-transparent', 'pl-2.5']));
  expect(classes(row)).not.toContain('bg-muted');
});

it('lists the sale lines in order with their quantities', () => {
  const sale = { ...sales[0], itemCount: 3, firstItem: 'Shirt',
    lines: [{ name: 'Shirt', quantity: 2 }, { name: 'Hat', quantity: 1 }] };
  render(<OpenOrdersList sales={[sale]} currency="EUR" onSelect={vi.fn()} onClose={vi.fn()} />);
  expect(screen.getByTestId('open-orders-row-guest-items').textContent).toBe('Shirt ×2, Hat');
});

it('marks the clock and age stale at the hour tick while the state stays muted', () => {
  const sale = { ...sales[0], openedAt: '2026-01-01T11:01:00Z' };
  render(<OpenOrdersList sales={[sale]} currency="EUR" onSelect={vi.fn()} onClose={vi.fn()} />);
  const age = screen.getByTestId('open-orders-row-guest-age');
  const clock = age.previousElementSibling!;
  const state = screen.getByTestId('open-orders-row-guest-state');
  expect(age.textContent).toBe('59 min');
  expect(clock.querySelector('svg')).toBeTruthy();
  expect(classes(clock)).toContain('text-muted-foreground');
  expect(classes(age)).toContain('text-muted-foreground');
  expect(classes(age)).not.toContain('font-semibold');
  expect(classes(state)).toContain('text-muted-foreground');
  act(() => { vi.advanceTimersByTime(60_000); });
  expect(age.textContent).toBe('1 h');
  expect(classes(clock)).toContain('text-warning-text');
  expect(classes(age)).toEqual(expect.arrayContaining(['text-warning-text', 'font-semibold']));
  expect(classes(state)).toContain('text-muted-foreground');
  expect(classes(state)).not.toContain('text-warning-text');
});

it('shows initials, age and till state for each sale and updates the age after a minute', () => {
  mount();
  for (const [id, initials, age, state] of [
    ['guest', 'GU', '5 min', 'Parked'], ['ada', 'AL', '2 h', 'Partly paid'], ['current', 'GU', 'now', 'On the till'],
  ]) {
    expect(screen.getByTestId(`open-orders-row-${id}-avatar`).textContent).toBe(initials);
    expect(screen.getByTestId(`open-orders-row-${id}-age`).textContent).toBe(age);
    expect(screen.getByTestId(`open-orders-row-${id}-state`).textContent).toBe(state);
  }
  act(() => { vi.advanceTimersByTime(60_000); });
  expect(screen.getByTestId('open-orders-row-guest-age').textContent).toBe('6 min');
});

it('shows the age of a re-parked sale from when it was opened', () => {
  const reparked = [{ ...sales[0], openedAt: '2026-01-01T09:00:00Z', parkedAt: '2026-01-01T11:59:30Z' }];
  render(<OpenOrdersList sales={reparked} currency="EUR" onSelect={vi.fn()} onClose={vi.fn()} />);
  expect(screen.getByTestId('open-orders-row-guest-age').textContent).toBe('3 h');
});

it('shows the age of the current sale from when it was opened', () => {
  const current = [{ ...sales[2], openedAt: '2026-01-01T11:40:00Z' }];
  render(<OpenOrdersList sales={current} currency="EUR" onSelect={vi.fn()} onClose={vi.fn()} />);
  expect(screen.getByTestId('open-orders-row-current-age').textContent).toBe('20 min');
});

it('clears the minute interval when the list unmounts', () => {
  const { unmount } = mount();
  unmount();
  vi.advanceTimersByTime(1); // jsdom queues a zero-delay selectionchange when the current row takes focus.
  expect(vi.getTimerCount()).toBe(0);
});

it('an unfinished sale reads Unfinished', () => {
  const marked = markUnfinished([...sales, { ...sales[1], id: 'restarted' }], [
    { id: 'restarted', unfinished: { sessionId: 'previous', at: '2026-01-01T10:00:00Z' } },
  ]);
  render(<OpenOrdersList sales={marked} currency="EUR" onSelect={vi.fn()} onClose={vi.fn()} />);
  expect(screen.getByTestId('open-orders-row-restarted-state').textContent).toBe('Unfinished');
  expect(screen.getByTestId('open-orders-row-ada-state').textContent).toBe('Partly paid');
});

/** The strip on its own beside another field; `show` renders it with the given sale on screen (none: a blank cart). */
function mountStrip(listOpen: boolean) {
  installTabLayout();
  overflowTabs();
  const ui = (current: string | undefined, open: boolean, shown = sales) => <>
    <input data-testid="elsewhere" />
    <OpenOrdersStrip sales={shown.map((sale) => ({ ...sale, current: sale.id === current }))} currency="EUR" listOpen={open}
      onListOpenChange={vi.fn()} onSelect={vi.fn()} onNew={vi.fn()} />
  </>;
  const { rerender } = render(ui('current', listOpen));
  return (current: string | undefined, open = false, shown = sales) => rerender(ui(current, open, shown));
}
const tab = (id: string) => screen.getByTestId(`open-sale-tab-${id}`);
const focusOn = (node: HTMLElement) => act(() => { node.focus(); });

it('the closed list gives the focus to the current tab without scrolling', () => {
  const show = mountStrip(true);
  expect(document.activeElement).toBe(document.body);
  const focus = vi.spyOn(HTMLElement.prototype, 'focus');
  try {
    show('current');
    expect(document.activeElement).toBe(tab('current'));
    show('ada');
    expect(document.activeElement).toBe(tab('ada'));
    expect(focus.mock.calls).toEqual([[{ preventScroll: true }], [{ preventScroll: true }]]);
  } finally { focus.mockRestore(); }
});

it('the focus follows a switch that passes through a blank cart, then stays put', () => {
  const show = mountStrip(true);
  show('current');
  show(undefined, false, sales.slice(0, 2)); // the focused tab itself goes with the switch
  expect(document.activeElement).toBe(screen.getByTestId('new-sale-tab'));
  show('ada');
  expect(document.activeElement).toBe(tab('ada'));
  show('guest');
  expect(document.activeElement).toBe(tab('ada'));
});

it.each(['stays elsewhere', 'comes back to the tab'])('a focus that left the tab and %s does not move along', (then) => {
  const show = mountStrip(true);
  show('current');
  const place = then === 'stays elsewhere' ? screen.getByTestId('elsewhere') : tab('current');
  focusOn(screen.getByTestId('elsewhere'));
  focusOn(place);
  show('ada');
  expect(document.activeElement).toBe(place);
});

it('a focus that is elsewhere when the list closes stays there', () => {
  const show = mountStrip(true);
  focusOn(screen.getByTestId('elsewhere'));
  show('current');
  show('ada');
  expect(document.activeElement).toBe(screen.getByTestId('elsewhere'));
});

it('opening the list again, or pressing a tab, ends the moving along', () => {
  const show = mountStrip(true);
  const plus = screen.getByTestId('new-sale-tab');
  show(undefined);
  show(undefined, true);
  show('ada', true);
  expect(document.activeElement).toBe(plus);
  show('ada');
  expect(document.activeElement).toBe(plus);
  act(() => { plus.blur(); });
  show('ada', true);
  show('ada');
  expect(document.activeElement).toBe(tab('ada'));
  act(() => { tab('guest').click(); });
  show('guest');
  expect(document.activeElement).toBe(tab('ada'));
});

it('a strip mounted with the list closed takes no focus, nor does a change of sale', () => {
  const show = mountStrip(false);
  expect(document.activeElement).toBe(document.body);
  show('ada');
  expect(document.activeElement).toBe(document.body);
  focusOn(tab('ada'));
  show('guest');
  expect(document.activeElement).toBe(tab('ada'));
});

const others: TillOpenSale[] = [
  { ...sales[1], id: 'theirs', customerName: 'Cy Young', parkedBy: 'ben@store.test', cashierName: 'Ben Baker', firstItem: 'Hat' },
  { ...sales[0], id: 'unnamed', totalMinor: 2500, parkedBy: 'eve@store.test', cashierName: 'eve@store.test', unfinished: true },
];

it("lists other cashiers' sales under their own heading, and a press on one does nothing", () => {
  const onSelect = vi.fn();
  const onClose = vi.fn();
  render(<OpenOrdersList sales={[sales[0]]} others={others} currency="EUR" onSelect={onSelect} onClose={onClose} />);
  const heading = screen.getByTestId('open-orders-others');
  expect(heading.textContent).toBe('Other cashiersOnly their cashier can open them.');
  const shown = Array.from(screen.getByTestId('open-orders-list').querySelectorAll('[data-testid]')).map((node) => node.getAttribute('data-testid'))
    .filter((id) => id === 'open-orders-others' || /^open-orders-row-[a-z]+$/.test(id!));
  expect(shown).toEqual(['open-orders-row-guest', 'open-orders-others', 'open-orders-row-theirs', 'open-orders-row-unnamed']);
  for (const [id, who, cashier, total, age, state] of [
    ['theirs', 'Cy Young', 'Ben Baker', '€15.00', '2 h', 'Partly paid'],
    ['unnamed', 'Guest', 'eve@store.test', '€25.00', '5 min', 'Unfinished'],
  ]) {
    const texts = ['who', 'cashier', 'total', 'age', 'state'].map((part) => screen.getByTestId(`open-orders-row-${id}-${part}`).textContent);
    expect(texts).toEqual([who, cashier, total, age, state]);
    const row = screen.getByTestId(`open-orders-row-${id}`);
    expect(row.getAttribute('role')).toBeNull();
    expect(row.getAttribute('tabindex')).toBeNull();
    fireEvent.click(row);
    fireEvent.click(screen.getByTestId(`open-orders-row-${id}-total`));
    fireEvent.keyDown(row, { key: 'Enter' });
    fireEvent.keyUp(row, { key: 'Enter' });
  }
  expect(screen.getByTestId('open-orders-row-theirs-items').textContent).toBe('Hat');
  expect(onSelect).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
  expect(screen.queryByTestId('open-orders-row-guest-cashier')).toBeNull();
  fireEvent.click(screen.getByTestId('open-orders-row-guest'));
  expect(onSelect.mock.calls).toEqual([['guest']]);
});

it("shows only other cashiers' sales when this cashier has none, and no heading without them", () => {
  const ui = (theirs?: TillOpenSale[]) => <OpenOrdersList sales={[]} others={theirs} currency="EUR" onSelect={vi.fn()} onClose={vi.fn()} />;
  const { rerender } = render(ui(others));
  expect(screen.getByTestId('open-orders-others')).toBeTruthy();
  expect(screen.getByTestId('open-orders-row-theirs')).toBeTruthy();
  for (const none of [[], undefined]) {
    rerender(ui(none));
    expect(screen.queryByTestId('open-orders-others')).toBeNull();
  }
});

it("the count shows for another cashier's sale while the tabs fit, and the list closes once the last one goes", () => {
  installTabLayout();
  const onListOpenChange = vi.fn();
  const ui = (otherCount: number, open: boolean) => <OpenOrdersStrip sales={sales} otherCount={otherCount} currency="EUR" listOpen={open}
    onListOpenChange={onListOpenChange} onSelect={vi.fn()} onNew={vi.fn()} />;
  const { rerender } = render(ui(1, false));
  const count = screen.getByTestId('open-orders-count');
  expect(count.textContent).toBe('4 ▴');
  expect(count.getAttribute('aria-label')).toBe('Open orders (4)');
  expect(screen.getAllByTestId(/^open-sale-tab-.*-who$/)).toHaveLength(3);
  fireEvent.click(count);
  expect(onListOpenChange.mock.calls).toEqual([[true]]);
  rerender(ui(1, true));
  expect(onListOpenChange).toHaveBeenCalledTimes(1);
  rerender(ui(0, true));
  expect(onListOpenChange.mock.calls).toEqual([[true], [false]]);
  expect(screen.queryByTestId('open-orders-count')).toBeNull();
});
