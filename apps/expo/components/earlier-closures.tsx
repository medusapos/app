import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Pressable } from 'react-native';
import { AppText as Text } from './app-text';
import type { Correction } from '@tallyui/core';
import type { Closure, ClosureContext } from '@tallyui/pos';
import { ClosureHistoryError, dayBefore, fetchClosureHistory, type ClosureHistoryEntry } from '../lib/closure-history';
import { completeCorrections, historyClosure, historyTableRow } from '../lib/reports';
import type { Session } from '../lib/session';
import { ClosureTable } from './closure-table';

const emptyRows: ClosureHistoryEntry[] = [];
export type EarlierClosuresPaging = { loading: boolean; failed: boolean; loadMore?: () => void };
const closedByOf = (rows: ClosureHistoryEntry[]) => [...new Set(rows.flatMap((row) => row.closedBy ? [row.closedBy] : []))];

export function EarlierClosures({ session, registerId, today, ctx, registerName, cashierNames, localClosures = [], onOpen, onOpenStore,
  online = true, readAgain,
  hideIds, quietWhenEmpty, onRecount, onCorrections, onFigures, correctionCounts, corrections,
  from, to = dayBefore(today), cashierId = null, heading = 'Earlier closures', onCashiers, onCount, onRows, onMore, onPaging }: {
  session: Session; registerId: string; today: string; ctx: ClosureContext; registerName: string; cashierNames: Record<string, string>;
  localClosures?: Closure[]; onOpen?: (opened: { closure: Closure; frozen: boolean }) => void;
  onOpenStore?: (storeClosureId: string, row: ClosureHistoryEntry, local: Closure | null) => void;
  hideIds?: string[]; quietWhenEmpty?: boolean;
  online?: boolean;
  /** A change of it reads the first page again and drops the answers under way; its first value reads nothing extra. */
  readAgain?: number;
  onRecount?: (storeClosureId: string, row: ClosureHistoryEntry, closure?: Closure) => void;
  /** Told what the loaded rows, hidden ones too, say about corrections: how many each has, and which. */
  onCorrections?: (counts: Record<string, number>, corrections: Record<string, Correction[]>) => void;
  /** Told the figures the store filed for each loaded row, hidden ones too. */
  onFigures?: (rows: Record<string, ClosureHistoryEntry>) => void;
  correctionCounts?: Record<string, number>;
  /** The corrections known from elsewhere, such as a recount in the panel. */
  corrections?: Record<string, Correction[]>;
  from?: string; to?: string; cashierId?: string | null; heading?: string | null; onCashiers?: (ids: string[]) => void;
  /** Told how many rows are loaded, whenever they change (Closures' session count). */
  onCount?: (count: number) => void;
  /** Told the loaded rows whenever they change (Closures' stat cards). */
  onRows?: (rows: ClosureHistoryEntry[]) => void;
  onMore?: (more: boolean) => void;
  /** Told how the read stands; `loadMore` only while the store has more. */
  onPaging?: (paging: EarlierClosuresPaging) => void;
}) {
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  const [pageRows, setRows] = useState(emptyRows);
  const [pageMore, setMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [pageError, setError] = useState<ClosureHistoryError | null>(null);
  const [failedBefore, setFailedBefore] = useState<number>();
  const request = useRef(0);
  // The cashier picker's list comes from unfiltered pages only: `listedFor` is the inputs whose unfiltered list
  // onCashiers already has, and `listRequest` drops a stale unfiltered fetch made while a cashier is chosen.
  const inputs = JSON.stringify([session.baseUrl, session.token, registerId, today, from, to]);
  const listedFor = useRef<string | null>(null);
  const listRequest = useRef(0);
  const selection = JSON.stringify([inputs, cashierId]);
  const matches = loadedFor === selection;
  const fetchedRows = matches ? pageRows : emptyRows;
  const rows = hideIds ? fetchedRows.filter((row) => !hideIds.includes(row.closureId)) : fetchedRows;
  const error = matches ? pageError : null;
  const more = online && matches && pageMore && error?.code !== 'forbidden';

  async function load(before?: number) {
    const id = ++request.current;
    // Reading the first page of the loaded selection again (back online, or Retry) keeps its rows on screen meanwhile.
    const kept = before === undefined ? fetchedRows : emptyRows;
    setLoading(true);
    setError(null);
    if (before === undefined && !kept.length) { setLoadedFor(selection); setRows(emptyRows); setMore(false); }
    try {
      const page = await fetchClosureHistory(session, registerId, { ...(from === undefined ? {} : { from }), to,
        ...(before === undefined ? {} : { before }), ...(cashierId === null ? {} : { cashier: cashierId }) });
      if (id !== request.current) return;
      if (cashierId === null && before === undefined) listedFor.current = inputs;
      // The kept rows below the last one the new page also has follow on from it. Without a shared row there may be
      // closures in between that were never read, so none stays.
      const shared = kept.findLastIndex((row) => page.closures.some((entry) => entry.closureId === row.closureId));
      const older = shared < 0 ? emptyRows : kept.slice(shared + 1);
      setRows((current) => before === undefined ? [...page.closures, ...older]
        : [...current, ...page.closures.filter((row) => !current.some((entry) => entry.closureId === row.closureId))]);
      if (!older.length) setMore(page.more);
    } catch (cause) {
      if (id !== request.current) return;
      const failure = cause instanceof ClosureHistoryError ? cause : new ClosureHistoryError('failed', 'Could not load closures');
      setError(failure);
      if (before === undefined && failure.code === 'forbidden') { setRows(emptyRows); setMore(false); }
      setFailedBefore(before);
    } finally {
      if (id === request.current) setLoading(false);
    }
  }

  const opened = (id: string) => {
    const entry = rows.find((row) => row.closureId === id);
    return entry ? historyClosure(entry, localClosures) : null;
  };

  useEffect(() => {
    if (!online) { setLoading(false); return; }
    void load();
    return () => { request.current++; };
  }, [session.baseUrl, session.token, registerId, today, from, to, cashierId, online, readAgain]);
  useLayoutEffect(() => {
    if (cashierId === null && fetchedRows !== emptyRows) onCashiers?.(closedByOf(fetchedRows));
    onCount?.(rows.length);
    onRows?.(rows);
  }, [fetchedRows, JSON.stringify(hideIds)]);
  useLayoutEffect(() => { onMore?.(more); }, [more, onMore]);
  const loadMore = () => void load(fetchedRows[fetchedRows.length - 1].number);
  useLayoutEffect(() => { onPaging?.({ loading, failed: !!error, loadMore: more ? loadMore : undefined }); },
    [loading, error, more, fetchedRows, selection, onPaging]);
  useEffect(() => {
    onCorrections?.(Object.fromEntries(fetchedRows.flatMap((row) => row.correctionsCount === undefined ? [] : [[row.closureId, row.correctionsCount]])),
      Object.fromEntries(fetchedRows.flatMap((row) => row.corrections ? [[row.closureId, row.corrections]] : [])));
  }, [fetchedRows, onCorrections]);
  useEffect(() => { onFigures?.(Object.fromEntries(fetchedRows.map((row) => [row.closureId, row]))); }, [fetchedRows, onFigures]);
  const filtered = online && cashierId !== null;
  useEffect(() => {
    if (!onCashiers || !filtered || listedFor.current === inputs) return;
    const id = ++listRequest.current;
    fetchClosureHistory(session, registerId, { ...(from === undefined ? {} : { from }), to }).then((page) => {
      if (id !== listRequest.current) return;
      listedFor.current = inputs;
      onCashiers(closedByOf(page.closures));
    }, () => {});
    return () => { listRequest.current++; };
  }, [inputs, filtered]);

  if (online && quietWhenEmpty && !rows.length && !error && !more) return null;
  return <>
    {heading === null ? null : <Text testID="earlier-closures-heading" className="text-lg font-semibold text-foreground">{heading}</Text>}
    {online && loading && rows.length === 0 ? <Text testID="earlier-closures-loading" className="text-foreground">Loading…</Text> : null}
    <ClosureTable testID="earlier-closures-table" rowTestID={(id) => `earlier-closure-${id}`} ctx={ctx} today={today}
      rows={rows.map((entry) => {
        const count = correctionCounts?.[entry.closureId];
        const row = historyTableRow({ ...entry, corrections: completeCorrections([entry.correctionsCount, count], entry.corrections,
          corrections?.[entry.closureId]) }, registerName, cashierNames);
        if (count !== undefined) row.correctionsCount = Math.max(row.correctionsCount ?? 0, count);
        return row;
      })}
      onRecount={onRecount ? (id) => {
        const row = rows.find((entry) => entry.closureId === id);
        const match = row && historyClosure(row, localClosures);
        if (row && match?.frozen) return onRecount(id, row, match.closure);
        if (row) onRecount(id, row);
      } : undefined} recountable={() => true}
      openable={!onOpenStore && onOpen ? (id) => opened(id) !== null : undefined}
      onOpen={onOpenStore ? (id) => {
        const row = rows.find((entry) => entry.closureId === id);
        if (!row) return;
        const local = historyClosure(row, localClosures);
        onOpenStore(id, row, local?.frozen ? local.closure : null);
      } : onOpen ? (id) => { const closure = opened(id); if (closure) onOpen(closure); } : undefined} />
    {!online ? <Text testID="earlier-closures-offline" className="text-muted-foreground">Unavailable offline</Text> : <>
    {!loading && rows.length === 0 && !error ? <Text testID="earlier-closures-empty" className="text-foreground">
      {heading === null ? 'No closures in this period' : 'No earlier closures'}</Text> : null}
    {more && !error ? <Pressable testID="earlier-closures-more" accessibilityRole="button" disabled={loading}
      className="min-h-11 items-center justify-center rounded-md px-4 border border-border"
      onPress={loadMore}>
      <Text className="text-foreground">{loading ? 'Loading…' : 'Load more'}</Text>
    </Pressable> : null}
    {error ? <>
      <Text testID="earlier-closures-error" accessibilityRole="alert" className="text-muted-foreground">{error.message}</Text>
      {error.code !== 'forbidden' ? <Pressable testID="earlier-closures-retry" accessibilityRole="button" onPress={() => void load(failedBefore)}
        className="min-h-11 items-center justify-center rounded-md px-4 border border-border">
        <Text className="text-foreground">Retry</Text>
      </Pressable> : null}
    </> : null}
    </>}
  </>;
}
