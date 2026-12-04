import { useSyncExternalStore } from 'react';
import type { LogEntry } from '@tallyui/pos';
import { recentLogs, subscribeRecentLogs } from './logging';
import { defaultStorage } from './session';

// Under medusapos. so Clear local data wipes it; one key per store base URL, per device.
export const LOGS_SEEN_PREFIX = 'medusapos.logs-seen.';
const listeners = new Set<() => void>();

export function readLogsSeen(baseUrl: string, storage = defaultStorage()): number {
  try {
    const stamp = Number(storage?.getItem(LOGS_SEEN_PREFIX + baseUrl));
    return Number.isFinite(stamp) ? stamp : 0;
  } catch { return 0; }
}

export function markLogsSeen(baseUrl: string, now = Date.now(), storage = defaultStorage()): void {
  try { storage?.setItem(LOGS_SEEN_PREFIX + baseUrl, String(now)); } catch {}
  for (const listener of [...listeners]) {
    try { listener(); } catch {}
  }
}

export function subscribeLogsSeen(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function newErrorCount(entries: readonly LogEntry[], seenAt: number): number {
  return entries.filter(({ level, timestamp }) => level === 'error' && timestamp > seenAt).length;
}

export function errorCountBadge(count: number): number | string {
  return count > 99 ? '99+' : count;
}

function subscribeCount(listener: () => void) {
  const offLogs = subscribeRecentLogs(listener);
  const offSeen = subscribeLogsSeen(listener);
  return () => { offLogs(); offSeen(); };
}

export function useNewErrorCount(baseUrl: string | null): number {
  const count = () => baseUrl === null ? 0 : newErrorCount(recentLogs(), readLogsSeen(baseUrl));
  return useSyncExternalStore(subscribeCount, count, count);
}
