import { useCallback, useEffect, useRef } from 'react';
import { Platform } from 'react-native';
import { analyzeScanTrace, createWedgeDetector, stripBoundary, useWedgeRule, WEDGE_END_OF_SCAN_MS, type TraceKey } from '@tallyui/pos';
import type { ScannerSettings } from './scanner-settings';

// WCPOS v2's too-short-feedback.ts limits keyboard scanner warnings across screens.
export const TOO_SHORT_COOLDOWN_MS = 30_000;
let lastTooShortMs = -Infinity;

const isEditable = (t: EventTarget | null) => t instanceof HTMLElement
  && (['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName) || t.isContentEditable);

export function keyTimeMs(event: { key: string; timeStamp?: number }): number {
  const age = performance.now() - (event.timeStamp ?? NaN);
  return Date.now() - (age >= 0 && age <= 1000 ? age : 0);
}

// Firefox on Windows gives key times in steps of up to about 17 ms (a 60 Hz frame), so a gap can read that much too long.
const KEY_TIME_STEP_MS = 17;

// Gives each key the time to judge it by. The gap since the last printable key is the smaller of made and handled, as
// in WCPOS v2, but shorter than the made gap by one step at most: a busy page handles slow typing all at once.
export function createKeyClock(): (event: { key: string; timeStamp?: number }) => number {
  let last = { made: -Infinity, handled: -Infinity, given: -Infinity };
  return event => {
    const made = keyTimeMs(event), handled = Date.now(), gap = made - last.made;
    const counted = gap > 0 ? Math.max(Math.min(gap, handled - last.handled), gap - KEY_TIME_STEP_MS) : gap;
    const given = gap >= WEDGE_END_OF_SCAN_MS ? made : last.given + counted;
    if (event.key.length === 1) last = { made, handled, given };
    return given;
  };
}

export function brokenScanGap(gaps: readonly number[], threshold: number): number | null {
  const start = gaps.findLastIndex(gap => gap >= threshold);
  return start >= 1 && gaps[start] < WEDGE_END_OF_SCAN_MS ? gaps[start] : null;
}

export function stripScanAffixes(raw: string, settings: ScannerSettings): string {
  return stripBoundary(Array.from(raw), { threshold: settings.avgKeyMs, prefix: settings.prefix, suffix: settings.suffix });
}

// Listen for keyboard-wedge scans on window, in capture, only while active; native hears none. On web, ignore editable
// targets, modifier shortcuts and key repeats. TallyUI delivers the burst once it settles, with or without Enter;
// settings.minChars applies after the detector strips the prefix and suffix. TallyUI's keypads judge keys by the
// wedge rule, which stays on while the listener is off: a sheet that turns the listener off can have keypads of its own.
export function useWedgeScan(active: boolean, settings: ScannerSettings, onScan: (code: string) => void, onTooShort?: (code: string) => void,
  onTimedScan?: (code: string, startedAtMs: number) => void): void {
  const onScanRef = useRef(onScan); onScanRef.current = onScan;
  const onTimedScanRef = useRef(onTimedScan); onTimedScanRef.current = onTimedScan;
  const onTooShortRef = useRef(onTooShort); onTooShortRef.current = onTooShort;
  const settingsRef = useRef(settings); settingsRef.current = settings;
  useWedgeRule({ threshold: settings.avgKeyMs, gapRule: 'every', minChars: settings.minChars });
  useEffect(() => {
    if (Platform.OS !== 'web' || !active) return;
    let lastKeyMs = -Infinity, broken = false; // broken: the current burst is only the rest of a scan
    const keyClock = createKeyClock();
    const detector = createWedgeDetector({
      getSettings: () => {
        const { avgKeyMs: threshold, prefix, suffix } = settingsRef.current;
        return { threshold, prefix, suffix, gapRule: 'every' };
      },
      onScan: (code, meta) => {
        if (broken) return;
        if (code.length >= settingsRef.current.minChars) {
          if (onTimedScanRef.current) return onTimedScanRef.current(code, meta.startedAtMs);
          return onScanRef.current(code);
        }
        if (!onTooShortRef.current || code.length < 2 || (!meta.terminated && !/^\d+$/.test(code))) return;
        const now = Date.now();
        if (now - lastTooShortMs < TOO_SHORT_COOLDOWN_MS) return;
        lastTooShortMs = now;
        onTooShortRef.current(code);
      },
    });
    const onKeyDown = (event: KeyboardEvent) => {
      if (isEditable(event.target) || event.metaKey || event.repeat) return;
      if ((event.ctrlKey || event.altKey) && !event.getModifierState?.('AltGraph')) return;
      const timeMs = keyClock(event);
      let brokenNext = broken;
      if (event.key.length === 1) {
        const gap = timeMs - lastKeyMs, threshold = settingsRef.current.avgKeyMs;
        if (gap >= WEDGE_END_OF_SCAN_MS) brokenNext = false;
        else if (gap >= threshold) brokenNext = true;
        lastKeyMs = timeMs;
      }
      const inBurst = detector.handleKey(event.key, timeMs); // may first report the burst before this key
      broken = brokenNext;
      if (inBurst) {
        // A tapped Pressable keeps focus and activates on Enter. Stop swallowed keys during capture, before the
        // target's handler runs, so the scan's Enter cannot also press the button.
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => { detector.dispose(); window.removeEventListener('keydown', onKeyDown, true); };
  }, [active]);
}

// A scanner sends Shift before a capital; these keys never end or reset a buffer.
const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'AltGraph', 'Meta', 'CapsLock']);

// The same scan judgement on a focused text field: returns its onKeyPress handler, which calls `onScan` with the
// stripped code when Enter ends a buffer that counts as a scan. Any other named key (Backspace, arrows, Tab…)
// empties the buffer, so an edit can never leave a stale one behind.
export function useWedgeScanField(settings: ScannerSettings, onScan: (code: string) => void, onTooShort?: (code: string) => void):
  (event: { nativeEvent: { key: string; timeStamp?: number } }) => void {
  const onScanRef = useRef(onScan); onScanRef.current = onScan;
  const onTooShortRef = useRef(onTooShort); onTooShortRef.current = onTooShort;
  const settingsRef = useRef(settings); settingsRef.current = settings;
  const trace = useRef<TraceKey[]>([]);
  const keyClock = useRef(createKeyClock());
  return useCallback((event: { nativeEvent: { key: string; timeStamp?: number } }) => {
    const key = event.nativeEvent.key;
    if (MODIFIER_KEYS.has(key)) return;
    if (key === 'Enter') {
      // Enter ends a field scan; reject a tail that started at a hiccup after any printable key.
      const { avgKeyMs: threshold, prefix, suffix, minChars } = settingsRef.current;
      const { detectedAsScan, tooShort, code, gaps } = analyzeScanTrace(trace.current, { threshold, prefix, suffix, minChars, gapRule: 'every' });
      const broken = brokenScanGap(gaps, threshold);
      trace.current = [];
      if (!detectedAsScan || broken !== null) return;
      if (!tooShort) return onScanRef.current(code);
      if (!onTooShortRef.current || code.length < 2) return;
      const now = Date.now();
      if (now - lastTooShortMs < TOO_SHORT_COOLDOWN_MS) return;
      lastTooShortMs = now;
      return onTooShortRef.current(code);
    }
    if (key.length !== 1) { trace.current = []; return; }
    trace.current.push({ key, timeMs: keyClock.current(event.nativeEvent) });
  }, []);
}
