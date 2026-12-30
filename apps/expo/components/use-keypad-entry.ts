import { useEffect, useState } from 'react';
import type { ProductEditPhase } from '@tallyui/pos';

/**
 * What a Products cell keeps of an entry on its keypad. The store is read as the keypad opens: keys pressed during that read
 * stay (`draft` 'early'), and a close during it commits once the read lands. A failed read drops both.
 * `commit` gets what the cell showed as the keypad opened, for an 'early' draft only: the cashier typed over that figure.
 */
export function useKeypadEntry<T>(phase: ProductEditPhase | undefined, commit: (before?: T) => void) {
  const [draft, setDraft] = useState<'early' | 'late' | null>(null);
  const [opened, setOpened] = useState<T>();
  const [queued, setQueued] = useState(false);
  const send = () => {
    setDraft(null);
    commit(draft === 'early' ? opened : undefined);
  };
  useEffect(() => {
    if (phase === 'idle') setDraft(null);
    if (phase === 'idle' || phase === 'open') setQueued(false);
    if (phase === 'open' && queued) send();
  }, [phase, queued]);
  return {
    draft,
    open(figure: T) {
      setQueued(false);
      if (!draft) setOpened(() => figure);
    },
    /** False during a save and after a failed read: the keypad then closes, so no key is swallowed. */
    type() {
      if (phase !== 'open' && phase !== 'reading') return false;
      if (!draft) setDraft(phase === 'reading' ? 'early' : 'late');
      return true;
    },
    close(discard: boolean) {
      if (discard) setDraft(null);
      else if (draft && phase !== 'open') setQueued(true);
      else send();
    },
  };
}
