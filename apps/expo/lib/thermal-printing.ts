import { useEffect } from 'react';
import { Platform } from 'react-native';
import type { RxCollection } from 'rxdb';
import {
  canOpenDrawer, createEscPosTransport, createPrintQueue, networkSinkFor, openDrawerJob, PrintError, templateColumns,
  type EscPosSink, type PosOrder, type PrinterProfile, type PrintJob, type PrintTransport, type ReceiptData, type ReceiptPaper, type useSale,
} from '@tallyui/pos';
import { lanPrinterFetch } from './lan-printer-fetch';
import { nativePrintHtml } from './native-print';
import { NETWORK_PRINT_FAILED, NetworkPrintError, testPrintFailureText } from './print-failure';
import { printerTestPageBytes } from './printer-test-page';
import { printerProfilesOf } from './printers';
import { sampleReceipt } from './receipt-templates';

// One queue per printer id, as v2 keeps one per profile, so a printer that does not answer holds up only its own jobs.
// Each job brings its own transport (its profile and sink), looked up by job id as receipt-templates' jobTransports are.
const jobTransports = new Map<string, PrintTransport>();
const queue = createPrintQueue({
  transportFor: () => ({
    name: 'thermal-printing',
    print: (job) => jobTransports.get(job.id)?.print(job) ?? Promise.reject(new PrintError('failed', `No transport for ${job.id}`)),
  }),
});
let jobCount = 0;

/**
 * Sends `job` to a network Epson or Star printer, over ePOS-Print or WebPRNT unless a test passes its own `sink`. A native
 * till sends only to a printer on this network (lanPrinterFetch); Android sends nothing yet (desk ruling 2026-12-09, A2).
 */
export function printToNetwork(profile: PrinterProfile, job: PrintJob, sink?: EscPosSink | null): Promise<void> {
  if (!sink && Platform.OS === 'android') return Promise.reject(new PrintError('unsupported', 'Network printers are not available on Android yet'));
  const target = sink ?? (Platform.OS === 'web' ? networkSinkFor(profile) : networkSinkFor(profile, { fetch: lanPrinterFetch }));
  if (!target) return Promise.reject(new PrintError('unsupported', `${profile.name} is not an Epson or Star network printer`));
  jobTransports.set(job.id, createEscPosTransport({ sink: target, profile }));
  return queue.print(profile.id, job).finally(() => jobTransports.delete(job.id));
}

/** Prints without opening the drawer, using the template's columns unless the profile sets its own. */
export async function printReceiptToNetwork(profile: PrinterProfile, receipt: ReceiptData, paper: ReceiptPaper, sink?: EscPosSink | null): Promise<void> {
  try {
    await printToNetwork({ ...profile, autoOpenDrawer: false, columns: profile.columns ?? templateColumns(paper)[0] }, { id: `receipt-${++jobCount}`, kind: 'receipt', receipt }, sink);
  } catch (error) {
    throw new NetworkPrintError(error);
  }
}

/** The printer that kicks the drawer: switch on, ESC/POS and reachable over the network; the default one first. None on Android yet. */
export function drawerPrinter(profiles: readonly PrinterProfile[]): PrinterProfile | undefined {
  if (Platform.OS === 'android') return undefined;
  const able = profiles.filter((profile) => profile.autoOpenDrawer === true && canOpenDrawer(profile) && networkSinkFor(profile) !== null);
  return able.find((profile) => profile.isDefault) ?? able[0];
}

/** Why the drawer stayed shut, for the cashier: nothing was being printed, so the fallback leaves out "Couldn't print". */
const drawerFailureText = (error: unknown) => {
  const text = testPrintFailureText(error);
  return text === NETWORK_PRINT_FAILED ? "Check the printer's address and that it is on." : text;
};

/** Told that a sale's kick starts; what it returns is told why the kick failed, if it does. */
export type OnDrawerKick = () => (reason: string) => void;

/**
 * Kicks the drawer of this till's drawer printer, read from storage at call time. Without one it sends nothing. A failed
 * kick warns with the original error and rejects with a sentence for the cashier: a No sale is for the drawer, so its
 * sheet waits and offers another try, while a sale must never wait or fail on it and uses `openCashDrawer`.
 * `onStart` runs just before the printer is asked, so not on a till without a drawer printer.
 */
export async function openCashDrawerOrThrow(orders: RxCollection<PosOrder> | null, onStart?: () => void): Promise<void> {
  try {
    const collection = orders ? printerProfilesOf(orders) : undefined;
    if (!collection) return;
    const profiles = (await collection.find().exec()).map((doc) => doc.toJSON() as PrinterProfile)
      .sort((a, b) => a.name.localeCompare(b.name));
    const profile = drawerPrinter(profiles);
    if (profile) onStart?.();
    if (profile) await printToNetwork(profile, openDrawerJob(profile, `drawer-${++jobCount}`));
  } catch (error) {
    console.warn('Could not open the cash drawer:', error);
    throw new Error(drawerFailureText(error), { cause: error });
  }
}

/** `openCashDrawerOrThrow` for a sale: a failure goes to `onKick`, beside the warning it already logged, so this never rejects. */
export function openCashDrawer(orders: RxCollection<PosOrder> | null, onKick?: OnDrawerKick): Promise<void> {
  let failed: ReturnType<OnDrawerKick> | undefined;
  // Reading the printers can fail before any kick starts.
  return openCashDrawerOrThrow(orders, () => { failed = onKick?.(); }).catch((error: Error) => { (failed ?? onKick?.())?.(error.message); });
}

/** Opens this printer's drawer without printing and rejects if the kick fails. */
export async function openDrawerOn(profile: PrinterProfile): Promise<void> {
  return printToNetwork(profile, openDrawerJob(profile, `drawer-${++jobCount}`));
}

/**
 * Settings' Test print to a network printer: the sample sale as a receipt in the printer's language. Its drawer pulse is left off, so a
 * test print never opens the drawer.
 */
export function printTestReceipt(profile: PrinterProfile, store: { name: string; address?: string; currency: string }): Promise<void> {
  return printToNetwork({ ...profile, autoOpenDrawer: false }, { id: `test-${++jobCount}`, kind: 'test', receipt: sampleReceipt(store) });
}

export async function printDiagnosticPage(profile: PrinterProfile, date: string): Promise<void> {
  const bytes = printerTestPageBytes(profile, date);
  return printToNetwork({ ...profile, autoOpenDrawer: false }, { id: `test-${++jobCount}`, kind: 'test', bytes });
}

/** The receipt Template and Printer pickers: in a browser, on a till with the OS print dialog, and on an iOS till with a network printer. */
export const offersReceiptPickers = (printers: readonly PrinterProfile[]) => Platform.OS === 'web' || nativePrintHtml !== undefined ||
  (Platform.OS === 'ios' && printers.some((profile) => !profile.isBuiltIn && profile.connectionType === 'network'));

type SaleStage = ReturnType<typeof useSale>['stage'];

// Cash this till took into its drawer; a leg already on the store (storePaymentId) never reached it.
// Even a cash leg cut to zero needs the drawer open to hand back its cash.
const tookCash = (order: PosOrder) => order.payments.some((payment) =>
  payment.method === 'cash' && payment.storePaymentId === undefined && (payment.amountMinor > 0 ||
    (payment.paidBackKind === 'cash_returned' && (payment.paidBackMinor ?? 0) > 0)));

// Every finished sale this tab has looked at (one till, one tab). Module-level, as printing-settings' seenSaleId,
// so StrictMode's second effect run, a re-render, a remount or a late isStored never kicks the drawer for that sale again.
const seenSaleIds = new Set<string>();

/** Opens the drawer once per finished sale (`posOrder.id`) that took cash into this till's drawer. Never waits or throws. */
export function openCashDrawerForSale(posOrder: PosOrder, orders: RxCollection<PosOrder> | null, onKick?: OnDrawerKick): void {
  if (seenSaleIds.has(posOrder.id)) return;
  seenSaleIds.add(posOrder.id);
  if (tookCash(posOrder)) void openCashDrawer(orders, onKick);
}

/** The outbox's `isStored`, answering as it does; a yes also opens the drawer, as Continue never reaches the receipt. */
export function isStoredOpensDrawer(isStored: (posOrder: PosOrder) => Promise<boolean>, orders: RxCollection<PosOrder> | null, onKick?: OnDrawerKick) {
  return async (posOrder: PosOrder): Promise<boolean> => {
    const stored = await isStored(posOrder);
    if (stored === true) openCashDrawerForSale(posOrder, orders, onKick);
    return stored;
  };
}

/** Opens the drawer once for each finished sale that took cash into this till's drawer. */
export function useCashDrawerOnSale(stage: SaleStage, orders: RxCollection<PosOrder> | null, onKick?: OnDrawerKick): void {
  const posOrder = stage.kind === 'receipt' ? stage.posOrder : undefined;
  useEffect(() => {
    if (posOrder) openCashDrawerForSale(posOrder, orders, onKick);
  }, [posOrder, orders, onKick]);
}
