import type { CouponListing } from './store-coupons';

export type CouponStatusLabel = 'Active' | 'Draft' | 'Inactive' | 'Scheduled' | 'Expired';
export const COUPON_STATUS_OPTIONS: readonly CouponStatusLabel[] = ['Active', 'Scheduled', 'Expired', 'Inactive', 'Draft'];

export function couponStatus(coupon: CouponListing, now = Date.now()): { label: CouponStatusLabel; variant: 'ok' | 'info' | 'muted' } {
  if (coupon.usable) return { label: 'Active', variant: 'ok' };
  if (coupon.status === 'draft') return { label: 'Draft', variant: 'muted' };
  if (coupon.status === 'inactive') return { label: 'Inactive', variant: 'muted' };
  if (coupon.startsAt && Date.parse(coupon.startsAt) > now) return { label: 'Scheduled', variant: 'info' };
  return { label: 'Expired', variant: 'muted' };
}
