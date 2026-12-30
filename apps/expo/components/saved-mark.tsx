import { useEffect, useRef, useState } from 'react';
import { View } from 'react-native';
import { AlertCircleIcon, CheckIcon } from '../lib/first-screen';
import type { ReceiptTemplateId } from '../lib/receipt-templates';
import { defaultStorage } from '../lib/session';
import { AppText as Text } from './app-text';

export type MarkOutcome = 'saved' | 'failed';
export const SAVED_HOLD_MS = 1200; // v2's saved-mark.tsx: a mark holds this long. Only the scanner's Not saved stays until the next change.

/** One setting's mark: `show` takes whether the choice was stored and starts the hold again. Without storage there is no mark. */
export function useSavedMark(): { mark: MarkOutcome | null; show: (stored: boolean) => void } {
  const [mark, setMark] = useState<MarkOutcome | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  function show(stored: boolean) {
    clearTimeout(timer.current);
    setMark(defaultStorage() && (stored ? 'saved' : 'failed'));
    timer.current = setTimeout(() => setMark(null), SAVED_HOLD_MS);
  }
  return { mark, show };
}

/** v2's mark beside a setting: "Saved", or "Not saved" when this device refused to store the choice. */
export function SavedMark({ name, outcome = 'saved' }: { name: 'theme' | 'scale' | 'icons' | 'fonts' | 'till-name' | 'default-customer' | 'receipt-template' | `receipt-printer-${ReceiptTemplateId}`; outcome?: MarkOutcome }) {
  const failed = outcome === 'failed', Icon = failed ? AlertCircleIcon : CheckIcon, color = failed ? 'text-destructive' : 'text-success';
  // The key mounts a new element when the outcome changes, so a screen reader announces the alert.
  return <View key={outcome} testID={`${outcome}-${name}`} role={failed ? 'alert' : 'status'} className="flex-row items-center gap-1">
    <Icon size={14} className={color} />
    <Text className={`text-xs ${color}`}>{failed ? 'Not saved' : 'Saved'}</Text>
  </View>;
}
