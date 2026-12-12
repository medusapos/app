import { useSyncExternalStore } from 'react';
import type { RefusedRegisterRow } from './refused-register-updates';
import { defaultStorage } from './session';

export type SetAsideScope = { baseUrl: string; registerId: string };
const key = ({ baseUrl, registerId }: SetAsideScope) => `medusapos.register-set-aside.${baseUrl}|${registerId}`;
const listeners = new Set<() => void>();

function parseIds(raw: string | null): Set<string> {
  try {
    const ids: unknown = JSON.parse(raw ?? '[]');
    if (Array.isArray(ids) && ids.every((id) => typeof id === 'string')) return new Set(ids);
  } catch {}
  return new Set();
}

function snapshot(scope?: SetAsideScope, storage = defaultStorage()) {
  try { return scope ? storage?.getItem(key(scope)) ?? null : null; } catch { return null; }
}

export const readSetAside = (scope: SetAsideScope, storage = defaultStorage()) => parseIds(snapshot(scope, storage));

export function setAside(scope: SetAsideScope, ids: string[], storage = defaultStorage()) {
  try {
    const stored = parseIds(storage?.getItem(key(scope)) ?? null);
    for (const id of ids) stored.add(id);
    storage?.setItem(key(scope), JSON.stringify([...stored]));
  } catch { return; }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useSetAside(scope?: SetAsideScope) {
  const read = () => snapshot(scope);
  return parseIds(useSyncExternalStore(subscribe, read, read));
}

export const shownRegisterRows = (rows: RefusedRegisterRow[], ids: ReadonlySet<string>) =>
  rows.filter((row) => row.requeueable || !ids.has(row.commandId));
