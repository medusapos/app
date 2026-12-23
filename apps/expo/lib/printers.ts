import { useEffect, useState } from 'react';
import type { RxCollection } from 'rxdb';
import type { PrinterFormDraft, PrinterWebEndpoint } from '@tallyui/components';
import {
  mintUuid, PRINTER_PROFILES_COLLECTION, PrintError, SYSTEM_PRINTER_ID,
  type PosOrder, type PrinterProfile, type PrinterProfileCollection, type PrintTransport,
} from '@tallyui/pos';
import { printReceiptPage } from './receipt-templates';

// v2's built-in system printer, the print dialog; its id is the print queue's id.
export const BUILT_IN_PRINTER: PrinterProfile = {
  id: SYSTEM_PRINTER_ID, name: 'Print dialog', connectionType: 'system', isBuiltIn: true, isDefault: true,
};

// A raw 9100 socket accepts the bytes and says nothing about the job.
export function printerAcknowledgesJob({ connectionType, vendor, port }: PrinterProfile): boolean {
  return connectionType === 'network' && (vendor === 'epson' || vendor === 'star')
    && port !== undefined && [443, 8043, 80, 8008].includes(port);
}

// The plain-http printer ports the hosted app's connect-src allows (vercel.json): Epson's and Star's.
const HOSTED_HTTP_PORTS = [8008, 80];

/** The address a browser prints to and why, for the printer form. The scheme, port and path are those of
 * `@tallyui/pos` network-sinks.ts; the words are v2's (web-network-defaults.ts), except over HTTP from a secure page:
 * only Chromium can allow that, and only on the ports vercel.json's connect-src names (e2e/lan-printer.spec.ts). */
export function printerWebEndpoint({ vendor, address, port }: Pick<PrinterProfile, 'vendor' | 'address' | 'port'>, https: boolean): PrinterWebEndpoint | undefined {
  const host = address?.trim();
  if (!host || (vendor !== 'epson' && vendor !== 'star')) return undefined;
  const { name, path, secure, plain } = vendor === 'epson'
    ? { name: 'Epson ePOS', path: '/cgi-bin/epos/service.cgi', secure: [8043, 443], plain: 8008 }
    : { name: 'Star WebPRNT', path: '/StarWebPRNT/SendMessage', secure: [443], plain: 80 };
  const webPort = port === undefined || port === 9100 ? (https ? secure[0]! : plain) : port;
  const overHttps = secure.includes(webPort);
  const overHttp = !https ? `Using ${name} over HTTP. Chrome or Edge may ask for permission to access your local network.`
    : HOSTED_HTTP_PORTS.includes(webPort)
      ? `Using ${name} over HTTP. Chrome or Edge will ask to access your local network: choose Allow. Other browsers block this on a secure page, so use port ${secure[0]} there.`
      : `This secure page can't use HTTP on port ${webPort}. Use port ${secure[0]}, or port ${plain} in Chrome or Edge.`;
  return {
    url: `${overHttps ? 'https' : 'http'}://${host}:${webPort}${path}`,
    explanation: overHttps
      ? `Using ${name} over HTTPS because ${https ? 'this page is secure and ' : ''}port ${webPort} is selected. The printer needs an SSL certificate this browser trusts.`
      : overHttp,
  };
}

/** Adds the built-in printer when absent. A doc already there (even renamed) is kept as it is: a conflict is no error. */
export async function ensureBuiltInPrinter(collection: PrinterProfileCollection): Promise<void> {
  const { error } = await collection.bulkInsert([BUILT_IN_PRINTER]);
  const failed = error.find((e) => e.status !== 409);
  if (failed) throw new Error(`ensureBuiltInPrinter: the built-in printer was not written (${failed.status})`);
}

/** The `printer_profiles` collection of the database `orders` belongs to, as `openOrderStore` adds it. */
export function printerProfilesOf(orders: RxCollection<PosOrder>): PrinterProfileCollection | undefined {
  return (orders.database?.collections as unknown as Record<string, PrinterProfileCollection> | undefined)?.[PRINTER_PROFILES_COLLECTION];
}

const byShelf = (a: PrinterProfile, b: PrinterProfile) =>
  Number(!!b.isBuiltIn) - Number(!!a.isBuiltIn) || a.name.localeCompare(b.name);

/** This till's printers, live: built-in first, then by name. Without a collection, just the built-in. Never writes. */
export function usePrinterProfiles(orders: RxCollection<PosOrder> | null): PrinterProfile[] {
  return usePrinterProfilesRead(orders).profiles;
}

export function usePrinterProfilesRead(orders: RxCollection<PosOrder> | null) {
  const collection = orders ? printerProfilesOf(orders) : undefined;
  const [seen, setSeen] = useState<{ collection: PrinterProfileCollection; profiles: PrinterProfile[] } | null>(null);
  useEffect(() => {
    if (!collection) return;
    const subscription = collection.find().$.subscribe((docs) => {
      setSeen({ collection, profiles: docs.map((doc) => doc.toJSON() as PrinterProfile).sort(byShelf) });
    });
    return () => subscription.unsubscribe();
  }, [collection]);
  // An empty live list (the built-in insert failed on open) shows the built-in alone, as no collection does.
  const profiles = collection && seen?.collection === collection ? seen.profiles : undefined;
  return { profiles: profiles?.length ? profiles : [BUILT_IN_PRINTER], reading: !!collection && profiles === undefined };
}

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => ENTITIES[c]!);

/** A short, plain test page for a printer: no scripts, no external resources. */
export function printerTestPage({ printerName, storeName, now = new Date() }: { printerName: string; storeName: string; now?: Date }): string {
  return '<!doctype html><html><head><meta charset="utf-8"><title>Test print</title>'
    + '<style>body { margin: 16px; font: 14px sans-serif; color: #000; background: #fff }</style></head><body>'
    + `<h1>Test print</h1><p>${escapeHtml(printerName)}</p><p>${escapeHtml(storeName)}</p>`
    + `<p>${escapeHtml(now.toLocaleString())}</p><p>If you can read this, the printer works.</p></body></html>`;
}

/** The system printer's test page, through the print dialog's queue. A network printer's goes through thermal-printing's printTestReceipt. */
export function printTestPage(profile: PrinterProfile, html: string, transport?: PrintTransport): Promise<void> {
  if (profile.connectionType === 'system') return printReceiptPage(html, transport);
  return Promise.reject(new PrintError('unsupported', `No transport for ${profile.connectionType} printers yet`));
}

// Epson network printers speak ESC/POS; Star network printers speak ESC/POS, StarPRNT or Star Line Mode.
export const PRINTER_REFUSALS = {
  system: 'The built-in Print dialog already prints through this browser. Choose Network.',
  vendor: 'A browser can reach Epson and Star printers only. Choose Epson or Star.',
  language: 'Epson printers speak ESC/POS. Choose ESC/POS as the printer language.',
  name: 'Another printer has this name.',
  builtIn: 'The built-in printer cannot be changed.',
  failed: 'The printer was not saved. Try again.',
} as const;

const isBuiltInId = (id: string | undefined, docs: PrinterProfile[]) =>
  id === SYSTEM_PRINTER_ID || docs.some((doc) => doc.id === id && doc.isBuiltIn);

export function printerDraftRefusal(draft: PrinterFormDraft): string | null {
  if (draft.connectionType === 'system') return PRINTER_REFUSALS.system;
  if (draft.vendor !== 'epson' && draft.vendor !== 'star') return PRINTER_REFUSALS.vendor;
  if (draft.language !== undefined && draft.language !== 'esc-pos') {
    if (draft.vendor !== 'star' || (draft.language !== 'star-prnt' && draft.language !== 'star-line')) return PRINTER_REFUSALS.language;
  }
  return null;
}

/**
 * Adds a printer, or replaces printer `id` whole (a key the form dropped leaves no stale value). Returns the refusal
 * the form shows, or null once saved. Set as default clears it on the others; the built-in keeps its own flag.
 */
export async function savePrinter(collection: PrinterProfileCollection, draft: PrinterFormDraft, id?: string): Promise<string | null> {
  const refusal = printerDraftRefusal(draft);
  if (refusal) return refusal;
  try {
    const docs = (await collection.find().exec()).map((doc) => doc.toJSON() as PrinterProfile);
    if (draft.isBuiltIn || isBuiltInId(id, docs)) return PRINTER_REFUSALS.builtIn;
    const name = draft.name.trim();
    if (docs.some((doc) => doc.id !== id && doc.name.trim().toLowerCase() === name.toLowerCase())) return PRINTER_REFUSALS.name;
    const profile: PrinterProfile = { ...draft, name, id: id ?? mintUuid() };
    const cleared = profile.isDefault
      ? docs.filter((doc) => doc.id !== profile.id && !doc.isBuiltIn && doc.isDefault).map((doc) => ({ ...doc, isDefault: false }))
      : [];
    // One write for the printer and the defaults it clears.
    const { error } = await collection.bulkUpsert([profile, ...cleared]);
    return error.length > 0 ? PRINTER_REFUSALS.failed : null;
  } catch {
    return PRINTER_REFUSALS.failed;
  }
}

/** Removes printer `id`; the built-in printer is never removed. */
export async function deletePrinter(collection: PrinterProfileCollection, id: string): Promise<void> {
  const doc = await collection.findOne(id).exec();
  if (!doc || doc.isBuiltIn || id === SYSTEM_PRINTER_ID) return;
  await doc.remove();
}
