import type { ReactNode } from 'react';
import { Platform, Pressable, ScrollView, View, useWindowDimensions, type ViewStyle } from 'react-native';
import { ChevronRightIcon, StatusBadge, Table, TableBody, TableCell, TableHead, TableHeader, TableRow, Text as TableText } from '@tallyui/components';
import { formatMoney } from '@tallyui/core';
import { COUPON_COLUMNS, DEFAULT_COUPON_COLUMNS, DEFAULT_COUPON_COLUMN_ORDER, type CouponColumn, type CouponColumnSettings } from '../lib/coupon-columns';
import { couponStatus } from '../lib/coupon-status';
import { formatDayYear, formatShortDay } from '../lib/format-date';
import type { CouponListing, StoreCoupon } from '../lib/store-coupons';
import { AppText as Text } from './app-text';
import { PHONE_BREAKPOINT } from './orders-table';
import { useTableColumnWidths } from './table-column-widths';

// Compact columns keep the open arrow in view on portrait tablets.
const WIDE_TABLE_MIN_WIDTH = 1024;
// A column in `shares` takes that share of the free width and can be resized; the others are fixed by their class.
const WIDE = {
  table: 'min-w-[856px] w-full', active: 'w-32 flex-none', code: undefined, amount: 'items-end', type: undefined,
  description: undefined, usage: 'items-end', expires: undefined, open: 'w-11 flex-none',
  shares: { code: 2, amount: 1, type: 1, description: 2, usage: 1, expires: 1 },
};
const COMPACT = {
  table: 'min-w-[640px] w-full', active: 'w-[108px] flex-none px-2', code: 'px-2',
  amount: 'w-[76px] flex-none px-2 items-end', type: 'w-[104px] flex-none px-2', description: 'px-2',
  usage: 'w-[60px] flex-none px-2 items-end', expires: 'w-[100px] flex-none px-2', open: 'w-11 flex-none px-0',
  shares: { code: 5, description: 3 },
};

const couponTypeLabel = (coupon: StoreCoupon) => coupon.type === 'percentage' ? 'Percentage' : 'Fixed amount';

/** The Amount cell, formatted as the Add Discount sheet formats a listed code (cart-add-menu.tsx). */
export function couponAmount({ type, value, currency }: StoreCoupon): string {
  if (type === 'percentage') return `${value}%`;
  // The reader keeps a fixed code only with its currency.
  return currency === null ? '' : formatMoney({ amount: value, currency }) ?? '';
}

export { couponStatus };

export function couponUsage({ usage }: CouponListing): string {
  return usage === null ? '' : usage.limit ? `${usage.used} / ${usage.limit}` : `${usage.used}`;
}

// Rows keep the route's order (by code).
export function CouponsTable({ coupons, columns = DEFAULT_COUPON_COLUMNS, order = DEFAULT_COUPON_COLUMN_ORDER, onOpen, onFilterType, emptyState }: {
  order?: CouponColumn[];
  emptyState?: ReactNode;
  onFilterType?: (type: StoreCoupon['type']) => void;
  coupons: CouponListing[]; columns?: CouponColumnSettings; onOpen?: (coupon: CouponListing) => void;
}) {
  const { width } = useWindowDimensions();
  const phone = width < PHONE_BREAKPOINT;
  const sizes = width < WIDE_TABLE_MIN_WIDTH ? COMPACT : WIDE;
  const visible = order.filter((id) => id === 'code' || columns[id]);
  const widths = useTableColumnWidths<CouponColumn>('coupons', visible, sizes.shares);
  if (coupons.length === 0 && (phone || emptyState == null)) return emptyState ?? null;
  const openLink = (coupon: CouponListing) => onOpen && coupon.id !== null && <Pressable testID={`coupon-open-${coupon.code}`}
    accessibilityRole="link" accessibilityLabel={`Open ${coupon.code} in Medusa Admin`} onPress={() => onOpen(coupon)}
    className="min-h-11 min-w-11 items-center justify-center"><ChevronRightIcon size={20} /></Pressable>;
  if (phone) return <View testID="coupons-phone-list">{coupons.map((coupon) => {
    const line = `coupon-line-${coupon.code}`;
    const amount = couponAmount(coupon);
    const type = couponTypeLabel(coupon);
    const expires = columns.expires && coupon.endsAt ? `Expires ${formatShortDay(coupon.endsAt)}` : '';
    const usage = columns.usage && couponUsage(coupon);
    const detail = [columns.type && type, columns.amount && amount, expires, usage && `Used ${usage}`].filter(Boolean).join(' · ');
    return <View key={coupon.code} testID={`coupon-row-${coupon.code}`} accessibilityLabel={[coupon.code, amount, type].filter(Boolean).join(', ')}
      className="flex-row items-center gap-3 border-b border-border px-4 py-3">
      <View className="min-w-0 flex-1">
        <Text testID={`${line}-code`} numberOfLines={1} className="font-semibold text-foreground">{coupon.code}</Text>
        {columns.description && coupon.label ? <Text testID={`${line}-description`} numberOfLines={1} className="text-sm text-muted-foreground">{coupon.label}</Text> : null}
        {detail ? <Text testID={`${line}-detail`} numberOfLines={1} className="text-sm text-muted-foreground">{detail}</Text> : null}
      </View>
      {columns.active && <StatusBadge testID={`${line}-active`} {...couponStatus(coupon)} />}
      {openLink(coupon)}
    </View>;
  })}</View>;
  const sticky = Platform.OS === 'web' && width >= 768;
  const table = (
    <Table testID="coupons-table" className={`${sizes.table} ${widths.tableClass}`}>
      <TableHeader style={sticky ? { display: 'contents' } : undefined}>
      <TableRow className={sticky ? 'border-b-2 bg-card web:hover:bg-card' : undefined}
        style={sticky ? { position: 'sticky' as ViewStyle['position'], top: 0, zIndex: 1 } : undefined}>
        {visible.map((id) => {
          const { label } = COUPON_COLUMNS.find((column) => column.id === id)!;
          // A head that can be made narrow stays on one line, as in the other tables.
          return <TableHead key={id} className={sizes[id]} {...widths.head(id, label)}>
            <TableText numberOfLines={id in sizes.shares ? 1 : undefined} className={id === 'amount' || id === 'usage' ? 'text-right' : undefined}>{label}</TableText>
            {widths.handle(id, label)}
          </TableHead>;
        })}
        {onOpen && coupons.some(coupon => coupon.id !== null) && <TableHead className={sizes.open} />}
      </TableRow></TableHeader>
      <TableBody>{coupons.length === 0 ? <View testID="coupons-table-empty" className="items-center py-10">{emptyState}</View> : coupons.map((coupon) => {
        const cell = `coupon-cell-${coupon.code}`;
        const typeLabel = couponTypeLabel(coupon);
        const link = openLink(coupon);
        return <TableRow key={coupon.code} testID={`coupon-row-${coupon.code}`} className="items-center">
          {widths.cells((id) => { switch (id) {
            case 'active': return <TableCell key={id} testID={`${cell}-active`} className={sizes.active}><StatusBadge {...couponStatus(coupon)} /></TableCell>;
            case 'code': return <TableCell key={id} testID={`${cell}-code`} className={sizes.code}>
              <Text numberOfLines={1} className="font-semibold text-foreground">{coupon.code}</Text>
            </TableCell>;
            case 'amount': return <TableCell key={id} testID={`${cell}-amount`} className={sizes.amount}>
              <Text className="text-right tabular-nums text-foreground">{couponAmount(coupon)}</Text>
            </TableCell>;
            case 'type': return <TableCell key={id} testID={`${cell}-type`} className={sizes.type}>
              {onFilterType ? <Pressable testID={`${cell}-type-chip`}
                accessibilityRole="button" focusable accessibilityLabel={`Filter coupons by ${typeLabel}`}
                className="max-w-full self-start rounded-full border border-border px-2 web:focus-visible:outline-2 web:focus-visible:outline-primary web:focus-visible:-outline-offset-2"
                onPress={(event) => { event.stopPropagation?.(); onFilterType(coupon.type); }}>
                <Text numberOfLines={1} className="text-foreground">{typeLabel}</Text>
              </Pressable> : <Text className="text-foreground">{typeLabel}</Text>}
            </TableCell>;
            case 'description': return <TableCell key={id} testID={`${cell}-description`} className={sizes.description}>
              <Text className="text-foreground">{coupon.label ?? ''}</Text>
            </TableCell>;
            case 'usage': return <TableCell key={id} testID={`${cell}-usage`} className={sizes.usage}>
              <Text className="text-right tabular-nums text-foreground">{couponUsage(coupon)}</Text>
            </TableCell>;
            case 'expires': return <TableCell key={id} testID={`${cell}-expires`} className={sizes.expires}>
              <Text numberOfLines={1} className="text-foreground">{formatDayYear(coupon.endsAt)}</Text>
            </TableCell>;
          } })}
          {link && <TableCell className={`${sizes.open} items-center`}>{link}</TableCell>}
        </TableRow>;
      })}</TableBody>
    </Table>
  );
  return sticky ? table : <ScrollView horizontal contentContainerClassName="grow">{table}</ScrollView>;
}
