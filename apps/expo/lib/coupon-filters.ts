import type { DayRange, StoreDay } from '@tallyui/pos';
import type { StoreCoupon } from './store-coupons';

export type CouponFilters = { type?: StoreCoupon['type']; expires?: DayRange };
export const COUPON_TYPE_OPTIONS: readonly { value: StoreCoupon['type']; label: string }[] = [
  { value: 'percentage', label: 'Percentage' }, { value: 'fixed', label: 'Fixed amount' },
];

export function couponEndDay(endsAt: string): StoreDay {
  const date = new Date(endsAt);
  if (Number.isNaN(date.getTime())) return '';
  return `${String(date.getFullYear()).padStart(4, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function filterCoupons<T extends StoreCoupon>(coupons: readonly T[], filters: CouponFilters): T[] {
  return coupons.filter(coupon => {
    if (filters.type && coupon.type !== filters.type) return false;
    if (!filters.expires) return true;
    const day = coupon.endsAt && couponEndDay(coupon.endsAt);
    return !!day && day >= filters.expires.from && day <= filters.expires.to;
  });
}

export function activeCouponFilters(filters: CouponFilters): number {
  return Number(!!filters.type) + Number(!!filters.expires);
}
