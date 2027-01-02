import type { JSX } from 'react';
import { ScrollView, View } from 'react-native';
import { CartColumnHeads, type CartColumnSettings, CartLine, CheckoutTitle, discountLabel, I18nProvider, OrderSummaryLine, Text, useT } from '@tallyui/components';
import { formatMoney, type PaymentMethodDescriptor } from '@tallyui/core';
import { buildReceiptData, capturedMinor, displayLineOriginalMinor, displayLineTotalMinor, type PosOrder, type SentOrder } from '@tallyui/pos';
import { couponDiscountMinor, CouponRow } from './coupon-field';
import { orderDiscountInRowMinor, orderDiscountLabel } from './order-discount-row';
import { SummaryPayments } from './summary-payments';
import { type CartSortItems, sortCartLines } from '../lib/cart-settings';
import { legChangeShownMinor } from '../lib/change-due';

function paymentTime(takenAt?: string, hour12?: boolean): string | undefined {
  if (!takenAt) return undefined;
  const date = new Date(takenAt);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', hour12 });
}

export function PaidSummary({ order, posOrder, storeName, taxLabel, awaiting, hour12, methods, columns, sortItems = 'newest-bottom' }: {
  columns?: CartColumnSettings;
  sortItems?: CartSortItems;
  methods?: readonly PaymentMethodDescriptor[];
  order: SentOrder;
  posOrder: PosOrder;
  storeName: string;
  taxLabel: (ratePpm: number) => string;
  hour12?: boolean;
  /** The paid screen's awaiting-store state (useAwaitingStore): each payment then reads "Recorded offline", as v2. */
  awaiting: boolean;
}): JSX.Element {
  const t = useT();
  const receipt = buildReceiptData(order, { storeName, paymentMethods: methods }, posOrder);
  const { totals } = receipt;
  const lineOrder = { ...order, customer: null };
  const discountMinor = totals.discountMinor - orderDiscountInRowMinor(order) - couponDiscountMinor(lineOrder);
  const fees = order.display.fees ?? receipt.fees;
  const shipping = order.display.shipping ?? receipt.shipping;
  const feesMinor = fees.reduce((sum, fee) => sum + fee.amountMinor, 0);
  const shippingMinor = shipping.reduce((sum, charge) => sum + charge.amountMinor, 0);
  const paidMinor = capturedMinor(posOrder.payments);
  // TallyUI pos-order/pay-back.ts:40: sentPayments omits legs cut to zero.
  const payments = posOrder.payments.filter(leg => !(leg.amountMinor === 0 && (leg.paidBackMinor ?? 0) > 0));
  const rows = payments.map(payment => ({
    id: payment.id, label: payment.method === 'cash' ? 'Cash' : 'Card terminal',
    time: paymentTime(payment.takenAt, hour12),
    amountMinor: payment.amountMinor, tenderedMinor: payment.tenderedMinor, changeMinor: legChangeShownMinor(payment),
    // A stored payment is always captured (finalizeOrder refuses any other status); v2's paid summary shows it as Captured.
    status: 'captured' as const, recordedOffline: awaiting,
  }));
  const time = rows.filter(row => row.time).at(-1)?.time;
  // The heads and lines run edge to edge, as v2. The other rows stand 12 px in, where TallyUI's Total column ends (pr-3).
  return <View testID="paid-summary" dataSet={{ print: 'hide' }} className="flex-1 bg-card border-l border-border gap-3 py-4">
    {/* CheckoutTitle has 8 px of its own (px-2), so 4 px more. */}
    <View className="border-b border-border px-1 py-1">
      <I18nProvider><CheckoutTitle testID="paid-summary-title" hour12={hour12} order={{ id: posOrder.id, serverRefs: posOrder.serverRefs,
        createdAt: posOrder.createdAt, customer: order.customer ?? null, addresses: order.addresses }} /></I18nProvider>
    </View>
    <CartColumnHeads columns={columns} />
    <ScrollView testID="paid-summary-scroll" className="min-h-0 flex-1" contentContainerClassName="gap-3">
    {sortCartLines(order.lineItems, sortItems).map(line => {
      const originalMinor = displayLineOriginalMinor(lineOrder, line.id);
      return <View key={line.id} testID={`paid-summary-line-${line.id}`}>
      <CartLine columns={columns} name={line.name} attributes={line.attributes} quantity={line.quantity}
        unitPrice={{ amount: line.unitPriceMinor, currency: order.currency }}
        lineSubtotal={{ amount: order.display.lines.find(row => row.lineId === line.id)!.amountMinor, currency: order.currency }}
        regularUnitPrice={line.regularUnitPriceMinor === undefined ? undefined : { amount: line.regularUnitPriceMinor, currency: order.currency }}
        // TallyUI 6.45.1 reads only lineItems, taxRounding and pricesIncludeTax, so lineOrder can omit the customer.
        lineTotal={{ amount: displayLineTotalMinor(lineOrder, line.id), currency: order.currency }}
        lineOriginalTotal={originalMinor === undefined ? undefined : { amount: originalMinor, currency: order.currency }}
        sku={line.sku} imageUrl={line.imageUrl} />
      </View>;
    })}
    {fees.map((fee, index) => <CartLine key={index} testID={`paid-summary-fee-${index}`}
      columns={columns} name={fee.name} quantity={1} quantitySlot={<></>}
      unitPrice={{ amount: order.fees?.[index]?.amountMinor ?? fee.amountMinor, currency: order.currency }}
      lineTotal={{ amount: fee.amountMinor, currency: order.currency }} />)}
    {shipping.map((charge, index) => <CartLine key={index} testID={`paid-summary-shipping-${index}`}
      columns={columns} name={charge.name} quantity={1} quantitySlot={<></>}
      unitPrice={{ amount: order.shipping?.[index]?.amountMinor ?? charge.amountMinor, currency: order.currency }}
      lineTotal={{ amount: charge.amountMinor, currency: order.currency }} />)}
    <View testID="paid-summary-totals" className="gap-3 px-3">
    <OrderSummaryLine label="Subtotal" amount={formatMoney({ amount: totals.subtotalMinor, currency: order.currency })!} />
    {order.display.coupons?.map(({ code, amountMinor }) => <CouponRow key={code} testID={`paid-summary-coupon-${code}`}
      code={code} amountMinor={amountMinor} currency={order.currency} />)}
    {order.discounts.map(discount => <OrderSummaryLine key={discount.id}
      label={orderDiscountLabel(discount, order.discounts.length, discountLabel(discount, order.currency, formatMoney))}
      amount={order.discounts.length === 1 ? `−${formatMoney({ amount: order.display.orderDiscountMinor, currency: order.currency })}` : ''} />)}
    {discountMinor > 0 && <OrderSummaryLine label="Discount"
      amount={`−${formatMoney({ amount: discountMinor, currency: order.currency })}`} />}
    {feesMinor !== 0 && <OrderSummaryLine label="Fees" amount={formatMoney({ amount: feesMinor, currency: order.currency })!} />}
    {shippingMinor !== 0 && <OrderSummaryLine label="Shipping" amount={formatMoney({ amount: shippingMinor, currency: order.currency })!} />}
    {totals.taxLines.map((line, index) => <View key={index} testID={`paid-summary-tax-${index}`}
      className="flex-row items-center justify-between gap-1.5">
      <View className="min-w-0 flex-1 flex-row items-baseline gap-1.5">
        <Text className="min-w-0 shrink text-sm text-muted-foreground">{taxLabel(line.ratePpm)}</Text>
        <Text className="shrink-0 text-xs text-muted-foreground">{totals.taxInclusive ? 'Including tax' : 'Excluding tax'}</Text>
      </View>
      <Text className="shrink-0 text-sm">{formatMoney({ amount: line.amountMinor, currency: order.currency })!}</Text>
    </View>)}
    {receipt.rounding && <OrderSummaryLine testID="paid-summary-rounding" label={receipt.rounding.name}
      amount={formatMoney({ amount: receipt.rounding.amountMinor, currency: order.currency })!} />}
    <SummaryPayments currency={order.currency} totalMinor={totals.totalMinor} paidMinor={paidMinor} payments={rows} />
    {receipt.paidBack?.map((cut, index) => <Text key={index} testID={`paid-summary-pay-back-${index}`} className="text-foreground">
      {`${cut.kind === 'cash_returned' ? 'Cash returned' : `Refund owed to ${cut.methodTitle ?? 'this payment method'}`} ${formatMoney({ amount: cut.amountMinor, currency: order.currency })}`}
    </Text>)}
    {paidMinor >= totals.totalMinor && <View className="border-t border-border pt-2">
      <Text testID="paid-in-full" className="font-semibold text-success">
        {time ? t('pos_checkout.paid_in_full_at', { time }) : t('pos_checkout.paid_in_full')}
      </Text>
    </View>}
    </View>
    </ScrollView>
  </View>;
}
