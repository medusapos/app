import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Platform, Pressable, ScrollView, useWindowDimensions, View } from 'react-native';
import { AppText as Text } from './app-text';
import { Path } from 'react-native-svg';
import { Card, ChevronLeftIcon, ClosurePanel, ClosureSheet, createSvgIcon, IconButton, RecountSheet } from '@tallyui/components';
import type { Correction, StoreClosure, SyncContext } from '@tallyui/core';
import { exportCsv, presetRange, selectClosureRows, useClosureRecount, useStoreClosure, watchFresh, type Closure, type ClosureContext } from '@tallyui/pos';
import { AreaAccountButton, useFrameMenu } from './app-frame';
import { ClosureFiltersBar, ClosureRegisterSelect } from './closure-filters';
import { ClosureTable } from './closure-table';
import { ClosuresStats } from './closures-stats';
import { OpenSessionRow } from './closures-open-session';
import { ClosuresTabs, type ClosuresTab } from './closures-tabs';
import { EarlierClosures, type EarlierClosuresPaging } from './earlier-closures';
import { canPrintHtml, printClosure } from './register-close';
import { StripHeightContext } from './store-refused';
import { useAreaState } from '../lib/area-state';
import { useListPlace, type ListPlace } from '../lib/list-place';
import { withClosureReads } from '../lib/closure-reads';
import { authHeaders, createPosConnector } from '../lib/pos-connector';
import { useAppliedClosures } from '../lib/use-applied-closures';
import { usePeriodFollowsDay } from '../lib/use-local-day';
import { useNetworkOnline } from '../lib/use-network-online';
import { loadApprovers } from '../lib/approval';
import { TILL_PAYMENT_METHODS } from '../lib/card-payments';
import { loadCashierNames } from '../lib/cashiers';
import type { ClosureHistoryEntry } from '../lib/closure-history';
import { printXReport } from '../lib/closure-print';
import { closureStats } from '../lib/closure-stats';
import { openerName, openSessionOf } from '../lib/open-session';
import { useOutboxContext } from '../lib/outbox-context';
import { registerCollections } from '../lib/order-store';
import type { RegisterContextValue } from '../lib/register-context';
import { byCashier, closedByName, closureCashierOptions, closureDays, closurePanelLine, closureScopeFor, closuresCsvFilename, closureTableRow, completeCorrections, csvLabel, downloadCsv, historyCsvClosure, historyTableRow, newerCorrections, settledClosure, showsTodayClosures, withStoreFigures, type ClosureFilters, type StoreFigures } from '../lib/reports';
import { defaultStorage, type Session } from '../lib/session';

// lucide download
const DownloadIcon = createSvgIcon('DownloadIcon', () => <><Path d="M12 15V3" /><Path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
  <Path d="m7 10 5 5 5-5" /></>);

// Below this height (a phone on its side) the standing header would leave no room for the list, so both scroll together.
const STANDING_HEADER_MIN_HEIGHT = 480;
const correctionCountOf = (closure?: StoreClosure | null) => closure?.correctionsCount ?? closure?.corrections?.length;

/** v2's Closures view, opened from the Reports strip's ›: back arrow and store · register, the filter row, the list. */
export function ClosuresView({ session, registers, boundRegisterId, register, ctx, currency, storeName, storeAddress, today, onBack, closureId, onClearClosure }: {
  session: Session; registers: { id: string; name: string }[]; boundRegisterId: string | null | undefined;
  register: RegisterContextValue['register']; ctx: ClosureContext; currency: string; storeName: string;
  storeAddress?: string; today: string; onBack: () => void;
  closureId?: string; onClearClosure?: () => void;
}) {
  const { orders } = useOutboxContext();
  const connector = useMemo(() => withClosureReads(createPosConnector(), session.capabilities?.pluginContract), [session.capabilities?.pluginContract]);
  const context = useMemo<SyncContext>(() => ({ connectorId: connector.id, baseUrl: session.baseUrl,
    headers: authHeaders(session.token) }), [connector.id, session.baseUrl, session.token]);
  const { recount } = useClosureRecount(connector, context);
  const online = useNetworkOnline();
  const [panelTarget, setPanelTarget] = useState<{ id: string; scope: string; closure?: Closure } | null>(null);
  const openPanelId = useRef<string>(undefined);
  openPanelId.current = panelTarget?.id;
  const [sheetOpen, setSheetOpen] = useState(false);
  const state = useStoreClosure(connector, context, panelTarget ? { id: panelTarget.id } : null);
  const [correctionCounts, setCorrectionCounts] = useState<Record<string, number>>({});
  const [corrections, setCorrections] = useState<Record<string, Correction[]>>({});
  const [listReads, setListReads] = useState(0); // Raised to read the store's list again.
  // A later answer that knows fewer corrections never takes one away.
  const mergeCorrections = useCallback((counts: Record<string, number>, lists: Record<string, Correction[]>) => {
    setCorrectionCounts((current) => {
      const merged = { ...current };
      for (const [id, count] of Object.entries(counts)) merged[id] = Math.max(current[id] ?? 0, count);
      return merged;
    });
    setCorrections((current) => ({ ...current,
      ...Object.fromEntries(Object.entries(lists).map(([id, list]) => [id, newerCorrections(current[id], list)])) }));
  }, []);
  const mergeClosure = useCallback((closure: StoreClosure | null, count = correctionCountOf(closure)) => {
    if (closure && count !== undefined) mergeCorrections({ [closure.id]: count }, closure.corrections ? { [closure.id]: closure.corrections } : {});
  }, [mergeCorrections]);
  useEffect(() => mergeClosure(state.closure), [state.closure, mergeClosure]);
  // What the store filed per closure id. An answer without its own expected or without the count takes nothing away.
  const [storeFigures, setStoreFigures] = useState<Record<string, StoreFigures>>({});
  const keepFigures = useCallback((answers: Record<string, StoreFigures>) => setStoreFigures((current) => {
    const changed = Object.entries(answers).flatMap(([id, { expected, counted, variance }]) => expected && counted
      && JSON.stringify(current[id]) !== JSON.stringify({ expected, counted, variance }) ? [[id, { expected, counted, variance }]] : []);
    return changed.length ? { ...current, ...Object.fromEntries(changed) } : current;
  }), []);
  // `toStoreClosure` puts the till's own estimate, the same object, in `expected` when the store sent none of its own.
  const keepClosureFigures = useCallback((closure?: StoreClosure | null) => {
    if (closure && closure.expected !== closure.tillExpected) keepFigures({ [closure.id]: closure });
  }, [keepFigures]);
  useEffect(() => keepClosureFigures(state.closure), [state.closure, keepClosureFigures]);
  const [localRows, setClosures] = useState<Closure[] | null>(null);
  const closures = localRows ?? [];
  const [exportError, setExportError] = useState(false);
  // `press` keys the line, so pressing Export again replaces it even when it reads the same.
  const [exportNote, setExportNote] = useState<{ text: string; press: number } | null>(null);
  const [opened, setOpened] = useState<{ closure: Closure; frozen: boolean } | null>(null);
  const [closureFilters, setClosureFilters] = useAreaState<ClosureFilters>(session, 'closures.filters', {
    preset: 'today', range: presetRange('today', new Date(), 'device'), registerId: null, cashierId: null,
  }, saved => saved.preset === 'custom' ? saved : { ...saved, range: presetRange(saved.preset, new Date(), 'device') });
  usePeriodFollowsDay(today, closureFilters, setClosureFilters);
  const [historyCashiers, setHistoryCashiers] = useState<string[]>([]);
  const [tab, setTab] = useAreaState<ClosuresTab>(session, 'closures.tab', 'all');
  const [earlierRows, setEarlierRows] = useState<ClosureHistoryEntry[]>([]);
  const [more, setMore] = useState(false);
  const [paging, setPaging] = useState<EarlierClosuresPaging | null>(null);
  // A phone keeps the avatar in the stack header; a wide window has no header, so this row carries it.
  const openMenu = useFrameMenu();
  const topInset = useContext(StripHeightContext);
  // A web keyboard shortens the window too: under an open closure or recount the layout waits, so the list keeps its place.
  const short = useWindowDimensions().height < STANDING_HEADER_MIN_HEIGHT;
  const [low, setLow] = useState(short);
  if (low !== short && !panelTarget && !opened) setLow(short);

  useEffect(() => {
    if (!orders) return;
    const subscription = watchFresh(registerCollections(orders).closures, { selector: {} }).subscribe(setClosures);
    return () => subscription.unsubscribe();
  }, [orders]);

  const appliedIds = useAppliedClosures(orders);

  function storeIdOf(row: Closure): string | null {
    return row.server_closure_id || (appliedIds?.has(row.id) ? row.id : null);
  }
  const scope = closureScopeFor({ today, boundRegisterId, storeKey: session.baseUrl });
  const rows = selectClosureRows(closures, scope, 'device');
  const registerNames = Object.fromEntries(registers.map((r) => [r.id, r.name]));
  function openStorePanel(row: Closure, id: string) {
    setPanelTarget({ id, closure: row, scope: closurePanelLine(closureTableRow(row, registerNames, cashierNames), storeName, ctx) });
  }
  function openClosure(closure: Closure) {
    const storeId = storeIdOf(closure);
    // The store's panel includes corrections.
    if (recount && online && storeId !== null) openStorePanel(closure, storeId);
    else setOpened({ closure, frozen: true });
  }
  useEffect(() => {
    if (!closureId || !localRows || opened || panelTarget) return;
    const closure = localRows.find((row) => row.id === closureId);
    if (!closure) return onClearClosure?.();
    // An applied command can be the only evidence the store has this closure.
    if (appliedIds) openClosure(closure);
  }, [closureId, localRows, appliedIds, opened, panelTarget, onClearClosure, openClosure]);
  const { range, cashierId } = closureFilters;
  const chosenRegister = closureFilters.registerId ?? boundRegisterId ?? registers[0]?.id ?? null;
  const ownRegister = !!boundRegisterId && chosenRegister === boundRegisterId;
  const showsToday = showsTodayClosures(range, today, ownRegister);
  // Approvers are known by their Medusa user id, the till's own cashiers by the email they signed in with.
  const cashierNames = { ...loadCashierNames(defaultStorage(), session.baseUrl), ...loadApprovers(defaultStorage(), session.baseUrl) };
  const names = { ...cashierNames, ...Object.fromEntries(rows.flatMap((row) => {
    const name = closedByName(row, (id) => cashierNames[id]);
    return row.closed_by && name ? [[row.closed_by, name]] : [];
  })) };
  const liveSession = showsToday ? openSessionOf(register) : null;
  // The opener may have closed nothing yet, and the chosen cashier may have left the list: both stay on offer.
  const cashierOptions = closureCashierOptions([...rows.map((row) => row.closed_by), ...historyCashiers,
    liveSession?.openedBy, cashierId].flatMap((id) => id ? [id] : []), names);
  const shownRows = byCashier(rows, cashierId, (row) => row.closed_by);
  // v2's open session heads Today: the register strip's own session, kept to the chosen cashier like the closures.
  const openSession = liveSession && (cashierId === null || liveSession.openedBy === cashierId) ? liveSession : null;
  const openRegisterName = chosenRegister ? registerNames[chosenRegister] ?? '' : '';
  const openRow = openSession ? <OpenSessionRow summary={openSession} registerName={openRegisterName} ctx={ctx}
    cashierName={openSession.openedBy ? names[openSession.openedBy] ?? openSession.openedBy : null}
    print={canPrintHtml() && openSession.status === 'open' ? () => printXReport({ session: register.session!,
      expected: register.expected, salesCount: register.salesCount, registerName: openRegisterName, movements: register.movements, context: ctx,
      openedByName: openerName(openSession.openedBy, session.email, session.name || session.email, cashierNames) }) : undefined} /> : null;
  const showsEarlier = tab !== 'open' && !!chosenRegister;
  const placeKey = JSON.stringify([tab, chosenRegister, closureFilters]);
  const place: ListPlace = { list: earlierRows, loadMore: paging?.loadMore, state: localRows === null ? 'wait' : !showsEarlier ? 'end'
    : !online || paging?.failed ? 'stop' : !paging ? 'wait' : paging.loading ? 'loading' : paging.loadMore ? 'more' : 'end' };
  const outerPlace = useListPlace(session, 'closures.outer', low ? placeKey : '', low ? place : { state: 'wait' });
  const innerPlace = useListPlace(session, 'closures.inner', low ? '' : placeKey, low ? { state: 'wait' } : place);
  const nothingOwn = shownRows.length === 0 && !(tab === 'all' && openRow);
  // A closure the store doesn't have is missing from its list, whoever closed it.
  const holdsUnsent = !!appliedIds && selectClosureRows(closures, { ...scope, ...range }, 'device').some((row) => storeIdOf(row) === null);
  // Over a longer period with nothing of the till's own, the store's list below answers for the whole period.
  const storeListAlone = showsToday && range.from < today && nothingOwn && !holdsUnsent;
  // For the table, the cards and the file. Opening, recounting and printing take the closure as filed, from `rows`.
  const listedOwn = tab === 'open' || !showsToday ? [] : shownRows.map((row) => withStoreFigures(row, storeFigures[storeIdOf(row) ?? '']));
  const listedEarlier = showsEarlier ? earlierRows.map((row) => ({ ...row, corrections: completeCorrections(
    [row.correctionsCount, correctionCounts[row.closureId]], row.corrections, corrections[row.closureId]) })) : [];
  // The stat cards and the tabs' count cover exactly the sessions the list shows.
  const stats = closureStats({ open: tab !== 'closed' ? openSession : null,
    closures: listedOwn, earlier: listedEarlier, local: closures, ownCorrections });
  function ownCorrections(row: Closure) {
    const storeId = storeIdOf(row) ?? '';
    return completeCorrections([row.corrections_count, correctionCounts[storeId]], corrections[storeId]);
  }
  function ownTableRow(row: Closure) {
    const tableRow = closureTableRow(row, registerNames, cashierNames, ownCorrections(row));
    const storeId = storeIdOf(row);
    if (storeId !== null) tableRow.correctionsCount = Math.max(tableRow.correctionsCount ?? 0, correctionCounts[storeId] ?? 0);
    else tableRow.unsynced = true;
    return tableRow;
  }
  const earlierRegisterName = chosenRegister ? registerNames[chosenRegister] ?? '' : '';
  const earlierLine = (row: ClosureHistoryEntry) => closurePanelLine(historyTableRow(row, earlierRegisterName, cashierNames), storeName, ctx);
  // Export CSV writes the listed closures in the order the tables draw them, which group the store's rows by day.
  const exportRows: Closure[] = [
    ...listedOwn.map((row) => ({ ...settledClosure(row, ownCorrections(row)), corrections_count: ownTableRow(row).correctionsCount })),
    ...closureDays(listedEarlier.map((entry) => historyTableRow(entry, earlierRegisterName, cashierNames)))
      .flatMap((day) => day.rows).flatMap(({ id, correctionsCount }) => {
        const row = historyCsvClosure(listedEarlier.find((entry) => entry.closureId === id)!, closures, earlierRegisterName, cashierNames);
        return row ? [{ ...row, corrections_count: Math.max(correctionsCount ?? 0, correctionCounts[id] ?? 0) }] : [];
      }),
  ];
  const leftOut = listedOwn.length + listedEarlier.length - exportRows.length;
  const exports = Platform.OS === 'web' && exportRows.length > 0;
  useLayoutEffect(() => { setExportNote(null); }, [range.from, range.to, chosenRegister, cashierId, tab]);

  const header = <>
    <View testID="closures-header" className="flex-row items-center gap-2">
      <IconButton testID="closures-back" accessibilityRole="button" accessibilityLabel="Back to Reports" variant="ghost" onPress={onBack}>
        <ChevronLeftIcon size={24} />
      </IconButton>
      <ClosureRegisterSelect value={chosenRegister ?? ''}
        options={registers.map((r) => ({ value: r.id, label: storeName ? `${storeName} · ${r.name}` : r.name }))}
        onChange={(registerId) => setClosureFilters({ ...closureFilters, registerId })} />
      {!openMenu ? <View className="ml-auto"><AreaAccountButton /></View> : null}
    </View>
    <ClosureFiltersBar filters={{ ...closureFilters, registerId: chosenRegister }} onChange={setClosureFilters}
      cashierOptions={cashierOptions} trailing={exports ?
        <Pressable testID="closures-export" accessibilityRole="button"
          className={`min-h-11 items-center justify-center rounded-md px-4 border border-border${openMenu ? '' : ' flex-row gap-2'}`}
          onPress={() => {
            try {
              downloadCsv(closuresCsvFilename(range), exportCsv(exportRows, ctx.exponent, csvLabel,
                registerNames, storeName));
              setExportError(false);
              const text = [more ? 'Only the closures listed are in the file. Load more to add the rest.' : '',
                leftOut === 0 ? '' : leftOut === 1 ? '1 closure without counted figures is not in the file.'
                  : `${leftOut} closures without counted figures are not in the file.`].filter(Boolean).join(' ');
              setExportNote((last) => text ? { text, press: (last?.press ?? 0) + 1 } : null);
            } catch { setExportError(true); setExportNote(null); }
          }}>
          {!openMenu ? <View className="text-foreground"><DownloadIcon size={16} /></View> : null}
          <Text className="text-foreground">Export CSV</Text>
        </Pressable> : undefined} />
    {exports && exportError ?
      <Text testID="closures-export-error" accessibilityRole="alert">Export failed. Try again.</Text> : null}
    {exportNote ? <Text key={exportNote.press} testID="closures-export-note" accessibilityLiveRegion="polite"
      className="text-muted-foreground">{exportNote.text}</Text> : null}
  </>;
  const list = <>
    <ClosuresTabs value={tab} onChange={setTab} count={!online && showsEarlier ? null : stats.sessions} />
    {tab === 'open' ? openRow ? <ClosureTable testID="closures-table" rowTestID={(id) => `closure-row-${id}`} ctx={ctx}
      today={today} rows={[]} todayLead={openRow} /> : <Text testID="closures-open-empty">No open session</Text>
      : !showsToday || storeListAlone ? null : nothingOwn ? <Text testID="closures-empty">No closures yet today</Text>
      : <ClosureTable testID="closures-table" rowTestID={(id) => `closure-row-${id}`} ctx={ctx} today={today}
        recountable={(id) => shownRows.some((row) => row.id === id && storeIdOf(row) !== null)}
        onRecount={recount ? (id) => {
          const row = shownRows.find((entry) => entry.id === id);
          if (!row) return;
          const storeId = storeIdOf(row);
          if (storeId !== null) openStorePanel(row, storeId);
        } : undefined}
        rows={listedOwn.map(ownTableRow)} onOpen={(id) => {
          const closure = rows.find((row) => row.id === id);
          if (closure) openClosure(closure);
        }} todayLead={tab === 'all' && openRow ? openRow : undefined} />}
    {showsEarlier ? <EarlierClosures session={session} registerId={chosenRegister} today={today} ctx={ctx} from={range.from} to={range.to}
      online={online} readAgain={listReads}
      registerName={earlierRegisterName} cashierNames={cashierNames}
      localClosures={closures} onOpen={setOpened} hideIds={rows.flatMap(({ id, server_closure_id: synced }) => synced ? [id, synced] : [id])}
      onOpenStore={recount && online ? (id, row, local) => setPanelTarget({ id, closure: local ?? undefined,
        scope: earlierLine(row) }) : undefined}
      cashierId={cashierId} onCashiers={setHistoryCashiers} onRows={setEarlierRows} onMore={setMore} onPaging={setPaging}
      onCorrections={mergeCorrections} onFigures={keepFigures} correctionCounts={correctionCounts} corrections={corrections}
      onRecount={recount ? (id, row, closure) => {
        // Use the pressed row: the onRows copy lags a commit behind the rows on screen.
        setPanelTarget({ id, closure, scope: earlierLine(row) });
      } : undefined}
      quietWhenEmpty={showsToday && !storeListAlone}
      heading={!showsToday || (online && storeListAlone) ? null : range.from === today ? 'Other tills today' : 'Other tills and earlier days'} /> : null}
  </>;

  // Only one of the two scrolls: the outer on a low screen, else the inner. The elements stay the same, so turning a phone
  // remounts neither an open picker nor the loaded rows. On web the other one has nothing to scroll; switching it off there
  // would also stop touches from scrolling the first (react-native-web sets touch-action: none).
  const web = Platform.OS === 'web';
  return <View testID="closures-view" className="flex-1">
    <ScrollView testID={low ? 'closures-scroll' : undefined} className="flex-1" scrollEnabled={web || low} scrollEventThrottle={16} {...outerPlace}
      contentContainerStyle={low ? undefined : { flex: 1 }}>
      <View className="px-6" style={{ paddingTop: 24 + topInset }}>
        <View className="w-full max-w-5xl gap-4 self-center">{header}</View>
      </View>
      <ScrollView testID={low ? undefined : 'closures-scroll'} scrollEnabled={web || !low} scrollEventThrottle={16} {...innerPlace}
        style={low ? { flexGrow: 0, flexShrink: 0 } : { flex: 1 }} contentContainerClassName="px-6 pb-6 pt-4">
        <View className="w-full max-w-5xl gap-4 self-center">
          <ClosuresStats stats={stats} ctx={ctx} online={online} phone={!!openMenu} more={showsEarlier && more} />
          {openMenu ? list : <Card testID="closures-card" className="gap-3 p-4">{list}</Card>}
        </View>
      </ScrollView>
    </ScrollView>
    {panelTarget ? <ClosurePanel state={state} currency={currency} online={online} scope={panelTarget.scope}
      onPrint={canPrintHtml() && panelTarget.closure
        ? () => printClosure(panelTarget.closure!, currency, { name: storeName, address: storeAddress }, register.blind) : undefined}
      onRecount={recount ? () => setSheetOpen(true) : undefined}
      onClose={() => { setPanelTarget(null); setSheetOpen(false); onClearClosure?.(); }} /> : null}
    {sheetOpen && state.closure ? <RecountSheet key={state.closure.id} closure={state.closure} currency={currency} online={online}
      cashier={undefined} onRecount={async (input) => {
        const { id, corrections } = state.closure!;
        const afterRecount = corrections?.reduce((latest, c) => c.type === 'recount' ? Math.max(latest, c.id) : latest, 0) ?? 0;
        try {
          const result = await recount!(id, { ...input, afterRecount } as typeof input & { afterRecount: number });
          if ('refused' in result && (result.refused as string) === 'newer_recount'
            && openPanelId.current === panelTarget?.id) void state.refetch();
          return result;
        } catch (cause) {
          // The store may have recorded it. The sheet gets the error at once, and only the closure still open is read.
          if (openPanelId.current === panelTarget?.id) void state.refetch();
          throw cause;
        }
      }} onSaved={(saved) => {
        keepClosureFigures(saved);
        if (saved?.corrections?.length) mergeClosure(saved);
        else { // Recorded, but not readable: one more than the page knows. The list may know more than the panel.
          const { id } = state.closure!, known = correctionCountOf(state.closure) ?? 0;
          if (saved?.correctionsCount !== undefined) mergeClosure(state.closure, Math.max(saved.correctionsCount, known + 1));
          else setCorrectionCounts((current) => ({ ...current, [id]: Math.max(current[id] ?? 0, known) + 1 }));
          setListReads((reads) => reads + 1); // A list asked for before the recount doesn't know it.
        }
        return state.refetch();
      }}
      onOpenChange={(open) => { if (!open) setSheetOpen(false); }} /> : null}
    {opened ? <ClosureSheet currency={currency} paymentMethods={TILL_PAYMENT_METHODS} onDone={() => { setOpened(null); onClearClosure?.(); }}
      register={{ ...register, lastClosure: opened.closure, closureApprovalStatus: register.closureApprovalStatus ?? {} }}
      onPrint={canPrintHtml() && opened.frozen
        ? () => printClosure(opened.closure, currency, { name: storeName, address: storeAddress }, register.blind) : undefined} /> : null}
  </View>;
}
