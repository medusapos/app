// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { StoreOrder } from '@tallyui/core';
import type { PosOrder } from '@tallyui/pos';
import { PortalHost } from '@tallyui/primitives';
import { Text } from 'react-native';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OrdersTable } from '../components/orders-table';
import { DEFAULT_ORDER_COLUMNS } from '../lib/order-columns';
import { setWindowWidth } from './window-width';

const sale: StoreOrder = { id: 'one', reference: 'one', status: 'completed', placedAt: '2026-11-24T09:00:00Z', currency: 'EUR',
  pricesIncludeTax: false, customer: { id: 'cus_1', name: 'Ada Lovelace' }, lines: [], fees: [], shipping: [], coupons: [],
  taxLines: [], discountMinor: 0, discountTaxMinor: 0, taxMinor: 0, totalMinor: 0, payments: [], refunds: [] };
const guest: StoreOrder = { ...sale, id: 'two', reference: 'two', customer: null };
const local: PosOrder = { id: 'local', createdAt: sale.placedAt, updatedAt: sale.placedAt, currency: 'EUR', pricesIncludeTax: false,
  lines: [], payments: [], customer: null, subtotalMinor: 0, discountMinor: 0, taxMinor: 0, totalMinor: 0,
  taxRounding: { granularity: 'per_order', mode: 'half_away_from_zero' }, syncStatus: 'pending', commandId: 'cmd' };
const receiptTable = { testID: 'orders', formatDate: String, columns: { ...DEFAULT_ORDER_COLUMNS, receipt: true },
  rows: [{ kind: 'local' as const, key: local.id, order: local }, { kind: 'store' as const, key: sale.id, order: sale }] };

beforeEach(() => setWindowWidth(1024, 768));
afterEach(cleanup);

type Fiber = { type: unknown; memoizedProps?: { className?: string }; return: Fiber | null };
function classes(node: Element) {
  const key = Object.keys(node).find((name) => name.startsWith('__reactFiber$'))!;
  const host = (node as unknown as Record<string, Fiber>)[key];
  for (let fiber = host.return; fiber && typeof fiber.type !== 'string'; fiber = fiber.return) {
    if (fiber.memoizedProps?.className) return fiber.memoizedProps.className.split(/\s+/);
  }
  return [];
}

function renderTable(onFilterCustomer?: (id: string) => void, onOpenStore = vi.fn(), onFilterStatus?: (status: string) => void) {
  return render(<OrdersTable testID="orders" rows={[sale, guest].map(order => ({ kind: 'store', key: order.id, order }))}
    notes={new Map([['one', 'Ring the bell'], ['two', null]])}
    formatDate={String} onOpen={vi.fn()} onOpenStore={onOpenStore} onFilterCustomer={onFilterCustomer} onFilterStatus={onFilterStatus} />);
}

it('pins the wide heading row to the top without making the card a scroll container', () => {
  render(<OrdersTable {...receiptTable} stickyHeader onOpen={vi.fn()} />);
  const row = screen.getByRole('columnheader', { name: 'Total' }).closest('[role="row"]')!;
  const style = getComputedStyle(row);
  expect(style.position).toBe('sticky');
  expect(style.top).toBe('0px');
  const card = screen.getByTestId('orders-card');
  expect(classes(card)).not.toContain('overflow-hidden');
  expect(getComputedStyle(card).overflowY).toBe('clip');
});

it('leaves the wide heading row unpinned by default', () => {
  renderTable();
  const row = screen.getByRole('columnheader', { name: 'Total' }).closest('[role="row"]')!;
  expect(getComputedStyle(row).position).not.toBe('sticky');
});

it('omits the heading row on phones even with stickyHeader', () => {
  setWindowWidth(390, 844);
  render(<OrdersTable {...receiptTable} stickyHeader onOpen={vi.fn()} />);
  expect(screen.queryAllByRole('columnheader')).toHaveLength(0);
});

it('gives a phone order button press feedback and a 56 pt floor inside the row divider', () => {
  setWindowWidth(390, 844);
  renderTable();
  const row = screen.getByTestId('orders-row-one');
  const button = within(row).getByRole('button', { name: 'Open order #one' });
  expect(classes(button)).toEqual(expect.arrayContaining(['active:bg-accent', 'min-h-14', 'border-b-0']));
  expect(classes(button)).toEqual(expect.arrayContaining(['px-3', 'py-2']));
  const amount = within(button).getByTestId('orders-row-one-total').parentElement!;
  expect(amount.parentElement).toBe(button);
  expect(amount.nextElementSibling?.querySelector('svg')).toBeTruthy();
  expect(classes(row)).toEqual(expect.arrayContaining(['border-b']));
});

it('gives a wide order button press and hover feedback', () => {
  renderTable();
  const button = screen.getByRole('button', { name: 'Open order #one' });
  expect(classes(button)).toEqual(expect.arrayContaining(['active:bg-accent', 'web:hover:bg-accent']));
});

describe('wide orders with a fine pointer', () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(pointer: fine)' || query === '(hover: hover)',
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    }));
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('makes the customer note a button the keyboard reaches, without opening the order', () => {
    const onOpenStore = vi.fn();
    renderTable(undefined, onOpenStore);
    render(<PortalHost />);
    const icon = screen.getByRole('button', { name: 'Customer note' });
    expect(icon).toBe(screen.getByTestId('orders-row-one-note-icon'));
    expect(icon.tabIndex).toBe(0);
    fireEvent.click(icon);
    expect(screen.getByTestId('orders-row-one-note-text').textContent).toBe('Ring the bell');
    expect(onOpenStore).not.toHaveBeenCalled();
  });

  it('makes Receipt a tabbable button when the chevron opens the order', () => {
    render(<OrdersTable {...receiptTable} onOpen={vi.fn()} onReceipt={vi.fn()} />);
    const receipt = screen.getByRole('button', { name: 'Print receipt for order local' });
    expect(receipt).toBe(screen.getByTestId('orders-row-local-receipt-button'));
    expect(receipt.getAttribute('tabindex')).toBe('0');
  });

  it('opens only from the chevron when Actions is shown', () => {
    const onOpenStore = vi.fn();
    renderTable(undefined, onOpenStore);
    const row = screen.getByTestId('orders-row-one');
    fireEvent.click(row);
    fireEvent.click(within(row).getByTestId('orders-row-one-number'));
    expect(onOpenStore).not.toHaveBeenCalled();
    const open = screen.getByTestId('orders-row-one-open');
    expect(screen.getByRole('button', { name: 'Open order #one' })).toBe(open);
    fireEvent.click(open);
    expect(onOpenStore).toHaveBeenCalledWith(sale);
  });

  it('gives each filter chip a focusable button that filters once without opening the order', () => {
    const onOpenStore = vi.fn(), onFilterStatus = vi.fn(), onFilterCustomer = vi.fn(), onFilterRegister = vi.fn();
    render(<OrdersTable testID="orders" rows={[{ kind: 'store', key: sale.id, order: sale }]}
      columns={{ ...DEFAULT_ORDER_COLUMNS, register: true }} registers={new Map([[sale.id, 'dev-1']])} registerLabel={() => 'Till 1'}
      formatDate={String} onOpen={vi.fn()} onOpenStore={onOpenStore} onFilterStatus={onFilterStatus}
      onFilterCustomer={onFilterCustomer} onFilterRegister={onFilterRegister} />);
    const row = within(screen.getByTestId('orders-row-one'));
    for (const [label, filter, value] of [
      ['Completed', onFilterStatus, 'completed'],
      ['Ada Lovelace', onFilterCustomer, 'cus_1'],
      ['Till 1', onFilterRegister, 'dev-1'],
    ] as const) {
      const chip = row.getByRole('button', { name: `Filter orders by ${label}` });
      expect(chip.tabIndex).toBe(0);
      act(() => chip.focus());
      expect(document.activeElement).toBe(chip);
      fireEvent.click(chip);
      expect(filter).toHaveBeenCalledExactlyOnceWith(value);
    }
    expect(onOpenStore).not.toHaveBeenCalled();
  });

  it('still opens the focused row on Enter, as v2 does', () => {
    const onOpenStore = vi.fn();
    renderTable(undefined, onOpenStore);
    const focusable = screen.getByTestId('orders-row-one').querySelector('[data-order-row]')!;
    fireEvent.focus(focusable);
    fireEvent.keyDown(focusable, { key: 'Enter' });
    expect(onOpenStore).toHaveBeenCalledWith(sale);
  });

  it('opens from the row when Actions is hidden', () => {
    const onOpenStore = vi.fn();
    render(<OrdersTable {...receiptTable} columns={{ ...DEFAULT_ORDER_COLUMNS, actions: false }}
      onOpen={vi.fn()} onOpenStore={onOpenStore} />);
    expect(screen.queryByTestId('orders-row-one-open')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Open order #one' }));
    expect(onOpenStore).toHaveBeenCalledWith(sale);
  });
});

it('opens from the wide row with Actions shown on a coarse pointer', () => {
  const onOpenStore = vi.fn();
  renderTable(undefined, onOpenStore);
  expect(screen.queryByTestId('orders-row-one-open')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Open order #one' }));
  expect(onOpenStore).toHaveBeenCalledWith(sale);
});

it('shows a red refund sum under Total for partial and multiple refunds, and no line without refunds', () => {
  const partial = { ...local, id: 'partial', totalMinor: 1000 };
  const twice = { ...local, id: 'twice', totalMinor: 1000 };
  const refund = { id: 'r1', amountMinor: 350 };
  render(<OrdersTable testID="orders" rows={[
    { kind: 'local', key: partial.id, order: partial, storeId: 's1', refunds: [refund] },
    { kind: 'local', key: twice.id, order: twice, storeId: 's2', refunds: [refund, { id: 'r2', amountMinor: 200 }] },
    { kind: 'local', key: local.id, order: local, storeId: 's3', refunds: [] },
    { kind: 'store', key: guest.id, order: { ...guest, refunds: [refund] } },
  ]} formatDate={String} onOpen={vi.fn()} />);
  for (const [id, expected] of [['partial', '−€3.50'], ['twice', '−€5.50']]) {
    const refunded = within(screen.getByTestId(`orders-row-${id}-total`)).getByTestId(`orders-row-${id}-refunded`);
    expect(refunded.textContent).toBe(expected);
    expect(classes(refunded)).toContain('text-destructive-text');
  }
  expect(screen.queryByTestId(`orders-row-${local.id}-refunded`)).toBeNull();
  expect(screen.queryByTestId(`orders-row-${guest.id}-refunded`)).toBeNull();
});

it('centres the chosen order on ArrowDown but does not scroll on a row click', () => {
  const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
  const scrollIntoView = vi.fn();
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoView });
  try {
    renderTable();
    const first = screen.getByRole('button', { name: 'Open order #one' });
    const second = screen.getByRole('button', { name: 'Open order #two' });
    fireEvent.focus(first);
    fireEvent.keyDown(first, { key: 'ArrowDown' });
    expect(scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: 'center', behavior: 'auto' });
    expect(scrollIntoView.mock.contexts[0]).toBe(second);
    scrollIntoView.mockClear();
    fireEvent.click(first);
    expect(scrollIntoView).not.toHaveBeenCalled();
  } finally {
    if (original) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', original);
    else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
  }
});

for (const phone of [false, true]) it.each([
  { moves: ['ArrowDown'], expected: sale },
  { moves: ['ArrowDown', 'ArrowDown'], expected: guest },
  { moves: ['ArrowDown', 'ArrowUp'], expected: sale },
])(`opens the day-grouped row after $moves and Enter${phone ? ' on a phone' : ''}`, ({ moves, expected }) => {
  if (phone) setWindowWidth(390, 844);
  const older = { ...sale, id: 'older', reference: 'older', placedAt: '2026-11-23T09:00:00Z' };
  const onOpenStore = vi.fn();
  const table = render(<OrdersTable testID="orders" days rows={[older, sale, guest].map(order => ({ kind: 'store', key: order.id, order }))}
    formatDate={String} onOpen={vi.fn()} onOpenStore={onOpenStore} />);
  const body = phone ? screen.getByTestId('orders') : screen.getAllByRole('rowgroup')[1]!;
  expect(body.tabIndex).toBe(0);
  body.focus();
  expect(document.activeElement).toBe(body);
  for (const key of moves) fireEvent.keyDown(body, { key });
  for (const order of [sale, guest, older]) {
    const row = within(body).getByRole('button', { name: `Open order #${order.reference}` });
    expect(row.getAttribute('tabindex')).toBe(order === expected ? '0' : '-1');
    if (order === expected) expect(document.activeElement).toBe(row);
    // The keyboard's focus ring sits on the focused row (after one move: jsdom drops it on a second focus move,
    // which a real browser keeps; capture row 10.0k shows it after ArrowDown twice).
    if (order === expected && moves.length === 1) expect(classes(row)).toContain('web:outline-primary');
  }
  fireEvent.keyDown(body, { key: 'Enter' });
  expect(onOpenStore).toHaveBeenCalledExactlyOnceWith(expected);
  if (phone) {
    table.unmount();
    setWindowWidth(1024, 768);
  }
});

it("with Receipt on, a till sale's row has a printer button and a store order's cell is empty", () => {
  render(<OrdersTable {...receiptTable} onOpen={vi.fn()} onReceipt={vi.fn()} />);
  expect(screen.getByRole('columnheader', { name: 'Receipt' }).textContent).toBe('');
  const button = within(screen.getByTestId('orders-row-local-receipt')).getByTestId('orders-row-local-receipt-button');
  expect(button.getAttribute('aria-label')).toBe('Print receipt for order local');
  expect(screen.getByTestId('orders-row-one-receipt').childNodes).toHaveLength(0);
});

it('hovering the printer button shows Receipt after 150 ms', () => {
  vi.useFakeTimers();
  try {
    render(<OrdersTable {...receiptTable} onOpen={vi.fn()} onReceipt={vi.fn()} />);
    render(<PortalHost />);
    fireEvent.pointerEnter(screen.getByTestId('orders-row-local-receipt-button'), { pointerType: 'mouse' });
    act(() => { vi.advanceTimersByTime(149); });
    expect(screen.queryByRole('tooltip')).toBeNull();
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.getByRole('tooltip').textContent).toBe('Receipt');
  } finally {
    vi.useRealTimers();
  }
});

it('pressing the printer button reprints that sale and does not open the row or tooltip', () => {
  const onOpen = vi.fn(), onReceipt = vi.fn();
  render(<OrdersTable {...receiptTable} onOpen={onOpen} onReceipt={onReceipt} />);
  render(<PortalHost />);
  const receipt = screen.getByTestId('orders-row-local-receipt-button');
  expect(receipt.closest('button')).toBe(screen.getByRole('button', { name: 'Open order local' }));
  expect(receipt.getAttribute('role')).not.toBe('button');
  expect(receipt.tabIndex).toBe(-1);
  fireEvent.click(receipt);
  expect(onReceipt).toHaveBeenCalledExactlyOnceWith(local.id);
  expect(onOpen).not.toHaveBeenCalled();
  expect(screen.queryByRole('tooltip')).toBeNull();
});

it('with Receipt off there is no Receipt head and no printer button', () => {
  render(<OrdersTable {...receiptTable} columns={DEFAULT_ORDER_COLUMNS} onOpen={vi.fn()} onReceipt={vi.fn()} />);
  expect(screen.queryByRole('columnheader', { name: 'Receipt' })).toBeNull();
  expect(screen.queryAllByTestId(/-receipt(-button)?$/)).toHaveLength(0);
});

it('a phone row has no printer button even with Receipt on', () => {
  setWindowWidth(390, 844);
  const table = render(<OrdersTable {...receiptTable} onOpen={vi.fn()} onReceipt={vi.fn()} />);
  expect(screen.getByTestId('orders-row-local')).toBeTruthy();
  expect(screen.queryAllByTestId(/-receipt(-button)?$/)).toHaveLength(0);
  table.unmount();
  setWindowWidth(1024, 768);
});

it('pressing the status badge filters instead of opening the order', () => {
  const onFilterStatus = vi.fn(), onOpenStore = vi.fn();
  renderTable(undefined, onOpenStore, onFilterStatus);
  const chip = screen.getByTestId('orders-row-one-status-chip');
  expect(chip.getAttribute('aria-label')).toBe('Filter orders by Completed');
  expect(chip.getAttribute('role')).not.toBe('button');
  expect(chip.closest('button')).toBe(screen.getByRole('button', { name: 'Open order #one' }));
  fireEvent.click(chip);
  expect(onFilterStatus).toHaveBeenCalledTimes(1);
  expect(onFilterStatus).toHaveBeenCalledWith('completed');
  expect(onOpenStore).not.toHaveBeenCalled();
});

it('pressing the row opens the order without filtering by status', () => {
  const onFilterStatus = vi.fn(), onOpenStore = vi.fn();
  renderTable(undefined, onOpenStore, onFilterStatus);
  fireEvent.click(screen.getByRole('button', { name: 'Open order #one' }));
  expect(onOpenStore).toHaveBeenCalledWith(sale);
  expect(onFilterStatus).not.toHaveBeenCalled();
});

it('pressing the On hold badge filters by requires_action without opening the order', () => {
  const onFilterStatus = vi.fn(), onOpenStore = vi.fn();
  render(<OrdersTable testID="orders" rows={[{ kind: 'store', key: sale.id, order: { ...sale, status: 'requires_action' } }]}
    formatDate={String} onOpen={vi.fn()} onOpenStore={onOpenStore} onFilterStatus={onFilterStatus} />);
  const chip = screen.getByTestId('orders-row-one-status-chip');
  expect(chip.getAttribute('aria-label')).toBe('Filter orders by On hold');
  fireEvent.click(chip);
  expect(onFilterStatus).toHaveBeenCalledWith('requires_action');
  expect(onOpenStore).not.toHaveBeenCalled();
});

it('an archived order keeps its plain Completed badge', () => {
  render(<OrdersTable testID="orders" rows={[{ kind: 'store', key: sale.id, order: { ...sale, status: 'archived' } }]}
    formatDate={String} onOpen={vi.fn()} onFilterStatus={vi.fn()} />);
  expect(screen.queryByTestId('orders-row-one-status-chip')).toBeNull();
  expect(screen.getByTestId('orders-row-one-status').textContent).toBe('Completed');
});

it('without onFilterStatus no row draws a status chip', () => {
  renderTable();
  expect(screen.queryAllByTestId(/-status-chip$/)).toHaveLength(0);
  expect(screen.getByTestId('orders-row-one-status').textContent).toBe('Completed');
});

it('pressing the phone status badge filters instead of opening the order', () => {
  setWindowWidth(390, 844);
  const onFilterStatus = vi.fn(), onOpenStore = vi.fn();
  renderTable(undefined, onOpenStore, onFilterStatus);
  fireEvent.click(screen.getByTestId('orders-row-one-status-chip'));
  expect(onFilterStatus).toHaveBeenCalledWith('completed');
  expect(onOpenStore).not.toHaveBeenCalled();
});

it('the customer chip sets the customer filter and does not open the order', () => {
  const onFilterCustomer = vi.fn(), onOpenStore = vi.fn();
  renderTable(onFilterCustomer, onOpenStore);
  const chip = screen.getByTestId('orders-row-one-customer-chip');
  expect(chip.getAttribute('aria-label')).toBe('Filter orders by Ada Lovelace');
  expect(chip.getAttribute('role')).not.toBe('button');
  expect(chip.closest('button')).toBe(screen.getByRole('button', { name: 'Open order #one' }));
  fireEvent.click(chip);
  expect(onFilterCustomer).toHaveBeenCalledTimes(1);
  expect(onFilterCustomer).toHaveBeenCalledWith('cus_1');
  expect(onOpenStore).not.toHaveBeenCalled();
});

it('pressing the row still opens the order', () => {
  const onFilterCustomer = vi.fn(), onOpenStore = vi.fn();
  renderTable(onFilterCustomer, onOpenStore);
  fireEvent.click(screen.getByRole('button', { name: 'Open order #one' }));
  expect(onOpenStore).toHaveBeenCalledWith(sale);
  expect(onFilterCustomer).not.toHaveBeenCalled();
});

it('filters by Guest without opening the order and by id for an unnamed customer', () => {
  const onFilterCustomer = vi.fn(), onOpenStore = vi.fn();
  const unnamed = { ...sale, customer: { id: 'cus_1' } };
  render(<OrdersTable testID="orders" rows={[guest, unnamed].map(order => ({ kind: 'store', key: order.id, order }))}
    formatDate={String} onOpen={vi.fn()} onOpenStore={onOpenStore} onFilterCustomer={onFilterCustomer} canFilterGuests />);
  const chip = screen.getByTestId('orders-row-two-customer-chip');
  expect(chip.textContent).toBe('Guest');
  expect(chip.getAttribute('aria-label')).toBe('Filter orders by Guest');
  fireEvent.click(chip);
  expect(onFilterCustomer).toHaveBeenCalledExactlyOnceWith('guest');
  fireEvent.click(screen.getByTestId('orders-row-one-customer-chip'));
  expect(onFilterCustomer).toHaveBeenLastCalledWith('cus_1');
  expect(onOpenStore).not.toHaveBeenCalled();
});

it('draws plain text for guests without canFilterGuests or for customers without onFilterCustomer', () => {
  const table = renderTable(vi.fn());
  expect(screen.queryByTestId('orders-row-two-customer-chip')).toBeNull();
  expect(screen.getByTestId('orders-row-two-customer').textContent).toBe('Guest');
  table.unmount();
  renderTable();
  expect(screen.queryByTestId('orders-row-one-customer-chip')).toBeNull();
  expect(screen.getByTestId('orders-row-one-customer').textContent).toBe('Ada Lovelace');
});

it.each([
  { heads: 'plain', sorting: {} },
  { heads: 'sortable', sorting: { sort: { field: 'date', dir: 'desc' } as const, onSortChange: vi.fn() } },
])('matches $heads header and cell widths with every column enabled at 768 px', ({ sorting }) => {
  setWindowWidth(768, 1024);
  const columns = { ...receiptTable.columns, customerBilling: true, customerShipping: true, shipping: true, dateModified: true, datePaid: true, register: true };
  render(<OrdersTable {...receiptTable} columns={columns} {...sorting} onOpen={vi.fn()} />);
  const heads = screen.getAllByRole('columnheader');
  const cells = within(screen.getByTestId('orders-row-one')).getAllByRole('cell');
  const widths = [
    'w-[100px]', 1.5, 1.2, 1.5, 1.5, 'w-[46px]', 1.5, 1.5, 1.5, 'w-[46px]', 1.1, 1.1, 1.1, 1.1, 'w-[46px]', 'w-10',
  ];
  expect(heads).toHaveLength(widths.length);
  expect(cells).toHaveLength(widths.length);
  widths.forEach((width, index) => {
    for (const node of [heads[index]!, cells[index]!]) {
      const tokens = classes(node);
      if (typeof width === 'number') expect(node.style.flexGrow).toBe(`${width}`);
      else expect(tokens).toEqual(expect.arrayContaining([width, 'flex-none']));
      if (index === 1) expect(tokens).toContain('items-center');
      expect(tokens).toContain('px-2');
      expect(tokens).not.toContain('px-4');
    }
  });
});

it('centres order cells with compact vertical padding and a minimum row height', () => {
  renderTable();
  const row = within(screen.getByTestId('orders-row-one'));
  expect(classes(row.getByRole('button', { name: 'Open order #one' }))).toContain('min-h-row');
  for (const cell of row.getAllByRole('cell')) {
    expect(classes(cell)).toEqual(expect.arrayContaining(['justify-center', 'py-1.5']));
    expect(classes(cell)).not.toContain('py-4');
  }
  for (const head of screen.getAllByRole('columnheader')) {
    expect(classes(head)).not.toContain('justify-center');
    expect(classes(head)).not.toContain('py-1.5');
  }
});

it.each([
  { width: 1023, status: 'w-[100px]', cashier: 1.1 },
  { width: 1024, status: 1.6, cashier: 1.4 },
])('sizes the default Status and Cashier columns at $width px', ({ width, status, cashier }) => {
  setWindowWidth(width, 768);
  renderTable();
  for (const [name, size] of [['Status', status], ['Cashier', cashier]] as const) {
    for (const node of [screen.getByRole('columnheader', { name }), screen.getByTestId(`orders-row-one-${name.toLowerCase()}`)]) {
      if (typeof size === 'number') expect(node.style.flexGrow).toBe(`${size}`);
      else expect(classes(node)).toContain(size);
    }
  }
});

it('cuts every nonempty column header to one line with an ellipsis', () => {
  renderTable();
  const heads = screen.getAllByRole('columnheader').filter((head) => head.textContent);
  expect(heads.map((head) => head.textContent)).toContain('Customer');
  const noteHead = screen.getByRole('columnheader', { name: 'Customer Note' });
  expect(noteHead.textContent).toBe('');
  expect(classes(noteHead)).toContain('w-[46px]');
  for (const head of heads) {
    const text = within(head).getByText(head.textContent!);
    expect(getComputedStyle(text).whiteSpace).toBe('nowrap');
    expect(getComputedStyle(text).textOverflow).toBe('ellipsis');
  }
});

it('Customer, Cashier and Payment Method are cut to one line', () => {
  renderTable(vi.fn());
  for (const [cell, label] of [['one-customer-chip', 'Ada Lovelace'], ['two-customer', 'Guest'],
    ['one-cashier', '—'], ['one-payment', '—']] as const) {
    const text = within(screen.getByTestId(`orders-row-${cell}`)).getByText(label);
    expect(getComputedStyle(text).whiteSpace).toBe('nowrap');
    expect(getComputedStyle(text).textOverflow).toBe('ellipsis');
  }
});

it('shows full billing and shipping addresses in their cells and under Customer', () => {
  const billing = '127 Long Meadow Boulevard, Apartment 12B, Copenhagen, 2100, Denmark';
  const shipping = '84 Friedrich-Wilhelm-Strasse, Apartment 305, Berlin, 12103, Germany';
  render(<OrdersTable testID="orders" formatDate={String} onOpen={vi.fn()} rows={[{ kind: 'store', key: sale.id, order: sale }]}
    columns={{ ...DEFAULT_ORDER_COLUMNS, billing: true, shipping: true, customerBilling: true, customerShipping: true }}
    billing={new Map([[sale.id, billing]])} shipping={new Map([[sale.id, shipping]])} />);
  for (const [field, address] of [['billing', billing], ['shipping', shipping]] as const) {
    const cell = within(screen.getByTestId(`orders-row-one-${field}`)).getByText(address);
    for (const text of [cell, screen.getByTestId(`orders-row-one-customer-${field}`)]) {
      expect(text.textContent).toBe(address);
      const style = getComputedStyle(text);
      expect(style.getPropertyValue('-webkit-line-clamp')).toBe('');
      expect(style.whiteSpace).not.toBe('nowrap');
    }
  }
});

it('shows the store shipping address only when the Shipping Address column is on', () => {
  const props = { testID: 'orders', formatDate: String, onOpen: vi.fn(), shipping: new Map([['one', 'Home St 2, DE']]),
    rows: [{ kind: 'store' as const, key: sale.id, order: sale }] };
  const table = render(<OrdersTable {...props} />);
  expect(screen.queryByTestId('orders-row-one-shipping')).toBeNull();
  table.rerender(<OrdersTable {...props} columns={{ ...DEFAULT_ORDER_COLUMNS, shipping: true }} />);
  expect(screen.getByTestId('orders-row-one-shipping').textContent).toBe('Home St 2, DE');
});

it('shows the store shipping address under Customer only when enabled', () => {
  const props = { testID: 'orders', formatDate: String, onOpen: vi.fn(), shipping: new Map([['one', 'Home St 2, DE']]),
    rows: [{ kind: 'store' as const, key: sale.id, order: sale }] };
  const table = render(<OrdersTable {...props} />);
  expect(screen.queryByTestId('orders-row-one-customer-shipping')).toBeNull();
  table.rerender(<OrdersTable {...props} columns={{ ...DEFAULT_ORDER_COLUMNS, customerShipping: true }} />);
  expect(screen.getByTestId('orders-row-one-customer-shipping').textContent).toBe('Home St 2, DE');
});

it('shows the register only when the Register column is on', () => {
  const props = { testID: 'orders', formatDate: String, onOpen: vi.fn(), registers: new Map([['one', 'dev-0123456789']]),
    registerLabel: (id: string) => `Till ${id.slice(-6)}`, rows: [{ kind: 'store' as const, key: sale.id, order: sale }] };
  const table = render(<OrdersTable {...props} />);
  expect(screen.queryByTestId('orders-row-one-register')).toBeNull();
  table.rerender(<OrdersTable {...props} columns={{ ...DEFAULT_ORDER_COLUMNS, register: true }} />);
  expect(screen.getByTestId('orders-row-one-register').textContent).toBe('Till 456789');
});

it('renders the note icon without a button inside the order row button', () => {
  renderTable();
  const icon = screen.getByTestId('orders-row-one-note-icon');
  expect(icon.tagName).not.toBe('BUTTON');
  expect(icon.querySelector('button')).toBeNull();
});

it('opens the note tooltip without opening the order and leaves a missing note cell empty', () => {
  const onOpenStore = vi.fn();
  renderTable(undefined, onOpenStore);
  render(<PortalHost />);
  const icon = within(screen.getByTestId('orders-row-one-note')).getByLabelText('Customer note');
  expect(icon).toBe(screen.getByTestId('orders-row-one-note-icon'));
  expect(screen.getByTestId('orders-row-one').textContent).not.toContain('Ring the bell');
  expect(screen.getByTestId('orders-row-two-note').hasChildNodes()).toBe(false);
  expect(screen.queryByTestId('orders-row-one-note-text')).toBeNull();
  fireEvent.click(icon);
  expect(screen.getByTestId('orders-row-one-note-text').textContent).toBe('Ring the bell');
  expect(onOpenStore).not.toHaveBeenCalled();
});

it('the wide table sits in the card and is not a sideways scroll', () => {
  renderTable();
  expect(screen.getByTestId('orders').parentElement).toBe(screen.getByTestId('orders-card'));
});

it('a phone row has no chip and no card', () => {
  setWindowWidth(390, 844);
  renderTable(vi.fn());
  expect(screen.getByTestId('orders-row-one-customer').textContent).toBe('\u00a0· Ada Lovelace');
  expect(screen.queryByTestId('orders-row-one-customer-chip')).toBeNull();
  expect(screen.queryByTestId('orders-card')).toBeNull();
  expect(screen.queryAllByTestId(/-note$/)).toHaveLength(0);
});

it('with no rows on a tablet the card keeps its heads and shows the empty state in its body', () => {
  render(<OrdersTable rows={[]} testID="orders-table" emptyState={<Text>Nothing here</Text>} formatDate={String} onOpen={vi.fn()} />);
  expect(screen.getAllByRole('columnheader').map((head) => head.textContent)).toEqual(expect.arrayContaining(['Customer', 'Total']));
  const empty = within(screen.getByTestId('orders-table-card')).getByTestId('orders-table-empty');
  expect(within(empty).getByText('Nothing here')).toBeTruthy();
});

it('stretches the tablet card only when it has no rows', () => {
  const props = { testID: 'orders-table', emptyState: <Text>Nothing here</Text>, formatDate: String, onOpen: vi.fn() };
  const table = render(<OrdersTable {...props} rows={[]} />);
  expect(classes(screen.getByTestId('orders-table-card'))).toContain('flex-1');
  table.unmount();
  render(<OrdersTable {...props} rows={[{ kind: 'store', key: sale.id, order: sale }]} />);
  expect(classes(screen.getByTestId('orders-table-card'))).not.toContain('flex-1');
});

it('grows a tablet card with one row only when fill is set', () => {
  const props = { testID: 'orders-table', formatDate: String, onOpen: vi.fn(), rows: [{ kind: 'store' as const, key: sale.id, order: sale }] };
  const table = render(<OrdersTable {...props} fill />);
  expect(classes(screen.getByTestId('orders-table-card'))).toContain('grow');
  expect(classes(screen.getByTestId('orders-table-card'))).not.toContain('flex-1');
  table.unmount();
  render(<OrdersTable {...props} />);
  expect(classes(screen.getByTestId('orders-table-card'))).not.toContain('grow');
  expect(classes(screen.getByTestId('orders-table-card'))).not.toContain('flex-1');
});

it('with no rows on a phone it shows only the bare empty state', () => {
  setWindowWidth(390, 844);
  render(<OrdersTable rows={[]} testID="orders-table" emptyState={<Text>Nothing here</Text>} formatDate={String} onOpen={vi.fn()} />);
  expect(screen.getByText('Nothing here')).toBeTruthy();
  expect(screen.queryByTestId('orders-table-card')).toBeNull();
  expect(screen.queryByTestId('orders-table-empty')).toBeNull();
  expect(screen.queryAllByRole('columnheader')).toHaveLength(0);
});

it('with no rows and no emptyState it draws nothing', () => {
  render(<OrdersTable rows={[]} testID="orders-table" formatDate={String} onOpen={vi.fn()} />);
  expect(screen.queryByTestId('orders-table-card')).toBeNull();
});

it('leaves a missing note cell empty with and without onRetry', () => {
  const order: PosOrder = { id: 'local', createdAt: sale.placedAt, updatedAt: sale.placedAt, currency: 'EUR', pricesIncludeTax: false,
    lines: [], payments: [], customer: null, subtotalMinor: 0, discountMinor: 0, taxMinor: 0, totalMinor: 0,
    taxRounding: { granularity: 'per_order', mode: 'half_away_from_zero' }, syncStatus: 'pending', commandId: 'cmd' };
  const props = { testID: 'orders', formatDate: String, onOpen: vi.fn(), rows: [{ kind: 'local' as const, key: order.id, order, storeId: 'missing' }] };
  const table = render(<OrdersTable {...props} onRetry={vi.fn()} />);
  expect(screen.getByTestId('orders-row-local-note').textContent).toBe('');
  table.rerender(<OrdersTable {...props} />);
  expect(screen.getByTestId('orders-row-local-note').textContent).toBe('');
});

it("the attention table's empty billing cell reads —", () => {
  const order: PosOrder = { id: 'local', createdAt: sale.placedAt, updatedAt: sale.placedAt, currency: 'EUR', pricesIncludeTax: false,
    lines: [], payments: [], customer: null, subtotalMinor: 0, discountMinor: 0, taxMinor: 0, totalMinor: 0,
    taxRounding: { granularity: 'per_order', mode: 'half_away_from_zero' }, syncStatus: 'pending', commandId: 'cmd' };
  const props = { testID: 'orders', formatDate: String, onOpen: vi.fn(), rows: [{ kind: 'local' as const, key: order.id, order, storeId: 'missing' }] };
  const table = render(<OrdersTable {...props} onRetry={vi.fn()} />);
  expect(screen.getByTestId('orders-row-local-billing').textContent).toBe('—');
  table.rerender(<OrdersTable {...props} />);
  expect(screen.getByTestId('orders-row-local-billing').textContent).toBe('');
});

it('an empty billing sub-line is not drawn', () => {
  const order: PosOrder = { id: 'local', createdAt: sale.placedAt, updatedAt: sale.placedAt, currency: 'EUR', pricesIncludeTax: false,
    lines: [], payments: [], customer: { id: 'ada', name: 'Ada Lovelace' }, subtotalMinor: 0, discountMinor: 0, taxMinor: 0, totalMinor: 0,
    taxRounding: { granularity: 'per_order', mode: 'half_away_from_zero' }, syncStatus: 'pending', commandId: 'cmd' };
  const props = { testID: 'orders', formatDate: String, onOpen: vi.fn(), onRetry: vi.fn(), columns: { ...DEFAULT_ORDER_COLUMNS, customerBilling: true },
    rows: [{ kind: 'local' as const, key: order.id, order, storeId: 'missing' }] };
  const table = render(<OrdersTable {...props} />);
  expect(screen.queryByTestId('orders-row-local-customer-billing')).toBeNull();
  const address = 'Shop St 1, Copenhagen, DK';
  table.rerender(<OrdersTable {...props} billing={new Map([['missing', address]])} />);
  expect(screen.getByTestId('orders-row-local-customer-billing').textContent).toBe(address);
});

describe.each([['wide', 1024, 768], ['phone', 390, 844]])('the fulfilment line in a %s row', (_name, width, height) => {
  const onFilterStatus = vi.fn();
  const draw = (order: StoreOrder, status: string | null = 'not_fulfilled') => {
    setWindowWidth(width, height);
    render(<OrdersTable testID="orders" rows={[{ kind: 'store', key: order.id, order }]} fulfilments={new Map([[order.id, status]])}
      formatDate={String} onOpen={vi.fn()} onOpenStore={vi.fn()} onFilterStatus={onFilterStatus} />);
  };
  beforeEach(() => onFilterStatus.mockClear());

  it('stands outside the status chip, muted and on one line, and does not filter', () => {
    draw(sale);
    const text = screen.getByTestId('orders-row-one-fulfilment');
    expect(text.textContent).toBe('Not fulfilled');
    expect(classes(text)).toEqual(['text-xs', 'text-muted-foreground']);
    expect(getComputedStyle(text).textOverflow).toBe('ellipsis');
    const chip = screen.getByTestId('orders-row-one-status-chip');
    expect(chip.textContent).toBe('Completed');
    expect(chip.getAttribute('aria-label')).toBe('Filter orders by Completed');
    expect(chip.compareDocumentPosition(text)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    fireEvent.click(text);
    expect(onFilterStatus).not.toHaveBeenCalled();
  });

  it('is absent on a sale from any till and while the status is unread', () => {
    draw({ ...sale, clientOrderId: 'till-sale' });
    draw(guest, null);
    expect(screen.getByTestId('orders-row-two')).toBeTruthy();
    expect(screen.queryAllByTestId(/-fulfilment$/)).toHaveLength(0);
  });
});
