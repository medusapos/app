import { useEffect, useRef, useState } from 'react';
import { merge, Subject } from 'rxjs';
import { dedupeScans, SCAN_DEDUP_WINDOW_MS, scanTimeOf, useScanHub, type ScanEvent } from '@tallyui/pos';
import type { ScannerSettings } from './scanner-settings';
import { useWedgeScan } from './use-wedge-scan';

export function useSaleScans(active: boolean, settings: ScannerSettings, onScan: (code: string, symbology?: string) => void,
  onTooShort: (code: string) => void): void {
  const onScanRef = useRef(onScan); onScanRef.current = onScan;
  const hub = useScanHub();
  const [wedge$] = useState(() => new Subject<ScanEvent>());
  useWedgeScan(active, settings, onScan, onTooShort, (code, timestamp) => {
    wedge$.next({ code, source: { kind: 'wedge' }, timestamp });
  });
  useEffect(() => {
    if (!active) return;
    const subscription = merge(wedge$, hub.events$)
      .pipe(dedupeScans(SCAN_DEDUP_WINDOW_MS, scanTimeOf))
      .subscribe(({ code, symbology }) => onScanRef.current(code, symbology));
    return () => subscription.unsubscribe();
  }, [active, hub, wedge$]);
}
