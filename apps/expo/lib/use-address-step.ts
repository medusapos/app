import { useEffect, useRef } from 'react';
import { Platform } from 'react-native';

type StepOptions = {
  path: string; // The screen's own path, e.g. '/orders'.
  active: boolean; // The router shows this screen now.
  keys: readonly string[]; // The address parameters that name a record.
  open: boolean; // The screen shows a record now.
  onStep: (params: Record<string, string> | null) => void; // The browser moved to the other step; null: it names no record.
};

// The hooks mounted now; each returns true when the step was its own.
const mounted = new Set<(event: PopStateEvent) => boolean>();
// What is open over a record hears a step before the record under it.
const overlays = new Set<(event: PopStateEvent) => boolean>();
type OverlayStep = { id: string; href: string };
const isAt = (step: OverlayStep) => window.history.state?.id === step.id && window.location.href === step.href;
const addStep = () => window.history.pushState(window.history.state, '', window.location.href);
// The step of a closed overlay while it is taken back. The popstate comes after the unmount, so the module swallows it.
let takingBack: OverlayStep | null = null;
function takeBack(step: OverlayStep) {
  takingBack = step;
  // The router writes a new address after the unmount; only then is it known whether the screen has moved on.
  setTimeout(() => {
    if (takingBack !== step) return;
    // An overlay that opened again in the meantime keeps the step.
    if (overlays.size || !isAt(step)) takingBack = null;
    else window.history.back();
    // A navigation can cancel the way back; a later Back must not be swallowed for it.
    setTimeout(() => { if (takingBack === step) takingBack = null; }, 1000);
  }, 0);
}
function takenBack(event: PopStateEvent) {
  const step = takingBack;
  takingBack = null;
  if (!step || !isAt(step)) return false;
  event.stopImmediatePropagation();
  if (overlays.size) addStep();
  return true;
}
// The browser runs popstate listeners in the order they were added, capture or not. The router adds its own in an effect
// at app start, so this one is added when the module loads, which app/_layout.tsx makes happen before that.
if (Platform.OS === 'web' && typeof window !== 'undefined') {
  window.addEventListener('popstate', event => { [takenBack, ...overlays, ...mounted].some(handle => handle(event)); });
}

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
      if (!active || !ownId.current || window.history.state?.id !== ownId.current || window.location.pathname !== path) return false;
      event.stopImmediatePropagation();
      const params = Object.fromEntries(new URLSearchParams(window.location.search));
      const named = keys.some(key => params[key]);
      added.current = named;
      if (leaving.current) {
        leaving.current();
        leaving.current = null;
      } else onStep(named ? params : null);
      return true;
    };
    mounted.add(onPopState);
    return () => { mounted.delete(onPopState); };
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

// On the web, gives something open over a record a step of its own, so Back closes it and shows the record. The step has
// the record's id and address, so the router does not see it. `onBack` returns false to stay open.
export function useOverlayStep(onBack: () => boolean) {
  const latest = useRef(onBack);
  latest.current = onBack;
  useEffect(() => {
    if (Platform.OS !== 'web' || !window.history.state?.id) return;
    const step: OverlayStep = { id: window.history.state.id, href: window.location.href };
    let added = true;
    // While an earlier step is still being taken back, `takenBack` adds this one.
    if (!takingBack) addStep();
    const onPopState = (event: PopStateEvent) => {
      if (!isAt(step)) return false;
      event.stopImmediatePropagation();
      added = !latest.current();
      if (added) addStep();
      return true;
    };
    overlays.add(onPopState);
    return () => {
      overlays.delete(onPopState);
      if (added) takeBack(step);
    };
  }, []);
}
