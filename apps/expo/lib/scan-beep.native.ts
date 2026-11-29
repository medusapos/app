import { createAudioPlayer, setAudioModeAsync } from 'expo-audio';
import scanBeep from '../assets/scan-beep.wav';

let player: ReturnType<typeof createAudioPlayer> | undefined;

/** Plays the scan beep on iOS/Android using a bundled WAV of the web tone. */
export function playScanBeep(): void {
  try {
    if (!player) {
      player = createAudioPlayer(scanBeep);
      void setAudioModeAsync({ interruptionMode: 'mixWithOthers', playsInSilentMode: false }).catch(() => {});
    }
    const activePlayer = player;
    void activePlayer.seekTo(0).then(() => activePlayer.play()).catch(() => {});
  } catch { /* Sound failures must never block a scan. */ }
}
