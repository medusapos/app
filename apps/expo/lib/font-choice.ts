import { useCallback, useEffect, useState } from 'react';
import { TYPE_SET_IDS, type TypeSetId } from '@tallyui/theme';
import type { SessionStorage } from './session';

export type FontChoice = TypeSetId;
export const FONT_CHOICES: readonly FontChoice[] = TYPE_SET_IDS;
export const FONT_LABELS: Record<FontChoice, string> = {
  system: 'System',
  instrument: 'DM Sans · Instrument Serif',
  grotesk: 'Space Grotesk',
  fraunces: 'DM Sans · Fraunces',
  manrope: 'Manrope',
};
export const DEFAULT_FONT_CHOICE: FontChoice = 'system';

const KEY = 'medusapos.font';

export function isFontChoice(value: unknown): value is FontChoice {
  return typeof value === 'string' && (FONT_CHOICES as readonly string[]).includes(value);
}

/** This device's choice, or the default when the stored value is missing or unusable. */
export function loadFontChoice(storage: SessionStorage | null): FontChoice {
  try {
    const value = storage?.getItem(KEY);
    return isFontChoice(value) ? value : DEFAULT_FONT_CHOICE;
  } catch { return DEFAULT_FONT_CHOICE; }
}

/** Whether this device stored the choice; a refused one still applies for this run. */
export function saveFontChoice(storage: SessionStorage | null, choice: FontChoice): boolean {
  if (!storage) return false;
  try { storage.setItem(KEY, choice); return true; }
  catch { return false; }
}

const listeners = new Set<(choice: FontChoice) => void>();

export function subscribeFontChoice(listener: (choice: FontChoice) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function chooseFont(storage: SessionStorage | null, choice: FontChoice): boolean {
  const saved = saveFontChoice(storage, choice);
  listeners.forEach((listener) => listener(choice));
  return saved;
}

/** The applied choice, live, even when storage could not save it. */
export function useFontChoice(storage: SessionStorage | null): { choice: FontChoice; save: (choice: FontChoice) => boolean } {
  const [choice, setChoice] = useState(() => loadFontChoice(storage));
  useEffect(() => subscribeFontChoice((next) => setChoice(next)), [storage]);
  const save = useCallback((next: FontChoice) => chooseFont(storage, next), [storage]);
  return { choice, save };
}

export { FONTS_PATH, loadFontFaces } from './font-faces';
