import { View } from 'react-native';
import { AppText as Text } from './app-text';
import { formatMoney, type PaymentMethodDescriptor } from '@tallyui/core';
import type { useSale } from '@tallyui/pos';
import { payBackCuts } from '../lib/change-due';

export function TenderPayBack({ order, methods }: {
  order: ReturnType<typeof useSale>['order']; methods: readonly PaymentMethodDescriptor[];
}) {
  const cuts = payBackCuts(order, methods);
  if (!cuts.length) return null;
  const money = (amount: number) => ({ amount, currency: order.currency });
  return <View className="px-3 pb-3">
    {cuts.map(({ kind, amountMinor, title }, index) => <Text key={index} testID={`tender-summary-pay-back-${index}`} className="text-foreground">
      {kind === 'cash_returned' ? `Return ${formatMoney(money(amountMinor))} in cash` : `Refund ${formatMoney(money(amountMinor))} to ${title || 'this payment method'}`}
    </Text>)}
  </View>;
}
