import { ScrollView } from 'react-native';
import { StatusBadge, Table, TableBody, TableCell, TableHead, TableHeader, TableRow, Text as TableText } from '@tallyui/components';
import { formatMoney } from '@tallyui/core';
import { formatShortDay } from '../lib/format-date';
import type { StoreCoupon } from '../lib/store-coupons';
import { AppText as Text } from './app-text';

const HEADS = ['Active', 'Code', 'Amount', 'Type', 'Description', 'Expires'] as const;
const HEAD_CLASS: Partial<Record<(typeof HEADS)[number], string>> = { Active: 'w-28 flex-none', Description: 'flex-[2]' };

/** The Amount cell, formatted as the Add Discount sheet formats a listed code (cart-add-menu.tsx). */
export function couponAmount({ type, value, currency }: StoreCoupon): string {
  if (type === 'percentage') return `${value}%`;
  // The reader keeps a fixed code only with its currency.
  return currency === null ? '' : formatMoney({ amount: value, currency }) ?? '';
}

// v2's coupons table, read-only: the route lists only usable codes, so every row is Active and none opens an editor.
// Rows keep the route's order (by code).
export function CouponsTable({ coupons }: { coupons: StoreCoupon[] }) {
  if (coupons.length === 0) return null;
  return <ScrollView horizontal contentContainerClassName="grow">
    <Table testID="coupons-table" className="min-w-[840px] w-full">
      <TableHeader><TableRow>
        {HEADS.map((label) => <TableHead key={label} className={HEAD_CLASS[label] ?? (label === 'Amount' ? 'items-end' : undefined)}>
          <TableText className={label === 'Amount' ? 'text-right' : undefined}>{label}</TableText>
        </TableHead>)}
      </TableRow></TableHeader>
      <TableBody>{coupons.map((coupon) => {
        const cell = `coupon-cell-${coupon.code}`;
        return <TableRow key={coupon.code} testID={`coupon-row-${coupon.code}`}>
          <TableCell testID={`${cell}-active`} className={HEAD_CLASS.Active}><StatusBadge variant="ok" label="Active" /></TableCell>
          <TableCell testID={`${cell}-code`}><Text className="text-foreground">{coupon.code}</Text></TableCell>
          <TableCell testID={`${cell}-amount`} className="items-end">
            <Text className="text-right tabular-nums text-foreground">{couponAmount(coupon)}</Text>
          </TableCell>
          <TableCell testID={`${cell}-type`}>
            <Text className="text-foreground">{coupon.type === 'percentage' ? 'Percentage' : 'Fixed amount'}</Text>
          </TableCell>
          <TableCell testID={`${cell}-description`} className={HEAD_CLASS.Description}>
            <Text className="text-foreground">{coupon.label ?? ''}</Text>
          </TableCell>
          <TableCell testID={`${cell}-expires`}>
            <Text className="text-foreground">{coupon.endsAt === null ? '' : formatShortDay(coupon.endsAt)}</Text>
          </TableCell>
        </TableRow>;
      })}</TableBody>
    </Table>
  </ScrollView>;
}
