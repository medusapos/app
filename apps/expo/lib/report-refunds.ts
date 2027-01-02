import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';
import type { RxCollection } from 'rxdb';
import { CustomerServiceError, type StoreOrder, type SyncContext } from '@tallyui/core';
import { readFresh, salesRangeQuery, useStoreOrdersInRange, type PosOrder, type StoreOrdersRangeQuery } from '@tallyui/pos';
import { changedOrders } from './changed-orders';
import { readFetch } from './limited-fetch';
import { MODIFIED_AFTER_PLUGIN_CONTRACT } from './plugin-contract';
import { authHeaders, createPosConnector, storeOrderFilters } from './pos-connector';
import { countedSales, localDay, localDayStartIso, saleTime, storeOrderIdsUnread, storeRefundsByLocalOrder, storeRefundsReadable, webStoreOrders, type StoreRefunds } from './reports';
import type { Session } from './session';

// WCPOS v2's REPORTS_REFRESH_MS for a whole read of today.
export const REPORT_REFRESH_MS = 60_000;
// Longer periods and incomplete reads walk potentially many pages. Wait ten minutes from the last start.
const LONG_REFRESH_MS = 10 * 60_000;

/** Reports' read of the store's refunds: `off` when the store records none, so the Refunds card is left out. */
// `unreadable`: how many distinct orders the store answered by id but that can't be read, so their refunds are missing.
export type ReportRefundsRead = { state: 'off' } | { state: 'reading' } | { state: 'failed' }
  | { state: 'ready'; refunds: StoreRefunds; olderSales: readonly PosOrder[]; unreadable: number; incomplete: boolean };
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
// store order it missed is read by id, and its refunds count by the same matching rule.
// From plugin contract 23 a refund counts on its own day, also on a sale from before the window (`olderSales`): then the
// store is also asked for the older orders that changed since the range read's start. Below 23 it counts on its sale's day.
// The same range read also gives the store's web orders, unwindowed: Where sold keeps those in each period's range.
// While `active` (Reports is in front) the page keeps the shown read until a quiet read is ready, even if incomplete.
// A quiet read that fails changes nothing.
export function useReportStoreRefunds(session: Session | null, window: { from: string; to: string } | null,
  sales: readonly PosOrder[], orders: RxCollection<PosOrder> | null,
  { period, active, online }: { period: { from: string; to: string }; active: boolean; online: boolean },
): ReportStoreRead & { retry: () => void } {
  // `retry` starts the whole read again: a new attempt makes a new context, which restarts every part of the read and
  // drops their late answers.
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((current) => current + 1), []);
  const connector = useMemo(() => createPosConnector(), []);
  const readable = !!session && !!window && storeRefundsReadable(session.capabilities);
  const baseUrl = session?.baseUrl;
  const token = session?.token;
  const capabilities = session?.capabilities;
  const today = localDay(new Date());
  const after = window ? localDayStartIso(dayAfter(window.from, -1)) : null;
  const from = window ? localDayStartIso(window.from) : null;
  const before = window ? localDayStartIso(dayAfter(today > window.to ? today : window.to)) : null;
  // One context per store, sign-in, capabilities, attempt and days read: a change of any drops the reads made for the last.
  // The days are in it though the query has them too: both slots and the by-id read are kept by context, so without them
  // a quiet read would outlive its days. The period is not: another period over the same days counts the orders in hand.
  const context = useMemo<SyncContext | null>(() => (readable && baseUrl !== undefined && token !== undefined
    ? { connectorId: connector.id, baseUrl, headers: authHeaders(token), capabilities, fetch: readFetch } : null),
  [readable, connector.id, baseUrl, token, capabilities, attempt, after, before]);
  const query = useMemo(() => (readable && after && before
    ? salesRangeQuery({ after, before }, storeOrderFilters(capabilities)) : null), [readable, after, before, capabilities]);
  // Two slots: the page shows one, a quiet read fills the other and takes its place once ready.
  const [swapped, setSwapped] = useState<{ base: SyncContext | null; shown: number; slots: (SyncContext | null)[] } | null>(null);
  const pass = swapped?.base === context ? swapped : { base: context, shown: 0, slots: [context, null] };
  const till = { sales, orders, after, from };
  const reads = [useStoreRead(connector, pass.slots[0], query, till), useStoreRead(connector, pass.slots[1], query, till)];
  const shown = reads[pass.shown];
  const quiet = reads[1 - pass.shown]; // `off` while no quiet read runs
  useEffect(() => {
    if (quiet.state === 'off' || quiet.state === 'reading') return;
    const next = quiet.state === 'ready' ? 1 - pass.shown : pass.shown;
    setSwapped({ ...pass, shown: next, slots: pass.slots.map((own, slot) => slot === next ? own : null) });
  }, [pass, quiet.state]);

  const tick = useRef((_returned: boolean) => {});
  const started = useRef(0);
  useEffect(() => { started.current = Date.now(); }, [context, period.from, period.to]);
  useEffect(() => {
    tick.current = (returned) => {
      const day = localDay(new Date());
      if (period.from > day || period.to < day || !online || shown.state !== 'ready' || quiet.state !== 'off') return;
      if (!returned && (period.from < day || shown.incomplete) && Date.now() - started.current < LONG_REFRESH_MS) return;
      started.current = Date.now();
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

type ByIdRead = { orders: StoreOrder[]; skipped: string[] };
// The connector's error for an answer it can't make an order of; a failed answer carries its status.
const isUnreadable = (error: unknown) => error instanceof CustomerServiceError && error.code === 'server' && error.status === undefined;
/** The store's orders by id. One that can't be read fails the connector's whole call: then each is asked on its own, and those are `skipped`. */
async function readByIds(connector: ReturnType<typeof createPosConnector>, context: SyncContext, ids: string[]): Promise<ByIdRead> {
  const read = (asked: string[]) => connector.getOrders!(context, asked).catch((error: unknown) => {
    if (isUnreadable(error)) return null;
    throw error;
  });
  const all = await read(ids);
  if (all) return { orders: all, skipped: [] };
  const found: ByIdRead = { orders: [], skipped: [] };
  for (const id of ids) {
    const own = await read([id]);
    if (own) found.orders.push(...own); else found.skipped.push(id);
  }
  return found;
}

type OlderRead = ByIdRead & { sales: PosOrder[]; incomplete: boolean };
/** The till's sales with refunds among `inRange` and the orders from before `after` changed since, these read by id for their refunds' dates. */
async function readOlder(connector: ReturnType<typeof createPosConnector>, context: SyncContext, till: RxCollection<PosOrder>, after: string,
  inRange: readonly StoreOrder[]): Promise<OlderRead> {
  const changed = await changedOrders(context, after);
  const hits = changed.orders.filter((order) => order.refunds.length > 0);
  const refunded = [...inRange.filter((order) => order.refunds?.length), ...hits];
  const clientIds = refunded.flatMap((order) => order.clientOrderId ?? []);
  const byId = clientIds.length ? await readFresh(till, { selector: { id: { $in: clientIds } } }) : [];
  const ids = new Set(byId.map((sale) => sale.id));
  const others = refunded.filter((order) => !order.clientOrderId || !ids.has(order.clientOrderId)).map((order) => order.id);
  const byStoreId = others.length ? await readFresh(till, { selector: { storeOrderId: { $in: others } } }) : [];
  const storeIds = new Set(byStoreId.map((sale) => sale.storeOrderId));
  const asked = hits.filter((order) => (order.clientOrderId && ids.has(order.clientOrderId)) || storeIds.has(order.id)).map((order) => order.id);
  const { orders, skipped } = asked.length ? await readByIds(connector, context, asked) : { orders: [], skipped: [] };
  if (asked.some((id) => !skipped.includes(id) && !orders.some((order) => order.id === id))) throw new Error('A refunded order could not be read');
  return { orders, skipped, sales: [...byId, ...byStoreId], incomplete: !changed.complete };
}

// One read of the store: the whole range, then by id the sales' store orders it missed, and from contract 23 the older
// sales' refunds. `off` without a context.
function useStoreRead(connector: ReturnType<typeof createPosConnector>, context: SyncContext | null, query: StoreOrdersRangeQuery | null,
  { sales, orders, after, from }: { sales: readonly PosOrder[]; orders: RxCollection<PosOrder> | null; after: string | null; from: string | null },
): ReportStoreRead {
  const read = useStoreOrdersInRange(connector, context, query);
  const rangeDone = !read.error && !(read.unreadable > 0) && read.complete;
  const missingKey = storeOrderIdsUnread(sales, read.orders).join('\n');
  const [byId, setById] = useState<{ context: SyncContext; key: string; found: ByIdRead | null } | null>(null);
  useEffect(() => {
    if (!rangeDone || !context || missingKey === '' || !connector.getOrders) return;
    const controller = new AbortController();
    const settle = (found: ByIdRead | null) => { if (!controller.signal.aborted) setById({ context, key: missingKey, found }); };
    readByIds(connector, { ...context, signal: controller.signal }, missingKey.split('\n')).then(settle, () => settle(null));
    // A new context or set of ids aborts this read, and its late answer is dropped.
    return () => controller.abort();
  }, [connector, rangeDone, context, missingKey]);
  const current = byId && byId.context === context && byId.key === missingKey ? byId : null;
  const byRefundDay = (context?.capabilities?.pluginContract ?? 0) >= MODIFIED_AFTER_PLUGIN_CONTRACT;
  const [olderRead, setOlderRead] = useState<{ context: SyncContext; found: OlderRead | null } | null>(null);
  useEffect(() => {
    if (!byRefundDay || !rangeDone || !context || !orders || !after) return;
    const controller = new AbortController();
    const settle = (found: OlderRead | null) => { if (!controller.signal.aborted) setOlderRead({ context, found }); };
    readOlder(connector, { ...context, signal: controller.signal }, orders, after, read.orders).then(settle, () => settle(null));
    return () => controller.abort();
  }, [connector, byRefundDay, rangeDone, context, orders, after, read.orders]);
  const older = olderRead?.context === context ? olderRead : null;
  const olderSales = useMemo(() => countedSales(older?.found?.sales ?? []).filter((sale) => from !== null && saleTime(sale) < from), [older, from]);
  const refunds = useMemo(() => {
    // An order can come from more than one part; it counts once.
    const store = new Map([...read.orders, ...(current?.found?.orders ?? []), ...(older?.found?.orders ?? [])].map((order) => [order.id, order]));
    return storeRefundsByLocalOrder([...olderSales, ...sales], [...store.values()], byRefundDay);
  }, [sales, read.orders, current, older, olderSales, byRefundDay]);
  const webOrders = useMemo(() => rangeDone ? webStoreOrders(sales, read.orders) : null, [rangeDone, sales, read.orders]);
  return { ...refundsState(), webOrders };
  function refundsState(): ReportRefundsRead {
    if (!context) return { state: 'off' };
    if (read.error) return { state: 'failed' };
    if (read.unreadable > 0) return { state: 'failed' }; // a store order the connector could not parse: the total would be short
    if (!read.complete) return { state: 'reading' };
    const missing = missingKey !== '';
    // the missed store orders or the older sales' refunds can't be read: the total would be short
    if ((missing && (!connector.getOrders || current?.found === null)) || (byRefundDay && older?.found === null)) return { state: 'failed' };
    if ((missing && !current) || (byRefundDay && !older)) return { state: 'reading' };
    const unreadable = new Set([...(current?.found?.skipped ?? []), ...(older?.found?.skipped ?? [])]).size;
    return { state: 'ready', refunds, olderSales, unreadable, incomplete: older?.found?.incomplete ?? false };
  }
}
