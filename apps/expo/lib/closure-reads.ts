import { ConnectorUnauthorizedError, countNoteOf, type ClosureReads, type Correction, type StoreClosure, type TallyConnector } from '@tallyui/core';
import { limitFetch } from './limited-fetch';
import { CLOSURE_RECOUNT_PLUGIN_CONTRACT } from './plugin-contract';

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const loadFailed = "Couldn't load this closure.";
const recountFailed = "Couldn't record the recount.";

/** The corrections of a closure answer, or of a history row. Throws when the store's list can't be read. */
export function toCorrections(value: unknown): Correction[] {
  if (!Array.isArray(value)) throw new Error(loadFailed);
  return value.map((entry) => {
    if (!record(entry) || typeof entry.type !== 'string'
      || !['late_sale', 'late_refund', 'late_movement', 'recount'].includes(entry.type)) throw new Error(loadFailed);
    const { id, type, createdAt, actor, approver = null, reason, figures } = entry;
    if (!Number.isFinite(id) || typeof createdAt !== 'string'
      || !record(actor) || typeof actor.id !== 'string' || typeof actor.name !== 'string'
      || (approver !== null && (!record(approver) || typeof approver.id !== 'string' || typeof approver.name !== 'string'))
      || typeof reason !== 'string' || !record(figures)) throw new Error(loadFailed);
    return { id, type, created_at: createdAt, actor, approver, reason, figures } as Correction;
  });
}

export function toStoreClosure(detail: unknown): StoreClosure {
  if (!record(detail) || typeof detail.closureId !== 'string' || typeof detail.number !== 'number'
    || typeof detail.registerId !== 'string' || typeof detail.sessionId !== 'string'
    || typeof detail.openedAt !== 'string' || typeof detail.closedAt !== 'string') throw new Error(loadFailed);
  const closure: StoreClosure = { id: detail.closureId, number: detail.number, registerId: detail.registerId,
    sessionId: detail.sessionId, openedAt: detail.openedAt, closedAt: detail.closedAt, reason: '', printCount: 0,
    unsyncedCount: detail.unsyncedCount as number };
  if (typeof detail.businessDay === 'string') closure.businessDay = detail.businessDay;
  if (typeof detail.closedBy === 'string') closure.closedBy = { id: detail.closedBy };
  const countNote = countNoteOf(detail.countNote);
  if (typeof countNote === 'string') closure.countNote = countNote;
  for (const key of ['expected', 'tillExpected', 'counted', 'variance'] as const) {
    const value = key === 'expected' && !('expected' in detail) ? detail.tillExpected : detail[key];
    if (record(value) && Object.values(value).every(Number.isFinite)) closure[key] = value as Record<string, number>;
  }
  for (const key of ['periodSalesTotalMinor', 'periodRefundsTotalMinor', 'perpetualSalesTotalMinor',
    'perpetualRefundsTotalMinor', 'unsyncedTotalMinor', 'correctionsCount'] as const) {
    const amount = detail[key];
    if (typeof amount === 'number' && Number.isFinite(amount)) closure[key] = amount;
  }
  if ('corrections' in detail) closure.corrections = toCorrections(detail.corrections);
  return closure;
}

export function createClosureReads(fetchImpl = globalThis.fetch): ClosureReads {
  // For the recount too, though it writes: saving the same values again keeps their correction id, so the store
  // answers with the record it has.
  const readFetch = limitFetch(fetchImpl);
  return {
    async get(context, id) {
      try {
        const response = await readFetch(`${context.baseUrl}/tally/v1/closures/${encodeURIComponent(id)}`,
          { headers: context.headers, signal: context.signal });
        if (response.status === 404) return null;
        if (response.status === 401 || response.status === 403) throw new ConnectorUnauthorizedError(loadFailed, response.status);
        if (response.status !== 200) throw new Error(loadFailed);
        return toStoreClosure((await response.json()).closure);
      } catch (error) {
        if (error instanceof ConnectorUnauthorizedError) throw error;
        throw new Error(loadFailed);
      }
    },
    async recount(context, id, input) {
      const { correctionId, counted, reason, approval, afterRecount } = input as typeof input & { afterRecount?: number };
      try {
        const response = await readFetch(`${context.baseUrl}/tally/v1/closures/${encodeURIComponent(id)}/recount`, {
          method: 'POST', headers: { ...context.headers, 'content-type': 'application/json' }, signal: context.signal,
          body: JSON.stringify({ correctionId, counted, reason, afterRecount, ...(approval ? { approval } : {}) }),
        });
        const body = await response.json().catch(() => null);
        const { status } = response;
        if (status === 200 && record(body)) {
          try { return { closure: toStoreClosure(body?.closure) }; }
          catch { return {}; }
        }
        const code: unknown = body?.code;
        if (status === 409 && code === 'newer_recount') {
          type Refusal = Extract<Awaited<ReturnType<ClosureReads['recount']>>, { refused: string }>;
          return { refused: code as Refusal['refused'] };
        }
        if ((status === 404 && code === 'not_found') || ((status === 400 || status === 409) && code === 'invalid')
          || (status === 409 && code === 'approval_required') || (status === 429 && code === 'approval_locked')
          || (status === 403 && code === 'approval_forbidden') || (status === 401 && code === 'approval_invalid')) return { refused: code };
        if (status === 401 || status === 403) throw new ConnectorUnauthorizedError(recountFailed, status);
      } catch (error) {
        if (error instanceof ConnectorUnauthorizedError) throw error;
      }
      throw new Error(recountFailed);
    },
    async list() { throw new Error('MedusaPOS does not support closures.list yet'); },
    async last() { throw new Error('MedusaPOS does not support closures.last yet'); },
    async markPrinted() { throw new Error('MedusaPOS does not support closures.markPrinted yet'); },
  };
}

export function withClosureReads(connector: TallyConnector, pluginContract: number | undefined, fetchImpl?: typeof fetch): TallyConnector {
  return pluginContract !== undefined && pluginContract >= CLOSURE_RECOUNT_PLUGIN_CONTRACT
    ? { ...connector, closures: createClosureReads(fetchImpl) } : connector;
}
