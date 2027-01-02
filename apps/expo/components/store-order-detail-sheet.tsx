import { useEffect, useState } from 'react';
import { ScrollView, View } from 'react-native';
import { Dialog, DialogContent, DialogTitle, OrderDetail, Tabs, TabsContent, TabsList, TabsTrigger, Text } from '@tallyui/components';
import { formatMoney, type PaymentMethodKind, type StoreOrder } from '@tallyui/core';
import { buildReceiptDataFromStoreOrder, type PosRefundCollection } from '@tallyui/pos';
import { TILL_PAYMENT_METHODS } from '../lib/card-payments';
import type { OrderUnsettled, StoreOrderTenderedChange } from '../lib/order-billing';
import { orderFulfilmentText, storeOrderPaymentLabel } from '../lib/orders-table';
import { useOutboxOrders } from '../lib/outbox-context';
import { OWN_PAYMENT_REFUND_PLUGIN_CONTRACT } from '../lib/plugin-contract';
import { storeOrderTenders } from '../lib/refund';
import { defaultStorage } from '../lib/session';
import { useSession } from '../lib/session-context';
import { storeOrderDetailFigures, storeOrderStatus, withSoldFigures, withTaxPercents } from '../lib/store-orders';
import { loadCachedSettings } from '../lib/store-settings';
import { useSheetReceiptEmail, type SheetReceiptEmail } from './email-receipt';
import { OrderCustomerBlock, REFUND_ADMIN_TEXT, SheetSyncFailed, useSheetSync } from './order-detail-sheet';
import { useDiscardQuestion } from './discard-question';
import { EditView, type StoreOrderEdit } from './order-edit-view';
import { refundsOffered, useOrderRefundFlow } from './order-refund-flow';
import { isPartiallyRefunded, NetPaymentRow, OrderRefundsSection, RefundRow } from './order-refunds-section';
import { OrderUnsettledNotice, unsettledSentences } from './order-unsettled-notice';
import { PosSourceBadge } from './orders-table';
import { OverlayBackStep } from './overlay-back-step';
import { PanelClose } from './panel-close';
import { ReceiptReprintView } from './receipt-reprint-view';
import { RecordJsonView } from './record-json-view';
import { recordTabListClasses, recordTabTriggerClasses } from './record-tab-classes';
import { SummaryPaymentRow } from './summary-payments';

// An order only the store has, in the same right-hand sheet as the till's own sales.
// Its Receipt reprints TallyUI's receipt of the store's copy, as the till's own sales do (as6).
// A sale another till took refunds here as the till's own (row 84); a same-channel web order refunds to its own payment
// from plugin contract 20 (ae13), and in Admin before that.
// `onReopen` draws v2's Re-open: a new sale with the order's lines and customer (lib/reopen-order.ts), never an edit.
export function StoreOrderDetailSheet({ order, initialView, onReceiptChange, onClose, formatDate, billing, phone, shipping, taxIds, note, cashier, tillKinds, tendered, capturedAt, fulfilment, unsettled, thumbnails, onReopen, onSync, receiptEmail, refundOrder, refundOrderFromThisCopy, refunds, refundStamps, refundDetails, onRetryRefundDetails, edit }: {
  refundDetails?: 'loading' | 'failed'; onRetryRefundDetails?: () => void;
  edit?: StoreOrderEdit;
  refundStamps?: ReadonlyMap<string, { createdAt: string; by?: string }>;
  order: StoreOrder | null; onClose: () => void; formatDate: (iso: string) => string;
  initialView?: 'detail' | 'receipt';
  /** The receipt was opened (true) or left (false) inside the sheet. */
  onReceiptChange?: (showing: boolean) => void;
  /** The Billing Address the order's table row shows ('—' when it has none). */
  billing?: string;
  phone?: string;
  shipping?: string; taxIds?: readonly { type: string; value: string }[];
  /** The order's note, and its cashier as its table row names them ('—' when it has none). */
  note?: string; cashier?: string;
  /** The till's tender kind from the table's row read. */
  tillKinds?: readonly PaymentMethodKind[] | null;
  /** A till sale's one tender's tendered and change, from the same row read; drawn only under a single payment row. */
  tendered?: StoreOrderTenderedChange | null;
  /** When the store captured the order's payments, from the same row read; drawn only on a single payment row. */
  capturedAt?: string | null;
  /** Medusa's fulfilment status, from the same row read. */
  fulfilment?: string | null;
  /** What an order changed in Medusa Admin still has open, from the same row read. */
  unsettled?: OrderUnsettled | null;
  /** Product pictures by Medusa line id from the table's row read. */
  thumbnails?: ReadonlyMap<string, string>;
  onReopen?: (order: StoreOrder) => void;
  onSync?: (order: StoreOrder) => Promise<boolean>;
  /** Email Receipt on a till sale's receipt; the store refuses a web order. */
  receiptEmail?: SheetReceiptEmail;
  /** The order read again with its refunds' lines (useStoreOrderWithRefundLines), and this till's `pos_refunds`: Refund needs both. */
  refundOrder?: StoreOrder | null; refunds?: PosRefundCollection;
  refundOrderFromThisCopy?: boolean; // That read was started from `order` as it is now, so it is no older (withSoldFigures).
}) {
  const { session } = useSession();
  const orders = useOutboxOrders();
  const [tab, setTab] = useState<'view' | 'edit' | 'json'>('view');
  const { ask, onUnsavedChange, question } = useDiscardQuestion(order?.id, 'order-edit-discard', (to: 'close' | typeof tab) => {
    if (to === 'close') onClose();
    else setTab(to);
  }, true, 'close');
  const [reprint, setReprint] = useState<false | 'direct' | 'fromOrder'>(false);
  const showReceipt = (showing: boolean) => { setReprint(showing ? 'fromOrder' : false); onReceiptChange?.(showing); };
  useEffect(() => { setTab('view'); setReprint(initialView === 'receipt' ? 'direct' : false); }, [order?.id, initialView]);
  const sync = useSheetSync(order?.id, order && onSync ? () => onSync(order) : undefined);
  const money = (amount: number) => (order ? formatMoney({ amount, currency: order.currency }) : undefined) ?? '';
  const ownPayment = !!order && !order.clientOrderId && (session?.capabilities?.pluginContract ?? 0) >= OWN_PAYMENT_REFUND_PLUGIN_CONTRACT;
  const refundable = (order?.clientOrderId || ownPayment) && refundOrder?.id === order?.id ? refundOrder : null;
  // Unless the store's copy carries the sale's rounding, refuse if cached regions are missing or any region rounds cash.
  const settings = session?.baseUrl ? loadCachedSettings(defaultStorage(), session.baseUrl) : null;
  // The sheet's figures and its reprint show the sale as sold once the reread is in.
  const drawn = order ? withSoldFigures(order, refundOrder, refundOrderFromThisCopy) : null;
  const builtReceipt = reprint && drawn ? buildReceiptDataFromStoreOrder(withTaxPercents(drawn), { storeName: settings?.storeName ?? '',
    storeAddress: settings?.location.receiptAddress ?? settings?.location.addressLine, paymentMethods: TILL_PAYMENT_METHODS, ...(cashier && cashier !== '—' ? { cashier } : {}) }) : null;
  const receiptNote = note?.trim();
  // The reprint names a kindless payment as the sheet does (Manual payment, not pp_system_default).
  const receipt = builtReceipt && order ? { ...builtReceipt, payments: builtReceipt.payments.map((payment, index) => {
    const source = order.payments[index];
    if (source.kind) return payment;
    const label = storeOrderPaymentLabel(order, source, tillKinds);
    return label ? { ...payment, method: label, methodTitle: label } : payment;
  }),
    footer: receiptNote && receiptNote !== '—' ? { ...builtReceipt.footer, note: receiptNote } : builtReceipt.footer,
  } : null;
  const roundingUnknown = session?.capabilities?.cashRounding === true && (!settings?.regions || settings.regions.some((region) => region.cashRoundingIncrement));
  const { onRefund, refundedMinor, pendingRefunds, refusal, overlays } = useOrderRefundFlow({ storeOrder: refundable, refunds,
    tenders: refundable ? storeOrderTenders(refundable, tillKinds) : undefined, resetKey: order?.id, roundingUnknown, ownPayment,
    details: refundDetails, onRetryDetails: onRetryRefundDetails });
  const paidMinor = order ? order.payments.reduce((total, payment) => total + payment.amountMinor, 0) : 0;
  const adminNotice = !refundsOffered(session?.capabilities) || !order ? null
    : (!order.clientOrderId && !ownPayment) || (ownPayment && refusal === 'lines_unknown') ? REFUND_ADMIN_TEXT.lines_unknown
    : refusal === 'own_payment_remainder' || refusal === 'rounding_unknown' ? REFUND_ADMIN_TEXT[refusal] : null;
  const open = unsettledSentences(unsettled, { money, capturedAt, refundWaiting: pendingRefunds.length > 0 });
  // This till's outbox may not hold the sale, so a queued email carries the store's order id.
  const { emailReceipt, notice } = useSheetReceiptEmail({ receiptEmail, saleId: order?.clientOrderId, orderId: order?.id,
    queueOrderId: order?.id, defaultEmail: order?.customer?.email, initialView });
  const captured = capturedAt && order?.payments.length === 1 ? `Captured ${formatDate(capturedAt)}` : undefined;
  const owing = !!order && ['pending', 'on-hold'].includes(storeOrderStatus(order.status)) && order.totalMinor > 0
    && order.needsPayment !== false && !order.paymentRecordUnreadable && refundedMinor === null && order.refunds.length === 0;
  // undefined is a read that has not come, so neither text shows yet.
  const noPaymentsYet = owing && capturedAt !== undefined && order.payments.length === 0;
  // One payment the store read as not captured is no money yet either.
  const notPaid = noPaymentsYet || (owing && order.payments.length === 1 && capturedAt === null);
  return <><Dialog open={order !== null} onOpenChange={(open) => {
    if (open) return;
    if (reprint === 'fromOrder') showReceipt(false);
    else ask('close');
  }}>
    {order && drawn ? <DialogContent side="right" testID="store-order-detail-sheet" className="max-w-[640px] flex-col p-0">
      {sync.state === 'failed' && <SheetSyncFailed testID="store-order-sync-failed" />}
      <Tabs value={tab} onValueChange={(value) => ask(value as typeof tab)}>
      <View className="min-h-12 flex-row items-center justify-between pl-4 pr-12 pt-4">
        <View className="min-w-0 flex-1">
          <DialogTitle className="text-lg font-semibold" numberOfLines={1}>{`Order #${order.reference}`}</DialogTitle>
          {receipt && notPaid ? <Text testID="store-order-receipt-not-paid" className="text-warning-text">
            Not paid · {money(order.totalMinor)} due
          </Text> : null}
        </View>
        <PanelClose testID="store-order-dismiss" label="Close panel" />
      </View>
      {!reprint && <View className="px-4 pt-2"><TabsList className={recordTabListClasses}>
          <TabsTrigger value="view" testID="store-order-tab-view" className={recordTabTriggerClasses(tab === 'view')}><Text>View</Text></TabsTrigger>
          {edit && <TabsTrigger value="edit" testID="store-order-tab-edit" className={recordTabTriggerClasses(tab === 'edit')}><Text>Edit</Text></TabsTrigger>}
          <TabsTrigger value="json" testID="store-order-tab-json" className={recordTabTriggerClasses(tab === 'json')}><Text>JSON</Text></TabsTrigger>
        </TabsList></View>}
      {receipt ? <ReceiptReprintView testID="store-order-receipt-view" orders={orders} receipt={{ ...receipt, header: { ...receipt.header, orderNumber: `#${order.reference}` } }}
        onBack={() => showReceipt(false)} emailReceipt={emailReceipt} notice={notice} />
        : <><TabsContent value="view" className="mt-0 flex-1">
      <OrderDetail testID="store-order-detail" orderNumber={`Order #${order.reference}`}
        status={isPartiallyRefunded(paidMinor, refundedMinor) ? 'partially-refunded' : storeOrderStatus(order.status)}
        showOrderNumber={false}
        {...storeOrderDetailFigures(drawn, thumbnails)}
        meta={[formatDate(order.placedAt), { text: settings?.storeName ?? '', emphasis: true }, cashier && cashier !== '—' ? cashier : '']}
        metaAccessory={order.clientOrderId ? <PosSourceBadge testID="order-detail-pos" /> : undefined}
        couponCodes={order?.coupons?.map((coupon) => coupon.code.toUpperCase()).join(', ') || undefined}
        shippingMethod={[[...new Set(order.shipping?.map((line) => line.name).filter(Boolean))].join(', '),
          orderFulfilmentText(order, fulfilment)].filter(Boolean).join(' · ') || undefined}
        onReopen={onReopen ? () => onReopen(order) : undefined}
        // The empty slot only makes TallyUI draw the rule between the meta line and Items, as on the till sheet and in v2.
        customerSlot={<View testID="store-order-detail-top" />}
        paymentSlot={<View className="gap-1">
          {refundedMinor !== null ? <NetPaymentRow testID="store-order-detail-net-payment" money={money} refundedMinor={refundedMinor}
            paidMinor={paidMinor} /> : null}
          <Text className="mt-2 text-base font-semibold text-foreground">{order.payments.length > 1 ? 'Payments' : 'Payment'}</Text>
          {noPaymentsYet ? <Text testID="store-order-detail-no-payments" className="text-sm text-muted-foreground">No payments yet</Text> : null}
          {order.payments.map((payment, index) => order.clientOrderId || captured ? <SummaryPaymentRow key={payment.id ?? index}
            section currency={order.currency} testIDPrefix="store-order-detail-payment" capturedLabel="Paid"
            payment={{ id: payment.id ?? String(index), label: storeOrderPaymentLabel(order, payment, tillKinds),
              amountMinor: payment.amountMinor, status: 'captured', time: captured }}>
            {order.clientOrderId && tendered && order.payments.length === 1 ? <Text testID="store-order-detail-payment-tendered"
              className="text-xs text-muted-foreground">{`Tendered ${money(tendered.tenderedMinor)} · change ${money(tendered.changeMinor)}`}</Text> : null}
          </SummaryPaymentRow> : <View key={payment.id ?? index} className="flex-row items-center gap-3 border-b border-border py-2">
            <Text className="flex-1 text-base font-medium text-foreground">{storeOrderPaymentLabel(order, payment, tillKinds)}</Text>
            <Text className="text-sm tabular-nums text-foreground">{money(payment.amountMinor)}</Text>
          </View>)}
          {open ? <OrderUnsettledNotice sentences={open} testID="store-order-detail" />
            : order.clientOrderId && order.needsPayment !== true && refundedMinor === null
            && !order.lines.some(line => (line.returnedQuantity ?? 0) > 0)
            && paidMinor >= order.totalMinor
            ? <Text testID="store-order-detail-paid-in-full" className="text-sm text-success">Paid in full</Text> : null}
          {refundedMinor !== null ? <RefundRow testID="store-order-detail-refunded" money={money} refundedMinor={refundedMinor} /> : null}
          {adminNotice && !(open?.giveBack && adminNotice === REFUND_ADMIN_TEXT.lines_unknown) ? <Text testID="store-order-refund-admin" className="text-sm text-muted-foreground">{adminNotice}</Text> : null}
          <OrderRefundsSection storeOrder={refundable} pending={pendingRefunds} money={money} testID="store-order-refunds" stamps={refundStamps} formatDate={formatDate}
            details={refundDetails} onRetry={onRetryRefundDetails} />
        </View>}
        footerSlot={<OrderCustomerBlock testID="store-order-detail"
          name={order.customer?.name || undefined} email={order.customer?.email} billing={billing} phone={phone} shipping={shipping} taxIds={taxIds} note={note} />}
        onRefund={onRefund}
        onSync={sync.refresh} syncDisabled={sync.state === 'pending'}
        onClose={onClose}
        onReceipt={() => showReceipt(true)} />
      </TabsContent>
      {edit && <TabsContent value="edit" className="mt-0 flex-1">
        <EditView testIDPrefix="store-order-edit" order={order} edit={edit} cashier={cashier} tillKinds={tillKinds} onUnsavedChange={onUnsavedChange} />
      </TabsContent>}
      <TabsContent value="json" className="flex-1">
        <ScrollView className="flex-1" contentContainerClassName="gap-2 px-4 pb-4">
          <RecordJsonView record={order} testID="store-order-json" />
        </ScrollView>
      </TabsContent></>}
      </Tabs>
    </DialogContent> : null}
  </Dialog>
    {question}
    {order && reprint === 'fromOrder' && <OverlayBackStep onBack={() => { showReceipt(false); return true; }} />}
    {overlays}
  </>;
}
