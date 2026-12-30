import { deriveStuckRecords, hasActor, matchesPresetFilters, presetFilters, type LogEntry } from '@tallyui/pos';
import type { KeptLogEntry } from './logging';
import { matchesWords } from './search-words';

/** The Health view's presets, including per-record sync outcomes. */
export type LogsPill = 'all' | 'actions' | 'errors' | 'sync';

export type LogKind = 'error' | 'warn' | 'action' | 'debug' | 'sync' | 'info';

export function logKind(entry: LogEntry): LogKind {
  if (entry.level === 'error' || entry.level === 'warn') return entry.level;
  if (hasActor(entry)) return 'action';
  if (entry.level === 'debug') return 'debug';
  return entry.syncRecord ? 'sync' : 'info';
}

/** Select kept entries by preset, level and search text, newest first. */
export function filterLogs(entries: readonly LogEntry[], pill: LogsPill, query: string, level: LogKind | null = null): LogEntry[] {
  const filters = pill === 'sync' ? null : presetFilters(pill, false);
  return entries.filter(entry => (filters ? matchesPresetFilters(entry, filters) : !!entry.syncRecord) &&
    (level === null || logKind(entry) === level) &&
    matchesWords(query, [entry.message, entry.scope, entry.syncRecord?.code, entry.syncRecord?.reason])).reverse();
}

/** Count today's events and errors, and records still stuck across the whole kept log. */
export function logCounts(entries: readonly KeptLogEntry[], now: number) {
  const day = new Date(now).toDateString();
  const today = entries.filter(entry => new Date(entry.timestamp).toDateString() === day);
  const errorsToday = entries.filter(entry => entry.level === 'error' &&
    new Date(entry.lastSeen ?? entry.timestamp).toDateString() === day).length;
  return { eventsToday: today.length, errorsToday, stuckRecords: deriveStuckRecords(entries).length };
}

/** Format the local event time, including the date for earlier days. */
export function logTime(timestamp: number, now: number): string {
  const date = new Date(timestamp);
  return date.toDateString() === new Date(now).toDateString()
    ? date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
    : date.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
}

/** Show the store's code for unsuccessful syncs when available. */
export function logStatus(entry: LogEntry): string {
  const record = entry.syncRecord;
  if (!record) return '—';
  return record.outcome === 'ok' ? '✓ ok' : record.code || record.outcome;
}

export type DebugInfoInput = {
  generatedAt: string;
  appVersion: string;
  platform: string;
  medusaVersion: string | null;
  pluginVersion: string | null;
  pluginContract: number | string | null;
  online: boolean;
  storeAnswering: boolean;
  lastStoreCheck: Date | null;
  eventsToday: number; errorsToday: number; stuckRecords: number; waiting: number;
  lines: readonly string[];
};

// Shared support threads must not expose credentials from logged request URLs.
const urlUserinfo = /([a-z][a-z\d+.-]*:\/\/)[^\s"/@]*@/gi;
// Shared support threads must not expose the actor's email from log data.
const emailAddress = /[^\s"@/,]+@[\p{L}\p{M}\p{N}-]+(?:\.[\p{L}\p{M}\p{N}-]+)+/gu;

/** Like v2's buildDebugInfo, formats a support report; the input carries no session. */
export function debugInfo(input: DebugInfoInput): string {
  const lines = input.lines.map(line => line.replace(urlUserinfo, '$1').replace(emailAddress, '[email]'));
  return [
    `MedusaPOS debug info — ${input.generatedAt}`,
    `App version: ${input.appVersion}`,
    `Platform: ${input.platform}`,
    `Medusa: ${input.medusaVersion ?? 'unknown'}`,
    `Plugin: ${input.pluginVersion ?? 'unknown'}`,
    `Plugin contract: ${input.pluginContract ?? 'unknown'}`,
    `Connectivity: ${!input.online ? 'offline' : input.storeAnswering ? 'online' : 'online, store not answering'}`,
    `Last store check: ${input.lastStoreCheck?.toISOString() ?? 'none yet'}`,
    `Events today: ${input.eventsToday}`,
    `Errors today: ${input.errorsToday}`,
    `Stuck records: ${input.stuckRecords}`,
    `Changes waiting to send: ${input.waiting}`,
    '', `Logs (${lines.length}):`, ...(lines.length ? lines : ['  none']),
  ].join('\n');
}
