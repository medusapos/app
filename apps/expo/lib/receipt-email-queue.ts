import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { ConnectorUnauthorizedError, CustomerServiceError } from '@tallyui/core';
import { RECEIPT_EMAIL_FAILED } from './receipt-email';
import type { SessionStorage } from './session';

export type QueuedReceiptEmail = {
  // saleId is the outbox PosOrder.id of the paid sale, which its store order carries as clientOrderId.
  saleId: string; email: string; queuedAt: number; attempts: number; nextAttemptAt: number;
  status: 'pending' | 'failed'; lastError?: string;
  /** The store's order, for a sale this till's outbox does not hold. */
  orderId?: string;
  /** The id of the press of Send, which every try of this row sends. A row from an older till has none, nor does one whose id is damaged. */
  clientEmailId?: string;
};
export type PaidEmailNotice = { kind: 'sent' | 'queued' | 'failed'; email: string; reason?: string };
export function paidEmailNotice(rows: readonly QueuedReceiptEmail[], saleId: string | undefined,
  sent: { saleId: string; email: string; at: number } | null): PaidEmailNotice | undefined {
  if (saleId === undefined) return undefined;
  let newest: QueuedReceiptEmail | undefined;
  for (const row of rows) {
    if (row.saleId === saleId && (!newest || row.queuedAt >= newest.queuedAt)) newest = row;
  }
  if (sent?.saleId === saleId && (!newest || sent.at >= newest.queuedAt)) return { kind: 'sent', email: sent.email };
  if (!newest) return undefined;
  return newest.status === 'failed' ? { kind: 'failed', email: newest.email, reason: newest.lastError ?? RECEIPT_EMAIL_FAILED }
    : { kind: 'queued', email: newest.email };
}

export const RECEIPT_EMAIL_MAX_ATTEMPTS = 6;
export const RECEIPT_EMAIL_BACKOFF_MS = 30_000;
export const RECEIPT_EMAIL_BACKOFF_MAX_MS = 15 * 60_000;
export const RECEIPT_EMAIL_QUEUE_LIMIT = 50;
export const receiptEmailQueueKey = (baseUrl: string) => `medusapos.receipt-email-queue.${baseUrl}`;

export function loadReceiptEmailQueue(storage: SessionStorage | null, baseUrl: string): QueuedReceiptEmail[] {
  try {
    const rows: unknown = JSON.parse(storage?.getItem(receiptEmailQueueKey(baseUrl)) ?? '[]');
    return Array.isArray(rows) ? rows.filter((row) => row && typeof row.saleId === 'string' && row.saleId.length > 0
      && typeof row.email === 'string' && row.email.length > 0 && row.email === row.email.trim()
      && Number.isFinite(row.queuedAt) && row.queuedAt >= 0 && Number.isFinite(row.nextAttemptAt) && row.nextAttemptAt >= 0
      && Number.isSafeInteger(row.attempts) && row.attempts >= 0 && (row.status === 'pending' || row.status === 'failed')
      && (row.lastError === undefined || typeof row.lastError === 'string')
      && (row.orderId === undefined || (typeof row.orderId === 'string' && row.orderId.length > 0)))
      .map(({ clientEmailId: id, ...row }) => typeof id === 'string' && id.length > 0 && id.length <= 64 ? { ...row, clientEmailId: id } : row) : [];
  } catch { return []; }
}

const versions = new Map<string, number>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function write(storage: SessionStorage | null, baseUrl: string, rows: QueuedReceiptEmail[]) {
  try { storage?.setItem(receiptEmailQueueKey(baseUrl), JSON.stringify(rows)); } catch { /* Storage may be unavailable. */ }
  versions.set(baseUrl, (versions.get(baseUrl) ?? 0) + 1);
  listeners.forEach((listener) => listener());
}
export function useReceiptEmailQueue(storage: SessionStorage | null, baseUrl: string): QueuedReceiptEmail[] {
  const snapshot = () => versions.get(baseUrl) ?? 0;
  const version = useSyncExternalStore(subscribe, snapshot, snapshot);
  return useMemo(() => loadReceiptEmailQueue(storage, baseUrl), [storage, baseUrl, version]);
}

export function enqueueReceiptEmail(storage: SessionStorage | null, baseUrl: string, saleId: string, email: string,
  now: number, attempted = false, orderId?: string, clientEmailId?: string): QueuedReceiptEmail[] {
  const rows = loadReceiptEmailQueue(storage, baseUrl);
  email = email.trim();
  const waiting = rows.find(row => row.status === 'pending' && row.saleId === saleId && row.email === email);
  if (!waiting) {
    rows.push({ saleId, email, queuedAt: now, status: 'pending', attempts: attempted ? 1 : 0,
      nextAttemptAt: attempted ? now + RECEIPT_EMAIL_BACKOFF_MS : 0, ...(orderId && { orderId }), ...(clientEmailId && { clientEmailId }) });
  } else if (orderId) waiting.orderId = orderId; // The outbox may have dropped the sale since the email was queued.
  const excess = Math.max(0, rows.length - RECEIPT_EMAIL_QUEUE_LIMIT);
  const oldest = rows.filter(row => row.status === 'failed').sort((first, second) => first.queuedAt - second.queuedAt);
  const drop = new Set(oldest.slice(0, excess));
  const kept = rows.filter(row => !drop.has(row));
  write(storage, baseUrl, kept);
  return kept;
}

export function receiptEmailQueued(storage: SessionStorage | null, baseUrl: string, saleId: string, email: string): boolean {
  // Read back the queue because browser storage can be full or blocked.
  email = email.trim();
  return loadReceiptEmailQueue(storage, baseUrl).some(row => row.status === 'pending' && row.saleId === saleId && row.email === email);
}

const inFlight = new Set<string>();
const rowKey = (baseUrl: string, row: QueuedReceiptEmail) => JSON.stringify([baseUrl, row.saleId, row.email, row.queuedAt]);

export function retryQueuedReceiptEmail(storage: SessionStorage | null, baseUrl: string, row: QueuedReceiptEmail): boolean {
  const rows = loadReceiptEmailQueue(storage, baseUrl);
  const key = rowKey(baseUrl, row);
  const stored = rows.find(candidate => rowKey(baseUrl, candidate) === key);
  if (stored?.status !== 'failed') return false;
  Object.assign(stored, { status: 'pending', attempts: 0, nextAttemptAt: 0 });
  delete stored.lastError;
  write(storage, baseUrl, rows);
  return true;
}

export function removeQueuedReceiptEmail(storage: SessionStorage | null, baseUrl: string, row: QueuedReceiptEmail): 'removed' | 'in-flight' | 'missing' {
  const key = rowKey(baseUrl, row);
  if (inFlight.has(key)) return 'in-flight';
  const rows = loadReceiptEmailQueue(storage, baseUrl);
  const kept = rows.filter(candidate => rowKey(baseUrl, candidate) !== key);
  if (kept.length === rows.length) return 'missing';
  write(storage, baseUrl, kept);
  return 'removed';
}

export function retryableReceiptEmailError(error: unknown): 'retry' | 'unauthorized' | 'surface' {
  if (error instanceof ConnectorUnauthorizedError && error.code === 'unauthorized') return 'unauthorized';
  if (error instanceof Error && error.name === 'AbortError') return 'retry';
  if (error instanceof CustomerServiceError && (error.code === 'network' || (error.code === 'server'
    && error.status !== undefined && (error.status >= 500 || [408, 423, 425, 429].includes(error.status))))) return 'retry';
  return 'surface';
}

export type DrainArgs = {
  storage: SessionStorage | null; baseUrl: string; now: () => number;
  resolveOrderId: (saleId: string) => Promise<string | undefined>;
  send: (orderId: string, email: string, clientEmailId?: string) => Promise<void>;
  onSent?: (row: QueuedReceiptEmail) => void; onUnauthorized?: () => void;
};
async function drainPass({ storage, baseUrl, now, resolveOrderId, send, onSent, onUnauthorized }: DrainArgs) {
  const read = () => loadReceiptEmailQueue(storage, baseUrl);
  const due = read().filter(row => row.status === 'pending' && row.nextAttemptAt <= now())
    .sort((first, second) => first.queuedAt - second.queuedAt);
  for (const candidate of due) {
    const matches = (row: QueuedReceiptEmail) => row.saleId === candidate.saleId && row.email === candidate.email
      && row.queuedAt === candidate.queuedAt;
    const row = read().find(matches);
    if (row?.status !== 'pending') continue;
    const key = rowKey(baseUrl, row);
    inFlight.add(key);
    try {
      const orderId = row.orderId ?? await resolveOrderId(row.saleId);
      if (orderId === undefined) continue;
      try {
        await send(orderId, row.email, row.clientEmailId);
      } catch (error) {
        const kind = retryableReceiptEmailError(error);
        if (kind === 'unauthorized') { onUnauthorized?.(); return 'deferred'; }
        const attempts = row.attempts + 1;
        const message = error instanceof CustomerServiceError ? error.message : RECEIPT_EMAIL_FAILED;
        const failed = kind === 'surface' || attempts >= RECEIPT_EMAIL_MAX_ATTEMPTS;
        const patch = failed ? { status: 'failed' as const, attempts,
          lastError: kind === 'retry' ? `${message} (gave up after ${attempts} tries)` : message }
          : { attempts, nextAttemptAt: now() + Math.min(RECEIPT_EMAIL_BACKOFF_MS * 2 ** (attempts - 1), RECEIPT_EMAIL_BACKOFF_MAX_MS) };
        write(storage, baseUrl, read().map(current => matches(current) ? { ...current, ...patch } : current));
        if (kind === 'retry') return 'deferred';
        continue;
      }
    } finally { inFlight.delete(key); }
    write(storage, baseUrl, read().filter(current => !matches(current)));
    onSent?.(row);
  }
  return 'complete';
}

const drains = new Map<string, { running: Promise<void>; next?: DrainArgs }>();
export function drainReceiptEmailQueue(args: DrainArgs): Promise<void> {
  const active = drains.get(args.baseUrl);
  if (active) { active.next = args; return active.running; }
  const pass: { running: Promise<void>; next?: DrainArgs } = { running: Promise.resolve().then(async () => {
    try {
      let current = args;
      while (await drainPass(current) === 'complete' && pass.next) {
        current = pass.next;
        pass.next = undefined;
      }
    } finally { drains.delete(args.baseUrl); }
  }) };
  drains.set(args.baseUrl, pass);
  return pass.running;
}

const sentListeners = new Set<(baseUrl: string, row: QueuedReceiptEmail) => void>();
export function useReceiptEmailSent(baseUrl: string, onSent: DrainArgs['onSent']) {
  useEffect(() => {
    const listener = (store: string, row: QueuedReceiptEmail) => { if (store === baseUrl) onSent?.(row); };
    sentListeners.add(listener);
    return () => { sentListeners.delete(listener); };
  }, [baseUrl, onSent]);
}

const timers = new Map<string, { timer: ReturnType<typeof setInterval>; callers: Set<() => void> }>();
export function useReceiptEmailQueueDrain(enabled: boolean, resolvedCount: number, pending: boolean, args: DrainArgs): () => void {
  const { baseUrl } = args;
  const latest = useRef(args);
  latest.current = args;
  useReceiptEmailSent(baseUrl, args.onSent);
  const drain = useCallback(() => {
    if (enabled) void drainReceiptEmailQueue({ ...latest.current, onSent: row => sentListeners.forEach(notify => notify(baseUrl, row)) });
  }, [enabled, baseUrl]);
  useEffect(() => { drain(); }, [drain, resolvedCount]);
  useEffect(() => {
    if (!enabled || !pending) return;
    let active = timers.get(baseUrl);
    if (!active) {
      const callers = new Set<() => void>();
      active = { callers, timer: setInterval(() => callers.values().next().value?.(), 60_000) };
      timers.set(baseUrl, active);
    }
    active.callers.add(drain);
    return () => {
      active.callers.delete(drain);
      if (!active.callers.size) { clearInterval(active.timer); timers.delete(baseUrl); }
    };
  }, [enabled, pending, drain, baseUrl]);
  return drain;
}
