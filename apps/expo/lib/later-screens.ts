import { useSyncExternalStore } from 'react';

export type LaterScreens = typeof import('../components/later-screens');
export type LaterScreensState =
  | { status: 'loading' }
  | { status: 'failed' }
  | { status: 'ready'; screens: LaterScreens };

const browser = () => typeof window !== 'undefined' && typeof window.addEventListener === 'function' ? window : undefined;

/** Loads the later chunk once, and again after a failure: on the next start() or when the browser is back online. */
export function createLaterScreens(load: () => Promise<LaterScreens>) {
  let state: LaterScreensState = { status: 'loading' };
  let started = false;
  const listeners = new Set<() => void>();
  function set(next: LaterScreensState): void {
    state = next;
    for (const listener of listeners) listener();
  }
  function start(): void {
    if (started) return;
    started = true;
    browser()?.removeEventListener('online', start);
    if (state.status === 'failed') set({ status: 'loading' });
    load().then(
      (screens) => set({ status: 'ready', screens }),
      (error: unknown) => {
        console.warn("The till's code did not load", error);
        started = false;
        browser()?.addEventListener('online', start);
        set({ status: 'failed' });
      },
    );
  }
  return {
    start,
    current: () => state,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

// The app's one import() of screens; components/later-screens.ts says why there is only one.
const laterScreens = createLaterScreens(() => import('../components/later-screens'));

/** Starts the load unless it is loading or ready. */
export function startLaterScreens(): void {
  laterScreens.start();
}

export function useLaterScreens(): LaterScreensState {
  return useSyncExternalStore(laterScreens.subscribe, laterScreens.current, laterScreens.current);
}
