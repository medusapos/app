// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CouponsTable } from '../components/coupons-table';
import { CustomersTable } from '../components/customers-table';
import { OrdersTable } from '../components/orders-table';
import { COUPON_COLUMNS, DEFAULT_COUPON_COLUMNS, type CouponColumn } from '../lib/coupon-columns';
import { CUSTOMER_COLUMNS, DEFAULT_CUSTOMER_COLUMNS, type CustomerColumn } from '../lib/customer-columns';
import { DEFAULT_ORDER_COLUMN_ORDER, DEFAULT_ORDER_COLUMNS, type OrderedColumn } from '../lib/order-columns';
import type { CouponListing } from '../lib/store-coupons';
import type { OrdersRow } from '../lib/store-orders';
import { setWindowWidth } from './window-width';

const orders = ['a', 'b'].map((id): OrdersRow => ({ kind: 'store', key: id, order: { id, reference: id, placedAt: '2026-11-24T11:00:00Z',
  totalMinor: 100, status: 'completed', currency: 'EUR', customer: null, pricesIncludeTax: false, lines: [], fees: [], shipping: [],
  coupons: [], taxLines: [], discountMinor: 0, discountTaxMinor: 0, taxMinor: 0, payments: [], refunds: [] } }));
const customers = ['a', 'b'].map((id) => ({ id, name: id, firstName: id, lastName: id }));
const coupons = ['a', 'b'].map((code): CouponListing => ({ id: code, code, status: 'active', startsAt: null, endsAt: null, usage: null,
  usable: true, type: 'percentage', value: 10, currency: null, label: code }));
const onSortChange = vi.fn();

type Options = { order?: string[]; hidden?: string };
type Shares = Record<string, number>;
type Table = { name: string; ids: string[]; wide: Shares; compact: Shares; draw: (options?: Options) => ReactElement };
const all = <T extends object>(columns: T, hidden?: string) =>
  Object.fromEntries(Object.keys(columns).map((id) => [id, id !== hidden])) as { [K in keyof T]: boolean };
const customerShares = { id: 1, firstName: 1, lastName: 1, email: 2, billing: 2, shipping: 2, createdAt: 1 };
// Every column is on; the shares are written out here so a change to a table shows up in this test.
const tables: Table[] = [
  { name: 'orders', ids: DEFAULT_ORDER_COLUMN_ORDER,
    wide: { status: 1.6, number: 1, customer: 1, billing: 2, shipping: 2, date: 1, dateModified: 1, datePaid: 1, cashier: 1.4,
      register: 1, payment: 1, total: 1 },
    compact: { number: 1.5, customer: 1.2, billing: 1.5, shipping: 1.5, date: 1.5, dateModified: 1.5, datePaid: 1.5, cashier: 1.1,
      register: 1.1, payment: 1.1, total: 1.1 },
    draw: ({ order, hidden } = {}) => <OrdersTable testID="orders" rows={orders} formatDate={String} onOpen={vi.fn()}
      columns={all(DEFAULT_ORDER_COLUMNS, hidden)} order={order as OrderedColumn[]} sort={{ field: 'date', dir: 'desc' }} onSortChange={onSortChange} /> },
  { name: 'customers', ids: CUSTOMER_COLUMNS.map(({ id }) => id), wide: customerShares,
    compact: { id: 1, firstName: 1.5, lastName: 1.5, email: 1.5, billing: 1.4, shipping: 1.4, createdAt: 1.6 },
    draw: ({ order, hidden } = {}) => <CustomersTable customers={customers} onOpen={vi.fn()}
      columns={all(DEFAULT_CUSTOMER_COLUMNS, hidden)} order={order as CustomerColumn[]} /> },
  { name: 'coupons', ids: COUPON_COLUMNS.map(({ id }) => id),
    wide: { code: 2, amount: 1, type: 1, description: 2, usage: 1, expires: 1 }, compact: { code: 5, description: 3 },
    draw: ({ order, hidden } = {}) => <CouponsTable coupons={coupons} onOpen={vi.fn()}
      columns={all(DEFAULT_COUPON_COLUMNS, hidden)} order={order as CouponColumn[]} /> },
];

const heads = () => screen.getAllByRole('columnheader');
/** The heads and then each body row's cells, cut to the table's own columns (Coupons adds its open arrow). */
const lines = (count: number) => [heads(), ...screen.getAllByRole('row').map((row) => within(row).queryAllByRole('cell'))]
  .filter((line) => line.length > 0).map((line) => line.slice(0, count));
const handles = () => screen.queryAllByRole('separator').map((node) => node.dataset.testid!.replace(/^.*-resize-/, ''));
const handle = (table: Table, id: string) => screen.getByTestId(`${table.name}-resize-${id}`);
const column = (table: Table, id: string) => lines(table.ids.length).map((line) => line[table.ids.indexOf(id)]!);
/** Reports 200 px for every head; jsdom lays nothing out. */
const layout = () => act(() => {
  for (const head of heads()) (head as unknown as { __reactLayoutHandler?: (event: unknown) => void })
    .__reactLayoutHandler?.({ nativeEvent: { layout: { width: 200 } } });
});
function press(node: HTMLElement, dx = 0) {
  fireEvent.mouseDown(node, { button: 0, buttons: 1, clientX: 500 });
  if (dx) fireEvent.mouseMove(node, { button: 0, buttons: 1, clientX: 500 + dx });
}
function drag(node: HTMLElement, dx: number) {
  press(node, dx);
  fireEvent.mouseUp(node, { button: 0, clientX: 500 + dx });
  fireEvent.click(node);
}

beforeEach(() => { setWindowWidth(1280); onSortChange.mockClear(); });
afterEach(cleanup);

describe.each(tables)('$name', (table) => {
  it.each(['wide', 'compact'] as const)('K1, K2: %s keeps every share, and only a flexible column before the last has a handle', (size) => {
    setWindowWidth(size === 'wide' ? 1024 : 1023);
    render(table.draw());
    const shares = table[size], flexible = table.ids.filter((id) => id in shares);
    const drawn = lines(table.ids.length);
    expect(drawn).toHaveLength(3);
    for (const line of drawn) {
      expect(line.map((node) => node.style.flexGrow)).toEqual(table.ids.map((id) => `${shares[id] ?? ''}`));
      expect(line.map((node) => node.style.width)).toEqual(table.ids.map(() => ''));
    }
    expect(handles()).toEqual(flexible.slice(0, -1));
    expect(column(table, flexible.at(-1)!).map((node) => node.style.minWidth)).toEqual(['64px', '64px', '64px']);
  });

  it('K3: a drag of 40 px widens the head and every cell, and the last flexible column takes the rest', () => {
    render(table.draw()); layout();
    const flexible = table.ids.filter((id) => id in table.wide);
    drag(handle(table, flexible[1]!), 40);
    expect(column(table, flexible[1]!).map((node) => node.style.width)).toEqual(['240px', '240px', '240px']);
    expect(column(table, flexible[0]!).map((node) => node.style.width)).toEqual(['200px', '200px', '200px']);
    for (const node of column(table, flexible.at(-1)!)) {
      expect(node.style.width).toBe('');
      expect(node.style.flexGrow).toBe(`${table.wide[flexible.at(-1)!]}`);
    }
  });

  it('K4, K7: a drag stops at 64 px and an arrow key moves the edge 16 px', () => {
    render(table.draw()); layout();
    const id = table.ids.find((id) => id in table.wide)!;
    drag(handle(table, id), -180);
    expect(column(table, id).map((node) => node.style.width)).toEqual(['64px', '64px', '64px']);
    fireEvent.keyDown(handle(table, id), { key: 'ArrowRight' });
    expect(column(table, id).map((node) => node.style.width)).toEqual(['80px', '80px', '80px']);
  });

  it('K6: the last flexible column is the last one drawn, after hiding and reordering', () => {
    const flexible = table.ids.filter((id) => id in table.wide), last = flexible.at(-1)!;
    const view = render(table.draw());
    expect(handles()).toEqual(flexible.slice(0, -1));
    view.rerender(table.draw({ hidden: last }));
    expect(handles()).toEqual(flexible.slice(0, -2));
    view.rerender(table.draw({ order: [last, ...table.ids.filter((id) => id !== last)] }));
    expect(handles()).toEqual([last, ...flexible.slice(0, -2)]);
  });

  it('names each handle by its column, apart from the head, and selects no text while dragging', () => {
    render(table.draw()); layout();
    const id = table.ids.find((id) => id in table.wide)!;
    const label = column(table, id)[0]!.getAttribute('aria-label')!;
    expect(label).toBe(column(table, id)[0]!.textContent);
    expect(screen.getByRole('separator', { name: `Resize ${label} column` })).toBe(handle(table, id));
    expect(tableClass()).not.toContain('web:select-none');
    press(handle(table, id), 10);
    expect(tableClass()).toContain('web:select-none');
    fireEvent.mouseUp(handle(table, id), { button: 0 });
    expect(tableClass()).not.toContain('web:select-none');
  });

  it('K9: a phone has no handles', () => {
    setWindowWidth(390);
    render(table.draw());
    expect(handles()).toEqual([]);
  });
});

type Fiber = { memoizedProps?: { role?: string; className?: string }; child: Fiber | null; sibling: Fiber | null };
/** The table's class names, from React's current tree: they don't reach the DOM here, and a node's own fiber can be a render old. */
function tableClass(): string {
  const container = document.body.firstElementChild as unknown as Record<string, { stateNode: { current: Fiber } }>;
  const key = Object.keys(container).find((name) => name.startsWith('__reactContainer$'))!;
  const find = (fiber: Fiber | null): string | undefined => fiber
    ? (fiber.memoizedProps?.role === 'table' && fiber.memoizedProps.className) || find(fiber.child) || find(fiber.sibling) : undefined;
  return find(container[key]!.stateNode.current)!;
}

it('K5: pressing or dragging a handle never sorts Orders; its label does', () => {
  const [table] = tables as [Table];
  render(table.draw()); layout();
  drag(handle(table, 'customer'), 0);
  drag(handle(table, 'customer'), 40);
  expect(column(table, 'customer')[0]!.style.width).toBe('240px');
  expect(onSortChange).not.toHaveBeenCalled();
  fireEvent.click(within(column(table, 'customer')[0]!).getByText('Customer'));
  expect(onSortChange).toHaveBeenCalledExactlyOnceWith({ field: 'customer', dir: 'asc' });
});

it('K5: pressing or dragging a handle never sorts Customers; its label does', () => {
  const table = tables[1]!;
  render(table.draw()); layout();
  const sorts = () => heads().map((head) => head.getAttribute('aria-sort'));
  const before = sorts();
  expect(before).toContain('ascending');
  drag(handle(table, 'firstName'), 0);
  drag(handle(table, 'firstName'), 40);
  expect(column(table, 'firstName')[0]!.style.width).toBe('240px');
  expect(sorts()).toEqual(before);
  fireEvent.click(within(column(table, 'firstName')[0]!).getByText('First name'));
  expect(column(table, 'firstName')[0]!.getAttribute('aria-sort')).toBe('ascending');
  expect(sorts()).not.toEqual(before);
});

it.each([1024, 1023])('K8: the Orders loading rows follow the heads at %i px, before and after a drag', (width) => {
  setWindowWidth(width);
  render(<OrdersTable testID="orders" rows={[]} loadingLabel="Loading" formatDate={String} onOpen={vi.fn()} />);
  const sizes = () => lines(20).map((line) => line.map(({ style }) => [style.flexGrow, style.width, style.minWidth]));
  const same = () => {
    const [head, ...rows] = sizes();
    expect(rows).toHaveLength(5);
    for (const row of rows) expect(row).toEqual(head);
  };
  same(); layout();
  drag(screen.getByTestId('orders-resize-customer'), 40);
  expect(sizes()[0]).toContainEqual(['0', '240px', '64px']);
  same();
});

it("keeps the attention table's handles apart from the Orders table's", () => {
  render(<OrdersTable testID="orders-attention" rows={orders} onRetry={vi.fn()} formatDate={String} onOpen={vi.fn()} />);
  expect(screen.getByTestId('orders-attention-resize-customer')).toBeTruthy();
  expect(screen.queryByTestId('orders-resize-customer')).toBeNull();
});
