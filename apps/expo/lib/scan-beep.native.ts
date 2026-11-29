import { createAudioPlayer, setAudioModeAsync } from 'expo-audio';
import scanBeep from '../assets/scan-beep.wav';

let player: ReturnType<typeof createAudioPlayer> | undefined;
let audioMode: Promise<void> | undefined;

/** Plays the scan beep on iOS/Android using a bundled WAV of the web tone. */
export function playScanBeep(): void {
  try {
    const activePlayer = player ??= createAudioPlayer(scanBeep);
    audioMode ??= setAudioModeAsync({ interruptionMode: 'mixWithOthers', playsInSilentMode: false }).catch(() => {});
    void audioMode.then(async () => {
      // iOS cannot seek an item that is not ready to play. Android reports ended players as loaded only in currentStatus.
      if (activePlayer.currentStatus.isLoaded) await activePlayer.seekTo(0);
      activePlayer.play();
    }).catch(() => {});
  } catch { /* Sound failures must never block a scan. */ }
}
