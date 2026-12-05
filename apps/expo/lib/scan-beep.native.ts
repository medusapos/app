import { createAudioPlayer, setAudioModeAsync } from 'expo-audio';
import { Vibration } from 'react-native';
import classicSuccess from '../assets/scan-tones/classic-success.wav';
import classicFailure from '../assets/scan-tones/classic-failure.wav';
import checkoutSuccess from '../assets/scan-tones/checkout-success.wav';
import checkoutFailure from '../assets/scan-tones/checkout-failure.wav';
import softSuccess from '../assets/scan-tones/soft-success.wav';
import softFailure from '../assets/scan-tones/soft-failure.wav';
import type { BarcodeSoundTheme, ScanToneKind } from './scan-tones';

const assets = {
  classic: { success: classicSuccess, failure: classicFailure }, checkout: { success: checkoutSuccess, failure: checkoutFailure },
  soft: { success: softSuccess, failure: softFailure },
};
const players: Record<number, ReturnType<typeof createAudioPlayer>> = {};
let audioMode: Promise<void> | undefined;

export function playScanTone(theme: BarcodeSoundTheme, kind: ScanToneKind, volume: number): void {
  try {
    const asset = assets[theme][kind];
    const activePlayer = players[asset] ??= createAudioPlayer(asset);
    audioMode ??= setAudioModeAsync({ interruptionMode: 'mixWithOthers', playsInSilentMode: false }).catch(() => {});
    void audioMode.then(async () => {
      // iOS cannot seek an item that is not ready to play. Android reports ended players as loaded only in currentStatus.
      if (activePlayer.currentStatus.isLoaded) await activePlayer.seekTo(0);
      activePlayer.volume = volume;
      activePlayer.play();
    }).catch(() => {});
  } catch { /* Sound failures must never block a scan. */ }
}

export function vibrateScanFailure(): void {
  try { Vibration.vibrate(200); } catch { /* Feedback failures must never block a scan. */ }
}
