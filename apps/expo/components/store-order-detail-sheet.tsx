import { useEffect, useRef, useState } from 'react';
import { ScrollView, useWindowDimensions, View } from 'react-native';
import { Button, Dialog, DialogClose, DialogContent, DialogFooter, DialogTitle, OrderDetail, OrderEditForm, Tabs, TabsContent, TabsList, TabsTrigger, Text } from '@tallyui/components';
import { formatMoney, type PaymentMethodKind, type StoreOrder, type SyncContext, type TallyConnector } from '@tallyui/core';
import { buildReceiptDataFromStoreOrder, useOrderEdit, type OrderEditFormRows, type PosOrder, type PosRefundCollection } from '@tallyui/pos';
import { TILL_PAYMENT_METHODS } from '../lib/card-payments';
import type { StoreOrderTenderedChange } from '../lib/order-billing';
import { storeOrderPaymentLabel, storeOrderTableCells } from '../lib/orders-table';
import { OWN_PAYMENT_REFUND_PLUGIN_CONTRACT } from '../lib/plugin-contract';
import { storeOrderTenders } from '../lib/refund';
import { defaultStorage } from '../lib/session';
import { useSession } from '../lib/session-context';
import { storeOrderDetailFigures, storeOrderStatus } from '../lib/store-orders';
import { loadCachedSettings } from '../lib/store-settings';
import { OrderCustomerBlock } from './order-detail-sheet';
import { refundsOffered, useOrderRefundFlow } from './order-refund-flow';
import { isPartiallyRefunded, NetPaymentRow, OrderRefundsSection, RefundRow } from './order-refunds-section';
import { PosSourceBadge } from './orders-table';
import { PanelClose } from './panel-close';
import { ReceiptReprintView } from './receipt-reprint-view';
import { RecordJsonView } from './record-json-view';
import { RefreshFailedToast } from './refresh-failed-toast';
import { recordTabListClasses, recordTabTriggerClasses } from './record-tab-classes';
import { SummaryPaymentRow } from './summary-payments';

type StoreOrderEdit = {
  connector: Pick<TallyConnector, 'orderEdit' | 'getOrders'>; context: SyncContext;
  lock: { online: boolean; storageDegraded: boolean; rows: readonly PosOrder[] };
  editable: { billing: boolean; shipping: boolean };
  onSaved: () => void;
};

function EditView({ order, edit, cashier, tillKinds }: {
  order: StoreOrder; edit: StoreOrderEdit; cashier?: string;
  tillKinds?: readonly PaymentMethodKind[] | null;
}) {
  const phone = useWindowDimensions().width < 600;
  const { connector, context, lock, editable } = edit;
  const { edit: view } = useOrderEdit({ connector, context, orderId: order.id, order, lock });
  if (view.kind === 'none') return null;
  const footer = <DialogFooter bordered className="px-4 pb-4">
    <DialogClose asChild>
      <Button variant="outline" testID="store-order-edit-close"><Text>Close</Text></Button>
    </DialogClose>
  </DialogFooter>;
  if (view.kind !== 'open') return <><Text className="flex-1 px-4 py-3 text-sm text-muted-foreground">
    {view.kind === 'reading' ? 'Reading the order…' : view.kind === 'read_failed'
      ? "The store didn't answer. Try again." : 'The store no longer has this order.'}
  </Text>{footer}</>;
  const { billingAddress, shippingAddress, locked } = view.form;
  const payment = storeOrderTableCells(order, tillKinds).payment;
  const paymentDetails = <>
    <Text className="min-w-0 flex-1 text-sm text-foreground">{payment}</Text>
    <Text className="shrink-0 text-xs text-muted-foreground">Set at checkout</Text>
  </>;
  type Save = NonNullable<OrderEditFormRows['shippingAddress']>['onSave'];
  const wrap = (save: Save): Save => save && (async change => {
    const result = await save(change);
    if (result.kind === 'saved') edit.onSaved();
    return result;
  });
  return <><ScrollView className="flex-1">
    {cashier && cashier !== '—' ? <View testID="store-order-edit-cashier"
      className={phone ? 'gap-1 px-4 py-3' : 'flex-row items-center gap-4 px-4 py-3'}>
      <Text className="w-[128px] shrink-0 text-sm text-muted-foreground">Cashier</Text>
      <View className={phone ? 'flex-row items-center gap-2' : 'min-w-0 flex-1 flex-row items-center gap-2'}>
        <Text className="min-w-0 flex-1 text-sm text-foreground">{cashier}</Text>
        <Text className="shrink-0 text-xs text-muted-foreground">Set at the sale</Text>
      </View>
    </View> : null}
    <OrderEditForm testID="store-order-edit-form" locked={locked}
      billingAddress={billingAddress && (editable.billing
        ? { ...billingAddress, showEmail: false, onSave: wrap(billingAddress.onSave) }
        : { value: billingAddress.value, showEmail: false,
          reason: "This sale keeps the customer's billing address in the order's metadata. Change it in Medusa Admin." })}
      shippingAddress={shippingAddress && (editable.shipping
        ? { ...shippingAddress, onSave: wrap(shippingAddress.onSave) }
        : { value: shippingAddress.value, reason: order.clientOrderId
          ? "A till sale keeps the store's address as its shipping address, which Medusa taxes by."
          : "This sale keeps the customer's shipping address in the order's metadata. Change it in Medusa Admin." })} />
    {payment ? <View testID="store-order-edit-payment"
      className={phone ? 'gap-1 px-4 py-3' : 'flex-row items-center gap-4 px-4 py-3'}>
      <Text className={phone ? 'text-sm text-muted-foreground' : 'w-[128px] shrink-0 text-sm text-muted-foreground'}>Payment</Text>
      {phone ? <View className="flex-row items-center gap-4">{paymentDetails}</View> : paymentDetails}
    </View> : null}
  </ScrollView>{footer}</>;
}

// An order only the store has, in the same right-hand sheet as the till's own sales.
// Its Receipt reprints TallyUI's receipt of the store's copy, as the till's own sales do (as6).
// A sale another till took refunds here as the till's own (row 84); a same-channel web order refunds to its own payment
// from plugin contract 20 (ae13), and in Admin before that.
// `onReopen` draws v2's Re-open: a new sale with the order's lines and customer (lib/reopen-order.ts), never an edit.
export function StoreOrderDetailSheet({ order, initialView, onReceiptChange, onClose, formatDate, billing, phone, shipping, taxIds, note, cashier, tillKinds, tendered, thumbnails, onReopen, onSync, refundOrder, refunds, refundStamps, refundDetails, onRetryRefundDetails, edit }: {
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
  /** Product pictures by Medusa line id from the table's row read. */
  thumbnails?: ReadonlyMap<string, string>;
  onReopen?: (order: StoreOrder) => void;
  onSync?: (order: StoreOrder) => Promise<boolean>;
  /** The order read again with its refunds' lines (useStoreOrderWithRefundLines), and this till's `pos_refunds`: Refund needs both. */
  refundOrder?: StoreOrder | null; refunds?: PosRefundCollection;
}) {
  const { session } = useSession();
  const [tab, setTab] = useState<'view' | 'edit' | 'json'>('view');
  const [reprint, setReprint] = useState<false | 'direct' | 'fromOrder'>(false);
  const showReceipt = (showing: boolean) => { setReprint(showing ? 'fromOrder' : false); onReceiptChange?.(showing); };
  useEffect(() => { setTab('view'); setReprint(initialView === 'receipt' ? 'direct' : false); }, [order?.id, initialView]);
  const [sync, setSync] = useState<'idle' | 'pending' | 'failed'>('idle');
  const pending = useRef<Promise<boolean> | null>(null);
  useEffect(() => {
    setSync('idle');
    return () => { pending.current = null; };
  }, [order?.id, session?.baseUrl, session?.token]);
  useEffect(() => {
    if (sync !== 'failed') return;
    const timer = setTimeout(() => setSync('idle'), 6_000);
    return () => clearTimeout(timer);
  }, [sync]);
  const refresh = order && onSync ? async () => {
    setSync('pending');
    const read = onSync(order);
    pending.current = read;
    const refreshed = await read;
    if (pending.current !== read) return;
    pending.current = null;
    setSync(refreshed ? 'idle' : 'failed');
  } : undefined;
  const money = (amount: number) => (order ? formatMoney({ amount, currency: order.currency }) : undefined) ?? '';
  const ownPayment = !!order && !order.clientOrderId && (session?.capabilities?.pluginContract ?? 0) >= OWN_PAYMENT_REFUND_PLUGIN_CONTRACT;
  const refundable = (order?.clientOrderId || ownPayment) && refundOrder?.id === order?.id ? refundOrder : null;
  // Unless the store's copy carries the sale's rounding, refuse if cached regions are missing or any region rounds cash.
  const settings = session?.baseUrl ? loadCachedSettings(defaultStorage(), session.baseUrl) : null;
  const builtReceipt = reprint && order ? buildReceiptDataFromStoreOrder(order, { storeName: settings?.storeName ?? '',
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
    tenders: refundable ? storeOrderTenders(refundable) : undefined, resetKey: order?.id, roundingUnknown, ownPayment });
  const paidMinor = order ? order.payments.reduce((total, payment) => total + payment.amountMinor, 0) : 0;
  const adminNotice = !refundsOffered(session?.capabilities) || !order ? null
    : (!order.clientOrderId && !ownPayment) || (ownPayment && refusal === 'lines_unknown') ? 'Refund it in Medusa Admin.'
    : refusal === 'own_payment_remainder' ? 'Refund the rest in Medusa Admin.'
    : refusal === 'rounding_unknown' ? "This sale's cash rounding isn't known on this till. Refund it in Medusa Admin." : null;
  return <><Dialog open={order !== null} onOpenChange={(open) => {
    if (open) return;
    if (reprint === 'fromOrder') showReceipt(false);
    else onClose();
  }}>
    {order ? <DialogContent side="right" testID="store-order-detail-sheet" className="max-w-[640px] flex-col p-0">
      {sync === 'failed' && <View pointerEvents="box-none" className="absolute inset-x-0 top-2 z-10 items-center px-2">
        <RefreshFailedToast testID="store-order-sync-failed" title="Couldn't refresh this order."
          description="The copy on this device is unchanged. Check your connection and try again." />
      </View>}
      <Tabs value={tab} onValueChange={(value) => setTab(value as typeof tab)}>
      <View className="min-h-12 flex-row items-center justify-between pl-4 pr-12 pt-4">
        <DialogTitle className="min-w-0 flex-1 text-lg font-semibold" numberOfLines={1}>{`Order #${order.reference}`}</DialogTitle>
        <PanelClose testID="store-order-dismiss" label="Close panel" />
      </View>
      {!reprint && <View className="px-4 pt-2"><TabsList className={recordTabListClasses}>
          <TabsTrigger value="view" testID="store-order-tab-view" className={recordTabTriggerClasses(tab === 'view')}><Text>View</Text></TabsTrigger>
          {edit && <TabsTrigger value="edit" testID="store-order-tab-edit" className={recordTabTriggerClasses(tab === 'edit')}><Text>Edit</Text></TabsTrigger>}
          <TabsTrigger value="json" testID="store-order-tab-json" className={recordTabTriggerClasses(tab === 'json')}><Text>JSON</Text></TabsTrigger>
        </TabsList></View>}
      {receipt ? <ReceiptReprintView testID="store-order-receipt-view" receipt={{ ...receipt, header: { ...receipt.header, orderNumber: `#${order.reference}` } }}
        onBack={() => showReceipt(false)} />
        : <><TabsContent value="view" className="mt-0 flex-1">
      <OrderDetail testID="store-order-detail" orderNumber={`Order #${order.reference}`}
        status={isPartiallyRefunded(paidMinor, refundedMinor) ? 'partially-refunded' : storeOrderStatus(order.status)}
        showOrderNumber={false}
        {...storeOrderDetailFigures(order, thumbnails)}
        meta={[formatDate(order.placedAt), { text: settings?.storeName ?? '', emphasis: true }, cashier && cashier !== '—' ? cashier : '']}
        metaAccessory={order.clientOrderId ? <PosSourceBadge testID="order-detail-pos" /> : undefined}
        couponCodes={order?.coupons?.map((coupon) => coupon.code.toUpperCase()).join(', ') || undefined}
        shippingMethod={[...new Set(order.shipping?.map((line) => line.name).filter(Boolean))].join(', ') || undefined}
        onReopen={onReopen ? () => onReopen(order) : undefined}
        // The empty slot only makes TallyUI draw the rule between the meta line and Items, as on the till sheet and in v2.
        customerSlot={<View testID="store-order-detail-top" />}
        paymentSlot={<View className="gap-1">
          {refundedMinor !== null ? <NetPaymentRow testID="store-order-detail-net-payment" money={money} refundedMinor={refundedMinor}
            paidMinor={paidMinor} /> : null}
          <Text className="mt-2 text-base font-semibold text-foreground">{order.payments.length > 1 ? 'Payments' : 'Payment'}</Text>
          {order.payments.length === 0 && ['pending', 'on-hold'].includes(storeOrderStatus(order.status))
            && order.totalMinor > 0 && order.needsPayment !== false && !order.paymentRecordUnreadable
            && refundedMinor === null && order.refunds.length === 0
            ? <Text testID="store-order-detail-no-payments" className="text-sm text-muted-foreground">No payments yet</Text> : null}
          {order.payments.map((payment, index) => order.clientOrderId ? <SummaryPaymentRow key={payment.id ?? index}
            section currency={order.currency} testIDPrefix="store-order-detail-payment" capturedLabel="Paid"
            payment={{ id: payment.id ?? String(index), label: storeOrderPaymentLabel(order, payment, tillKinds),
              amountMinor: payment.amountMinor, status: 'captured' }}>
            {tendered && order.payments.length === 1 ? <Text testID="store-order-detail-payment-tendered"
              className="text-xs text-muted-foreground">{`Tendered ${money(tendered.tenderedMinor)} · change ${money(tendered.changeMinor)}`}</Text> : null}
          </SummaryPaymentRow> : <View key={payment.id ?? index} className="flex-row items-center gap-3 border-b border-border py-2">
            <Text className="flex-1 text-base font-medium text-foreground">{storeOrderPaymentLabel(order, payment, tillKinds)}</Text>
            <Text className="text-sm tabular-nums text-foreground">{money(payment.amountMinor)}</Text>
          </View>)}
          {order.clientOrderId && order.needsPayment !== true && refundedMinor === null
            && !order.lines.some(line => (line.returnedQuantity ?? 0) > 0)
            && paidMinor >= order.totalMinor
            ? <Text testID="store-order-detail-paid-in-full" className="text-sm text-success">Paid in full</Text> : null}
          {refundedMinor !== null ? <RefundRow testID="store-order-detail-refunded" money={money} refundedMinor={refundedMinor} /> : null}
          {adminNotice ? <Text testID="store-order-refund-admin" className="text-sm text-muted-foreground">{adminNotice}</Text> : null}
          <OrderRefundsSection storeOrder={refundable} pending={pendingRefunds} money={money} testID="store-order-refunds" stamps={refundStamps} formatDate={formatDate}
            details={refundDetails} onRetry={onRetryRefundDetails} />
        </View>}
        footerSlot={<OrderCustomerBlock testID="store-order-detail"
          name={order.customer?.name || undefined} email={order.customer?.email} billing={billing} phone={phone} shipping={shipping} taxIds={taxIds} note={note} />}
        onRefund={onRefund}
        onSync={refresh} syncDisabled={sync === 'pending'}
        onClose={onClose}
        onReceipt={() => showReceipt(true)} />
      </TabsContent>
      {edit && <TabsContent value="edit" className="mt-0 flex-1">
        <EditView order={order} edit={edit} cashier={cashier} tillKinds={tillKinds} />
      </TabsContent>}
      <TabsContent value="json" className="flex-1">
        <ScrollView className="flex-1" contentContainerClassName="gap-2 px-4 pb-4">
          <RecordJsonView record={order} testID="store-order-json" />
        </ScrollView>
      </TabsContent></>}
      </Tabs>
    </DialogContent> : null}
  </Dialog>
    {overlays}
  </>;
}
