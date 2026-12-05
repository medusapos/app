import { mkdirSync, writeFileSync } from 'node:fs';
import { URL } from 'node:url';
import { SCAN_TONES, renderScanToneWav } from '../lib/scan-tones.ts';

const directory = new URL('../assets/scan-tones/', import.meta.url);
mkdirSync(directory, { recursive: true });
for (const [theme, tones] of Object.entries(SCAN_TONES)) {
  for (const [kind, segments] of Object.entries(tones)) {
    writeFileSync(new URL(`${theme}-${kind}.wav`, directory), renderScanToneWav(segments));
  }
}
