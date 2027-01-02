import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { ScrollView, useWindowDimensions, View } from 'react-native';
import { AppText as Text } from '../components/app-text';
import { Redirect, router, Stack, useLocalSearchParams, usePathname } from 'expo-router';
import { Path } from 'react-native-svg';
import { Button, Card, createSvgIcon, Dialog, DialogContent, DialogTitle, IconButton, Loader, SearchIcon, SearchInput, Tabs, TabsContent, TabsList, TabsTrigger, Text as ButtonText, Tooltip, TooltipContent, TooltipTrigger, XIcon } from '@tallyui/components';
import { ConnectorUnauthorizedError, CustomerServiceError, type Customer, type CustomerPage, type SyncContext } from '@tallyui/core';
import { AreaAccountButton, FrameMenuButton, useFrameMenu } from '../components/app-frame';
import { CatalogueSyncButton } from '../components/catalogue-sync-button';
import { CustomerAddLayout } from '../components/customer-add-layout';
import { CUSTOMER_GONE, CUSTOMER_LOAD_FAILED, CUSTOMER_LOADING } from '../components/customer-address-dialog';
import { CustomerColumnsButton } from '../components/customer-columns-settings';
import { useDiscardQuestion } from '../components/discard-question';
import { CustomerEditor, NETWORK_ERROR_TEXT } from '../components/customer-editor';
import { CustomerSavedToast, useCustomerSavedToast } from '../components/customer-saved-toast';
import { CustomersTable, DEFAULT_CUSTOMER_SORT, isCustomerSortField, PHONE_BREAKPOINT } from '../components/customers-table';
import { EmptyState } from '../components/empty-state';
import { ListSkeleton } from '../components/list-skeleton';
import { OfflineMark } from '../components/offline-mark';
import { RecordJsonView } from '../components/record-json-view';
import { RefreshFailedToast } from '../components/refresh-failed-toast';
import { StripHeightContext } from '../components/store-refused';
import { useAreaSort } from '../lib/area-sort';
import { loadCustomerAddresses } from '../lib/customer-billing';
import { useCustomerColumns } from '../lib/customer-columns';
import { readFetch } from '../lib/limited-fetch';
import { CustomerGoneError, saveCustomerEdits } from '../lib/save-customer-edits';
import { saveNewCustomer } from '../lib/save-new-customer';
import { authHeaders, createPosConnector } from '../lib/pos-connector';
import { useSession } from '../lib/session-context';
import { useAreaState } from '../lib/area-state';
import { useListPlace } from '../lib/list-place';
import { heldSettings } from '../lib/held-settings';
import { defaultStorage, type Session } from '../lib/session';
import { loadCachedSettings } from '../lib/store-settings';
import { useAddressStep } from '../lib/use-address-step';
import { useNetworkOnline } from '../lib/use-network-online';

export const SEARCH_HINT = 'Search by name, email or phone.';
// The connector's own cap.
export const CUSTOMERS_PAGE_SIZE = 50;
export const LOADING_CUSTOMERS_TEXT = 'Loading customers…';
export const NO_CUSTOMERS_TEXT = 'No customers yet';
export const NO_CUSTOMERS_DESCRIPTION = 'Customers you add, and anyone who buys from you, will appear here.';
export const SEARCHING_TEXT = 'Searching…';
export const NO_MATCH_TEXT = (query: string) => `No customers match “${query}”`;
export { NETWORK_ERROR_TEXT };
export const SEARCH_ERROR_TEXT = "Couldn't search customers. Try again.";
export const LOAD_ERROR_TEXT = "Couldn't load customers. Try again.";
const errorText = (error: unknown, query: string) => error instanceof CustomerServiceError && error.code === 'network' ? NETWORK_ERROR_TEXT
  : query.trim() ? SEARCH_ERROR_TEXT : LOAD_ERROR_TEXT;

// v2's add-customer glyph, tabler's `user-plus`.
const UserPlusIcon = createSvgIcon('UserPlusIcon', () => <><Path d="M8 7a4 4 0 1 0 8 0a4 4 0 0 0 -8 0" />
  <Path d="M16 19h6" /><Path d="M19 16v6" /><Path d="M6 21v-2a4 4 0 0 1 4 -4h4" /></>);

export default function CustomersScreen() {
  const { session, reportUnauthorized } = useSession();
  // v2's Customers has no title bar on a wide window; a phone keeps the header for the drawer's Menu.
  const openMenu = useFrameMenu();
  if (!session) return <Redirect href="/login" />;
  return <>
    <Stack.Screen options={{ title: 'Customers', headerShown: !!openMenu, headerLeft: () => <FrameMenuButton />, headerRight: () => <View className="pr-4"><AreaAccountButton /></View> }} />
    <CustomersSearch session={session} onUnauthorized={reportUnauthorized} />
  </>;
}

function CustomersSearch({ session, onUnauthorized }: { session: Session; onUnauthorized: () => void }) {
  const phone = useWindowDimensions().width < PHONE_BREAKPOINT;
  const connector = useMemo(() => createPosConnector(), []);
  const context = useMemo<SyncContext>(() => ({ connectorId: connector.id, baseUrl: session.baseUrl,
    headers: authHeaders(session.token), fetch: readFetch }), [connector.id, session.baseUrl, session.token]);
  const [query, setQuery] = useAreaState(session, 'customers.query', '');
  const [{ customers, total }, setList] = useState<CustomerPage>({ customers: [] });
  const [listMessage, setMessage] = useState<string | null>(connector.searchCustomersPage ? LOADING_CUSTOMERS_TEXT : SEARCH_HINT);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState<'more' | 'refresh' | 'search' | null>(null);
  const searching = loading === 'search';
  const [pageError, setPageError] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  // The last row shown can go because its customer is gone from the store.
  const message = listMessage ?? (customers.length || total || loading ? null : query.trim() ? NO_MATCH_TEXT(query) : NO_CUSTOMERS_TEXT);
  // The search the rows were loaded for; null once they are cleared.
  const loadedQuery = useRef<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [editing, setEditing] = useState<Customer | 'new' | null>(null);
  const { customerId } = useLocalSearchParams();
  const pathname = usePathname();
  const [restoreId, setRestoreId] = useState(() =>
    typeof customerId === 'string' && customerId && connector.getCustomer && connector.updateCustomer ? customerId : null);
  const [restoreMessage, setRestoreMessage] = useState<string>(CUSTOMER_LOADING);
  const [restoreAttempt, setRestoreAttempt] = useState(0);
  const restoreRefused = useRef(false);
  const [tab, setTab] = useState('view');
  const request = useRef(0);
  const keepListOnRead = useRef<'refresh' | 'search' | null>(null);
  // The first read, search or refresh under way, as the kind of the read that would replace it.
  const reading = useRef<'refresh' | 'search' | null>(null);
  // Customers created here, so Load more can tell that one landed while it waited.
  const added = useRef(0);
  const lastScrollY = useRef(0);
  const requestedFor = useRef<Customer[] | null>(null);
  const editorSession = useRef<{ current: Customer | null } | null>(restoreId ? { current: null } : null);
  const columns = useCustomerColumns(heldSettings, session.baseUrl, session.email);
  const [sort, setSort] = useAreaSort(heldSettings, session.baseUrl, 'customers', DEFAULT_CUSTOMER_SORT, isCustomerSortField);
  // Without a header the sign-in / refused strip lies over the top of the screen (as on the Sale screen).
  const topInset = useContext(StripHeightContext);
  const openMenu = useFrameMenu();
  const toast = useCustomerSavedToast();
  const openCustomerId = restoreId ?? (editing && editing !== 'new' ? editing.id : null);
  const step = useAddressStep({ path: '/customers', active: pathname === '/customers', keys: ['customerId'],
    open: !!openCustomerId, onStep: params => {
      const id = params?.customerId;
      if (!id) {
        if (openCustomerId) endEditor();
      } else if (id !== openCustomerId && connector.getCustomer && connector.updateCustomer) {
        editorSession.current = { current: null };
        setEditing(null);
        setTab('view');
        setRestoreMessage(CUSTOMER_LOADING);
        setRestoreId(id);
      }
    } });

  useEffect(() => {
    if (!restoreId || !connector.getCustomer) return;
    setRestoreMessage(CUSTOMER_LOADING);
    let live = true;
    connector.getCustomer(context, restoreId).then((customer) => {
      if (!live) return;
      if (!customer) {
        setRestoreMessage(CUSTOMER_GONE);
        return;
      }
      setEditing(customer);
      setRestoreId(null);
    }, (error) => {
      if (!live) return;
      setRestoreMessage(CUSTOMER_LOAD_FAILED);
      restoreRefused.current = error instanceof ConnectorUnauthorizedError && error.code === 'unauthorized';
      if (restoreRefused.current) onUnauthorized();
    });
    return () => { live = false; };
  }, [restoreId, restoreAttempt]);

  useEffect(() => {
    const current = ++request.current;
    const keep = keepListOnRead.current;
    keepListOnRead.current = null;
    const pendingMessage = query.trim() ? SEARCHING_TEXT : connector.searchCustomersPage ? LOADING_CUSTOMERS_TEXT : SEARCH_HINT;
    if (!keep) {
      loadedQuery.current = null;
      setList({ customers: [] });
      setMessage(pendingMessage);
    }
    setLoading(keep);
    setRefreshError(null);
    setPageError(null);
    setFailed(false);
    const searchCustomers = connector.searchCustomers;
    if ((!query.trim() && !connector.searchCustomersPage) || !searchCustomers) return;
    reading.current = keep ?? 'refresh';
    const timer = setTimeout(async () => {
      try {
        const answer = connector.searchCustomersPage
          ? await connector.searchCustomersPage(context, query.trim(), { limit: CUSTOMERS_PAGE_SIZE, page: 1 })
          : { customers: await searchCustomers(context, query.trim(), { limit: CUSTOMERS_PAGE_SIZE }) };
        if (current !== request.current) return;
        reading.current = null;
        setPage(1);
        loadedQuery.current = query.trim();
        setLoading(null);
        setList(answer);
        setMessage(answer.customers.length ? null : query.trim() ? NO_MATCH_TEXT(query) : NO_CUSTOMERS_TEXT);
      } catch (error) {
        if (current !== request.current) return;
        reading.current = null;
        setLoading(null);
        if (error instanceof ConnectorUnauthorizedError && error.code === 'unauthorized') {
          if (keep === 'search') {
            loadedQuery.current = null;
            setList({ customers: [] });
            setMessage(pendingMessage);
          }
          onUnauthorized();
          return;
        }
        if (keep === 'refresh' && customers.length && loadedQuery.current === query.trim()) {
          requestedFor.current = null;
          setRefreshError(errorText(error, query));
          return;
        }
        setFailed(true);
        loadedQuery.current = null;
        setList({ customers: [] });
        setMessage(errorText(error, query));
      }
    }, 250);
    return () => { clearTimeout(timer); ++request.current; reading.current = null; };
  }, [connector, context, query, onUnauthorized, attempt]);

  const online = useNetworkOnline();
  const wasOnline = useRef(online);
  // When the network comes back, press Retry for a list, its next page or an opened customer that couldn't load.
  // A read refused because of the sign-in is not repeated.
  useEffect(() => {
    const returned = online && !wasOnline.current;
    wasOnline.current = online;
    if (!returned) return;
    if (failed) setAttempt((previous) => previous + 1);
    else if (pageError && !reading.current) void loadMore();
    if (restoreId && restoreMessage === CUSTOMER_LOAD_FAILED && !restoreRefused.current) setRestoreAttempt((previous) => previous + 1);
  }, [online]);

  // The answer of a read under way may be from before the save: drop it at once, not at the next render, and ask again.
  function readAgainAfterSave() {
    if (!reading.current) return;
    ++request.current;
    keepListOnRead.current = reading.current;
    setAttempt((previous) => previous + 1);
  }

  async function loadMore() {
    if (!connector.searchCustomersPage || loading) return;
    const current = request.current;
    const addedBefore = added.current;
    requestedFor.current = customers;
    setLoading('more');
    setPageError(null);
    try {
      const answer = await connector.searchCustomersPage(context, query.trim(), { limit: CUSTOMERS_PAGE_SIZE, page: page + 1 });
      if (current !== request.current) return;
      const landed = added.current !== addedBefore;
      setList((list) => {
        const rows = new Map(list.customers.map((customer) => [customer.id, customer]));
        for (const customer of answer.customers) if (!rows.has(customer.id)) rows.set(customer.id, customer);
        // The answer's total may be from before the new customer.
        return { customers: [...rows.values()], total: landed ? Math.max(answer.total ?? 0, list.total ?? 0) : answer.total };
      });
      setPage(page + 1);
    } catch (error) {
      if (current !== request.current) return;
      if (error instanceof ConnectorUnauthorizedError && error.code === 'unauthorized') onUnauthorized();
      else setPageError(errorText(error, query));
    } finally {
      if (current === request.current) setLoading(null);
    }
  }

  function endEditor() {
    setRestoreId(null);
    editorSession.current = null;
    setEditing(null);
  }

  const { ask, question, onUnsavedChange } = useDiscardQuestion(editing === 'new' ? 'new' : openCustomerId ?? undefined,
    'customer-discard', finishEditor, false, 'close', editing === 'new');
  const closeEditor = () => ask('close');
  function finishEditor() {
    if (openCustomerId) {
      router.setParams({ customerId: undefined });
      step.close();
    }
    endEditor();
  }

  const hasMore = total !== undefined && customers.length < total;
  const unread = message === LOADING_CUSTOMERS_TEXT || message === SEARCHING_TEXT || message === SEARCH_HINT;
  const place = useListPlace(session, 'customers.place', query, { list: customers, loadMore,
    state: unread || searching ? 'wait' : message || pageError ? 'stop' : loading ? 'loading' : hasMore ? 'more' : 'end' });
  if (!connector.searchCustomers) return <Text>Customers aren't available for this store.</Text>;
  const noMatch = !failed && query.trim() !== '' && message === NO_MATCH_TEXT(query);
  const toolbar = (
    <View className="flex-row items-center gap-2 px-4 pb-2" style={{ paddingTop: 16 + topInset }}>
      <OfflineMark testID="customers-offline" />
      <SearchInput className="flex-1" value={query} onChangeText={(text) => {
        keepListOnRead.current = !message && (text.trim() || connector.searchCustomersPage) ? 'search' : null;
        setQuery(text);
      }} placeholder="Search customers"
        accessibilityLabel="Search customers" testID="customers-search" />
      {connector.createCustomer && <Tooltip>
        <TooltipTrigger asChild>
          <IconButton testID="customers-add" accessibilityLabel="Add customer"
            onPress={() => { editorSession.current = { current: null }; setRestoreId(null); setEditing('new'); }}><UserPlusIcon /></IconButton>
        </TooltipTrigger>
        <TooltipContent><ButtonText>Add new customer</ButtonText></TooltipContent>
      </Tooltip>}
      <CustomerColumnsButton {...columns} reset={() => {
        // v2 resets the sort along with the columns.
        columns.reset();
        setSort(DEFAULT_CUSTOMER_SORT);
      }} />
      {!openMenu && <AreaAccountButton />}
    </View>);
  const emptyState = message ? (
    <View className={phone ? 'flex-1 items-center justify-center' : 'items-center'}>
      {noMatch ? <View className="items-center gap-2">
        <SearchIcon size={32} className="text-muted-foreground" />
        <Text testID="customers-no-match" className="text-sm text-foreground">{message}</Text>
        <Button variant="ghost" size="sm" testID="customers-clear-search" onPress={() => setQuery('')}>
          <ButtonText className="text-muted-foreground">Clear search</ButtonText>
        </Button>
      </View> : failed ? <View className="items-center gap-2">
        <Text className="text-sm text-muted-foreground" accessibilityRole="alert">{message}</Text>
        <Button variant="outline" testID="customers-retry" accessibilityLabel="Retry loading customers"
          onPress={() => setAttempt((previous) => previous + 1)}><ButtonText>Retry</ButtonText></Button>
      </View> : message === NO_CUSTOMERS_TEXT ? <EmptyState testID="customers-empty" title={NO_CUSTOMERS_TEXT} description={NO_CUSTOMERS_DESCRIPTION} />
        : message === LOADING_CUSTOMERS_TEXT ? <ListSkeleton testID="customers-loading" label={LOADING_CUSTOMERS_TEXT} />
        : <Text className="text-sm text-muted-foreground">{message}</Text>}
    </View>) : null;
  const list = (
    <ScrollView testID="customers-list" className={searching ? 'flex-1 opacity-60' : 'flex-1'}
      scrollEventThrottle={16} {...place}
      onScroll={(event) => {
        const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
        const previousY = lastScrollY.current;
        lastScrollY.current = contentOffset.y;
        if (place.onScroll(event) || contentOffset.y <= previousY || !hasMore || loading || pageError) return;
        const remaining = contentSize.height - contentOffset.y - layoutMeasurement.height;
        if (remaining > layoutMeasurement.height * 0.1 || requestedFor.current === customers) return;
        loadMore();
      }}>
      <CustomersTable sort={sort} onSortChange={setSort} customers={message ? [] : customers} emptyState={emptyState} columns={columns.settings} order={columns.order} onOpen={connector.updateCustomer ? (customer) => {
        editorSession.current = { current: null };
        setRestoreId(null);
        setTab('view');
        setEditing(customer);
        step.open();
        router.setParams({ customerId: customer.id });
      } : undefined} />
      {(hasMore || !!pageError) && <View className="gap-2 px-4 py-3">
        {loading === 'more' && <Loader size="sm" className="self-center" testID="customers-loading-more" />}
        {pageError && <Text accessibilityRole="alert" className="text-sm text-muted-foreground">{pageError}</Text>}
        {hasMore && <Button variant="outline" className="self-center" testID="customers-load-more"
          disabled={!!loading} onPress={loadMore}><ButtonText>Load more</ButtonText></Button>}
      </View>}
    </ScrollView>);
  return <View className="flex-1 bg-background" role="main" aria-label="Customers">
    {toolbar}
    {searching && <View testID="customers-searching-line" className="h-0.5 bg-primary" />}
    {phone ? emptyState ?? list : <Card testID="customers-table-card" className="mx-4 flex-1 overflow-hidden">{list}</Card>}
    <View testID="customers-footer" className="flex-row items-center justify-end gap-1 px-4 py-2">
      {total !== undefined && <Text testID="customers-count" className="text-sm text-muted-foreground">
        {`Showing ${customers.length.toLocaleString()} of ${total.toLocaleString()}`}</Text>}
      <CatalogueSyncButton testID="customers-refresh" accessibilityLabel="Refresh customers" syncing={loading === 'more' || loading === 'refresh'}
        menuTestIDs={{ sync: 'customers-sync-now', clear: 'customers-clear-refresh' }} onSync={() => {
        if (!connector.searchCustomersPage && !query.trim()) return;
        keepListOnRead.current = !message || total !== undefined ? 'refresh' : null;
        setAttempt((previous) => previous + 1);
      }} onClearAndRefresh={() => { setQuery(''); setAttempt((previous) => previous + 1); }} />
    </View>
    <Dialog open={editing !== null || restoreId !== null} onOpenChange={(open) => { if (!open) closeEditor(); }}>
      {/* v2's size="xl" is w-160 (40rem). */}
      <DialogContent testID="customer-editor" side="right" className="flex-col gap-4 max-w-[40rem]">
        <View className="flex-row items-center justify-between">
          <DialogTitle>{restoreId ? 'Edit Customer' : editing && editing !== 'new' ? `Edit ${editing.name}` : 'Add Customer'}</DialogTitle>
          <IconButton testID="customer-editor-x" accessibilityLabel="Close" className="h-11 w-11" onPress={closeEditor}>
            <View className="text-foreground"><XIcon size={24} /></View>
          </IconButton>
        </View>
        {restoreId ? <><Text accessibilityRole={restoreMessage === CUSTOMER_LOAD_FAILED ? 'alert' : undefined}
          className={restoreMessage === CUSTOMER_LOAD_FAILED ? 'text-sm text-destructive' : 'text-sm text-muted-foreground'}>
          {restoreMessage}</Text>
          {restoreMessage === CUSTOMER_LOAD_FAILED && <Button variant="outline" testID="customer-load-retry"
            onPress={() => setRestoreAttempt(restoreAttempt + 1)}><ButtonText>Retry</ButtonText></Button>}
        </> : <Tabs value={tab} onValueChange={setTab}>
        {editing && editing !== 'new' && <View className="flex-row">
          <TabsList className="flex-1 flex-row">
            <TabsTrigger value="view" testID="customer-editor-tab-view" className="flex-1"><ButtonText>View</ButtonText></TabsTrigger>
            <TabsTrigger value="json" testID="customer-editor-tab-json" className="flex-1"><ButtonText>JSON</ButtonText></TabsTrigger>
          </TabsList>
        </View>}
        {editing !== null && <CustomerEditor onUnsavedChange={onUnsavedChange} key={editing === 'new' ? 'new' : editing.id}
          layout={editing === 'new' ? (parts) => <CustomerAddLayout {...parts} onCancel={closeEditor} />
            : ({ form, message, save }) => <View role="tabpanel" className="flex-1 gap-4" style={tab === 'json' ? { display: 'none' } : undefined}>
              <ScrollView testID="customer-form-scroll" className="flex-1" keyboardShouldPersistTaps="handled">{form}</ScrollView>
              {message}
              <View className="flex-row justify-end gap-2">
                <Button variant="outline" testID="customer-close" onPress={closeEditor}><ButtonText>Close</ButtonText></Button>
                {save}
              </View>
            </View>}
          defaultCountry={loadCachedSettings(defaultStorage(), session.baseUrl)?.location.countryCode}
          loadAddresses={editing === 'new' ? undefined : () => loadCustomerAddresses(context, editing.id)}
          customer={editing === 'new' ? null : editing} onUnauthorized={onUnauthorized} save={async (values, billing, shipping, unanswered) => {
            const created = editorSession.current!;
            if (editing === 'new') {
              let create = !created.current;
              const customer = await saveNewCustomer({ create: (input) => connector.createCustomer!(context, input),
                update: connector.updateCustomer && ((id, patch) => connector.updateCustomer!(context, id, patch)) },
                values, billing, shipping, created, (saved) => {
                // Called again once the address is saved: that is not another customer.
                if (create) ++added.current;
                create = false;
                setList((list) => list.customers.some((customer) => customer.id === saved.id)
                  ? { ...list, customers: list.customers.map((customer) => customer.id === saved.id ? saved : customer) }
                  : { customers: [saved, ...list.customers], total: list.total === undefined ? undefined : list.total + 1 });
                setMessage(null);
                setFailed(false);
                readAgainAfterSave();
              }, unanswered);
              toast.show(customer.name);
            } else {
              const updated = await saveCustomerEdits((id, patch) => connector.updateCustomer!(context, id, patch),
                editing, values, billing, shipping, connector.getCustomer && ((id) => connector.getCustomer!(context, id)), unanswered)
                .catch((error) => {
                  if (error instanceof CustomerGoneError) {
                    setList((list) => list.customers.some((customer) => customer.id === editing.id)
                      ? { customers: list.customers.filter((customer) => customer.id !== editing.id), total: list.total && list.total - 1 } : list);
                    readAgainAfterSave();
                  }
                  throw error;
                });
              if (updated) {
                setList((list) => ({ ...list, customers: list.customers.map((customer) => customer.id === editing.id ? updated : customer) }));
                readAgainAfterSave();
                toast.show(updated.name);
              }
            }
            if (editorSession.current === created) finishEditor();
          }} saveLabel={editing === 'new' ? 'Add Customer' : undefined} optionalDetails />}
        {editing && editing !== 'new' && <TabsContent value="json" asChild>
          <ScrollView className="flex-1"><RecordJsonView record={editing} testID="customer-editor-json" /></ScrollView>
        </TabsContent>}
        </Tabs>}
      </DialogContent>
    </Dialog>
    {question}
    {refreshError && <View pointerEvents="box-none" className="absolute inset-x-0 top-2 items-center">
      <RefreshFailedToast testID="customers-refresh-failed" title="Couldn't refresh." description={refreshError} />
    </View>}
    {toast.name && <View pointerEvents="box-none" className="absolute inset-x-0 top-2 items-center px-2">
      <CustomerSavedToast name={toast.name} />
    </View>}
  </View>;
}
