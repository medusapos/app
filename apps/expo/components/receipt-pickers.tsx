import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Platform, View, useWindowDimensions } from 'react-native';
import { orderReference, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Text } from '@tallyui/components';
import type { PaymentMethodDescriptor } from '@tallyui/core';
import { buildReceiptData, networkSinkFor, resolvePrinter, type PosOrder, type PrinterProfile, type ReceiptData, type ReceiptPaper, type SentOrder } from '@tallyui/pos';
import { RECEIPT_TEMPLATES, receiptTemplatePage, type ReceiptTemplateId } from '../lib/receipt-templates';
import { BUILT_IN_PRINTER } from '../lib/printers';

// Matches the till's PHONE_MAX_WIDTH in apps/expo/components/sale-screen.tsx.
const PHONE_MAX_WIDTH = 768;

// The built-in's words, as Settings › Printing shows them.
export const printerLabel = (profile: PrinterProfile) => profile.isBuiltIn ? 'Print dialog' : profile.name;

// v2's paid-screen Template and Printer selects, above the receipt; screen only, not printed.
export function ReceiptPickers({ templateId, onTemplateChange, printers, autoPrinterId, printerPick, onPrinterChange, topInset = 0 }: {
  templateId: ReceiptTemplateId;
  onTemplateChange: (id: ReceiptTemplateId) => void;
  printers: PrinterProfile[];
  autoPrinterId?: string | null;
  printerPick?: string | null;
  onPrinterChange?: (id: string | null) => void;
  /** Space above the block when it leads the paid screen (no headline above it). */
  topInset?: number;
}) {
  const phone = useWindowDimensions().width < PHONE_MAX_WIDTH;
  const template = RECEIPT_TEMPLATES.find((t) => t.id === templateId) ?? RECEIPT_TEMPLATES[0]!;
  const { listed, printer } = resolveReceiptPrinter(templateId, printers, printerPick, autoPrinterId);
  const picked = printer.id === printerPick;
  const name = printerLabel(printer);
  const row = (label: string, select: ReactNode) => <View className={phone ? 'flex-col gap-1' : 'flex-row items-center gap-4'}>
    <Text className={phone ? 'text-sm text-muted-foreground' : 'w-32 shrink-0 text-sm text-muted-foreground'}>{label}</Text>
    <View className={phone ? 'w-full' : 'flex-1'}>{select}</View>
  </View>;
  // v2 (receipt-body.tsx PropertyList) runs the selects across the pane, edge to edge with the preview below (px-3).
  return <View dataSet={{ print: 'hide' }} style={{ paddingTop: topInset + 16 }} className="w-full gap-2 px-3">
    {row('Template', <Select value={{ value: template.id, label: template.name }}
      onValueChange={(option) => { if (option) onTemplateChange(option.value as ReceiptTemplateId); }}>
      <SelectTrigger testID="receipt-template-select" accessibilityLabel="Template" className="min-h-12"><SelectValue placeholder="Template" className="text-foreground" /></SelectTrigger>
      <SelectContent>
        {RECEIPT_TEMPLATES.map((t) => <SelectItem key={t.id} testID={`receipt-template-option-${t.id}`} value={t.id} label={t.name} className="min-h-12">
          <Text>{t.name}</Text>
        </SelectItem>)}
      </SelectContent>
    </Select>)}
    {row('Printer', <Select value={{ value: picked ? printer.id : '', label: picked ? name : `Auto — ${name}` }}
      onValueChange={(option) => { if (option) onPrinterChange?.(option.value || null); }}>
      <SelectTrigger testID="receipt-printer-select" accessibilityLabel="Printer" className="min-h-12"><SelectValue placeholder="Printer" className="text-foreground" /></SelectTrigger>
      <SelectContent>
        <SelectItem testID="receipt-printer-auto" value="" label="Auto" className="min-h-12"><Text>Auto</Text></SelectItem>
        {listed.map((p) => {
          const label = printerLabel(p);
          return <SelectItem key={p.id} testID={`receipt-printer-option-${p.id}`} value={p.id} label={label} className="min-h-12"><Text>{label}</Text></SelectItem>;
        })}
      </SelectContent>
    </Select>)}
  </View>;
}

export function ReceiptMismatchNote() {
  return <View testID="receipt-printer-mismatch" dataSet={{ print: 'hide' }}
    className="mx-3 my-2 rounded-md border border-amber-300 bg-amber-50 p-2">
    <Text className="text-xs text-amber-800">
      This thermal template will print its on-screen preview through the print dialog. To print it as designed,
      choose a receipt printer (add one in Settings &gt; Printing) or an HTML template.
    </Text>
  </View>;
}

export function receiptPrintersFor(templateId: ReceiptTemplateId, printers: PrinterProfile[]): PrinterProfile[] {
  const system = printers.filter((profile) => profile.connectionType === 'system');
  if (!system.length) system.push(BUILT_IN_PRINTER);
  return RECEIPT_TEMPLATES.find((template) => template.id === templateId)?.paper
    // Android sends to no network printer yet (at1), so it lists none.
    ? system.concat(printers.filter((profile) => Platform.OS !== 'android' && profile.connectionType === 'network' && networkSinkFor(profile) !== null)) : system;
}

// The pick, else the template's saved printer, else (v2's Auto) the first whose paper fits, the default printer first.
export function resolveReceiptPrinter(templateId: ReceiptTemplateId, printers: PrinterProfile[], printerId?: string | null, autoId?: string | null) {
  const listed = receiptPrintersFor(templateId, printers);
  const paper = RECEIPT_TEMPLATES.find((template) => template.id === templateId)?.paper;
  const printer = listed.find((p) => p.id === printerId) ?? listed.find((p) => p.id === autoId)
    ?? resolvePrinter({ template: { id: templateId, engine: paper ? 'thermal' : 'html', paper }, profiles: listed }) ?? listed[0]!;
  return { listed, printer };
}

export function chosenNetworkPrinter(templateId: ReceiptTemplateId, printers: PrinterProfile[], printerId: string): PrinterProfile | undefined {
  return receiptPrintersFor(templateId, printers).find((p) => p.id === printerId && p.connectionType === 'network');
}

// The sale as a thermal template prints it, in place of the Standard receipt: the same buildReceiptData call and config
// TallyUI's Receipt makes, rendered for the template's paper.
export function paidReceiptData({ order, posOrder, store, cashier, registerId, registerName, paymentMethods, awaitingStore, taxLabels }: {
  order: SentOrder;
  posOrder?: PosOrder;
  awaitingStore?: boolean;
  paymentMethods?: readonly PaymentMethodDescriptor[];
  store: { name: string; address?: string };
  cashier: string;
  registerId: string;
  registerName?: string;
  taxLabels?: Record<number, string>;
}): ReceiptData {
  const receipt = buildReceiptData(order, {
    storeName: store.name, storeAddress: store.address, cashier, register: registerId, paymentMethods,
    registerName, taxLabels,
    ...(awaitingStore === true ? { awaitingStore: true } : {}),
  }, posOrder);
  return posOrder ? { ...receipt, header: { ...receipt.header, orderNumber: orderReference(posOrder) } } : receipt;
}

export function thermalPaidPage({ paper, ...args }: { paper: ReceiptPaper } & Parameters<typeof paidReceiptData>[0]): string {
  return receiptTemplatePage(paper, paidReceiptData(args));
}

// The frame's width: the page's own, plus the scrollbar only while the frame, at the height that width gives it,
// still scrolls (a classic scrollbar, #667); in between, just wide (so tall) enough that the frame no longer scrolls.
// Chromium sizes the frame's viewport in whole pixels, so the frame must be at least ceil(height) tall once fitted;
// the extra pixel keeps it there through floating-point error in the box's height over the scale (#677).
export function fittedFrameWidth({ right, bar, height }: { right: number; bar: number; height: number },
  box: { width: number; height: number }) {
  if (!box.height) return right + bar;
  return Math.min(right + bar, Math.max(right, Math.ceil(box.width * (Math.ceil(height) + 1) / box.height)));
}

// The thermal page in a sandboxed frame, filling the box its parent gives it; the paid footer and Settings' preview show it.
// The page is a fixed-width column (48ch at 80mm, ~400px), wider than a phone's frame: the frame takes the page's own
// width and is scaled down to the box, never up, its layout height grown by 1/scale so the drawn height fills the box.
// allow-same-origin (never allow-scripts, so nothing runs in the frame) lets onLoad measure the loaded page's right edge,
// its height and its scrollbar (0 when it does not scroll, or the scrollbar overlays); srcDoc stays the printed page untouched.
// A new box (a rotation, a window resize) measures the loaded page again, once its frame is resized for that box, since a
// frame that did not scroll at load may scroll now (#678). The scrollbar's width, once seen, is kept: a frame fitted not
// to scroll shows none. Only the box triggers a measure, and a measure never changes the box, so it cannot loop.
export function FittedReceiptFrame({ page, title, testID }: { page: string; title: string; testID: string }) {
  const [measured, setMeasured] = useState({ right: 0, bar: 0, height: 0 });
  const [box, setBox] = useState({ width: 0, height: 0 });
  const loaded = useRef<HTMLIFrameElement | null>(null);
  const natural = fittedFrameWidth(measured, box);
  const scale = natural && box.width ? Math.min(1, box.width / natural) : 1;
  const measure = (frame: HTMLIFrameElement) => {
    const doc = frame.contentDocument;
    if (!doc?.body || !frame.contentWindow) return;
    const edge = Math.max(0, ...Array.from(doc.body.children, (el) => el.getBoundingClientRect().right));
    const bar = frame.contentWindow.innerWidth - doc.documentElement.clientWidth;
    setMeasured((was) => ({ right: Math.ceil(edge), bar: Math.max(was.bar, bar), height: doc.documentElement.getBoundingClientRect().height }));
  };
  useLayoutEffect(() => { loaded.current = null; }, [page]);
  useLayoutEffect(() => { if (loaded.current) measure(loaded.current); }, [box.width, box.height]);
  // The scaled frame's taller layout box is clipped, not grown into.
  return <View className="flex-1 overflow-hidden"
    onLayout={(event) => setBox({ width: event.nativeEvent.layout.width, height: event.nativeEvent.layout.height })}>
    <iframe srcDoc={page} sandbox="allow-same-origin" title={title} data-testid={testID}
      onLoad={(event) => measure(loaded.current = event.currentTarget)}
      style={{ width: scale < 1 ? natural : '100%', height: box.height ? box.height / scale : '100%', flexShrink: 0, border: 0,
        background: '#fff', transform: scale < 1 ? `scale(${scale})` : undefined, transformOrigin: '0 0' }} />
  </View>;
}

// The paid footer's thermal receipt: the fitted frame in a bordered box.
export function ThermalPaidReceipt({ page }: { page: string }) {
  return <View className="w-full max-w-md self-center p-4">
    {/* 520 visible + the 1px borders. */}
    <View className="overflow-hidden rounded-md border border-border" style={{ height: 522 }}>
      <FittedReceiptFrame page={page} title="Receipt" testID="receipt-thermal-frame" />
    </View>
  </View>;
}
