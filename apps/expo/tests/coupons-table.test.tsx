// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CouponsTable, couponStatus, couponUsage } from '../components/coupons-table';
import { DEFAULT_COUPON_COLUMNS, type CouponColumn } from '../lib/coupon-columns';
import { COUPON_STATUS_OPTIONS } from '../lib/coupon-status';
import { formatDayYear, formatShortDay } from '../lib/format-date';
import type { CouponListing } from '../lib/store-coupons';
import { setWindowWidth } from './window-width';

vi.mock('../components/app-text', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../components/app-text')>();
  return { ...actual, AppText: (props: Parameters<typeof actual.AppText>[0]) =>
    <actual.AppText {...props} {...{ dataSet: { class: props.className } }} /> };
});

const endsAt = '2026-12-31T00:00:00.000Z';
const active = { id: null, status: 'active', startsAt: null, usage: null, usable: true } as const;
const coupons: CouponListing[] = [
  { ...active, code: 'SAVE10', type: 'percentage', value: 10, currency: null, endsAt, label: 'Ten off' },
  { ...active, code: 'FLAT5', type: 'fixed', value: 500, currency: 'eur', endsAt: null, label: null },
];

afterEach(cleanup);

const future = '2999-01-01T00:00:00Z';
const inactive: CouponListing = { ...coupons[0], code: 'OFF', id: 'promo_1', usable: false, status: 'inactive', usage: { used: 1, limit: 100 } };
const listings: CouponListing[] = [
  { ...coupons[0], status: 'inactive' }, { ...inactive, code: 'DRAFT', status: 'draft', startsAt: future }, inactive,
  { ...inactive, code: 'LATER', status: 'active', startsAt: future }, { ...inactive, code: 'ENDED', status: 'active', endsAt: '1969-12-31T00:00:00Z' },
];

it('couponStatus names Active, Draft, Inactive, Scheduled and Expired in that order of precedence', () => {
  expect(listings.map(coupon => couponStatus(coupon, 0))).toEqual([
    { label: 'Active', variant: 'ok' }, { label: 'Draft', variant: 'muted' }, { label: 'Inactive', variant: 'muted' },
    { label: 'Scheduled', variant: 'info' }, { label: 'Expired', variant: 'muted' },
  ]);
});

it.each<[string, Partial<CouponListing>, string]>([
  ['C5: ended', { endsAt: '2026-05-31T00:00:00Z' }, 'Expired'],
  ['C5: ends this very moment', { endsAt: '2026-06-01T00:00:00Z' }, 'Expired'],
  ['C5 before C6: ended and used up', { endsAt: '2026-05-31T00:00:00Z', usage: { used: 5, limit: 5 } }, 'Expired'],
  ['C6: limit reached, end date to come', { usage: { used: 5, limit: 5 } }, 'Used up'],
  ['C6: limit reached, no end date', { endsAt: null, usage: { used: 5, limit: 5 } }, 'Used up'],
  ['C6: used above the limit', { usage: { used: 6, limit: 5 } }, 'Used up'],
  ['C7: below the limit', { usage: { used: 4, limit: 5 } }, 'Unavailable'],
  ['C7: a limit of 0', { usage: { used: 0, limit: 0 } }, 'Unavailable'],
  ['C7: no limit', { usage: { used: 9, limit: null } }, 'Unavailable'],
  ['C7: no usage and no end date', { endsAt: null, usage: null }, 'Unavailable'],
  ['C4 before C6: not started and used up', { startsAt: future, usage: { used: 5, limit: 5 } }, 'Scheduled'],
])('couponStatus %s', (_name, patch, label) => {
  const status = couponStatus({ ...inactive, status: 'active', ...patch }, Date.parse('2026-06-01T00:00:00Z'));
  expect(status).toEqual({ label, variant: label === 'Scheduled' ? 'info' : 'muted' });
});

it('the Status filter offers every status in order', () => {
  expect(COUPON_STATUS_OPTIONS).toEqual(['Active', 'Scheduled', 'Expired', 'Used up', 'Unavailable', 'Inactive', 'Draft']);
});

it('couponUsage reads empty, the count alone for no limit or limit 0, and used / limit', () => {
  expect([null, { used: 0, limit: null }, { used: 2, limit: 0 }, { used: 1, limit: 100 }]
    .map(usage => couponUsage({ ...inactive, usage }))).toEqual(['', '0', '2', '1 / 100']);
});

it('the wide table shows each status badge, the Usage cell and a › only for rows with an id', () => {
  setWindowWidth(1024, 768);
  render(<CouponsTable coupons={listings} onOpen={vi.fn()} />);
  expect(listings.map(({ code }) => screen.getByTestId(`coupon-cell-${code}-active`).textContent))
    .toEqual(['Active', 'Draft', 'Inactive', 'Scheduled', 'Expired']);
  expect(screen.getByTestId('coupon-cell-OFF-usage').textContent).toBe('1 / 100');
  expect(screen.queryByTestId('coupon-open-SAVE10')).toBeNull();
  for (const { code } of listings.slice(1)) expect(screen.getByRole('link', { name: `Open ${code} in Medusa Admin` })).toBeTruthy();
});

it('the wide table distinguishes expiry years and leaves missing dates blank', () => {
  setWindowWidth(1024, 768);
  const nextYear = { ...coupons[0], code: 'NEXT', endsAt: '2027-12-31T00:00:00.000Z' };
  render(<CouponsTable coupons={[...coupons, nextYear]} />);
  const first = screen.getByTestId('coupon-cell-SAVE10-expires').textContent;
  const second = screen.getByTestId('coupon-cell-NEXT-expires').textContent;
  expect(first).toContain('2026');
  expect(first).toBe(formatDayYear(endsAt));
  expect(second).toContain('2027');
  expect(second).not.toBe(first);
  expect(screen.getByTestId('coupon-cell-FLAT5-expires').textContent).toBe('');
});

it('the Usage column switch hides the Usage cell', () => {
  setWindowWidth(1024, 768);
  render(<CouponsTable coupons={[inactive]} columns={{ ...DEFAULT_COUPON_COLUMNS, usage: false }} />);
  expect(screen.queryByTestId('coupon-cell-OFF-usage')).toBeNull();
  expect(screen.queryByText('Usage')).toBeNull();
  expect(screen.queryByTestId('coupon-open-OFF')).toBeNull();
});

it('shows Inactive in the phone badge, not in the detail line', () => {
  setWindowWidth(390, 844);
  render(<CouponsTable coupons={[inactive]} onOpen={vi.fn()} />);
  expect(screen.getByTestId('coupon-line-OFF-active').textContent).toBe('Inactive');
  expect(screen.getByTestId('coupon-line-OFF-detail').textContent).toBe(`Percentage · 10% · Expires ${formatShortDay(endsAt)} · Used 1 / 100`);
  expect(screen.getByRole('link', { name: 'Open OFF in Medusa Admin' })).toBe(screen.getByTestId('coupon-open-OFF'));
});

describe('CouponsTable', () => {
  type Fiber = { type: unknown; memoizedProps?: { className?: string }; return: Fiber | null };
  function classes(node: Element) {
    const key = Object.keys(node).find((name) => name.startsWith('__reactFiber$'))!;
    const host = (node as unknown as Record<string, Fiber>)[key];
    for (let fiber = host.return; fiber && typeof fiber.type !== 'string'; fiber = fiber.return) {
      if (fiber.memoizedProps?.className) return fiber.memoizedProps.className.split(/\s+/);
    }
    return [];
  }

  it.each([1024, 768])('pins the headings without a horizontal scroller at %i px', (width) => {
    setWindowWidth(width, 1024);
    const { container } = render(<CouponsTable coupons={coupons} />);
    const row = screen.getByRole('columnheader', { name: 'Code' }).closest('[role="row"]')!;
    expect(getComputedStyle(row).position).toBe('sticky');
    expect(getComputedStyle(row).top).toBe('0px');
    expect(screen.getByTestId('coupons-table').parentElement).toBe(container);
  });

  it('keeps the horizontal scroller and unpinned headings at 700 px', () => {
    setWindowWidth(700, 1024);
    const { container } = render(<CouponsTable coupons={coupons} />);
    const row = screen.getByRole('columnheader', { name: 'Code' }).closest('[role="row"]')!;
    expect(getComputedStyle(row).position).not.toBe('sticky');
    expect(getComputedStyle(container.firstElementChild!).overflowX).toBe('auto');
  });

  it.each([
    { test: 'T1 portrait', width: 768, compact: true, type: true },
    { test: 'T2 compact', width: 1023, compact: true, type: true },
    { test: 'T2 wide', width: 1024, compact: false, type: true },
    { test: 'T3 hidden Type', width: 768, compact: true, type: false },
  ])('$test at $width keeps header and body sizes aligned through the open arrow', ({ width, compact, type }) => {
    setWindowWidth(width, 1024);
    const rows = listings.slice(1);
    render(<CouponsTable coupons={rows} columns={{ ...DEFAULT_COUPON_COLUMNS, type }} onOpen={vi.fn()} />);
    const table = classes(screen.getByTestId('coupons-table'));
    expect(table.filter(token => token.startsWith('min-w-'))).toEqual([compact ? 'min-w-[640px]' : 'min-w-[856px]']);
    const columns = [
      ['Active', 'w-[108px] flex-none px-2', 'w-32 flex-none px-4'],
      ['Code', 'flex-[5] px-2', 'flex-[2] px-4'],
      ['Amount', 'w-[76px] flex-none px-2 items-end', 'flex-1 px-4 items-end'],
      ['Type', 'w-[104px] flex-none px-2', 'flex-1 px-4'],
      ['Description', 'flex-[3] px-2', 'flex-[2] px-4'],
      ['Usage', 'w-[60px] flex-none px-2 items-end', 'flex-1 px-4 items-end'],
      ['Expires', 'w-[100px] flex-none px-2', 'flex-1 px-4'],
      ['', 'w-11 flex-none px-0', 'w-11 flex-none px-4'],
    ].filter(([label]) => type || label !== 'Type');
    const heads = screen.getAllByRole('columnheader');
    expect(heads.map(head => head.textContent)).toEqual(columns.map(([label]) => label));
    // A share is a style over TableHead's and TableCell's own flex-1.
    const share = ({ style }: HTMLElement) => style.flexGrow === '1' ? 'flex-1' : `flex-[${style.flexGrow}]`;
    const sizes = (node: HTMLElement) => classes(node).map(token => token === 'flex-1' ? share(node) : token)
      .filter(token => /^(w-|flex-|px-|items-end)/.test(token)).sort();
    const expected = columns.map(([, small, wide]) => (compact ? small : wide).split(' ').sort());
    expect(heads.map(sizes)).toEqual(expected);
    for (const { code } of rows) {
      const cells = within(screen.getByTestId(`coupon-row-${code}`)).getAllByRole('cell');
      expect(cells.map(sizes)).toEqual(expected);
      expect(within(cells[cells.length - 1]).getByTestId(`coupon-open-${code}`)).toBeTruthy();
    }
  });

  it.each([768, 1024])('shows the code bold on one line and centres the cells of a row at %i px', (width) => {
    setWindowWidth(width, 1024);
    render(<CouponsTable coupons={coupons} />);
    for (const { code } of coupons) {
      const text = within(screen.getByTestId(`coupon-cell-${code}-code`)).getByText(code);
      expect(text.getAttribute('data-class')?.split(' ')).toContain('font-semibold');
      expect(getComputedStyle(text).whiteSpace).toBe('nowrap');
      expect(getComputedStyle(text).textOverflow).toBe('ellipsis');
      expect(classes(screen.getByTestId(`coupon-row-${code}`))).toContain('items-center');
    }
  });

  const order: CouponColumn[] = ['expires', 'usage', 'description', 'type', 'amount', 'code', 'active'];

  it.each([true, false])('orders headings and every row before the open arrow with Type shown = %s', (type) => {
    setWindowWidth(1024, 768);
    const rows = listings.slice(1);
    render(<CouponsTable coupons={rows} order={order} columns={{ ...DEFAULT_COUPON_COLUMNS, type }} onOpen={vi.fn()} />);
    const labels = ['Expires', 'Usage', 'Description', 'Type', 'Amount', 'Code', 'Active', ''];
    expect(screen.getAllByRole('columnheader').map((head) => head.textContent))
      .toEqual(labels.filter((label) => type || label !== 'Type'));
    const visible = order.filter((id) => type || id !== 'type');
    for (const { code } of rows) {
      const cells = within(screen.getByTestId(`coupon-row-${code}`)).getAllByRole('cell');
      expect(cells.map((cell) => cell.dataset.testid)).toEqual([...visible.map((id) => `coupon-cell-${code}-${id}`), undefined]);
      expect(within(cells[cells.length - 1]).getByTestId(`coupon-open-${code}`)).toBeTruthy();
    }
  });

  it('keeps the phone list unchanged when columns move', () => {
    setWindowWidth(390, 844);
    const { rerender } = render(<CouponsTable coupons={listings} />);
    const original = screen.getByTestId('coupons-phone-list').innerHTML;
    rerender(<CouponsTable coupons={listings} order={order} />);
    expect(screen.getByTestId('coupons-phone-list').innerHTML).toBe(original);
  });

  it('T4 shows only the phone list at 599', () => {
    setWindowWidth(599, 1024);
    render(<CouponsTable coupons={coupons} />);
    expect(screen.getByTestId('coupons-phone-list')).toBeTruthy();
    expect(screen.queryByTestId('coupons-table')).toBeNull();
  });

  it('pressing the fixed type chip requests the fixed filter once', () => {
    setWindowWidth(1024, 768);
    const onFilterType = vi.fn();
    render(<CouponsTable coupons={coupons} onFilterType={onFilterType} />);
    const chip = screen.getByTestId('coupon-cell-FLAT5-type-chip');
    expect(screen.getByRole('button', { name: 'Filter coupons by Fixed amount' })).toBe(chip);
    expect(chip.getAttribute('tabindex')).toBe('0');
    fireEvent.click(chip);
    expect(onFilterType).toHaveBeenCalledTimes(1);
    expect(onFilterType).toHaveBeenCalledWith('fixed');
  });

  it('keeps the heads and shows emptyState under them when there are no rows', () => {
    setWindowWidth(1024, 768);
    render(<CouponsTable coupons={[]} emptyState={<span>No coupons</span>} />);
    const table = within(screen.getByTestId('coupons-table'));
    expect(table.getByRole('columnheader', { name: 'Code' })).toBeTruthy();
    expect(within(table.getByTestId('coupons-table-empty')).getByText('No coupons')).toBeTruthy();
  });

  it('returns nothing with no rows and no emptyState', () => {
    setWindowWidth(1024, 768);
    expect(render(<CouponsTable coupons={[]} />).container.firstChild).toBeNull();
  });

  it('shows only emptyState on a phone', () => {
    setWindowWidth(390, 844);
    const { container } = render(<CouponsTable coupons={[]} emptyState={<span>No coupons</span>} />);
    expect(container.firstChild).toBe(screen.getByText('No coupons'));
    expect(screen.queryByTestId('coupons-table')).toBeNull();
  });

  it('shows phone rows in route order with a code, optional description, details and badge', () => {
    setWindowWidth(390, 844);
    render(<CouponsTable coupons={[{ ...coupons[0], id: 'promo_save10', usage: inactive.usage }, coupons[1]]} onOpen={vi.fn()} />);
    const list = within(screen.getByTestId('coupons-phone-list'));
    expect(screen.queryAllByRole('columnheader')).toHaveLength(0);
    expect(screen.queryByTestId('coupons-table')).toBeNull();
    const rows = list.getAllByTestId(/^coupon-row-/);
    expect(rows.map((row) => row.getAttribute('data-testid'))).toEqual(['coupon-row-SAVE10', 'coupon-row-FLAT5']);
    const save = within(rows[0]);
    const flat = within(rows[1]);
    const code = save.getByTestId('coupon-line-SAVE10-code');
    expect(code.textContent).toBe('SAVE10');
    expect(code.getAttribute('data-class')?.split(' ')).toContain('font-semibold');
    expect(save.getByTestId('coupon-line-SAVE10-description').textContent).toBe('Ten off');
    expect(save.getByTestId('coupon-line-SAVE10-detail').textContent).toBe(`Percentage · 10% · Expires ${formatShortDay(endsAt)} · Used 1 / 100`);
    expect(save.getByTestId('coupon-line-SAVE10-active').textContent).toBe('Active');
    expect(save.getByRole('link', { name: 'Open SAVE10 in Medusa Admin' })).toBe(save.getByTestId('coupon-open-SAVE10'));
    expect(flat.queryByTestId('coupon-line-FLAT5-description')).toBeNull();
    expect(flat.getByTestId('coupon-line-FLAT5-detail').textContent).toBe('Fixed amount · €5.00');
    expect(list.queryAllByTestId(/^coupon-line-.*-amount$/)).toHaveLength(0);
  });

  it('shows only the coupon type when amount and expiry are hidden', () => {
    setWindowWidth(390, 844);
    render(<CouponsTable coupons={coupons} columns={{ ...DEFAULT_COUPON_COLUMNS, amount: false, expires: false }} />);
    expect(screen.getByTestId('coupon-line-SAVE10-detail').textContent).toBe('Percentage');
    expect(screen.getByTestId('coupon-line-FLAT5-detail').textContent).toBe('Fixed amount');
    expect(screen.queryByText(/Expires/)).toBeNull();
  });

  it('hides the type, description and badge independently of the amount and expiry', () => {
    setWindowWidth(390, 844);
    render(<CouponsTable coupons={coupons} columns={{ ...DEFAULT_COUPON_COLUMNS, type: false, active: false, description: false }} />);
    expect(screen.getByTestId('coupon-line-SAVE10-detail').textContent).toBe(`10% · Expires ${formatShortDay(endsAt)}`);
    expect(screen.queryByTestId('coupon-line-SAVE10-description')).toBeNull();
    expect(screen.queryByTestId('coupon-line-SAVE10-active')).toBeNull();
  });

  it('omits the detail line when all its columns are hidden', () => {
    setWindowWidth(390, 844);
    render(<CouponsTable coupons={[inactive]} columns={{ ...DEFAULT_COUPON_COLUMNS, type: false, amount: false, expires: false, usage: false }} />);
    expect(screen.queryByTestId('coupon-line-OFF-detail')).toBeNull();
  });

  it('shows the table instead of phone rows on a wide window', () => {
    setWindowWidth(1024, 768);
    render(<CouponsTable coupons={coupons} />);
    expect(screen.getByTestId('coupons-table')).toBeTruthy();
    expect(screen.queryAllByTestId(/-type-chip$/)).toHaveLength(0);
    expect(screen.queryByTestId('coupons-phone-list')).toBeNull();
  });
});
