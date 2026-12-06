import { ScrollView, View } from 'react-native';
import { AppText as Text } from './app-text';
import { CartColumnHeads, CartLine, CartTotal, CheckoutTitle, OrderSummaryLine } from '@tallyui/components';
import { formatMoney, type PaymentMethodDescriptor } from '@tallyui/core';
import { buildReceiptData, legStatus, type useSale } from '@tallyui/pos';
import { TILL_PAYMENT_METHODS } from '../lib/card-payments';
import { changeDueMinor, payBackCuts } from '../lib/change-due';
import { SummaryPayments } from './summary-payments';

export function TenderOrderSummary({ order, taxLabel, hour12, methods }: {
  methods: readonly PaymentMethodDescriptor[];
  order: ReturnType<typeof useSale>['order']; taxLabel: (ratePpm: number) => string;
  hour12?: boolean;
}) {
  const money = (amount: number) => ({ amount, currency: order.currency });
  const { totals, rounding } = buildReceiptData(order, { storeName: '' });
  const taxRows = totals.taxLines.map((line) => ({ label: taxLabel(line.ratePpm), amount: money(line.amountMinor) }));
  // Once a part payment is taken, v2's summary lists it under Payments with Total, Paid and Remaining. A cancelled
  // (voided) leg stays listed, struck through as v2's and TU's ledger; Paid and Remaining are TU's, captured legs only.
  const legs = order.payments;
  return <View testID="tender-order-summary" className="flex-1 min-h-0">
    <View className="border-b border-border py-1"><CheckoutTitle testID="tender-summary-title" order={order} hour12={hour12} /></View>
    <CartColumnHeads />
    <ScrollView className="flex-1">
      {order.lineItems.map((line) => <View key={line.id} testID={`tender-summary-line-${line.id}`}>
        <CartLine name={line.name} attributes={line.attributes} quantity={line.quantity}
          unitPrice={money(line.unitPriceMinor)}
          regularUnitPrice={line.regularUnitPriceMinor === undefined ? undefined : money(line.regularUnitPriceMinor)}
          lineTotal={money(order.display.lines.find((row) => row.lineId === line.id)!.amountMinor)}
          sku={line.sku} imageUrl={line.imageUrl} />
      </View>)}
      {(['fees', 'shipping'] as const).map((kind) => order[kind]?.map((charge, index) =>
        <View key={charge.id} testID={`tender-summary-${kind === 'fees' ? 'fee' : 'shipping'}-${index}`}
          className="flex-row items-center gap-3 px-3 py-2">
          <Text className="flex-1 text-foreground">{charge.name}</Text>
          <Text className="text-foreground">{formatMoney(money(order.display[kind]!.find((row) => row.id === charge.id)!.amountMinor))}</Text>
        </View>))}
    </ScrollView>
    <View testID="tender-summary-totals">
      <CartTotal subtotal={money(totals.subtotalMinor)} total={money(totals.totalMinor)}
        discount={money(totals.discountMinor)} taxLines={taxRows} taxInclusive={totals.taxInclusive} showTotal={legs.length === 0 && !rounding} />
      {rounding && <View className="gap-3 px-3 pb-3">
        <OrderSummaryLine testID="tender-summary-rounding" label={rounding.name} amount={formatMoney(money(rounding.amountMinor))!} />
        {legs.length === 0 && <OrderSummaryLine testID="summary-total" label="Total" bold amount={formatMoney(money(totals.totalMinor))!} />}
      </View>}
      {legs.length > 0 && <View className="px-3 pb-3">
        <SummaryPayments testID="tender-summary-payments" currency={order.currency} totalMinor={totals.totalMinor}
          paidMinor={order.paidMinor} remainingMinor={order.balanceDueMinor}
          changeMinor={changeDueMinor(order, methods)}
          payments={legs.map((payment) => ({ id: payment.id, amountMinor: payment.amountMinor, tenderedMinor: payment.tenderedMinor,
            changeMinor: payment.changeMinor, status: legStatus(payment),
            label: TILL_PAYMENT_METHODS.find((method) => method.id === payment.method)?.title ?? payment.method }))} />
        {payBackCuts(order, methods).map(({ kind, amountMinor, title }, index) => <Text key={index} testID={`tender-summary-pay-back-${index}`} className="text-foreground">
          {kind === 'cash_returned' ? `Return ${formatMoney(money(amountMinor))} in cash` : `Refund ${formatMoney(money(amountMinor))} to ${title || 'this payment method'}`}
        </Text>)}
      </View>}
    </View>
  </View>;
}
