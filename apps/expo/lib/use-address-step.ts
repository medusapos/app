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
type OverlayStep = { id: string; href: string };
// What is open over a record hears a step before the record under it.
const overlays = new Map<OverlayStep, (event: PopStateEvent) => boolean>();
// The overlays whose step is in the history now, on top of the record's own.
const stacked = new Set<OverlayStep>();
// An order and its receipt differ only in `view`, which the router may write before or after the step is added.
const withoutView = (href: string) => { const url = new URL(href); url.searchParams.delete('view'); return url.href; };
const isAt = (step: OverlayStep) => window.history.state?.id === step.id && withoutView(window.location.href) === withoutView(step.href);
const addStep = (step: OverlayStep) => {
  window.history.pushState(window.history.state, '', window.location.href);
  stacked.add(step);
};
const goBack = (steps: number) => { if (steps === 1) window.history.back(); else window.history.go(-steps); };
// The step of a closed overlay while it is taken back. The popstate comes after the unmount, so the module swallows it.
let takingBack: OverlayStep | null = null;
function takeBack(step: OverlayStep) {
  takingBack = step;
  // The router writes a new address after the unmount; only then is it known whether the screen has moved on.
  setTimeout(() => {
    if (takingBack !== step) return;
    stacked.delete(step);
    if (!isAt(step)) takingBack = null;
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
  // The step below has the receipt's address when the router wrote it before the overlay's step was added.
  if (new URLSearchParams(window.location.search).has('view')) window.history.replaceState(window.history.state, '', withoutView(window.location.href));
  for (const open of overlays.keys()) if (!stacked.has(open)) addStep(open);
  return true;
}
// The overlay steps on top of a record that is closing: the record takes them back with its own, so no overlay does.
function releaseOverlays() {
  const steps = stacked.size;
  if (takingBack && stacked.has(takingBack)) takingBack = null;
  stacked.clear();
  return steps;
}
// The browser runs popstate listeners in the order they were added, capture or not. The router adds its own in an effect
// at app start, so this one is added when the module loads, which app/_layout.tsx makes happen before that.
if (Platform.OS === 'web' && typeof window !== 'undefined') {
  window.addEventListener('popstate', event => {
    // A step nobody here knows is another screen's: no overlay's step is on top there.
    if (![takenBack, ...overlays.values(), ...mounted].some(handle => handle(event))) stacked.clear();
  });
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
      // The browser may have jumped over an overlay's step.
      releaseOverlays();
      const params = Object.fromEntries(new URLSearchParams(window.location.search));
      const named = keys.some(key => params[key]);
      added.current = named && !leaving.current;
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
      const own = added.current, steps = releaseOverlays() + (own ? 1 : 0);
      if (!steps) return;
      added.current = false;
      // The router writes the cleared address after this press; a write while the browser is going back could cancel it.
      setTimeout(() => {
        // A record a link opened has no step of its own: below the overlay's is its address, which must not open it again.
        if (!own) leaving.current = () => window.history.replaceState(window.history.state, '', latest.current.path);
        goBack(steps);
      }, 0);
    },
    // Runs `go`, which leaves the screen, once the added step and any overlay's on top of it are taken back.
    leave: (go: () => void) => {
      const steps = releaseOverlays() + (added.current ? 1 : 0);
      if (!steps) return go();
      added.current = false;
      leaving.current = go;
      goBack(steps);
    },
  };
}

// On the web, gives something open over a record a step of its own, so Back closes it and shows the record. The step has
// the record's id and address, so the router does not see it. `onBack` returns false to stay open. A record that closes
// under it takes this step back too.
export function useOverlayStep(onBack: () => boolean) {
  const latest = useRef(onBack);
  latest.current = onBack;
  useEffect(() => {
    if (Platform.OS !== 'web' || !window.history.state?.id) return;
    const step: OverlayStep = { id: window.history.state.id, href: window.location.href };
    if (takingBack && stacked.delete(takingBack)) {
      // The step of an overlay that closed just now was not taken back yet: this one keeps it.
      takingBack = null;
      stacked.add(step);
    } else if (!takingBack) addStep(step); // While an earlier step is on its way back, `takenBack` adds this one.
    const onPopState = (event: PopStateEvent) => {
      if (!stacked.has(step) || !isAt(step)) return false; // Not stacked: the record is taking its step back.
      event.stopImmediatePropagation();
      stacked.delete(step);
      if (!latest.current()) addStep(step);
      return true;
    };
    overlays.set(step, onPopState);
    return () => {
      overlays.delete(step);
      if (stacked.has(step)) takeBack(step);
    };
  }, []);
}
