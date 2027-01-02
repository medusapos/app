import type { Correction } from '@tallyui/core';
import { toCorrections } from './closure-reads';
import { readFetch } from './limited-fetch';
import { authHeaders } from './pos-connector';
import { NO_POS_ACCESS_MESSAGE, type Session } from './session';

// Page size for Reports' earlier closures.
export const CLOSURE_HISTORY_PAGE = 20;
export type ClosureHistoryEntry = {
  correctionsCount?: number;
  corrections?: Correction[];
  closureId: string; number: number; businessDay?: string; openedAt: string; closedAt: string; periodSalesTotalMinor: number;
  registerId?: string; closedBy?: string; counted?: Record<string, number>; tillExpected?: Record<string, number>;
  expected?: Record<string, number>; variance?: Record<string, number>;
  openingFloatMinor?: number; unsyncedCount?: number; countNote?: string;
};
export class ClosureHistoryError extends Error {
  constructor(readonly code: 'unauthorized' | 'forbidden' | 'failed', message: string) { super(message); }
}

export function dayBefore(day: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

export async function fetchClosureHistory(session: Session, registerId: string, page: { from?: string; to: string; before?: number; cashier?: string },
  fetchImpl = readFetch): Promise<{ closures: ClosureHistoryEntry[]; more: boolean }> {
  const query = new URLSearchParams({ limit: String(CLOSURE_HISTORY_PAGE), to: page.to });
  if (page.from !== undefined) query.set('from', page.from);
  if (page.before !== undefined) query.set('before', String(page.before));
  if (page.cashier !== undefined) query.set('cashier', page.cashier);
  let response: Response;
  try {
    response = await fetchImpl(`${session.baseUrl}/tally/v1/registers/${encodeURIComponent(registerId)}/closures?${query}`,
      { headers: authHeaders(session.token) });
  } catch { throw new ClosureHistoryError('failed', 'Could not load closures'); }
  if (response.status === 401) throw new ClosureHistoryError('unauthorized', 'Please sign in again.');
  if (response.status === 403) throw new ClosureHistoryError('forbidden', NO_POS_ACCESS_MESSAGE);
  if (response.status === 404) {
    const refusal: unknown = await response.json().catch(() => null);
    // The store has not seen this register's first opening yet, so it has no closures.
    if (typeof refusal === 'object' && refusal !== null && 'message' in refusal && refusal.message === 'Unknown register')
      return { closures: [], more: false };
  }
  if (!response.ok) throw new ClosureHistoryError('failed', 'Could not load closures');
  const body: unknown = await response.json().catch(() => null);
  if (typeof body !== 'object' || body === null || !('closures' in body) || !Array.isArray(body.closures)
    || !('more' in body) || typeof body.more !== 'boolean')
    throw new ClosureHistoryError('failed', 'Could not load closures');
  const closures = body.closures.map((row): ClosureHistoryEntry => {
    if (typeof row !== 'object' || row === null || typeof row.closureId !== 'string' || typeof row.number !== 'number'
      || typeof row.periodSalesTotalMinor !== 'number' || typeof row.openedAt !== 'string' || typeof row.closedAt !== 'string')
      throw new ClosureHistoryError('failed', 'Could not load closures');
    const { closureId, number, businessDay, openedAt, closedAt, periodSalesTotalMinor } = row;
    const entry: ClosureHistoryEntry = { closureId, number, ...(businessDay === undefined ? {} : { businessDay }), openedAt, closedAt, periodSalesTotalMinor };
    if (Number.isFinite(row.openingFloatMinor)) entry.openingFloatMinor = row.openingFloatMinor;
    if (Number.isSafeInteger(row.correctionsCount) && row.correctionsCount >= 0) entry.correctionsCount = row.correctionsCount;
    if (Number.isSafeInteger(row.unsyncedCount) && row.unsyncedCount >= 0) entry.unsyncedCount = row.unsyncedCount;
    if (typeof row.countNote === 'string' && row.countNote) entry.countNote = row.countNote;
    for (const key of ['registerId', 'closedBy'] as const) {
      if (typeof row[key] === 'string') entry[key] = row[key];
    }
    for (const key of ['counted', 'tillExpected', 'expected', 'variance'] as const) {
      const value = row[key];
      if (value !== null && typeof value === 'object' && !Array.isArray(value)
        && Object.values(value).every((amount) => typeof amount === 'number' && Number.isFinite(amount))) entry[key] = value;
    }
    if ('corrections' in row) {
      try { entry.corrections = toCorrections(row.corrections); } catch { /* Unreadable: as if the store sent none. */ }
    }
    return entry;
  });
  return { closures, more: body.more };
}
