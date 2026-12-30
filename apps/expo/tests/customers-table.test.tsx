// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Customer } from '@tallyui/core';
import { CustomersTable, isCustomerSortField } from '../components/customers-table';
import { DEFAULT_CUSTOMER_COLUMNS } from '../lib/customer-columns';
import { formatShortDay } from '../lib/format-date';
import { setWindowWidth } from './window-width';

const ada: Customer = { id: 'ada', name: 'Ada Lovelace', firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com', phone: '+44 1' };
const grace: Customer = { id: 'grace', name: 'Grace Hopper' };
// The table, not the phone rows, unless a test narrows the window.
beforeEach(() => { setWindowWidth(1024, 768); });
afterEach(() => { cleanup(); });

type Fiber = { type: unknown; memoizedProps?: { className?: string }; return: Fiber | null };
function classes(node: Element): string[] {
  let fiber = (node as unknown as Record<string, Fiber>)[Object.keys(node).find((name) => name.startsWith('__reactFiber$'))!].return;
  while (fiber && typeof fiber.type !== 'string' && !fiber.memoizedProps?.className) fiber = fiber.return;
  return fiber && typeof fiber.type !== 'string' ? fiber.memoizedProps!.className!.split(/\s+/) : [];
}

it('gives the wide customer row button press and hover feedback', () => {
  render(<CustomersTable customers={[ada]} onOpen={vi.fn()} />);
  const row = screen.getByRole('button', { name: 'Ada Lovelace, ada@example.com, +44 1' });
  expect(classes(row)).toEqual(expect.arrayContaining(['active:bg-accent', 'web:hover:bg-accent']));
});

// Input order mia, ben, zoe, cal differs from the first-name, last-name and email orders; cal has no last name.
const mia: Customer = { id: 'mia', name: 'Mia Young', firstName: 'Mia', lastName: 'Young', email: 'bee@example.com' };
const ben: Customer = { id: 'ben', name: 'Ben Abbott', firstName: 'Ben', lastName: 'Abbott', email: 'cole@example.com' };
const zoe: Customer = { id: 'zoe', name: 'Zoe Moss', firstName: 'Zoe', lastName: 'Moss', email: 'amber@example.com' };
const cal: Customer = { id: 'cal', name: 'Cal', firstName: 'Cal', email: 'dart@example.com' };
const unsorted = [mia, ben, zoe, cal];
const rowOrder = () => screen.getAllByTestId(/^customer-row-/).map((row) => row.getAttribute('data-testid')?.replace('customer-row-', ''));
const sortHeader = (field: string) => screen.getByTestId(`customers-sort-${field}`);
const ariaSort = (field: string) => sortHeader(field).closest('[aria-sort]')?.getAttribute('aria-sort');

describe('CustomersTable', () => {
  it('pins the wide heading row with its last-name sort button at the top', () => {
    render(<CustomersTable customers={[ada]} />);
    const row = screen.getAllByRole('columnheader')[0].closest<HTMLElement>('[role="row"]')!;
    expect(getComputedStyle(row).position).toBe('sticky');
    expect(getComputedStyle(row).top).toBe('0px');
    expect(within(row).getByRole('button', { name: 'Sort by Last name' })).toBe(sortHeader('lastName'));
  });

  it('keeps the heads and shows emptyState under them when there are no rows', () => {
    render(<CustomersTable customers={[]} emptyState={<span>No customers</span>} />);
    const table = within(screen.getByTestId('customers-table'));
    expect(table.getByTestId('customers-sort-lastName')).toBeTruthy();
    expect(within(table.getByTestId('customers-table-empty')).getByText('No customers')).toBeTruthy();
  });

  it('returns nothing with no rows and no emptyState', () => {
    expect(render(<CustomersTable customers={[]} />).container.firstChild).toBeNull();
  });

  it('shows only emptyState on a phone', () => {
    setWindowWidth(390, 844);
    const { container } = render(<CustomersTable customers={[]} emptyState={<span>No customers</span>} />);
    expect(container.firstChild).toBe(screen.getByText('No customers'));
    expect(screen.queryByTestId('customers-table')).toBeNull();
  });

  it('orders all eight headers and cells together, ahead of the chevron', () => {
    render(<CustomersTable customers={[ada]} onOpen={vi.fn()} columns={{ ...DEFAULT_CUSTOMER_COLUMNS, id: true, shipping: true }}
      order={['email', 'avatar', 'id', 'firstName', 'lastName', 'billing', 'shipping', 'createdAt', 'actions']} />);
    expect(screen.getAllByRole('columnheader').map((head) => head.textContent))
      .toEqual(['Email', '', 'ID', 'First name', 'Last name', 'Billing address', 'Shipping address', 'Date created', '']);
    const cells = within(screen.getByTestId('customer-row-ada')).getAllByRole('cell');
    expect(cells.map((cell) => cell.dataset.testid?.replace('customer-cell-ada-', '')))
      .toEqual(['email', 'avatar', 'id', 'first', 'last', 'billing', 'shipping', 'created', undefined]);
    expect(cells.at(-1)?.querySelector('svg[width="20"]')).toBeTruthy();
  });

  it('omits the Actions head and chevron when switched off but still opens the row', () => {
    const onOpen = vi.fn();
    render(<CustomersTable customers={[ada]} onOpen={onOpen} columns={{ ...DEFAULT_CUSTOMER_COLUMNS, actions: false }} />);
    expect(screen.getAllByRole('columnheader').map((head) => head.textContent))
      .toEqual(['', 'First name', 'Last name', 'Email', 'Billing address', 'Date created']);
    expect(screen.getByTestId('customer-row-ada').querySelector('svg')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Ada Lovelace, ada@example.com, +44 1' }));
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(ada);
  });

  it('puts the Actions head and chevron first when Actions is moved first', () => {
    render(<CustomersTable customers={[ada]} onOpen={vi.fn()}
      order={['actions', 'email', 'avatar', 'id', 'firstName', 'lastName', 'billing', 'shipping', 'createdAt']} />);
    expect(screen.getAllByRole('columnheader').map((head) => head.textContent))
      .toEqual(['', 'Email', '', 'First name', 'Last name', 'Billing address', 'Date created']);
    expect(within(screen.getByTestId('customer-row-ada')).getAllByRole('cell')[0].querySelector('svg[width="20"]')).toBeTruthy();
  });

  it('cuts every nonempty column header to one line with an ellipsis', () => {
    render(<CustomersTable customers={[ada]} columns={{ ...DEFAULT_CUSTOMER_COLUMNS, id: true, shipping: true }} />);
    const heads = screen.getAllByRole('columnheader').filter((head) => head.textContent);
    const labels = heads.map((head) => within(head).getByText(head.textContent!));
    expect(labels.map((label) => label.textContent)).toEqual(expect.arrayContaining([
      'ID', 'First name', 'Last name', 'Email', 'Billing address', 'Shipping address', 'Date created',
    ]));
    for (const label of labels) {
      expect(getComputedStyle(label).whiteSpace).toBe('nowrap');
      expect(getComputedStyle(label).textOverflow).toBe('ellipsis');
    }
  });

  it.each([
    { width: 768, shares: ['1', '1.5', '1.5', '1.5', '1.4', '1.4', '1.6'] },
    { width: 1023, shares: ['1', '1.5', '1.5', '1.5', '1.4', '1.4', '1.6'] },
    { width: 1024, shares: ['1', '1', '1', '2', '2', '2', '1'] },
  ])('shares the free width at $width px, with names and the date on one line', ({ width, shares }) => {
    setWindowWidth(width, 1024);
    render(<CustomersTable customers={[{ ...ada, createdAt: '2026-10-06T10:00:00Z' }]} columns={{ ...DEFAULT_CUSTOMER_COLUMNS, id: true, shipping: true }} />);
    const cells = ['id', 'first', 'last', 'email', 'billing', 'shipping', 'created'].map((id) => screen.getByTestId(`customer-cell-ada-${id}`));
    expect(screen.getAllByRole('columnheader').slice(1).map((head) => head.style.flexGrow)).toEqual(shares);
    expect(cells.map((cell) => cell.style.flexGrow)).toEqual(shares);
    for (const cell of [cells[1]!, cells[2]!, cells[6]!]) {
      expect(cell.textContent).not.toBe('');
      expect(getComputedStyle(cell.firstElementChild!).whiteSpace).toBe('nowrap');
      expect(getComputedStyle(cell.firstElementChild!).textOverflow).toBe('ellipsis');
    }
  });

  it('keeps the sort arrow outside the clamped label', () => {
    render(<CustomersTable customers={[ada]} />);
    const head = sortHeader('createdAt');
    fireEvent.click(head);
    const label = within(head).getByText('Date created');
    const arrow = within(head).getByTestId('customers-sort-createdAt-asc');
    expect(label.textContent).toBe('Date created');
    expect(label.nextElementSibling).toBe(arrow);
    expect(getComputedStyle(arrow).textOverflow).not.toBe('ellipsis');
  });

  it('shows the customer ID and separate shipping lines, leaving missing shipping empty', () => {
    render(<CustomersTable customers={[{ ...ada, shipping: { address1: '1 Old St', city: 'London', postcode: 'N1 1AA', country: 'GB' } }, grace]}
      columns={{ ...DEFAULT_CUSTOMER_COLUMNS, id: true, shipping: true }} />);
    expect(screen.getByTestId('customer-cell-ada-id').textContent).toBe('ada');
    expect(Array.from(screen.getByTestId('customer-cell-ada-shipping').children, (line) => line.textContent))
      .toEqual(['1 Old St', 'N1 1AA London', 'GB']);
    expect(screen.getByTestId('customer-cell-grace-shipping').textContent).toBe('');
  });

  it('keeps the existing header order without ID or Shipping address by default', () => {
    render(<CustomersTable customers={[ada]} />);
    expect(screen.getAllByRole('columnheader').map((head) => head.textContent))
      .toEqual(['', 'First name', 'Last name', 'Email', 'Billing address', 'Date created']);
  });

  it("shows v2's header row: First name, Last name, Email, Billing address", () => {
    render(<CustomersTable customers={[ada]} />);
    const text = screen.getByTestId('customers-table').textContent ?? '';
    const positions = ['First name', 'Last name', 'Email', 'Billing address'].map((label) => text.indexOf(label));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  it('puts first name, last name and email in their own cells, with the initials avatar', () => {
    render(<CustomersTable customers={[ada]} />);
    expect(screen.getByTestId('customer-cell-ada-first').textContent).toBe('Ada');
    expect(screen.getByTestId('customer-cell-ada-last').textContent).toBe('Lovelace');
    expect(screen.getByTestId('customer-cell-ada-email').textContent).toBe('ada@example.com');
    const row = screen.getByTestId('customer-row-ada');
    expect(within(row).getByText('AL')).toBeTruthy();
    expect(screen.queryByText('+44 1')).toBeNull();
    expect(screen.getByLabelText('Ada Lovelace, ada@example.com, +44 1')).toBe(row);
  });

  it('opens the customer from the row with a decorative chevron on a coarse pointer', () => {
    const onOpen = vi.fn();
    render(<CustomersTable customers={[ada]} onOpen={onOpen} />);
    const row = screen.getByTestId('customer-row-ada');
    expect(within(row).getAllByRole('cell').at(-1)?.querySelector('svg[width="20"][aria-hidden="true"]')).toBeTruthy();
    expect(screen.queryByTestId('customer-row-ada-open')).toBeNull();
    expect(within(row).queryByRole('button')).toBeNull();
    expect(row.getAttribute('role')).toBe('button');
    fireEvent.click(row);
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(ada);
  });

  describe('with a fine pointer', () => {
    beforeEach(() => {
      vi.stubGlobal('matchMedia', (query: string) => ({
        matches: query === '(pointer: fine)' || query === '(hover: hover)',
        addEventListener: vi.fn(), removeEventListener: vi.fn(),
      }));
    });
    afterEach(() => { vi.unstubAllGlobals(); });

    it('opens only from the chevron when Actions is shown', () => {
      const onOpen = vi.fn();
      render(<CustomersTable customers={[ada]} onOpen={onOpen} />);
      const row = screen.getByTestId('customer-row-ada');
      expect(screen.getByLabelText('Ada Lovelace, ada@example.com, +44 1')).toBe(row);
      expect(row.getAttribute('role')).not.toBe('button');
      expect(classes(row)).not.toContain('active:bg-accent');
      expect(classes(row)).not.toContain('web:hover:bg-accent');
      fireEvent.click(row);
      fireEvent.click(within(row).getByTestId('customer-cell-ada-email'));
      expect(onOpen).not.toHaveBeenCalled();
      const open = within(row).getByRole('button', { name: 'Open customer Ada Lovelace' });
      expect(open).toBe(screen.getByTestId('customer-row-ada-open'));
      expect(open.querySelector('svg[width="20"]')).toBeTruthy();
      fireEvent.click(open);
      expect(onOpen).toHaveBeenCalledExactlyOnceWith(ada);
    });

    it('opens from the row when Actions is hidden', () => {
      const onOpen = vi.fn();
      render(<CustomersTable customers={[ada]} onOpen={onOpen} columns={{ ...DEFAULT_CUSTOMER_COLUMNS, actions: false }} />);
      expect(screen.queryByTestId('customer-row-ada-open')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Ada Lovelace, ada@example.com, +44 1' }));
      expect(onOpen).toHaveBeenCalledExactlyOnceWith(ada);
    });

    it('labels the chevron with the email for a customer with only an email', () => {
      render(<CustomersTable customers={[{ id: 'nn', name: '', email: 'solo@example.com' }]} onOpen={vi.fn()} />);
      expect(screen.getByRole('button', { name: 'Open customer solo@example.com' })).toBe(screen.getByTestId('customer-row-nn-open'));
    });
  });

  it('shows billing address lines separately and removes both header and cell when hidden', () => {
    const customers = [{ ...ada, billing: { firstName: 'Robert', lastName: 'Abarca', company: 'Cobalt Works',
      address1: 'Calle Cervantes 40', address2: 'Unit 16', city: 'Barcelona', state: 'B', postcode: '50818', country: 'ES' } }];
    const { rerender } = render(<CustomersTable customers={customers} />);
    expect(screen.getByText('Billing address')).toBeTruthy();
    const cell = screen.getByTestId('customer-cell-ada-billing');
    expect(Array.from(cell.children, (child) => child.textContent))
      .toEqual(['Robert Abarca', 'Cobalt Works', 'Calle Cervantes 40', 'Unit 16', '50818 Barcelona B', 'ES']);
    rerender(<CustomersTable customers={customers} columns={{ ...DEFAULT_CUSTOMER_COLUMNS, billing: false }} />);
    expect(screen.queryByText('Billing address')).toBeNull();
    expect(screen.queryByTestId('customer-cell-ada-billing')).toBeNull();
  });

  it('without onOpen, rows have no chevron and are not buttons', () => {
    render(<CustomersTable customers={[ada]} />);
    expect(screen.getByTestId('customer-row-ada').querySelector('svg')).toBeNull();
    expect(screen.getByTestId('customer-row-ada').getAttribute('role')).not.toBe('button');
    expect(within(screen.getByTestId('customer-row-ada')).queryByRole('button')).toBeNull();
  });

  it('leaves blank cells for a customer with only a name', () => {
    render(<CustomersTable customers={[grace]} />);
    for (const cell of ['first', 'last', 'email', 'billing']) {
      expect(screen.getByTestId(`customer-cell-grace-${cell}`).textContent).toBe('');
    }
  });

  it('opens sorted by Last name ascending, as v2 does', () => {
    render(<CustomersTable customers={unsorted} columns={{ ...DEFAULT_CUSTOMER_COLUMNS, id: true }} />);
    expect(rowOrder()).toEqual(['ben', 'zoe', 'mia', 'cal']);
    expect(sortHeader('lastName').textContent).toBe('Last name');
    expect(within(sortHeader('lastName')).getByTestId('customers-sort-lastName-asc')).toBeTruthy();
    expect(within(sortHeader('lastName')).queryByTestId('customers-sort-lastName-desc')).toBeNull();
    expect(ariaSort('lastName')).toBe('ascending');
    for (const field of ['id', 'firstName', 'email', 'createdAt']) {
      expect(within(sortHeader(field)).queryByTestId(`customers-sort-${field}-asc`)).toBeNull();
      expect(within(sortHeader(field)).queryByTestId(`customers-sort-${field}-desc`)).toBeNull();
      expect(ariaSort(field)).toBe('none');
    }
  });

  it('sorts by ID ascending on the first tap and descending on the second', () => {
    const customers = [{ ...mia, id: '30' }, { ...ben, id: '20' }, { ...zoe, id: '10' }];
    render(<CustomersTable customers={customers} columns={{ ...DEFAULT_CUSTOMER_COLUMNS, id: true }} />);
    expect(rowOrder()).toEqual(['20', '10', '30']);
    fireEvent.click(sortHeader('id'));
    expect(rowOrder()).toEqual(['10', '20', '30']);
    expect(ariaSort('id')).toBe('ascending');
    fireEvent.click(sortHeader('id'));
    expect(rowOrder()).toEqual(['30', '20', '10']);
    expect(ariaSort('id')).toBe('descending');
  });

  it('accepts a saved ID sort', () => {
    expect(isCustomerSortField('id')).toBe(true);
  });

  it('opens in Last name order when the Last name column is hidden, as v2 (#1323)', () => {
    render(<CustomersTable customers={unsorted} columns={{ ...DEFAULT_CUSTOMER_COLUMNS, lastName: false }} />);
    expect(rowOrder()).toEqual(['ben', 'zoe', 'mia', 'cal']);
    expect(ariaSort('firstName')).toBe('none');
    expect(ariaSort('email')).toBe('none');
  });

  it('reports the requested sort and keeps showing the controlled sort', () => {
    const onSortChange = vi.fn();
    const { rerender } = render(<CustomersTable customers={unsorted} sort={null} onSortChange={onSortChange} />);
    expect(rowOrder()).toEqual(['mia', 'ben', 'zoe', 'cal']);
    fireEvent.click(sortHeader('email'));
    expect(onSortChange).toHaveBeenCalledWith({ field: 'email', dir: 'asc' });
    expect(ariaSort('email')).toBe('none');
    rerender(<CustomersTable customers={unsorted} sort={{ field: 'email', dir: 'desc' }} onSortChange={onSortChange} />);
    expect(ariaSort('email')).toBe('descending');
    expect(rowOrder()).toEqual(['cal', 'ben', 'mia', 'zoe']);
  });

  it('a Last name tap reverses the opening order and a second tap restores it, missing last names last', () => {
    render(<CustomersTable customers={unsorted} />);
    expect(screen.getByLabelText('Sort by Last name')).toBe(sortHeader('lastName'));
    expect(rowOrder()).toEqual(['ben', 'zoe', 'mia', 'cal']);
    const head = sortHeader('lastName');
    expect(head.textContent).toBe('Last name');
    const ascending = within(head).getByTestId('customers-sort-lastName-asc').querySelector('svg')!.innerHTML;
    expect(within(head).queryByTestId('customers-sort-lastName-desc')).toBeNull();
    fireEvent.click(sortHeader('lastName'));
    expect(rowOrder()).toEqual(['mia', 'zoe', 'ben', 'cal']);
    expect(head.textContent).toBe('Last name');
    expect(within(head).getByTestId('customers-sort-lastName-desc').querySelector('svg')!.innerHTML).not.toBe(ascending);
    expect(within(head).queryByTestId('customers-sort-lastName-asc')).toBeNull();
    expect(ariaSort('lastName')).toBe('descending');
    fireEvent.click(sortHeader('lastName'));
    expect(rowOrder()).toEqual(['ben', 'zoe', 'mia', 'cal']);
    expect(head.textContent).toBe('Last name');
    expect(within(head).getByTestId('customers-sort-lastName-asc')).toBeTruthy();
    expect(within(head).queryByTestId('customers-sort-lastName-desc')).toBeNull();
    expect(ariaSort('lastName')).toBe('ascending');
  });

  it('a First name tap sorts ascending by first name from the opening order', () => {
    render(<CustomersTable customers={unsorted} />);
    fireEvent.click(sortHeader('firstName'));
    expect(rowOrder()).toEqual(['ben', 'cal', 'mia', 'zoe']);
    expect(sortHeader('firstName').textContent).toBe('First name');
    expect(within(sortHeader('firstName')).getByTestId('customers-sort-firstName-asc')).toBeTruthy();
    expect(within(sortHeader('firstName')).queryByTestId('customers-sort-firstName-desc')).toBeNull();
    expect(sortHeader('lastName').textContent).toBe('Last name');
    expect(within(sortHeader('lastName')).queryByTestId(/^customers-sort-lastName-(asc|desc)$/)).toBeNull();
    expect(ariaSort('lastName')).toBe('none');
  });

  it('sorts ascending by first name when First name is tapped after Last name', () => {
    render(<CustomersTable customers={unsorted} />);
    fireEvent.click(sortHeader('lastName'));
    fireEvent.click(sortHeader('firstName'));
    expect(rowOrder()).toEqual(['ben', 'cal', 'mia', 'zoe']);
    expect(sortHeader('firstName').textContent).toBe('First name');
    expect(within(sortHeader('firstName')).getByTestId('customers-sort-firstName-asc')).toBeTruthy();
    expect(within(sortHeader('firstName')).queryByTestId('customers-sort-firstName-desc')).toBeNull();
    expect(ariaSort('firstName')).toBe('ascending');
    expect(sortHeader('lastName').textContent).toBe('Last name');
    expect(within(sortHeader('lastName')).queryByTestId(/^customers-sort-lastName-(asc|desc)$/)).toBeNull();
    expect(ariaSort('lastName')).toBe('none');
    expect(sortHeader('email').textContent).toBe('Email');
    expect(within(sortHeader('email')).queryByTestId(/^customers-sort-email-(asc|desc)$/)).toBeNull();
  });

  it('sorts by email on an Email tap', () => {
    render(<CustomersTable customers={unsorted} />);
    expect(screen.getByLabelText('Sort by Email')).toBe(sortHeader('email'));
    expect(screen.getByLabelText('Sort by First name')).toBe(sortHeader('firstName'));
    fireEvent.click(sortHeader('email'));
    expect(rowOrder()).toEqual(['zoe', 'mia', 'ben', 'cal']);
    expect(sortHeader('email').textContent).toBe('Email');
    expect(within(sortHeader('email')).getByTestId('customers-sort-email-asc')).toBeTruthy();
    expect(within(sortHeader('email')).queryByTestId('customers-sort-email-desc')).toBeNull();
  });

  it('keeps sorting by a hidden column, as v2 (#1323)', () => {
    const { rerender } = render(<CustomersTable customers={unsorted} />);
    expect(rowOrder()).toEqual(['ben', 'zoe', 'mia', 'cal']);
    rerender(<CustomersTable customers={unsorted} columns={{ ...DEFAULT_CUSTOMER_COLUMNS, lastName: false }} />);
    expect(rowOrder()).toEqual(['ben', 'zoe', 'mia', 'cal']);
    expect(screen.queryByTestId('customers-sort-lastName')).toBeNull();
    expect(screen.queryAllByTestId(/^customers-sort-.*-(asc|desc)$/)).toHaveLength(0);
  });

  it('renders nothing for no customers', () => {
    render(<CustomersTable customers={[]} />);
    expect(screen.queryByTestId('customers-table')).toBeNull();
  });
});

describe('Date created column', () => {
  const customers = [
    { ...mia, createdAt: '2026-03-01T09:00:00.000Z' },
    { ...ben, createdAt: '2025-12-24T18:30:00.000Z' },
    { ...zoe, createdAt: '2026-11-02T07:15:00.000Z' },
    cal,
  ];
  const columns = { ...DEFAULT_CUSTOMER_COLUMNS, createdAt: true };

  it('shows by default', () => {
    render(<CustomersTable customers={customers} />);
    expect(screen.getByText('Date created')).toBeTruthy();
    expect(screen.getByTestId('customers-sort-createdAt')).toBeTruthy();
  });

  it('hides the header and sort button when switched off', () => {
    render(<CustomersTable customers={customers} columns={{ ...DEFAULT_CUSTOMER_COLUMNS, createdAt: false }} />);
    expect(screen.getByTestId('customers-table').textContent).not.toContain('Date created');
    expect(screen.queryByTestId('customers-sort-createdAt')).toBeNull();
  });

  it("shows Date created after Email when the column is on, as v2's short day label", () => {
    render(<CustomersTable customers={customers} columns={columns} />);
    expect(screen.getByTestId('customers-table').textContent).toMatch(/Email.*Date created/);
    expect(screen.getByTestId('customer-cell-mia-created').textContent).toBe(formatShortDay('2026-03-01T09:00:00.000Z'));
    expect(screen.getByTestId('customer-cell-cal-created').textContent).toBe('');
  });

  it('shows Today for a customer created now', () => {
    render(<CustomersTable customers={[{ ...mia, createdAt: new Date().toISOString() }]} columns={columns} />);
    expect(screen.getByTestId('customer-cell-mia-created').textContent).toBe('Today');
  });

  it('sorts by Date created oldest first, then newest first, with no date last both ways', () => {
    render(<CustomersTable customers={customers} columns={columns} />);
    fireEvent.click(sortHeader('createdAt'));
    expect(rowOrder()).toEqual(['ben', 'mia', 'zoe', 'cal']);
    expect(ariaSort('createdAt')).toBe('ascending');
    fireEvent.click(sortHeader('createdAt'));
    expect(rowOrder()).toEqual(['zoe', 'mia', 'ben', 'cal']);
    expect(ariaSort('createdAt')).toBe('descending');
  });
});

describe('on a phone', () => {
  const noName: Customer = { id: 'nn', name: '', email: 'solo@example.com' };
  const noPhone: Customer = { id: 'np', name: 'Nia Park', email: 'nia@example.com' };
  beforeEach(() => { setWindowWidth(390, 844); });

  it('gives an openable customer row press feedback and a 56 pt floor', () => {
    render(<CustomersTable customers={[ada]} onOpen={vi.fn()} />);
    expect(classes(screen.getByTestId('customer-row-ada'))).toEqual(expect.arrayContaining(['active:bg-accent', 'min-h-14']));
  });

  it('leaves a non-openable customer row without press feedback', () => {
    render(<CustomersTable customers={[ada]} />);
    expect(classes(screen.getByTestId('customer-row-ada'))).not.toContain('active:bg-accent');
  });

  it('keeps the phone chevron when Actions is switched off', () => {
    render(<CustomersTable customers={[ada]} onOpen={vi.fn()} columns={{ ...DEFAULT_CUSTOMER_COLUMNS, actions: false }} />);
    expect(within(screen.getByTestId('customer-row-ada')).getByText('›')).toBeTruthy();
  });

  it.each([390, 599, 600, 767])('at %i px lists rows with name and email, keeps the phone in the label, and opens the customer on press', (width) => {
    setWindowWidth(width, 844);
    const onOpen = vi.fn();
    render(<CustomersTable customers={[ada]} onOpen={onOpen} />);
    const list = screen.getByTestId('customers-phone-list');
    expect(screen.queryByTestId('customers-table')).toBeNull();
    const row = within(list).getByTestId('customer-row-ada');
    for (const text of ['Ada Lovelace', 'ada@example.com', '›', 'AL']) expect(within(row).getByText(text)).toBeTruthy();
    expect(row.textContent).not.toContain('+44 1');
    expect(screen.getByLabelText('Ada Lovelace, ada@example.com, +44 1')).toBe(row);
    expect(row.getAttribute('role')).toBe('button');
    fireEvent.click(row);
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(ada);
  });

  it.each([
    [{ city: 'London', country: 'gb' }, 'London, GB'],
    [{ city: ' London ' }, 'London'],
    [{ country: ' gb ' }, 'GB'],
  ] as const)('formats billing %o as %s', (billing, expected) => {
    render(<CustomersTable customers={[{ ...ada, billing }]} />);
    expect(screen.getByTestId('customer-line-ada-place').textContent).toBe(expected);
  });

  it('omits the place when city and country are blank', () => {
    render(<CustomersTable customers={[{ ...ada, billing: { city: ' ', country: ' ' } }]} />);
    expect(screen.queryByTestId('customer-line-ada-place')).toBeNull();
  });

  it('omits the place when the Billing column is off', () => {
    render(<CustomersTable customers={[{ ...ada, billing: { city: 'London', country: 'gb' } }]}
      columns={{ ...DEFAULT_CUSTOMER_COLUMNS, billing: false }} />);
    expect(screen.queryByTestId('customer-line-ada-place')).toBeNull();
  });

  it('shows the email once for a customer with no name, and no place without billing', () => {
    render(<CustomersTable customers={[noName, noPhone]} />);
    expect(screen.getAllByText('solo@example.com')).toHaveLength(1);
    expect(screen.getByTestId('customer-line-nn-name').textContent).toBe('solo@example.com');
    expect(screen.queryByTestId('customer-line-nn-email')).toBeNull();
    expect(screen.getByTestId('customer-line-np-name').textContent).toBe('Nia Park');
    expect(screen.getByTestId('customer-line-np-email').textContent).toBe('nia@example.com');
    expect(screen.queryByTestId('customer-line-np-place')).toBeNull();
    expect(screen.getByTestId('customer-row-nn').textContent).toBe('solo@example.com');
    expect(screen.getByTestId('customer-row-np').textContent).toBe('NPNia Parknia@example.com');
    expect(screen.queryByText('›')).toBeNull();
  });

  it('uses the phone as the title without repeating it when name and email are missing', () => {
    render(<CustomersTable customers={[{ id: 'p', name: '', phone: '+1 555' }]} />);
    expect(screen.getByTestId('customer-line-p-name').textContent).toBe('+1 555');
    expect(screen.getAllByText('+1 555')).toHaveLength(1);
  });

  it('titles a nameless customer by phone when the Email column is off', () => {
    const customer: Customer = { id: 'ne', name: '', email: 'ne@example.com', phone: '+1 777' };
    render(<CustomersTable customers={[customer]} columns={{ ...DEFAULT_CUSTOMER_COLUMNS, email: false }} />);
    expect(screen.getByTestId('customer-line-ne-name').textContent).toBe('+1 777');
    expect(screen.getAllByText('+1 777')).toHaveLength(1);
    expect(screen.queryByTestId('customer-line-ne-email')).toBeNull();
    expect(screen.getByTestId('customer-row-ne').textContent).not.toContain('ne@example.com');
  });

  it('leaves the email line out when the Email column is off', () => {
    render(<CustomersTable customers={[ada]} columns={{ ...DEFAULT_CUSTOMER_COLUMNS, email: false }} />);
    expect(screen.queryByTestId('customer-line-ada-email')).toBeNull();
  });

  it('leaves the avatar out when the Avatar column is off', () => {
    render(<CustomersTable customers={[ada]} columns={{ ...DEFAULT_CUSTOMER_COLUMNS, avatar: false }} />);
    expect(within(screen.getByTestId('customer-row-ada')).queryByText('AL')).toBeNull();
  });

  it('keeps the opening Last name order', () => {
    render(<CustomersTable customers={unsorted} />);
    expect(rowOrder()).toEqual(['ben', 'zoe', 'mia', 'cal']);
  });

  it.each([768, 1024])('draws the table at %i px', (width) => {
    setWindowWidth(width, 768);
    render(<CustomersTable customers={[ada]} />);
    expect(screen.getByTestId('customers-table')).toBeTruthy();
    expect(screen.queryByTestId('customers-phone-list')).toBeNull();
  });
});
