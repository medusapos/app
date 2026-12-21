import { useCallback, useEffect, useState } from 'react';
import { UI_SCALES, type UiScale } from '@tallyui/pos';
import type { SessionStorage } from './session';

export type ScaleChoice = UiScale;
export const SCALE_CHOICES: readonly ScaleChoice[] = UI_SCALES;
// A till that never chose gets Auto, as in WCPOS v2.
export const DEFAULT_SCALE_CHOICE: ScaleChoice = 'auto';

const KEY = 'medusapos.scale';

export function isScaleChoice(value: unknown): value is ScaleChoice {
  return typeof value === 'string' && (SCALE_CHOICES as readonly string[]).includes(value);
}

/** This device's choice, or the default when the stored value is missing or unusable. */
export function loadScaleChoice(storage: SessionStorage | null): ScaleChoice {
  try {
    const value = storage?.getItem(KEY);
    return isScaleChoice(value) ? value : DEFAULT_SCALE_CHOICE;
  } catch { return DEFAULT_SCALE_CHOICE; }
}

export function saveScaleChoice(storage: SessionStorage | null, choice: ScaleChoice): boolean {
  if (!storage) return false;
  try { storage.setItem(KEY, choice); return true; }
  catch { return false; }
}

// A choice notifies every mounted reader and the app's scale subscription.
const listeners = new Set<(choice: ScaleChoice) => void>();

export function subscribeScaleChoice(listener: (choice: ScaleChoice) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function chooseScale(storage: SessionStorage | null, choice: ScaleChoice): boolean {
  const saved = saveScaleChoice(storage, choice);
  listeners.forEach((listener) => listener(choice));
  return saved;
}

/** The applied choice, live, even when storage could not save it. */
export function useScaleChoice(storage: SessionStorage | null): { choice: ScaleChoice; save: (choice: ScaleChoice) => boolean } {
  const [choice, setChoice] = useState(() => loadScaleChoice(storage));
  useEffect(() => subscribeScaleChoice((next) => setChoice(next)), [storage]);
  const save = useCallback((next: ScaleChoice) => chooseScale(storage, next), [storage]);
  return { choice, save };
}
