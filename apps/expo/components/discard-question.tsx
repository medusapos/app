import { useEffect, useState } from 'react';
import { ConfirmDialog } from '@tallyui/components';
import { OverlayBackStep } from './overlay-back-step';

// Text typed on the form and not saved. `ask` acts at once when there is none, else `question` asks to discard it first.
// `question` goes beside the sheet's Dialog, as useOrderRefundFlow's overlays do.
// With `backAsks`, the browser's Back asks for it too while there is such text; without it, Back is left alone.
// With `backCloses` as well, Back has its step from the start and acts at once while nothing is typed.
export function useDiscardQuestion<Asked extends string>(recordId: string | undefined, testID: string,
  act: (asked: Asked) => void, proceedWhenClean = true, backAsks?: NoInfer<Asked>, backCloses = false) {
  const [unsaved, setUnsaved] = useState(false);
  const [asked, setAsked] = useState<{ recordId?: string; to: Asked } | null>(null);
  // Reset while rendering: the old record's form reports no unsaved rows as it goes, which must not act for the next record.
  if (asked && asked.recordId !== recordId) setAsked(null);
  const proceed = () => {
    if (!asked) return;
    setAsked(null);
    act(asked.to);
  };
  // A save that was on its way when the question opened has landed: nothing is left to discard.
  useEffect(() => { if (proceedWhenClean && !unsaved) proceed(); });
  const ask = (to: Asked) => { if (unsaved) setAsked({ recordId, to }); else act(to); };
  return {
    ask,
    onUnsavedChange: (rows: readonly unknown[]) => setUnsaved(rows.length > 0),
    question: <>{backAsks && (unsaved || backCloses) && <OverlayBackStep onBack={() => { ask(backAsks); return !unsaved; }} />}
      <ConfirmDialog testID={testID} title="Discard changes?" description="What you typed isn't saved."
      cancelLabel="Keep editing" confirmLabel="Discard" open={asked !== null} onOpenChange={(open) => { if (!open) setAsked(null); }}
      onConfirm={proceed} /></>,
  };
}
