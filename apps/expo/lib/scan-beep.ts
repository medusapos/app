import { SCAN_TONES, type BarcodeSoundTheme, type ScanToneKind } from './scan-tones';

let context: AudioContext | undefined;

export function playScanTone(theme: BarcodeSoundTheme, kind: ScanToneKind, volume: number): void {
  try {
    const AudioContextClass = globalThis.AudioContext
      ?? (globalThis as typeof globalThis & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioContextClass) return;
    context ??= new AudioContextClass();
    if (context.state === 'suspended') void context.resume().catch(() => {});
    const now = context.currentTime;
    for (const segment of SCAN_TONES[theme][kind]) {
      const oscillator = context.createOscillator(), gain = context.createGain();
      const start = now + segment.startMs / 1000, end = start + segment.durationMs / 1000;
      oscillator.type = segment.type;
      oscillator.frequency.setValueAtTime(segment.fromHz, start);
      oscillator.frequency.linearRampToValueAtTime(segment.toHz, end);
      const peak = segment.gain * volume;
      gain.gain.setValueAtTime(0, start);
      gain.gain.linearRampToValueAtTime(peak, start + segment.attackMs / 1000);
      gain.gain.setValueAtTime(peak, end - segment.releaseMs / 1000);
      gain.gain.linearRampToValueAtTime(0, end);
      oscillator.connect(gain);
      gain.connect(context.destination);
      oscillator.start(start);
      oscillator.stop(end);
    }
  } catch { /* Sound failures must never block a scan. */ }
}

export function vibrateScanFailure(): void {}
