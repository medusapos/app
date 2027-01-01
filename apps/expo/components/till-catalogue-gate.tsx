import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType } from 'react';
import { Pressable, ScrollView, View } from 'react-native';
import { AppText as Text } from './app-text';
import { Stack } from 'expo-router';

import { Button, StoreSettingsChoiceScreen, Text as TallyText } from '@tallyui/components';
import { hydrateMedusaTaxOverrides } from '@tallyui/connector-medusa';
import { SignInError, type ServerCapabilities, type StoreSettings as PricingSettings, type SyncContext, type TallyConnector } from '@tallyui/core';
import { TaxProvider, taxProviderProps, useStoreSettings, withPricingContext } from '@tallyui/pos';

import { FrameMenuButton } from './app-frame';
import { EarlierSaleNote } from './earlier-sale-note';
import { UpdateRequired, usePluginContract } from './update-required';
import { demoTillChoice, isDemoAccount } from '../lib/demo';
import { readFetch } from '../lib/limited-fetch';
import { authHeaders, createPosConnector } from '../lib/pos-connector';
import { medusaAdminUrl, openMedusaAdmin } from '../lib/medusa-admin';
import { defaultStorage, type Session } from '../lib/session';
import {
  clearSettingsRegion, fetchStoreSettings, fetchTaxRates, loadCachedPricing, loadCachedSettings, loadSettingsChoice, saveCachedPricing,
  saveCachedSettings, saveSettingsChoice, StoreSettingsError, type StoreSettings, type StoreSetupPage,
} from '../lib/store-settings';
import { useNetworkOnline } from '../lib/use-network-online';

// TallyUI #339/#341, use-store-settings.ts:48: unknown tax rounding retries until settings resolve.
const SETTINGS_RETRYING = "Can't reach the store's settings yet. Retrying…";
// The till setup screen: its navigation header and its own title say the same words.
const TILL_SETUP_TITLE = 'Set up this till';
// Offer Sign out after 5 seconds, before the 30-second limit on each settings request.
const SLOW_LOADING_MS = 5000;
const SETUP_PAGE_NAMES: Record<StoreSetupPage, string> = { store: 'Store', locations: 'Locations', regions: 'Regions' };
const MENU_HEADER = { headerLeft: () => <FrameMenuButton /> };
// The router keeps a message's header options after it is gone, so the demo message clears the loading one's menu button.
const DEMO_HEADER = { headerLeft: () => null };

type SignedInProps = { session: Session; signOut: () => void; onUnauthorized: () => void; onNoPosAccess: () => void;
  onCapabilities: (fresh: ServerCapabilities | undefined) => void };

type PricingProps = SignedInProps & { connector: TallyConnector; settings: StoreSettings; settingsStatus: string | null; refreshRegions: () => void; refreshTaxRates: (country: string) => void; retrySettings?: () => void };

/** What the gate renders inside the store's TaxProvider: the Sale, or the Products area's own catalogue read. */
export type TillCatalogueLeafProps = PricingProps & {
  pricing: PricingSettings; syncContext: SyncContext; onBusy: (busy: boolean) => void;
  onStoreReachable?: () => void;
  /** Reads the store's settings and tax rates again; nothing unless they are ready. A failed read keeps the last ones. */
  rereadSettings: () => void;
};

type GateProps = SignedInProps & { Leaf: ComponentType<TillCatalogueLeafProps>; hidden?: boolean;
  /** Lets a hidden gate show why it has no store settings yet (loading, failed, update required), never the till's setup or a header. */
  showUntilSettings?: boolean;
  /** Each successful read of the store settings, also when the device could not store them. */
  onSettings?: (settings: StoreSettings) => void };

export function StoreSettingsGate(props: GateProps) {
  const { session, onUnauthorized, onNoPosAccess, onCapabilities } = props;
  const [settings, setSettings] = useState(() => loadCachedSettings(defaultStorage(), session.baseUrl));
  const locationId = settings?.location.id;
  const connector = useMemo(() => createPosConnector(locationId), [locationId]);
  // Once per store (this screen is keyed by it): re-read the order.create capability a restored session was saved with (ADR-062).
  useEffect(() => {
    let active = true;
    connector.capabilities?.({ connectorId: connector.id, baseUrl: session.baseUrl, headers: authHeaders(session.token) })
      .then((fresh) => { if (active) onCapabilities(fresh); })
      .catch((error: unknown) => { if (active && error instanceof SignInError && error.code === 'invalid_credentials') onUnauthorized(); });
    return () => { active = false; };
  }, [session.baseUrl, onCapabilities, onUnauthorized]);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  function refreshRegions() {
    void fetchStoreSettings(session).then((read) => {
      if (!mounted.current) return;
      props.onSettings?.(read);
      setSettings((current) => {
        if (!current) return current;
        const next = { ...current, regions: read.regions };
        saveCachedSettings(defaultStorage(), session.baseUrl, next);
        return next;
      });
    }).catch(() => {});
  }
  const listRead = useRef(0); // Counts the reads of the tax rate list, the start's too: only the newest one's answer is used.
  function refreshTaxRates(country: string) {
    const read = ++listRead.current;
    void fetchTaxRates(session, country).then((taxRates) => {
      if (!taxRates || !mounted.current || read !== listRead.current) return;
      const changed = (held: StoreSettings | null) => held?.location.countryCode.toLowerCase() === country && JSON.stringify(held.taxRates) !== JSON.stringify(taxRates) ? { ...held, taxRates } : held;
      const stored = loadCachedSettings(defaultStorage(), session.baseUrl), next = changed(stored);
      if (next && next !== stored) saveCachedSettings(defaultStorage(), session.baseUrl, next);
      setSettings(changed);
    });
  }
  const [error, setError] = useState<Error | null>(null);
  const [offline, setOffline] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const online = useNetworkOnline();
  const wasOnline = useRef(online);
  // The till re-reads failed store settings when the network comes back (row 93).
  useEffect(() => {
    if (!wasOnline.current && online && error !== null) setAttempt((n) => n + 1);
    wasOnline.current = online;
  }, [online, error]);
  const plugin = usePluginContract(session);
  useEffect(() => {
    let active = true;
    const read = ++listRead.current;
    setError(null);
    void fetchStoreSettings(session).then((next) => {
      if (!active) return;
      // A newer read of the tax rate list has the say on it; the rest of this answer stands.
      const merge = (held: StoreSettings | null) => read !== listRead.current && held?.location.countryCode === next.location.countryCode ? { ...next, taxRates: held.taxRates } : next;
      saveCachedSettings(defaultStorage(), session.baseUrl, merge(loadCachedSettings(defaultStorage(), session.baseUrl)));
      setSettings(merge);
      setOffline(false);
      props.onSettings?.(next);
    }).catch((error: Error) => {
      if (!active) return;
      if (error instanceof StoreSettingsError && error.code === 'unauthorized') onUnauthorized();
      else if (error instanceof StoreSettingsError && error.code === 'forbidden') onNoPosAccess();
      else {
        setError(error);
        setOffline(error instanceof StoreSettingsError && error.code === 'unreachable');
      }
    });
    return () => { active = false; };
  }, [session, onUnauthorized, onNoPosAccess, attempt]);
  const silent = props.hidden && (!props.showUntilSettings || settings !== null);
  // Only a conclusive too-old plugin replaces the POS; a pending or inconclusive read renders as before.
  if (plugin.latched) return silent ? null : <UpdateRequired baseUrl={session.baseUrl} checking={plugin.checking} failed={plugin.failed}
    onCheckAgain={plugin.checkAgain} onSignOut={props.signOut} />;
  if (!settings) return silent ? null : <SettingsMessage header={!props.hidden} kind={error === null ? 'loading' : 'failed'} text={error?.message ?? 'Loading store settings…'}
    adminLink={error instanceof StoreSettingsError && error.page ? { baseUrl: session.baseUrl, page: error.page } : undefined}
    actions={error === null ? {} : { Retry: () => setAttempt(attempt + 1) }} signOut={props.signOut} />;
  return <PricingScreen {...props} connector={connector} settings={settings} refreshRegions={refreshRegions} refreshTaxRates={refreshTaxRates} settingsStatus={offline || !error ? null : error.message}
    retrySettings={error !== null ? () => setAttempt((n) => n + 1) : undefined} />;
}

function SignOutButton({ signOut, className = '' }: { signOut: () => void; className?: string }) {
  return <Button testID="till-sign-out" variant="outline" className={`min-h-11 ${className}`} onPress={() => signOut()}><TallyText>Sign out</TallyText></Button>;
}

// Mounted only while a loading message shows, so each loading message starts its own wait.
function SlowSignOut({ signOut }: { signOut: () => void }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), SLOW_LOADING_MS);
    return () => clearTimeout(timer);
  }, []);
  return slow ? <SignOutButton signOut={signOut} /> : null;
}

function MessageButton({ role = 'button', label, onPress }: { role?: 'button' | 'link'; label: string; onPress: () => void }) {
  return <Pressable accessibilityRole={role} onPress={onPress} className="rounded-md border border-border bg-card px-4 py-3"><Text className="text-center text-foreground">{label}</Text></Pressable>;
}

function SettingsMessage({ kind, text, actions = {}, adminLink, signOut, header = true }: { kind: 'loading' | 'failed' | 'demo'; text: string; actions?: Record<string, () => void>;
  adminLink?: { baseUrl: string; page: StoreSetupPage }; signOut: () => void; header?: boolean }) {
  return <>
    {header ? <Stack.Screen options={kind === 'demo' ? DEMO_HEADER : MENU_HEADER} /> : null}
    <EarlierSaleNote />
    <View dataSet={{ print: 'hide' }} className="flex-1 items-center justify-center gap-4 px-6">
      <Text role={kind === 'failed' ? 'alert' : undefined} className={`text-center ${kind === 'failed' ? 'text-destructive' : 'text-muted-foreground'}`}>{text}</Text>
      {Object.entries(actions).map(([label, onPress]) => <MessageButton key={label} label={label} onPress={onPress} />)}
      {adminLink ? <MessageButton role="link" label={`Open ${SETUP_PAGE_NAMES[adminLink.page]} in Medusa Admin`}
        onPress={() => openMedusaAdmin(medusaAdminUrl(adminLink.baseUrl, adminLink.page))} /> : null}
      {kind === 'failed' ? <SignOutButton signOut={signOut} /> : null}
      {kind === 'loading' ? <SlowSignOut signOut={signOut} /> : null}
    </View>
  </>;
}

// TallyUI's store settings (TV4) price and tax every sale the way Medusa charges in the till's region.
function PricingScreen({ Leaf, hidden, ...props }: PricingProps & GateProps) {
  const { session, settings, connector, signOut } = props;
  const token = useRef(session.token);
  token.current = session.token;
  const [attempt, setAttempt] = useState(0);
  // D1: the plugin taxes each order by the stock location's address, so the till's country is always its country.
  const country = settings.location.countryCode.toLowerCase();
  // Read per request (as the outbox's transport), so a token refresh keeps this identity and never re-resolves; a new country does.
  // Compare order.create and the parsed tax rounding rule by value so a rebuilt session keeps the same context.
  const orderCreate = session.capabilities?.orderCreate;
  const taxRounding = session.capabilities?.taxRounding;
  const taxRoundingKey = JSON.stringify(taxRounding);
  const context = useMemo<SyncContext>(() => ({ connectorId: connector.id, baseUrl: session.baseUrl,
    headers: { get Authorization() { return authHeaders(token.current).Authorization; } },
    ...(orderCreate === undefined ? {} : { capabilities: { orderCreate, ...(taxRounding && { taxRounding }) } })
  }), [session.baseUrl, attempt, country, orderCreate, taxRoundingKey]);
  // A Retry never unmounts the POS or ends its sale (a money rule): the POS keeps the settings it shows (the same
  // object, so the tax context and replication stay) while a retry loads or fails, and until it resolves to new ones.
  const shown = useRef<{ pricing: PricingSettings; syncContext: SyncContext } | null>(null);
  const [busy, setBusy] = useState(false);
  const store = useStoreSettings({
    // A sale in progress holds TallyUI's settings and tax index too (6.31.0).
    hold: busy,
    connector, context: useMemo(() => ({ ...context, fetch: readFetch }), [context]), loadChoice: () => ({ ...loadSettingsChoice(defaultStorage(), session.baseUrl), country }),
    saveChoice: (choice) => saveSettingsChoice(defaultStorage(), session.baseUrl, choice),
    onSaveError: (error) => console.warn('Could not save the till\'s store settings choice:', error),
  });
  // An offline or mid-retry sale can hold pricing TallyUI isn't holding: end each commit on the rates the POS shows.
  // Keep this after useStoreSettings: its adopt is a layout effect of this component too, and must run first.
  useLayoutEffect(() => {
    if (shown.current) hydrateMedusaTaxOverrides(connector, shown.current.pricing);
  });
  const online = useNetworkOnline();
  const wasOnline = useRef(online);
  // The till re-reads failed pricing settings when the network comes back (row 93).
  useEffect(() => {
    if (!wasOnline.current && online && store.state === 'error') store.retry();
    wasOnline.current = online;
  }, [online, store]);
  // TallyUI is `refreshing` only while it really asks the store; the list of rates on display is read along with it.
  const refreshing = store.state === 'ready' && store.refreshing;
  useEffect(() => { if (refreshing) props.refreshTaxRates(country); }, [refreshing]);
  const pricing = useMemo(() => {
    const previous = shown.current?.pricing ?? null;
    if (store.state === 'ready') return previous && JSON.stringify(previous) === JSON.stringify(store.settings) ? previous : store.settings;
    if (store.state === 'error') {
      if (previous) return previous;
      return loadCachedPricing(defaultStorage(), session.baseUrl);
    }
    return store.state === 'loading' ? previous : null;
  }, [store, session.baseUrl]);
  useEffect(() => { if (store.state === 'ready') saveCachedPricing(defaultStorage(), session.baseUrl, store.settings); }, [store, session.baseUrl]);
  const live = useMemo(() => pricing && { pricing, syncContext: withPricingContext(context, pricing) }, [context, pricing]);
  // A sale in progress keeps the POS on what it shows (prices, tax, catalogue, currency; a money rule): new
  // settings, and the choose, unsupported or error screens, wait until the sale is idle.
  const held = busy && shown.current !== null;
  if (!held) shown.current = live;
  const regionNames = useRef(new Map<string, string>());
  const again = () => setAttempt(attempt + 1);
  const demoChosen = useRef(false);
  // A hidden gate must not set the route title or choose the till's settings.
  const autoChooseDemo = !hidden && store.state === 'choose' && !held && !demoChosen.current && isDemoAccount(session.email)
    && (!store.choices.countries || store.choices.countries.includes(country));
  useEffect(() => {
    if (!autoChooseDemo || demoChosen.current || store.state !== 'choose') return;
    demoChosen.current = true;
    store.choose({ ...demoTillChoice(store.choices, store.initial), country });
  }, [autoChooseDemo, store, country]);

  if (store.state === 'choose' && !held) {
    if (hidden) return null;
    for (const region of store.choices.regions ?? []) regionNames.current.set(region.id, region.name);
    const { countries, ...choices } = store.choices;
    if (countries && !countries.includes(country)) {
      // No region in the choice: Medusa's default region, which wins again after any pick, so only Retry.
      const region = store.initial?.region;
      return <SettingsMessage kind="failed" signOut={signOut} text={`Stock location ${settings.location.name} is in ${country.toUpperCase()}, which ${region ? `region ${regionNames.current.get(region) ?? region}` : 'the store\'s default region'} does not cover.`}
        adminLink={{ baseUrl: session.baseUrl, page: 'regions' }}
        actions={region ? { Retry: again, 'Choose another region': () => { clearSettingsRegion(defaultStorage(), session.baseUrl); again(); } } : { Retry: again }} />;
    }
    if (autoChooseDemo) return <SettingsMessage kind="demo" signOut={signOut} text="Setting up the demo till…" />;
    return <><Stack.Screen options={{ title: TILL_SETUP_TITLE, ...MENU_HEADER }} /><EarlierSaleNote />
      {/* The choice screen fills its parent by default, which would push Sign out to the window's foot, or out of it with many choices. */}
      <ScrollView className="flex-1 bg-background">
        <StoreSettingsChoiceScreen className="flex-none" choices={choices} initial={store.initial} title={null}
          onSubmit={(choice) => store.choose({ ...choice, country })} />
        <View className="w-full max-w-[560px] self-center px-6 pb-6"><SignOutButton signOut={signOut} className="w-full" /></View>
      </ScrollView></>;
  }
  if (store.state === 'unsupported' && !held) return hidden ? null : <SettingsMessage kind="failed" signOut={signOut} text="This store can't supply its settings to the till" actions={{ Retry: again }} />;
  const pos = shown.current;
  if (store.state === 'error' && !pos) return hidden ? null : <SettingsMessage kind="failed" signOut={signOut} text={store.nextRetryAt !== undefined ? SETTINGS_RETRYING
    : store.error instanceof Error ? store.error.message : String(store.error)} actions={{ Retry: store.retry }} />;
  if (!pos) return hidden ? null : <SettingsMessage kind="loading" signOut={signOut} text="Loading store settings…" />;
  hydrateMedusaTaxOverrides(connector, pos.pricing);
  return <TaxProvider {...taxProviderProps(pos.pricing)}>
    <Leaf {...props} pricing={pos.pricing} syncContext={pos.syncContext} onBusy={setBusy}
      onStoreReachable={() => { props.retrySettings?.(); if (store.state === 'error') store.retry(); }}
      rereadSettings={() => { if (store.state === 'ready') store.refresh(); }}
      settingsStatus={props.settingsStatus ?? (store.state === 'choose' || store.state === 'unsupported' || (store.state === 'ready' && store.heldBack) ? 'Store settings changed; this applies after the current sale' : null)} />
  </TaxProvider>;
}
