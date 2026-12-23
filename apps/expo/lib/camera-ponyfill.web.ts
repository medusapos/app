import { DETECTOR_FORMATS, type CameraDecoder } from '@tallyui/pos';
import { BarcodeDetector, prepareZXingModule, setZXingModuleOverrides } from 'barcode-detector/pure';

setZXingModuleOverrides({
  locateFile: (path: string, prefix: string) => path.endsWith('.wasm') ? '/scanner/zxing_reader.wasm' : prefix + path,
});

export async function loadDetector(): Promise<CameraDecoder> {
  // ZXing caches rejected loads too. Each load attempt needs a fresh promise.
  await prepareZXingModule({ fireImmediately: true, equalityFn: () => false });
  return new BarcodeDetector({ formats: [...DETECTOR_FORMATS] });
}
