// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { CouponsTable } from '../components/coupons-table';
import { DEFAULT_COUPON_COLUMNS } from '../lib/coupon-columns';
import { formatShortDay } from '../lib/format-date';
import type { StoreCoupon } from '../lib/store-coupons';
import { setWindowWidth } from './window-width';

const endsAt = '2026-12-31T00:00:00.000Z';
const coupons: StoreCoupon[] = [
  { code: 'SAVE10', type: 'percentage', value: 10, currency: null, endsAt, label: 'Ten off' },
  { code: 'FLAT5', type: 'fixed', value: 500, currency: 'eur', endsAt: null, label: null },
];

afterEach(cleanup);

describe('CouponsTable', () => {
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
