import { useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { Pressable, ScrollView, useWindowDimensions, View } from 'react-native';
import { Redirect, Stack } from 'expo-router';
import { ConnectorUnauthorizedError } from '@tallyui/core';
import { Button, Card, ExternalLinkIcon, IconButton, PlusIcon, SearchIcon, SearchInput, Text as ButtonText, Tooltip, TooltipContent, TooltipTrigger } from '@tallyui/components';
import { AreaAccountButton, FrameMenuButton, useFrameMenu } from '../components/app-frame';
import { AppText as Text } from '../components/app-text';
import { CatalogueSyncButton } from '../components/catalogue-sync-button';
import { CouponColumnsButton } from '../components/coupon-columns-settings';
import { CouponFilterBar } from '../components/coupon-filter-bar';
import { CouponsTable } from '../components/coupons-table';
import { EmptyState } from '../components/empty-state';
import { ListSkeleton } from '../components/list-skeleton';
import { OfflineMark } from '../components/offline-mark';
import { PHONE_BREAKPOINT } from '../components/orders-table';
import { RefreshFailedToast } from '../components/refresh-failed-toast';
import { StripHeightContext } from '../components/store-refused';
import { useCouponColumns } from '../lib/coupon-columns';
import { activeCouponFilters, filterCoupons, type CouponFilters } from '../lib/coupon-filters';
import { heldSettings } from '../lib/held-settings';
import { medusaAdminPromotionUrl, medusaAdminUrl, openMedusaAdmin } from '../lib/medusa-admin';
import { COUPON_LIST_PLUGIN_CONTRACT, COUPON_PAGE_PLUGIN_CONTRACT, COUPON_STATUS_PLUGIN_CONTRACT, readPluginInfoSummary } from '../lib/plugin-contract';
import { matchesWords } from '../lib/search-words';
import { useSession } from '../lib/session-context';
import { useAreaState } from '../lib/area-state';
import { useListPlace } from '../lib/list-place';
import { useNetworkOnline } from '../lib/use-network-online';
import type { Session } from '../lib/session';
import { readCouponListing, readCouponPage, type CouponListing } from '../lib/store-coupons';

export const LOADING_COUPONS_TEXT = 'Loading coupons…';
export const PLUGIN_TOO_OLD_TEXT = "This store's MedusaPOS plugin can't list coupons. Update the plugin on the store.";
export const COUPONS_ERROR_TEXT = "Couldn't load the store's coupons.";
export const NO_COUPONS_TEXT = 'No active coupons';
export const NO_STORE_COUPONS_TEXT = 'No coupons yet';
export const NO_COUPONS_DESCRIPTION = 'Coupons you create in Medusa Admin will appear here.';
export const NO_MATCH_TEXT = (query: string) => `No coupons match “${query}”`;
export const NO_FILTER_MATCH_TEXT = 'No coupons match these filters';
export const NO_MATCH_YET_TEXT = 'No matches so far. There are more coupons to load.';
// Medusa's way: promotions are made in Admin, so the till's list is read-only.
export const ADMIN_NOTE_TEXT = 'Coupons are created and edited in Medusa Admin.';

type List = { state: 'loading' } | { state: 'too-old' } | { state: 'error' } |
  { state: 'ready'; query: string; coupons: CouponListing[]; count: number; truncated: boolean; nextOffset: number; exhausted: boolean };

// v2's read-only Coupons area lists all store codes on contract 17 and till-usable codes on older plugins.
export default function CouponsScreen() {
  const { session } = useSession();
  // No title bar on a wide window; a phone keeps the header for the drawer's Menu.
  const openMenu = useFrameMenu();
  if (!session) return <Redirect href="/login" />;
  return <>
    <Stack.Screen options={{ title: 'Coupons', headerShown: !!openMenu, headerLeft: () => <FrameMenuButton />,
      headerRight: () => <View className="pr-4"><AreaAccountButton /></View> }} />
    <CouponsList session={session} />
  </>;
}

function CouponsList({ session }: { session: Session }) {
  const { reportUnauthorized } = useSession();
  const phone = useWindowDimensions().width < PHONE_BREAKPOINT;
  const columns = useCouponColumns(heldSettings, session.baseUrl, session.email);
  const [contract, setContract] = useState<number | null>(session.capabilities?.pluginContract ?? null);
  const [list, setList] = useState<List>({ state: 'loading' });
  const [storeTotal, setStoreTotal] = useState<{ count: number; truncated: boolean } | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const keepOnFailure = useRef(false);
  const [reads, setReads] = useState(0);
  const [query, setQuery] = useAreaState(session, 'coupons.query', '');
  const [filters, setFilters] = useAreaState<CouponFilters>(session, 'coupons.filters', {});
  const request = useRef(0);
  const paged = contract !== null && contract >= COUPON_PAGE_PLUGIN_CONTRACT;
  const needle = query.trim();
  const serverQuery = paged ? needle : '';
  const [pageQuery, setPageQuery] = useState('');
  const [unauthorizedQuery, setUnauthorizedQuery] = useState<string | null>(null);
  const [more, setMore] = useState<'idle' | 'loading' | 'error'>('idle');
  const requestedFor = useRef<CouponListing[] | null>(null);
  const lastScrollY = useRef(0);
  // Without a header the sign-in / refused strip lies over the top of the screen (as on the Sale screen).
  const topInset = useContext(StripHeightContext);
  const openMenu = useFrameMenu();

  useEffect(() => { setStoreTotal(null); }, [session]);
  useEffect(() => { requestedFor.current = null; }, [needle, reads, filters]);

  useEffect(() => {
    if (contract !== null) return;
    let live = true;
    setList({ state: 'loading' });
    // null is an inconclusive read (offline, a timeout, a non-2xx): an error with Retry, not "plugin too old".
    readPluginInfoSummary(session).then((summary) => {
      if (!live) return;
      if (summary.contract === null) setList({ state: 'error' });
      else setContract(summary.contract);
    });
    return () => { live = false; };
  }, [contract, session, reads]);

  useEffect(() => {
    if (serverQuery === pageQuery) return;
    if (refreshing && list.state === 'ready' && list.query === pageQuery) {
      ++request.current;
      setRefreshing(false);
    }
    const timer = setTimeout(() => setPageQuery(serverQuery), 300);
    return () => clearTimeout(timer);
  }, [serverQuery, pageQuery]);

  useEffect(() => {
    if (contract === null) return;
    if (contract < COUPON_LIST_PLUGIN_CONTRACT) { setList({ state: 'too-old' }); return; }
    const current = ++request.current;
    const keep = keepOnFailure.current;
    keepOnFailure.current = false;
    setRefreshFailed(false);
    // A refresh keeps the loaded list on screen until the new one arrives.
    setUnauthorizedQuery(null);
    setRefreshing(list.state === 'ready');
    setMore('idle');
    setList((prev) => prev.state === 'ready' ? prev : { state: 'loading' });
    const result = paged
      ? readCouponPage(session, contract, { q: pageQuery, offset: 0 }).then(page =>
        page && { ...page, exhausted: page.nextOffset === page.offset })
      : readCouponListing(session, contract).then(listing =>
        listing && { ...listing, count: listing.coupons.length, nextOffset: listing.coupons.length, exhausted: true });
    result.then((answer) => {
      if (current !== request.current) return;
      setRefreshing(false);
      if (answer && !pageQuery) setStoreTotal({ count: answer.count, truncated: answer.truncated });
      if (!answer && keep) setRefreshFailed(true);
      else setList(answer ? { state: 'ready', query: pageQuery, ...answer } : { state: 'error' });
    }, (error) => {
      if (current !== request.current) return;
      setRefreshing(false);
      if (error instanceof ConnectorUnauthorizedError && error.code === 'unauthorized') {
        setUnauthorizedQuery(pageQuery);
        setList(prev => prev.state === 'ready' && prev.coupons.length ? prev : { state: 'error' });
        reportUnauthorized();
      } else if (keep) setRefreshFailed(true);
      else setList({ state: 'error' });
    });
    return () => { ++request.current; };
  }, [contract, session, reads, paged, pageQuery, reportUnauthorized]);

  const readAgain = (q = query) => {
    keepOnFailure.current = q === query && list.state === 'ready' && list.query === serverQuery && list.coupons.length > 0;
    setPageQuery(paged ? q.trim() : '');
    setReads((count) => count + 1);
  };
  const online = useNetworkOnline();
  const wasOnline = useRef(online);
  // When the network comes back, press Retry for a list, or its next page, that couldn't load. After a refused sign-in, signing in reads it.
  useEffect(() => {
    const returned = online && !wasOnline.current;
    wasOnline.current = online;
    if (returned && list.state === 'error' && unauthorizedQuery === null) readAgain();
    else if (returned && more === 'error' && canLoadMore) void loadMore();
  }, [online]);
  const loaded = list.state === 'ready' ? list.coupons : [];
  const hasMore = paged && list.state === 'ready' && !list.exhausted && list.nextOffset < list.count;
  const canLoadMore = hasMore && more !== 'loading' && !refreshing && pageQuery === needle && list.query === needle;
  const loadMore = async () => {
    if (!paged || list.state !== 'ready') return;
    requestedFor.current = loaded;
    const current = ++request.current;
    setMore('loading');
    let page;
    try { page = await readCouponPage(session, contract, { q: needle, offset: list.nextOffset }); }
    catch (error) {
      if (current !== request.current) return;
      if (error instanceof ConnectorUnauthorizedError && error.code === 'unauthorized') {
        setMore('idle');
        reportUnauthorized();
      } else setMore('error');
      return;
    }
    if (current !== request.current) return;
    if (!page) { setMore('error'); return; }
    if (!needle) setStoreTotal({ count: page.count, truncated: page.truncated });
    const ids = new Set(loaded.map(coupon => coupon.id));
    setList({ state: 'ready', query: list.query, ...page, exhausted: page.nextOffset === page.offset,
      coupons: loaded.concat(page.coupons.filter(coupon => !ids.has(coupon.id))) });
    setMore('idle');
  };
  const place = useListPlace(session, 'coupons.place', JSON.stringify([query, filters]), { list: loaded, loadMore,
    state: list.state === 'loading' || pageQuery !== serverQuery || (list.state === 'ready' && list.query !== serverQuery) ? 'wait'
      : list.state !== 'ready' || more === 'error' ? 'stop' : more === 'loading' || refreshing ? 'loading' : hasMore ? 'more' : 'end' });
  const scrollerRef = useCallback((scroller: ScrollView | null) => { lastScrollY.current = 0; place.ref(scroller); }, [place]);
  const searched = !paged && needle ? loaded.filter((coupon) => matchesWords(needle, [coupon.code, coupon.label])) : loaded;
  const shown = filterCoupons(searched, filters);
  const pendingSearch = paged && list.state === 'ready' && needle !== list.query && needle !== unauthorizedQuery;
  const searching = pendingSearch && shown.length > 0;
  const filtered = activeCouponFilters(filters) > 0;
  const centred = (children: ReactNode) => <View className={phone ? 'flex-1 items-center justify-center gap-2 px-6' : 'items-center gap-2 px-6'}>{children}</View>;

  let body: ReactNode = null;
  const allCodes = contract !== null && contract >= COUPON_STATUS_PLUGIN_CONTRACT;
  if (list.state === 'loading') body = <ListSkeleton testID="coupons-loading" label={LOADING_COUPONS_TEXT} />;
  else if (list.state === 'too-old') body = centred(<Text testID="coupons-too-old" className="text-center text-sm text-muted-foreground">{PLUGIN_TOO_OLD_TEXT}</Text>);
  else if (list.state === 'error') body = centred(<>
    <Text testID="coupons-error" accessibilityRole="alert" className="text-sm text-muted-foreground">{COUPONS_ERROR_TEXT}</Text>
    <Button variant="outline" testID="coupons-retry" onPress={() => readAgain()}><ButtonText>Retry</ButtonText></Button>
  </>);
  else if (pendingSearch && shown.length === 0) body = centred(<Text testID="coupons-searching" className="text-sm text-muted-foreground">Searching…</Text>);
  else if (loaded.length === 0 && !serverQuery && !hasMore) body = centred(<EmptyState testID="coupons-empty" title={allCodes ? NO_STORE_COUPONS_TEXT : NO_COUPONS_TEXT} description={NO_COUPONS_DESCRIPTION} />);
  else if (shown.length === 0) body = centred(<>
    <SearchIcon size={32} className="text-muted-foreground" />
    <Text testID="coupons-no-match" className="text-sm text-foreground">{hasMore ? NO_MATCH_YET_TEXT : filtered ? NO_FILTER_MATCH_TEXT : NO_MATCH_TEXT(query.trim())}</Text>
    {(filtered || needle !== '') && <Button variant="ghost" size="sm" testID={filtered ? 'coupons-clear-filters' : 'coupons-clear-search'}
      onPress={() => { setQuery(''); if (filtered) setFilters({}); }}>
      <ButtonText className="text-muted-foreground">{filtered ? 'Clear filters' : 'Clear search'}</ButtonText>
    </Button>}
  </>);
  const scroller = <ScrollView testID="coupons-list" className={searching ? 'flex-1 opacity-60' : 'flex-1'}
    scrollEventThrottle={16} {...place} ref={scrollerRef}
    onScroll={(event) => {
      const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
      const previousY = lastScrollY.current;
      lastScrollY.current = Math.max(0, contentOffset.y);
      if (place.onScroll(event) || contentOffset.y <= previousY || !canLoadMore || more === 'error' || requestedFor.current === loaded) return;
      const remaining = contentSize.height - contentOffset.y - layoutMeasurement.height;
      if (remaining < layoutMeasurement.height * 0.1) void loadMore();
    }}>
    <CouponsTable coupons={shown} emptyState={body} columns={allCodes ? columns.settings : { ...columns.settings, usage: false }}
      order={columns.order}
      onFilterType={type => setFilters(current => ({ ...current, type }))}
      onOpen={(coupon) => openMedusaAdmin(medusaAdminPromotionUrl(session.baseUrl, coupon.id!))} />
    {hasMore && <View className="items-center gap-2 py-2">
      <Button variant="outline" testID="coupons-load-more" onPress={loadMore}
        disabled={!canLoadMore}>
        <ButtonText>{more === 'loading' ? 'Loading…' : 'Load more'}</ButtonText>
      </Button>
      {more === 'error' && <Text testID="coupons-load-more-error" accessibilityRole="alert" className="text-sm text-muted-foreground">{COUPONS_ERROR_TEXT}</Text>}
    </View>}
  </ScrollView>;
  const table = <>
    {searching && <View testID="coupons-searching-line" className="h-0.5 bg-primary" />}
    {scroller}
  </>;

  return <View className="flex-1 bg-background" role="main" aria-label="Coupons">
    <View className="flex-row items-center gap-2 px-4 pb-2" style={{ paddingTop: 16 + topInset }}>
      <OfflineMark testID="coupons-offline" />
      <SearchInput className="flex-1" value={query} onChangeText={setQuery} placeholder="Search coupons"
        accessibilityLabel="Search coupons" testID="coupons-search" />
      <Tooltip>
        <TooltipTrigger asChild>
          <IconButton testID="coupons-add" accessibilityLabel="Add coupon in Medusa Admin"
            onPress={() => openMedusaAdmin(medusaAdminUrl(session.baseUrl, 'promotionsCreate'))}><PlusIcon /></IconButton>
        </TooltipTrigger>
        <TooltipContent><ButtonText>Add coupon in Medusa Admin</ButtonText></TooltipContent>
      </Tooltip>
      <CouponColumnsButton {...columns} />
      {!openMenu && <AreaAccountButton />}
    </View>
    {list.state === 'ready' && (loaded.length > 0 || list.query !== '') && <View className="px-4 pb-2"><CouponFilterBar value={filters} onChange={setFilters} showStatus={allCodes} /></View>}
    {phone ? (hasMore ? table : body ?? table) : <Card testID="coupons-table-card" className="mx-4 flex-1 overflow-hidden">{table}</Card>}
    {list.state === 'ready' && <View testID="coupons-footer" className="flex-row items-center gap-2 border-t border-border px-4 py-2">
      <View className="flex-1 flex-row items-center gap-2">
        <Text testID="coupons-admin-note" className="text-sm text-muted-foreground">{ADMIN_NOTE_TEXT}</Text>
        <Pressable testID="coupons-admin-link" accessibilityRole="link" accessibilityLabel="Open coupons in Medusa Admin"
          className="-my-3 min-h-11 flex-row items-center gap-1" onPress={() => openMedusaAdmin(medusaAdminUrl(session.baseUrl, 'promotions'))}>
          <Text className="text-sm text-primary">Open</Text>
          <ExternalLinkIcon size={14} className="text-primary" />
        </Pressable>
      </View>
      <Text testID="coupons-count" className="text-sm text-muted-foreground">
        {`Showing ${shown.length.toLocaleString()} of ${Math.max(storeTotal?.count ?? 0, list.count).toLocaleString()}${storeTotal?.truncated || list.truncated ? '+' : ''}`}</Text>
      <CatalogueSyncButton testID="coupons-refresh" accessibilityLabel="Refresh coupons" syncing={refreshing}
        menuTestIDs={{ sync: 'coupons-sync-now', clear: 'coupons-clear-refresh' }} onSync={() => readAgain()}
        onClearAndRefresh={() => { setQuery(''); setFilters({}); readAgain(''); }} />
    </View>}
    {refreshFailed && <View pointerEvents="box-none" className="absolute inset-x-0 top-2 items-center">
      <RefreshFailedToast testID="coupons-refresh-failed" title="Couldn't refresh."
        description="The list is unchanged. Check your connection and try again." />
    </View>}
  </View>;
}
