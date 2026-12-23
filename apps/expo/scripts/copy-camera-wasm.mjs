import { copyFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

export function resolveCameraWasm() {
  try {
    const app = createRequire(import.meta.url);
    const detector = createRequire(app.resolve('barcode-detector'));
    return detector.resolve('zxing-wasm/reader/zxing_reader.wasm');
  } catch (cause) {
    throw new Error("Cannot find zxing_reader.wasm in barcode-detector's zxing-wasm dependency.", { cause });
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const source = resolveCameraWasm();
  const directory = new URL('../public/scanner/', import.meta.url);
  mkdirSync(directory, { recursive: true });
  copyFileSync(source, new URL('zxing_reader.wasm', directory));
}
