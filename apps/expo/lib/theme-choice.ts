import { useCallback, useEffect, useState } from 'react';
import type { SessionStorage } from './session';

export type ThemeChoice = 'system' | 'light' | 'dark' | 'ocean' | 'sunset' | 'monochrome' | 'paper' | 'warm' | 'bold' | 'market';
// v2's order (Settings > Theme). The seven after Dark are defined in themes.css and registered in metro.config.js.
export const THEME_CHOICES: readonly ThemeChoice[] = ['system', 'light', 'dark', 'ocean', 'sunset', 'monochrome', 'paper', 'warm', 'bold', 'market'];
// The POS has shipped light only, so a till that never chose keeps light; WCPOS defaults to system.
export const DEFAULT_THEME_CHOICE: ThemeChoice = 'light';

const KEY = 'medusapos.theme';

export function isThemeChoice(value: unknown): value is ThemeChoice {
  return typeof value === 'string' && (THEME_CHOICES as readonly string[]).includes(value);
}

/** This device's choice, or the default when the stored value is missing or unusable. */
export function loadThemeChoice(storage: SessionStorage | null): ThemeChoice {
  try {
    const value = storage?.getItem(KEY);
    return isThemeChoice(value) ? value : DEFAULT_THEME_CHOICE;
  } catch { return DEFAULT_THEME_CHOICE; }
}

export function saveThemeChoice(storage: SessionStorage | null, choice: ThemeChoice): boolean {
  if (!storage) return false;
  try { storage.setItem(KEY, choice); return true; }
  catch { return false; }
}

// A choice notifies every mounted reader and the app's theme subscription.
const listeners = new Set<(choice: ThemeChoice) => void>();

export function subscribeThemeChoice(listener: (choice: ThemeChoice) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function chooseTheme(storage: SessionStorage | null, choice: ThemeChoice): boolean {
  const saved = saveThemeChoice(storage, choice);
  listeners.forEach((listener) => listener(choice));
  return saved;
}

/** The applied choice, live, even when storage could not save it. */
export function useThemeChoice(storage: SessionStorage | null): { choice: ThemeChoice; save: (choice: ThemeChoice) => boolean } {
  const [choice, setChoice] = useState(() => loadThemeChoice(storage));
  useEffect(() => subscribeThemeChoice((next) => setChoice(next)), [storage]);
  const save = useCallback((next: ThemeChoice) => chooseTheme(storage, next), [storage]);
  return { choice, save };
}
