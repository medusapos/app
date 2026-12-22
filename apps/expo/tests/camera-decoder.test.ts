// @vitest-environment jsdom
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resolveCameraWasm } from '../scripts/copy-camera-wasm.mjs';

const codes = [{ rawValue: '2000000000022', format: 'ean_13' }];
const { loadDetector } = vi.hoisted(() => ({ loadDetector: vi.fn() }));
vi.mock('../lib/camera-ponyfill', () => ({ loadDetector }));

beforeEach(() => {
  vi.resetModules();
  loadDetector.mockReset();
  vi.stubGlobal('BarcodeDetector', undefined);
});
afterEach(() => vi.unstubAllGlobals());

it('leaves a browser with its own detector to the viewfinder', async () => {
  vi.stubGlobal('BarcodeDetector', class { async detect() { return []; } });
  const { cameraDecoder } = await import('../lib/camera-decoder');
  expect(cameraDecoder()).toBeUndefined();
  expect(loadDetector).not.toHaveBeenCalled();
});

it('shares a lazy load between concurrent detections', async () => {
  const detect = vi.fn(async (_source: unknown) => codes);
  loadDetector.mockResolvedValue({ detect });
  const { cameraDecoder } = await import('../lib/camera-decoder');
  const decoder = cameraDecoder()!;
  expect(cameraDecoder()).toBe(decoder);
  expect(loadDetector).not.toHaveBeenCalled();
  const sources = [document.createElement('video'), document.createElement('canvas')];
  expect(await Promise.all(sources.map(source => decoder.detect(source)))).toEqual([codes, codes]);
  expect(loadDetector).toHaveBeenCalledTimes(1);
  expect(detect.mock.calls).toEqual(sources.map(source => [source]));
});

it('rejects a failed load and tries again on the next detect', async () => {
  loadDetector.mockRejectedValueOnce(new Error('load failed')).mockResolvedValueOnce({ detect: async () => codes });
  const { cameraDecoder } = await import('../lib/camera-decoder');
  const decoder = cameraDecoder()!;
  await expect(decoder.detect(null)).rejects.toThrow('load failed');
  await expect(decoder.detect(null)).resolves.toEqual(codes);
  expect(loadDetector).toHaveBeenCalledTimes(2);
});

it('leaves iOS to its native viewfinder', async () => {
  const { Platform } = await import('react-native');
  const { cameraDecoder } = await import('../lib/camera-decoder');
  const original = Platform.OS;
  Platform.OS = 'ios';
  try { expect(cameraDecoder()).toBeUndefined(); } finally { Platform.OS = original; }
  expect(loadDetector).not.toHaveBeenCalled();
});

it('copies the installed reader from the release pinned by barcode-detector', () => {
  const wasm = resolveCameraWasm();
  const detector = createRequire(createRequire(import.meta.url).resolve('barcode-detector'));
  expect(existsSync(wasm)).toBe(true);
  expect(createRequire(wasm)('../../package.json').version).toBe(detector('../../package.json').dependencies['zxing-wasm']);
});
