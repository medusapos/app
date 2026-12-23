import { Platform, useWindowDimensions } from 'react-native';

// TallyUI's one layout boundary (AppShell's WIDE_MIN_WIDTH / WIDE_MIN_HEIGHT, @tallyui/components 3.18.0
// src/shell/app-shell.tsx l.16-17): at least 768 wide AND 480 tall gets the rail, anything smaller the drawer.
const WIDE_MIN_WIDTH = 768;
const WIDE_MIN_HEIGHT = 480;

export function useIsPhoneWindow(): boolean {
  const { width, height } = useWindowDimensions();
  // v2 uses innerHeight because React Native Web follows the visual viewport, which the keyboard shrinks.
  const windowHeight = Platform.OS === 'web' && typeof window !== 'undefined' ? window.innerHeight : height;
  return width < WIDE_MIN_WIDTH || windowHeight < WIDE_MIN_HEIGHT;
}
