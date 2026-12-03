import { useCallback, useEffect, useState } from 'react';
import type { SessionStorage } from './session';

export type ScannerSettings = {
  avgKeyMs: number; minChars: number; prefix: string; suffix: string; playSound: boolean; camera: boolean; cameraHeight: number;
};

// TU @tallyui/components SCANNER_MIN_HEIGHT, SCANNER_MAX_HEIGHT, SCANNER_DEFAULT_HEIGHT (camera-scanner-panel), copied
// so this plain module does not load the component bundle.
const CAMERA_HEIGHT_RANGE = [96, 480] as const;
const CAMERA_DEFAULT_HEIGHT = 176;

// 100 ms average: Bluetooth HID scanners can send 60-100 ms per key. In the cart view nothing is focused, so a fast human typing a code and Enter wants the same result.
// WCPOS's default is 24 ms, a per-store setting there (barcode_scanning_avg_time_input_threshold).
// Medusa SKUs such as "E2E-2" are shorter than WCPOS's default minimum of 8.
// Prefix/suffix follow v2's single-key-at-the-edge rule, via TallyUI's stripBoundary.
export const DEFAULT_SCANNER_SETTINGS: ScannerSettings = { avgKeyMs: 100, minChars: 3, prefix: '', suffix: '', playSound: false,
  camera: false, cameraHeight: CAMERA_DEFAULT_HEIGHT };

const PREFIX = 'medusapos.scanner.';
const AVG_KEY_MS_RANGE = [10, 500] as const;
const MIN_CHARS_RANGE = [1, 64] as const;
const inRange = (v: unknown, [min, max]: readonly [number, number]): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
// Thresholds, prefix/suffix and switches; the camera height is checked on its own so each gets its own message.
const isValidThresholds = (v: unknown): v is ScannerSettings => typeof v === 'object' && v !== null
  && inRange((v as ScannerSettings).avgKeyMs, AVG_KEY_MS_RANGE) && inRange((v as ScannerSettings).minChars, MIN_CHARS_RANGE)
  && typeof (v as ScannerSettings).prefix === 'string' && Array.from((v as ScannerSettings).prefix).length <= 1
  && typeof (v as ScannerSettings).suffix === 'string' && Array.from((v as ScannerSettings).suffix).length <= 1
  && typeof (v as ScannerSettings).playSound === 'boolean' && typeof (v as ScannerSettings).camera === 'boolean';
const isValidSettings = (v: unknown): v is ScannerSettings => isValidThresholds(v) && inRange(v.cameraHeight, CAMERA_HEIGHT_RANGE);

/** Tolerates a missing or corrupt value, falling back to the defaults (same style as store-settings.ts). */
export function loadScannerSettings(storage: SessionStorage | null, baseUrl: string): ScannerSettings {
  try {
    const value: unknown = JSON.parse(storage?.getItem(PREFIX + baseUrl) ?? 'null');
    const merged = typeof value === 'object' && value !== null ? { ...DEFAULT_SCANNER_SETTINGS, ...value } : null;
    return isValidSettings(merged) ? merged : DEFAULT_SCANNER_SETTINGS;
  } catch { return DEFAULT_SCANNER_SETTINGS; }
}

/** Throws when `settings` is out of range, so a caller can show a validation message. */
export function saveScannerSettings(storage: SessionStorage | null, baseUrl: string, settings: ScannerSettings): void {
  if (!isValidThresholds(settings)) throw new Error(`Barcode Average Time Input Threshold (ms) must be a whole number from ${AVG_KEY_MS_RANGE[0]} `
    + `to ${AVG_KEY_MS_RANGE[1]}, and Barcode Minimum Length a whole number from ${MIN_CHARS_RANGE[0]} to ${MIN_CHARS_RANGE[1]}. `
    + 'Barcode Scanner Prefix and Suffix must be at most one character each.');
  if (!isValidSettings(settings)) throw new Error(
    `The camera scanner height must be a whole number from ${CAMERA_HEIGHT_RANGE[0]} to ${CAMERA_HEIGHT_RANGE[1]}.`);
  storage?.setItem(PREFIX + baseUrl, JSON.stringify(settings));
}

// One settings object per baseUrl, shared by every reader in this tab (D3: one till, one instance); a save
// notifies every mounted reader, so the wedge listener picks up a change without remounting.
const listeners = new Set<() => void>();

/** The current till's scanner settings, live: a `save` from any mounted caller updates every other one. */
export function useScannerSettings(storage: SessionStorage | null, baseUrl: string): {
  settings: ScannerSettings; save: (next: ScannerSettings) => void; reset: () => void;
} {
  const [settings, setSettings] = useState(() => loadScannerSettings(storage, baseUrl));
  useEffect(() => {
    const reload = () => setSettings(loadScannerSettings(storage, baseUrl));
    reload(); listeners.add(reload);
    return () => { listeners.delete(reload); };
  }, [storage, baseUrl]);
  const save = useCallback((next: ScannerSettings) => {
    saveScannerSettings(storage, baseUrl, next); listeners.forEach((listener) => listener());
  }, [storage, baseUrl]);
  return { settings, save, reset: useCallback(() => save(DEFAULT_SCANNER_SETTINGS), [save]) };
}
