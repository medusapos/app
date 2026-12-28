import { Pressable, Text } from 'react-native';
import { Loader } from '@tallyui/components';
import { formatMoney } from '@tallyui/core';
import type { RefundCheck } from '../lib/refund-checks';

export const REFUND_CHECKS_TITLE = 'Card refunds to check';
export const REFUND_CHECK_MANAGER_TEXT = "A manager must settle this with the store's refund tools";
export const REFUND_CHECK_KIND_TEXT = { stripe_more: 'Stripe refunded more than the store recorded', stripe_less: 'Stripe refunded less than the store recorded' };

export function RefundChecksBlock({ checks, onOpen, formatDate, busyPaymentId, failedPaymentId }: {
  checks: RefundCheck[]; onOpen: (check: RefundCheck) => void; formatDate: (iso: string) => string;
  busyPaymentId?: string; failedPaymentId?: string }) {
  if (!checks.length) return null;
  return <><Text accessibilityRole="header" className="text-xl font-semibold text-foreground">{REFUND_CHECKS_TITLE}</Text>
    {checks.map(check => {
      const money = (amount: number) => formatMoney({ amount, currency: check.currency.toUpperCase() }) ?? '';
      const busy = check.paymentId === busyPaymentId;
      return <Pressable key={check.paymentId} testID="refund-check-row" accessibilityRole="button" accessibilityLabel={`Open order ${check.reference}`}
        disabled={busy} aria-busy={busy || undefined} accessibilityState={busy ? { busy: true, disabled: true } : undefined}
        onPress={() => onOpen(check)} className="gap-1 rounded-lg border border-border bg-card p-4">
        <Text className="font-semibold text-foreground">Order #{check.reference} · {REFUND_CHECK_KIND_TEXT[check.kind]}</Text>
        <Text className="text-sm text-muted-foreground">Stripe {money(check.stripeMinor)} · Store {money(check.medusaMinor)} · Checked {formatDate(check.checkedAt)}</Text>
        <Text className="text-sm text-foreground">{REFUND_CHECK_MANAGER_TEXT}</Text>
        {busy && <Loader size="sm" testID="refund-check-loader" />}
        {check.paymentId === failedPaymentId && <Text role="alert" testID="refund-check-error">Couldn't open this order. Try again.</Text>}
      </Pressable>;
    })}</>;
}
