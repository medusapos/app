import { useCallback, useEffect, useRef } from 'react';
import { Platform, type NativeSyntheticEvent, type TextInputKeyPressEventData } from 'react-native';
import { analyzeScanTrace, createWedgeDetector, stripBoundary, WEDGE_END_OF_SCAN_MS, type TraceKey } from '@tallyui/pos';
import type { ScannerSettings } from './scanner-settings';

const isEditable = (t: EventTarget | null) => t instanceof HTMLElement
  && (['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName) || t.isContentEditable);

function keyTimeMs(event: { key: string; timeStamp?: number }): number {
  const age = performance.now() - (event.timeStamp ?? NaN);
  return Date.now() - (age >= 0 && age <= 1000 ? age : 0);
}

// Only the Settings test-scan field uses the mean gap from the first buffered key to the last. On uneven traces,
// the scan hooks require every gap to be under the threshold; #880 moves the Settings field to analyzeScanTrace.
export function averageKeyMs(firstAt: number, lastAt: number, length: number): number {
  return length > 1 ? (lastAt - firstAt) / (length - 1) : 0;
}

export function stripScanAffixes(raw: string, settings: ScannerSettings): string {
  return stripBoundary(Array.from(raw), { threshold: settings.avgKeyMs, prefix: settings.prefix, suffix: settings.suffix });
}

// Listen for keyboard-wedge scans on document only while active; native is a no-op. On web, ignore editable
// targets, modifier shortcuts and key repeats. TallyUI delivers the burst once it settles, with or without Enter;
// settings.minChars applies after the detector strips the prefix and suffix.
export function useWedgeScan(active: boolean, settings: ScannerSettings, onScan: (code: string) => void): void {
  const onScanRef = useRef(onScan); onScanRef.current = onScan;
  const settingsRef = useRef(settings); settingsRef.current = settings;
  useEffect(() => {
    if (Platform.OS !== 'web' || !active) return;
    let lastKeyMs = -Infinity, fastPair = false, brokenStartMs: number | undefined;
    const detector = createWedgeDetector({
      getSettings: () => {
        const { avgKeyMs: threshold, prefix, suffix } = settingsRef.current;
        return { threshold, prefix, suffix, gapRule: 'every' };
      },
      onScan: (code, meta) => { if (meta.startedAtMs !== brokenStartMs && code.length >= settingsRef.current.minChars) onScanRef.current(code); },
    });
    const onKeyDown = (event: KeyboardEvent) => {
      if (isEditable(event.target) || event.metaKey || event.repeat) return;
      if ((event.ctrlKey || event.altKey) && !event.getModifierState?.('AltGraph')) return;
      const timeMs = keyTimeMs(event);
      if (event.key.length === 1) {
        const gap = timeMs - lastKeyMs, threshold = settingsRef.current.avgKeyMs;
        if (fastPair && gap >= threshold && gap < WEDGE_END_OF_SCAN_MS) brokenStartMs = timeMs;
        fastPair = gap < threshold;
        lastKeyMs = timeMs;
      }
      if (detector.handleKey(event.key, timeMs)) {
        // A tapped Pressable keeps focus and activates on Enter. Stop swallowed keys during capture, before the
        // target's handler runs, so the scan's Enter cannot also press the button.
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
      // Enter ends a field scan; reject a tail that started at a hiccup in a latched burst.
      const { avgKeyMs: threshold, prefix, suffix, minChars } = settingsRef.current;
      const { detectedAsScan, tooShort, code, gaps } = analyzeScanTrace(trace.current, { threshold, prefix, suffix, minChars, gapRule: 'every' });
      const start = gaps.findLastIndex(gap => gap >= threshold);
      const broken = start >= 2 && gaps[start] < WEDGE_END_OF_SCAN_MS && gaps[start - 1] < threshold;
      trace.current = [];
      if (detectedAsScan && !tooShort && !broken) onScanRef.current(code);
      return;
    }
    if (key.length !== 1) { trace.current = []; return; }
    trace.current.push({ key, timeMs: keyTimeMs(event.nativeEvent) });
  }, []);
}
