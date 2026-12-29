import { useState, useSyncExternalStore } from 'react';
import {
  createPrintQueue, createSystemPrintTransport, DEFAULT_RECEIPT_HTML_TEMPLATE, RECEIPT_SCHEMA_VERSION, receiptTemplateData,
  renderLogiclessTemplate, renderReceiptHtml, SYSTEM_PRINTER_ID, type PrintTransport, type ReceiptData, type ReceiptPaper,
} from '@tallyui/pos';
import { formatReceiptDate } from './format-date';
import { nativePrintHtml } from './native-print';
import { localDay } from './reports';
import type { SessionStorage } from './session';

export type ReceiptTemplateId = 'standard' | 'thermal-80mm' | 'thermal-58mm' | 'gift';

// v2's Settings › Printing "Receipt templates". Standard is the receipt the paid screen and Orders print today; the
// thermal two are TallyUI's DEFAULT_RECEIPT_TEMPLATES, rendered by renderReceiptHtml for their paper.
export const RECEIPT_TEMPLATES: readonly { id: ReceiptTemplateId; name: string; tag: string; paper?: ReceiptPaper; page?: boolean }[] = [
  { id: 'standard', name: 'Standard Receipt', tag: 'HTML' },
  { id: 'thermal-80mm', name: 'Thermal Receipt (80mm)', tag: 'Thermal 80mm', paper: '80mm', page: true },
  { id: 'thermal-58mm', name: 'Thermal Receipt (58mm)', tag: 'Thermal 58mm', paper: '58mm', page: true },
  { id: 'gift', name: 'Gift Receipt', tag: 'HTML', page: true },
];

// v2 keeps the template choice per device; Medusa has no store setting for it.
const PREFIX = 'medusapos.receipt-template.';
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export function loadReceiptTemplate(storage: SessionStorage | null, baseUrl: string): ReceiptTemplateId {
  try {
    const id: unknown = JSON.parse(storage?.getItem(PREFIX + baseUrl) ?? 'null');
    if (id === 'gift') return 'standard';
    return RECEIPT_TEMPLATES.find((template) => template.id === id)?.id ?? 'standard';
  } catch { return 'standard'; }
}

/** Whether the device stored it. After a refused write the listeners hear nothing: the choice stays what the device holds. */
function store(storage: SessionStorage | null, key: string, value: unknown): boolean {
  if (!storage) return false;
  try { storage.setItem(key, JSON.stringify(value)); } catch { return false; }
  listeners.forEach((listener) => listener());
  return true;
}

export function saveReceiptTemplate(storage: SessionStorage | null, baseUrl: string, id: ReceiptTemplateId): boolean {
  // Gift follows the v2 rule "The pick lasts for that sale only."
  return id !== 'gift' && store(storage, PREFIX + baseUrl, id);
}

// The template a document shows: the till's saved default until one is picked. v2: "The pick lasts for that sale only."
export function useReceiptTemplate(storage: SessionStorage | null, baseUrl: string, documentKey?: string) {
  const read = () => loadReceiptTemplate(storage, baseUrl);
  const saved = useSyncExternalStore(subscribe, read, read);
  const [pick, setPick] = useState<{ documentKey?: string; id: ReceiptTemplateId } | null>(null);
  if (pick && pick.documentKey !== documentKey) setPick(null);
  return { templateId: pick?.id ?? saved, setPick: (id: ReceiptTemplateId) => setPick({ documentKey, id }) };
}

const PRINTER_PREFIX = 'medusapos.receipt-printer.';
function receiptPrinters(storage: SessionStorage | null, baseUrl: string): Record<string, unknown> {
  try {
    const saved = JSON.parse(storage?.getItem(PRINTER_PREFIX + baseUrl) ?? 'null');
    return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
  } catch { return {}; }
}

/** The printer saved for this template, the print dialog's id included; null is Auto, nothing usable saved. */
export function loadReceiptPrinter(storage: SessionStorage | null, baseUrl: string, templateId: ReceiptTemplateId): string | null {
  const id = receiptPrinters(storage, baseUrl)[templateId];
  return typeof id === 'string' && id ? id : null;
}

export function saveReceiptPrinter(storage: SessionStorage | null, baseUrl: string, templateId: ReceiptTemplateId, printerId: string | null): boolean {
  const { [templateId]: _replaced, ...others } = receiptPrinters(storage, baseUrl);
  return store(storage, PRINTER_PREFIX + baseUrl, printerId === null ? others : { ...others, [templateId]: printerId });
}

export function useReceiptPrinter(storage: SessionStorage | null, baseUrl: string, templateId: ReceiptTemplateId) {
  const read = () => loadReceiptPrinter(storage, baseUrl, templateId);
  return { printerId: useSyncExternalStore(subscribe, read, read), save: (id: string | null) => saveReceiptPrinter(storage, baseUrl, templateId, id) };
}

export function useReceiptPrinterPick(storage: SessionStorage | null, baseUrl: string, templateId: ReceiptTemplateId, documentKey?: string) {
  const { printerId: autoId } = useReceiptPrinter(storage, baseUrl, templateId);
  const [selection, setSelection] = useState<{ templateId: ReceiptTemplateId; documentKey?: string; id: string } | null>(null);
  const pick = selection && selection.templateId === templateId && selection.documentKey === documentKey ? selection.id : null;
  if (selection && pick === null) setSelection(null);
  return { autoId, pick, printerId: pick ?? autoId,
    setPick: (id: string | null) => setSelection(id === null ? null : { templateId, documentKey, id }) };
}

// A fixed sale for previews and test prints: two lines, paid in cash with change, no tax.
export function sampleReceipt(store: { name: string; address?: string; currency: string }, now: Date = new Date()): ReceiptData {
  return {
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    software: { name: '', plugin_version: '', app_version: '', app_build: '', platform: '' },
    register: { id: '', name: '' },
    fiscal: { document_type: 'sale', is_reprint: false, reprint_count: 0, qr_payload: '' },
    header: { storeName: store.name, storeAddress: store.address, orderNumber: 'Sample', date: now.toISOString() },
    lineItems: [
      { name: 'Sample item', sku: '', quantity: 2, unitPriceMinor: 500, lineTotalMinor: 1000, displayAmountMinor: 1000, displayDiscounts: [] },
      { name: 'Another item', sku: '', quantity: 1, unitPriceMinor: 750, lineTotalMinor: 750, displayAmountMinor: 750, displayDiscounts: [] },
    ],
    fees: [],
    shipping: [],
    discounts: [],
    orderDiscountMinor: 0,
    totals: { taxInclusive: false, subtotalMinor: 1750, discountMinor: 0, taxLines: [], taxMinor: 0, totalMinor: 1750 },
    payments: [{ method: 'cash', amountMinor: 2000 }],
    changeDueMinor: 250,
    footer: {},
    currency: store.currency,
  };
}

// The preview and Download PDF measure the page by its body's right edge, so the "Awaiting store" note is only as wide as
// its text: a plain block spans the whole frame and doubled the PDF's width.
const COLUMN_PAGE_STYLE = '<style>body { margin: 0 } [data-receipt-awaiting-store] { width: fit-content }</style>';

// A whole page around TallyUI's rendered (sanitized) receipt fragment, for a preview frame or the print dialog.
export function receiptTemplatePage(paper: ReceiptPaper, receipt: ReceiptData): string {
  return '<!doctype html><html><head><meta charset="utf-8"><title>Receipt</title>' + COLUMN_PAGE_STYLE + '</head>'
    + `<body>${renderReceiptHtml(receipt, { paper })}</body></html>`;
}

// Mirrors TU's AWAITING_STORE_LINE (@tallyui/pos receipt/types.ts:8), which 6.25.0 does not export.
const AWAITING_STORE_HTML = '<div data-receipt-awaiting-store="">Awaiting store · not yet confirmed</div>';

// The Standard receipt as a whole page for the OS print dialog on a native till: TallyUI's logicless HTML template, with
// the dates the on-screen Receipt prints.
export function standardReceiptPage(receipt: ReceiptData): string {
  return '<!doctype html><html><head><meta charset="utf-8"><title>Receipt</title></head><body>'
    + (receipt.awaitingStore === true ? AWAITING_STORE_HTML : '')
    + `${renderLogiclessTemplate(DEFAULT_RECEIPT_HTML_TEMPLATE, receiptTemplateData(receipt, { formatDate: formatReceiptDate }))}</body></html>`;
}

export const GIFT_RECEIPT_RETURN_POLICY = 'Items may be returned or exchanged within 30 days with this receipt.';

export const GIFT_RECEIPT_HTML_TEMPLATE = `<div style="width: 360px; box-sizing: border-box; margin: 0; padding: 20px; font: 14px/1.5 Georgia, serif; color: #111; background: white; overflow-wrap: anywhere;">
  <div style="text-align: center;"><div style="font-size: 20px; font-weight: 600; letter-spacing: 0.01em;">{{storeName}}</div>
    {{#addressLines}}<div style="margin-top: 2px; font: 11px/1.5 -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #4b4b4b;">{{.}}</div>{{/addressLines}}</div>
  <div style="display: flex; align-items: center; gap: 12px; margin: 18px 0 4px;"><div style="flex: 1; border-top: 1px solid #111;"></div>
    <h2 style="margin: 0; font: 600 11px/1.5 -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; letter-spacing: 0.3em; text-transform: uppercase;">Gift Receipt</h2><div style="flex: 1; border-top: 1px solid #111;"></div></div>
  <div style="display: flex; flex-wrap: wrap; gap: 4px 14px; padding: 10px 0; font: 11px/1.5 -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;">
    <div><span style="color: #6b6b6b;">Order</span> <strong>#{{orderNumber}}</strong></div><div><span style="color: #6b6b6b;">Date</span> <strong>{{date}}</strong></div>
    {{#cashier}}<div><span style="color: #6b6b6b;">{{cashierLabel}}</span> <strong>{{cashier}}</strong></div>{{/cashier}}{{#customer}}<div><span style="color: #6b6b6b;">Customer</span> <strong>{{customer}}</strong></div>{{/customer}}</div>
  <table style="width: 100%; margin-top: 8px; border-collapse: collapse; text-align: left; font: 13px/1.5 -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;">
    <thead style="border-top: 1.5px solid #111; border-bottom: 1px solid #111; font-size: 10px; text-transform: uppercase; letter-spacing: 0.16em; color: #6b6b6b;"><tr><th style="padding: 6px 4px 6px 0;">Item</th><th style="padding: 6px 4px;">SKU</th><th style="padding: 6px 0 6px 4px; text-align: right;">Qty</th></tr></thead>
    <tbody>{{#lines}}<tr style="vertical-align: top; border-bottom: 1px solid #e5e5e5;"><td style="padding: 6px 4px 6px 0;">{{name}}{{#options}}<div style="margin-top: 2px; font-size: 11px; color: #6b6b6b;">{{text}}</div>{{/options}}</td>
      <td style="padding: 6px 4px; font: 11px/1.5 ui-monospace, 'SF Mono', Menlo, Consolas, monospace; color: #6b6b6b;">{{sku}}</td><td style="padding: 6px 0 6px 4px; text-align: right; font-variant-numeric: tabular-nums;">{{qty}}</td></tr>{{/lines}}</tbody></table>
  {{#note}}<div style="margin-top: 16px; padding-left: 10px; border-left: 3px solid #111;"><div style="margin-bottom: 4px; font: 600 10px/1.5 -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; letter-spacing: 0.2em; text-transform: uppercase; color: #6b6b6b;">A message for you</div>
    <div style="font-style: italic; white-space: pre-wrap;">{{note}}</div></div>{{/note}}
  <div style="margin-top: 20px; padding-top: 10px; border-top: 1px solid #111; font: 11px/1.55 -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #4b4b4b;">${GIFT_RECEIPT_RETURN_POLICY}
    <div style="margin-top: 4px; font-family: ui-monospace, 'SF Mono', Menlo, Consolas, monospace; letter-spacing: 0.06em; white-space: nowrap;">#{{orderNumber}}{{#day}} · {{day}}{{/day}}</div></div>
</div>`;

export function giftReceiptData({ header, lineItems, footer }: ReceiptData) {
  const soldAt = new Date(header.date);
  return {
    storeName: header.storeName, addressLines: (header.storeAddress ?? '').split('\n').map(line => line.trim()).filter(Boolean),
    // The template writes the #; a store order's number already has one.
    orderNumber: header.orderNumber.replace(/^#/, ''), date: formatReceiptDate(header.date), cashier: header.cashier,
    // The foot repeats the day, so a slip with its top torn off can still be checked against the return period.
    day: Number.isNaN(soldAt.getTime()) ? '' : localDay(soldAt),
    cashierLabel: header.cashierKind === 'till' ? 'Till' : 'Cashier', customer: header.customer,
    lines: lineItems.map(({ name, sku, quantity, attributes }) => ({ name, sku, qty: quantity,
      options: Object.entries(attributes ?? {}).map(([key, value]) => ({ text: `${key}: ${value}` })) })),
    note: footer.note,
  };
}

export function giftReceiptPage(receipt: ReceiptData): string {
  return '<!doctype html><html><head><meta charset="utf-8"><title>Gift receipt</title>' + COLUMN_PAGE_STYLE + '</head>'
    + `<body>${receipt.awaitingStore === true ? AWAITING_STORE_HTML : ''}${renderLogiclessTemplate(GIFT_RECEIPT_HTML_TEMPLATE, giftReceiptData(receipt))}</body></html>`;
}

export function receiptHtmlPage(templateId: ReceiptTemplateId, receipt: ReceiptData): string | undefined {
  if (templateId === 'gift') return giftReceiptPage(receipt);
  const paper = RECEIPT_TEMPLATES.find((template) => template.id === templateId)?.paper;
  return paper ? receiptTemplatePage(paper, receipt) : undefined;
}

export function receiptPrintPage(templateId: ReceiptTemplateId, receipt: ReceiptData): string {
  return receiptHtmlPage(templateId, receipt) ?? standardReceiptPage(receipt);
}

// One queue for the print dialog, as v2 keeps one per printer. A job's own transport (a test's fake) is looked up by
// its id; otherwise it goes to TallyUI's system print transport, created on first use.
const jobTransports = new Map<string, PrintTransport>();
let systemTransport: PrintTransport | undefined;
const queue = createPrintQueue({
  transportFor: () => ({
    name: 'receipt-templates',
    print: (job) => (jobTransports.get(job.id) ?? (systemTransport ??= createSystemPrintTransport(nativePrintHtml ? { printHtml: nativePrintHtml } : undefined))).print(job),
  }),
});
let jobCount = 0;

export function printReceiptPage(html: string, transport?: PrintTransport): Promise<void> {
  const id = `receipt-template-test-${++jobCount}`;
  if (transport) jobTransports.set(id, transport);
  return queue.print(SYSTEM_PRINTER_ID, { id, kind: 'test', html }).finally(() => jobTransports.delete(id));
}

// A finished sale's thermal receipt, from the paid screen: the same print dialog queue, as a receipt job.
export function printSalePage(html: string, transport?: PrintTransport): Promise<void> {
  const id = `receipt-sale-${++jobCount}`;
  if (transport) jobTransports.set(id, transport);
  return queue.print(SYSTEM_PRINTER_ID, { id, kind: 'receipt', html }).finally(() => jobTransports.delete(id));
}
