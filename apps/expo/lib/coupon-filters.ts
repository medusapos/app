import { presetRange, type DatePreset, type DayRange, type StoreDay } from '@tallyui/pos';
import { couponStatus, type CouponStatusLabel } from './coupon-status';
import type { CouponListing, StoreCoupon } from './store-coupons';

export type CouponFilters = { status?: CouponStatusLabel; type?: StoreCoupon['type']; expires?: DayRange };
export const COUPON_TYPE_OPTIONS: readonly { value: StoreCoupon['type']; label: string }[] = [
  { value: 'percentage', label: 'Percentage' }, { value: 'fixed', label: 'Fixed amount' },
];

// Copy of TU's PRESET_LABELS; swap when TU exports it.
export const COUPON_DATE_PRESET_LABELS: Record<DatePreset, string> = {
  today: 'Today', yesterday: 'Yesterday', thisWeek: 'This Week',
  lastWeek: 'Last Week', thisMonth: 'This Month', lastMonth: 'Last Month',
};

export function expiresPillLabel({ from, to }: DayRange, now: Date = new Date(), locale?: string): string {
  const format = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', timeZone: 'UTC' });
  const start = new Date(`${from}T00:00:00Z`);
  if (from === to) {
    if (from === presetRange('today', now, 'device').from) return COUPON_DATE_PRESET_LABELS.today;
    if (from === presetRange('yesterday', now, 'device').from) return COUPON_DATE_PRESET_LABELS.yesterday;
    return format.format(start);
  }
  const end = format.format(new Date(`${to}T00:00:00Z`));
  if (from.slice(0, 7) === to.slice(0, 7)) {
    const [first, ...suffix] = format.formatToParts(start);
    if (first.type === 'day' && end.endsWith(suffix.map(part => part.value).join(''))) return `${first.value}–${end}`;
  }
  return `${format.format(start)} – ${end}`;
}

export function couponEndDay(endsAt: string): StoreDay {
  const date = new Date(endsAt);
  if (Number.isNaN(date.getTime())) return '';
  return `${String(date.getFullYear()).padStart(4, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function filterCoupons<T extends StoreCoupon>(coupons: readonly T[], filters: CouponFilters, now = Date.now()): T[] {
  return coupons.filter(coupon => {
    if (filters.status && (!('usable' in coupon) || couponStatus(coupon as T & CouponListing, now).label !== filters.status)) return false;
    if (filters.type && coupon.type !== filters.type) return false;
    if (!filters.expires) return true;
    const day = coupon.endsAt && couponEndDay(coupon.endsAt);
    return !!day && day >= filters.expires.from && day <= filters.expires.to;
  });
}

export function activeCouponFilters(filters: CouponFilters): number {
  return Number(!!filters.status) + Number(!!filters.type) + Number(!!filters.expires);
}
