import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { ScrollView, Text, View, useWindowDimensions } from 'react-native';
import { Redirect, router, Stack, useLocalSearchParams, usePathname, type Href } from 'expo-router';
import { Button, Loader, OrderFilterBar, SearchIcon, SearchInput, Text as ButtonText } from '@tallyui/components';
import type { StoreOrder } from '@tallyui/core';
import { getDeviceId, needsAttention, type OrderFilterValue, type PosOrder } from '@tallyui/pos';
import { AreaAccountButton, FrameMenuButton, frameStep, useFrameMenu } from '../components/app-frame';
import { CatalogueSyncButton } from '../components/catalogue-sync-button';
import { EmptyState } from '../components/empty-state';
import { orderPillIcon } from '../components/filter-chip-icons';
import { ListSkeleton } from '../components/list-skeleton';
import { OFFLINE_MARK, OfflineMark, useStoreOffline } from '../components/offline-mark';
import { OrderColumnsButton } from '../components/order-columns-settings';
import { OrderDetailSheet } from '../components/order-detail-sheet';
import { OrderNotFoundSheet } from '../components/order-not-found-sheet';
import { useAppliedRefundCount } from '../components/order-refund-dialog';
import { canMarkHandled, OrdersTable, PHONE_BREAKPOINT } from '../components/orders-table';
import { RefreshFailedToast } from '../components/refresh-failed-toast';
import { RefundChecksBlock } from '../components/refund-checks-block';
import { ScanToast, useScanToast } from '../components/scan-toast';
import { StoreOrderDetailSheet } from '../components/store-order-detail-sheet';
import { StripHeightContext } from '../components/store-refused';
import { useOutboxContext } from '../lib/outbox-context';
import { useOlderSales } from '../lib/older-sales';
import { mergeSales, useOutstandingSales } from '../lib/outstanding-sales';
import { useSession } from '../lib/session-context';
import { useAreaState } from '../lib/area-state';
import { useListPlace } from '../lib/list-place';
import { defaultStorage, REGISTER_ID_KEY, type Session } from '../lib/session';
import { loadCashierNames } from '../lib/cashiers';
import { useTillName } from '../lib/till-name';
import { formatOrderDate } from '../lib/format-date';
import { heldSettings } from '../lib/held-settings';
import { refundsCollection } from '../lib/order-store';
import { readFetch } from '../lib/limited-fetch';
import { useOrderColumns } from '../lib/order-columns';
import { useEditOrders } from '../lib/order-edit-permission';
import { customerPillOptions, useOrderCustomerSearch, type CustomerOption } from '../lib/order-customer-search';
import { DEFAULT_ORDER_SORT, useOrderSort } from '../lib/order-sort';
import { filterOrders, GUEST_CUSTOMER, orderFilterOptions } from '../lib/order-filters';
import { GUEST_ORDERS_PLUGIN_CONTRACT, ORDER_NOTE_PLUGIN_CONTRACT, REGISTER_NAMES_PLUGIN_CONTRACT } from '../lib/plugin-contract';
import { withNoteEdit } from '../lib/order-note';
import { mergeOrderRows, useStoreOrders, useStoreOrderWithRefundLines, type OrdersRow } from '../lib/store-orders';
import { useStoreRefundStamps } from '../lib/store-refund-stamps';
import { orderPhone, orderViewAddresses, storeNoteOf, storeOrderTableCells } from '../lib/orders-table';
import { authHeaders, createPosConnector } from '../lib/pos-connector';
import { useReceiptEmailQueue, useReceiptEmailQueueDrain } from '../lib/receipt-email-queue';
import { useRefundChecks, type RefundCheck } from '../lib/refund-checks';
import { readRegisterNames, registerLabels, type RegisterNames } from '../lib/register-names';
import { requestReopen } from '../lib/reopen-order';
import { requestTillReopen, resumeTillSale } from '../lib/till-reopen';
import { playScanFeedback } from '../lib/scan-feedback';
import { useScannerSettings } from '../lib/scanner-settings';
import { useAddressStep } from '../lib/use-address-step';
import { useDeviceScans } from '../lib/use-device-scans';
import { useNetworkOnline } from '../lib/use-network-online';
import { useWedgeScan, useWedgeScanField } from '../lib/use-wedge-scan';

export const ORDERS_LOADING_TEXT = 'Loading orders…';
export const ORDERS_SEARCHING_TEXT = 'Searching…';
export const ORDERS_EMPTY_TEXT = 'No orders yet';
export const ORDERS_EMPTY_DESCRIPTION = 'Sales you take will appear here.';
export const ORDERS_NO_MATCH_TEXT = 'No orders match these filters';
export const ORDERS_OFFLINE_TEXT = "Can't reach the store. Showing this till's sales.";
export const ORDERS_OFFLINE_MARK = OFFLINE_MARK;
export const ORDERS_FAILED_TEXT = "Couldn't load the store's orders. Showing this till's sales.";
export const ORDERS_FORBIDDEN_TEXT = "Your account isn't allowed to read the store's orders. Ask the store owner to update the POS roles. Showing this till's sales.";

export default function OrdersScreen() {
  const { session, reportUnauthorized } = useSession();
  if (!session) return <Redirect href="/login" />;
  return <StoreWideOrders session={session} onUnauthorized={reportUnauthorized} />;
}

// While a sheet stays open on an id, it keeps the last copy the list had for it: page 1 read again after a sale or refund
// applies, or on Refresh, may no longer list that order, and losing it would close the sheet or unmount its refund form
// with the cashier's entries (#647). A new id or a closed sheet starts fresh.
function useKeptWhileOpen(id: string | null, found: StoreOrder | null): StoreOrder | null {
  const [kept, setKept] = useState<{ id: string; order: StoreOrder } | null>(null);
  const next = id ? (found ? { id, order: found } : kept?.id === id ? kept : null) : null;
  if (next?.id !== kept?.id || next?.order !== kept?.order) setKept(next);
  return next?.order ?? null;
}

// v2's Orders: every order in the store, newest first, under this till's sales that haven't reached it yet.
function StoreWideOrders({ session, onUnauthorized }: { session: Session; onUnauthorized: () => void }) {
  const networkOnline = useNetworkOnline();
  const storeOnline = !useStoreOffline();
  const editOrders = useEditOrders(session);
  const [orderEdits, setOrderEdits] = useState(0);
  const columns = useOrderColumns(heldSettings, session.baseUrl, session.email);
  const [sort, setSort] = useOrderSort(heldSettings, session.baseUrl);
  const { width } = useWindowDimensions();
  const { recent, requeue, flush, markAttentionHandled, state, orders: localOrders } = useOutboxContext();
  const outstanding = useOutstandingSales();
  const connector = useMemo(() => createPosConnector(), []);
  const context = useMemo(() => ({ connectorId: connector.id, baseUrl: session.baseUrl, headers: authHeaders(session.token) }),
    [connector.id, session.baseUrl, session.token]);
  // Order edits stay on `context`: no answer in time doesn't say whether a write was done. `emailReceipt` has its own limit.
  const readContext = useMemo(() => ({ ...context, fetch: readFetch }), [context]);
  const send = (orderId: string, email: string, clientEmailId?: string) => connector.emailReceipt!(context, orderId, email, { clientEmailId });
  const emailQueue = useReceiptEmailQueue(defaultStorage(), session.baseUrl);
  const drain = useReceiptEmailQueueDrain(storeOnline && !!connector.emailReceipt, recent.filter(order => order.serverRefs?.orderId).length,
    emailQueue.some(row => row.status === 'pending'), { storage: defaultStorage(), baseUrl: session.baseUrl, now: Date.now, onUnauthorized, send,
      resolveOrderId: async id => (await localOrders?.findOne(id).exec())?.serverRefs?.orderId });
  const receiptEmail = connector.emailReceipt ? { online: storeOnline, send, drain, onUnauthorized } : undefined;
  const cashierNames = useMemo(() => ({ ...loadCashierNames(defaultStorage(), session.baseUrl),
    ...(session.name ? { [session.email]: session.name } : {}) }), [session.baseUrl, session.email, session.name]);
  const [search, setSearch] = useAreaState(session, 'orders.search', '');
  // v2: "On the Products and Orders screens, a scan goes into that screen's search box".
  const { settings: scannerSettings } = useScannerSettings(defaultStorage(), session.baseUrl, session.email);
  const pathname = usePathname();
  const onScan = (code: string) => { playScanFeedback(scannerSettings, 'success'); setSearch(code); };
  const scanToast = useScanToast();
  const onTooShort = (code: string) => scanToast.show({ kind: 'too-short', code, minChars: scannerSettings.minChars });
  const onSearchKeyPress = useWedgeScanField(scannerSettings, onScan, onTooShort);
  const canFilterGuests = (session.capabilities?.pluginContract ?? 0) >= GUEST_ORDERS_PLUGIN_CONTRACT;
  const [savedFilters, setFilters] = useAreaState<OrderFilterValue>(session, 'orders.filters', {});
  const filters = !canFilterGuests && savedFilters.customerId === GUEST_CUSTOMER.value
    ? { ...savedFilters, customerId: undefined } : savedFilters;
  if (filters !== savedFilters) setFilters(filters);
  const { saleId, orderId, view: addressView } = useLocalSearchParams();
  const [openId, setOpenId] = useState(() => typeof saleId === 'string' && saleId ? saleId : null);
  const [openStoreId, setOpenStoreId] = useState(() => !openId && typeof orderId === 'string' && orderId ? orderId : null);
  const restoring = useRef<string | null>(null);
  const openingCheck = useRef<Promise<StoreOrder | null | undefined> | null>(null);
  const [busyPaymentId, setBusyPaymentId] = useState<string>();
  const [failedPaymentId, setFailedPaymentId] = useState<string>();
  const [checkMissing, setCheckMissing] = useState(false);
  const [openFailed, setOpenFailed] = useState(false);
  const restoreRefused = useRef(false);
  useEffect(() => { setOpenFailed(false); }, [search, filters]);
  const cancelCheck = () => {
    openingCheck.current = null;
    setBusyPaymentId(undefined);
  };
  const clearOpenFeedback = () => {
    cancelCheck();
    setFailedPaymentId(undefined);
    setCheckMissing(false);
    setOpenFailed(false);
  };
  const [restoreMiss, setRestoreMiss] = useState<'missing' | 'failed' | null>(connector.getOrders ? null : 'failed');
  // As in WCPOS v2, a receipt has its own address, so a reload shows it again. Read once, on load: a change of view inside
  // the sheet writes the address only, since a new initialView resets the sheet.
  const [initialView, setInitialView] = useState<'detail' | 'receipt'>(openId && addressView === 'receipt' ? 'receipt' : 'detail');
  // As in v2, the browser's Back closes an order opened from the list, and Forward shows it again.
  const step = useAddressStep({ path: '/orders', active: pathname === '/orders', keys: ['saleId', 'orderId'],
    open: !!(openId || openStoreId), onStep: params => {
      const view = params?.view === 'receipt' ? 'receipt' : 'detail';
      if (params?.saleId) onOpen(params.saleId, view);
      else if (params?.orderId) {
        showStoreOrder(params.orderId, view);
        // A search since may have dropped it from the list, so it is read as after a reload.
        if (checkedOrder?.id !== params.orderId && !store.orders.some(order => order.id === params.orderId)) restore(params.orderId);
      } else if (openId || openStoreId) onClose();
    } });
  const onReceiptChange = (showing: boolean) => router.setParams({ view: showing ? 'receipt' : undefined });
  const onOpen = (id: string, view: 'detail' | 'receipt' = 'detail') => {
    restoring.current = null;
    clearOpenFeedback();
    setOpenStoreId(null);
    setInitialView(view);
    setOpenId(id);
    step.open();
    router.setParams({ saleId: id, orderId: undefined, view: view === 'receipt' ? view : undefined });
  };
  const showSale = () => {
    cancelCheck();
    step.leave(() => { const to = frameStep('orders', 'sale'); if (to) router[to.method](to.href as Href); });
  };
  const onReceipt = (id: string) => onOpen(id, 'receipt');
  const [checkedOrder, setCheckedOrder] = useState<StoreOrder | null>(null);
  const [storeInitialView, setStoreInitialView] = useState<'detail' | 'receipt'>(openStoreId && addressView === 'receipt' ? 'receipt' : 'detail');
  const showStoreOrder = (id: string, view: 'detail' | 'receipt') => {
    restoring.current = null;
    clearOpenFeedback();
    setOpenId(null);
    setStoreInitialView(view);
    setOpenStoreId(id);
    step.open();
    router.setParams({ orderId: id, saleId: undefined, view: view === 'receipt' ? view : undefined });
  };
  const onOpenStore = (order: StoreOrder, view: 'detail' | 'receipt' = 'detail') => showStoreOrder(order.id, view);
  const onReceiptStore = (order: StoreOrder) => onOpenStore(order, 'receipt');
  const onClose = () => {
    restoring.current = null;
    cancelCheck();
    setOpenId(null);
    setOpenStoreId(null);
    router.setParams({ saleId: undefined, orderId: undefined, view: undefined });
    step.close();
  };
  const onReopen = (order: StoreOrder) => {
    // The Sale screen takes the request and starts the new sale; Orders goes back to it as the rail does.
    requestReopen(order, session.baseUrl);
    setOpenId(null);
    setOpenStoreId(null);
    showSale();
  };
  // A sale reaching the store, or a refund the store applied, changes this count, and the store's first page is read again
  // to list it: the refund form reads what is left of each line from the store's copy.
  const appliedRefunds = useAppliedRefundCount(refundsCollection(localOrders));
  const appliedSales = useMemo(() => recent.filter((order) => order.syncStatus === 'applied').length, [recent]);
  const appliedCount = appliedSales + appliedRefunds;
  const refundChecks = useRefundChecks(session, appliedCount);
  const store = useStoreOrders(session, search, filters, appliedCount + orderEdits, () => {
    if (restoring.current) restoreRefused.current = true;
    onUnauthorized();
  }, pathname === '/orders');
  // An older sale of this till is not in `recent`, but is still its own sale. `appliedSales` above must not count these:
  // they come from the store's list, so counting them would load it again.
  const saleIds = useMemo(() => [...store.orders.map(order => order.clientOrderId), openId].filter(id => id != null), [store.orders, openId]);
  const older = useOlderSales(localOrders, recent, saleIds);
  const ownSales = useMemo(() => mergeSales(recent, older), [recent, older]);
  // One object per session: the Edit tab reads the order again whenever its connector changes.
  const editsNote = (session.capabilities?.pluginContract ?? 0) >= ORDER_NOTE_PLUGIN_CONTRACT;
  const { showSavedNote } = store;
  const editConnector = useMemo(() => editsNote && connector.orderEdit
    ? { ...connector, orderEdit: withNoteEdit(connector.orderEdit,
      { baseUrl: session.baseUrl, token: session.token }, undefined, showSavedNote) } : connector,
    [connector, editsNote, session.baseUrl, session.token, showSavedNote]);
  const onOpenCheck = (check: RefundCheck) => {
    setFailedPaymentId(undefined);
    const listed = store.orders.find(order => order.id === check.orderId);
    if (listed) return onOpenStore(listed);
    const request = store.refresh(check.orderId);
    openingCheck.current = request;
    setBusyPaymentId(check.paymentId);
    request.then(order => {
      if (openingCheck.current !== request) return;
      cancelCheck();
      if (order === null) setFailedPaymentId(check.paymentId);
      else if (order === undefined) setCheckMissing(true);
      else { setCheckedOrder(order); onOpenStore(order); }
    });
  };
  const local = useMemo(() => orderFilterOptions(recent, store.orders), [recent, store.orders]);
  // After a refused sign-in the next one's orders are awaited.
  const ordersRead = !store.refused && (store.loaded || store.failure !== null);
  const pickedCustomer = !!filters.customerId && filters.customerId !== GUEST_CUSTOMER.value;
  const customerSearch = useOrderCustomerSearch(connector, readContext, store.filterFields.includes('customerId'), networkOnline, onUnauthorized,
    ordersRead && !local.customer.length && !pickedCustomer, canFilterGuests);
  const onFilterCustomer = store.filterFields.includes('customerId')
    ? (id: string) => setFilters((current) => ({ ...current, customerId: id })) : undefined;
  const onFilterStatus = store.filterFields.includes('status')
    ? (status: string) => setFilters((current) => ({ ...current, status })) : undefined;
  const onFilterRegister = store.filterFields.includes('registerId')
    ? (id: string) => setFilters((current) => ({ ...current, registerId: id })) : undefined;
  const [registerId] = useState(() => getDeviceId(defaultStorage(), REGISTER_ID_KEY));
  const { tillName } = useTillName(defaultStorage(), session.baseUrl);
  const [registerNames, setRegisterNames] = useAreaState<RegisterNames | null>(session, 'orders.registerNames', null);
  const readsNames = pathname === '/orders' && networkOnline
    && (session.capabilities?.pluginContract ?? 0) >= REGISTER_NAMES_PLUGIN_CONTRACT;
  useEffect(() => {
    if (!readsNames) return;
    const controller = new AbortController();
    void readRegisterNames(session, onUnauthorized, controller.signal).then(names => {
      if (names && !controller.signal.aborted) setRegisterNames(names);
    });
    return () => controller.abort();
  }, [readsNames, session.baseUrl, session.token]);
  const registerLabel = useMemo(() => registerLabels(registerId, tillName, registerNames), [registerId, tillName, registerNames]);
  const [seenRegisters, setSeenRegisters] = useAreaState<string[]>(session, 'orders.registers', []);
  useEffect(() => {
    const ids = new Set(seenRegisters);
    for (const id of store.registers.values()) {
      if (id !== null) ids.add(id);
    }
    if (ids.size > seenRegisters.length) setSeenRegisters([...ids]);
  }, [store.registers, seenRegisters, setSeenRegisters]);
  // An empty list on return can't supply the selected customer's name.
  const [customer, setCustomer] = useAreaState<CustomerOption | undefined>(session, 'orders.customer', undefined);
  const options = useMemo(() => {
    const id = filters.customerId;
    const known = id ? [local.customer.find(option => option.value === id), customerSearch.optionOf(id), customer?.value === id ? customer : undefined] : [];
    const picked = id === GUEST_CUSTOMER.value ? GUEST_CUSTOMER : id ? { value: id, label: known.find(Boolean)?.label ?? id, email: known.find(option => option?.email)?.email } : undefined;
    const ids = new Set([registerId, ...seenRegisters]);
    if (filters.registerId) ids.add(filters.registerId);
    const register = [...ids].map(value => ({ value, label: registerLabel(value) }));
    return { ...local, customer: customerPillOptions(local.customer, customerSearch.query, customerSearch.found, picked, customerSearch.more, canFilterGuests), register };
  }, [local, canFilterGuests, filters.customerId, customer, customerSearch.query, customerSearch.found, customerSearch.more, customerSearch.optionOf,
    registerId, seenRegisters, registerLabel, filters.registerId]);
  const selected = options.customer.find(option => option.value === filters.customerId);
  if (selected?.value !== customer?.value || selected?.label !== customer?.label || selected?.secondaryLabel !== customer?.email) {
    setCustomer(selected && { value: selected.value, label: selected.label, email: selected.secondaryLabel });
  }
  const orders = useMemo(() => filterOrders(recent, search, filters, 'device'), [recent, search, filters]);
  // OrdersList's own rule: the stuck pending sales need attention too.
  const attention = useMemo(() => needsAttention(mergeSales(recent, outstanding), { stuckCommandIds: state.stuck?.commandIds }), [recent, outstanding, state.stuck]);
  const attended = useMemo(() => new Set(attention.map((order) => order.id)), [attention]);
  // Without the store, the table is this till's own sales, as before Orders went store-wide.
  const fallback = store.failure !== null;
  // The connection is back: what failed without it is read again, as its own Retry does. A refused sign-in waits for the next one.
  const wasOnline = useRef(networkOnline);
  useEffect(() => {
    const returned = networkOnline && !wasOnline.current;
    wasOnline.current = networkOnline;
    if (!returned || store.refused) return;
    if (fallback) store.retry();
    else if (store.moreFailed) store.retryMore();
  }, [networkOnline]);
  const lastScrollY = useRef(0);
  const requestedFor = useRef<typeof store.orders | null>(null);
  const [showAllAttention, setShowAllAttention] = useState(false);
  const attentionRows = useMemo<OrdersRow[]>(() => {
    let handleable = 0;
    const visible = showAllAttention ? attention : attention.filter(order => !canMarkHandled(order) || ++handleable <= 3);
    return visible.map((order) => {
      const listed = fallback ? undefined : store.orders.find(({ clientOrderId }) => clientOrderId === order.id);
      return { kind: 'local', key: order.id, order, storeId: listed?.id, storeStatus: listed?.status };
    });
  }, [attention, store.orders, fallback, showAllAttention]);
  const hiddenAttention = attention.length - attentionRows.length;
  // Once sent, a sale's billing address lives on Medusa's own field, where the Edit tab, another till or Admin changes it, so
  // the row and View show the store's. The till's row stays what was sent: it is neither rewritten nor shown differently in JSON.
  const withStoreBilling = useCallback((order: PosOrder, storeId?: string): PosOrder => {
    if (!storeId || !order.customer?.billing || !store.editable.get(storeId)?.billing) return order;
    // No address here means the order's is the shop's own, shown as none; a sale sent before order.create 11 may never have sent its own.
    const billing = store.addresses.get(storeId)?.billing ?? undefined;
    return billing || (order.sentVersion ?? 0) >= 11 ? { ...order, customer: { ...order.customer, billing } } : order;
  }, [store.editable, store.addresses]);
  const rows = useMemo<OrdersRow[]>(() => {
    if (fallback) return orders.map((order) => ({ kind: 'local', key: order.id, order }));
    return mergeOrderRows(orders.filter((order) => order.syncStatus !== 'applied' && !attended.has(order.id)), ownSales, store.orders)
      .map(row => row.kind === 'local' ? { ...row, order: withStoreBilling(row.order, row.storeId) } : row);
  }, [fallback, orders, attended, ownSales, store.orders, withStoreBilling]);
  const firstLoad = !fallback && store.loading && !store.loaded;
  const searching = !fallback && store.searching;
  const loadMore = () => {
    // More scroll events can arrive before loading renders. Each page supplies a new list.
    requestedFor.current = store.orders;
    store.loadMore();
  };
  const place = useListPlace(session, 'orders.place', JSON.stringify([search, filters]), { list: store.orders, loadMore,
    state: fallback || store.refused || store.moreFailed ? 'stop' : firstLoad || searching ? 'wait'
      : store.loading ? 'loading' : store.hasMore ? 'more' : 'end' });
  const narrowed = search.trim() !== '' || Object.values(filters).some((value) => value !== undefined);
  const hasMatchingAttention = narrowed ? filterOrders(attention, search, filters, 'device').length > 0 : attention.length > 0;
  // v2's Orders has no title bar on a wide window; a phone keeps the header for the drawer's Menu.
  const openMenu = useFrameMenu();
  // Without a header the sign-in / refused strip lies over the top of the screen (as on the Sale screen).
  const topInset = useContext(StripHeightContext);
  const openSale = ownSales.find((order) => order.id === openId) ?? outstanding.find((order) => order.id === openId) ?? null;
  const saleOrderId = openSale?.syncStatus === 'applied' ? openSale.serverRefs?.orderId : undefined;
  const listedSale = openId ? store.orders.find(order => order.clientOrderId === openId) : undefined;
  const [readSale, setReadSale] = useState<StoreOrder | null>(null);
  // The open sale whose store copy could not be read. Offline its sheet says nothing, and the screen reads again once online.
  const [unreadSale, setUnreadSale] = useState<string | null>(null);
  if (!networkOnline && unreadSale) setUnreadSale(null);
  const markUnread = (id: string, answer: StoreOrder | null | undefined) => { if (!answer) setUnreadSale(answer === null ? id : null); };
  const saleRead = useRef<{ done: boolean } | null>(null);
  const readOpenSale = (id: string, storeId: string) => {
    const read = { done: false };
    saleRead.current = read;
    store.refresh(storeId).then(order => {
      read.done = true;
      if (saleRead.current !== read) return;
      markUnread(id, order);
      if (order?.clientOrderId === id) setReadSale(order);
    });
  };
  useEffect(() => {
    setReadSale(null);
    setUnreadSale(null);
    return () => { saleRead.current = null; };
  }, [openId, saleOrderId]);
  useEffect(() => {
    if (!networkOnline) saleRead.current = null;
    if (listedSale) setReadSale(null);
    if (!openId || !saleOrderId || !networkOnline || store.loading || listedSale || readSale || saleRead.current) return;
    // Keep even a failed attempt until the sheet closes or the network returns.
    setUnreadSale(null); // From a failed Sync before this first read.
    readOpenSale(openId, saleOrderId);
  }, [openId, saleOrderId, networkOnline, store.loading, listedSale, readSale, store.refresh]);
  const openSaleStore = useKeptWhileOpen(openId, listedSale ?? (readSale?.clientOrderId === openId ? readSale : null));
  // The sheet's copy is read again with its refunds' lines, which the refund form needs and the list's read leaves out.
  const [saleSyncs, setSaleSyncs] = useState(0);
  const sheetStore = useStoreOrderWithRefundLines(session, openSaleStore, appliedCount + saleSyncs);
  const openedSale = useRef({ id: openId }); // A new object per opening: an answer from an earlier one is told apart.
  useEffect(() => { openedSale.current = { id: openId }; }, [openId]);
  // The open sale's store copy again, for Sync and after a saved edit; false when that failed.
  const rereadSale = async (id: string, storeId: string) => {
    const opened = openedSale.current;
    const order = await store.refresh(storeId); // `undefined` when the store has no such order: that is no failed read.
    const stillOpen = opened.id === id && openedSale.current === opened;
    if (order?.clientOrderId !== id) {
      if (stillOpen && saleRead.current?.done !== false) markUnread(id, order); // A read still out decides itself.
      return false;
    }
    if (!stillOpen) return true;
    // The read on opening may still be out: its older answer must not replace this one.
    saleRead.current = { done: true };
    setReadSale(order); // The effect above drops it again when the list holds the sale.
    setSaleSyncs(n => n + 1);
    return true;
  };
  const onReadStoreOrder = connector.getOrders && openId && saleOrderId && unreadSale === openId && !openSaleStore
    ? () => { if (saleRead.current?.done !== false) readOpenSale(openId, saleOrderId); } : undefined;
  // Without the store's answer on what may be edited, the form would name a wrong reason.
  const saleEditable = openSaleStore ? store.editable.get(openSaleStore.id) : undefined;
  const saleRow = openSale && { kind: 'local' as const, key: openSale.id, order: withStoreBilling(openSale, openSaleStore?.id), storeId: openSaleStore?.id };
  const listedStore = openStoreId ? store.orders.find((order) => order.id === openStoreId) : undefined;
  // The list's copy replaces an older read one, so the sheet keeps it when the list drops the order. Not null: the browser's
  // Forward would read the order again.
  useEffect(() => {
    if (listedStore && checkedOrder?.id === listedStore.id) setCheckedOrder(listedStore);
  }, [listedStore, checkedOrder]);
  const openStore = useKeptWhileOpen(openStoreId, listedStore ?? (checkedOrder?.id === openStoreId ? checkedOrder : null));
  const showNotFound = !!openStoreId && !openStore && restoreMiss === 'missing' && store.loaded && !fallback && !store.refused;
  useEffect(() => {
    if (openStore || openSale) clearOpenFeedback();
  }, [openStore?.id, openSale?.id]);
  const scansActive = pathname === '/orders' && !openSale && !openStore && !showNotFound && !checkMissing;
  useWedgeScan(scansActive, scannerSettings, onScan, onTooShort);
  useDeviceScans(scansActive, onScan);
  // Only an id from the address starts a read: on mount, or the browser's Forward. The list can supply the order first.
  const restore = (id: string) => {
    restoring.current = id;
    restoreRefused.current = false;
    setRestoreMiss(connector.getOrders ? null : 'failed');
    if (!connector.getOrders) return;
    store.refresh(id).then(order => {
      if (restoring.current !== id) return;
      if (order) setCheckedOrder(order);
      else setRestoreMiss(order === undefined ? 'missing' : 'failed');
    });
  };
  useEffect(() => { if (openStoreId && !restoring.current) restore(openStoreId); }, []);
  useEffect(() => {
    if (openStore) restoring.current = null;
    else if (restoring.current && restoreMiss && !store.loading && !showNotFound) {
      onClose();
      if (restoreMiss === 'failed' && connector.getOrders && !store.refused && !restoreRefused.current) setOpenFailed(true);
    }
  }, [openStoreId, openStore, restoreMiss, store.loading, showNotFound]);
  const tillRefundStamps = useStoreRefundStamps(session, sheetStore.order);
  const [storeSyncs, setStoreSyncs] = useState(0);
  const currentStoreId = useRef(openStoreId);
  useEffect(() => { currentStoreId.current = openStoreId; }, [openStoreId]);
  // Another till's sale (row 84) and a same-channel web order (ae13) refund from the same reread.
  const storeSheetRefund = useStoreOrderWithRefundLines(session, openStore, appliedCount + storeSyncs);
  // The stamps follow the fresher copy, so a refund made elsewhere shows its date and who made it.
  const storeRefundStamps = useStoreRefundStamps(session, storeSheetRefund.order);
  return <View className="flex-1 bg-background" role="main" aria-label="Orders">
    <Stack.Screen options={{ title: 'Orders', headerShown: !!openMenu, headerLeft: () => <FrameMenuButton />, headerRight: () => <View className="pr-4"><AreaAccountButton /></View> }} />
    <View className="flex-row items-center gap-2 px-4 pb-2" style={{ paddingTop: 16 + topInset }}>
      {/* v2 or-7: the Offline mark comes before the search. */}
      <OfflineMark testID="orders-offline" />
      <View className="min-w-0 flex-1">
        <SearchInput className={width >= PHONE_BREAKPOINT ? 'w-full max-w-[640px]' : 'w-full'}
          value={search} onChangeText={setSearch} placeholder="Search Orders"
          accessibilityLabel="Search Orders" testID="orders-search" onKeyPress={onSearchKeyPress} />
      </View>
      {width >= PHONE_BREAKPOINT && <OrderColumnsButton {...columns} reset={() => {
        // v2 resets the sort along with the columns.
        columns.reset();
        setSort(DEFAULT_ORDER_SORT);
      }} />}
      {!openMenu && <AreaAccountButton />}
    </View>
    <View className="px-4 pb-2">
      <OrderFilterBar value={filters} onChange={setFilters} fields={store.filterFields}
        onCustomerSearch={customerSearch.onSearch}
        onCustomerEndReached={customerSearch.onEndReached}
        pillIcon={orderPillIcon}
        options={options} timezone="device" testID="orders-filter-bar" />
    </View>
    <ScrollView testID="orders-scroll" className="flex-1" contentContainerClassName="grow gap-3 p-4"
      scrollEventThrottle={16} {...place}
      onScroll={(event) => {
        const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
        const previousY = lastScrollY.current;
        lastScrollY.current = contentOffset.y;
        if (place.onScroll(event) || contentOffset.y <= previousY || fallback || store.moreFailed || !store.hasMore || store.loading) return;
        const remaining = contentSize.height - contentOffset.y - layoutMeasurement.height;
        if (remaining > layoutMeasurement.height * 0.1 || requestedFor.current === store.orders) return;
        loadMore();
      }}>
      <RefundChecksBlock checks={refundChecks} busyPaymentId={busyPaymentId} failedPaymentId={failedPaymentId} onOpen={onOpenCheck} formatDate={formatOrderDate} />
      {attention.length > 0 ? <>
        <Text testID="orders-attention-title" accessibilityRole="header" className="text-xl font-semibold text-destructive">
          {attention.length === 1 ? '1 sale needs attention' : `${attention.length} sales need attention`}
        </Text>
        <OrdersTable testID="orders-attention" rows={attentionRows} billing={store.billing} notes={store.notes} modified={store.modified} paid={store.paid} shipping={store.shipping} cashiers={store.cashiers} fulfilments={store.fulfilments} onRetry={requeue} stuck={state.stuck}
          onFilterCustomer={onFilterCustomer}
          canFilterGuests={canFilterGuests}
          onFilterStatus={onFilterStatus}
          onFilterRegister={onFilterRegister}
          columns={columns.settings} order={columns.order}
          addresses={store.addresses}
          paymentKinds={store.paymentKinds}
          registers={store.registers} registerLabel={registerLabel}
          cashierNames={cashierNames}
          onHandled={markAttentionHandled}
          onReopen={async (order, options) => { await requestTillReopen(order, options); showSale(); }}
          onResume={async (order) => { await resumeTillSale(order.id); showSale(); }}
          formatDate={formatOrderDate} onOpen={onOpen} onReceipt={onReceipt} days />
        {hiddenAttention > 0 ? <Button size="sm" variant="link" className="self-start" testID="orders-attention-more"
          onPress={() => setShowAllAttention(true)}><ButtonText>{`and ${hiddenAttention} more`}</ButtonText></Button> : null}
      </> : null}
      {fallback ? <View className="flex-row items-center gap-3">
        <Text role="alert" className="text-sm text-muted-foreground">
          {store.failure === 'network' ? ORDERS_OFFLINE_TEXT : store.failure === 'forbidden' ? ORDERS_FORBIDDEN_TEXT : ORDERS_FAILED_TEXT}</Text>
        {store.failure !== 'forbidden' ? <Button size="sm" variant="outline" testID="orders-retry" accessibilityLabel="Retry loading the store's orders"
          disabled={store.loading} onPress={store.retry}><ButtonText>Retry</ButtonText></Button> : null}
      </View> : null}
      {searching ? <View testID="orders-searching-line" className="h-0.5 bg-primary" /> : null}
      <View testID="orders-table-frame" className={`${width >= PHONE_BREAKPOINT ? 'grow' : ''}${searching ? ' opacity-60' : ''}`}>
      <OrdersTable testID="orders-table" rowTestID="orders-row" rows={rows} formatDate={formatOrderDate} onOpen={onOpen} onReceipt={onReceipt}
        loadingLabel={firstLoad ? ORDERS_LOADING_TEXT : undefined}
        fill stickyHeader sort={sort} onSortChange={setSort}
        onFilterCustomer={onFilterCustomer}
        canFilterGuests={canFilterGuests}
        onFilterStatus={onFilterStatus}
        onFilterRegister={onFilterRegister}
        columns={columns.settings} order={columns.order}
        addresses={store.addresses}
        paymentKinds={store.paymentKinds}
        registers={store.registers} registerLabel={registerLabel}
        cashierNames={cashierNames}
        onOpenStore={onOpenStore} onReceiptStore={onReceiptStore} billing={store.billing} notes={store.notes} modified={store.modified} paid={store.paid} shipping={store.shipping} cashiers={store.cashiers} fulfilments={store.fulfilments} days
        // A refused first read signs the till out; it doesn't mean there are no orders.
        emptyState={firstLoad || (store.refused && !store.loaded) || (!narrowed && refundChecks.length > 0) || hasMatchingAttention ? undefined
          : !fallback && store.searchPending ? <Text testID="orders-search-pending"
            className={`text-center text-foreground${width < PHONE_BREAKPOINT ? ' py-12' : ''}`}>{ORDERS_SEARCHING_TEXT}</Text>
          : narrowed ? <View className={`items-center gap-2${width < PHONE_BREAKPOINT ? ' py-12' : ''}`}>
          <SearchIcon size={32} className="text-muted-foreground" />
          <Text testID="orders-empty" className="text-foreground">{ORDERS_NO_MATCH_TEXT}</Text>
          <Button variant="ghost" size="sm" testID="orders-clear-filters"
            onPress={() => { setSearch(''); setFilters({}); }}><ButtonText className="text-muted-foreground">Clear filters</ButtonText></Button>
        </View> : <EmptyState testID="orders-empty" title={ORDERS_EMPTY_TEXT} description={ORDERS_EMPTY_DESCRIPTION} />} />
      </View>
      {firstLoad && rows.length > 0 ? <ListSkeleton testID="orders-loading" label={ORDERS_LOADING_TEXT} /> : null}
      {!fallback && store.unreadable > 0 ? <Text testID="orders-unreadable" className="text-sm text-muted-foreground">
        {`${store.unreadable} ${store.unreadable === 1 ? 'order' : 'orders'} couldn't be read.`}</Text> : null}
      {!fallback && store.loadingMore ? <Loader size="sm" className="self-center" testID="orders-loading-more" /> : null}
      {store.moreFailed ? <View className="items-center gap-2">
        <Text role="alert" testID="orders-load-more-error">Couldn't load more orders.</Text>
        <Button variant="outline" testID="orders-load-more-retry" onPress={store.retryMore}><ButtonText>Try again</ButtonText></Button>
      </View> : !fallback && store.hasMore ? <Button variant="outline" className="self-center" testID="orders-load-more"
        disabled={store.loading} onPress={store.loadMore}><ButtonText>Load more</ButtonText></Button> : null}
    </ScrollView>
    {/* v2 or-1: the count and refresh stay below the scrolling list. */}
    {!fallback && store.loaded ? <View testID="orders-footer" className="flex-row items-center justify-end gap-1 px-4 py-2">
      {store.total !== undefined ? <Text testID="orders-count" className="text-sm text-muted-foreground tabular-nums">
        {`Showing ${store.orders.length.toLocaleString()} of ${store.total.toLocaleString()}`}</Text> : null}
      <CatalogueSyncButton testID="orders-refresh" accessibilityLabel="Refresh orders" disabled={store.loading} syncing={store.loading}
        menuTestIDs={{ sync: 'orders-sync-now', clear: 'orders-clear-refresh' }} onSync={() => { setOpenFailed(false); store.retry(); }}
        onClearAndRefresh={() => { setSearch(''); setFilters({}); }} />
    </View> : null}
    {/* Looked up in `ownSales`, not the filtered list: the sheet shows live sync status and survives a search. */}
    <OrderDetailSheet order={openSale} initialView={initialView} onReceiptChange={onReceiptChange} onClose={onClose} onReopen={onReopen}
      onRefresh={connector.getOrders ? ({ id, serverRefs }) => rereadSale(id, serverRefs!.orderId) : undefined}
      edit={editOrders && openId && openSaleStore && saleEditable ? {
        connector: editConnector, context, lock: { online: networkOnline, storageDegraded: false, rows: recent }, editable: saleEditable,
        onSaved: () => { void rereadSale(openId, openSaleStore.id); },
      } : undefined}
      tillKinds={openSaleStore ? (store.paymentKinds.get(openSaleStore.id) ?? null) : undefined}
      thumbnails={openSaleStore ? store.thumbnails.get(openSaleStore.id) : undefined}
      receiptEmail={receiptEmail}
      cashierNames={cashierNames}
      note={openSale && openSaleStore ? storeNoteOf(openSale, store.notes.get(openSaleStore.id)) : undefined}
      storeOrder={sheetStore.order} onReadStoreOrder={onReadStoreOrder} refunds={refundsCollection(localOrders)}
      refundDetails={sheetStore.details} onRetryRefundDetails={sheetStore.retry} refundsUnread={sheetStore.order === openSaleStore}
      refundStamps={tillRefundStamps}
      {...(saleRow && orderViewAddresses(saleRow, store.addresses))}
      phone={saleRow ? orderPhone(saleRow, store.phones) : undefined}
      formatDate={formatOrderDate} onRetry={requeue} onFlush={flush} stuck={state.stuck} />
    {checkMissing || showNotFound ? <OrderNotFoundSheet onClose={checkMissing ? () => setCheckMissing(false) : onClose} /> : null}
    <StoreOrderDetailSheet order={openStore} initialView={storeInitialView} onReceiptChange={onReceiptChange} onClose={onClose} formatDate={formatOrderDate}
      onSync={connector.getOrders ? async ({ id }) => {
        const order = await store.refresh(id);
        if (!order) return false;
        if (currentStoreId.current === id) {
          setCheckedOrder(order);
          setStoreSyncs(n => n + 1);
        }
        return true;
      } : undefined}
      edit={editOrders && openStore ? {
        connector: editConnector, context, lock: { online: networkOnline, storageDegraded: false, rows: recent },
        editable: store.editable.get(openStore.id) ?? { billing: false, shipping: false },
        // The list's first page may not hold this order, so a saved note reads the order itself.
        onSaved: field => { if (field === 'customerNote') void store.refresh(openStore.id); else setOrderEdits(n => n + 1); },
      } : undefined}
      receiptEmail={receiptEmail}
      refundOrder={storeSheetRefund.order} refundOrderFromThisCopy={storeSheetRefund.fromThisCopy} refunds={refundsCollection(localOrders)}
      refundDetails={storeSheetRefund.details} onRetryRefundDetails={storeSheetRefund.retry}
      refundStamps={storeRefundStamps}
      {...(openStore && orderViewAddresses({ kind: 'store', key: openStore.id, order: openStore }, store.addresses))}
      phone={openStore ? orderPhone({ kind: 'store', key: openStore.id, order: openStore }, store.phones) : undefined}
      taxIds={openStore?.customer?.taxIds}
      note={openStore ? store.notes.get(openStore.id) ?? undefined : undefined}
      cashier={openStore ? storeOrderTableCells(openStore, undefined, store.cashiers.get(openStore.id), cashierNames).cashier : undefined}
      tillKinds={openStore ? (store.paymentKinds.get(openStore.id) ?? null) : undefined} // The sheet shows the store's label until the row read names the till's kinds.
      tendered={openStore ? (store.tendered.get(openStore.id) ?? null) : undefined}
      capturedAt={openStore ? store.paid.get(openStore.id) : undefined}
      fulfilment={openStore ? store.fulfilments.get(openStore.id) : undefined}
      thumbnails={openStore ? store.thumbnails.get(openStore.id) : undefined}
      onReopen={onReopen} />
    <View pointerEvents="box-none" className="absolute inset-x-0 top-2 items-center gap-2 px-2">
      {openFailed && <RefreshFailedToast testID="orders-open-failed" title="Couldn't open the order." description="Try again in a moment." />}
      {scanToast.toast ? <ScanToast toast={scanToast.toast} /> : null}
    </View>
  </View>;
}
