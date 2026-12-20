import { useSyncExternalStore } from 'react';
import { recentLogs, subscribeRecentLogs, type KeptLogEntry } from './logging';
import { defaultStorage, type Session } from './session';

// Under medusapos. so Clear local data wipes it; one key per store and cashier, per device, as v2's count is.
export const LOGS_SEEN_PREFIX = 'medusapos.logs-seen.';
const listeners = new Set<() => void>();
export type LogsSeenScope = Pick<Session, 'baseUrl' | 'email'>;
const seenKey = ({ baseUrl, email }: LogsSeenScope) => LOGS_SEEN_PREFIX + baseUrl + '|' + email;

export function readLogsSeen(scope: LogsSeenScope, storage = defaultStorage()): number {
  try {
    const stamp = Number(storage?.getItem(seenKey(scope)) ?? storage?.getItem(LOGS_SEEN_PREFIX + scope.baseUrl));
    return Number.isFinite(stamp) ? stamp : 0;
  } catch { return 0; }
}

export function markLogsSeen(scope: LogsSeenScope, now = Date.now(), storage = defaultStorage()): void {
  try { storage?.setItem(seenKey(scope), String(now)); } catch {}
  for (const listener of [...listeners]) {
    try { listener(); } catch {}
  }
}

export function subscribeLogsSeen(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function newErrorCount(entries: readonly KeptLogEntry[], seenAt: number): number {
  return entries.filter(({ level, timestamp, lastSeen }) => level === 'error' && (lastSeen ?? timestamp) > seenAt).length;
}

export function errorCountBadge(count: number): number | string {
  return count > 99 ? '99+' : count;
}

function subscribeCount(listener: () => void) {
  const offLogs = subscribeRecentLogs(listener);
  const offSeen = subscribeLogsSeen(listener);
  return () => { offLogs(); offSeen(); };
}

export function useNewErrorCount(scope: LogsSeenScope | null): number {
  const count = () => scope === null ? 0 : newErrorCount(recentLogs(), readLogsSeen(scope));
  return useSyncExternalStore(subscribeCount, count, count);
}
