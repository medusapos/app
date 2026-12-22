import { describe, expect, it } from 'vitest';
import { DEFAULT_SCANNER_SETTINGS, applySoundChange, loadScannerSettings, saveScannerSettings, type ScannerSettings } from './scanner-settings';

function fakeStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
  };
}

describe('applySoundChange', () => {
  it.each([[0.33, 0.35], [0.3, 0.3]])('maps volume %s to soundVolume %s', (volume, expected) => {
    expect(applySoundChange(DEFAULT_SCANNER_SETTINGS, { volume }).soundVolume).toBe(expected);
  });

  it('turns off soundHaptic without changing other settings', () => {
    expect(applySoundChange(DEFAULT_SCANNER_SETTINGS, { haptic: false })).toEqual({ ...DEFAULT_SCANNER_SETTINGS, soundHaptic: false });
  });

  it('keeps the current settings for an empty change', () => {
    const settings = { ...DEFAULT_SCANNER_SETTINGS, playSound: true, soundVolume: 0.3, soundHaptic: false };
    expect(applySoundChange(settings, {})).toEqual(settings);
  });
});

describe('scanner-settings', () => {
  it.each([['#', '!'], ['📦', '🔎']])('round-trips prefix %s, suffix %s and sound', (prefix, suffix) => {
    const storage = fakeStorage();
    const settings = { ...DEFAULT_SCANNER_SETTINGS, prefix, suffix, playSound: true };
    saveScannerSettings(storage, 'https://a.test', settings);
    expect(loadScannerSettings(storage, 'https://a.test')).toEqual(settings);
  });

  it('keeps old thresholds and defaults the missing fields', () => {
    const storage = fakeStorage({ 'medusapos.scanner.https://a.test': JSON.stringify({ avgKeyMs: 60, minChars: 4 }) });
    expect(loadScannerSettings(storage, 'https://a.test')).toEqual({ ...DEFAULT_SCANNER_SETTINGS, avgKeyMs: 60, minChars: 4 });
  });

  it.each(['prefix', 'suffix'])('refuses a two-character %s', (field) => {
    expect(() => saveScannerSettings(fakeStorage(), 'https://a.test', { ...DEFAULT_SCANNER_SETTINGS, [field]: 'AB' }))
      .toThrow(/Barcode Scanner Prefix and Suffix must be at most one character each/);
  });

  it('refuses a non-boolean playSound', () => {
    const settings = { ...DEFAULT_SCANNER_SETTINGS, playSound: 'true' } as unknown as ScannerSettings;
    expect(() => saveScannerSettings(fakeStorage(), 'https://a.test', settings)).toThrow();
  });

  it('round-trips a saved value', () => {
    const storage = fakeStorage();
    const settings: ScannerSettings = { ...DEFAULT_SCANNER_SETTINGS, avgKeyMs: 60, minChars: 4, soundTheme: 'soft',
      soundVolume: 0.3, soundSuccess: false, soundFailure: false, soundHaptic: false };
    saveScannerSettings(storage, 'https://a.test', settings);
    expect(loadScannerSettings(storage, 'https://a.test')).toEqual(settings);
  });

  it('falls back to the defaults when nothing is stored', () => {
    expect(DEFAULT_SCANNER_SETTINGS).toMatchObject({ soundTheme: 'classic', soundVolume: 0.15, soundSuccess: true, soundFailure: true, soundHaptic: true });
    expect(loadScannerSettings(fakeStorage(), 'https://a.test')).toEqual(DEFAULT_SCANNER_SETTINGS);
  });

  it('falls back to the defaults on a corrupt value', () => {
    const storage = fakeStorage({ 'medusapos.scanner.https://a.test': 'not json' });
    expect(loadScannerSettings(storage, 'https://a.test')).toEqual(DEFAULT_SCANNER_SETTINGS);
  });

  it('falls back to the defaults on an out-of-range stored value', () => {
    const storage = fakeStorage({ 'medusapos.scanner.https://a.test': JSON.stringify({ avgKeyMs: 9999, minChars: 3 }) });
    expect(loadScannerSettings(storage, 'https://a.test')).toEqual(DEFAULT_SCANNER_SETTINGS);
  });

  it('refuses to save an out-of-range avgKeyMs', () => {
    const storage = fakeStorage();
    expect(() => saveScannerSettings(storage, 'https://a.test', { ...DEFAULT_SCANNER_SETTINGS, avgKeyMs: 501, minChars: 3 })).toThrow();
    expect(() => saveScannerSettings(storage, 'https://a.test', { ...DEFAULT_SCANNER_SETTINGS, avgKeyMs: 9, minChars: 3 })).toThrow();
  });

  it('refuses to save an out-of-range minChars', () => {
    const storage = fakeStorage();
    expect(() => saveScannerSettings(storage, 'https://a.test', { ...DEFAULT_SCANNER_SETTINGS, avgKeyMs: 100, minChars: 0 })).toThrow();
    expect(() => saveScannerSettings(storage, 'https://a.test', { ...DEFAULT_SCANNER_SETTINGS, avgKeyMs: 100, minChars: 65 })).toThrow();
  });

  it.each([{ avgKeyMs: 9 }, { minChars: 65 }, { prefix: 'AB' }, { suffix: 'AB' }])('a bad %o names the thresholds, not the camera', (bad) => {
    const save = () => saveScannerSettings(fakeStorage(), 'https://a.test', { ...DEFAULT_SCANNER_SETTINGS, ...bad });
    expect(save).toThrow(/^Barcode Average Time Input Threshold \(ms\) must be a whole number from 10 to 500, and Barcode Minimum Length a whole number from 1 to 64\. Barcode Scanner Prefix and Suffix must be at most one character each\.$/);
    expect(save).not.toThrow(/camera/i);
  });

  it('refuses to save a non-integer value', () => {
    const storage = fakeStorage();
    expect(() => saveScannerSettings(storage, 'https://a.test', { ...DEFAULT_SCANNER_SETTINGS, avgKeyMs: 50.5, minChars: 3 })).toThrow();
  });

  it('keeps the keys separate per baseUrl', () => {
    const storage = fakeStorage();
    saveScannerSettings(storage, 'https://a.test', { ...DEFAULT_SCANNER_SETTINGS, avgKeyMs: 60, minChars: 4 });
    saveScannerSettings(storage, 'https://b.test', { ...DEFAULT_SCANNER_SETTINGS, avgKeyMs: 200, minChars: 8 });
    expect(loadScannerSettings(storage, 'https://a.test')).toEqual({ ...DEFAULT_SCANNER_SETTINGS, avgKeyMs: 60, minChars: 4 });
    expect(loadScannerSettings(storage, 'https://b.test')).toEqual({ ...DEFAULT_SCANNER_SETTINGS, avgKeyMs: 200, minChars: 8 });
  });

  it('defaults the camera on at TU\'s 176 px panel height', () => {
    expect(DEFAULT_SCANNER_SETTINGS).toMatchObject({ camera: true, cameraHeight: 176 });
  });

  it('loads a value saved before the camera fields existed with the camera on at 176', () => {
    const old = { avgKeyMs: 60, minChars: 4, prefix: '#', suffix: '', playSound: true };
    const storage = fakeStorage({ 'medusapos.scanner.https://a.test': JSON.stringify(old) });
    expect(loadScannerSettings(storage, 'https://a.test')).toEqual({ ...DEFAULT_SCANNER_SETTINGS, ...old, camera: true, cameraHeight: 176 });
  });

  it('keeps a stored camera setting of false', () => {
    const storage = fakeStorage({ 'medusapos.scanner.https://a.test': JSON.stringify({ camera: false }) });
    expect(loadScannerSettings(storage, 'https://a.test').camera).toBe(false);
  });

  it('defaults only the invalid stored sound fields', () => {
    const stored = { avgKeyMs: 60, soundTheme: 'loud', soundVolume: 0.9, soundFailure: false };
    const storage = fakeStorage({ 'medusapos.scanner.https://a.test': JSON.stringify(stored) });
    expect(loadScannerSettings(storage, 'https://a.test')).toEqual({ ...DEFAULT_SCANNER_SETTINGS, avgKeyMs: 60, soundFailure: false });
  });

  it.each([['soundVolume', 0.5], ['soundTheme', 'loud']] as const)('rejects invalid %s without writing', (field, invalid) => {
    const storage = fakeStorage();
    expect(() => saveScannerSettings(storage, 'https://a.test', { ...DEFAULT_SCANNER_SETTINGS, [field]: invalid })).toThrow(field);
    expect(storage.getItem('medusapos.scanner.https://a.test')).toBeNull();
  });

  it.each([[95, false], [96, true], [480, true], [481, false], [200.5, false]])('cameraHeight %d is accepted: %s', (cameraHeight, ok) => {
    const storage = fakeStorage(), settings = { ...DEFAULT_SCANNER_SETTINGS, camera: true, cameraHeight };
    const save = () => saveScannerSettings(storage, 'https://a.test', settings);
    if (!ok) { expect(save).toThrow(/^The camera scanner height must be a whole number from 96 to 480\.$/); return; }
    save();
    expect(loadScannerSettings(storage, 'https://a.test')).toEqual(settings);
  });

  it('an out-of-range stored cameraHeight makes the whole value fall back to the defaults', () => {
    const storage = fakeStorage({ 'medusapos.scanner.https://a.test': JSON.stringify({ minChars: 5, camera: true, cameraHeight: 481 }) });
    expect(loadScannerSettings(storage, 'https://a.test')).toEqual(DEFAULT_SCANNER_SETTINGS);
  });
});

describe('cashier scanner sounds', () => {
  const baseUrl = 'https://a.test', email = 'a@store.test', other = 'b@store.test';
  const tillKey = `medusapos.scanner.${baseUrl}`, cashierKey = `medusapos.scanner-sounds.${baseUrl}|${email}`;
  const sounds = { playSound: true, soundTheme: 'soft', soundVolume: 0.3, soundSuccess: false, soundFailure: false, soundHaptic: false } as const;
  const till = { ...DEFAULT_SCANNER_SETTINGS, ...sounds };

  it('inherits the till sounds until the cashier saves their own', () => {
    const storage = fakeStorage({ [tillKey]: JSON.stringify(till) });
    expect(loadScannerSettings(storage, baseUrl, email)).toEqual(till);
    const muted = { ...till, playSound: false };
    saveScannerSettings(storage, baseUrl, muted, ' A@STORE.TEST ');
    expect(JSON.parse(storage.getItem(cashierKey)!)).toEqual({ ...sounds, playSound: false });
    expect(JSON.parse(storage.getItem(tillKey)!)).toEqual(till);
    expect(loadScannerSettings(storage, baseUrl, email)).toEqual(muted);
    expect(loadScannerSettings(storage, baseUrl, other)).toEqual(till);
    expect(loadScannerSettings(storage, 'https://b.test', email)).toEqual(DEFAULT_SCANNER_SETTINGS);
  });

  it('saves a shared threshold without creating cashier sounds', () => {
    const storage = fakeStorage({ [tillKey]: JSON.stringify(till) });
    const next = { ...till, avgKeyMs: 60 };
    saveScannerSettings(storage, baseUrl, next, email);
    expect(JSON.parse(storage.getItem(tillKey)!)).toEqual(next);
    expect(storage.getItem(cashierKey)).toBeNull();
    expect(loadScannerSettings(storage, baseUrl, email)).toEqual(next);
    expect(loadScannerSettings(storage, baseUrl, other)).toEqual(next);
  });

  it('rejects a sound change alongside an invalid threshold before writing either key', () => {
    const storage = fakeStorage();
    expect(() => saveScannerSettings(storage, baseUrl, { ...DEFAULT_SCANNER_SETTINGS, avgKeyMs: 5, playSound: true }, email))
      .toThrow(/Threshold/);
    expect(storage.getItem(tillKey)).toBeNull();
    expect(storage.getItem(cashierKey)).toBeNull();
  });

  it('inherits only missing or invalid sound fields and ignores cashier thresholds', () => {
    const shared = { ...DEFAULT_SCANNER_SETTINGS, soundVolume: 0.25 };
    const storage = fakeStorage({ [tillKey]: JSON.stringify(shared), [cashierKey]: JSON.stringify({ ...sounds, soundVolume: 9, avgKeyMs: 300 }) });
    expect(loadScannerSettings(storage, baseUrl, email)).toEqual({ ...shared, ...sounds, soundVolume: 0.25 });
    storage.setItem(cashierKey, JSON.stringify({ soundTheme: 'checkout' }));
    expect(loadScannerSettings(storage, baseUrl, email)).toEqual({ ...shared, soundTheme: 'checkout' });
  });

  it('inherits the till sounds when the cashier record is broken JSON', () => {
    const storage = fakeStorage({ [tillKey]: JSON.stringify(till), [cashierKey]: '{' });
    expect(loadScannerSettings(storage, baseUrl, email)).toEqual(till);
  });
});
