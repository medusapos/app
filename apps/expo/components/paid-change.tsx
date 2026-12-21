// v2's settled paid-screen headline: a tick, the change or amount paid, and the paid-with line. Screen only.
import type { JSX } from 'react';
import { View } from 'react-native';
import { CheckIcon, Text } from '@tallyui/components';
import { formatMoney, type PaymentMethodDescriptor } from '@tallyui/core';
import { buildReceiptData, capturedMinor, type PosOrder, type SentOrder } from '@tallyui/pos';
import { changeDueMinor } from '../lib/change-due';

/** What the customer handed over in cash: each cash payment's tendered amount, or its amount when none was keyed. */
export function cashTenderedMinor(payments: PosOrder['payments']): number {
  return payments.filter(payment => payment.method === 'cash')
    .reduce((sum, payment) => sum + (payment.tenderedMinor ?? payment.amountMinor), 0);
}

export function sentPaymentDisplay(posOrder: PosOrder) {
  // TallyUI pos-order/pay-back.ts:40: sentPayments omits legs cut to zero.
  const payments = posOrder.payments.filter(leg => !(leg.amountMinor === 0 && (leg.paidBackMinor ?? 0) > 0));
  const labels = payments.map(payment => payment.method === 'cash' ? 'Cash' : 'Card terminal');
  return { label: [...new Set(labels)].join(' + '), count: payments.length > 1 ? ` · ${payments.length} payments` : '' };
}

export function PaidChange({ order, posOrder, methods }: { order: SentOrder; posOrder: PosOrder; methods: readonly PaymentMethodDescriptor[] }): JSX.Element {
  const receipt = buildReceiptData(order, { storeName: '', paymentMethods: methods }, posOrder);
  const change = receipt.paidBack ? receipt.changeDueMinor : changeDueMinor(order);
  const money = (amount: number) => formatMoney({ amount, currency: order.currency });
  const paid = `Paid ${money(capturedMinor(posOrder.payments))}`;
  const { label, count } = sentPaymentDisplay(posOrder);
  const line = change > 0 ? `${paid} · tendered ${money(cashTenderedMinor(posOrder.payments))} in cash` : label;
  return <View testID="paid-change-due" className="items-center gap-3">
    {/* The icon strokes in currentColor, so the circle's text-success colours the tick. */}
    <View testID="paid-change-tick" className="h-24 w-24 items-center justify-center rounded-full bg-success/15 text-success">
      <CheckIcon size={40} strokeWidth={3} />
    </View>
    <Text testID="paid-change-figure" accessibilityRole="header" className="text-center text-5xl font-bold tabular-nums text-foreground">
      {change > 0 ? `Change ${money(change)}` : paid}
    </Text>
    {receipt.paidBack?.map((cut, index) => <Text key={index} testID={`paid-pay-back-${index}`} className="text-center">
      {`${cut.kind === 'cash_returned' ? 'Cash returned' : `Refund owed to ${cut.methodTitle ?? 'this payment method'}`} ${money(cut.amountMinor)}`}
    </Text>)}
    <Text testID="paid-change-tendered" className="text-center text-muted-foreground">
      {`${line}${count}`}
    </Text>
  </View>;
}
