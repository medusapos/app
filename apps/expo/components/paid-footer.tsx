import { useEffect, useRef, useState, type ReactNode } from 'react';
import { View } from 'react-native';
import { Button, Loader, Text } from '@tallyui/components';
import type { PrinterProfile } from '@tallyui/pos';
import { nativePrintHtml } from '../lib/native-print';
import { isPrintCancelled, printFailureText } from '../lib/print-failure';
import { PrintFailedToast } from './print-failed-toast';
import { printerLabel } from './receipt-pickers';
import { SALE_DONE_TOAST_MS, SaleDoneToast } from './sale-done-toast';

type PrintStatus = 'idle' | 'printing' | 'done' | { failure: string };
type PrintJob = { status: PrintStatus; printed: boolean; sequence: number; notify?: () => void };
const autoPrintJobs = new WeakMap<Promise<void>, PrintJob>();

// v2: pos_checkout.print_receipt_new_sale
export const PRINT_AND_NEW_SALE_LABEL = 'Print receipt · New sale';

export function paidPrintedLabel(networkPrinter: PrinterProfile | undefined, os: string): string | undefined {
  if (networkPrinter) return `Printed to ${printerLabel(networkPrinter)}`;
  // A native till with the system printer prints through the OS print dialog (at2b).
  return os === 'web' || nativePrintHtml !== undefined ? 'Sent to the print dialog' : undefined;
}

/**
 * v2's paid-screen footer bar along the bottom of the left pane: Email receipt, Download PDF (web), Print receipt, then
 * New sale (primary);
 * screen only, not printed. A print that returns a promise (a thermal page through the print queue) holds Print until it
 * settles and says so when it fails; a successful print shows its destination when a label is provided.
 * The latest print decides the status, and an auto-print job's status survives a remount. Download PDF holds its own
 * button while its file is made and says so when that fails; it never holds Print or New sale.
 * A finished Download PDF says "PDF downloaded" (v2's receipt.pdf_downloaded).
 */
export function PaidFooter({ emailReceipt, notice, print, autoPrint, autoPrintPending, printedLabel, printAgain, onPrintDone, newSale, doneLabel = 'New sale', primaryFirst, printPrimary, downloadPdf }: {
  emailReceipt?: ReactNode;
  notice?: ReactNode;
  print: () => void | Promise<void>;
  autoPrint?: Promise<void> | null;
  autoPrintPending?: boolean;
  primaryFirst?: boolean;
  printPrimary?: boolean;
  printedLabel?: string;
  printAgain?: boolean;
  onPrintDone?: () => void;
  newSale: () => void;
  doneLabel?: string;
  downloadPdf?: () => Promise<void>;
}) {
  const existing = autoPrint ? autoPrintJobs.get(autoPrint) : undefined;
  const [status, setStatus] = useState<PrintStatus>(existing?.status ?? 'idle');
  const [printed, setPrinted] = useState(existing?.printed ?? false);
  const ownJob = useRef<PrintJob>({ status: 'idle', printed: false, sequence: 0 });
  const job = useRef(existing ?? ownJob.current);
  const [pdf, setPdf] = useState<'idle' | 'making' | 'failed' | 'done'>('idle');
  useEffect(() => {
    if (pdf !== 'done') return;
    const timer = setTimeout(() => setPdf('idle'), SALE_DONE_TOAST_MS);
    return () => clearTimeout(timer);
  }, [pdf]);
  const makePdf = (make: () => Promise<void>) => {
    setPdf('making');
    // A throw before make's promise exists fails the same way as a rejection, never leaving the button disabled.
    new Promise<void>((resolve) => resolve(make())).then(() => setPdf('done'), () => setPdf('failed'));
  };
  const trackPrint = (result: void | Promise<void>, onDone?: () => void) => {
    const current = job.current;
    const sequence = ++current.sequence;
    const report = (next: PrintStatus) => {
      // The press belongs to its original sale and printer even after the footer unmounts.
      if (next === 'done') onDone?.();
      if (sequence !== current.sequence) return;
      current.status = next;
      if (next === 'done') current.printed = true;
      current.notify?.();
    };
    if (!(result instanceof Promise)) { report('done'); return; }
    report('printing');
    result.then(() => report('done'), (error: unknown) => report(isPrintCancelled(error) ? 'idle' : { failure: printFailureText(error) }));
  };
  useEffect(() => {
    const previous = autoPrint && autoPrintJobs.get(autoPrint);
    const current: PrintJob = previous || (autoPrint ? { status: 'idle', printed: false, sequence: 0 } : ownJob.current);
    job.current = current;
    const notify = () => {
      setStatus(current.status);
      setPrinted(current.printed);
    };
    current.notify = notify;
    if (autoPrint && !previous) {
      autoPrintJobs.set(autoPrint, current);
      trackPrint(autoPrint);
    } else current.notify();
    return () => { if (current.notify === notify) current.notify = undefined; };
  }, [autoPrint]);
  const doneFirst = primaryFirst || printPrimary;
  const doneButton = <Button testID="paid-new-sale" variant={printPrimary ? 'outline' : 'default'} size={printPrimary ? undefined : 'lg'} onPress={newSale} disabled={autoPrintPending}
    className={`${primaryFirst ? 'w-full' : 'shrink-0'}${printPrimary ? ' h-11' : ''}`}>
    {autoPrintPending ? <Loader size="sm" testID="paid-new-sale-loading" /> : null}
    <Text>{doneLabel}</Text>
  </Button>;
  // Match v2's receipt-stage.tsx footer alignment and spacing.
  return <View testID="paid-footer" dataSet={{ print: 'hide' }}
    className="flex-row flex-wrap items-center gap-2 border-t border-border bg-card p-3">
    {doneFirst ? doneButton : null}
    {emailReceipt}
    {downloadPdf ? <Button variant="outline" className="h-11" testID="paid-download-pdf" disabled={pdf === 'making'} onPress={() => makePdf(downloadPdf)}>
      {pdf === 'making' ? <Loader size="sm" testID="paid-download-pdf-loading" /> : null}
      <Text>Download PDF</Text>
    </Button> : null}
    <Button variant={printPrimary ? 'default' : 'outline'} size={printPrimary ? 'lg' : undefined} className={printPrimary ? undefined : 'h-11'} testID="paid-print" disabled={status === 'printing'} onPress={() => {
      let result: void | Promise<void>;
      // A throw before print's promise exists fails the same way as a rejection.
      try { result = print(); } catch (error) { result = Promise.reject(error); }
      trackPrint(result, onPrintDone);
    }}>
      {status === 'printing' ? <Loader size="sm" testID="paid-print-loading" /> : null}
      <Text>{(printAgain ?? ((printPrimary || printedLabel) && printed)) ? 'Print again' : 'Print receipt'}</Text>
    </Button>
    {doneFirst ? null : doneButton}
    {notice}
    {pdf === 'failed' ? <Text role="alert" testID="paid-pdf-status" className="w-full text-sm text-destructive">Couldn't make the PDF. Try again.</Text> : null}
    {pdf === 'done' || typeof status === 'object' ? <View pointerEvents="box-none" className="absolute inset-x-0 bottom-full items-center gap-2 px-2 pb-2">
      {pdf === 'done' ? <SaleDoneToast text="PDF downloaded" testID="paid-pdf-done" /> : null}
      {typeof status === 'object' ? <PrintFailedToast text={status.failure} retry={null}
        testIDs={{ toast: 'paid-print-failed', description: 'paid-print-status', close: 'paid-print-failed-close' }}
        close={() => {
          if (job.current.status !== status) return;
          job.current.status = 'idle';
          setStatus('idle');
        }} /> : null}
    </View> : null}
    {!onPrintDone && printedLabel && status === 'done' ? <Text testID="paid-print-done" className="w-full text-sm text-muted-foreground">{printedLabel}</Text> : null}
  </View>;
}
