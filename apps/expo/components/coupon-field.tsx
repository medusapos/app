import { useState, type JSX } from 'react';
import { View } from 'react-native';
import { Button, Text } from '@tallyui/components';
import { formatMoney, type ServerCapabilities } from '@tallyui/core';
import { type Order, type useSale } from '@tallyui/pos';
import { DiscountChip } from './discount-chip';

type Sale = ReturnType<typeof useSale>;

/** Whether the till offers coupons: the same rule useSale applies (capabilities.coupons and order.create v6+). */
export function couponsEnabled(capabilities: ServerCapabilities | undefined): boolean {
  return capabilities?.coupons === true && (capabilities.orderCreate ?? 1) >= 6;
}

/** Σ order.display.coupons[].amountMinor (0 when none): the Cart's couponDiscountMinor. */
export function couponDiscountMinor(order: Order): number {
  return (order.display.coupons ?? []).reduce((sum, coupon) => sum + coupon.amountMinor, 0);
}

export function CouponRow({ code, amountMinor, currency, testID, onRemove }: {
  code: string;
  amountMinor: number;
  currency: Order['currency'];
  testID: string;
  onRemove?: () => void;
}): JSX.Element {
  return <View testID={testID} className="flex-row items-center justify-between gap-2">
    <DiscountChip label={code.toUpperCase()} removeLabel={`Remove coupon ${code.toUpperCase()}`} onRemove={onRemove} />
    <Text className="text-foreground shrink-0">−{formatMoney({ amount: amountMinor, currency })}</Text>
  </View>;
}

/** Applied coupons, repricing status and removal refusals under Subtotal. */
export function AppliedCoupons({ sale, readOnly = false }: { sale: Sale; readOnly?: boolean }): JSX.Element | null {
  const [message, setMessage] = useState<string | null>(null);
  // #1009: a refusal belongs to the coupons it was shown for; a change of the applied codes or amounts clears it.
  const coupons = JSON.stringify(sale.order.display.coupons?.map(({ code, amountMinor }) => [code, amountMinor]) ?? []);
  const [messageCoupons, setMessageCoupons] = useState(coupons);
  if (messageCoupons !== coupons) { setMessageCoupons(coupons); setMessage(null); }
  if (!sale.order.display.coupons?.length && (readOnly || (!sale.couponsRepricing && !sale.order.couponPricesStale && message === null))) return null;
  return <View testID="applied-coupons" className="gap-2">
    {sale.order.display.coupons?.map(({ code, amountMinor }) => <CouponRow key={code} testID={`coupon-row-${code}`}
      code={code} amountMinor={amountMinor} currency={sale.order.currency}
      onRemove={readOnly ? undefined : () => setMessage(sale.removeCoupon(code))} />)}
    {!readOnly && sale.couponsRepricing ? <Text className="text-muted-foreground">Checking coupon prices…</Text> : null}
    {!readOnly && sale.order.couponPricesStale && !sale.couponsRepricing ? <Button variant="outline" testID="coupon-reprice"
      onPress={() => { void sale.repriceCoupons(); }}><Text>Check coupons again</Text></Button> : null}
    {!readOnly && message !== null ? <Text accessibilityRole="alert" className="text-destructive">{message}</Text> : null}
  </View>;
}
