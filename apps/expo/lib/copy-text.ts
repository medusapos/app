import { Platform, Share } from 'react-native';

export async function copyText(text: string): Promise<void> {
  if (Platform.OS === 'web') {
    if (!globalThis.navigator?.clipboard?.writeText) throw new Error('No clipboard');
    await globalThis.navigator.clipboard.writeText(text);
  } else {
    await Share.share({ message: text });
  }
}
