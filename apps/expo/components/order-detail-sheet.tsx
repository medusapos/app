import { useEffect, useRef, useState } from 'react';
import { Platform, ScrollView, View } from 'react-native';
import {
  Button, Dialog, DialogClose, DialogContent, DialogTitle, IconButton, OrderDetail, orderReference, OrderSyncNotices, Receipt,
  Tabs, TabsContent, TabsList, TabsTrigger, Text, XIcon,
} from '@tallyui/components';
import { formatMoney, type StoreOrder } from '@tallyui/core';
import { buildReceiptDataFromPosOrder, capturedMinor, refundDueOf, type PosOrder, type PosRefundCollection, type UseOrderOutboxResult } from '@tallyui/pos';
import {
  canSyncOrder, orderDetailFigures, orderStatusBadge, paymentLabel, receiptTaxLabel, syncOrder,
} from '../lib/order-detail';
import { formatReceiptDate } from '../lib/format-date';
import { ordersTableCells } from '../lib/orders-table';
import { useOutboxOrders } from '../lib/outbox-context';
import { usePrinterProfiles } from '../lib/printers';
import { printWindow } from '../lib/printing-settings';
import { downloadReceiptPdf, receiptPdfFileName } from '../lib/receipt-pdf';
import { recordJson } from '../lib/record-json';
import { printSalePage, RECEIPT_TEMPLATES, receiptTemplatePage, useReceiptPrinter, useReceiptTemplate } from '../lib/receipt-templates';
import { defaultStorage } from '../lib/session';
import { useSession } from '../lib/session-context';
import { loadCachedSettings } from '../lib/store-settings';
import { printReceiptToNetwork } from '../lib/thermal-printing';
import { useOrderRefundFlow } from './order-refund-flow';
import { NetPaymentRow, OrderRefundsSection, RefundRow } from './order-refunds-section';
import { PaidFooter } from './paid-footer';
import { chosenNetworkPrinter, ReceiptPickers, ThermalPaidReceipt } from './receipt-pickers';

// While a reprint shows, a print keeps only it: other branches collapse, its ancestors stop positioning, clipping and
// painting, and it moves to the page's top left. Inert without a reprint on the page, so the paid screen prints as before.
const RECEIPT = '[data-print="receipt"]';
const RECEIPT_PRINT_CSS = `@media print {
  body:has(${RECEIPT}) *:not(:has(${RECEIPT})):not(${RECEIPT}):not(${RECEIPT} *) { display: none !important }
  :has(${RECEIPT}) { visibility: hidden; position: static !important; overflow: visible !important; transform: none !important }
  ${RECEIPT} { visibility: visible; position: absolute !important; top: 0; left: 0; width: 100%; height: auto !important; overflow: visible !important }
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
    <Text className="text-xs font-semibold text-muted-foreground">{label}</Text>
    <Text className="text-sm text-muted-foreground">{value}</Text>
  </View>;
}

export function OrderDetailSheet({ order, onClose, formatDate, onRetry, onFlush, stuck, storeOrder, refunds, billing, cashierNames }: {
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
  const [reprint, setReprint] = useState(false);
  const [tab, setTab] = useState<'view' | 'json'>('view');
  const [syncing, setSyncing] = useState(false);
  // Each sale opens on its detail; keyed on the id, so a live sync-status update keeps the receipt up.
  useEffect(() => { setReprint(false); setTab('view'); }, [order?.id]);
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
  const paper = pickers ? RECEIPT_TEMPLATES.find((template) => template.id === templateId)?.paper : undefined;
  // The reprint names the same cashier as the sheet's meta line.
  const receipt = reprint && order ? buildReceiptDataFromPosOrder(order, {
    storeName: settings?.storeName ?? '', storeAddress: settings?.location.addressLine,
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
        {page ? <><ThermalPaidReceipt page={page} />
          <PaidFooter key={`${templateId}:${networkPrinter?.id ?? 'system'}`}
            print={paper && networkPrinter && reprintReceipt ? () => printReceiptToNetwork(networkPrinter, reprintReceipt, paper) : () => printSalePage(page)}
            doneLabel="Back" newSale={() => setReprint(false)} downloadPdf={downloadPdf} />
        </> : <><View ref={receiptRef}>
          <Receipt receipt={receipt} posOrder={order} taxLabel={receiptTaxLabel} formatDate={formatReceiptDate} actions={false} />
        </View>
          <PaidFooter key={templateId} print={printWindow} doneLabel="Back" newSale={() => setReprint(false)} downloadPdf={downloadPdf} />
        </>}
      </ScrollView> : <><TabsContent value="view" className="mt-0 flex-1">
      <OrderDetail testID="order-detail" orderNumber={`Order ${orderReference(order)}`} status={orderStatusBadge(order)}
        {...orderDetailFigures(order)}
        meta={[formatDate(order.createdAt), settings?.storeName ?? '', cashier === '—' ? '' : cashier]}
        couponCodes={order.coupons?.map((coupon) => coupon.code.toUpperCase()).join(', ') || undefined}
        shippingMethod={[...new Set(order.shipping?.map((line) => line.name).filter(Boolean))].join(', ') || undefined}
        customerSlot={<View className="gap-1">
          <Text className="text-sm text-foreground">{order.customer?.name || order.customer?.email || 'Guest'}</Text>
          <DetailLine testID="order-detail-billing" label="Billing address" value={billing} />
          {order.note ? <Text testID="order-detail-note" className="text-sm text-muted-foreground">{`Customer note: ${order.note}`}</Text> : null}
          {/* The notices OrdersList showed under each sale. */}
          <View testID="order-detail-notices" className="gap-1"><OrderSyncNotices order={order} stuck={stuck} /></View>
        </View>}
        paymentSlot={<View className="gap-1">
          {refundedMinor !== null ? <NetPaymentRow testID="order-detail-net-payment" money={money} refundedMinor={refundedMinor}
            paidMinor={capturedMinor(order.payments)} /> : null}
          <Text className="text-xs font-semibold text-muted-foreground">Payment</Text>
          {order.payments.map((payment) => <View key={payment.id} className="gap-1">
            <View className="flex-row justify-between">
              <Text className="text-sm text-foreground">{paymentLabel(payment.method)}</Text>
              <Text className="text-sm text-foreground">{money(payment.amountMinor)}</Text>
            </View>
            {payment.reference ? <Text testID={`order-detail-payment-reference-${payment.id}`} className="text-sm text-muted-foreground">
              {payment.reference}</Text> : null}
            {(payment.changeMinor ?? 0) > 0 ? <View className="flex-row justify-between">
              <Text className="text-sm text-muted-foreground">Change</Text>
              <Text className="text-sm text-muted-foreground">{money(payment.changeMinor ?? 0)}</Text>
            </View> : null}
          </View>)}
          {refundDueOf(order) > 0 ? <View testID="order-detail-refund-due" className="flex-row justify-between">
            <Text className="text-sm text-foreground">Refund due</Text>
            <Text className="text-sm text-foreground">{money(refundDueOf(order))}</Text>
          </View> : null}
          {refundedMinor !== null ? <RefundRow testID="order-detail-refunded" money={money} refundedMinor={refundedMinor} /> : null}
          <OrderRefundsSection storeOrder={storeOrder} pending={pendingRefunds} money={money} testID="order-refunds" />
        </View>}
        onRefund={onRefund}
        footerSlot={<View className="flex-row gap-2">
          {canSyncOrder(order) ? <Button variant="outline" className="flex-1" testID="order-detail-sync" disabled={syncing}
            onPress={() => {
              setSyncing(true);
              // A failed send shows in the outbox's own state, so the sheet ignores the rejection.
              syncOrder({ flush: onFlush, requeue: onRetry }, order).catch(() => {}).finally(() => setSyncing(false));
            }}><Text>Sync</Text></Button> : null}
          <Button variant="outline" className="flex-1" testID="order-detail-close" onPress={onClose}><Text>Close</Text></Button>
          <Button variant="outline" className="flex-1" testID="order-detail-receipt" onPress={() => setReprint(true)}><Text>Receipt</Text></Button>
        </View>} />
      </TabsContent>
      <TabsContent value="json" className="flex-1">
        <ScrollView className="flex-1" contentContainerClassName="gap-2 px-4 pb-4">
          <Text className="text-lg font-bold text-foreground">{`Order ${orderReference(order)}`}</Text>
          <View className="rounded-md border border-border p-2">
            <Text testID="order-detail-json" selectable className="font-mono text-xs text-foreground">{recordJson(order)}</Text>
          </View>
        </ScrollView>
      </TabsContent></>}
      </Tabs>
    </DialogContent> : null}
  </Dialog>
    {overlays}
  </>;
}
