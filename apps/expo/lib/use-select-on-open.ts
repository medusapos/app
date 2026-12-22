import { useEffect, useRef, type RefObject } from 'react';
import { Platform, type TextInput } from 'react-native';
import type { ProductEditPhase } from '@tallyui/pos';

// v2's amount-field/typed-field.tsx selects on focus. Here the store read replaces
// the catalogue number, so wait until the fresh text is in the input.
export function useSelectOnOpen(input: RefObject<TextInput | null>, phase: ProductEditPhase | undefined,
  text: string, snapshotText: string) {
  const selected = useRef(false);
  useEffect(() => {
    if (Platform.OS === 'web') return;
    if (phase === 'reading') selected.current = false;
    if (phase !== 'open' || selected.current || text !== snapshotText || !input.current?.isFocused()) return;
    selected.current = true;
    input.current.setSelection(0, text.length);
  }, [input, phase, text, snapshotText]);
}
