import { describe, expect, it } from 'vitest';
import { DATE_PRESETS } from '@tallyui/pos';
import { activeCouponFilters, COUPON_DATE_PRESET_LABELS, couponEndDay, expiresPillLabel, filterCoupons } from '../lib/coupon-filters';
import type { CouponListing, StoreCoupon } from '../lib/store-coupons';

const percentage: StoreCoupon = { code: 'SAVE10', type: 'percentage', label: null, value: 10, currency: null, endsAt: null };
const fixed: StoreCoupon = { code: 'FLAT5', type: 'fixed', label: null, value: 500, currency: 'eur', endsAt: '2026-12-31T12:00:00' };
const expires = { from: '2026-12-30', to: '2026-12-31' };

describe('coupon filters', () => {
  const active: CouponListing = { ...percentage, id: 'promo_1', usable: true, status: 'active', startsAt: null, usage: null };

  it.each([
    ['en-GB', '9 Dec', '1–11 Dec', '28 Nov – 3 Dec'],
    ['en-US', 'Dec 9', 'Dec 1 – Dec 11', 'Nov 28 – Dec 3'],
  ])('labels expiry ranges in %s relative to the device day', (locale, day, sameMonth, acrossMonths) => {
    const now = new Date(2026, 11, 11, 0, 15);
    const label = (from: string, to = from) => expiresPillLabel({ from, to }, now, locale);
    expect(label('2026-12-11')).toBe('Today');
    expect(label('2026-12-10')).toBe('Yesterday');
    expect(label('2026-12-09')).toBe(day);
    expect(label('2026-12-01', '2026-12-11')).toBe(sameMonth);
    expect(label('2026-11-28', '2026-12-03')).toBe(acrossMonths);
  });

  it('uses the device language when no locale is supplied', () => {
    const date = new Date('2026-12-09T00:00:00Z');
    const expected = date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' });
    expect(expiresPillLabel({ from: '2026-12-09', to: '2026-12-09' }, new Date(2026, 11, 11))).toBe(expected);
  });

  it('lists expiry preset labels in DATE_PRESETS order', () => {
    expect(Object.keys(COUPON_DATE_PRESET_LABELS)).toEqual(DATE_PRESETS);
    expect(Object.values(COUPON_DATE_PRESET_LABELS)).toEqual(['Today', 'Yesterday', 'This Week', 'Last Week', 'This Month', 'Last Month']);
  });

  it('keeps only listings whose status badge matches, and no plain store coupon', () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    const inactive: CouponListing = { ...active, usable: false, status: 'inactive' };
    const unavailable = { ...active, usable: false };
    const expired = { ...unavailable, endsAt: '2025-12-31T00:00:00Z' };
    const usedUp = { ...unavailable, usage: { used: 5, limit: 5 } };
    const scheduled = { ...unavailable, startsAt: '2026-02-01T00:00:00Z' };
    const coupons = [active, inactive, scheduled, expired, usedUp, unavailable, percentage];
    expect(filterCoupons(coupons, { status: 'Active' }, now)).toEqual([active]);
    expect(filterCoupons(coupons, { status: 'Inactive' }, now)).toEqual([inactive]);
    expect(filterCoupons(coupons, { status: 'Scheduled' }, now)).toEqual([scheduled]);
    expect(filterCoupons(coupons, { status: 'Expired' }, now)).toEqual([expired]);
    expect(filterCoupons(coupons, { status: 'Used up' }, now)).toEqual([usedUp]);
    expect(filterCoupons(coupons, { status: 'Unavailable' }, now)).toEqual([unavailable]);
  });

  it('requires the status and the type to match together', () => {
    const activeFixed = { ...active, ...fixed };
    const coupons = [active, activeFixed, { ...activeFixed, usable: false }];
    expect(filterCoupons(coupons, { status: 'Active', type: 'fixed' })).toEqual([activeFixed]);
  });

  it('counts the status filter once', () => {
    expect(activeCouponFilters({ status: 'Draft' })).toBe(1);
    expect(activeCouponFilters({ status: 'Draft', type: 'fixed', expires })).toBe(3);
  });

  it('keeps the selected type, or all coupons in order with no filter', () => {
    const coupons = [percentage, fixed];
    expect(filterCoupons(coupons, { type: 'percentage' })).toEqual([percentage]);
    expect(filterCoupons(coupons, { type: 'fixed' })).toEqual([fixed]);
    expect(filterCoupons(coupons, {})).toEqual(coupons);
  });

  it('includes both end days in local time and excludes missing or invalid dates', () => {
    const first = { ...fixed, code: 'FIRST', endsAt: '2026-12-30T00:01:00' };
    const last = { ...fixed, code: 'LAST', endsAt: '2026-12-31T23:59:00' };
    const before = { ...fixed, endsAt: '2026-12-29T23:59:00' };
    const after = { ...fixed, endsAt: '2027-01-01T00:01:00' };
    const invalid = { ...fixed, endsAt: 'invalid' };
    expect(couponEndDay(invalid.endsAt)).toBe('');
    expect(filterCoupons([before, first, percentage, last, after, invalid], { expires })).toEqual([first, last]);
  });

  it('requires both the selected type and the expiry range to match', () => {
    const ending = { ...percentage, endsAt: fixed.endsAt };
    expect(filterCoupons([percentage, fixed, ending], { type: 'percentage', expires })).toEqual([ending]);
  });

  it('counts each active filter once', () => {
    expect(activeCouponFilters({})).toBe(0);
    expect(activeCouponFilters({ expires })).toBe(1);
    expect(activeCouponFilters({ type: 'fixed' })).toBe(1);
    expect(activeCouponFilters({ type: 'fixed', expires })).toBe(2);
  });
});
