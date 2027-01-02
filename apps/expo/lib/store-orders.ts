import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';
import type { OrderStatus } from '@tallyui/components';
import { ConnectorUnauthorizedError, CustomerServiceError, type PaymentMethodKind, type StoreOrder, type StoreOrderPage, type StoreOrderRefund, type SyncContext } from '@tallyui/core';
import { buildReceiptDataFromStoreOrder, orderFiltersQuery, type OrderFilterValue, type PosOrder } from '@tallyui/pos';
import { loadOrderRowDetails, type OrderRowAddresses, type OrderUnsettled, type StoreOrderTenderedChange } from './order-billing';
import { readFetch } from './limited-fetch';
import { receiptDetailFigures } from './order-detail';
import { GUEST_CUSTOMER, ordersScreenFilterFields } from './order-filters';
import { authHeaders, createPosConnector, storeOrderFilters } from './pos-connector';
import { PARTIAL_REFUND_PLUGIN_CONTRACT, REFUND_LINES_PLUGIN_CONTRACT } from './plugin-contract';
import type { Session } from './session';
import { taxNameWithPercent } from './store-settings';

// listOrders' own default page size (its max is 100); WCPOS v2 pages its Orders list the same way.
export const STORE_ORDERS_PER_PAGE = 25;
export const STORE_ORDERS_REFRESH_MS = 60_000;
// As the Customers search: one request once the cashier stops typing.
export const STORE_ORDERS_SEARCH_DEBOUNCE_MS = 250;
// Receipt reference search landed in app#1477 (desk ruling 2026-12-19).
const RECEIPT_REFERENCE_PLUGIN_CONTRACT = 29;
// Receipts print the last 8 characters of the client order id.
const EIGHT_DIGIT_RECEIPT_REFERENCE = /^\d{8}$/;

// One row of the Orders table: a sale this till holds (`storeId` when it stands for that store order, `storeStatus` that
// order's Medusa status), or an order only the store has.
export type OrdersRow = { kind: 'local'; key: string; order: PosOrder; storeId?: string; storeStatus?: string; refunds?: StoreOrderRefund[] }
  | { kind: 'store'; key: string; order: StoreOrder };

// The badge for Medusa's own order status word; a word the app doesn't know reads as pending.
export function storeOrderStatus(status: string): OrderStatus {
  switch (status) {
    case 'completed': case 'archived': return 'completed';
    case 'canceled': return 'canceled';
    case 'requires_action': return 'on-hold';
    default: return 'pending';
  }
}

// This till's unsent sales first, newest first; then the store's orders in the store's order. A store order the till
// created renders as the till's own sale (its cashier, payments and sheet), and no sale is listed twice.
export function mergeOrderRows(unsent: PosOrder[], recent: PosOrder[], store: StoreOrder[]): OrdersRow[] {
  const rows: OrdersRow[] = [...unsent].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map((order) => ({ kind: 'local', key: order.id, order }));
  const seen = new Set(rows.map((row) => row.key));
  const local = new Map(recent.map((order) => [order.id, order]));
  for (const order of store) {
    const mine = order.clientOrderId ? local.get(order.clientOrderId) : undefined;
    const row: OrdersRow = mine ? { kind: 'local', key: mine.id, order: mine, storeId: order.id, storeStatus: order.status, refunds: order.refunds }
      : { kind: 'store', key: order.id, order };
    if (seen.has(row.key)) continue;
    seen.add(row.key);
    rows.push(row);
  }
  return rows;
}

// The order with its rates' names as the sheet and its receipts show them; the store may name a rate without its percent,
// and a rate without a name by its percent alone.
export function withTaxPercents(order: StoreOrder): StoreOrder {
  return { ...order, taxLines: order.taxLines.map((line) => ({ ...line,
    label: taxNameWithPercent(/^([\d.]+%)?$/.test(line.label) ? 'Tax' : line.label, line.ratePpm) })) };
}

// The lines' live figures, which the list copy and the reread both carry, in any order of the lines.
const liveLinesKey = (order: StoreOrder) =>
  order.lines.map((line) => JSON.stringify([line.id, line.quantity, line.totalMinor, line.taxMinor])).sort().join();
// The lines as ordered: a return leaves them as they are, an edit changes them.
const orderedLinesKey = (order: StoreOrder) => order.lines.map((line) => JSON.stringify([line.id, line.quantity])).sort().join();

// The order to draw: the list copy with each line's sold figures from the reread of the same order (Medusa's live line
// totals shrink on a return). TallyUI restores the sale from them; everything else stays the list copy's. The two are read at
// different times: after an edit in between, or when the reread is the older one, the list copy itself is drawn. A reread
// started from this list copy (`fromThisCopy`) is no older, so its live figures may differ: a return since.
export function withSoldFigures(order: StoreOrder, reread?: StoreOrder | null, fromThisCopy = false): StoreOrder {
  if (reread?.id !== order.id || !reread.lines.some((line) => line.soldTotalMinor !== undefined)) return order;
  if (orderedLinesKey(order) !== orderedLinesKey(reread)) return order;
  if (!fromThisCopy && liveLinesKey(order) !== liveLinesKey(reread)) return order;
  const read = new Map(reread.lines.map((line) => [line.id, line]));
  return { ...order, lines: order.lines.map((line) => {
    const { soldTotalMinor, soldTaxMinor, returnedQuantity, taxLines } = read.get(line.id) ?? {};
    return { ...line, ...(soldTotalMinor !== undefined ? { soldTotalMinor } : {}), ...(soldTaxMinor !== undefined ? { soldTaxMinor } : {}),
      ...(returnedQuantity !== undefined ? { returnedQuantity } : {}), ...(taxLines ? { taxLines } : {}) };
  }) };
}

// The store order's figures for TallyUI's OrderDetail, from TallyUI's receipt builder as the till's own sheet does.
export function storeOrderDetailFigures(order: StoreOrder, thumbnails?: ReadonlyMap<string, string>): ReturnType<typeof receiptDetailFigures> {
  const receipt = buildReceiptDataFromStoreOrder(withTaxPercents(order), { storeName: '' });
  // The store receipt builder uses order.pricesIncludeTax for both displayAmountMinor and lineTotalMinor.
  const figures = receiptDetailFigures(receipt);
  // The receipt builder and formatter keep one item per order line, in order.
  if (thumbnails) figures.lineItems.forEach((item, index) => {
    const imageUrl = thumbnails.get(order.lines[index].id);
    if (imageUrl) item.imageUrl = imageUrl;
  });
  return figures;
}

export type StoreOrdersFailure = 'network' | 'forbidden' | 'other';
const NO_BILLING: ReadonlyMap<string, string | null> = new Map();
const NO_ADDRESSES: ReadonlyMap<string, OrderRowAddresses> = new Map();
const NO_EDITABLE: ReadonlyMap<string, { billing: boolean; shipping: boolean }> = new Map();
const NO_KINDS: ReadonlyMap<string, readonly PaymentMethodKind[] | null> = new Map();
const NO_NOTES: ReadonlyMap<string, string | null> = new Map();
const NO_TENDERED: ReadonlyMap<string, StoreOrderTenderedChange | null> = new Map();
const NO_THUMBNAILS: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map();
const NO_UNSETTLED: ReadonlyMap<string, OrderUnsettled | null> = new Map();
const noRowDetails = (context: SyncContext) => ({ context, byId: NO_BILLING, addresses: NO_ADDRESSES, editable: NO_EDITABLE, kinds: NO_KINDS, notes: NO_NOTES, phones: NO_NOTES, modified: NO_NOTES, paid: NO_NOTES, shipping: NO_BILLING, registers: NO_BILLING, cashiers: NO_NOTES, tendered: NO_TENDERED, thumbnails: NO_THUMBNAILS, fulfilments: NO_NOTES, unsettled: NO_UNSETTLED });
// `applied`: the last read each order's details came from. `noteSaved`: the last read sent before the order's note was saved.
const rowDetailReads = (context: SyncContext) =>
  ({ context, live: true, sent: 0, applied: new Map<string, number>(), noteSaved: new Map<string, number>() });

// `pages`: the whole pages read from the top of the store's list; Load more asks for the next one.
type StoreOrdersList = { orders: StoreOrder[]; hasMore: boolean; total?: number; unreadable: number; pages: number };

// A full page that shares no order with the list: orders nobody read may lie between the two.
const leavesGap = (list: StoreOrdersList, read: StoreOrderPage) => list.orders.length > 0 &&
  read.orders.length + (read.unreadable ?? 0) >= STORE_ORDERS_PER_PAGE &&
  !read.orders.some(order => list.orders.some(listed => listed.id === order.id));

// The list after its first `pages` pages were read again: listed orders keep their place, new ones take the answer's.
function withPagesReread(list: StoreOrdersList, read: StoreOrderPage, pages: number): StoreOrdersList {
  const answer = { orders: read.orders, hasMore: read.hasMore, total: read.total, unreadable: read.unreadable ?? 0, pages };
  if (leavesGap(list, read)) return answer;
  const byId = new Map(read.orders.map(order => [order.id, order]));
  const orders = list.orders.map(order => byId.get(order.id) ?? order);
  read.orders.forEach((order, index) => {
    if (orders.some(listed => listed.id === order.id)) return;
    const later = new Set(read.orders.slice(index + 1).map(({ id }) => id));
    const next = orders.findIndex(({ id }) => later.has(id));
    // With no listed order after it: right after the one before it, or on top when it is the answer's first.
    orders.splice(next >= 0 ? next : orders.findIndex(({ id }) => id === read.orders[index - 1]?.id) + 1, 0, order);
  });
  const covered = pages >= list.pages && orders.length + answer.unreadable <= pages * STORE_ORDERS_PER_PAGE;
  return covered ? { ...answer, orders } : { ...list, orders, total: read.total };
}

// The store's orders, page by page, for the search and filters on screen. A newer request drops an older answer,
// and a change of search, filters or applied count starts again at page 1.
export function useStoreOrders(session: Session, search: string, filters: OrderFilterValue, appliedCount: number,
  onUnauthorized: () => void, active = false) {
  const connector = useMemo(() => createPosConnector(), []);
  const filterFields = useMemo(() => ordersScreenFilterFields(storeOrderFilters(session.capabilities)), [session.capabilities]);
  const context = useMemo<SyncContext>(() => ({ connectorId: connector.id, baseUrl: session.baseUrl,
    headers: authHeaders(session.token), fetch: readFetch }), [connector.id, session.baseUrl, session.token]);
  // Every list without search words carries capabilities, so returned orders come with their sold figures (contract 7).
  // So do register and guest queries, searches containing a non-digit (TallyUI#2805, plugin contract 26 matches line
  // items) and, from contract 29, exactly 8 digits for receipt references. Other digits-only searches go without, or they
  // would take another route; a returned order found that way keeps Medusa's lower live total.
  const registerContext = useMemo<SyncContext>(() => ({ ...context, capabilities: session.capabilities }),
    [context, session.capabilities]);
  const [debounced, setDebounced] = useState(search.trim());
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(search.trim()), STORE_ORDERS_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [search]);
  const query = useMemo(() => ({ search: debounced, filters, appliedCount }), [debounced, filters, appliedCount]);
  const [paging, setPaging] = useState({ query, page: 1, attempt: 0 });
  const page = paging.query === query ? paging.page : 1;
  const attempt = paging.attempt;
  const [result, setResult] = useState<StoreOrdersList | null>(null);
  const [unfiltered, setUnfiltered] = useState<{ context: SyncContext; total?: number }>();
  const [loading, setLoading] = useState(true);
  // A refused list read stays distinct from a list failure until a later read succeeds.
  const [refused, setRefused] = useState(false);
  const [failure, setFailure] = useState<StoreOrdersFailure | null>(null);
  const [moreFailed, setMoreFailed] = useState(false);
  const request = useRef(0);
  const listed = useRef(result);
  useEffect(() => { listed.current = result; }, [result]);
  const pass = useRef<(() => void) | null>(null);
  const refreshing = useRef(false);
  const unauthorized = useRef(onUnauthorized);
  useEffect(() => { unauthorized.current = onUnauthorized; }, [onUnauthorized]);
  // The listed orders' billing addresses by store order id, for the store and token they were read with. Each read
  // outlives a newer page, search or filter; per id, a later read's answer wins. A new store or token starts empty.
  const [billing, setBilling] = useState(() => noRowDetails(context));
  const billingReads = useRef(rowDetailReads(context));
  useEffect(() => {
    const reads = rowDetailReads(context);
    billingReads.current = reads;
    return () => { reads.live = false; };
  }, [context]);
  const readBilling = useCallback((ids: string[], onRefused = () => unauthorized.current()) => {
    const reads = billingReads.current;
    const sent = ++reads.sent;
    // The rows never wait for it; only a refused session is acted on, any other failure leaves the cells empty.
    loadOrderRowDetails(reads.context, ids).then(({ addresses, billing: found, editable, kinds, notes, phones, modified, paid, shipping, registers, cashiers, tendered, thumbnails, fulfilments, unsettled }) => {
      const fresh = [...found].filter(([id]) => reads.live && (reads.applied.get(id) ?? 0) < sent);
      if (fresh.length === 0) return;
      for (const [id] of fresh) reads.applied.set(id, sent);
      const freshIds = new Set(fresh.map(([id]) => id));
      // A read sent before the note was saved may hold the old note: the rest of it still lands.
      const freshNotes = new Set([...freshIds].filter((id) => (reads.noteSaved.get(id) ?? 0) < sent));
      setBilling((before) => ({ context: reads.context,
        addresses: new Map([
          ...[...(before.context === reads.context ? before.addresses : [])].filter(([id]) => !freshIds.has(id)),
          ...[...addresses].filter(([id]) => freshIds.has(id)),
        ]),
        editable: new Map([
          ...[...(before.context === reads.context ? before.editable : [])].filter(([id]) => !freshIds.has(id)),
          ...[...editable].filter(([id]) => freshIds.has(id)),
        ]),
        kinds: new Map([
          ...[...(before.context === reads.context ? before.kinds : [])].filter(([id]) => !freshIds.has(id)),
          ...[...kinds].filter(([id]) => freshIds.has(id)),
        ]),
        notes: new Map([
          ...[...(before.context === reads.context ? before.notes : [])].filter(([id]) => !freshNotes.has(id)),
          ...[...notes].filter(([id]) => freshNotes.has(id)),
        ]),
        phones: new Map([
          ...[...(before.context === reads.context ? before.phones : [])].filter(([id]) => !freshIds.has(id)),
          ...[...phones].filter(([id]) => freshIds.has(id)),
        ]),
        modified: new Map([
          ...[...(before.context === reads.context ? before.modified : [])].filter(([id]) => !freshIds.has(id)),
          ...[...modified].filter(([id]) => freshIds.has(id)),
        ]),
        paid: new Map([
          ...[...(before.context === reads.context ? before.paid : [])].filter(([id]) => !freshIds.has(id)),
          ...[...paid].filter(([id]) => freshIds.has(id)),
        ]),
        shipping: new Map([
          ...[...(before.context === reads.context ? before.shipping : [])].filter(([id]) => !freshIds.has(id)),
          ...[...shipping].filter(([id]) => freshIds.has(id)),
        ]),
        registers: new Map([
          ...[...(before.context === reads.context ? before.registers : [])].filter(([id]) => !freshIds.has(id)),
          ...[...registers].filter(([id]) => freshIds.has(id)),
        ]),
        cashiers: new Map([
          ...[...(before.context === reads.context ? before.cashiers : [])].filter(([id]) => !freshIds.has(id)),
          ...[...cashiers].filter(([id]) => freshIds.has(id)),
        ]),
        tendered: new Map([
          ...[...(before.context === reads.context ? before.tendered : [])].filter(([id]) => !freshIds.has(id)),
          ...[...tendered].filter(([id]) => freshIds.has(id)),
        ]),
        thumbnails: new Map([
          ...[...(before.context === reads.context ? before.thumbnails : [])].filter(([id]) => !freshIds.has(id)),
          ...[...thumbnails].filter(([id]) => freshIds.has(id)),
        ]),
        fulfilments: new Map([
          ...[...(before.context === reads.context ? before.fulfilments : [])].filter(([id]) => !freshIds.has(id)),
          ...[...fulfilments].filter(([id]) => freshIds.has(id)),
        ]),
        unsettled: new Map([
          ...[...(before.context === reads.context ? before.unsettled : [])].filter(([id]) => !freshIds.has(id)),
          ...[...unsettled].filter(([id]) => freshIds.has(id)),
        ]),
        byId: new Map([...(before.context === reads.context ? before.byId : []), ...fresh]) }));
    }, (error: unknown) => {
      if (reads.live && error instanceof ConnectorUnauthorizedError && error.code === 'unauthorized') onRefused();
    });
  }, []);
  // Shows a note the store just saved without waiting for a read. The same function until the store or token changes;
  // one from an earlier store or token does nothing.
  const showSavedNote = useCallback((id: string, note: string | null) => {
    const reads = billingReads.current;
    if (!reads.live || reads.context !== context) return;
    reads.noteSaved.set(id, reads.sent);
    setBilling((before) => {
      const current = before.context === context ? before : noRowDetails(context);
      return { ...current, notes: new Map([...current.notes, [id, note]]) };
    });
  }, [context]);

  useEffect(() => {
    const current = ++request.current;
    const listOrders = connector.listOrders;
    setMoreFailed(false);
    setLoading(true);
    if (!listOrders) {
      setFailure('other');
      setLoading(false);
      return;
    }
    const filterQuery = orderFiltersQuery(filters, 'device');
    const readPage = (page: number, perPage: number) => listOrders(!debounced || filters.registerId || filters.customerId === GUEST_CUSTOMER.value || /\D/.test(debounced) ||
      (EIGHT_DIGIT_RECEIPT_REFERENCE.test(debounced) &&
        (registerContext.capabilities?.pluginContract ?? 0) >= RECEIPT_REFERENCE_PLUGIN_CONTRACT)
      ? registerContext : context, {
      page, perPage, ...(debounced ? { search: debounced } : {}),
      ...filterQuery });
    const wholeStore = !debounced && Object.keys(filterQuery).length === 0;
    readPage(page, STORE_ORDERS_PER_PAGE).then((answer) => {
      if (current !== request.current) return;
      if (wholeStore) setUnfiltered({ context, total: answer.total });
      setResult((before) => page === 1 || !before
        ? { orders: answer.orders, hasMore: answer.hasMore, total: answer.total, unreadable: answer.unreadable ?? 0, pages: page }
        // A sale between offset reads can push a listed order onto the next page.
        : { orders: [...before.orders, ...answer.orders.filter((order) => !before.orders.some((listed) => listed.id === order.id))],
          hasMore: answer.hasMore, total: answer.total,
          unreadable: before.unreadable + (answer.unreadable ?? 0), pages: page });
      setRefused(false);
      setFailure(null);
      setLoading(false);
      readBilling(answer.orders.map((order) => order.id));

      resumePass();
    }, (error: unknown) => {
      if (current !== request.current) return;
      setLoading(false);
      if (error instanceof ConnectorUnauthorizedError && error.code === 'unauthorized') {
        setRefused(true);
        unauthorized.current();
        return;
      }
      if (page > 1 && !(error instanceof ConnectorUnauthorizedError)) {
        setMoreFailed(true);
        resumePass();
        return;
      }
      // The login lacks the right. Retry cannot help, so the screen's own refresh asks for the first page again.
      if (error instanceof ConnectorUnauthorizedError) {
        setFailure('forbidden');
        pass.current = () => setPaging((before) => ({ ...before, page: 1, attempt: before.attempt + 1 }));
        return;
      }
      setFailure(error instanceof CustomerServiceError && error.code === 'network' ? 'network' : 'other');
    });

    function resumePass() {
      const refusePass = () => {
        if (current !== request.current || !pass.current) return;
        pass.current = null;
        unauthorized.current();
      };
      pass.current = async () => {
        const list = listed.current;
        if (!list || refreshing.current) return;
        refreshing.current = true;
        try {
          const pages = Math.min(4, // listOrders reads 100 orders at most.
            Math.max(list.pages, Math.ceil((list.orders.length + list.unreadable) / STORE_ORDERS_PER_PAGE)));
          const fresh = await readPage(1, pages * STORE_ORDERS_PER_PAGE);
          if (current !== request.current || !pass.current) return;
          if (wholeStore) setUnfiltered({ context, total: fresh.total });
          if (leavesGap(list, fresh)) setMoreFailed(false);
          setResult(before => before && withPagesReread(before, fresh, pages));
          readBilling(fresh.orders.map(order => order.id), refusePass);
        } catch (error) {
          if (error instanceof ConnectorUnauthorizedError && error.code === 'unauthorized') refusePass();
        } finally {
          refreshing.current = false;
        }
      };
    }
    // A late answer after a newer request, or after the screen closes, is dropped.
    return () => { ++request.current; pass.current = null; };
  }, [connector, context, registerContext, debounced, filters, page, appliedCount, attempt, readBilling]);

  const wasActive = useRef(active);
  useEffect(() => {
    const returning = !wasActive.current;
    wasActive.current = active;
    if (!active) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    const tick = () => pass.current?.();
    const start = () => { timer = setInterval(tick, STORE_ORDERS_REFRESH_MS); };
    if (AppState.currentState === 'active') {
      if (returning) tick();
      start();
    }
    const listener = AppState.addEventListener('change', state => {
      if (state !== 'active') {
        clearInterval(timer);
        timer = undefined;
      } else if (timer === undefined) {
        tick();
        start();
      }
    });
    return () => { clearInterval(timer); listener.remove(); };
  }, [active]);

  // A repeated read can move the next page either way, so a new attempt asks even when its number is the last one's.
  const nextPage = (result?.pages ?? 0) + 1;
  const loadMore = useCallback(() => setPaging({ query, page: nextPage, attempt: attempt + 1 }), [query, nextPage, attempt]);
  const retry = useCallback(() => setPaging({ query, page: 1, attempt: attempt + 1 }), [query, attempt]);
  // The list and its filters can change while Sync waits for the order.
  const currentList = useRef({ result, status: filters.status, retry });
  useLayoutEffect(() => {
    currentList.current = { result, status: filters.status, retry };
  }, [result, filters.status, retry]);
  // null: could not read; undefined: the store answered that it has no such order.
  const refresh = useCallback(async (id: string): Promise<StoreOrder | null | undefined> => {
    if (!connector.getOrders) return null;
    const reads = billingReads.current;
    let orders: StoreOrder[];
    try {
      orders = await connector.getOrders(registerContext, [id]);
    } catch (error) {
      if (reads.live && error instanceof ConnectorUnauthorizedError && error.code === 'unauthorized') unauthorized.current();
      return null;
    }
    const order = orders.find(item => item.id === id);
    if (!reads.live) return null;
    if (!order) return undefined;
    setResult(before => before?.orders.some(item => item.id === id)
      ? { ...before, orders: before.orders.map(item => item.id === id ? order : item) } : before);
    const list = currentList.current;
    if (list.status !== undefined && order.status !== list.status && list.result?.orders.some(item => item.id === id)) {
      list.retry();
    }
    readBilling([id]);
    return order;
  }, [connector, registerContext, readBilling]);
  const storeTotal = unfiltered?.context === context ? unfiltered.total : undefined;
  return {
    refused, refresh, showSavedNote,
    orders: result?.orders ?? [], loaded: result !== null, hasMore: !!result?.hasMore,
    total: storeTotal !== undefined && result?.total !== undefined ? Math.max(storeTotal, result.total) : result?.total,
    // v2's pending searching state is never shown for Load more.
    searching: loading && page === 1 && (result?.orders.length ?? 0) > 0,
    loadingMore: loading && page > 1 && (result?.orders.length ?? 0) > 0,
    searchPending: search.trim() !== '' && result !== null && page === 1 && result.orders.length === 0 &&
      (search.trim() !== debounced || loading),
    unreadable: result?.unreadable ?? 0, loading, failure, moreFailed, loadMore, retryMore: loadMore, retry, filterFields,
    billing: billing.context === context ? billing.byId : NO_BILLING,
    addresses: billing.context === context ? billing.addresses : NO_ADDRESSES,
    editable: billing.context === context ? billing.editable : NO_EDITABLE,
    paymentKinds: billing.context === context ? billing.kinds : NO_KINDS,
    notes: billing.context === context ? billing.notes : NO_NOTES,
    phones: billing.context === context ? billing.phones : NO_NOTES,
    modified: billing.context === context ? billing.modified : NO_NOTES,
    paid: billing.context === context ? billing.paid : NO_NOTES,
    shipping: billing.context === context ? billing.shipping : NO_BILLING,
    registers: billing.context === context ? billing.registers : NO_BILLING,
    cashiers: billing.context === context ? billing.cashiers : NO_NOTES,
    tendered: billing.context === context ? billing.tendered : NO_TENDERED,
    thumbnails: billing.context === context ? billing.thumbnails : NO_THUMBNAILS,
    fulfilments: billing.context === context ? billing.fulfilments : NO_NOTES,
    unsettled: billing.context === context ? billing.unsettled : NO_UNSETTLED,
  };
}

// Reread the open order with capabilities for refund lines at contract 6, and for sold figures and returned quantities
// at 7 even without a till refund. Until the first read arrives or if it fails, the form refuses any missing figures on the
// list copy. A failed reread keeps the last good read, so an open refund form keeps the cashier's entries (#647).
// A list copy whose lines changed (an edit in Medusa Admin) reads again, as another refund does.
// `fromThisCopy`: the read in use was started while the list copy had the live figures it has now (withSoldFigures).
export function useStoreOrderWithRefundLines(session: Session, storeOrder: StoreOrder | null, appliedCount: number) {
  const connector = useMemo(() => createPosConnector(), []);
  const id = storeOrder?.id;
  const refundCount = storeOrder?.refunds.length ?? 0;
  const contract = session.capabilities?.pluginContract ?? 0;
  const wanted = !!id && (contract >= PARTIAL_REFUND_PLUGIN_CONTRACT || (refundCount > 0 && contract >= REFUND_LINES_PLUGIN_CONTRACT));
  const linesKey = storeOrder ? liveLinesKey(storeOrder) : '';
  const key = `${id}\n${refundCount}\n${appliedCount}\n${linesKey}`;
  const [read, setRead] = useState<{ order?: StoreOrder; linesKey: string }>({ linesKey: '' });
  const [status, setStatus] = useState<{ id: string; details: 'loading' | 'failed' }>();
  const [retries, setRetries] = useState(0);
  useEffect(() => {
    const getOrders = connector.getOrders;
    if (!wanted || !id || !getOrders) return;
    const controller = new AbortController();
    setStatus({ id, details: 'loading' });
    getOrders({ connectorId: connector.id, baseUrl: session.baseUrl, headers: authHeaders(session.token),
      capabilities: session.capabilities, fetch: readFetch, signal: controller.signal }, [id]).then((orders) => {
      if (controller.signal.aborted) return;
      setRead({ order: orders.find((order) => order.id === id), linesKey });
      setStatus(undefined);
    }, () => {
      // The last good read stays; the store refuses an offer it has since outdated (amount_mismatch / quantity_exceeds).
      if (!controller.signal.aborted) setStatus({ id, details: 'failed' });
    });
    // A newer read aborts this one, and its late answer is dropped.
    return () => controller.abort();
  }, [connector, wanted, id, key, session.baseUrl, session.token, session.capabilities, retries]);
  const order = wanted && storeOrder && read.order?.id === storeOrder.id ? read.order : storeOrder;
  const details = wanted && status?.id === id && order?.refunds.some(refund => !refund.lines) ? status.details : undefined;
  return { order, fromThisCopy: order === read.order && read.linesKey === linesKey, details, retry: () => setRetries(n => n + 1) };
}
