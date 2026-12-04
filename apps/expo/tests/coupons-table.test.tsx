// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CouponsTable, couponStatus, couponUsage } from '../components/coupons-table';
import { DEFAULT_COUPON_COLUMNS } from '../lib/coupon-columns';
import { formatShortDay } from '../lib/format-date';
import type { CouponListing } from '../lib/store-coupons';
import { setWindowWidth } from './window-width';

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
  { ...inactive, code: 'LATER', status: 'active', startsAt: future }, { ...inactive, code: 'ENDED', status: 'active' },
];

it('couponStatus names Active, Draft, Inactive, Scheduled and Expired in that order of precedence', () => {
  expect(listings.map(coupon => couponStatus(coupon, 0))).toEqual([
    { label: 'Active', variant: 'ok' }, { label: 'Draft', variant: 'muted' }, { label: 'Inactive', variant: 'muted' },
    { label: 'Scheduled', variant: 'info' }, { label: 'Expired', variant: 'muted' },
  ]);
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

it('the Usage column switch hides the Usage cell', () => {
  setWindowWidth(1024, 768);
  render(<CouponsTable coupons={[inactive]} columns={{ ...DEFAULT_COUPON_COLUMNS, usage: false }} />);
  expect(screen.queryByTestId('coupon-cell-OFF-usage')).toBeNull();
  expect(screen.queryByText('Usage')).toBeNull();
  expect(screen.queryByTestId('coupon-open-OFF')).toBeNull();
});

it('phone rows lead with a non-Active status, add Used n / m and keep the ›', () => {
  setWindowWidth(390, 844);
  render(<CouponsTable coupons={[inactive]} onOpen={vi.fn()} />);
  expect(screen.getByTestId('coupon-line-OFF-type').textContent).toBe(`Inactive · Percentage · Expires ${formatShortDay(endsAt)} · Used 1 / 100`);
  expect(screen.getByRole('link', { name: 'Open OFF in Medusa Admin' })).toBe(screen.getByTestId('coupon-open-OFF'));
});

describe('CouponsTable', () => {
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

  it('shows phone rows in route order with their type, expiry and amount', () => {
    setWindowWidth(390, 844);
    render(<CouponsTable coupons={coupons} />);
    const list = within(screen.getByTestId('coupons-phone-list'));
    expect(screen.queryByTestId('coupons-table')).toBeNull();
    const rows = list.getAllByTestId(/^coupon-row-/);
    expect(rows.map((row) => row.getAttribute('data-testid'))).toEqual(['coupon-row-SAVE10', 'coupon-row-FLAT5']);
    const save = within(rows[0]);
    const flat = within(rows[1]);
    expect(save.getByTestId('coupon-line-SAVE10-code').textContent).toBe('SAVE10');
    expect(save.getByTestId('coupon-line-SAVE10-type').textContent).toBe(`Percentage · Expires ${formatShortDay(endsAt)}`);
    expect(save.getByTestId('coupon-line-SAVE10-amount').textContent).toBe('10%');
    expect(flat.getByTestId('coupon-line-FLAT5-type').textContent).toBe('Fixed amount');
    expect(flat.getByTestId('coupon-line-FLAT5-amount').textContent).toBe('€5.00');
    expect(list.queryByText('Active')).toBeNull();
  });

  it('shows only the coupon type on the detail line when Expires is off', () => {
    setWindowWidth(390, 844);
    render(<CouponsTable coupons={coupons} columns={{ ...DEFAULT_COUPON_COLUMNS, expires: false }} />);
    expect(screen.getByTestId('coupon-line-SAVE10-type').textContent).toBe('Percentage');
    expect(screen.getByTestId('coupon-line-FLAT5-type').textContent).toBe('Fixed amount');
    expect(screen.queryByText(/Expires/)).toBeNull();
  });

  it('shows only the expiry when amount and type are hidden', () => {
    setWindowWidth(390, 844);
    render(<CouponsTable coupons={coupons} columns={{ ...DEFAULT_COUPON_COLUMNS, amount: false, type: false }} />);
    expect(screen.queryAllByTestId(/^coupon-line-.*-amount$/)).toHaveLength(0);
    expect(screen.getByTestId('coupon-line-SAVE10-type').textContent).toBe(`Expires ${formatShortDay(endsAt)}`);
    expect(screen.queryByTestId('coupon-line-FLAT5-type')).toBeNull();
  });

  it('shows the table instead of phone rows on a wide window', () => {
    setWindowWidth(1024, 768);
    render(<CouponsTable coupons={coupons} />);
    expect(screen.getByTestId('coupons-table')).toBeTruthy();
    expect(screen.queryByTestId('coupons-phone-list')).toBeNull();
  });
});
