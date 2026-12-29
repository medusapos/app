import { useEffect, useSyncExternalStore } from 'react';
import { readPluginInfoSummary } from './plugin-contract';
import type { Session } from './session';

export type PluginSummary = Awaited<ReturnType<typeof readPluginInfoSummary>>;
type Store = Pick<Session, 'baseUrl' | 'token'>;

// The Health badge re-reads /info this often while signed in, so a store that stops or starts answering shows within it.
export const PLUGIN_SUMMARY_REFRESH_MS = 5 * 60_000;

// One shared /info answer for the Health badge and Health view: null until the first read for this store answers.
// `answered` is the last read that did answer (its contract isn't null); another store's read starts afresh.
let shared: { baseUrl: string; summary: PluginSummary | null; answered: PluginSummary | null } | null = null;
let generation = 0;
const listeners = new Set<() => void>();
const emit = () => { for (const listener of [...listeners]) listener(); };
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const snapshot = () => shared;

/** Reads /info now and shares the answer; only the latest read is kept. Never rejects. */
export function refreshPluginSummary(store: Store): Promise<PluginSummary> {
  const read = ++generation;
  if (shared?.baseUrl !== store.baseUrl) { shared = { baseUrl: store.baseUrl, summary: null, answered: null }; emit(); }
  return readPluginInfoSummary(store).then((summary) => {
    if (read === generation) {
      shared = { baseUrl: store.baseUrl, summary, answered: summary.contract === null ? shared?.answered ?? null : summary };
      emit();
    }
    return summary;
  });
}

/** The shared answer for this store, or null while it is being read or when signed out. */
export function usePluginSummary(store: Store | null): PluginSummary | null {
  const current = useSyncExternalStore(subscribe, snapshot, snapshot);
  return store && current?.baseUrl === store.baseUrl ? current.summary : null;
}

/** The versions as text for reading only, never for what the till may do: after a failed read the last ones known, marked. */
export type PluginVersions = Record<keyof PluginSummary, string | null>;
export function usePluginVersions(store: Store): PluginVersions {
  const current = useSyncExternalStore(subscribe, snapshot, snapshot);
  const known = current?.baseUrl === store.baseUrl ? current : null;
  const mark = known?.summary?.contract === null ? ' (last known)' : '';
  const text = (value: string | number | null | undefined) => (value == null ? null : `${value}${mark}`);
  return { contract: text(known?.answered?.contract), version: text(known?.answered?.version), medusaVersion: text(known?.answered?.medusaVersion) };
}

/** Reads /info once per store, then every PLUGIN_SUMMARY_REFRESH_MS while `store` is set. */
export function usePluginSummaryRefresh(store: Store | null): void {
  const baseUrl = store?.baseUrl;
  const token = store?.token;
  useEffect(() => {
    if (baseUrl === undefined || token === undefined) return;
    if (shared?.baseUrl !== baseUrl) void refreshPluginSummary({ baseUrl, token });
    const timer = setInterval(() => { void refreshPluginSummary({ baseUrl, token }); }, PLUGIN_SUMMARY_REFRESH_MS);
    return () => clearInterval(timer);
  }, [baseUrl, token]);
}

/** Test only: forgets the shared answer and drops any read in flight. */
export function resetPluginSummary(): void {
  shared = null;
  generation++;
  emit();
}
