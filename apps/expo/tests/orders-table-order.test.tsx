// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { PortalHost } from '@tallyui/primitives';
import type { StoreOrder } from '@tallyui/core';
import { afterEach, expect, it, vi } from 'vitest';
import { OrderColumnsButton } from '../components/order-columns-settings';
import { OrdersTable } from '../components/orders-table';
import { DEFAULT_ORDER_COLUMNS, DEFAULT_ORDER_COLUMN_ORDER, useOrderColumns, type OrderedColumn } from '../lib/order-columns';
import { setWindowWidth } from './window-width';

const dateFirst: OrderedColumn[] = ['date', 'status', 'number', 'customer', 'billing', 'note', 'cashier', 'payment'];
const labels = ['Date Created', 'Status', 'Order Number', 'Customer', 'Billing Address', 'Customer Note', 'Cashier', 'Payment Method'];
const sale: StoreOrder = { id: 'one', reference: 'one', status: 'completed', placedAt: '2026-11-24T09:00:00Z', currency: 'EUR',
  pricesIncludeTax: false, customer: null, lines: [], fees: [], shipping: [], coupons: [], taxLines: [], discountMinor: 0,
  discountTaxMinor: 0, taxMinor: 0, totalMinor: 0, payments: [], refunds: [] };
afterEach(cleanup);

function table(order?: OrderedColumn[], columns = DEFAULT_ORDER_COLUMNS) {
  return <OrdersTable testID="orders" rows={[{ kind: 'store', key: sale.id, order: sale }]} formatDate={String} onOpen={vi.fn()}
    {...(order && { order })} columns={columns} />;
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
  expect(renderTable(dateFirst)).toEqual({ heads: [...labels, 'Total', ''], cells: [...dateFirst, 'total', undefined] });
});

it('omits a hidden column from the reordered headers and cells', () => {
  expect(renderTable(dateFirst, false)).toEqual({ heads: [...labels.slice(1), 'Total', ''], cells: [...dateFirst.slice(1), 'total', undefined] });
});

it('keeps the default column order without an order prop', () => {
  expect(renderTable().heads).toEqual(['Status', 'Order Number', 'Customer', 'Billing Address', 'Customer Note', 'Date Created', 'Cashier', 'Payment Method', 'Total', '']);
});

it('round-trips the order per store and resets both order and switches', () => {
  const mount = (url: string) => renderHook(() => useOrderColumns(window.sessionStorage, url));
  const first = mount('https://a.test');
  act(() => { first.result.current.saveOrder(dateFirst); first.result.current.save({ ...DEFAULT_ORDER_COLUMNS, date: false }); });
  first.unmount();
  expect(mount('https://b.test').result.current.order).toEqual(DEFAULT_ORDER_COLUMN_ORDER);
  const { result } = mount('https://a.test');
  expect(result.current.order).toEqual(dateFirst);
  expect(result.current.settings.date).toBe(false);
  act(() => result.current.reset());
  expect(result.current.order).toEqual(DEFAULT_ORDER_COLUMN_ORDER);
  expect(result.current.settings).toEqual(DEFAULT_ORDER_COLUMNS);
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
  const order: OrderedColumn[] = ['status', 'number', 'billing', 'note', 'date', 'cashier', 'payment', 'customer'];
  render(<><OrderColumnsButton settings={DEFAULT_ORDER_COLUMNS} order={order} save={vi.fn()} saveOrder={vi.fn()} reset={vi.fn()} /><PortalHost /></>);
  fireEvent.click(screen.getByTestId('orders-settings-button'));
  const sheet = within(await screen.findByTestId('orders-settings-sheet'));
  expect(sheet.getAllByTestId(/^orders-settings-drag-/).map((grip) => grip.dataset.testid)).toEqual(order.map((id) => `orders-settings-drag-${id}`));
  expect(sheet.getAllByTestId(/^orders-settings-column-/).map((node) => node.dataset.testid))
    .toEqual([...order, 'customerBilling'].map((id) => `orders-settings-column-${id}`));
});
