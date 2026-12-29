import { useCallback, useEffect, useMemo, useState } from 'react';
import type { StoreOrder, SyncContext } from '@tallyui/core';
import { salesRangeQuery, useStoreOrdersInRange, type PosOrder } from '@tallyui/pos';
import { authHeaders, createPosConnector, storeOrderFilters } from './pos-connector';
import { localDay, localDayStartIso, storeOrderIdsUnread, storeRefundsByLocalOrder, storeRefundsReadable, webStoreOrders, type StoreRefunds } from './reports';
import type { Session } from './session';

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
export function useReportStoreRefunds(session: Session | null, window: { from: string; to: string } | null,
  sales: readonly PosOrder[]): ReportStoreRead & { retry: () => void } {
  // `retry` starts the whole read again: a new attempt makes a new context, which restarts the range read and the
  // by-id read and drops their late answers.
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((current) => current + 1), []);
  const connector = useMemo(() => createPosConnector(), []);
  const readable = !!session && !!window && storeRefundsReadable(session.capabilities);
  const baseUrl = session?.baseUrl;
  const token = session?.token;
  const capabilities = session?.capabilities;
  const context = useMemo<SyncContext | null>(() => (readable && baseUrl !== undefined && token !== undefined
    ? { connectorId: connector.id, baseUrl, headers: authHeaders(token), capabilities } : null),
  [readable, connector.id, baseUrl, token, capabilities, attempt]);
  const today = localDay(new Date());
  const after = window ? localDayStartIso(dayAfter(window.from, -1)) : null;
  const before = window ? localDayStartIso(dayAfter(today > window.to ? today : window.to)) : null;
  const query = useMemo(() => (readable && after && before
    ? salesRangeQuery({ after, before }, storeOrderFilters(capabilities)) : null), [readable, after, before, capabilities]);
  const read = useStoreOrdersInRange(connector, context, query);
  const rangeDone = readable && !read.error && !(read.unreadable > 0) && read.complete;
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
  return { ...refundsState(), webOrders, retry };
  function refundsState(): ReportRefundsRead {
    if (!readable) return { state: 'off' };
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
