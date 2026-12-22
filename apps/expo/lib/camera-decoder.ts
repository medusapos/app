import { nativeBarcodeDetector, type CameraDecoder } from '@tallyui/pos';
import { Platform } from 'react-native';

let loading: Promise<CameraDecoder> | undefined;
const decoder: CameraDecoder = {
  async detect(source) {
    loading ??= import('./camera-ponyfill').then(({ loadDetector }) => loadDetector()).catch(error => {
      loading = undefined;
      throw error;
    });
    return (await loading).detect(source);
  },
};

export function cameraDecoder(): CameraDecoder | undefined {
  return Platform.OS === 'web' && !nativeBarcodeDetector() ? decoder : undefined;
}
