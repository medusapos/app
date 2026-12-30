import { useLayoutEffect, type ReactNode } from 'react';
import { Platform } from 'react-native';
import { Uniwind } from 'uniwind';
import { ScaleProvider } from '../lib/first-screen';
import type { ScaleScopeProps } from '@tallyui/components';
import { SCALE_VARIABLE_NAMES } from '@tallyui/theme';
import { defaultStorage } from '../lib/session';
import { useScaleChoice } from '../lib/scale-choice';
import { THEME_CHOICES, type ThemeChoice } from '../lib/theme-choice';

const UNIWIND_THEMES = THEME_CHOICES.filter((theme): theme is Exclude<ThemeChoice, 'system'> => theme !== 'system');

// On iOS and Android, AppScale sits at the root, so a global Uniwind update is the root scope.
export function NativeScaleScope({ variables, children }: ScaleScopeProps) {
  const key = SCALE_VARIABLE_NAMES.map((name) => variables[name]).join();
  useLayoutEffect(() => {
    // Uniwind keeps variables per theme, so every registered theme gets them and a theme change keeps the Scale.
    for (const theme of UNIWIND_THEMES) Uniwind.updateCSSVariables(theme, { ...variables });
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return <>{children}</>;
}

// Settings › Theme › Scale uses one device-wide key; on web TallyUI mirrors the variables onto <html>.
export function AppScale({ children }: { children?: ReactNode }) {
  const { choice } = useScaleChoice(defaultStorage());
  if (Platform.OS === 'web') return <ScaleProvider scale={choice}>{children}</ScaleProvider>;
  return <ScaleProvider scale={choice} scope={NativeScaleScope}>{children}</ScaleProvider>;
}
