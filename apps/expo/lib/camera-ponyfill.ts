import type { CameraDecoder } from '@tallyui/pos';

export async function loadDetector(): Promise<CameraDecoder> {
  throw new Error('The camera barcode ponyfill is web-only.');
}
