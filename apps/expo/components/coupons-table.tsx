import { Pressable, ScrollView, View, useWindowDimensions } from 'react-native';
import { ChevronRightIcon, StatusBadge, Table, TableBody, TableCell, TableHead, TableHeader, TableRow, Text as TableText } from '@tallyui/components';
import { formatMoney } from '@tallyui/core';
import { COUPON_COLUMNS, DEFAULT_COUPON_COLUMNS, type CouponColumnSettings } from '../lib/coupon-columns';
import { formatShortDay } from '../lib/format-date';
import type { CouponListing, StoreCoupon } from '../lib/store-coupons';
import { AppText as Text } from './app-text';
import { PHONE_BREAKPOINT } from './orders-table';

const HEAD_CLASS: Partial<Record<keyof CouponColumnSettings, string>> = { active: 'w-28 flex-none', description: 'flex-[2]' };

const couponTypeLabel = (coupon: StoreCoupon) => coupon.type === 'percentage' ? 'Percentage' : 'Fixed amount';

/** The Amount cell, formatted as the Add Discount sheet formats a listed code (cart-add-menu.tsx). */
export function couponAmount({ type, value, currency }: StoreCoupon): string {
  if (type === 'percentage') return `${value}%`;
  // The reader keeps a fixed code only with its currency.
  return currency === null ? '' : formatMoney({ amount: value, currency }) ?? '';
}

export function couponStatus(coupon: CouponListing, now = Date.now()): { label: string; variant: 'ok' | 'info' | 'muted' } {
  if (coupon.usable) return { label: 'Active', variant: 'ok' };
  if (coupon.status === 'draft') return { label: 'Draft', variant: 'muted' };
  if (coupon.status === 'inactive') return { label: 'Inactive', variant: 'muted' };
  if (coupon.startsAt && Date.parse(coupon.startsAt) > now) return { label: 'Scheduled', variant: 'info' };
  return { label: 'Expired', variant: 'muted' };
}

export function couponUsage({ usage }: CouponListing): string {
  return usage === null ? '' : usage.limit ? `${usage.used} / ${usage.limit}` : `${usage.used}`;
}

// Rows keep the route's order (by code).
export function CouponsTable({ coupons, columns = DEFAULT_COUPON_COLUMNS, onOpen }: {
  coupons: CouponListing[]; columns?: CouponColumnSettings; onOpen?: (coupon: CouponListing) => void;
}) {
  const phone = useWindowDimensions().width < PHONE_BREAKPOINT;
  if (coupons.length === 0) return null;
  const openLink = (coupon: CouponListing) => onOpen && coupon.id !== null && <Pressable testID={`coupon-open-${coupon.code}`}
    accessibilityRole="link" accessibilityLabel={`Open ${coupon.code} in Medusa Admin`} onPress={() => onOpen(coupon)}
    className="min-h-11 min-w-11 items-center justify-center"><ChevronRightIcon size={20} /></Pressable>;
  if (phone) return <View testID="coupons-phone-list">{coupons.map((coupon) => {
    const line = `coupon-line-${coupon.code}`;
    const amount = couponAmount(coupon);
    const type = couponTypeLabel(coupon);
    const expires = columns.expires && coupon.endsAt ? `Expires ${formatShortDay(coupon.endsAt)}` : '';
    const { label } = couponStatus(coupon);
    const usage = columns.usage && couponUsage(coupon);
    const detail = [label !== 'Active' && label, columns.type && type, expires, usage && `Used ${usage}`].filter(Boolean).join(' · ');
    return <View key={coupon.code} testID={`coupon-row-${coupon.code}`} accessibilityLabel={[coupon.code, amount, type].filter(Boolean).join(', ')}
      className="flex-row items-center gap-3 border-b border-border px-4 py-3">
      <View className="min-w-0 flex-1">
        <Text testID={`${line}-code`} numberOfLines={1} className="text-foreground">{coupon.code}</Text>
        {detail ? <Text testID={`${line}-type`} className="text-sm text-muted-foreground">{detail}</Text> : null}
      </View>
      {columns.amount && <Text testID={`${line}-amount`} className="shrink-0 tabular-nums text-foreground">{amount}</Text>}
      {openLink(coupon)}
    </View>;
  })}</View>;
  return <ScrollView horizontal contentContainerClassName="grow">
    <Table testID="coupons-table" className="min-w-[840px] w-full">
      <TableHeader><TableRow>
        {COUPON_COLUMNS.filter(({ id }) => id === 'code' || columns[id]).map(({ id, label }) => <TableHead key={id} className={HEAD_CLASS[id] ?? (id === 'amount' || id === 'usage' ? 'items-end' : undefined)}>
          <TableText className={id === 'amount' || id === 'usage' ? 'text-right' : undefined}>{label}</TableText>
        </TableHead>)}
        {onOpen && coupons.some(coupon => coupon.id !== null) && <TableHead className="w-11 flex-none" />}
      </TableRow></TableHeader>
      <TableBody>{coupons.map((coupon) => {
        const cell = `coupon-cell-${coupon.code}`;
        const link = openLink(coupon);
        return <TableRow key={coupon.code} testID={`coupon-row-${coupon.code}`}>
          {columns.active && <TableCell testID={`${cell}-active`} className={HEAD_CLASS.active}><StatusBadge {...couponStatus(coupon)} /></TableCell>}
          <TableCell testID={`${cell}-code`}><Text className="text-foreground">{coupon.code}</Text></TableCell>
          {columns.amount && <TableCell testID={`${cell}-amount`} className="items-end">
            <Text className="text-right tabular-nums text-foreground">{couponAmount(coupon)}</Text>
          </TableCell>}
          {columns.type && <TableCell testID={`${cell}-type`}>
            <Text className="text-foreground">{couponTypeLabel(coupon)}</Text>
          </TableCell>}
          {columns.description && <TableCell testID={`${cell}-description`} className={HEAD_CLASS.description}>
            <Text className="text-foreground">{coupon.label ?? ''}</Text>
          </TableCell>}
          {columns.usage && <TableCell testID={`${cell}-usage`} className="items-end">
            <Text className="text-right tabular-nums text-foreground">{couponUsage(coupon)}</Text>
          </TableCell>}
          {columns.expires && <TableCell testID={`${cell}-expires`}>
            <Text className="text-foreground">{coupon.endsAt === null ? '' : formatShortDay(coupon.endsAt)}</Text>
          </TableCell>}
          {link && <TableCell className="w-11 flex-none items-center">{link}</TableCell>}
        </TableRow>;
      })}</TableBody>
    </Table>
  </ScrollView>;
}
