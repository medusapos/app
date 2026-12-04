import { deriveStuckRecords, matchesPresetFilters, presetFilters, type LogEntry } from '@tallyui/pos';

/** The Health view's presets, including per-record sync outcomes. */
export type LogsPill = 'all' | 'actions' | 'errors' | 'sync';

/** Select kept entries by preset and search text, newest first. */
export function filterLogs(entries: readonly LogEntry[], pill: LogsPill, query: string): LogEntry[] {
  const filters = pill === 'sync' ? null : presetFilters(pill, false);
  const search = query.trim().toLowerCase();
  return entries.filter(entry => (filters ? matchesPresetFilters(entry, filters) : !!entry.syncRecord) &&
    (!search || [entry.message, entry.scope, entry.syncRecord?.code, entry.syncRecord?.reason]
      .some(value => value?.toLowerCase().includes(search)))).reverse();
}

/** Count today's events and errors, and records still stuck across the whole kept log. */
export function logCounts(entries: readonly LogEntry[], now: number) {
  const day = new Date(now).toDateString();
  const today = entries.filter(entry => new Date(entry.timestamp).toDateString() === day);
  return { eventsToday: today.length, errorsToday: today.filter(entry => entry.level === 'error').length,
    stuckRecords: deriveStuckRecords(entries).length };
}

/** Format the local event time, including the date for earlier days. */
export function logTime(timestamp: number, now: number): string {
  const date = new Date(timestamp);
  return date.toDateString() === new Date(now).toDateString()
    ? date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
    : date.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
}

/** Show the record's sync outcome when the entry carries one. */
export function logStatus(entry: LogEntry): string {
  return entry.syncRecord?.outcome ?? '—';
}
