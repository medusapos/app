import { Platform } from 'react-native';
import { playScanTone, vibrateScanFailure } from './scan-beep';
import type { ScannerSettings } from './scanner-settings';
import type { ScanToneKind } from './scan-tones';

export function playScanFeedback(settings: ScannerSettings, outcome: ScanToneKind): void {
  if (!settings.playSound) return;
  if (outcome === 'success' ? settings.soundSuccess : settings.soundFailure) {
    playScanTone(settings.soundTheme, outcome, settings.soundVolume);
  }
  if (outcome === 'failure' && settings.soundHaptic && Platform.OS !== 'web') vibrateScanFailure();
}
