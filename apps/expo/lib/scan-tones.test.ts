import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { expect, it } from 'vitest';
import { renderScanToneWav, SCAN_TONES, scanToneDurationMs } from './scan-tones';

for (const [theme, tones] of Object.entries(SCAN_TONES)) {
  for (const [kind, segments] of Object.entries(tones)) {
    it(`B6 ${theme}-${kind} matches its rendered mono 16-bit 22050 Hz WAV`, () => {
      const wav = readFileSync(new URL(`../assets/scan-tones/${theme}-${kind}.wav`, import.meta.url));
      expect(wav.equals(Buffer.from(renderScanToneWav(segments)))).toBe(true);
      expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
      expect(wav.toString('ascii', 8, 16)).toBe('WAVEfmt ');
      expect(wav.readUInt16LE(20)).toBe(1);
      expect(wav.readUInt16LE(22)).toBe(1);
      expect(wav.readUInt32LE(24)).toBe(22050);
      expect(wav.readUInt16LE(34)).toBe(16);
      expect(wav.toString('ascii', 36, 40)).toBe('data');
      const length = Math.round(scanToneDurationMs(segments) * 22050 / 1000) * 2;
      expect(wav.readUInt32LE(40)).toBe(length);
      expect(wav.length - 44).toBe(length);
      let peak = 0;
      for (let offset = 44; offset < wav.length; offset += 2) peak = Math.max(peak, Math.abs(wav.readInt16LE(offset)));
      expect(peak).toBeGreaterThan(0);
      expect(peak).toBeLessThanOrEqual(Math.ceil(32767 * segments.reduce((sum, segment) => sum + segment.gain, 0)));
    });
  }
}

it('distinguishes all six theme and outcome combinations', () => {
  const tones = Object.values(SCAN_TONES).flatMap(theme => Object.values(theme).map(segments => Buffer.from(renderScanToneWav(segments)).toString('base64')));
  expect(new Set(tones).size).toBe(6);
});
