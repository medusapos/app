// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createOrderBuilder, finalizeOrder } from '@tallyui/pos';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OrdersTable } from '../components/orders-table';
import { DEFAULT_ORDER_COLUMNS } from '../lib/order-columns';
import { DEFAULT_ORDER_SORT, type OrderSort } from '../lib/order-sort';
import type { OrdersRow } from '../lib/store-orders';
import { setWindowWidth } from './window-width';

const store = (reference: string, placedAt: string, totalMinor: number): OrdersRow => ({ kind: 'store', key: reference,
  order: { id: reference, reference, placedAt, totalMinor, status: 'completed', currency: 'EUR', customer: null, pricesIncludeTax: false,
    lines: [], fees: [], shipping: [], coupons: [], taxLines: [], discountMinor: 0, discountTaxMinor: 0, taxMinor: 0, payments: [], refunds: [] } });
const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
builder.addLine({ productId: 'hat', variantId: 'red', name: 'Hat', unitPrice: { amount: 1200, currency: 'EUR' } });
builder.addPayment({ method: 'cash', amountMinor: 1200 });
const pinned: OrdersRow = { kind: 'local', key: 'till', order: { ...finalizeOrder(builder.getSnapshot()), createdAt: '2026-11-23T12:00:00' } };
const rows = [pinned, store('10', '2026-11-24T11:00:00', 100000), store('9', '2026-11-24T13:00:00', 900), store('8', '2026-11-23T10:00:00', 1200)];
const onSortChange = vi.fn();
const table = (sort?: OrderSort, columns = DEFAULT_ORDER_COLUMNS) => <OrdersTable testID="orders" rows={rows} days formatDate={String}
  onOpen={vi.fn()} columns={columns} sort={sort} onSortChange={onSortChange} />;
const displayed = () => screen.getAllByRole('row').flatMap((row) => row.dataset.testid?.replace('orders-row-', '') ?? []);
const newest = ['day-2026-11-24', '9', '10', 'day-2026-11-23', 'till', '8'];
beforeEach(() => { setWindowWidth(1280, 800); onSortChange.mockClear(); });
afterEach(cleanup);

it('previews sorting Customer only while the pointer is over its heading', () => {
  render(table(DEFAULT_ORDER_SORT));
  const customer = screen.getByTestId('orders-sort-customer');
  expect(screen.queryByTestId('orders-sort-customer-hover')).toBeNull();
  fireEvent.pointerEnter(customer, { pointerType: 'mouse' });
  expect(within(customer).getByTestId('orders-sort-customer-hover')).toBeTruthy();
  fireEvent.pointerLeave(customer, { pointerType: 'mouse' });
  expect(screen.queryByTestId('orders-sort-customer-hover')).toBeNull();
});

it.each(['asc', 'desc'] as const)('keeps the %s chevron in the foreground colour without a hover preview on the sorted heading', (dir) => {
  render(table({ field: 'date', dir }));
  const date = screen.getByTestId('orders-sort-date');
  fireEvent.pointerEnter(date, { pointerType: 'mouse' });
  expect(screen.queryByTestId('orders-sort-date-hover')).toBeNull();
  const icon = within(date).getByTestId(`orders-sort-date-${dir}`).firstElementChild!;
  type Fiber = { type: unknown; memoizedProps?: { className?: string }; return: Fiber | null };
  const key = Object.keys(icon).find((name) => name.startsWith('__reactFiber$'))!;
  let fiber = (icon as unknown as Record<string, Fiber>)[key].return;
  while (fiber && typeof fiber.type !== 'string' && !fiber.memoizedProps?.className) fiber = fiber.return;
  expect(fiber?.memoizedProps?.className?.split(/\s+/)).toContain('text-foreground');
});

type Fiber = { type: unknown; memoizedProps?: { className?: string }; return: Fiber | null };
function classes(node: Element) {
  const key = Object.keys(node).find((name) => name.startsWith('__reactFiber$'))!;
  const host = (node as unknown as Record<string, Fiber>)[key];
  for (let fiber = host.return; fiber && typeof fiber.type !== 'string'; fiber = fiber.return) {
    if (fiber.memoizedProps?.className) return fiber.memoizedProps.className.split(/\s+/);
  }
  return [];
}

it('sorts days and rows newest first, then oldest first when Date Created is tapped', () => {
  const view = render(table(DEFAULT_ORDER_SORT));
  const head = screen.getByRole('columnheader', { name: /^Date Created/ });
  expect(head.textContent).toBe('Date Created');
  expect(within(head).getByTestId('orders-sort-date-desc')).toBeTruthy();
  expect(within(head).queryByTestId('orders-sort-date-asc')).toBeNull();
  expect(head.getAttribute('aria-sort')).toBe('descending');
  expect(displayed()).toEqual(newest);
  fireEvent.click(screen.getByRole('button', { name: 'Sort by Date Created' }));
  expect(onSortChange).toHaveBeenCalledWith({ field: 'date', dir: 'asc' });
  view.rerender(table({ field: 'date', dir: 'asc' }));
  expect(head.textContent).toBe('Date Created');
  expect(within(head).getByTestId('orders-sort-date-asc')).toBeTruthy();
  expect(within(head).queryByTestId('orders-sort-date-desc')).toBeNull();
  expect(head.getAttribute('aria-sort')).toBe('ascending');
  expect(displayed()).toEqual(['day-2026-11-23', 'till', '8', 'day-2026-11-24', '10', '9']);
});

it('sorts Total by minor units after unsent rows, without day headings; switching back to Date starts ascending, as in v2', () => {
  const view = render(table(DEFAULT_ORDER_SORT));
  fireEvent.click(screen.getByTestId('orders-sort-total'));
  expect(onSortChange).toHaveBeenCalledWith({ field: 'total', dir: 'asc' });
  view.rerender(table({ field: 'total', dir: 'asc' }));
  expect(displayed()).toEqual(['till', '9', '8', '10']);
  fireEvent.click(screen.getByTestId('orders-sort-date'));
  expect(onSortChange).toHaveBeenLastCalledWith({ field: 'date', dir: 'asc' });
});

it('sorts a fully refunded store sale by the total it shows, not the live total of zero', () => {
  const refunded = store('7', '2026-11-24T12:00:00', 0);
  if (refunded.kind !== 'store') throw new Error('expected a store row');
  refunded.order.lines = [{ id: 'line', name: 'Hat', quantity: 1, subtotalMinor: 1000, subtotalTaxMinor: 0,
    soldTotalMinor: 1000, soldTaxMinor: 0, totalMinor: 0, taxMinor: 0, returnedQuantity: 1 }];
  render(<OrdersTable testID="orders" rows={[...rows, refunded]} days formatDate={String} onOpen={vi.fn()}
    columns={DEFAULT_ORDER_COLUMNS} sort={{ field: 'total', dir: 'asc' }} onSortChange={onSortChange} />);
  expect(displayed()).toEqual(['till', '9', '7', '8', '10']);
});

it('sorts sales the store has already taken among the rest while it cannot be reached; an unsent one stays on top', () => {
  if (pinned.kind !== 'local') throw new Error('expected a till row');
  const till = pinned.order;
  const applied = (key: string, totalMinor: number): OrdersRow =>
    ({ kind: 'local', key, order: { ...till, id: key, totalMinor, syncStatus: 'applied' } });
  render(<OrdersTable testID="orders" rows={[applied('c', 3000), applied('a', 1000), pinned, applied('b', 2000)]} days formatDate={String}
    onOpen={vi.fn()} columns={DEFAULT_ORDER_COLUMNS} sort={{ field: 'total', dir: 'asc' }} onSortChange={onSortChange} />);
  expect(displayed()).toEqual(['till', 'a', 'b', 'c']);
});

it('sorts order numbers numerically', () => {
  render(table({ field: 'number', dir: 'asc' }));
  expect(classes(screen.getByTestId('orders-sort-number'))).toContain('justify-center');
  expect(displayed()).toEqual(['till', '8', '9', '10']);
});

it('keeps sorting by a hidden column, as v2 (#1323)', () => {
  render(table({ field: 'number', dir: 'asc' }, { ...DEFAULT_ORDER_COLUMNS, number: false }));
  const head = screen.getByTestId('orders-sort-date');
  expect(head.textContent).toBe('Date Created');
  expect(within(head).queryByTestId('orders-sort-date-desc')).toBeNull();
  expect(within(head).queryByTestId('orders-sort-date-asc')).toBeNull();
  expect(displayed()).toEqual(['till', '8', '9', '10']);
  expect(onSortChange).not.toHaveBeenCalled();
});

it('keeps plain heads and the given within-day order without a sort', () => {
  render(table());
  expect(screen.queryAllByRole('button', { name: /^Sort by / })).toHaveLength(0);
  expect(displayed()).toEqual(['day-2026-11-24', '10', '9', 'day-2026-11-23', 'till', '8']);
});

it('lists the phone rows in the saved sort too, with day headings only for Date Created, as v2', () => {
  setWindowWidth(390, 844);
  const view = render(table({ field: 'total', dir: 'asc' }));
  const phoneRows = () => Array.from(view.container.querySelectorAll<HTMLElement>('[data-testid]'))
    .flatMap(({ dataset }) => /^orders-row-(day-[\d-]+|till|\d+)$/.exec(dataset.testid!)?.[1] ?? []);
  expect(screen.queryByRole('columnheader')).toBeNull();
  expect(phoneRows()).toEqual(['till', '9', '8', '10']);
  view.rerender(table({ field: 'date', dir: 'asc' }));
  expect(phoneRows()).toEqual(['day-2026-11-23', 'till', '8', 'day-2026-11-24', '10', '9']);
  view.rerender(table(DEFAULT_ORDER_SORT));
  expect(phoneRows()).toEqual(newest);
});
