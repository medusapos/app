import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { cashierSettingsKey } from './cashier-settings-key';
import { isPrintCancelled } from './print-failure';
import type { SessionStorage } from './session';

export type PrintingSettings = { autoPrintReceipt: boolean };

// v2's "Automatically print receipt after checkout": off by default and saved per cashier per store.
export const DEFAULT_PRINTING_SETTINGS: PrintingSettings = { autoPrintReceipt: false };

const PREFIX = 'medusapos.printing.';
// Lets the receipt lay out before the print dialog opens, as PRINT_SETTLE_MS in closure-print.ts does.
const AUTO_PRINT_SETTLE_MS = 50;

function readPrintingSettings(storage: SessionStorage | null, key: string): PrintingSettings | null {
  try {
    const value: unknown = JSON.parse(storage?.getItem(key) ?? 'null');
    return typeof value === 'object' && value !== null && typeof (value as PrintingSettings).autoPrintReceipt === 'boolean'
      ? { autoPrintReceipt: (value as PrintingSettings).autoPrintReceipt } : null;
  } catch { return null; }
}

export function loadPrintingSettings(storage: SessionStorage | null, baseUrl: string, email = ''): PrintingSettings {
  const tillKey = PREFIX + baseUrl;
  const key = cashierSettingsKey(tillKey, email);
  const cashierSettings = key === tillKey ? null : readPrintingSettings(storage, key);
  return cashierSettings ?? readPrintingSettings(storage, tillKey) ?? DEFAULT_PRINTING_SETTINGS;
}

export function savePrintingSettings(storage: SessionStorage | null, baseUrl: string, settings: PrintingSettings, email = ''): void {
  storage?.setItem(cashierSettingsKey(PREFIX + baseUrl, email), JSON.stringify(settings));
}

// Shared by every reader in this tab (one till, one instance); a save notifies every mounted reader.
const listeners = new Set<() => void>();

/** A save refreshes every mounted reader with its cashier's settings. */
export function usePrintingSettings(storage: SessionStorage | null, baseUrl: string, email: string): {
  settings: PrintingSettings; save: (next: PrintingSettings) => void;
} {
  const [revision, setRevision] = useState(0);
  const settings = useMemo(() => loadPrintingSettings(storage, baseUrl, email), [storage, baseUrl, email, revision]);
  useEffect(() => {
    const reload = () => setRevision((value) => value + 1);
    reload(); listeners.add(reload);
    return () => { listeners.delete(reload); };
  }, []);
  const save = useCallback((next: PrintingSettings) => {
    savePrintingSettings(storage, baseUrl, next, email); listeners.forEach((listener) => listener());
  }, [storage, baseUrl, email]);
  return { settings, save };
}

// The same guarded call as TallyUI Receipt's "Print receipt" button.
export function printWindow() {
  if (typeof window !== 'undefined' && typeof window.print === 'function') window.print();
}

// The last sale this tab has seen on the paid screen (one till, one tab). Module-level, so a re-render, a remount
// or a later toggle of the switch never prints that sale again.
let seenSaleId: string | undefined;

/**
 * Prints a newly finished sale once when `enabled`; a sale first seen with `enabled` false is never printed. `after`
 * runs once per sale, after the print (or at once when not printing): the next sale after an unshown receipt.
 */
export function useAutoPrintReceipt(
  saleId: string | undefined, enabled: boolean, print: () => void | Promise<void> = printWindow, after?: () => void, destination?: string,
  onFailed?: (error: unknown, print: () => void | Promise<void>) => void,
) {
  // Returns the auto-print job for this sale and destination, or null when there is none.
  const owner = useMemo(() => ({ saleId, destination }), [saleId, destination]);
  const [scheduledOwner, setScheduledOwner] = useState<typeof owner>();
  const [job, setJob] = useState<{ owner: typeof owner; promise: Promise<void> }>();
  // The latest `after`, so the call never uses one from an earlier render.
  const afterRef = useRef(after);
  afterRef.current = after;
  const failedRef = useRef(onFailed);
  failedRef.current = onFailed;
  useEffect(() => {
    if (!saleId || saleId === seenSaleId) return;
    seenSaleId = saleId;
    if (!enabled) { afterRef.current?.(); return; }
    setScheduledOwner(owner);
    // Not cleared on cleanup: StrictMode's second effect run is then a no-op, not a cancelled print.
    setTimeout(() => {
      let promise: Promise<void>;
      try {
        promise = print() ?? Promise.resolve();
      } catch (error) {
        promise = Promise.reject(error);
      }
      promise.catch((error: unknown) => {
        if (!isPrintCancelled(error)) failedRef.current?.(error, print);
      });
      setJob({ owner, promise });
      afterRef.current?.();
    }, AUTO_PRINT_SETTLE_MS);
  }, [saleId, enabled, print, owner]);
  return { job: job?.owner === owner ? job.promise : null, pending: enabled && scheduledOwner === owner && job?.owner !== owner };
}
