import { useCallback, useMemo, useSyncExternalStore } from 'react';
import type { SessionStorage } from './session';
import type { BarcodeSoundTheme } from './scan-tones';

export type ScannerSettings = {
  avgKeyMs: number; minChars: number; prefix: string; suffix: string; playSound: boolean; camera: boolean; cameraHeight: number;
  soundTheme: BarcodeSoundTheme; soundVolume: number; soundSuccess: boolean; soundFailure: boolean; soundHaptic: boolean;
};

export type ScannerSoundChange = {
  enabled?: boolean; theme?: BarcodeSoundTheme; volume?: number; success?: boolean; failure?: boolean; haptic?: boolean;
};

export function applySoundChange(settings: ScannerSettings, change: ScannerSoundChange): ScannerSettings {
  return {
    ...settings, playSound: change.enabled ?? settings.playSound, soundTheme: change.theme ?? settings.soundTheme,
    // TU's volume slider uses a 0.05 step (1/20).
    soundVolume: change.volume === undefined ? settings.soundVolume : Math.round(change.volume * 20) / 20,
    soundSuccess: change.success ?? settings.soundSuccess, soundFailure: change.failure ?? settings.soundFailure,
    soundHaptic: change.haptic ?? settings.soundHaptic,
  };
}

// TU @tallyui/components SCANNER_MIN_HEIGHT, SCANNER_MAX_HEIGHT, SCANNER_DEFAULT_HEIGHT (camera-scanner-panel), copied
// so this plain module does not load the component bundle.
export const CAMERA_HEIGHT_RANGE = [96, 480] as const;
const CAMERA_DEFAULT_HEIGHT = 176;

// Since 2026-12-03, unsaved stores use v2's 24 ms; saved thresholds stay unchanged. The old 100 ms default was for slow Bluetooth HID scanners.
// Medusa SKUs such as "E2E-2" are shorter than WCPOS's default minimum of 8.
// Prefix/suffix follow v2's single-key-at-the-edge rule, via TallyUI's stripBoundary.
// v2 always draws the camera button (pos/products/index.tsx:585-588), so it is on by default; the switch still hides it.
export const DEFAULT_SCANNER_SETTINGS: ScannerSettings = { avgKeyMs: 24, minChars: 3, prefix: '', suffix: '', playSound: false,
  soundTheme: 'classic', soundVolume: 0.15, soundSuccess: true, soundFailure: true, soundHaptic: true, camera: true, cameraHeight: CAMERA_DEFAULT_HEIGHT };

const PREFIX = 'medusapos.scanner.';
const soundKey = (baseUrl: string, email: string) => `medusapos.scanner-sounds.${baseUrl}|${email.trim().toLowerCase()}`;
const AVG_KEY_MS_RANGE = [10, 500] as const;
const MIN_CHARS_RANGE = [1, 64] as const;
const inRange = (v: unknown, [min, max]: readonly [number, number]): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
// Thresholds, prefix/suffix and switches; the camera height is checked on its own so each gets its own message.
const isValidThresholds = (v: unknown): v is ScannerSettings => typeof v === 'object' && v !== null
  && inRange((v as ScannerSettings).avgKeyMs, AVG_KEY_MS_RANGE) && inRange((v as ScannerSettings).minChars, MIN_CHARS_RANGE)
  && typeof (v as ScannerSettings).prefix === 'string' && Array.from((v as ScannerSettings).prefix).length <= 1
  && typeof (v as ScannerSettings).suffix === 'string' && Array.from((v as ScannerSettings).suffix).length <= 1
  && typeof (v as ScannerSettings).camera === 'boolean';
const isValidSettings = (v: unknown): v is ScannerSettings => isValidThresholds(v) && inRange(v.cameraHeight, CAMERA_HEIGHT_RANGE);
const soundFields = ['playSound', 'soundTheme', 'soundVolume', 'soundSuccess', 'soundFailure', 'soundHaptic'] as const;
function validSoundField(settings: ScannerSettings, field: typeof soundFields[number]): boolean {
  if (field === 'soundTheme') return ['classic', 'checkout', 'soft'].includes(settings.soundTheme);
  if (field === 'soundVolume') return Number.isFinite(settings.soundVolume) && settings.soundVolume >= 0.05 && settings.soundVolume <= 0.4;
  return typeof settings[field] === 'boolean';
}

/** Tolerates a missing or corrupt value, falling back to the defaults (same style as store-settings.ts). */
function loadTillSettings(storage: SessionStorage | null, baseUrl: string): ScannerSettings {
  try {
    const value: unknown = JSON.parse(storage?.getItem(PREFIX + baseUrl) ?? 'null');
    const merged = typeof value === 'object' && value !== null ? { ...DEFAULT_SCANNER_SETTINGS, ...value } : null;
    if (!isValidSettings(merged)) return DEFAULT_SCANNER_SETTINGS;
    for (const field of soundFields) {
      if (!validSoundField(merged, field)) Object.assign(merged, { [field]: DEFAULT_SCANNER_SETTINGS[field] });
    }
    return merged;
  } catch { return DEFAULT_SCANNER_SETTINGS; }
}

function withCashierSounds(storage: SessionStorage | null, key: string, till: ScannerSettings): ScannerSettings {
  try {
    const sounds = JSON.parse(storage?.getItem(key) ?? 'null');
    if (!sounds || typeof sounds !== 'object') return till;
    const settings = { ...till };
    for (const field of soundFields) {
      if (validSoundField(sounds, field)) Object.assign(settings, { [field]: sounds[field] });
    }
    return settings;
  } catch { return till; }
}

export function loadScannerSettings(storage: SessionStorage | null, baseUrl: string, email = ''): ScannerSettings {
  const till = loadTillSettings(storage, baseUrl);
  return email.trim() ? withCashierSounds(storage, soundKey(baseUrl, email), till) : till;
}

/** Throws when `settings` is out of range, so a caller can show a validation message. */
export function saveScannerSettings(storage: SessionStorage | null, baseUrl: string, settings: ScannerSettings, email = ''): void {
  if (!isValidThresholds(settings)) throw new Error(`Barcode Average Time Input Threshold (ms) must be a whole number from ${AVG_KEY_MS_RANGE[0]} `
    + `to ${AVG_KEY_MS_RANGE[1]}, and Barcode Minimum Length a whole number from ${MIN_CHARS_RANGE[0]} to ${MIN_CHARS_RANGE[1]}. `
    + 'Barcode Scanner Prefix and Suffix must be at most one character each.');
  if (!isValidSettings(settings)) throw new Error(
    `The camera scanner height must be a whole number from ${CAMERA_HEIGHT_RANGE[0]} to ${CAMERA_HEIGHT_RANGE[1]}.`);
  for (const field of soundFields) if (!validSoundField(settings, field)) throw new Error(`Invalid scanner sound setting: ${field}.`);
  if (!email.trim()) {
    storage?.setItem(PREFIX + baseUrl, JSON.stringify(settings));
    return;
  }
  const till = loadTillSettings(storage, baseUrl);
  const key = soundKey(baseUrl, email);
  const current = withCashierSounds(storage, key, till);
  const tillSounds = Object.fromEntries(soundFields.map(field => [field, till[field]]));
  storage?.setItem(PREFIX + baseUrl, JSON.stringify({ ...settings, ...tillSounds }));
  if (soundFields.some(field => settings[field] !== current[field])) {
    storage?.setItem(key, JSON.stringify(Object.fromEntries(soundFields.map(field => [field, settings[field]]))));
  }
}

// Each mounted reader reloads its own cashier's settings when a save changes the revision.
const listeners = new Set<() => void>();
let revision = 0;
const getRevision = () => revision;
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The current till's scanner settings, live: a `save` from any mounted caller updates every other one. */
export function useScannerSettings(storage: SessionStorage | null, baseUrl: string, email: string): {
  settings: ScannerSettings; save: (next: ScannerSettings) => void; reset: () => void;
} {
  const version = useSyncExternalStore(subscribe, getRevision, getRevision);
  const settings = useMemo(() => loadScannerSettings(storage, baseUrl, email), [storage, baseUrl, email, version]);
  const save = useCallback((next: ScannerSettings) => {
    saveScannerSettings(storage, baseUrl, next, email);
    revision++;
    listeners.forEach((listener) => listener());
  }, [storage, baseUrl, email]);
  return { settings, save, reset: useCallback(() => save(DEFAULT_SCANNER_SETTINGS), [save]) };
}
