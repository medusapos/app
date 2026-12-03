import { useCallback, useEffect, useRef } from 'react';
import { Platform, type NativeSyntheticEvent, type TextInputKeyPressEventData } from 'react-native';
import { analyzeScanTrace, createWedgeDetector, stripBoundary, type TraceKey } from '@tallyui/pos';
import type { ScannerSettings } from './scanner-settings';

const isEditable = (t: EventTarget | null) => t instanceof HTMLElement
  && (['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName) || t.isContentEditable);

export function averageKeyMs(firstAt: number, lastAt: number, length: number): number {
  return length > 1 ? (lastAt - firstAt) / (length - 1) : 0;
}

export function stripScanAffixes(raw: string, settings: ScannerSettings): string {
  return stripBoundary(Array.from(raw), { threshold: settings.avgKeyMs, prefix: settings.prefix, suffix: settings.suffix });
}

export function useWedgeScan(active: boolean, settings: ScannerSettings, onScan: (code: string) => void): void {
  const onScanRef = useRef(onScan); onScanRef.current = onScan;
  const settingsRef = useRef(settings); settingsRef.current = settings;
  useEffect(() => {
    if (Platform.OS !== 'web' || !active) return;
    const detector = createWedgeDetector({
      getSettings: () => {
        const { avgKeyMs: threshold, prefix, suffix } = settingsRef.current;
        return { threshold, prefix, suffix, gapRule: 'folded' };
      },
      onScan: code => { if (code.length >= settingsRef.current.minChars) onScanRef.current(code); },
    });
    const onKeyDown = (event: KeyboardEvent) => {
      if (isEditable(event.target) || event.ctrlKey || event.metaKey || event.altKey || event.repeat) return;
      if (detector.handleKey(event.key)) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => { detector.dispose(); document.removeEventListener('keydown', onKeyDown, true); };
  }, [active]);
}

// A scanner sends Shift before a capital; these keys never end or reset a buffer.
const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'AltGraph', 'Meta', 'CapsLock']);

// The same scan judgement on a focused text field: returns its onKeyPress handler, which calls `onScan` with the
// stripped code when Enter ends a buffer that counts as a scan. Any other named key (Backspace, arrows, Tab…)
// empties the buffer, so an edit can never leave a stale one behind.
export function useWedgeScanField(settings: ScannerSettings, onScan: (code: string) => void):
  (event: NativeSyntheticEvent<TextInputKeyPressEventData>) => void {
  const onScanRef = useRef(onScan); onScanRef.current = onScan;
  const settingsRef = useRef(settings); settingsRef.current = settings;
  const trace = useRef<TraceKey[]>([]);
  return useCallback((event: NativeSyntheticEvent<TextInputKeyPressEventData>) => {
    const key = event.nativeEvent.key;
    if (MODIFIER_KEYS.has(key)) return;
    if (key === 'Enter') {
      const { avgKeyMs: threshold, prefix, suffix, minChars } = settingsRef.current;
      const { detectedAsScan, tooShort, code } = analyzeScanTrace(trace.current, { threshold, prefix, suffix, minChars });
      trace.current = [];
      if (detectedAsScan && !tooShort) onScanRef.current(code);
      return;
    }
    if (key.length !== 1) { trace.current = []; return; }
    trace.current.push({ key, timeMs: Date.now() });
  }, []);
}
