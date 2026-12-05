export type BarcodeSoundTheme = 'classic' | 'checkout' | 'soft';
export type ScanToneKind = 'success' | 'failure';
export type Segment = {
  type: 'sine' | 'square' | 'triangle'; startMs: number; durationMs: number; fromHz: number; toHz: number;
  gain: number; attackMs: number; releaseMs: number;
};

// One source for both the web synthesis and the bundled WAVs.
export const SCAN_TONES: Record<BarcodeSoundTheme, Record<ScanToneKind, readonly Segment[]>> = {
  classic: {
    // Bright rising blip
    success: [{ type: 'sine', startMs: 0, durationMs: 80, fromHz: 1200, toHz: 1800, gain: 0.9, attackMs: 5, releaseMs: 10 }],
    // Low buzz
    failure: [{ type: 'square', startMs: 0, durationMs: 250, fromHz: 150, toHz: 150, gain: 0.35, attackMs: 5, releaseMs: 20 }],
  },
  checkout: {
    // Supermarket-style flat beep
    success: [{ type: 'sine', startMs: 0, durationMs: 120, fromHz: 1850, toHz: 1850, gain: 0.9, attackMs: 5, releaseMs: 10 }],
    // Double low tone
    failure: [
      { type: 'sine', startMs: 0, durationMs: 120, fromHz: 330, toHz: 330, gain: 0.9, attackMs: 5, releaseMs: 10 },
      { type: 'sine', startMs: 180, durationMs: 120, fromHz: 330, toHz: 330, gain: 0.9, attackMs: 5, releaseMs: 10 },
    ],
  },
  soft: {
    // Gentle chime — for quiet shops
    success: [
      { type: 'sine', startMs: 0, durationMs: 150, fromHz: 1046.5, toHz: 1046.5, gain: 0.45, attackMs: 5, releaseMs: 140 },
      { type: 'sine', startMs: 90, durationMs: 260, fromHz: 1568, toHz: 1568, gain: 0.45, attackMs: 5, releaseMs: 250 },
    ],
    // Muted knock — for quiet shops
    failure: [{ type: 'triangle', startMs: 0, durationMs: 90, fromHz: 220, toHz: 110, gain: 0.8, attackMs: 3, releaseMs: 80 }],
  },
};

export const WAV_SAMPLE_RATE = 22050;
export const scanToneDurationMs = (segments: readonly Segment[]): number =>
  Math.max(0, ...segments.map(segment => segment.startMs + segment.durationMs));

export function renderScanToneWav(segments: readonly Segment[]): Uint8Array {
  const samples = new Float64Array(Math.round(scanToneDurationMs(segments) * WAV_SAMPLE_RATE / 1000));
  for (const { type, startMs, durationMs, fromHz, toHz, gain, attackMs, releaseMs } of segments) {
    const start = Math.round(startMs * WAV_SAMPLE_RATE / 1000), end = Math.round((startMs + durationMs) * WAV_SAMPLE_RATE / 1000);
    let phase = 0;
    for (let index = start; index < end; index++) {
      const elapsed = (index - start) * 1000 / WAV_SAMPLE_RATE;
      const sine = Math.sin(phase);
      const wave = type === 'square' ? Math.sign(sine) : type === 'triangle' ? 2 * Math.asin(sine) / Math.PI : sine;
      samples[index] += wave * gain * Math.min(elapsed / attackMs, 1, (durationMs - elapsed) / releaseMs);
      const hz = fromHz + (toHz - fromHz) * (elapsed + 500 / WAV_SAMPLE_RATE) / durationMs;
      phase += 2 * Math.PI * hz / WAV_SAMPLE_RATE;
    }
  }
  const bytes = new Uint8Array(44 + samples.length * 2), header = new DataView(bytes.buffer);
  const text = new TextEncoder();
  bytes.set(text.encode('RIFF')); header.setUint32(4, bytes.length - 8, true);
  bytes.set(text.encode('WAVEfmt '), 8); header.setUint32(16, 16, true);
  header.setUint16(20, 1, true); header.setUint16(22, 1, true);
  header.setUint32(24, WAV_SAMPLE_RATE, true); header.setUint32(28, WAV_SAMPLE_RATE * 2, true);
  header.setUint16(32, 2, true); header.setUint16(34, 16, true);
  bytes.set(text.encode('data'), 36); header.setUint32(40, bytes.length - 44, true);
  samples.forEach((value, index) => header.setInt16(44 + index * 2, Math.round(Math.max(-1, Math.min(1, value)) * 32767), true));
  return bytes;
}
