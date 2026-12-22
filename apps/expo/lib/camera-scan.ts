import { Platform } from 'react-native';

/** iOS, Android, or web with a camera API. Read fresh each call. */
export function cameraScanSupported(): boolean {
  try {
    if (Platform.OS === 'ios' || Platform.OS === 'android') return true;
    return Platform.OS === 'web' && typeof globalThis.navigator?.mediaDevices?.getUserMedia === 'function';
  } catch { return false; }
}
