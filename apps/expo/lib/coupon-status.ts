import type { CouponListing } from './store-coupons';

export type CouponStatusLabel = 'Active' | 'Draft' | 'Inactive' | 'Scheduled' | 'Expired' | 'Used up' | 'Unavailable';
export const COUPON_STATUS_OPTIONS: readonly CouponStatusLabel[] = ['Active', 'Scheduled', 'Expired', 'Used up', 'Unavailable', 'Inactive', 'Draft'];

export function couponStatus(coupon: CouponListing, now = Date.now()): { label: CouponStatusLabel; variant: 'ok' | 'info' | 'muted' } {
  if (coupon.usable) return { label: 'Active', variant: 'ok' };
  if (coupon.status === 'draft') return { label: 'Draft', variant: 'muted' };
  if (coupon.status === 'inactive') return { label: 'Inactive', variant: 'muted' };
  if (coupon.startsAt && Date.parse(coupon.startsAt) > now) return { label: 'Scheduled', variant: 'info' };
  if (coupon.endsAt && Date.parse(coupon.endsAt) <= now) return { label: 'Expired', variant: 'muted' };
  if (coupon.usage?.limit && coupon.usage.limit > 0 && coupon.usage.used >= coupon.usage.limit) return { label: 'Used up', variant: 'muted' };
  // Not usable for a reason the listing doesn't carry: a spending budget that ran out, or a budget the plugin doesn't know.
  return { label: 'Unavailable', variant: 'muted' };
}
