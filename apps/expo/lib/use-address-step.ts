import { useEffect, useRef } from 'react';
import { Platform } from 'react-native';

type StepOptions = {
  path: string; // The screen's own path, e.g. '/orders'.
  active: boolean; // The router shows this screen now.
  keys: readonly string[]; // The address parameters that name a record.
  open: boolean; // The screen shows a record now.
  onStep: (params: Record<string, string> | null) => void; // The browser moved to the other step; null: it names no record.
};

// On the web, gives a record named in its screen's own address a step in the browser's history, so Back closes it.
// Expo Router (createMemoryHistory.js) knows a step by `history.state.id`, and on a popstate resets the whole navigation
// when the address differs from the one it remembers for that id. So both steps carry the one id, and a move between
// them is handled here and kept from the router. On native nothing is added, and `close` and `leave` act at once.
export function useAddressStep(options: StepOptions) {
  const latest = useRef(options);
  latest.current = options;
  const ownId = useRef<string | undefined>(undefined);
  const added = useRef(false);
  const leaving = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    // After a reload both steps are still there. When the router has only just come here, the address is still the last screen's.
    if (window.location.pathname === latest.current.path) ownId.current = window.history.state?.id;
    const onPopState = (event: PopStateEvent) => {
      const { path, active, keys, onStep } = latest.current;
      if (!active || !ownId.current || window.history.state?.id !== ownId.current || window.location.pathname !== path) return;
      event.stopImmediatePropagation();
      const params = Object.fromEntries(new URLSearchParams(window.location.search));
      const named = keys.some(key => params[key]);
      added.current = named;
      if (!leaving.current) return onStep(named ? params : null);
      leaving.current();
      leaving.current = null;
    };
    // Capture runs before the router's own listener, which was added first.
    window.addEventListener('popstate', onPopState, true);
    return () => window.removeEventListener('popstate', onPopState, true);
  }, []);
  return {
    // Call just before a record is written into the address: opening from the closed list adds the step.
    open: () => {
      if (Platform.OS !== 'web' || latest.current.open || added.current || !window.history.state?.id) return;
      ownId.current = window.history.state.id;
      window.history.pushState(window.history.state, '', window.location.href);
      added.current = true;
    },
    close: () => {
      if (!added.current) return;
      added.current = false;
      // The router writes the cleared address after this press; a write while the browser is going back could cancel it.
      setTimeout(() => window.history.back(), 0);
    },
    // Runs `go`, which leaves the screen, once the added step is taken back.
    leave: (go: () => void) => {
      if (!added.current) return go();
      added.current = false;
      leaving.current = go;
      window.history.back();
    },
  };
}
