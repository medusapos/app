import { useEffect, useRef, type ReactNode } from 'react';
import { Platform, View } from 'react-native';
import type { RxCollection } from 'rxdb';
import { Receipt } from '@tallyui/components';
import type { PosOrder, ReceiptData } from '@tallyui/pos';
import { taxLabelFor } from '../lib/order-detail';
import { formatReceiptDate } from '../lib/format-date';
import { usePrinterProfiles } from '../lib/printers';
import { printWindow } from '../lib/printing-settings';
import { downloadReceiptPdf, receiptPdfFileName } from '../lib/receipt-pdf';
import { RECEIPT_ZOOM_PRINT_RULES } from '../lib/receipt-zoom';
import { nativePrintHtml } from '../lib/native-print';
import { printSalePage, RECEIPT_TEMPLATES, receiptHtmlPage, receiptPrintPage, useReceiptPrinterPick, useReceiptTemplate } from '../lib/receipt-templates';
import { defaultStorage } from '../lib/session';
import { useSession } from '../lib/session-context';
import { taxLabelsByRate } from '../lib/store-settings';
import { offersReceiptPickers, printReceiptToNetwork } from '../lib/thermal-printing';
import { GiftReceiptPreview } from './gift-receipt-preview';
import { NativeThermalReceipt } from './native-thermal-receipt';
import { PaidFooter } from './paid-footer';
import { chosenNetworkPrinter, ReceiptMismatchNote, ReceiptPickers, resolveReceiptPrinter, ThermalPaidReceipt } from './receipt-pickers';
import { ReceiptZoom } from './receipt-zoom';

// While a reprint shows, a print keeps only it: other branches collapse, its ancestors stop positioning, clipping and
// painting, and it moves to the page's top left. Inert without a reprint on the page, so the paid screen prints as before.
const RECEIPT = '[data-print="receipt"]';
const RECEIPT_PRINT_CSS = `@media print {
  [data-print="hide"] { display: none !important }
  body:has(${RECEIPT}) *:not(:has(${RECEIPT})):not(${RECEIPT}):not(${RECEIPT} *) { display: none !important }
  :has(${RECEIPT}) { visibility: hidden; position: static !important; overflow: visible !important; transform: none !important }
  ${RECEIPT} { visibility: visible; position: absolute !important; top: 0; left: 0; width: 100%; height: auto !important; overflow: visible !important }
  ${RECEIPT} { padding: 0 !important }
  ${RECEIPT} [data-print="scroll"] { overflow: visible !important; height: auto !important; max-height: none !important; flex: none !important;
    border: 0 !important; background: none !important; padding: 0 !important; margin: 0 !important }
  ${RECEIPT} [data-print="scroll"] > * { padding: 0 !important }
  ${RECEIPT_ZOOM_PRINT_RULES}
}`;
export function injectReceiptPrintStyle() {
  if (Platform.OS !== 'web' || typeof document === 'undefined' || document.getElementById('order-receipt-print-style')) return;
  const style = document.createElement('style');
  style.id = 'order-receipt-print-style';
  style.textContent = RECEIPT_PRINT_CSS;
  document.head.appendChild(style);
}

// A stored order's receipt printed again in its Orders sheet: the till's own sale (with `posOrder`) or a store order.
// As in WCPOS v2's receipt/print-sheet.tsx, the footer follows the scrolling body.
// `orders` comes from the sheet's owner: this view is drawn in a dialog, where useOutboxOrders gives null.
export function ReceiptReprintView({ orders, receipt, posOrder, onBack, emailReceipt, notice, testID }: {
  orders: RxCollection<PosOrder> | null; receipt: ReceiptData; posOrder?: PosOrder; onBack: () => void; emailReceipt?: ReactNode; notice?: ReactNode; testID: string;
}) {
  const { session } = useSession();
  useEffect(() => { injectReceiptPrintStyle(); }, []);
  const { templateId, setPick: setTemplatePick } = useReceiptTemplate(defaultStorage(), session?.baseUrl ?? '', receipt.header.orderNumber);
  const printers = usePrinterProfiles(orders);
  const { autoId, pick, printerId, setPick } = useReceiptPrinterPick(defaultStorage(), session?.baseUrl ?? '', templateId, receipt.header.orderNumber);
  const pickers = offersReceiptPickers(printers);
  const paper = pickers ? RECEIPT_TEMPLATES.find((template) => template.id === templateId)?.paper : undefined;
  const page = pickers && Platform.OS === 'web' ? receiptHtmlPage(templateId, receipt) : undefined;
  const networkPrinter = paper ? chosenNetworkPrinter(templateId, printers,
    resolveReceiptPrinter(templateId, printers, printerId, autoId).printer.id) : undefined;
  const printNetwork = paper && networkPrinter ? () => printReceiptToNetwork(networkPrinter, receipt, paper) : undefined;
  // A native till draws thermal templates directly and sends the chosen template's page to the OS print dialog.
  const printNative = nativePrintHtml ? () => printSalePage(receiptPrintPage(templateId, receipt)) : undefined;
  // The paid screen's Download PDF (web): a thermal page, or Standard's card column (the Receipt's last child).
  const receiptRef = useRef<View>(null);
  // TallyUI's Receipt asks for a label by rate alone, so two names at one rate read Tax n%.
  const taxLabels = taxLabelsByRate(receipt.totals.taxLines);
  const downloadPdf = Platform.OS === 'web' ? (() => {
    const fileName = receiptPdfFileName(receipt.header.orderNumber);
    return () => downloadReceiptPdf(page ? { html: page }
      : { element: (receiptRef.current as unknown as HTMLElement).lastElementChild as HTMLElement }, fileName);
  })() : undefined;
  return <View testID={testID} className="flex-1 min-h-0">
    {pickers && <ReceiptPickers templateId={templateId} onTemplateChange={setTemplatePick} printers={printers}
      autoPrinterId={autoId} printerPick={pick} onPrinterChange={setPick} />}
    {paper && !networkPrinter && <ReceiptMismatchNote />}
    <View dataSet={{ print: 'receipt' }} className={`min-h-0 flex-1 px-3 pb-3${pickers ? '' : ' pt-3'}`}>
      <ReceiptZoom frame={{ scrollTestID: `${testID}-scroll` }} enlarge={!!paper}>{page ? <ThermalPaidReceipt page={page} />
        : Platform.OS !== 'web' && templateId === 'gift' ? <GiftReceiptPreview receipt={receipt} />
        : Platform.OS !== 'web' && paper ? <NativeThermalReceipt receipt={receipt} paper={paper} />
        : <View ref={receiptRef}>
          <Receipt itemLayout="columns" receipt={receipt} posOrder={posOrder} taxLabel={(ppm) => taxLabelFor(taxLabels, ppm)} formatDate={formatReceiptDate} actions={false} />
        </View>}</ReceiptZoom>
    </View>
    {page ?
      <PaidFooter key={`${templateId}:${networkPrinter?.id ?? 'system'}`} printPrimary
        print={printNetwork ?? (() => printSalePage(page))}
        doneLabel="Back" newSale={onBack} downloadPdf={downloadPdf} emailReceipt={emailReceipt} notice={notice} />
      : <PaidFooter key={`${templateId}:${networkPrinter?.id ?? 'system'}`} printPrimary print={printNetwork ?? printNative ?? printWindow} doneLabel="Back" newSale={onBack} downloadPdf={downloadPdf} emailReceipt={emailReceipt} notice={notice} />}
  </View>;
}
