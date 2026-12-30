import { useCallback, useEffect, useState } from 'react';
import { ICON_SETS, ICON_SETTINGS, resolveIconSet } from './first-screen';
import type { IconSet } from '@tallyui/components';
import type { SessionStorage } from './session';

export type IconChoice = (typeof ICON_SETTINGS)[number];
export const ICON_CHOICES: readonly IconChoice[] = ICON_SETTINGS;
export const ICON_LABELS: Record<IconChoice, string> = { auto: 'Match theme', tabler: 'Tabler 1.5', hugeicons: 'Hugeicons', phosphor: 'Phosphor' };
export const DEFAULT_ICON_CHOICE: IconChoice = 'auto';

const KEY = 'medusapos.icons';

export function isIconChoice(value: unknown): value is IconChoice {
  return typeof value === 'string' && (ICON_CHOICES as readonly string[]).includes(value);
}

/** This device's choice, or the default when the stored value is missing or unusable. */
export function loadIconChoice(storage: SessionStorage | null): IconChoice {
  try {
    const value = storage?.getItem(KEY);
    return isIconChoice(value) ? value : DEFAULT_ICON_CHOICE;
  } catch { return DEFAULT_ICON_CHOICE; }
}

/** Whether this device stored the choice; a refused one still applies for this run. */
export function saveIconChoice(storage: SessionStorage | null, choice: IconChoice): boolean {
  if (!storage) return false;
  try { storage.setItem(KEY, choice); return true; }
  catch { return false; }
}

const listeners = new Set<(choice: IconChoice) => void>();

export function subscribeIconChoice(listener: (choice: IconChoice) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function chooseIcons(storage: SessionStorage | null, choice: IconChoice): boolean {
  const saved = saveIconChoice(storage, choice);
  listeners.forEach((listener) => listener(choice));
  return saved;
}

/** The applied choice, live, even when storage could not save it. */
export function useIconChoice(storage: SessionStorage | null): { choice: IconChoice; save: (choice: IconChoice) => boolean } {
  const [choice, setChoice] = useState(() => loadIconChoice(storage));
  useEffect(() => subscribeIconChoice((next) => setChoice(next)), [storage]);
  const save = useCallback((next: IconChoice) => chooseIcons(storage, next), [storage]);
  return { choice, save };
}

/** Match theme resolves to Tabler, as v2's rule does, so every TallyUI glyph is drawn from a chosen family; TallyUI's
 * own drawings are never the app's default once this choice exists. */
export function iconSetFor(choice: IconChoice): IconSet {
  return ICON_SETS[resolveIconSet(choice)];
}
