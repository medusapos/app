import { useEffect, useRef, useState } from 'react';
import { Platform, ScrollView, View } from 'react-native';
import {
  Avatar, avatarInitials, Dialog, DialogClose, DialogContent, DialogTitle, IconButton, OrderDetail, orderReference, OrderSyncNotices, Receipt,
  Tabs, TabsContent, TabsList, TabsTrigger, Text, XIcon,
} from '@tallyui/components';
import { formatMoney, type StoreOrder } from '@tallyui/core';
import { buildReceiptDataFromPosOrder, capturedMinor, refundDueOf, terminalRefundOwedMinor, type PaymentLegStatus, type PosOrder, type PosRefundCollection, type UseOrderOutboxResult } from '@tallyui/pos';
import { TILL_PAYMENT_METHODS } from '../lib/card-payments';
import { legChangeShownMinor } from '../lib/change-due';
import {
  canSyncOrder, orderStatusBadge, paymentLabel, receiptDetailFigures, receiptTaxLabel, syncOrder, terminalRefusalText,
} from '../lib/order-detail';
import { formatReceiptDate } from '../lib/format-date';
import { ordersTableCells } from '../lib/orders-table';
import { useOutboxOrders } from '../lib/outbox-context';
import { usePrinterProfiles } from '../lib/printers';
import { printWindow } from '../lib/printing-settings';
import { enqueueReceiptEmail, paidEmailNotice, useReceiptEmailQueue, useReceiptEmailSent } from '../lib/receipt-email-queue';
import { downloadReceiptPdf, receiptPdfFileName } from '../lib/receipt-pdf';
import { RECEIPT_ZOOM_PRINT_RULES } from '../lib/receipt-zoom';
import { printSalePage, RECEIPT_TEMPLATES, receiptTemplatePage, useReceiptPrinter, useReceiptTemplate } from '../lib/receipt-templates';
import { defaultStorage } from '../lib/session';
import { useSession } from '../lib/session-context';
import { loadCachedSettings } from '../lib/store-settings';
import { printReceiptToNetwork } from '../lib/thermal-printing';
import { EmailReceipt, EmailReceiptFailed, EmailReceiptQueued, EmailReceiptSent } from './email-receipt';
import { useOrderRefundFlow } from './order-refund-flow';
import { exactPaidMinor, NetPaymentRow, OrderRefundsSection, RefundRow } from './order-refunds-section';
import { PosSourceBadge } from './orders-table';
import { PaidFooter } from './paid-footer';
import { chosenNetworkPrinter, ReceiptPickers, ThermalPaidReceipt } from './receipt-pickers';
import { ReceiptZoom } from './receipt-zoom';
import { receiptTaxIdsFooter } from './receipt-tax-ids';
import { RecordJsonView } from './record-json-view';
import { SummaryPaymentRow } from './summary-payments';

// While a reprint shows, a print keeps only it: other branches collapse, its ancestors stop positioning, clipping and
// painting, and it moves to the page's top left. Inert without a reprint on the page, so the paid screen prints as before.
const RECEIPT = '[data-print="receipt"]';
const RECEIPT_PRINT_CSS = `@media print {
  body:has(${RECEIPT}) *:not(:has(${RECEIPT})):not(${RECEIPT}):not(${RECEIPT} *) { display: none !important }
  :has(${RECEIPT}) { visibility: hidden; position: static !important; overflow: visible !important; transform: none !important }
  ${RECEIPT} { visibility: visible; position: absolute !important; top: 0; left: 0; width: 100%; height: auto !important; overflow: visible !important }
  ${RECEIPT_ZOOM_PRINT_RULES}
}`;
export function injectReceiptPrintStyle() {
  if (Platform.OS !== 'web' || typeof document === 'undefined' || document.getElementById('order-receipt-print-style')) return;
  const style = document.createElement('style');
  style.id = 'order-receipt-print-style';
  style.textContent = RECEIPT_PRINT_CSS;
  document.head.appendChild(style);
}

// One stored sale, read-only, in a right-hand sheet as WCPOS v2 opens an order.
// A labelled muted line in a sheet's customer block; nothing for an empty value or the table's '—'.
export function DetailLine({ testID, label, value }: { testID: string; label: string; value?: string }) {
  if (!value || value === '—') return null;
  return <View testID={testID}>
    <Text className="text-xs font-semibold uppercase text-muted-foreground">{label}</Text>
    <Text className="text-sm text-foreground">{value}</Text>
  </View>;
}

export function OrderCustomerBlock({ testID, name = 'Guest', billing, note }: {
  testID: 'order-detail' | 'store-order-detail'; name?: string; billing?: string; note?: string;
}) {
  return <View testID={`${testID}-customer`} className="gap-1">
    <Text className="text-xs font-semibold text-muted-foreground">Customer</Text>
    <View className="flex-row items-center gap-2">
      <Avatar size="sm" tone="primary" fallback={avatarInitials(name)} testID={`${testID}-customer-avatar`} />
      <Text className="text-sm text-foreground">{name}</Text>
    </View>
    <DetailLine testID={`${testID}-billing`} label="Billing address" value={billing} />
    {note ? <Text testID={`${testID}-note`} className="text-sm text-muted-foreground">{`Customer note: ${note}`}</Text> : null}
  </View>;
}

export function OrderDetailSheet({ order, onClose, formatDate, onRetry, onFlush, stuck, storeOrder, refunds, billing, cashierNames, receiptEmail, initialView = 'detail' }: {
  initialView?: 'detail' | 'receipt';
  receiptEmail?: { online: boolean; send: (orderId: string, email: string) => Promise<void>; drain: () => void; onUnauthorized: () => void };
  cashierNames?: Readonly<Record<string, string>>;
  order: PosOrder | null; onClose: () => void; formatDate: (iso: string) => string;
  onRetry: (orderIds: string[]) => Promise<number>; onFlush: () => Promise<void>;
  stuck?: UseOrderOutboxResult['state']['stuck'];
  /** The store's copy of this sale and this till's `pos_refunds`: Refund (ADR 0026, #569) needs both. */
  storeOrder?: StoreOrder | null; refunds?: PosRefundCollection;
  /** The Billing Address the sale's table row shows ('—' when it has none). */
  billing?: string;
}) {
  const { session } = useSession();
  const [reprint, setReprint] = useState(initialView === 'receipt');
  const [tab, setTab] = useState<'view' | 'json'>('view');
  const [syncing, setSyncing] = useState(false);
  const [sent, setSent] = useState<{ saleId: string; email: string; at: number } | null>(null);
  const baseUrl = session?.baseUrl ?? '';
  const emailQueue = useReceiptEmailQueue(defaultStorage(), baseUrl);
  useReceiptEmailSent(baseUrl, row => {
    if (receiptEmail && row.saleId === order?.id) setSent({ saleId: row.saleId, email: row.email, at: Date.now() });
  });
  // Key on the id rather than the order so a live sync-status update keeps the receipt up.
  useEffect(() => { setReprint(initialView === 'receipt'); setTab('view'); setSent(null); }, [order?.id, initialView]);
  const { onRefund, refundedMinor, pendingRefunds, overlays } = useOrderRefundFlow({ storeOrder, refunds, tenders: order?.payments,
    cashRoundings: order?.cashRoundings, resetKey: order?.id });
  useEffect(() => { if (reprint) injectReceiptPrintStyle(); }, [reprint]);
  const money = (amount: number) => (order ? formatMoney({ amount, currency: order.currency }) : undefined) ?? '';
  const settings = session?.baseUrl ? loadCachedSettings(defaultStorage(), session.baseUrl) : null;
  const cashier = order ? ordersTableCells(order, cashierNames).cashier : '';
  const { templateId, save } = useReceiptTemplate(defaultStorage(), session?.baseUrl ?? '');
  const printers = usePrinterProfiles(useOutboxOrders());
  const { printerId, save: savePrinter } = useReceiptPrinter(defaultStorage(), session?.baseUrl ?? '', templateId);
  const pickers = Platform.OS === 'web';
  const detailReceipt = order && !reprint ? buildReceiptDataFromPosOrder(order, { storeName: '', paymentMethods: TILL_PAYMENT_METHODS }) : null;
  const refund = order && detailReceipt ? (detailReceipt.paidBack ? terminalRefundOwedMinor(order) : refundDueOf(order)) : 0;
  const paper = pickers ? RECEIPT_TEMPLATES.find((template) => template.id === templateId)?.paper : undefined;
  // The reprint names the same cashier as the sheet's meta line.
  const receipt = reprint && order ? buildReceiptDataFromPosOrder(order, {
    storeName: settings?.storeName ?? '', storeAddress: settings?.location.addressLine, paymentMethods: TILL_PAYMENT_METHODS,
    ...(order.cashierRef ? { cashier } : {}),
  }) : null;
  const reprintReceipt = receipt && order ? { ...receipt, header: { ...receipt.header, orderNumber: orderReference(order) } } : null;
  const page = paper && reprintReceipt ? receiptTemplatePage(paper, reprintReceipt) : null;
  const networkPrinter = paper ? chosenNetworkPrinter(templateId, printers, printerId) : undefined;
  // The paid screen's Download PDF (web): a thermal page, or Standard's card column (the Receipt's last child).
  const receiptRef = useRef<View>(null);
  const downloadPdf = Platform.OS === 'web' && reprintReceipt ? (() => {
    const fileName = receiptPdfFileName(reprintReceipt.header.orderNumber);
    return () => downloadReceiptPdf(page ? { html: page }
      : { element: (receiptRef.current as unknown as HTMLElement).lastElementChild as HTMLElement }, fileName);
  })() : undefined;
  const outcome = receiptEmail ? paidEmailNotice(emailQueue, order?.id, sent) : undefined;
  const notice = outcome?.kind === 'failed' ? <EmailReceiptFailed email={outcome.email} reason={outcome.reason!} />
    : outcome?.kind === 'queued' ? <EmailReceiptQueued email={outcome.email} />
    : outcome?.kind === 'sent' ? <EmailReceiptSent email={outcome.email} /> : undefined;
  const emailReceipt = receiptEmail && order && session ? <EmailReceipt orderId={order.serverRefs?.orderId} defaultEmail={order.customer?.email}
    online={receiptEmail.online} send={receiptEmail.send} onUnauthorized={receiptEmail.onUnauthorized}
    queue={(email, attempted) => {
      enqueueReceiptEmail(defaultStorage(), session.baseUrl, order.id, email, Date.now(), attempted);
      receiptEmail.drain();
    }} onSentChange={result => {
      if (result === null) setSent(null);
      else if (!result.queued) setSent({ saleId: order.id, email: result.email, at: Date.now() });
    }} /> : undefined;
  return <><Dialog open={order !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
    {order ? <DialogContent side="right" testID="order-detail-sheet" className="flex-col p-0">
      <Tabs value={tab} onValueChange={(value) => setTab(value as 'view' | 'json')}>
      <View className="flex-row items-center justify-end px-4 pt-4">
        <DialogTitle className="sr-only">{`Order ${orderReference(order)}`}</DialogTitle>
        {!reprint && <TabsList className="flex-1 flex-row">
          <TabsTrigger value="view" testID="order-detail-tab-view" className="flex-1"><Text>View</Text></TabsTrigger>
          <TabsTrigger value="json" testID="order-detail-tab-json" className="flex-1"><Text>JSON</Text></TabsTrigger>
        </TabsList>}
        <DialogClose asChild>
          <IconButton variant="ghost" size="sm" testID="order-detail-dismiss" accessibilityLabel="Close panel">
            <XIcon size={16} />
          </IconButton>
        </DialogClose>
      </View>
      {receipt ? <ScrollView testID="order-detail-receipt-view" dataSet={{ print: 'receipt' }} className="flex-1">
        {pickers && <ReceiptPickers templateId={templateId} onTemplateChange={save} printers={printers} printerId={printerId} onPrinterChange={savePrinter} />}
        {page ? <><ReceiptZoom><ThermalPaidReceipt page={page} /></ReceiptZoom>
          <PaidFooter key={`${templateId}:${networkPrinter?.id ?? 'system'}`}
            print={paper && networkPrinter && reprintReceipt ? () => printReceiptToNetwork(networkPrinter, reprintReceipt, paper) : () => printSalePage(page)}
            doneLabel="Back" newSale={() => setReprint(false)} downloadPdf={downloadPdf} emailReceipt={emailReceipt} notice={notice} />
        </> : <><ReceiptZoom><View ref={receiptRef}>
          <Receipt receipt={receipt} posOrder={order} taxLabel={receiptTaxLabel} formatDate={formatReceiptDate} actions={false}
            footerSlot={receiptTaxIdsFooter(order.customer?.taxIds)} />
        </View></ReceiptZoom>
          <PaidFooter key={templateId} print={printWindow} doneLabel="Back" newSale={() => setReprint(false)} downloadPdf={downloadPdf} emailReceipt={emailReceipt} notice={notice} />
        </>}
      </ScrollView> : detailReceipt && <><TabsContent value="view" className="mt-0 flex-1">
      <OrderDetail testID="order-detail" orderNumber={`Order ${orderReference(order)}`} status={orderStatusBadge(order)}
        {...receiptDetailFigures(detailReceipt, receiptTaxLabel)}
        meta={[formatDate(order.createdAt), { text: settings?.storeName ?? '', emphasis: true }, cashier === '—' ? '' : cashier]}
        metaAccessory={<PosSourceBadge testID="order-detail-pos" />}
        couponCodes={order.coupons?.map((coupon) => coupon.code.toUpperCase()).join(', ') || undefined}
        shippingMethod={[...new Set(order.shipping?.map((line) => line.name).filter(Boolean))].join(', ') || undefined}
        customerSlot={<View testID="order-detail-notices" className="gap-1">
          {/* The notices OrdersList showed under each sale. */}
          <OrderSyncNotices order={order} stuck={stuck}>
            {terminalRefusalText(order) ? <Text testID="order-detail-terminal-refusal" className="text-destructive">
              {terminalRefusalText(order)}</Text> : null}
          </OrderSyncNotices>
        </View>}
        paymentSlot={<View className="gap-1">
          {refundedMinor !== null ? <NetPaymentRow testID="order-detail-net-payment" money={money} refundedMinor={refundedMinor}
            paidMinor={exactPaidMinor(order)} /> : null}
          <Text className="text-xs font-semibold text-muted-foreground">Payment</Text>
          {/* TallyUI pos-order/pay-back.ts:40: sentPayments omits legs cut to zero. */}
          {order.payments.filter(leg => !(leg.amountMinor === 0 && (leg.paidBackMinor ?? 0) > 0)).map((payment: PosOrder['payments'][number] & { status?: PaymentLegStatus }) => <SummaryPaymentRow
            key={payment.id} currency={order.currency} testIDPrefix="order-detail-payment" capturedLabel="Paid"
            payment={{ id: payment.id, label: paymentLabel(payment.method), amountMinor: payment.amountMinor,
              tenderedMinor: payment.tenderedMinor, changeMinor: legChangeShownMinor(payment), status: payment.status ?? 'captured' }}>
            {payment.reference ? <Text testID={`order-detail-payment-reference-${payment.id}`} className="text-sm text-muted-foreground">
              {payment.reference}</Text> : null}
            {payment.tenderedMinor === undefined && (payment.changeMinor ?? 0) > 0 ? <View testID={`order-detail-payment-change-${payment.id}`} className="flex-row justify-between">
              <Text className="text-sm text-muted-foreground">Change</Text>
              <Text className="text-sm text-muted-foreground">{money(payment.changeMinor ?? 0)}</Text>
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
          <OrderRefundsSection storeOrder={storeOrder} pending={pendingRefunds} money={money} testID="order-refunds" />
        </View>}
        footerSlot={order.customer || (billing && billing !== '—') || order.note ? <OrderCustomerBlock testID="order-detail"
          name={order.customer?.name || order.customer?.email || undefined} billing={billing} note={order.note} /> : undefined}
        onRefund={onRefund}
        onSync={canSyncOrder(order) ? () => {
          setSyncing(true);
          // A failed send shows in the outbox's own state, so the sheet ignores the rejection.
          syncOrder({ flush: onFlush, requeue: onRetry }, order).catch(() => {}).finally(() => setSyncing(false));
        } : undefined}
        syncDisabled={syncing}
        onClose={onClose}
        onReceipt={() => setReprint(true)} />
      </TabsContent>
      <TabsContent value="json" className="flex-1">
        <ScrollView className="flex-1" contentContainerClassName="gap-2 px-4 pb-4">
          <Text className="text-lg font-bold text-foreground">{`Order ${orderReference(order)}`}</Text>
          <RecordJsonView record={order} testID="order-detail-json" />
        </ScrollView>
      </TabsContent></>}
      </Tabs>
    </DialogContent> : null}
  </Dialog>
    {overlays}
  </>;
}
