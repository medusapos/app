import { useEffect, useMemo, useRef, useState } from 'react';
import type { StoreClosure, SyncContext } from '@tallyui/core';
import { useStoreClosure, type Closure, type PosOrder } from '@tallyui/pos';
import type { RxCollection } from 'rxdb';
import { withClosureReads } from './closure-reads';
import { authHeaders, createPosConnector } from './pos-connector';
import { closureTableRow, completeCorrections, settledClosure, withStoreFigures } from './reports';
import type { Session } from './session';
import { useAppliedClosures } from './use-applied-closures';

/** `varianceMinor` is the difference over all tenders, as the closure's row in Closures shows it. */
export type LastClosureFigures = Pick<Closure, 'expected' | 'counted' | 'variance'> & { varianceMinor: number | null };

// Corrections are only ever appended, so an answer that knows fewer of them is an older one.
function isOlder(answer: StoreClosure, kept: StoreClosure): boolean {
  const listed = ({ corrections }: StoreClosure) => corrections?.length ?? 0;
  const known = (closure: StoreClosure) => Math.max(closure.correctionsCount ?? 0, listed(closure));
  return known(answer) < known(kept) || (known(answer) === known(kept) && listed(answer) < listed(kept));
}

/** The last closure's figures as the store has them, corrections included (v2's reports/till-strip.tsx); null until the store
 * has answered for this closure. Reads once each time `active` turns true or the closure changes, and keeps the last good answer.
 * A closure the store didn't have yet is read once more when its closing command has reached the store. */
export function useLastClosureFigures(session: Session | null, lastClosure: Closure | null | undefined, active: boolean, orders: RxCollection<PosOrder> | null): LastClosureFigures | null {
  const contract = session?.capabilities?.pluginContract;
  const { baseUrl, email, token } = session ?? {};
  const connector = useMemo(() => withClosureReads(createPosConnector(), contract), [contract]);
  const context = useMemo<SyncContext | null>(() => (baseUrl !== undefined && token !== undefined
    ? { connectorId: connector.id, baseUrl, headers: authHeaders(token) } : null), [connector.id, baseUrl, token]);
  const { closure: answer, loading, error, refetch } = useStoreClosure(connector, context, active && lastClosure ? { id: lastClosure.id } : null);
  const applied = useAppliedClosures(orders);
  const askedAgain = useRef(new Set<string>());
  // Without a session or on an old contract nothing was asked, so there is no "not found" either.
  const notFoundId = active && connector.closures && context && !loading && !error && !answer ? lastClosure?.id : undefined;
  useEffect(() => {
    if (!notFoundId || !applied?.has(notFoundId) || askedAgain.current.has(notFoundId)) return;
    askedAgain.current.add(notFoundId);
    void refetch();
  }, [notFoundId, applied, refetch]);
  // Kept per store, cashier and closure: a renewed token is still the same session.
  const keyOf = (id: string) => JSON.stringify([baseUrl, email, id]);
  const answerKey = answer && keyOf(answer.id);
  const [kept, setKept] = useState<Record<string, StoreClosure>>({});
  useEffect(() => {
    if (answer && answerKey) setKept((current) => current[answerKey] && isOlder(answer, current[answerKey])
      ? current : { ...current, [answerKey]: answer });
  }, [answer, answerKey]);

  const stored = lastClosure && kept[keyOf(lastClosure.id)];
  if (!lastClosure || !stored) return null;
  // `toStoreClosure` puts the till's own estimate, the same object, in `expected` when the store sent none of its own.
  const filed = withStoreFigures(lastClosure, stored.expected === stored.tillExpected ? {} : stored);
  const corrections = completeCorrections([lastClosure.corrections_count, stored.correctionsCount], stored.corrections);
  const { expected, counted, variance } = settledClosure(filed, corrections);
  return { expected, counted, variance, varianceMinor: closureTableRow(filed, {}, {}, corrections).varianceMinor };
}
