import { useEffect, useRef, useState } from 'react';
import { ScrollView, View } from 'react-native';
import {
  Avatar, Dialog, DialogContent, DialogTitle, OrderDetail, orderReference, OrderSyncNotices, Tabs, TabsContent, TabsList, TabsTrigger, Text, UserIcon,
} from '@tallyui/components';
import { formatMoney, type StoreOrder } from '@tallyui/core';
import { buildReceiptDataFromPosOrder, capturedMinor, refundDueOf, terminalRefundOwedMinor, type PaymentLegStatus, type PosOrder, type PosRefundCollection, type UseOrderOutboxResult } from '@tallyui/pos';
import { TILL_PAYMENT_METHODS } from '../lib/card-payments';
import { legChangeShownMinor } from '../lib/change-due';
import { MEDUSA_TAX_ID_TYPES } from '../lib/customer-tax-ids';
import {
  canSyncOrder, orderStatusBadge, paymentLabel, receiptDetailFigures, syncOrder, terminalRefusalText,
} from '../lib/order-detail';
import { customerInitials } from '../lib/guest-initials';
import { registerCollections } from '../lib/order-store';
import { ordersTableCells } from '../lib/orders-table';
import { useOutboxOrders } from '../lib/outbox-context';
import { enqueueReceiptEmail, paidEmailNotice, receiptEmailQueued, useReceiptEmailQueue, useReceiptEmailSent } from '../lib/receipt-email-queue';
import { useRegisterList } from '../lib/register-context';
import type { RefundFormInput } from '../lib/refund';
import { saleRegisterName } from '../lib/sale-register-name';
import { defaultStorage } from '../lib/session';
import { useSession } from '../lib/session-context';
import { loadCachedSettings, storeTaxLabels } from '../lib/store-settings';
import { EmailReceipt, EmailReceiptFailed, EmailReceiptQueued, EmailReceiptSent } from './email-receipt';
import { useOrderRefundFlow } from './order-refund-flow';
import { exactPaidMinor, isPartiallyRefunded, NetPaymentRow, OrderRefundsSection, RefundRow } from './order-refunds-section';
import { PosSourceBadge } from './orders-table';
import { PanelClose } from './panel-close';
import { ReceiptReprintView } from './receipt-reprint-view';
import { RecordJsonView } from './record-json-view';
import { recordTabListClasses, recordTabTriggerClasses } from './record-tab-classes';
import { RefreshFailedToast } from './refresh-failed-toast';
import { SummaryPaymentRow } from './summary-payments';

// cart-note.tsx takes the reprint's print stylesheet from here.
export { injectReceiptPrintStyle } from './receipt-reprint-view';

// Why a sheet offers no Refund and where to make it. A reason without a text needs none.
export const REFUND_ADMIN_TEXT: Partial<Record<Extract<RefundFormInput, { offered: false }>['reason'], string>> = {
  money_drift: 'Refund it in Medusa Admin.', lines_unknown: 'Refund it in Medusa Admin.', sold_unknown: 'Refund it in Medusa Admin.',
  own_payment_remainder: 'Refund the rest in Medusa Admin.',
  rounding_unknown: "This sale's cash rounding isn't known on this till. Refund it in Medusa Admin.",
};

// A sheet's Sync: it reads the open order from the store again. An answer for an order no longer open is dropped.
export function useSheetSync(orderId: string | undefined, read: (() => Promise<boolean>) | undefined) {
  const { session } = useSession();
  const [state, setState] = useState<'idle' | 'pending' | 'failed'>('idle');
  const pending = useRef<Promise<boolean> | null>(null);
  useEffect(() => {
    setState('idle');
    return () => { pending.current = null; };
  }, [orderId, session?.baseUrl, session?.token]);
  useEffect(() => {
    if (state !== 'failed') return;
    const timer = setTimeout(() => setState('idle'), 6_000);
    return () => clearTimeout(timer);
  }, [state]);
  const refresh = read && (async () => {
    setState('pending');
    const request = pending.current = read();
    const refreshed = await request;
    if (pending.current === request) setState(refreshed ? 'idle' : 'failed');
  });
  return { state, refresh };
}

export function SheetSyncFailed({ testID }: { testID: string }) {
  return <View pointerEvents="box-none" className="absolute inset-x-0 top-2 z-10 items-center px-2">
    <RefreshFailedToast testID={testID} title="Couldn't refresh this order."
      description="The copy on this device is unchanged. Check your connection and try again." />
  </View>;
}

// One stored sale, read-only, in a right-hand sheet as WCPOS v2 opens an order.
// A labelled muted line in a sheet's customer block; nothing for an empty value or the table's '—'.
export function DetailLine({ testID, label, value }: { testID: string; label: string; value?: string }) {
  if (!value || value === '—') return null;
  return <View testID={testID}>
    <Text className="mb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</Text>
    <Text className="text-sm text-foreground">{value}</Text>
  </View>;
}

export function OrderCustomerBlock({ testID, name, email, billing, phone, shipping, taxIds, note }: {
  testID: 'order-detail' | 'store-order-detail'; name?: string; email?: string; billing?: string; phone?: string; shipping?: string;
  taxIds?: readonly { type: string; value: string }[]; note?: string;
}) {
  const showShipping = shipping?.trim() && shipping !== '—' && shipping.trim() !== billing?.trim();
  const hasFacts = (billing && billing !== '—') || showShipping || taxIds?.length;
  return <View testID={`${testID}-customer`}>
    <Text className="mb-2 text-base font-semibold text-foreground">Customer</Text>
    <View className="flex-row items-center gap-3">
      {name?.trim()
        ? <Avatar size="md" tone="primary" fallback={customerInitials(name)} testID={`${testID}-customer-avatar`} />
        : <View testID={`${testID}-customer-avatar`} aria-hidden importantForAccessibility="no-hide-descendants"
          className="h-10 w-10 items-center justify-center rounded-full bg-muted">
          <UserIcon className="text-muted-foreground" />
        </View>}
      <View className="min-w-0 flex-1">
        <Text numberOfLines={1} className="text-base font-medium text-foreground">{name || email || 'Guest'}</Text>
        {name && email ? <Text testID={`${testID}-email`} numberOfLines={1} className="text-xs text-muted-foreground">{email}</Text> : null}
      </View>
    </View>
    {/* WCPOS v2 orders/view/sections/customer.tsx places the billing phone above the note. */}
    {phone?.trim() ? <Text testID={`${testID}-phone`} className="mt-1 text-xs text-muted-foreground">{phone}</Text> : null}
    {/* v2 orders/view/sections/customer.tsx places the note above the addresses. */}
    {note ? <View testID={`${testID}-note`} className="mt-3 rounded-r-md border border-l-4 border-border border-l-primary bg-primary/5 px-3 py-2.5">
      <Text className="text-xs font-semibold text-foreground">Customer note</Text>
      <Text testID={`${testID}-note-text`} className="mt-0.5 text-xs text-foreground/80">{note}</Text>
    </View> : null}
    {hasFacts ? <View className="mt-3 gap-3">
      <DetailLine testID={`${testID}-billing`} label="Billing address" value={billing} />
      {showShipping ? <DetailLine testID={`${testID}-shipping`} label="Shipping address" value={shipping} /> : null}
      {taxIds?.length ? <View testID={`${testID}-tax-ids`}>
        <Text className="mb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">Tax IDs</Text>
        {taxIds.map(({ type, value }, index) => <View key={index} className="flex-row gap-2">
          <Text className="text-sm text-foreground">{(MEDUSA_TAX_ID_TYPES.find(item => item.value === type) ?? MEDUSA_TAX_ID_TYPES.find(item => item.value === 'other'))?.label}</Text>
          <Text className="text-sm text-foreground">{value}</Text>
        </View>)}
      </View> : null}
    </View> : null}
  </View>;
}

export function OrderDetailSheet({ order, onClose, formatDate, onRetry, onFlush, onRefresh, stuck, storeOrder, thumbnails, onReopen, refunds, refundStamps, refundDetails, onRetryRefundDetails, refundsUnread, billing, phone, shipping, cashierNames, receiptEmail, initialView = 'detail', onReceiptChange }: {
  refundDetails?: 'loading' | 'failed'; onRetryRefundDetails?: () => void;
  refundsUnread?: boolean; // `storeOrder` is still the list's copy, without the figures a refund needs: too early to say why there is none.
  refundStamps?: ReadonlyMap<string, { createdAt: string; by?: string }>;
  initialView?: 'detail' | 'receipt';
  /** The receipt was opened (true) or left (false) inside the sheet. */
  onReceiptChange?: (showing: boolean) => void;
  receiptEmail?: { online: boolean; send: (orderId: string, email: string) => Promise<void>; drain: () => void; onUnauthorized: () => void };
  cashierNames?: Readonly<Record<string, string>>;
  order: PosOrder | null; onClose: () => void; formatDate: (iso: string) => string;
  onRetry: (orderIds: string[]) => Promise<number>; onFlush: () => Promise<void>;
  onRefresh?: (order: PosOrder) => Promise<boolean>; // Reads a sale the store has again; false when that failed.
  stuck?: UseOrderOutboxResult['state']['stuck'];
  /** The store's copy of this sale and this till's `pos_refunds`: Refund (ADR 0026, #569) needs both. */
  storeOrder?: StoreOrder | null; refunds?: PosRefundCollection;
  thumbnails?: ReadonlyMap<string, string>; // By Medusa line id, matched to the till's lines through `storeOrder`.
  onReopen?: (order: StoreOrder) => void;
  /** The Billing Address the sale's table row shows ('—' when it has none). */
  billing?: string;
  phone?: string;
  shipping?: string;
}) {
  const { session } = useSession();
  const [reprint, setReprint] = useState<false | 'direct' | 'fromOrder'>(initialView === 'receipt' ? 'direct' : false);
  const showReceipt = (showing: boolean) => { setReprint(showing ? 'fromOrder' : false); onReceiptChange?.(showing); };
  const orders = useOutboxOrders();
  const sessions = orders ? registerCollections(orders).sessions : null;
  const registers = useRegisterList();
  const orderId = order?.id, sessionId = order?.sessionId;
  const [resolved, setResolved] = useState<{ orderId: string; sessionId: string; name: string }>();
  useEffect(() => {
    if (!reprint || !orderId || !sessionId) return;
    let active = true;
    void saleRegisterName(sessionId, sessions, registers).then(name => {
      if (active) setResolved(name ? { orderId, sessionId, name } : undefined);
    });
    return () => { active = false; };
  }, [reprint, orderId, sessionId, sessions, registers]);
  const [tab, setTab] = useState<'view' | 'json'>('view');
  const [syncing, setSyncing] = useState(false);
  const sync = useSheetSync(order?.id, order?.syncStatus === 'applied' && order.serverRefs?.orderId && onRefresh ? () => onRefresh(order) : undefined);
  const [sent, setSent] = useState<{ saleId: string; email: string; at: number } | null>(null);
  const baseUrl = session?.baseUrl ?? '';
  const emailQueue = useReceiptEmailQueue(defaultStorage(), baseUrl);
  useReceiptEmailSent(baseUrl, row => {
    if (receiptEmail && row.saleId === order?.id) setSent({ saleId: row.saleId, email: row.email, at: Date.now() });
  });
  // Key on the id rather than the order so a live sync-status update keeps the receipt up.
  useEffect(() => { setReprint(initialView === 'receipt' ? 'direct' : false); setTab('view'); setSent(null); }, [order?.id, initialView]);
  const { onRefund, refundedMinor, pendingRefunds, refusal, overlays } = useOrderRefundFlow({ storeOrder, refunds, tenders: order?.payments,
    cashRoundings: order?.cashRoundings, resetKey: order?.id });
  const adminNotice = refusal && !refundDetails && !refundsUnread ? REFUND_ADMIN_TEXT[refusal] : undefined;
  const paidMinor = order ? exactPaidMinor(order) : 0;
  const money = (amount: number) => (order ? formatMoney({ amount, currency: order.currency }) : undefined) ?? '';
  const settings = session?.baseUrl ? loadCachedSettings(defaultStorage(), session.baseUrl) : null;
  const taxLabels = storeTaxLabels(settings);
  const cashier = order ? ordersTableCells(order, cashierNames).cashier : '';
  const detailReceipt = order && !reprint ? buildReceiptDataFromPosOrder(order, { storeName: '', paymentMethods: TILL_PAYMENT_METHODS, taxLabels }) : null;
  const figures = order && detailReceipt ? receiptDetailFigures(detailReceipt, order) : null;
  // The receipt builder and formatter keep one item per order line, in order; the store may return its lines in another.
  if (thumbnails) figures?.lineItems.forEach((item, index) => {
    const storeLine = storeOrder?.lines.find(line => line.clientLineId === order?.lines[index].id);
    if (storeLine) item.imageUrl = thumbnails.get(storeLine.id);
  });
  // TallyUI pos-order/pay-back.ts:40: sentPayments omits legs cut to zero.
  const visiblePayments = order && detailReceipt
    ? order.payments.filter(leg => !(leg.amountMinor === 0 && (leg.paidBackMinor ?? 0) > 0)) : [];
  const refund = order && detailReceipt ? (detailReceipt.paidBack ? terminalRefundOwedMinor(order) : refundDueOf(order)) : 0;
  // The reprint names the same cashier as the sheet's meta line.
  const receipt = reprint && order ? buildReceiptDataFromPosOrder(order, {
    registerName: resolved && resolved.orderId === order.id && resolved.sessionId === sessionId ? resolved.name : undefined,
    storeName: settings?.storeName ?? '', storeAddress: settings?.location.receiptAddress ?? settings?.location.addressLine, paymentMethods: TILL_PAYMENT_METHODS, taxLabels,
    ...(order.cashierRef ? { cashier } : {}),
    // WCPOS v2 receipt/use-receipt-document.ts uses useAwaitsStore(order.uuid) until the store applies the sale.
    ...(order.syncStatus === 'pending' ? { awaitingStore: true } : {}),
  }) : null;
  const reprintReceipt = receipt && order ? { ...receipt, header: { ...receipt.header, orderNumber: orderReference(order) } } : null;
  const outcome = receiptEmail ? paidEmailNotice(emailQueue, order?.id, sent) : undefined;
  const notice = outcome?.kind === 'failed' ? <EmailReceiptFailed email={outcome.email} reason={outcome.reason!} />
    : outcome?.kind === 'queued' ? <EmailReceiptQueued email={outcome.email} />
    : outcome?.kind === 'sent' ? <EmailReceiptSent email={outcome.email} /> : undefined;
  const emailReceipt = receiptEmail && order && session ? <EmailReceipt orderId={order.serverRefs?.orderId} defaultEmail={order.customer?.email}
    online={receiptEmail.online} send={receiptEmail.send} onUnauthorized={receiptEmail.onUnauthorized}
    queue={(email, attempted) => {
      const storage = defaultStorage();
      enqueueReceiptEmail(storage, session.baseUrl, order.id, email, Date.now(), attempted);
      const queued = receiptEmailQueued(storage, session.baseUrl, order.id, email);
      if (queued) receiptEmail.drain();
      return queued;
    }} onSentChange={result => {
      if (result === null) setSent(null);
      else if (!result.queued) setSent({ saleId: order.id, email: result.email, at: Date.now() });
    }} /> : undefined;
  return <><Dialog open={order !== null} onOpenChange={(open) => {
    if (open) return;
    if (reprint === 'fromOrder') showReceipt(false);
    else onClose();
  }}>
    {order ? <DialogContent side="right" testID="order-detail-sheet" className="max-w-[640px] flex-col p-0">
      {sync.state === 'failed' && <SheetSyncFailed testID="order-sync-failed" />}
      <Tabs value={tab} onValueChange={(value) => setTab(value as 'view' | 'json')}>
      <View className="min-h-12 flex-row items-center justify-between pl-4 pr-12 pt-4">
        <DialogTitle className="min-w-0 flex-1 text-lg font-semibold" numberOfLines={1}>{`Order ${orderReference(order)}`}</DialogTitle>
        <PanelClose testID="order-detail-dismiss" label="Close panel" />
      </View>
      {!reprint && <View className="px-4 pt-2"><TabsList className={recordTabListClasses}>
          <TabsTrigger value="view" testID="order-detail-tab-view" className={recordTabTriggerClasses(tab === 'view')}><Text>View</Text></TabsTrigger>
          <TabsTrigger value="json" testID="order-detail-tab-json" className={recordTabTriggerClasses(tab === 'json')}><Text>JSON</Text></TabsTrigger>
        </TabsList></View>}
      {reprintReceipt ? <ReceiptReprintView testID="order-detail-receipt-view" receipt={reprintReceipt} posOrder={order}
        onBack={() => showReceipt(false)} emailReceipt={emailReceipt} notice={notice} />
        : detailReceipt && figures && <><TabsContent value="view" className="mt-0 flex-1">
      <OrderDetail testID="order-detail" orderNumber={`Order ${orderReference(order)}`}
        status={isPartiallyRefunded(paidMinor, refundedMinor) ? 'partially-refunded' : orderStatusBadge(order)}
        showOrderNumber={false}
        {...figures}
        meta={[formatDate(order.createdAt), { text: settings?.storeName ?? '', emphasis: true }, cashier === '—' ? '' : cashier]}
        metaAccessory={<PosSourceBadge testID="order-detail-pos" />}
        couponCodes={order.coupons?.map((coupon) => coupon.code.toUpperCase()).join(', ') || undefined}
        shippingMethod={[...new Set(order.shipping?.map((line) => line.name).filter(Boolean))].join(', ') || undefined}
        customerSlot={<View testID="order-detail-notices" className="gap-1">
          {/* The notices OrdersList showed under each sale. */}
          <OrderSyncNotices order={order} stuck={stuck} retryLabel="Sync">
            {terminalRefusalText(order) ? <Text testID="order-detail-terminal-refusal" className="text-destructive">
              {terminalRefusalText(order)}</Text> : null}
          </OrderSyncNotices>
        </View>}
        paymentSlot={<View className="gap-1">
          {refundedMinor !== null ? <NetPaymentRow testID="order-detail-net-payment" money={money} refundedMinor={refundedMinor}
            paidMinor={paidMinor} /> : null}
          <Text className="mt-2 text-base font-semibold text-foreground">{visiblePayments.length > 1 ? 'Payments' : 'Payment'}</Text>
          {visiblePayments.map((payment: PosOrder['payments'][number] & { status?: PaymentLegStatus }) => <SummaryPaymentRow
            key={payment.id} section currency={order.currency} testIDPrefix="order-detail-payment"
            // v2 (docs orders/index.mdx, tender labels.ts): a captured cash leg reads Paid, any other Captured.
            capturedLabel={payment.method === 'cash' ? 'Paid' : undefined}
            payment={{ id: payment.id, label: paymentLabel(payment.method), amountMinor: payment.amountMinor,
              tenderedMinor: payment.tenderedMinor, changeMinor: legChangeShownMinor(payment), status: payment.status ?? 'captured' }}>
            {payment.reference ? <Text testID={`order-detail-payment-reference-${payment.id}`} className="text-xs text-muted-foreground">
              {payment.reference}</Text> : null}
            {payment.tenderedMinor === undefined && (payment.changeMinor ?? 0) > 0 ? <View testID={`order-detail-payment-change-${payment.id}`} className="flex-row justify-between">
              <Text className="text-xs text-muted-foreground">Change</Text>
              <Text className="text-xs text-muted-foreground">{money(payment.changeMinor ?? 0)}</Text>
            </View> : null}
          </SummaryPaymentRow>)}
          {detailReceipt.paidBack?.map((cut, index) => <Text key={index} testID={`order-detail-paid-back-${index}`} className="text-sm text-foreground">
            {`${cut.kind === 'cash_returned' ? 'Cash returned' : `Refund owed to ${cut.methodTitle ?? 'this payment method'}`} ${money(cut.amountMinor)}`}
          </Text>)}
          {refundedMinor === null && capturedMinor(order.payments) >= detailReceipt.totals.totalMinor && <Text testID="order-detail-paid-in-full" className="text-sm text-success">Paid in full</Text>}
          {refund > 0 ? <View testID={detailReceipt.paidBack ? 'order-detail-refund-owed' : 'order-detail-refund-due'} className="flex-row justify-between">
            <Text className="text-sm text-foreground">{detailReceipt.paidBack ? 'Refund owed' : 'Refund due'}</Text>
            <Text className="text-sm text-foreground">{money(refund)}</Text>
          </View> : null}
          {refundedMinor !== null ? <RefundRow testID="order-detail-refunded" money={money} refundedMinor={refundedMinor} /> : null}
          {adminNotice ? <Text testID="order-refund-admin" className="text-sm text-muted-foreground">{adminNotice}</Text> : null}
          <OrderRefundsSection storeOrder={storeOrder} pending={pendingRefunds} money={money} testID="order-refunds" stamps={refundStamps} formatDate={formatDate}
            details={refundDetails} onRetry={onRetryRefundDetails} />
        </View>}
        footerSlot={<OrderCustomerBlock testID="order-detail"
          name={order.customer?.name || undefined} email={order.customer?.email} billing={billing} phone={phone} shipping={shipping} taxIds={order.customer?.taxIds} note={order.note} />}
        onReopen={order.syncStatus === 'applied' && storeOrder && onReopen ? () => onReopen(storeOrder) : undefined}
        onRefund={onRefund}
        onSync={canSyncOrder(order) ? () => {
          setSyncing(true);
          // A failed send shows in the outbox's own state, so the sheet ignores the rejection.
          syncOrder({ flush: onFlush, requeue: onRetry }, order).catch(() => {}).finally(() => setSyncing(false));
        } : sync.refresh}
        syncDisabled={canSyncOrder(order) ? syncing : sync.state === 'pending'}
        onClose={onClose}
        onReceipt={() => showReceipt(true)} />
      </TabsContent>
      <TabsContent value="json" className="flex-1">
        <ScrollView className="flex-1" contentContainerClassName="gap-2 px-4 pb-4">
          <RecordJsonView record={order} testID="order-detail-json" />
        </ScrollView>
      </TabsContent></>}
      </Tabs>
    </DialogContent> : null}
  </Dialog>
    {overlays}
  </>;
}
