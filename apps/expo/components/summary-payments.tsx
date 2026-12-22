import type { JSX, ReactNode } from 'react';
import { View } from 'react-native';
import { OrderSummaryLine, Text, useT } from '@tallyui/components';
import { formatMoney } from '@tallyui/core';
import type { PaymentLegStatus } from '@tallyui/pos';

export type SummaryPayment = {
  id: string; label: string; amountMinor: number;
  time?: string;
  tenderedMinor?: number; changeMinor?: number;
  /** Shown beside the amount (ledger label and tone) only when given. */
  status?: PaymentLegStatus;
  /** v2's muted "Recorded offline" line under the payment, while the sale is awaiting the store. */
  recordedOffline?: boolean;
};

// The tender pane's ledger tones (TallyUI TenderPane) as v2's status dot, so the summary and the ledger agree.
const STATUS_TONE: Record<PaymentLegStatus, string> = {
  pending: 'bg-muted-foreground', authorized: 'bg-success', captured: 'bg-success',
  failed: 'bg-destructive', voided: 'bg-muted-foreground',
};

/** The Payments block shared by the paid screen's summary and the tender's order summary, then Total, Paid (and Remaining). */
export function SummaryPayments({ currency, payments, totalMinor, paidMinor, remainingMinor, changeMinor, testID }: {
  currency: string;
  payments: readonly SummaryPayment[];
  totalMinor: number;
  paidMinor: number;
  /** Rendered as a bold "Remaining" row only when given. */
  remainingMinor?: number;
  /** Rendered as a "Change" row only when given and above zero. */
  changeMinor?: number;
  testID?: string;
}): JSX.Element {
  const money = (amount: number) => formatMoney({ amount, currency })!;
  return <View testID={testID} className="gap-3">
    <Text className="font-semibold text-foreground">Payments</Text>
    {payments.length > 0 && <View>
      {payments.map(payment => <View key={payment.id} className="border-b border-border py-2">
        <SummaryPaymentRow payment={payment} currency={currency} />
      </View>)}
    </View>}
    <OrderSummaryLine testID="summary-total" label="Total" amount={money(totalMinor)} />
    <OrderSummaryLine testID="summary-paid" label="Paid" amount={money(paidMinor)} />
    {remainingMinor !== undefined && <OrderSummaryLine testID="summary-remaining" label="Remaining" bold amount={money(remainingMinor)} />}
    {changeMinor !== undefined && changeMinor > 0 && <OrderSummaryLine testID="summary-change" label="Change" amount={money(changeMinor)} />}
  </View>;
}

export function SummaryPaymentRow({ payment, currency, testIDPrefix = 'summary-payment', capturedLabel, section, children }: {
  payment: SummaryPayment; currency: string; testIDPrefix?: string; capturedLabel?: string; children?: ReactNode;
  /** The order sheets' ruled row (v2 ledger-pane.tsx); without it, the paid screen's and the tender's summary row. */
  section?: boolean;
}): JSX.Element {
  const t = useT();
  const money = (amount: number) => formatMoney({ amount, currency })!;
  const testID = `${testIDPrefix}-${payment.id}`;
  const detailClass = section ? 'text-xs text-muted-foreground' : 'text-muted-foreground';
  return (
    <View testID={testID} className={section ? 'gap-1 border-b border-border py-2' : 'gap-1'}>
      <View className="flex-row items-center gap-3">
        {payment.status === 'voided' ? <View className="flex-1 flex-row items-center justify-between">
          {/* v2's cancelled row: label and amount struck through (class for web, style for native, as TU's ledger). */}
          <Text testID={`${testID}-label`} style={{ textDecorationLine: 'line-through' }}
            className={section ? 'flex-1 text-base font-medium text-muted-foreground line-through' : 'text-sm text-muted-foreground line-through'}>{payment.label}</Text>
          <Text testID={`${testID}-amount`} style={{ textDecorationLine: 'line-through' }}
            className={section ? 'text-sm tabular-nums text-muted-foreground line-through' : 'text-sm line-through'}>{money(payment.amountMinor)}</Text>
        </View> : section ? <>
          <Text className="flex-1 text-base font-medium text-foreground">{payment.label}</Text>
          <Text className="text-sm tabular-nums text-foreground">{money(payment.amountMinor)}</Text>
        </> : <View className="flex-1 flex-row items-center justify-between">
          <Text className="font-semibold text-foreground">{payment.label}</Text>
          <Text className="text-sm tabular-nums">{money(payment.amountMinor)}</Text>
        </View>}
        {payment.status === 'voided' ? <Text testID={`${testID}-status`}
          className="text-sm text-muted-foreground">{t('pos_checkout.cancelled')}</Text>
          : payment.status !== undefined && <View className="flex-row items-center gap-1">
          <View className={`h-2 w-2 rounded-full ${STATUS_TONE[payment.status]}`} />
          <Text testID={`${testID}-status`} className="text-sm text-foreground">
            {payment.status === 'captured' && capturedLabel !== undefined ? capturedLabel : t(`pos_checkout.status_${payment.status}`)}</Text>
        </View>}
      </View>
      {payment.time !== undefined && <Text testID={`${testID}-time`}
        className={`${detailClass} tabular-nums`}>{payment.time}</Text>}
      {payment.tenderedMinor !== undefined && <Text testID={`${testID}-tendered`} className={detailClass}>
        {`Tendered ${money(payment.tenderedMinor)} · change ${money(payment.changeMinor ?? 0)}`}
      </Text>}
      {children}
      {payment.recordedOffline && <Text testID={`summary-recorded-offline-${payment.id}`}
        className={detailClass}>Recorded offline</Text>}
    </View>
  );
}
