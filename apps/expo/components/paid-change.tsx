// v2's paid-screen change header: a tick, the change as a heading, and what was paid and tendered. Screen only.
import type { JSX } from 'react';
import { View } from 'react-native';
import { Path } from 'react-native-svg';
import { Text, createSvgIcon } from '@tallyui/components';
import { formatMoney, type PaymentMethodDescriptor } from '@tallyui/core';
import { buildReceiptData, capturedMinor, type PosOrder, type SentOrder } from '@tallyui/pos';
import { changeDueMinor } from '../lib/change-due';

const TickIcon = createSvgIcon('TickIcon', () => <Path d="M5 12l5 5l10 -10" />);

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
  const tenderedMinor = cashTenderedMinor(posOrder.payments);
  const paid = `Paid ${money(capturedMinor(posOrder.payments))}`;
  const sent = receipt.paidBack && change === 0 ? sentPaymentDisplay(posOrder) : undefined;
  return <View testID="paid-change-due" className="items-center gap-3">
    {/* The icon strokes in currentColor, so the circle's text-success colours the tick. */}
    <View testID="paid-change-tick" className="h-24 w-24 items-center justify-center rounded-full bg-success/15 text-success">
      <TickIcon size={40} strokeWidth={3} />
    </View>
    <Text testID="paid-change-figure" accessibilityRole="header" className="text-5xl font-bold text-foreground">
      {sent ? paid : `Change ${money(change)}`}
    </Text>
    {receipt.paidBack?.map((cut, index) => <Text key={index} testID={`paid-pay-back-${index}`}>
      {`${cut.kind === 'cash_returned' ? 'Cash returned' : `Refund owed to ${cut.methodTitle ?? 'this payment method'}`} ${money(cut.amountMinor)}`}
    </Text>)}
    <Text testID="paid-change-tendered" className="text-muted-foreground">
      {sent ? `${sent.label}${sent.count}` : `${paid} · tendered ${money(tenderedMinor)} in cash`}
    </Text>
  </View>;
}
