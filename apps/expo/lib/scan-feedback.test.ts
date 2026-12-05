import { Platform } from 'react-native';
import { beforeEach, expect, it, vi } from 'vitest';
import { playScanTone, vibrateScanFailure } from './scan-beep';
import { playScanFeedback } from './scan-feedback';
import { DEFAULT_SCANNER_SETTINGS } from './scanner-settings';

vi.mock('./scan-beep', () => ({ playScanTone: vi.fn(), vibrateScanFailure: vi.fn() }));
vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));
const settings = { ...DEFAULT_SCANNER_SETTINGS, playSound: true, soundTheme: 'soft' as const, soundVolume: 0.3 };
beforeEach(() => { vi.clearAllMocks(); Platform.OS = 'ios'; });

it('gives no feedback for either outcome when sound is off', () => {
  for (const kind of ['success', 'failure'] as const) playScanFeedback({ ...settings, playSound: false }, kind);
  expect(playScanTone).not.toHaveBeenCalled();
  expect(vibrateScanFailure).not.toHaveBeenCalled();
});

it('plays only enabled success tones and never vibrates on success', () => {
  playScanFeedback({ ...settings, soundSuccess: false }, 'success');
  expect(playScanTone).not.toHaveBeenCalled();
  playScanFeedback(settings, 'success');
  expect(playScanTone).toHaveBeenCalledOnce();
  expect(playScanTone).toHaveBeenCalledWith('soft', 'success', 0.3);
  expect(vibrateScanFailure).not.toHaveBeenCalled();
});

it('controls the failure tone independently from native failure vibration', () => {
  playScanFeedback({ ...settings, soundHaptic: false }, 'failure');
  expect(playScanTone).toHaveBeenCalledWith('soft', 'failure', 0.3);
  expect(vibrateScanFailure).not.toHaveBeenCalled();
  playScanFeedback({ ...settings, soundFailure: false }, 'failure');
  expect(playScanTone).toHaveBeenCalledTimes(1);
  expect(vibrateScanFailure).toHaveBeenCalledOnce();
});

it('does not request failure vibration on web', () => {
  Platform.OS = 'web';
  playScanFeedback(settings, 'failure');
  expect(vibrateScanFailure).not.toHaveBeenCalled();
});
