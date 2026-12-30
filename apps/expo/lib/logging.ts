import {
  createLogger, mintUuid, outboxLogger, posOrdersLogger, registerCommandsLogger, registerFactsLogger, registerSessionsLogger, saleLogger, taxLogger,
  posRefundsLogger, printerProfilesLogger,
  type LogEntry, type LogSink,
} from '@tallyui/pos';
import { defaultStorage } from './session';

/** A part of the screen that threw while it drew (`components/crash-boundary.tsx`). */
export const screenLogger = createLogger('screen');

/**
 * The money path's log sinks (TallyUI ce184e6): `saleLogger` logs a save that failed for an abandoned attempt,
 * `outboxLogger` a retried order stored under another commandId (warn) and a content mismatch (error),
 * `posOrdersLogger` a migration status or record read or write that TallyUI #155 dropped rather than let reach
 * closed storage. Without a sink those go nowhere. The console sink writes them to the console; the recent sink keeps
 * them for Settings › Health and keeps them across reloads (web only). A later remote-logging job can add another sink next to them (`addSink`, keyed by id)
 * without touching these.
 */
export const CONSOLE_SINK_ID = 'medusapos-console';
export const RECENT_SINK_ID = 'medusapos-recent';
// Settings › Health caps warnings and errors together at 200 entries.
export const RECENT_LOG_LIMIT = 200;
// Info entries have their own cap so they never push a warning or an error out.
export const RECENT_INFO_LIMIT = 200;
export const REPEAT_WINDOW_MS = 60_000; // WCPOS v2's repeat window.
export type KeptLogEntry = LogEntry & { count?: number; lastSeen?: number };
// The data part of a log line is cut here, so one large payload cannot swamp a support message.
const DATA_TEXT_LIMIT = 1000;
// The kept log: one device-wide key under `medusapos.`, so Settings › General › Clear All Local Data wipes it.
export const RECENT_LOGS_KEY = 'medusapos.logs';

/** Warn to `console.warn` and error to `console.error`, with the scope, message and data. Never throws. */
export function consoleLogSink(): LogSink {
  return {
    id: CONSOLE_SINK_ID,
    levels: ['warn', 'error'],
    write(entry: LogEntry) {
      // TallyUI's logger calls its sinks unguarded, from inside complete() and record(): a sink that
      // threw there would fail the sale it is logging about.
      try {
        const write = entry.level === 'error' ? console.error : console.warn;
        write(`[${entry.scope}] ${entry.message}`, entry.data ?? {});
      } catch {
        // Logging must never break a sale.
      }
    },
  };
}

const recent: KeptLogEntry[] = [];
const listeners = new Set<() => void>();

// A stored entry's data stays as it is up to 1000 characters of JSON, so the kept log stays small.
function storedData(data: LogEntry['data']): LogEntry['data'] {
  if (data === undefined) return undefined;
  let text: string;
  try {
    text = JSON.stringify(data);
  } catch {
    return { truncated: '[unserialisable data]' };
  }
  return text.length <= DATA_TEXT_LIMIT ? data : { truncated: text.slice(0, DATA_TEXT_LIMIT) };
}

function isStoredEntry(value: unknown): value is LogEntry {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.timestamp === 'number' && (entry.level === 'info' || entry.level === 'warn' || entry.level === 'error')
    && (entry.count === undefined || Number.isFinite(entry.count))
    && (entry.lastSeen === undefined || Number.isFinite(entry.lastSeen))
    && typeof entry.scope === 'string' && typeof entry.message === 'string';
}

// The kept entries, oldest first; a missing, malformed or wrongly-shaped value is an empty log. Never throws.
function readKeptLogs(): LogEntry[] {
  try {
    const parsed: unknown = JSON.parse(defaultStorage()?.getItem(RECENT_LOGS_KEY) ?? '[]');
    if (!Array.isArray(parsed)) return [];
    let infoCount = 0, warnErrorCount = 0;
    return parsed.filter(isStoredEntry).reverse().filter(({ level }) =>
      level === 'info' ? ++infoCount <= RECENT_INFO_LIMIT : ++warnErrorCount <= RECENT_LOG_LIMIT).reverse();
  } catch {
    return [];
  }
}

// Never throws: a full or refused storage leaves the log in memory only.
function writeKeptLogs(): void {
  try {
    defaultStorage()?.setItem(RECENT_LOGS_KEY, JSON.stringify(recent.map((entry) => ({ ...entry, data: storedData(entry.data) }))));
  } catch {
    // The sink runs inside the sale save; storage must never break it.
  }
}

/** Keeps the newest warnings/errors and info under separate caps, in memory and on the web in `medusapos.logs`. Never throws. */
export function recentLogSink(): LogSink {
  return {
    id: RECENT_SINK_ID,
    levels: ['info', 'warn', 'error'],
    write(entry: LogEntry) {
      // Called unguarded inside the sale save, as above: nothing here may throw out.
      try {
        let folded = false;
        const record = entry.syncRecord;
        for (let i = recent.length - 1; i >= 0; i--) {
          const kept = recent[i]!;
          const elapsed = entry.timestamp - (kept.lastSeen ?? kept.timestamp);
          if (elapsed >= 0 && elapsed <= REPEAT_WINDOW_MS && kept.level === entry.level
            && kept.scope === entry.scope && kept.message === entry.message) {
            try {
              const [a, b] = [kept, entry].map(({ data, syncRecord, actor }) =>
                JSON.stringify({ data: data === undefined ? undefined : JSON.parse(JSON.stringify(data)), syncRecord, actor },
                  (_, value) => value && typeof value === 'object' && !Array.isArray(value)
                    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value));
              folded = a === b;
              if (folded) recent[i] = { ...kept, count: (kept.count ?? 1) + 1, lastSeen: entry.timestamp };
            } catch { /* Unserialisable data never folds. */ }
          }
          if (folded || (record && kept.syncRecord?.collection === record.collection && kept.syncRecord.recordId === record.recordId)) break;
        }
        if (!folded) recent.push(entry);
        const isInfo = entry.level === 'info';
        const limit = isInfo ? RECENT_INFO_LIMIT : RECENT_LOG_LIMIT;
        const sameClass = (kept: LogEntry) => (kept.level === 'info') === isInfo;
        if (!folded && recent.length > limit && recent.filter(sameClass).length > limit) recent.splice(recent.findIndex(sameClass), 1);
      } catch {
        return;
      }
      writeKeptLogs();
      for (const listener of [...listeners]) {
        try { listener(); } catch { /* one listener's failure stops neither the sink nor the others */ }
      }
    },
  };
}

/** The kept info, warnings and errors, oldest first; a copy. */
export function recentLogs(): readonly KeptLogEntry[] {
  return recent.slice();
}

/** Calls `listener` after each new kept entry; the return unsubscribes. */
export function subscribeRecentLogs(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Test only: forgets the kept entries, in memory and stored. */
export function clearRecentLogs(): void {
  recent.length = 0;
  try { defaultStorage()?.removeItem(RECENT_LOGS_KEY); } catch { /* nothing kept */ }
}

/** `<ISO time> <LEVEL> [<scope>] <message>`, plus ` <data as JSON>` (cut to 1000 characters) when `data` has keys,
 * then ` (×<count>, last <ISO time>)` for a repeated event. */
export function formatLogLine(entry: KeptLogEntry): string {
  const head = `${new Date(entry.timestamp).toISOString()} ${entry.level.toUpperCase()} [${entry.scope}] ${entry.message}`;
  // Entries kept by an older version can have a count and no last time.
  const last = entry.lastSeen === undefined ? '' : `, last ${new Date(entry.lastSeen).toISOString()}`;
  const suffix = entry.count && entry.count > 1 ? ` (×${entry.count}${last})` : '';
  if (!entry.data || Object.keys(entry.data).length === 0) return head + suffix;
  let text: string;
  try {
    text = JSON.stringify(entry.data);
  } catch {
    text = '[unserialisable data]';
  }
  return `${head} ${text.slice(0, DATA_TEXT_LIMIT)}${suffix}`;
}

/** Restores the kept entries, then adds the console sink to `saleLogger`, `outboxLogger`, `posOrdersLogger` and `screenLogger`,
 * and the recent sink to those and every other TallyUI logger. Called once at app start (`app/_layout.tsx`); a repeat replaces them. */
export function installLogSinks(): void {
  recent.splice(0, recent.length, ...readKeptLogs());
  saleLogger.addSink(consoleLogSink());
  outboxLogger.addSink(consoleLogSink());
  posOrdersLogger.addSink(consoleLogSink());
  screenLogger.addSink(consoleLogSink());
  registerFactsLogger.addSink({
    id: 'medusapos-releases', levels: ['warn'],
    write(entry) {
      const context = entry.data?.context;
      if (!context || typeof context !== 'object' || !('type' in context)
        || (context.type !== 'register.refund-released' && context.type !== 'register.payment-released')) return;
      const storage = defaultStorage();
      if (!storage) throw new Error('No storage for the release record.');
      // Outside the medusapos. prefix so Clear All Local Data keeps each release.
      storage.setItem(`medusapos-release.${mintUuid()}`, JSON.stringify(entry));
    },
  });
  for (const logger of [saleLogger, outboxLogger, posOrdersLogger, registerCommandsLogger, registerFactsLogger,
    registerSessionsLogger, taxLogger, printerProfilesLogger, posRefundsLogger, screenLogger]) logger.addSink(recentLogSink());
}
