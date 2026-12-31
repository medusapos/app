import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';
import type { StoreOrder, SyncContext } from '@tallyui/core';
import { salesRangeQuery, useStoreOrdersInRange, type PosOrder, type StoreOrdersRangeQuery } from '@tallyui/pos';
import { readFetch } from './limited-fetch';
import { authHeaders, createPosConnector, storeOrderFilters } from './pos-connector';
import { localDay, localDayStartIso, storeOrderIdsUnread, storeRefundsByLocalOrder, storeRefundsReadable, webStoreOrders, type StoreRefunds } from './reports';
import type { Session } from './session';

// WCPOS v2's REPORTS_REFRESH_MS: a read walks the whole range, so only a period that starts today is read on a timer.
export const REPORT_REFRESH_MS = 60_000;

/** Reports' read of the store's refunds: `off` when the store records none, so the Refunds card is left out. */
export type ReportRefundsRead = { state: 'off' } | { state: 'reading' } | { state: 'failed' }
  | { state: 'ready'; refunds: StoreRefunds };
/** The same read's web orders for Where sold (ar2): `null` until the range read is complete, or when it can't be. */
export type ReportStoreRead = ReportRefundsRead & { webOrders: readonly StoreOrder[] | null };

function dayAfter(day: string, by = 1): string {
  const [year, month, date] = day.split('-').map(Number);
  return localDay(new Date(year, month - 1, date + by));
}

// The store's orders over the report's whole window (both periods), read online and never stored, matched to the
// till's own sales. `window` is the same `[min(range.from, compare.from), range.to]` the local watch covers.
// The read is wider than the window: the store's `created_at` is when a sale reached the store, not when it was rung
// up, so it runs from the day before `window.from` (a store clock behind the till's) up to today (a sale that synced
// after the range). Matching keeps only the till's own sales in the window, so the wider read can't over-count.
// A reopened sale keeps its store order, which can predate that read: once the range read is complete, every sale's
// store order it missed is read by id in one call, and its refunds count by the same matching rule.
// The same range read also gives the store's web orders, unwindowed: Where sold keeps those in each period's range.
// While `active` (Reports is in front) a complete read is repeated quietly: the page keeps the last complete orders until
// the new read is whole, and a quiet read that fails changes nothing.
export function useReportStoreRefunds(session: Session | null, window: { from: string; to: string } | null,
  sales: readonly PosOrder[], { period, active, online }: { period: { from: string; to: string }; active: boolean; online: boolean },
): ReportStoreRead & { retry: () => void } {
  // `retry` starts the whole read again: a new attempt makes a new context, which restarts the range read and the
  // by-id read and drops their late answers.
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((current) => current + 1), []);
  const connector = useMemo(() => createPosConnector(), []);
  const readable = !!session && !!window && storeRefundsReadable(session.capabilities);
  const baseUrl = session?.baseUrl;
  const token = session?.token;
  const capabilities = session?.capabilities;
  const today = localDay(new Date());
  const after = window ? localDayStartIso(dayAfter(window.from, -1)) : null;
  const before = window ? localDayStartIso(dayAfter(today > window.to ? today : window.to)) : null;
  // One context per store, sign-in, capabilities, attempt and days read: a change of any drops the reads made for the last.
  // The days are in it though the query has them too: both slots and the by-id read are kept by context, so without them
  // a quiet read would outlive its days. The period is not: another period over the same days counts the orders in hand.
  const context = useMemo<SyncContext | null>(() => (readable && baseUrl !== undefined && token !== undefined
    ? { connectorId: connector.id, baseUrl, headers: authHeaders(token), capabilities, fetch: readFetch } : null),
  [readable, connector.id, baseUrl, token, capabilities, attempt, after, before]);
  const query = useMemo(() => (readable && after && before
    ? salesRangeQuery({ after, before }, storeOrderFilters(capabilities)) : null), [readable, after, before, capabilities]);
  // Two slots: the page shows one, a quiet read fills the other and takes its place once complete.
  const [swapped, setSwapped] = useState<{ base: SyncContext | null; shown: number; slots: (SyncContext | null)[] } | null>(null);
  const pass = swapped?.base === context ? swapped : { base: context, shown: 0, slots: [context, null] };
  const reads = [useStoreRead(connector, pass.slots[0], query, sales), useStoreRead(connector, pass.slots[1], query, sales)];
  const shown = reads[pass.shown];
  const quiet = reads[1 - pass.shown]; // `off` while no quiet read runs
  useEffect(() => {
    if (quiet.state === 'off' || quiet.state === 'reading') return;
    const next = quiet.state === 'ready' ? 1 - pass.shown : pass.shown;
    setSwapped({ ...pass, shown: next, slots: pass.slots.map((own, slot) => slot === next ? own : null) });
  }, [pass, quiet.state]);

  const tick = useRef((_returned: boolean) => {});
  useEffect(() => {
    tick.current = (returned) => {
      const day = localDay(new Date());
      const due = period.from === day || (returned && period.from < day && period.to >= day);
      if (!due || !online || shown.state !== 'ready' || quiet.state !== 'off') return;
      setSwapped({ ...pass, slots: pass.slots.map((own, slot) => slot === pass.shown ? own : { ...context! }) });
    };
  });
  const wasActive = useRef(active);
  useEffect(() => {
    const returning = !wasActive.current;
    wasActive.current = active;
    if (!active) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    const start = (returned: boolean) => {
      if (returned) tick.current(true);
      timer = setInterval(() => tick.current(false), REPORT_REFRESH_MS);
    };
    if (AppState.currentState === 'active') start(returning);
    const listener = AppState.addEventListener('change', (state) => {
      if (state !== 'active') {
        clearInterval(timer);
        timer = undefined;
      } else if (timer === undefined) start(true);
    });
    return () => { clearInterval(timer); listener.remove(); };
  }, [active]);
  return { ...shown, retry };
}

// One read of the store: the whole range, then by id the sales' store orders it missed. `off` without a context.
function useStoreRead(connector: ReturnType<typeof createPosConnector>, context: SyncContext | null,
  query: StoreOrdersRangeQuery | null, sales: readonly PosOrder[]): ReportStoreRead {
  const read = useStoreOrdersInRange(connector, context, query);
  const rangeDone = !read.error && !(read.unreadable > 0) && read.complete;
  const missingKey = storeOrderIdsUnread(sales, read.orders).join('\n');
  const [byId, setById] = useState<{ context: SyncContext; key: string; orders: StoreOrder[] | null } | null>(null);
  useEffect(() => {
    if (!rangeDone || !context || missingKey === '' || !connector.getOrders) return;
    const controller = new AbortController();
    connector.getOrders({ ...context, signal: controller.signal }, missingKey.split('\n')).then((orders) => {
      if (!controller.signal.aborted) setById({ context, key: missingKey, orders });
    }, () => {
      if (!controller.signal.aborted) setById({ context, key: missingKey, orders: null });
    });
    // A new context or set of ids aborts this read, and its late answer is dropped.
    return () => controller.abort();
  }, [connector, rangeDone, context, missingKey]);
  const current = byId && byId.context === context && byId.key === missingKey ? byId : null;
  const refunds = useMemo(() => storeRefundsByLocalOrder(sales, current?.orders ? [...read.orders, ...current.orders] : read.orders),
    [sales, read.orders, current]);
  const webOrders = useMemo(() => rangeDone ? webStoreOrders(sales, read.orders) : null, [rangeDone, sales, read.orders]);
  return { ...refundsState(), webOrders };
  function refundsState(): ReportRefundsRead {
    if (!context) return { state: 'off' };
    if (read.error) return { state: 'failed' };
    if (read.unreadable > 0) return { state: 'failed' }; // a store order the connector could not parse: the total would be short
    if (!read.complete) return { state: 'reading' };
    if (missingKey === '') return { state: 'ready', refunds };
    if (!connector.getOrders) return { state: 'failed' }; // the missed store orders can't be read: the total would be short
    if (!current) return { state: 'reading' };
    if (!current.orders) return { state: 'failed' };
    return { state: 'ready', refunds };
  }
}
