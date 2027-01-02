import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Platform, Pressable, ScrollView, useWindowDimensions, View } from 'react-native';
import { AppText as Text } from '../components/app-text';
import { Redirect, router, Stack, useLocalSearchParams, usePathname } from 'expo-router';
import { Button, I18nProvider, PrinterIcon, ReceiptSheet, SalesCards, SalesFiltersBar, SalesHero, type SalesFilters } from '@tallyui/components';
import { formatMoney } from '@tallyui/core';
import { comparisonRange, presetRange, watchFresh, type PosOrder } from '@tallyui/pos';
import { AreaAccountButton, FrameMenuButton, useFrameAccount, useFrameMenu } from '../components/app-frame';
import { CatalogueRead } from '../components/catalogue-read';
import { ClosuresView } from '../components/closures-view';
import { OfflineMark } from '../components/offline-mark';
import { FittedReceiptFrame } from '../components/receipt-pickers';
import { ReportSheet } from '../components/report-sheet';
import { canPrintHtml, closureContext, printClosure } from '../components/register-close';
import { RegisterStrip } from '../components/register-strip';
import { StripHeightContext } from '../components/store-refused';
import { StoreSettingsGate, type TillCatalogueLeafProps } from '../components/till-catalogue-gate';
import { useAreaState } from '../lib/area-state';
import { useListPlace } from '../lib/list-place';
import { loadCashierNames, loadCashierSignIns, reportCashierOptions } from '../lib/cashiers';
import { useCatalogueSnapshot } from '../lib/catalogue-snapshot';
import { PRINT_FAILED, printHtml, printXReport, salesSummaryHtml, SUMMARY_PRINT_FAILED, X_PRINT_FAILED } from '../lib/closure-print';
import { openerName } from '../lib/open-session';
import { useOutboxContext } from '../lib/outbox-context';
import { useRegister } from '../lib/register-context';
import { INCOMPLETE_ORDERS, isPanelCard, reportPanel, reportPanelCsv, reportPanelHtml, unreadableOrders, UNADOPTED_CARDS, type PanelCardId } from '../lib/report-panels';
import { useReportStoreRefunds } from '../lib/report-refunds';
import { catalogueLineJoin, countedSales, downloadCsv, localDayStartIso, otherCurrencyFigures, reportCategoryOptions, reportScope, salesRoomFigures, STATUS_OPTIONS } from '../lib/reports';
import { defaultStorage } from '../lib/session';
import { useSession } from '../lib/session-context';
import { useEscapeBack } from '../lib/use-escape-back';
import { useHardwareBack } from '../lib/use-hardware-back';
import { useLastClosureFigures } from '../lib/use-last-closure-figures';
import { useLocalDay, usePeriodFollowsDay } from '../lib/use-local-day';
import { useNetworkOnline } from '../lib/use-network-online';
import { loadCachedPricing, loadCachedSettings, type StoreSettings } from '../lib/store-settings';

// What a printed summary says when the store's refunds were not read in full: its Refunded row may be short or missing.
const REFUNDS_FAILED_NOTE = "Refunds couldn't be read from the store, so the Refunded figure may be short.";
const REFUNDS_READING_NOTE = 'Refunds were still being read from the store, so the Refunded figure may be short.';
// v2's reports/panels/use-print-waiting.ts (reports.print_waiting_refunds).
const PRINT_WAITING_REFUNDS = 'Still loading refunds for this range';

// Reports counts this till's sales only, so the register filter's "all" choice names it (as reportScope does).
const FILTERS_BAR_RESOURCES = { en: { 'filters_bar.all_registers': 'This till' } };

const UNREAD_SALES: PosOrder[] = []; // Until the first local read answers.

// ADR 0009: the app uses phone layout below 600 px.
const PHONE_BREAKPOINT = 600;

export default function ReportsScreen() {
  const { width } = useWindowDimensions();
  const { session, signOut, reportUnauthorized, reportNoPosAccess, mergeCapabilities } = useSession();
  const snapshot = useCatalogueSnapshot();
  const loaded = snapshot?.baseUrl === session?.baseUrl ? snapshot : null;
  const ready = loaded?.status === 'ready' ? loaded : null;
  const join = useMemo(() => ready ? catalogueLineJoin(ready.products, ready.traits) : undefined, [ready]);
  const [read, setRead] = useState(0);
  const retry = useCallback(() => setRead((count) => count + 1), []);
  const Leaf = useMemo(() => (props: TillCatalogueLeafProps) => <CatalogueRead owner="reports" key={read} {...props} retry={retry} />, [read, retry]);
  const { orders } = useOutboxContext();
  const { boundRegisterId, registers, register, registerName } = useRegister();
  const today = useLocalDay();
  const [filters, setFilters] = useAreaState<SalesFilters>(session, 'reports.filters', {
    preset: 'today', range: presetRange('today', new Date(), 'device'), compare: 'previous',
    status: 'all', cashierId: null, registerId: null,
  }, saved => saved.preset === 'custom' ? saved : { ...saved, range: presetRange(saved.preset, new Date(), 'device') });
  const [sales, setSales] = useState(UNREAD_SALES);
  const { closureId: routeId } = useLocalSearchParams();
  const [closureId, setClosureId] = useState(typeof routeId === 'string' && routeId ? routeId : undefined);
  const [view, setView] = useAreaState<'sales' | 'closures'>(session, 'reports.view', closureId ? 'closures' : 'sales',
    saved => closureId ? 'closures' : saved);
  const [chartMode, setChartMode] = useAreaState<'period' | 'running'>(session, 'reports.chart', 'period');
  const [xBusy, setXBusy] = useState(false);
  const [xError, setXError] = useState<string | null>(null);
  const [zBusy, setZBusy] = useState(false);
  const [zError, setZError] = useState<string | null>(null);
  const [summaryPrint, setSummaryPrint] = useState<{ page: string; scope: string } | null>(null);
  const [summaryPrinting, setSummaryPrinting] = useState(false);
  const [summaryPrintError, setSummaryPrintError] = useState<string | null>(null);
  // The Sales card whose report is open, in the side sheet or, on a phone, as a page in place of the Sales room (v2).
  const [openCard, setOpenCard] = useState<PanelCardId | null>(null);
  const [productCategory, setProductCategory] = useState<string | null>(null);
  const [leftOutOrders, setLeftOutOrders] = useState<ReadonlySet<string>>(new Set());
  // Another period counts the orders left out by hand again, as when the cashier picks one.
  usePeriodFollowsDay(today, filters, setFilters, () => setLeftOutOrders(new Set()));
  const [panelPrinting, setPanelPrinting] = useState(false);
  const [panelPrintError, setPanelPrintError] = useState<string | null>(null);
  const [panelExportError, setPanelExportError] = useState<string | null>(null);
  // v2's print sheet over the panel: the page it previews and prints, made once when Print report opens it.
  const [panelPrintPage, setPanelPrintPage] = useState<string | null>(null);
  const closeCard = () => { setOpenCard(null); setProductCategory(null); setPanelPrintError(null); setPanelExportError(null); setPanelPrintPage(null); };
  const showClosures = () => { closeCard(); setView('closures'); };
  function clearClosure() {
    if (closureId) router.setParams({ closureId: undefined });
    setClosureId(undefined);
  }

  // Both periods' days: the local watch and the store's refunds read cover the same window.
  const windowFrom = useMemo(() => {
    const compare = comparisonRange(filters.range, filters.compare, filters.preset === 'custom' ? undefined : filters.preset);
    return filters.range.from < compare.from ? filters.range.from : compare.from;
  }, [filters]);
  useEffect(() => {
    if (!orders) return;
    const subscription = watchFresh(orders, { selector: { createdAt: { $gte: localDayStartIso(windowFrom) } } }).subscribe((rows) => setSales(countedSales(rows)));
    return () => subscription.unsubscribe();
  }, [orders, windowFrom]);
  const refundsWindow = useMemo(() => ({ from: windowFrom, to: filters.range.to }), [windowFrom, filters.range.to]);
  const networkOnline = useNetworkOnline();
  const inFront = usePathname() === '/reports';
  const refundsRead = useReportStoreRefunds(session, refundsWindow, sales, orders, { period: filters.range, active: inFront, online: networkOnline });
  const wasOnline = useRef(networkOnline);
  // When the network comes back, press Try again for refunds and web orders that couldn't be read.
  useEffect(() => {
    const returned = networkOnline && !wasOnline.current;
    wasOnline.current = networkOnline;
    if (returned && refundsRead.state === 'failed') refundsRead.retry();
  }, [networkOnline]);

  // The settings the gate read, for a device that can't store them; only ever used for the store they came from.
  const [handedOver, setHandedOver] = useState<{ baseUrl: string; settings: StoreSettings } | null>(null);
  const settings = session?.baseUrl ? loadCachedSettings(defaultStorage(), session.baseUrl)
    ?? (handedOver?.baseUrl === session.baseUrl ? handedOver.settings : null) : null;
  const pricing = session?.baseUrl ? loadCachedPricing(defaultStorage(), session.baseUrl) : null;
  const currency = pricing?.currency ?? settings?.currency ?? loaded?.currency ?? null;
  const storeName = settings?.storeName ?? '';
  const storeAddress = settings?.location.receiptAddress ?? settings?.location.addressLine;
  const ctx = currency ? closureContext(currency, { name: storeName, address: storeAddress }) : null;
  // Read only while the strip is on screen, so each return to it reads again.
  const lastFigures = useLastClosureFigures(session, register.lastClosure,
    view === 'sales' && inFront && networkOnline && !!ctx && !!boundRegisterId, orders);
  // v2's Reports has no title bar on a wide window; a phone keeps the header for the drawer's Menu.
  const openMenu = useFrameMenu();
  const account = useFrameAccount();
  // Without a header the sign-in / refused strip lies over the top of the screen (as on the Sale screen).
  const topInset = useContext(StripHeightContext);
  const pageOpen = width < PHONE_BREAKPOINT && openCard !== null && view === 'sales' && orders !== null && !!ctx && !!session;
  const place = useListPlace(session, 'reports.place', JSON.stringify(filters), {
    state: view !== 'sales' || pageOpen || !ctx || sales === UNREAD_SALES ? 'wait' : refundsRead.state === 'reading' ? 'loading' : 'end' });
  const canGoBack = inFront && pageOpen && panelPrintPage === null;
  useHardwareBack(canGoBack, closeCard);
  useEscapeBack(canGoBack, closeCard);
  if (!session) return <Redirect href="/login" />;
  const refunds = refundsRead.state === 'ready' ? refundsRead.refunds : undefined;
  const olderSales = refundsRead.state === 'ready' ? refundsRead.olderSales : undefined;
  const unreadable = refundsRead.state === 'ready' ? refundsRead.unreadable : 0;
  const incomplete = refundsRead.state === 'ready' && refundsRead.incomplete;
  const skipped = incomplete ? INCOMPLETE_ORDERS : unreadable > 0 ? unreadableOrders(unreadable) : undefined;
  let summary = currency ? salesRoomFigures(sales, filters, currency, refunds, join, undefined, leftOutOrders, refundsRead.webOrders, olderSales) : null;
  const otherCurrencies = currency ? otherCurrencyFigures(sales, filters, currency, join) : [];
  const categories = openCard === 'products' && summary ? reportCategoryOptions(summary.figures) : [];
  const category = categories.find(({ id }) => id === productCategory);
  if (productCategory !== null && !category) setProductCategory(null);
  if (category && currency) summary = salesRoomFigures(sales, filters, currency, refunds, join, category.id, leftOutOrders, refundsRead.webOrders, olderSales);
  const periodLeftOut = summary?.periodOrders.filter((order) => leftOutOrders.has(order.id)).length ?? 0;
  const leftOutChip = periodLeftOut > 0 ? <View className="min-h-11 flex-row rounded-md border border-border">
    <Pressable testID="reports-orders-left-out" accessibilityRole="button" className="justify-center px-3"
      onPress={() => { setPanelExportError(null); setOpenCard('orders'); }}>
      <Text className="text-sm text-foreground">{`${periodLeftOut} ${periodLeftOut === 1 ? 'order' : 'orders'} left out`}</Text>
    </Pressable>
    <Pressable testID="reports-orders-left-out-clear" accessibilityRole="button" accessibilityLabel="Count them again"
      className="justify-center px-3" onPress={() => setLeftOutOrders(new Set())}><Text className="text-foreground">×</Text></Pressable>
  </View> : null;
  const scope = ctx ? reportScope(filters, registers, today, ctx.locale) : null;
  const covers = scope ? `${scope.period} · ${scope.registerLabel}` : '';
  const cashierOptions = reportCashierOptions({ sales, signIns: loadCashierSignIns(defaultStorage(), session.baseUrl),
    range: filters.range, today, session, selectedId: filters.cashierId, names: loadCashierNames(defaultStorage(), session.baseUrl) });
  const cashierName = (id: string) => cashierOptions.find((option) => option.value === id)?.label;
  const panel = openCard && ctx && summary
    ? reportPanel(openCard, { figures: summary.categoryFigures ?? summary.figures, category, cashierName, orders: summary.periodOrders, refunds: summary.periodRefunds, ctx, today, leftOut: leftOutOrders,
      refundsState: refundsRead.state === 'failed' || refundsRead.state === 'reading' ? refundsRead.state : undefined,
      refundsUnreadable: unreadable, refundsIncomplete: incomplete }) : null;
  // v2's closed strip offers Print closure where the open strip has Print X-report (reports/index.mdx#closures).
  const lastClosure = register.lastClosure;
  const canPrint = canPrintHtml();
  const closurePrint = canPrint && !!lastClosure
    && !['open', 'counting', 'conflict'].includes(register.session?.status ?? '');

  // Closures brings its own scroller. The room stays mounted behind it, so the settings gate's reads go on.
  const closuresOpen = view === 'closures' && orders !== null && !!ctx;
  const room = <ScrollView testID="reports-scroll" className="flex-1 bg-background" contentContainerClassName="px-6 pb-6" scrollEventThrottle={16} {...place}
    style={pageOpen || closuresOpen ? { display: 'none' } : undefined}
    contentContainerStyle={{ paddingTop: 24 + topInset }}>
    {/* v2's avatar ends the window's top row, so it sits outside the centred column; Closures' header carries its own. */}
    {view === 'sales' && (!networkOnline || (!openMenu && account)) && <View className="flex-row justify-end">
      <OfflineMark testID="reports-offline" className="mr-auto pl-4" />
      {!openMenu && account && <AreaAccountButton />}
    </View>}
    {/* Without a currency the gate's message stands where the report would be; one element, so its reads go on when it hides. */}
    {(!loaded || loaded.owner === 'reports') && <View testID="reports-settings-gate" className="py-12" style={currency === null ? undefined : { display: 'none' }}>
      <StoreSettingsGate hidden showUntilSettings={currency === null} onSettings={(read) => setHandedOver({ baseUrl: session.baseUrl, settings: read })}
        key={session.baseUrl} session={session} signOut={signOut} onUnauthorized={reportUnauthorized}
        onNoPosAccess={reportNoPosAccess} onCapabilities={mergeCapabilities} Leaf={Leaf} />
    </View>}
    <View className="w-full max-w-5xl gap-4 self-center">
      {view === 'sales' && ctx && boundRegisterId ? <>
        <RegisterStrip register={register} lastFigures={lastFigures} ctx={ctx} onOpenClosures={showClosures}
          onOpenCount={() => router.dismissTo('/')}
          registerName={registerName}
          cashierName={(id) => loadCashierNames(defaultStorage(), session.baseUrl)[id]}
          onOpenLastClosure={lastClosure ? () => {
            router.setParams({ closureId: lastClosure.id });
            setClosureId(lastClosure.id);
            showClosures();
          } : undefined}
          panel={{ currency: currency!, store: { name: storeName, address: storeAddress } }} action={canPrint && register.session?.status === 'open' ?
          <Button testID="reports-x-print" variant="outline" disabled={xBusy} className="min-h-11"
            onPress={async () => {
              setXBusy(true);
              setXError(null);
              try {
                await printXReport({ session: register.session!, expected: register.expected,
                  salesCount: register.salesCount, registerName, movements: register.movements, context: ctx,
                  openedByName: openerName(register.session!.opened_by, session.email, session.name || session.email,
                    loadCashierNames(defaultStorage(), session.baseUrl)) });
              } catch (error) {
                setXError(error instanceof Error ? error.message : X_PRINT_FAILED);
              } finally { setXBusy(false); }
            }}>
            <View testID="reports-x-print-icon" className="text-foreground"><PrinterIcon size={18} /></View>
            <Text className="text-foreground">{xBusy ? 'Printing…' : 'Print X-report'}</Text>
          </Button> : closurePrint ?
          <Button testID="reports-closure-print" variant="outline" disabled={zBusy} className="min-h-11"
            onPress={async () => {
              setZBusy(true);
              setZError(null);
              try {
                await printClosure(lastClosure!, currency!, { name: storeName, address: storeAddress }, register.blind);
              } catch (error) {
                setZError(error instanceof Error ? error.message : PRINT_FAILED);
              } finally { setZBusy(false); }
            }}>
            <View testID="reports-closure-print-icon" className="text-foreground"><PrinterIcon size={18} /></View>
            <Text className="text-foreground">{zBusy ? 'Printing…' : 'Print closure'}</Text>
          </Button> : null} />
        {canPrint && register.session?.status === 'open' && xError ?
          <Text testID="reports-x-print-error" accessibilityRole="alert">{xError}</Text> : null}
        {closurePrint && zError ? <Text testID="reports-closure-print-error" accessibilityRole="alert">{zError}</Text> : null}
      </> : null}
      {/* An unbound till has no strip, so Closures opens from a button in its place. */}
      {view === 'sales' && ctx && !boundRegisterId ? <Button testID="reports-open-closures" variant="outline"
        className="min-h-11 justify-between px-4"
        onPress={showClosures}>
        <Text className="text-foreground">Closures</Text>
        <Text className="text-muted-foreground">›</Text>
      </Button> : null}
      {view === 'closures' || currency === null ? null : orders === null ? <Text testID="reports-loading">Loading…</Text>
        : ctx && summary ? <>
          <View testID="sales-room" className="gap-4">
            <I18nProvider locale="en" resources={FILTERS_BAR_RESOURCES}><SalesFiltersBar filters={filters} onFiltersChange={(next) => {
              if (next.preset !== filters.preset || next.range.from !== filters.range.from || next.range.to !== filters.range.to
                || next.status !== filters.status || next.registerId !== filters.registerId || next.cashierId !== filters.cashierId) setLeftOutOrders(new Set());
              setFilters(next);
            }} timezone="device" statusOptions={STATUS_OPTIONS}
              cashierOptions={cashierOptions}
              registerOptions={registers.map(({ id, name }) => ({ value: id, label: name }))}
              accessory={leftOutChip}
              actions={canPrint ? <Button testID="reports-print-summary" variant="outline"
                size={width < PHONE_BREAKPOINT ? 'icon' : 'default'} className="min-h-11 min-w-11" accessibilityLabel="Print summary"
                onPress={() => {
                  const { period, registerLabel, statusLabel } = reportScope(filters, registers, today, ctx.locale);
                  const cashierLabel = filters.cashierId === null ? 'Everyone' : (cashierName(filters.cashierId) ?? filters.cashierId).split('@')[0];
                  const summaryScope = `${registerLabel} · ${cashierLabel} · ${statusLabel}`;
                  setSummaryPrintError(null);
                  setSummaryPrint({
                    scope: `${period} · ${summaryScope}`,
                    page: salesSummaryHtml({ figures: summary.figures, context: ctx, notSentCount: summary.notSentCount,
                      // Only the Where sold card counts the store's web orders; the summary prints no Where sold and
                      // its registers, cashiers and totals are this till's own sales.
                      registers: summary.byRegister.map(({ key, ...totals }) => ({ ...totals,
                        label: (registers.find(({ id }) => id === key)?.name ?? (key ? key.slice(0, 8) : 'No register')).split('@')[0] })),
                      cashiers: summary.byCashier.map(({ key, ...totals }) => ({ ...totals,
                        label: (cashierOptions.find(({ value }) => value === key)?.label ?? (key || 'No cashier')).split('@')[0] })),
                      period, scope: summaryScope, refundsNote: refundsRead.state === 'failed'
                        ? REFUNDS_FAILED_NOTE : refundsRead.state === 'reading' ? REFUNDS_READING_NOTE
                          : skipped ? `${skipped}, so the Refunded figure may be short.` : undefined }),
                  });
                }}>
                <View testID="reports-print-summary-icon" className="text-foreground"><PrinterIcon size={18} /></View>
                {width >= PHONE_BREAKPOINT ? <Text className="text-foreground">Print summary</Text> : null}
              </Button> : null} /></I18nProvider>
            <SalesHero figures={summary.figures} filters={filters} onFiltersChange={setFilters} currency={currency} chartMode={chartMode} onChartModeChange={setChartMode} />
            {otherCurrencies.length > 0 ? <View testID="reports-cards-currency" className="flex-row items-center gap-2">
              <Text className="text-sm text-muted-foreground">Currency</Text>
              <Text className="text-sm font-semibold">{currency}</Text>
            </View> : null}
            {/* A store that records no refunds has no Refunds card, rather than one that always reads 0. */}
            <SalesCards figures={summary.figures} currency={currency} cashierName={cashierName}
              onOpenCard={(card) => { if (isPanelCard(card)) { setPanelExportError(null); setOpenCard(card); } }}
              allLeftOut={periodLeftOut > 0 && periodLeftOut === summary.periodOrders.length}
              hide={refundsRead.state === 'off' ? [...UNADOPTED_CARDS, 'refunds'] : [...UNADOPTED_CARDS]} />
            {refundsRead.state === 'failed' ? <>
              <Text role="alert" testID="reports-refunds-unread" className="text-sm text-muted-foreground">
                Refunds couldn't be read from the store, so the Refunds card may be short.
              </Text>
              <Button testID="reports-refunds-retry" variant="outline" className="min-h-11 self-start" onPress={refundsRead.retry}>
                <Text className="text-foreground">Try again</Text>
              </Button>
            </> : null}
            {refundsRead.state === 'reading' ? <Text testID="reports-refunds-reading" className="text-sm text-muted-foreground">
              Refunds are still being read from the store, so the Refunds card may be short.
            </Text> : null}
            {skipped ? <Text role="alert" testID="reports-refunds-skipped" className="text-sm text-muted-foreground">
              {`${skipped}, so the Refunds card may be short.`}
            </Text> : null}
            {/* Unread web orders: Where sold keeps this till's "In store" rows (not while the read is still running). */}
            {summary.onlineUnread && refundsRead.state !== 'reading' ? <Text testID="report-where-sold-online-note"
              className="text-sm text-muted-foreground">Online orders couldn't be read, so Where sold shows this till's sales only.</Text> : null}
          </View>
          {summary.notSentCount > 0 ? <Text testID="reports-not-sent">
            {`${summary.notSentCount} ${summary.notSentCount === 1 ? 'sale' : 'sales'} not sent yet`}
          </Text> : null}
          {otherCurrencies.length > 0 ? <View className="gap-1">
            <Text testID="reports-currency-note" className="text-sm text-muted-foreground">Other currencies, not in the figures above</Text>
            {otherCurrencies.map(({ currency, grossMinor, orderCount, averageMinor }) => (
              <Text key={currency} testID={`reports-currency-${currency}`}>
                {currency}: {formatMoney({ amount: grossMinor, currency }, ctx.locale)}
                {` · ${orderCount} ${orderCount === 1 ? 'order' : 'orders'} · average `}
                {formatMoney({ amount: averageMinor, currency }, ctx.locale)}
              </Text>
            ))}
          </View> : null}
        </> : null}
    </View>
  </ScrollView>;

  return <View className="flex-1 bg-background" role="main" aria-label="Reports" style={pageOpen ? { paddingTop: topInset } : undefined}>
    <Stack.Screen options={{ title: 'Reports', headerShown: !!openMenu, headerLeft: () => <FrameMenuButton />, headerRight: () => <View className="pr-4"><AreaAccountButton /></View> }} />
    {room}
    {closuresOpen ? <ClosuresView session={session} registers={registers}
      boundRegisterId={boundRegisterId} register={register} ctx={ctx} currency={currency!} storeName={storeName}
      storeAddress={storeAddress} today={today} closureId={closureId} onClearClosure={clearClosure}
      onBack={() => { clearClosure(); setView('sales'); }} /> : null}
    {view === 'sales' && orders !== null && ctx && summary ? <>
      {/* The error shows in the print sheet, where Print report is pressed now. */}
      <ReportSheet panel={panel} covers={covers} onClose={closeCard} printing={panelPrinting} printError={null}
        printWaiting={refundsRead.state === 'reading' && (openCard === 'refunds' || openCard === 'products' || openCard === 'categories')
          ? PRINT_WAITING_REFUNDS : null}
        onRetryRefunds={openCard === 'refunds' && refundsRead.state === 'failed' ? refundsRead.retry : undefined}
        {...(openCard === 'products' ? { categories, categoryId: category?.id ?? null, onCategoryChange: setProductCategory } : {})}
        onToggleRow={(id) => setLeftOutOrders((current) => {
          const next = new Set(current);
          if (next.has(id)) next.delete(id); else next.add(id);
          return next;
        })}
        onToggleAll={() => setLeftOutOrders((current) =>
          panel?.rowIds?.some((id) => current.has(id)) ? new Set() : new Set(panel?.rowIds))}
        printIcon={<View className="text-primary-foreground"><PrinterIcon size={18} /></View>}
        exportError={panelExportError}
        onExport={Platform.OS === 'web' ? () => {
          if (!panel) return;
          try {
            downloadCsv(panel.filename, reportPanelCsv(panel));
            setPanelExportError(null);
          } catch { setPanelExportError('Export failed. Try again.'); }
        } : undefined}
        onPrint={canPrint ? () => {
          if (!panel) return;
          setPanelPrintError(null);
          setPanelPrintPage(reportPanelHtml(panel, { ctx, covers }));
        } : undefined} />
      {/* v2's print sheet (reports/index.mdx "Print or export"): Template and Printer above a preview of the page it prints. */}
      {panel ? <ReceiptSheet open={panelPrintPage !== null} title={panel.title} templates={[{ id: 'report', title: 'Report' }]}
        onOpenChange={(open) => { if (!open) { setPanelPrintPage(null); setPanelPrintError(null); } }}
        printerLabel={Platform.OS === 'web' ? undefined : 'System print dialog'}
        printLabel="Print report" printing={panelPrinting} onPrint={async () => {
          if (panelPrintPage === null) return;
          setPanelPrinting(true);
          setPanelPrintError(null);
          try {
            await printHtml(panelPrintPage, { title: panel.title, failed: SUMMARY_PRINT_FAILED });
          } catch (error) {
            setPanelPrintError(error instanceof Error ? error.message : SUMMARY_PRINT_FAILED);
          } finally { setPanelPrinting(false); }
        }}>
        {panelPrintError ? <Text testID="report-print-error" accessibilityRole="alert">{panelPrintError}</Text> : null}
        {/* The preview is an iframe, so a native till's sheet has none. */}
        {Platform.OS === 'web' ? <View className="h-[522px]">
          {panelPrintPage === null ? null
            : <FittedReceiptFrame page={panelPrintPage} title="Report preview" testID="report-print-preview" />}
        </View> : null}
      </ReceiptSheet> : null}
      {summaryPrint ? <ReceiptSheet open title="Sales summary" templates={[{ id: 'summary', title: 'Sales summary' }]}
        onOpenChange={(open) => { if (!open) { setSummaryPrint(null); setSummaryPrintError(null); } }}
        printerLabel={Platform.OS === 'web' ? undefined : 'System print dialog'}
        printLabel="Print summary" printing={summaryPrinting} onPrint={async () => {
          setSummaryPrinting(true);
          setSummaryPrintError(null);
          try {
            await printHtml(summaryPrint.page, { title: 'Sales summary', failed: SUMMARY_PRINT_FAILED });
          } catch (error) {
            setSummaryPrintError(error instanceof Error ? error.message : SUMMARY_PRINT_FAILED);
          } finally { setSummaryPrinting(false); }
        }}>
        <Text testID="reports-summary-sheet-scope" className="text-sm text-muted-foreground">{summaryPrint.scope}</Text>
        {summaryPrintError ? <Text testID="reports-summary-print-error" accessibilityRole="alert">{summaryPrintError}</Text> : null}
        {Platform.OS === 'web' ? <View className="h-[522px]">
          <FittedReceiptFrame page={summaryPrint.page} title="Sales summary preview" testID="reports-summary-preview" />
        </View> : null}
      </ReceiptSheet> : null}
    </> : null}
  </View>;
}
