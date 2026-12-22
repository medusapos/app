// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { PortalHost } from '@tallyui/primitives';
import type { StoreOrder } from '@tallyui/core';
import { afterEach, expect, it, vi } from 'vitest';
import { OrderColumnsButton } from '../components/order-columns-settings';
import { OrdersTable } from '../components/orders-table';
import { DEFAULT_ORDER_COLUMNS, DEFAULT_ORDER_COLUMN_ORDER, useOrderColumns, type OrderedColumn } from '../lib/order-columns';
import { setWindowWidth } from './window-width';

const dateFirst: OrderedColumn[] = ['date', 'createdVia', 'status', 'number', 'customer', 'billing', 'note', 'cashier', 'payment'];
const labels = ['Date Created', '', 'Status', 'Order Number', 'Customer', 'Billing Address', '', 'Cashier', 'Payment Method'];
const sale: StoreOrder = { id: 'one', reference: 'one', status: 'completed', placedAt: '2026-11-24T09:00:00Z', currency: 'EUR',
  pricesIncludeTax: false, customer: null, lines: [], fees: [], shipping: [], coupons: [], taxLines: [], discountMinor: 0,
  discountTaxMinor: 0, taxMinor: 0, totalMinor: 0, payments: [], refunds: [] };
afterEach(cleanup);

type Fiber = { type: unknown; memoizedProps?: { className?: string }; return: Fiber | null; alternate: Fiber | null };
function classes(node: Element): string[] {
  const keys = Object.keys(node);
  const host = (node as unknown as Record<string, Fiber>)[keys.find((name) => name.startsWith('__reactFiber$'))!];
  const props = (node as unknown as Record<string, unknown>)[keys.find((name) => name.startsWith('__reactProps$'))!];
  let fiber = (host.alternate && host.alternate.memoizedProps === props ? host.alternate : host).return;
  while (fiber && typeof fiber.type !== 'string' && !fiber.memoizedProps?.className) fiber = fiber.return;
  return fiber && typeof fiber.type !== 'string' ? fiber.memoizedProps!.className!.split(/\s+/) : [];
}

function table(order?: OrderedColumn[], columns = DEFAULT_ORDER_COLUMNS, onOpenStore = vi.fn()) {
  return <OrdersTable testID="orders" rows={[{ kind: 'store', key: sale.id, order: sale }]} formatDate={String} onOpen={vi.fn()}
    {...(order && { order })} columns={columns} onOpenStore={onOpenStore} />;
}

function renderTable(order?: OrderedColumn[], date = true) {
  setWindowWidth(1280, 800);
  render(table(order, { ...DEFAULT_ORDER_COLUMNS, date }));
  return {
    heads: screen.getAllByRole('columnheader').map((head) => head.textContent),
    cells: within(screen.getByTestId('orders-row-one')).getAllByRole('cell').map((cell) => cell.dataset.testid?.replace('orders-row-one-', '')),
  };
}

it('renders reordered column headers and cells with Total and the chevron last', () => {
  expect(renderTable([...dateFirst, 'total', 'actions'])).toEqual({ heads: [...labels, 'Total', ''], cells: [...dateFirst, 'total', 'actions'] });
});

it('omits a hidden column from the reordered headers and cells', () => {
  expect(renderTable([...dateFirst, 'total', 'actions'], false)).toEqual({ heads: [...labels.slice(1), 'Total', ''], cells: [...dateFirst.slice(1), 'total', 'actions'] });
});

it('keeps the default column order without an order prop', () => {
  const { heads, cells } = renderTable();
  expect(cells.slice(-3)).toEqual(['payment', 'total', 'actions']);
  expect(heads).toEqual(['Status', 'Order Number', 'Customer', 'Billing Address', '', 'Date Created', '', 'Cashier', 'Payment Method', 'Total', '']);
});

it('omits the Actions head and arrow when off and still opens the order from the row', () => {
  setWindowWidth(1280, 800);
  const onOpenStore = vi.fn();
  render(table(undefined, { ...DEFAULT_ORDER_COLUMNS, actions: false }, onOpenStore));
  expect(screen.queryByRole('columnheader', { name: 'Actions' })).toBeNull();
  expect(screen.queryByTestId('orders-row-one-actions')).toBeNull();
  expect(screen.queryByText('›')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Open order #one' }));
  expect(onOpenStore).toHaveBeenCalledExactlyOnceWith(sale);
});

it('puts the Total head and cell first when saved there', () => {
  const url = 'https://total-first.test';
  const order = ['total', ...DEFAULT_ORDER_COLUMN_ORDER.filter((id) => id !== 'total')];
  window.sessionStorage.setItem(`medusapos.order-column-order.${url}`, JSON.stringify(order));
  const { result } = renderHook(() => useOrderColumns(window.sessionStorage, url));
  const { heads, cells } = renderTable(result.current.order);
  expect(heads[0]).toBe('Total');
  expect(cells[0]).toBe('total');
});

it('puts Actions first when saved there and leaves Total last', () => {
  const url = 'https://actions-first.test';
  const order = ['actions', ...DEFAULT_ORDER_COLUMN_ORDER.filter((id) => id !== 'actions')];
  window.sessionStorage.setItem(`medusapos.order-column-order.${url}`, JSON.stringify(order));
  const { result } = renderHook(() => useOrderColumns(window.sessionStorage, url));
  const { heads, cells } = renderTable(result.current.order);
  expect(screen.getAllByRole('columnheader')[0]).toBe(screen.getByRole('columnheader', { name: 'Actions' }));
  expect(heads[0]).toBe('');
  expect(cells[0]).toBe('actions');
  expect(screen.getByTestId('orders-row-one-actions').textContent).toBe('›');
  expect(heads.at(-1)).toBe('Total');
  expect(cells.at(-1)).toBe('total');
});

it('shows the total, refund and payment method in that order under Total', () => {
  setWindowWidth(1280, 800);
  const refunded: StoreOrder = { ...sale, totalMinor: 1000,
    lines: [{ id: 'line', name: 'Shirt', quantity: 1, subtotalMinor: 1000, subtotalTaxMinor: 0,
      soldTotalMinor: 1000, soldTaxMinor: 0, totalMinor: 1000, taxMinor: 0 }],
    payments: [{ id: 'p1', method: 'card', title: 'Card reader', amountMinor: 1000 }], refunds: [{ id: 'r1', amountMinor: 350 }] };
  render(<OrdersTable testID="orders" rows={[{ kind: 'store', key: refunded.id, order: refunded }]} formatDate={String}
    onOpen={vi.fn()} columns={{ ...DEFAULT_ORDER_COLUMNS, totalPayment: true }} />);
  const total = screen.getByTestId('orders-row-one-total');
  expect(Array.from(total.children, (line) => line.textContent)).toEqual(['€10.00', '−€3.50', 'Card reader']);
});

it('omits the payment line under Total when the payment cell shows a dash', () => {
  setWindowWidth(1280, 800);
  render(table(undefined, { ...DEFAULT_ORDER_COLUMNS, totalPayment: true }));
  expect(screen.getByTestId('orders-row-one-payment').textContent).toBe('—');
  expect(screen.queryByTestId('orders-row-one-total-payment')).toBeNull();
});

it('with Receipt on in the default order, Total comes before Receipt as in v2', () => {
  setWindowWidth(1280, 800);
  render(table(undefined, { ...DEFAULT_ORDER_COLUMNS, receipt: true }));
  expect(screen.getAllByRole('columnheader').map((head) => head.textContent)).toEqual([
    'Status', 'Order Number', 'Customer', 'Billing Address', '', 'Date Created', '', 'Cashier', 'Payment Method', 'Total', '', '',
  ]);
  expect(within(screen.getByTestId('orders-row-one')).getAllByRole('cell').map((cell) => cell.dataset.testid?.replace('orders-row-one-', '')))
    .toEqual(['status', 'number', 'customer', 'billing', 'note', 'date', 'createdVia', 'cashier', 'payment', 'total', 'receipt', 'actions']);
});

it('a Receipt dragged away from last stays where it was put, and Total stays before the chevron', () => {
  setWindowWidth(1280, 800);
  render(table(['receipt', ...dateFirst, 'total', 'actions'], { ...DEFAULT_ORDER_COLUMNS, receipt: true }));
  expect(screen.getAllByRole('columnheader').map((head) => head.textContent)).toEqual(['', ...labels, 'Total', '']);
  expect(within(screen.getByTestId('orders-row-one')).getAllByRole('cell').map((cell) => cell.dataset.testid?.replace('orders-row-one-', '')))
    .toEqual(['receipt', ...dateFirst, 'total', 'actions']);
});

it('round-trips the order per store and resets both order and switches', () => {
  const order: OrderedColumn[] = ['receipt', 'date', 'dateModified', 'datePaid', 'createdVia', 'status', 'number', 'customer', 'billing', 'note', 'cashier', 'register', 'payment', 'total', 'shipping', 'actions'];
  const mount = (url: string) => renderHook(() => useOrderColumns(window.sessionStorage, url));
  const first = mount('https://a.test');
  act(() => { first.result.current.saveOrder(order); first.result.current.save({ ...DEFAULT_ORDER_COLUMNS, date: false }); });
  first.unmount();
  expect(mount('https://b.test').result.current.order).toEqual(DEFAULT_ORDER_COLUMN_ORDER);
  const { result } = mount('https://a.test');
  expect(result.current.order).toEqual(order);
  expect(result.current.settings.date).toBe(false);
  act(() => result.current.reset());
  expect(result.current.order).toEqual(DEFAULT_ORDER_COLUMN_ORDER);
  expect(result.current.settings).toEqual(DEFAULT_ORDER_COLUMNS);
});

it('Receipt is a column, off by default and just before Actions in the default order', async () => {
  expect(DEFAULT_ORDER_COLUMNS.receipt).toBe(false);
  expect(DEFAULT_ORDER_COLUMN_ORDER.slice(-2)).toEqual(['receipt', 'actions']);
  render(<><OrderColumnsButton settings={DEFAULT_ORDER_COLUMNS} order={DEFAULT_ORDER_COLUMN_ORDER} save={vi.fn()} saveOrder={vi.fn()} reset={vi.fn()} /><PortalHost /></>);
  fireEvent.click(screen.getByTestId('orders-settings-button'));
  const sheet = within(await screen.findByTestId('orders-settings-sheet'));
  expect(sheet.getByRole('switch', { name: 'Receipt', checked: false })).toBe(sheet.getByTestId('orders-settings-column-receipt'));
});

it('a column choice and order saved before Receipt existed keep saved choices with Receipt off and Actions on and last', () => {
  const url = 'https://old.test';
  const saved = { status: true, number: false, customer: true, customerBilling: true, billing: false, note: true, date: true, cashier: false, payment: true };
  window.sessionStorage.setItem(`medusapos.order-columns.${url}`, JSON.stringify(saved));
  window.sessionStorage.setItem(`medusapos.order-column-order.${url}`, JSON.stringify(['date', 'status', 'number', 'customer', 'billing', 'note', 'cashier', 'payment']));
  const { result } = renderHook(() => useOrderColumns(window.sessionStorage, url));
  expect(result.current.settings).toEqual({ ...saved, customerShipping: false, shipping: false, dateModified: false, datePaid: false, createdVia: true, register: false, total: true, receipt: false, actions: true, totalPayment: false });
  expect(result.current.order).toEqual(['date', 'status', 'number', 'customer', 'shipping', 'billing', 'note', 'dateModified', 'datePaid', 'createdVia', 'cashier', 'register', 'payment', 'total', 'receipt', 'actions']);
});

it('inserts Total before Receipt and enables it for a saved Date-first order without Total', () => {
  const url = 'https://before-total.test';
  const saved = ['date', 'status', 'number', 'customer', 'billing', 'shipping', 'note', 'dateModified', 'datePaid', 'createdVia', 'cashier', 'register', 'payment', 'receipt', 'actions'];
  window.sessionStorage.setItem(`medusapos.order-column-order.${url}`, JSON.stringify(saved));
  window.sessionStorage.setItem(`medusapos.order-columns.${url}`, JSON.stringify({ receipt: true, totalPayment: true }));
  const { result } = renderHook(() => useOrderColumns(window.sessionStorage, url));
  expect(result.current.order).toEqual(['date', 'status', 'number', 'customer', 'billing', 'shipping', 'note', 'dateModified', 'datePaid', 'createdVia', 'cashier', 'register', 'payment', 'total', 'receipt', 'actions']);
  expect(result.current.settings).toMatchObject({ total: true, receipt: true, totalPayment: true });
});

it('inserts Date Modified, Date paid and Created Via after Date Created in an order saved before Created Via existed', () => {
  const url = 'https://before-created-via.test';
  const saved = ['number', 'status', 'customer', 'billing', 'shipping', 'note', 'date', 'cashier', 'register', 'payment', 'receipt'];
  window.sessionStorage.setItem(`medusapos.order-column-order.${url}`, JSON.stringify(saved));
  const { result } = renderHook(() => useOrderColumns(window.sessionStorage, url));
  expect(result.current.order).toEqual(['number', 'status', 'customer', 'billing', 'shipping', 'note', 'date', 'dateModified', 'datePaid', 'createdVia', 'cashier', 'register', 'payment', 'total', 'receipt', 'actions']);
});

it('gives Actions a drag handle and saves its switch without changing other choices', async () => {
  const url = 'https://actions-switch.test';
  const key = `medusapos.order-columns.${url}`;
  const settings = { ...DEFAULT_ORDER_COLUMNS, cashier: false, receipt: true };
  window.sessionStorage.setItem(key, JSON.stringify(settings));
  const { result } = renderHook(() => useOrderColumns(window.sessionStorage, url, 'admin@store.test'));
  render(<><OrderColumnsButton {...result.current} /><PortalHost /></>);
  fireEvent.click(screen.getByTestId('orders-settings-button'));
  const sheet = within(await screen.findByTestId('orders-settings-sheet'));
  expect(sheet.getByTestId('orders-settings-drag-actions')).toBeTruthy();
  const toggle = sheet.getByRole('switch', { name: 'Actions', checked: true });
  expect(toggle).toBe(sheet.getByTestId('orders-settings-column-actions'));
  fireEvent.click(toggle);
  expect(JSON.parse(window.sessionStorage.getItem(key + '|admin@store.test')!)).toEqual({ ...settings, actions: false });
});

it('restores the Customer Note head after its switch is turned off', () => {
  function Orders() {
    const columns = useOrderColumns(window.sessionStorage, 'https://restore.test');
    return <><OrderColumnsButton {...columns} />{table(columns.order, columns.settings)}<PortalHost /></>;
  }
  setWindowWidth(1280, 800);
  render(<Orders />);
  fireEvent.click(screen.getByTestId('orders-settings-button'));
  fireEvent.click(screen.getByTestId('orders-settings-column-note'));
  fireEvent.click(screen.getByTestId('orders-settings-close'));
  expect(screen.queryByRole('columnheader', { name: 'Customer Note' })).toBeNull();
  fireEvent.click(screen.getByTestId('orders-settings-button'));
  fireEvent.click(screen.getByTestId('orders-settings-restore'));
  fireEvent.click(screen.getByTestId('orders-settings-close'));
  expect(screen.getByRole('columnheader', { name: 'Customer Note' })).toBeTruthy();
});

it('draws one grip per ordered column and keeps the Customer billing switch with its parent', async () => {
  const order: OrderedColumn[] = ['status', 'number', 'billing', 'note', 'date', 'cashier', 'payment', 'customer', 'total'];
  render(<><OrderColumnsButton settings={DEFAULT_ORDER_COLUMNS} order={order} save={vi.fn()} saveOrder={vi.fn()} reset={vi.fn()} /><PortalHost /></>);
  fireEvent.click(screen.getByTestId('orders-settings-button'));
  const sheet = within(await screen.findByTestId('orders-settings-sheet'));
  expect(sheet.getByRole('heading', { name: 'Columns' })).toBeTruthy();
  const track = classes(sheet.getByTestId('orders-settings-column-customer'));
  expect(track).toEqual(expect.arrayContaining(['h-5', 'w-9']));
  expect(track).not.toContain('w-11');
  expect(classes(sheet.getByTestId('orders-settings-column-customerBilling').parentElement!)).toContain('pl-[46px]');
  expect(sheet.getAllByTestId(/^orders-settings-drag-/).map((grip) => grip.dataset.testid)).toEqual(order.map((id) => `orders-settings-drag-${id}`));
  expect(sheet.getAllByTestId(/^orders-settings-column-/).map((node) => node.dataset.testid))
    .toEqual([...order.slice(0, -1), 'customerBilling', 'customerShipping', 'total', 'totalPayment'].map((id) => `orders-settings-column-${id}`));
});
