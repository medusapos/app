import { useContext, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { Linking, Platform, Pressable, ScrollView, View, useWindowDimensions, type NativeSyntheticEvent, type TextInputKeyPressEventData } from 'react-native';
import { STANDALONE_FIELD } from '../components/standalone-field';
import { AppText as Text } from '../components/app-text';
import { Redirect, router, Stack, useLocalSearchParams, usePathname } from 'expo-router';
import { Badge, BarcodeScanningSettings, type BarcodeScanningValues, Button, Card, ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon, CreditCardIcon, CUSTOMER_PAGE_SIZE, CustomerDisplaySettings, CustomerPicker, Dialog, DialogContent, DialogTitle, ExternalLinkIcon, InputField, SettingsLayout, StatusBadge, Switch, Text as TallyText, ToggleGroup, ToggleGroupItem, useScale } from '@tallyui/components';
import { cn, type ScaleStep } from '@tallyui/theme';
import { getLocales } from 'expo-localization';
import { WEDGE_END_OF_SCAN_MS, analyzeScanTrace, useTillDisplays, useTillPairing, type TraceAnalysis, type TraceKey } from '@tallyui/pos';
import { useCustomerDisplay } from '../lib/customer-display-context';
import { displayPageUrl } from '../lib/display-page-url';
import { ConnectorUnauthorizedError, type SyncContext } from '@tallyui/core';
import { ClearLocalDataRow } from '../components/clear-local-data';
import { SCANNER_GUIDE_URL, useScannerInputSources } from '../components/device-scanner';
import { cameraScanSupported } from '../lib/camera-scan';
import { THEME_LABELS, ThemeTiles } from '../components/theme-tiles';
import { SAVED_HOLD_MS, SavedMark, type MarkOutcome } from '../components/saved-mark';
import { FontPicker } from '../components/font-choice';
import { IconPicker } from '../components/icon-choice';
import { PrintersGroup } from '../components/printers-group';
import { PaymentProvidersGroup } from '../components/payment-providers-group';
import { ReceiptTemplatesGroup } from '../components/receipt-templates';
import { AreaAccountButton, FrameMenuButton, useFrameMenu } from '../components/app-frame';
import { StripHeightContext } from '../components/store-refused';
import { version as appVersion } from '../package.json';
import { feedbackUrl, openFeedbackUrl } from '../lib/feedback-url';
import { medusaAdminUrl, openMedusaAdmin, type MedusaAdminPage } from '../lib/medusa-admin';
import { defaultStorage, type Session } from '../lib/session';
import { useSession } from '../lib/session-context';
import { getDeviceName } from '../lib/register-context';
import { SettingsFlatContext, SettingsGroup, SettingsRow, SettingsStackedContext } from '../lib/settings-layout';
import { DEFAULT_SCANNER_SETTINGS, applySoundChange, useScannerSettings } from '../lib/scanner-settings';
import { formatTaxRate, loadCachedSettings, loadCachedPricing, useStoredSettings } from '../lib/store-settings';
import { usePhonePageHeaderTitle } from '../lib/strip-header';
import { useTillName } from '../lib/till-name';
import { DEFAULT_CLOSE_REMINDER, saveCloseReminder, useCloseReminder } from '../lib/close-reminder';
import { useDefaultCustomer } from '../lib/default-customer';
import { useCashierCustomer } from '../lib/cashier-customer';
import { readFetch } from '../lib/limited-fetch';
import { authHeaders, createPosConnector } from '../lib/pos-connector';
import { THEME_CHOICES, useThemeChoice } from '../lib/theme-choice';
import { SCALE_CHOICES, useScaleChoice, type ScaleChoice } from '../lib/scale-choice';
import { brokenScanGap, createKeyClock } from '../lib/use-wedge-scan';
import { useDeviceScans } from '../lib/use-device-scans';
import { playScanTone } from '../lib/scan-beep';
import { playScanFeedback } from '../lib/scan-feedback';
import { currencyFormat, separatorLabel } from '../lib/currency-format';
import { tillCashRounding } from '../lib/cash-rounding';
import { cardPaymentMode, TILL_PAYMENT_METHODS } from '../lib/card-payments';
import { rereadStoreTerminal, resolveReader, useCardReaderChoice, useStoreTerminal, type StoreTerminalRead } from '../lib/card-reader';
import { fetchPaymentProviders, type PaymentProvider } from '../lib/payment-providers';
import { CARD_READERS_PLUGIN_CONTRACT, readPluginContractVersion } from '../lib/plugin-contract';

const buttonClass = 'min-h-11 items-center justify-center rounded-md px-4';
// Shown for any value this till does not hold.
const UNKNOWN = '—';
// v2's nav-and-section layout starts at this width; a phone lists the sections and opens each on its own page.
const SETTINGS_SPLIT_MIN_WIDTH = 768;
// Danger zone's clear action now sits at the foot of General.
const RETIRED_SECTIONS: Record<string, string> = { danger: 'store' };
// Below this width the wide card has no room for the note beside a value. At Spacious the label column and note are about 25% wider.
const ADMIN_SOURCE_MIN_WIDTH: Record<ScaleStep, number> = { compact: 1024, regular: 1024, spacious: 1280 };

function Field({ label, help, className, ...input }: { label: string; help?: string } & ComponentProps<typeof InputField>) {
  return <View className="gap-1">
    <Text className="text-foreground">{label}</Text>
    {help ? <Text className="text-sm text-muted-foreground">{help}</Text> : null}
    <InputField className={cn('min-h-11 rounded-md border border-border px-3 py-2 text-foreground', STANDALONE_FIELD, className)} {...input} />
  </View>;
}
export default function SettingsScreen() {
  const { session } = useSession();
  const phonePageHeaderTitle = usePhonePageHeaderTitle();
  const { available, paired } = useCustomerDisplay();
  // A native till cannot pair a display, so an advertised store gets the row with a note to pair from the web (ar1, 2026-12-08).
  const nativeNote = Platform.OS !== 'web' && !!session?.capabilities?.customerDisplay;
  const { width } = useWindowDimensions();
  // A phone's section page is /settings?section=<id>, its own router entry, so browser and hardware back return to the list.
  const { section } = useLocalSearchParams<{ section?: string }>();
  // A phone keeps the header for the list's Menu or the section's back control.
  const openMenu = useFrameMenu();
  // Without a header the sign-in / refused strip lies over the top of the screen (as on the Sale screen).
  const topInset = useContext(StripHeightContext);
  const sections = !session ? [] : [
    { id: 'store', label: 'General', element: <StoreSection session={session} /> },
    { id: 'tax', label: 'Tax', element: <TaxSection session={session} /> },
    { id: 'printing', label: 'Printing', element: <PrintingSection session={session} /> },
    { id: 'card-readers', label: 'Card readers', element: <CardReadersSection session={session} /> },
    ...(available ? [{ id: 'customer-display', label: 'Customer Display', detail: paired ? 'Paired' : 'Not paired', element: <CustomerDisplaySection session={session} /> }]
      : nativeNote ? [{ id: 'customer-display', label: 'Customer Display', element: <CustomerDisplayNativeNote /> }] : []),
    { id: 'scanner', label: 'Barcode Scanning', element: <ScannerSection session={session} /> },
    { id: 'theme', label: 'Theme', element: <ThemeSection /> },
    { id: 'register', label: 'Register', element: <RegisterSection session={session} /> },
  ];
  const requestedId = section && (RETIRED_SECTIONS[section] ?? section);
  const wideSection = width >= SETTINGS_SPLIT_MIN_WIDTH ? sections.find(({ id }) => id === requestedId)?.id : undefined;
  const [chosenSection, setChosenSection] = useState(wideSection ?? 'store');
  useEffect(() => {
    if (wideSection) setChosenSection(wideSection);
  }, [section, wideSection]);
  if (!session) return <Redirect href="/login" />;
  if (section === 'health') return <Redirect href="/health" />;
  const chosen = sections.find(({ id }) => id === chosenSection) ?? sections[0];
  if (width >= SETTINGS_SPLIT_MIN_WIDTH) return <>
    <Stack.Screen options={{ title: 'Settings', headerShown: !!openMenu, headerLeft: () => <FrameMenuButton /> }} />
    <SettingsLayout layout="split" role="main" aria-label="Settings" navSlot={
      <View testID="settings-nav" className="gap-1 px-2 pb-2" style={{ paddingTop: 8 + topInset }}>
        {sections.map(({ id, label, detail }) => <Pressable key={id} testID={`settings-nav-${id}`} accessibilityRole="button"
          aria-selected={chosenSection === id}
          accessibilityState={{ selected: chosenSection === id }} onPress={() => setChosenSection(id)}
          className={`min-h-11 ${detail ? 'flex-row items-center justify-between gap-2 pl-4 pr-3' : 'justify-center px-4'} rounded-md border ${chosenSection === id ? 'border-border bg-card shadow-sm' : 'border-transparent'}`}>
          <Text className={chosenSection === id ? 'text-sm text-foreground' : 'text-sm text-muted-foreground'}>{label}</Text>
          {detail ? <Text testID={`settings-nav-${id}-detail`} className="text-xs text-muted-foreground">{detail}</Text> : null}
        </Pressable>)}
      </View>
    } contentSlot={
      <ScrollView className="flex-1 bg-background" contentContainerClassName="px-6 pb-6" contentContainerStyle={{ paddingTop: 24 + topInset }}>
        <SectionCard label={chosen.label}>{chosen.element}</SectionCard>
      </ScrollView>
    } />
  </>;
  const sectionId = section && (RETIRED_SECTIONS[section] ?? section);
  const opened = sections.find(({ id }) => id === sectionId);
  const chevron = <View testID="settings-list-chevron" className="text-muted-foreground"><ChevronRightIcon size={20} /></View>;
  // v2's phone Settings: a plain list of the section names, each with a chevron, opening that section's page.
  if (!opened) return <ScrollView className="flex-1 bg-background" role="main" aria-label="Settings" testID="settings-list"
    contentContainerClassName="pb-6" contentContainerStyle={{ paddingTop: 8 + topInset }}>
    <Stack.Screen options={{ title: 'Settings', headerShown: !!openMenu, headerLeft: () => <FrameMenuButton />, headerRight: () => <View className="pr-4"><AreaAccountButton /></View> }} />
    <SettingsFlatContext.Provider value={true}>
      {sections.map(({ id, label, detail }) => <Pressable key={id} testID={`settings-list-${id}`} accessibilityRole="button" accessibilityLabel={label}
        onPress={() => router.push({ pathname: '/settings', params: { section: id } })} className="min-h-11 justify-center px-2">
        <SettingsRow label={label} actionAlign="end" action={detail ? <View className="flex-row items-center gap-2">
          <Text testID={`settings-list-${id}-detail`} className="text-sm text-muted-foreground">{detail}</Text>{chevron}
        </View> : chevron} />
      </Pressable>)}
    </SettingsFlatContext.Provider>
  </ScrollView>;
  return <ScrollView className="flex-1 bg-background" role="main" aria-label="Settings" contentContainerClassName="px-4 pb-6"
    contentContainerStyle={{ paddingTop: 16 + topInset }}>
    {/* The card carries the section name; the tab keeps it as its title. */}
    <Stack.Screen options={{ title: opened.label, ...phonePageHeaderTitle, headerShown: true,
      headerLeft: () => <SettingsBackButton />, headerRight: () => <View className="pr-4"><AreaAccountButton /></View> }} />
    <SectionCard label={opened.label}>
      <SettingsStackedContext.Provider value={true}>{opened.element}</SettingsStackedContext.Provider>
    </SectionCard>
  </ScrollView>;
}
function SectionCard({ label, children }: { label: string; children: ReactNode }) {
  return <Card testID="settings-section-card" className="w-full">
    <View className="border-b border-border px-4 py-3">
      <Text testID="settings-section-title" accessibilityRole="header" className="text-lg font-semibold text-card-foreground">{label}</Text>
    </View>
    <View className="gap-6 p-4">
      <SettingsFlatContext.Provider value={true}>{children}</SettingsFlatContext.Provider>
    </View>
  </Card>;
}
// A section page opened directly by URL has nothing under it, so back replaces it with the list.
function SettingsBackButton() {
  return <Pressable testID="settings-back" accessibilityRole="button" accessibilityLabel="Back to Settings"
    onPress={() => (router.canGoBack() ? router.back() : router.replace('/settings'))}
    className="ml-1 min-h-11 flex-row items-center gap-1 rounded-md pr-2">
    <ChevronLeftIcon size={24} />
    <Text className="text-foreground">Settings</Text>
  </Pressable>;
}
// As in v2, a phone shows the source and Open link under each read-only value.
function AdminLink({ session, label, page, testID }: { session: Session; label: string; page: MedusaAdminPage; testID: string }) {
  const flat = useContext(SettingsFlatContext);
  const stacked = useContext(SettingsStackedContext);
  const { width } = useWindowDimensions();
  const { step } = useScale();
  const link = <Pressable testID={testID} accessibilityRole="link" accessibilityLabel={`Open ${label} in Medusa Admin`}
    className="-my-3 min-h-11 flex-row items-center gap-1" onPress={() => openMedusaAdmin(medusaAdminUrl(session.baseUrl, page))}>
    <Text className="text-sm text-primary">Open</Text>
    <ExternalLinkIcon size={14} className="text-primary" />
  </Pressable>;
  if (flat && !stacked && width < ADMIN_SOURCE_MIN_WIDTH[step]) return link;
  return <View className="flex-row items-center gap-3">
    <Text testID={`${testID}-source`} className="text-sm text-muted-foreground">Set in Medusa Admin</Text>
    {link}
  </View>;
}
function StoreSection({ session }: { session: Session }) {
  const [held] = useState(() => ({ settings: loadCachedSettings(defaultStorage(), session.baseUrl), pricing: loadCachedPricing(defaultStorage(), session.baseUrl) }));
  const [format] = useState(() => currencyFormat(held.pricing?.currency));
  const region = held.settings?.regions?.find((entry) => entry.id === held.pricing?.pricingContext?.region_id);
  const cashRounding = !region || !held.pricing ? UNKNOWN
    : tillCashRounding(session.capabilities, region.cashRoundingIncrement, held.pricing.currency)
      ? `Nearest ${region.cashRoundingIncrement}` : 'Off';
  // In the section card a two-line value reads from the left, as v2's do.
  const flat = useContext(SettingsFlatContext);
  return <>
  <SettingsGroup title="Store" description="Read-only. Set in Medusa Admin." testID="settings-store">
    <SettingsRow label="Store name" action={
      <Text testID="settings-store-name" className={`max-w-40 ${flat ? '' : 'text-right '}text-sm text-foreground`}>{held.settings?.storeName || UNKNOWN}</Text>
    } aside={<AdminLink session={session} label="Store name" page="store" testID="settings-store-name-admin" />} />
    {/* The till's currency follows its region. */}
    <SettingsRow label="Currency" divider action={
      <Text testID="settings-store-currency" className="max-w-40 text-right text-sm text-foreground">{held.pricing?.currency || UNKNOWN}</Text>
    } aside={<AdminLink session={session} label="Currency" page="regions" testID="settings-store-currency-admin" />} />
    <SettingsRow label="Cash rounding" divider action={
      <Text testID="settings-store-cash-rounding" className="max-w-40 text-right text-sm text-foreground">{cashRounding}</Text>
    } aside={<AdminLink session={session} label="Cash rounding" page="regions" testID="settings-store-cash-rounding-admin" />} />
    <SettingsRow label="Stock location" divider action={
      <View className={`max-w-40 ${flat ? 'items-start' : 'items-end'}`}>
        <Text testID="settings-store-location" className={`max-w-40 ${flat ? '' : 'text-right '}text-sm text-foreground`}>{held.settings?.location.name || UNKNOWN}</Text>
        {held.settings?.location.addressLine ? <Text testID="settings-store-location-address" className={`${flat ? '' : 'text-right '}text-xs text-muted-foreground`}>{held.settings.location.addressLine}</Text> : null}
      </View>
    } aside={<AdminLink session={session} label="Stock location" page="locations" testID="settings-store-location-admin" />} />
    <SettingsRow label="Sales channel" divider action={
      <Text testID="settings-store-sales-channel" className={`max-w-40 ${flat ? '' : 'text-right '}text-sm text-foreground`}>{held.settings?.salesChannel?.name || UNKNOWN}</Text>
    } aside={<AdminLink session={session} label="Sales channel" page="salesChannels" testID="settings-store-sales-channel-admin" />} />
  </SettingsGroup>
  {/* v2's General holds the default customer between Store and Currency & numbers. */}
  <DefaultCustomerSection session={session} />
  <SettingsGroup divider title="Currency & numbers" description="Read-only. The currency follows the till's region, set in Medusa Admin; separators follow this device's language." testID="settings-currency">
    <SettingsRow label="Symbol" action={
      <Text testID="settings-currency-symbol" className="max-w-40 text-right text-sm text-foreground">{format ? format.symbol : UNKNOWN}</Text>
    } />
    <SettingsRow label="Currency position" divider action={
      <Text testID="settings-currency-position" className="max-w-40 text-right text-sm text-foreground">{format ? (format.symbolPosition === 'left' ? 'Left' : 'Right') : UNKNOWN}</Text>
    } />
    <SettingsRow label="Decimal separator" divider action={
      <Text testID="settings-currency-decimal" className="max-w-40 text-right text-sm text-foreground">{format ? separatorLabel(format.decimalSeparator) : UNKNOWN}</Text>
    } />
    <SettingsRow label="Number of decimals" divider action={
      <Text testID="settings-currency-decimals" className="max-w-40 text-right text-sm text-foreground">{format ? String(format.decimals) : UNKNOWN}</Text>
    } />
    <SettingsRow label="Thousand separator" divider action={
      <Text testID="settings-currency-thousands" className="max-w-40 text-right text-sm text-foreground">{format ? separatorLabel(format.thousandsSeparator) : UNKNOWN}</Text>
    } />
    <SettingsRow label="Example" divider action={
      <Text testID="settings-currency-example" className="max-w-40 text-right text-sm text-foreground">{format ? format.example : UNKNOWN}</Text>
    } />
  </SettingsGroup>
  <SettingsGroup divider title="Feedback" description="Report a problem or suggest a change. Opens the tester feedback form on GitHub." testID="settings-feedback">
    <SettingsRow label="Send feedback" action={
      <Pressable testID="settings-feedback-link" accessibilityRole="link" accessibilityLabel="Send feedback"
        className="min-h-11 flex-row items-center gap-1" onPress={() => { openFeedbackUrl(feedbackUrl({
          appVersion, platform: Platform.OS,
          userAgent: Platform.OS === 'web' ? navigator.userAgent : undefined,
          backendUrl: session.baseUrl,
        })); }}>
        <Text className="text-sm text-primary">Open</Text>
        <ExternalLinkIcon size={14} className="text-primary" />
      </Pressable>
    } />
  </SettingsGroup>
  <ClearLocalDataRow />
  </>;
}
function TaxSection({ session }: { session: Session }) {
  const held = useStoredSettings(session.baseUrl);
  const taxRates = held.settings?.taxRates;
  const locale = getLocales()[0]?.languageTag ?? 'en';
  return <View testID="settings-tax" className="gap-6">
    <SettingsGroup title="Calculation" description="Read-only. Set per region in Medusa Admin.">
      <SettingsRow label="Region" action={
        <Text testID="settings-store-region" className="max-w-40 text-right text-sm text-foreground">{held.settings?.regions?.find((region) => region.id === held.pricing?.pricingContext?.region_id)?.name || UNKNOWN}</Text>
      } aside={<AdminLink session={session} label="Region" page="regions" testID="settings-store-region-admin" />} />
      <SettingsRow label="Prices include tax" divider action={
        <Text testID="settings-store-prices-include-tax" className="max-w-40 text-right text-sm text-foreground">{held.pricing?.pricesIncludeTax === true ? 'Yes' : held.pricing?.pricesIncludeTax === false ? 'No' : UNKNOWN}</Text>
      } aside={<AdminLink session={session} label="Prices include tax" page="regions" testID="settings-store-prices-include-tax-admin" />} />
    </SettingsGroup>
    <SettingsGroup divider title="Tax Rates" testID="settings-tax-rates">
      {taxRates?.length ? taxRates.map((taxRate, index) => <SettingsRow key={index} label={taxRate.name} divider={index > 0} action={
        <Text testID={`settings-tax-rate-${index}`} className="max-w-40 text-right text-sm text-foreground">{formatTaxRate(taxRate, locale)}</Text>
      } aside={<AdminLink session={session} label={taxRate.name} page="taxRegions" testID={`settings-tax-rate-${index}-admin`} />} />) : <SettingsRow label="Tax rates" action={
        <Text testID="settings-tax-rates-none" className="max-w-40 text-right text-sm text-foreground">{taxRates ? 'None' : UNKNOWN}</Text>
      } aside={<AdminLink session={session} label="Tax rates" page="taxRegions" testID="settings-tax-rates-admin" />} />}
    </SettingsGroup>
  </View>;
}
function RegisterSection({ session }: { session: Session }) {
  const storage = defaultStorage();
  const { tillName, save } = useTillName(storage, session.baseUrl);
  const { closeAt, save: saveTime } = useCloseReminder(storage, session.baseUrl);
  const [invalidTime, setInvalidTime] = useState<{ text: string | null; error: string; typing: boolean } | null>(null);
  // Every half-typed time is refused, so that message waits until the cashier leaves the field; a refused write shows at once.
  function onChangeTime(time: string | null, text = time) {
    let typing = true;
    try {
      saveCloseReminder(null, session.baseUrl, time); // Without storage this only checks the time's form.
      typing = false;
      saveTime(time); setInvalidTime(null);
    } catch (err) { setInvalidTime({ text, typing, error: err instanceof Error ? err.message : 'Could not save.' }); }
  }
  const onLeaveTime = () => setInvalidTime((current) => current && { ...current, typing: false });
  const [nameInput, setNameInput] = useState(tillName ?? '');
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  function onSave() {
    clearTimeout(timer.current);
    try {
      save(nameInput);
      setError(null);
      setSaved(!!storage);
      if (storage) timer.current = setTimeout(() => setSaved(false), SAVED_HOLD_MS);
    } catch (err) { setSaved(false); setError(err instanceof Error ? err.message : 'Could not save.'); }
  }
  return <SettingsGroup title="Register" testID="settings-register">
    <View className="gap-4 p-4">
      <Field accessibilityLabel="Till name" label="Till name" value={nameInput}
        onChangeText={(text) => { setNameInput(text); setSaved(false); }}
        help={`Shown to another till that finds this register open or takes it over. Leave empty to use “${getDeviceName()}”.`} />
      {error ? <Text role="alert" className="text-sm text-destructive">{error}</Text> : null}
      <View className="flex-row items-center gap-3">
        <Pressable accessibilityRole="button" accessibilityLabel="Save till name" onPress={onSave} className={`${buttonClass} bg-primary`}>
          <Text className="font-semibold text-primary-foreground">Save</Text>
        </Pressable>
        {saved && <SavedMark name="till-name" />}
      </View>
    </View>
    <SettingsRow label="Remind the cashier to close at" actionAlign="end" divider action={
      <Switch size="sm" accessibilityLabel="Remind the cashier to close at" testID="settings-close-reminder" className="flex-row"
        checked={closeAt !== null} onCheckedChange={(on) => onChangeTime(on ? DEFAULT_CLOSE_REMINDER : null, invalidTime?.text ?? null)} />
    } />
    <View className="gap-1 px-4 pb-4">
      {closeAt !== null && <Field accessibilityLabel="Close at" label="Close at" testID="settings-close-reminder-time"
        value={invalidTime?.text ?? closeAt} onChangeText={onChangeTime} onBlur={onLeaveTime} onSubmitEditing={onLeaveTime} />}
      {invalidTime && !invalidTime.typing && <Text role="alert" className="text-sm text-destructive">{invalidTime.error}</Text>}
      <Text className="text-sm text-muted-foreground">After this time the register shows Overdue, and an empty cart offers Close register. Kept on this till only.</Text>
    </View>
  </SettingsGroup>;
}
function DefaultCustomerSection({ session }: { session: Session }) {
  const { customer, save } = useDefaultCustomer(defaultStorage(), session.baseUrl);
  const [open, setOpen] = useState(false);
  const [mark, setMark] = useState<MarkOutcome | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  /** False when this device refused the write. */
  function writeAndMark(write: () => void): boolean {
    clearTimeout(timer.current);
    let outcome: MarkOutcome = 'saved';
    try { write(); } catch { outcome = 'failed'; }
    setMark(defaultStorage() && outcome);
    timer.current = setTimeout(() => setMark(null), SAVED_HOLD_MS);
    return outcome === 'saved';
  }
  const markInDialog = open && mark === 'failed'; // A refused choice leaves the dialog open over the field.
  const { reportUnauthorized } = useSession();
  const connector = useMemo(() => createPosConnector(), []);
  const context = useMemo<SyncContext>(() => ({ connectorId: connector.id, baseUrl: session.baseUrl,
    headers: authHeaders(session.token), fetch: readFetch }), [connector.id, session.baseUrl, session.token]);
  const onError = (error: unknown) => { if (error instanceof ConnectorUnauthorizedError && error.code === 'unauthorized') reportUnauthorized(); };
  const cashier = useCashierCustomer(defaultStorage(), session,
    connector.searchCustomers ? (q) => connector.searchCustomers!(context, q) : undefined, onError);
  const cashierStatus = { off: null, resolving: 'Looking for your customer in Medusa…',
    found: `New sales start on ${cashier.customer?.name}, the customer in Medusa with your email.`,
    none: `No customer in Medusa has your email, ${session.email}. New sales start on the default customer above.`,
    offline: `Couldn't check Medusa. New sales start on ${cashier.customer?.name ?? 'the default customer above'}.` }[cashier.status];
  const name = customer?.name ?? 'Guest';
  const available = !!connector.searchCustomers;
  // v2 greys out the default customer field while the cashier switch is on.
  const locked = !available || cashier.on;
  const wide = useWindowDimensions().width >= SETTINGS_SPLIT_MIN_WIDTH;
  // v2's one select-style field: the current default, opening a dialog to choose Guest or a customer.
  return <SettingsGroup divider title="Customer" testID="settings-default-customer">
    <SettingsRow label="Default customer" description="Pre-selected on every new cart. Saved on this till only." action={<View className={cn('flex-row items-center gap-2', wide && 'w-full')}>
      <Pressable testID="settings-default-customer-field" accessibilityRole="button" accessibilityLabel={`Default customer: ${name}`}
        disabled={locked} accessibilityState={{ disabled: locked }} onPress={() => setOpen(true)}
        className={`min-h-11 ${wide ? 'w-full max-w-72 shrink' : 'w-44'} flex-row items-center justify-between gap-2 rounded-md border border-border bg-background px-3${locked ? ' opacity-50' : ''}`}>
        <Text testID="settings-default-customer-current" numberOfLines={1} className="shrink text-sm text-foreground">{name}</Text>
        <View className="text-muted-foreground"><ChevronDownIcon size={18} /></View>
      </Pressable>
      {mark && !markInDialog && <SavedMark name="default-customer" outcome={mark} />}
    </View>} />
    {!available && <View className="px-4 pb-4">
      <Text className="text-muted-foreground">Customers aren't available for this store.</Text>
    </View>}
    {available && <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent testID="settings-default-customer-dialog"><DialogTitle>Default customer</DialogTitle>
        {markInDialog && <SavedMark name="default-customer" outcome="failed" />}
        <ScrollView contentContainerClassName="gap-3">
          {/* v2's Guest row is TallyUI's (`withGuest`); choosing it saves no default customer. */}
          <CustomerPicker withGuest showAvatar selected={customer}
            // Settings has no sync state; the picker reports a failed search itself.
            online={true} search={(q, page) => connector.searchCustomersPage
              ? connector.searchCustomersPage(context, q, { limit: CUSTOMER_PAGE_SIZE, page: page ?? 1 }).then(r => r.customers)
              : page && page > 1 ? Promise.resolve([]) : connector.searchCustomers!(context, q)}
            {...(connector.searchCustomersPage && { browse: (page?: number) => connector.searchCustomersPage!(context, '',
              { limit: CUSTOMER_PAGE_SIZE, page: page ?? 1 }).then(r => r.customers) })}
            onSelect={(c) => { if (writeAndMark(() => save(c ? { id: c.id, name: c.name, ...(c.email !== undefined ? { email: c.email } : {}) } : null))) setOpen(false); }}
            onError={(error) => { if (error instanceof ConnectorUnauthorizedError && error.code === 'unauthorized') reportUnauthorized(); }} />
        </ScrollView>
      </DialogContent>
    </Dialog>}
    {connector.searchCustomers && <SettingsRow label="Default customer is cashier" actionAlign="end" divider action={
      // TallyUI's Switch track sets no flex direction and react-native-web defaults to column, so
      // items-center would center the thumb and the "on" translate would push it past the track.
      <Switch size="sm" accessibilityLabel="Default customer is cashier" testID="settings-default-customer-is-cashier" className="flex-row"
        checked={cashier.on} onCheckedChange={(on) => writeAndMark(() => cashier.setOn(on))} />
    } />}
    {connector.searchCustomers && cashierStatus ? <View className="px-4 pb-4">
      <Text testID="settings-default-customer-cashier-status" className="text-sm text-muted-foreground">{cashierStatus}</Text>
    </View> : null}
  </SettingsGroup>;
}
function PrintingSection({ session }: { session: Session }) {
  return <>
  <PrintersGroup session={session} />
  <ReceiptTemplatesGroup session={session} />
  </>;
}
function CustomerDisplaySection({ session }: { session: Session }) {
  const { pairing, service, startPairing } = useCustomerDisplay();
  const pairingView = useTillPairing(pairing);
  const [expired, setExpired] = useState(false);
  // v2 reads paired displays on open. A service started later for pairing lists them itself.
  useEffect(() => { void service?.refresh().catch(() => {}); }, []);
  useEffect(() => { if (!pairing) return;
    const { phase } = pairing;
    setExpired(phase.phase === 'idle' && phase.error === 'expired');
    return pairing.onChange(() => setExpired(pairing.phase.phase === 'idle' && pairing.phase.error === 'expired'));
  }, [pairing]);
  useEffect(() => () => {
    if (!pairing) return;
    const { phase } = pairing;
    if (phase.phase === 'minting' || phase.phase === 'code' || (phase.phase === 'idle' && phase.error === 'expired')) pairing.cancel();
  }, [pairing]);
  return <CustomerDisplaySettings pairing={pairing === null && expired ? { phase: { phase: 'idle', error: 'expired' }, forgetError: null } : pairingView}
    displays={useTillDisplays(service)} onStartPairing={startPairing}
    onConfirm={(id) => pairing?.confirm(id)} onDecline={(id) => pairing?.decline(id)}
    onCancelPairing={() => pairing?.cancel()} onForget={(id) => pairing?.forget(id)} displayPageSlot={
    <SettingsGroup title="Display page">
      <SettingsRow label="Display page URL" action={<DisplayPageAddress url={displayPageUrl(window.location.origin, session.baseUrl)} />} />
    </SettingsGroup>
  } />;
}
function CustomerDisplayNativeNote() {
  return <Text testID="customer-display-native-note" className="text-sm text-muted-foreground">
    Customer displays pair from MedusaPOS in a web browser. Open this store's MedusaPOS on a computer or tablet browser to pair a display.
  </Text>;
}

function DisplayPageAddress({ url }: { url: string }) {
  const stacked = useContext(SettingsStackedContext);
  const [copyStatus, setCopyStatus] = useState('');
  async function copyUrl() {
    try { await navigator.clipboard.writeText(url); setCopyStatus('Copied.'); }
    catch { setCopyStatus('Could not copy. Select the address and copy it.'); }
  }
  return <View className={cn('min-w-0 shrink self-stretch gap-2', stacked ? 'items-start' : 'items-end')}>
    <Text selectable className={cn('min-w-0 max-w-full shrink break-all font-mono text-xs text-foreground', !stacked && 'text-right')} testID="display-page-url">{url}</Text>
    <View className={cn('max-w-full flex-row flex-wrap gap-2', !stacked && 'justify-end')}>
      <Button variant="outline" size="sm" testID="display-page-url-copy" onPress={copyUrl}><TallyText>Copy URL</TallyText></Button>
      <Button variant="outline" size="sm" testID="display-page-url-open" onPress={() => window.open(url, '_blank', 'noopener,noreferrer')}>
        <TallyText>Open in browser</TallyText>
      </Button>
    </View>
    {copyStatus ? <Text className={cn('max-w-full', !stacked && 'text-right')} testID="display-page-url-copy-status" accessibilityLiveRegion="polite">{copyStatus}</Text> : null}
  </View>;
}

// ADR 0027 §6, as v2's Card readers: the store's readers, and the one this till takes card on. The row reading Selected is
// the reader the shared read resolves for this till.
function StoreReadersGroup({ store, choice, onChoose, onRetry, methodName }: { store: StoreTerminalRead; choice: string | null; onChoose: (id: string) => boolean; onRetry: () => Promise<void>; methodName?: string }) {
  const [saveFailed, setSaveFailed] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const hardware = store.readers;
  const resolved = hardware ? resolveReader(hardware, choice) : null;
  const empty = hardware?.readers.length === 0;
  return <SettingsGroup
    title={empty ? 'Card readers' : 'Smart readers'}
    testID="settings-card-readers"
    description={empty ? 'Readers this till can take card payments with.' : 'The store drives these over the network. This till pays with the selected one.'}
  >
    {empty ? <View className="px-4 pb-4">
      <Text testID="settings-card-readers-empty" className="text-sm text-muted-foreground">No card readers are set up for this store. Register them in Stripe, at the store's Terminal location.</Text>
    </View> : null}
    {hardware ? hardware.readers.map((reader, index) => {
      const state = hardware.lockToDefault
        ? (reader.id === hardware.defaultReader ? 'Set by the store' : null)
        : (reader.id === resolved?.id ? 'Selected' : undefined);
      const online = reader.status === 'online';
      return <View key={reader.id} testID={`settings-card-reader-${reader.id}`} className={cn('flex-row items-center gap-3 px-4 py-3', index > 0 && 'border-t border-border')}>
        <View className="text-muted-foreground"><CreditCardIcon size={20} /></View>
        <View className="min-w-0 flex-1 gap-1">
          <View className="flex-row flex-wrap items-center gap-2">
            <Text className="text-sm font-medium text-foreground">{reader.label}</Text>
            {methodName !== undefined ? <Badge variant="secondary" label={methodName} testID={`settings-card-reader-${reader.id}-method`} /> : null}
          </View>
          <View className="flex-row flex-wrap items-center gap-2">
            <StatusBadge size="caption" variant={online ? 'ok' : 'muted'} label={online ? 'Online' : 'Offline'} testID={`settings-card-reader-${reader.id}-status`} />
            {state === 'Set by the store' ? <Text testID={`settings-card-reader-${reader.id}-state`} className="text-xs text-muted-foreground">Set by the store</Text> : null}
          </View>
        </View>
        {state === 'Selected'
          ? <Badge variant="default" label="Selected" testID={`settings-card-reader-${reader.id}-state`} />
          : state === undefined && online
            ? <Button variant="ghost" className="min-h-11" testID={`settings-card-reader-${reader.id}-use`} onPress={() => setSaveFailed(!onChoose(reader.id))}>
              <TallyText>Use this reader</TallyText>
            </Button>
            : null}
      </View>;
    }) : <View className="items-start gap-2 px-4 pb-4">
      <Text testID="settings-card-readers-failed" role="alert" className="text-sm text-muted-foreground">Couldn't load the store's card readers.</Text>
      <Button variant="ghost" className="min-h-11" testID="settings-card-readers-retry" disabled={retrying}
        onPress={() => { setRetrying(true); void onRetry().finally(() => setRetrying(false)); }}>
        <TallyText>Retry</TallyText>
      </Button>
    </View>}
    {saveFailed ? <View className="px-4 pb-4">
      <Text testID="settings-card-readers-save-failed" role="alert" className="text-sm text-destructive">Couldn't save the card reader on this device. Nothing changed.</Text>
    </View> : null}
  </SettingsGroup>;
}

function CardReadersSection({ session }: { session: Session }) {
  const { choice, save } = useCardReaderChoice(defaultStorage(), session.baseUrl);
  const store = useStoreTerminal(session, loadCachedPricing(defaultStorage(), session.baseUrl)?.currency ?? null, choice);
  // The till may have read the readers long ago, so opening reads them again. After the hook above, so its own first read is joined.
  useEffect(() => { void rereadStoreTerminal(session.baseUrl); }, [session.baseUrl]);
  const mode = cardPaymentMode(TILL_PAYMENT_METHODS);
  // An undefined answer is not in yet; a null one failed. Kept with the session it answers, so another session starts at loading.
  const sessionKey = `${session.baseUrl} ${session.token}`;
  const [read, setRead] = useState<{ session: string; providers?: PaymentProvider[] | null; contract?: number | null }>({ session: sessionKey });
  const [retrying, setRetrying] = useState(false);
  const { providers, contract } = read.session === sessionKey ? read : {};
  // Each new read outdates the one before it; so does a new session, or closing the section.
  const lastRead = useRef(0);
  function readStoreAnswers() {
    const id = ++lastRead.current;
    const regionId = loadCachedPricing(defaultStorage(), session.baseUrl)?.pricingContext?.region_id;
    return { isLast: () => lastRead.current === id,
      providers: fetchPaymentProviders(session, undefined, regionId), contract: readPluginContractVersion(session) };
  }
  useEffect(() => {
    const answers = readStoreAnswers();
    setRead({ session: sessionKey });
    setRetrying(false);
    void answers.providers.then((providers) => { if (answers.isLast()) setRead((current) => ({ ...current, providers })); });
    void answers.contract.then((contract) => { if (answers.isLast()) setRead((current) => ({ ...current, contract })); });
    return () => { lastRead.current += 1; };
  }, [session.baseUrl, session.token]);
  // Waits for the terminal too, so a store whose readers are now on never reads as having none in between.
  async function retry() {
    setRetrying(true);
    const answers = readStoreAnswers();
    const [providers, contract] = await Promise.all([answers.providers, answers.contract, rereadStoreTerminal(session.baseUrl)]);
    if (!answers.isLast()) return;
    setRead({ session: sessionKey, providers, contract });
    setRetrying(false);
  }
  // Only a plugin on contract 6 marks its terminal providers and answers for the till's region.
  const current = typeof contract === 'number' && contract >= CARD_READERS_PLUGIN_CONTRACT;
  const failed = contract === null || (current && providers === null);
  const loading = contract === undefined || (current && providers === undefined);
  const readers = current ? (providers ?? []).filter((provider) => provider.terminal) : [];
  const how = mode && `At checkout, pick ${mode.method}, take the payment on the card terminal, then type its receipt number in Terminal reference.`;
  if (store?.on) return <><StoreReadersGroup store={store} choice={choice} onChoose={save} onRetry={() => rereadStoreTerminal(session.baseUrl)} methodName={mode?.method} /><PaymentProvidersGroup providers={providers ?? []} /></>;
  return <><SettingsGroup title="Card readers" testID="settings-card-readers" description="Readers this till can take card payments with.">
    {readers.map((reader, index) => <SettingsRow key={reader.id} label={reader.name} testID={`settings-card-reader-${reader.id}`} divider={index > 0} action={
      <Text testID={`settings-card-reader-${reader.id}-state`} className="max-w-40 text-right text-sm text-muted-foreground">Not paired</Text>
    } />)}
    {mode ? <View className={`gap-2 px-4 pb-4${readers.length ? ' pt-2' : ''}`}>
      {loading ? <Text testID="settings-card-readers-loading" className="text-sm text-muted-foreground">Loading card readers…</Text> : null}
      {failed ? <View className="items-start gap-2">
        <Text testID="settings-card-readers-read-failed" role="alert" className="text-sm text-destructive">Couldn't read this store's card readers. Check the connection and try again.</Text>
        <Button variant="ghost" className="min-h-11" testID="settings-card-readers-read-retry" disabled={retrying} onPress={() => { void retry(); }}>
          <TallyText>Retry</TallyText>
        </Button>
      </View> : null}
      <Text testID="settings-card-readers-how" className="text-sm text-muted-foreground">{readers.length
        ? 'These readers take payments from the till once the store turns on card readers. Until then, take the payment on the reader, then type its receipt number in Terminal reference at checkout.'
        : loading || failed ? how : `No card readers are set up for this store. ${how}`}</Text>
      {typeof contract === 'number' && !current ? <Text testID="settings-card-readers-update" className="text-sm text-muted-foreground">Update the MedusaPOS plugin on the store to list its card readers here.</Text> : null}
    </View> : <View className="px-4 pb-4">
      <Text testID="settings-card-readers-none" className="text-sm text-muted-foreground">This till takes no card payments.</Text>
    </View>}
  </SettingsGroup>
  <PaymentProvidersGroup providers={providers ?? []} />
  </>;
}
// Match the key glyphs in v2's test-panel.tsx.
function keyGlyph(key: string) {
  if (key === 'Shift') return '⇧';
  if (key === 'Enter' || key === 'Return') return '↵';
  return key.length === 1 ? key : '';
}

// TU's count fields keep a refused draft on screen; its text fields fall back to the stored value.
const DRAFT_KEEPING_FIELDS = new Set(['threshold', 'minChars']);
const SCANNER_TEST_SETTLE_MS = 400; // WCPOS v2's scanner test settle time.
function ScannerSection({ session }: { session: Session }) {
  const { settings, save } = useScannerSettings(defaultStorage(), session.baseUrl, session.email);
  const [resetCount, setResetCount] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [cameraSupported] = useState(cameraScanSupported);
  const refusedKeys = useRef(new Set<string>());
  const values: BarcodeScanningValues = { threshold: settings.avgKeyMs, minChars: settings.minChars, prefix: settings.prefix, suffix: settings.suffix };
  const [fieldMark, setFieldMark] = useState<ComponentProps<typeof BarcodeScanningSettings>['fieldMark']>(null);
  useEffect(() => {
    if (fieldMark?.outcome !== 'saved') return;
    const hold = setTimeout(() => setFieldMark(null), SAVED_HOLD_MS);
    return () => clearTimeout(hold);
  }, [fieldMark]);
  function onChange(changes: Partial<BarcodeScanningValues>) {
    const { threshold = settings.avgKeyMs, ...patch } = changes;
    // As v2's savedKeys: a value the till already holds is not a change, so it neither sets nor moves the mark.
    const field = (Object.keys(changes) as (keyof BarcodeScanningValues)[]).filter((key) => changes[key] !== values[key]).pop();
    try { save({ ...settings, ...patch, avgKeyMs: threshold }); }
    catch (err) {
      for (const key of Object.keys(changes)) {
        if (DRAFT_KEEPING_FIELDS.has(key)) refusedKeys.current.add(key);
      }
      if (field) setFieldMark({ field, outcome: 'failed' });
      setError(err instanceof Error ? err.message : 'Could not save.'); return;
    }
    for (const key of Object.keys(changes)) refusedKeys.current.delete(key);
    if (!refusedKeys.current.size) setError(null);
    if (field) setFieldMark({ field, outcome: 'saved' });
    // The refused field is back at its stored value: nothing is unsaved any more.
    else if (fieldMark?.outcome === 'failed' && fieldMark.field in changes) setFieldMark(null);
  }
  const trace = useRef<TraceKey[]>([]), timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [keyClock] = useState(createKeyClock);
  const latest = useRef(settings); latest.current = settings;
  const [keyDisplay, setKeyDisplay] = useState('');
  const [attempts, setAttempts] = useState<TraceKey[][]>([]);
  const [deviceCode, setDeviceCode] = useState<string | null>(null);
  const pathname = usePathname();
  useDeviceScans(pathname === '/settings', code => {
    setDeviceCode(code);
    playScanFeedback(settings, 'success');
  });
  const keys = attempts[0]?.map(entry => entry.key) ?? [];
  const history = attempts.map(attempt => analyzeAttempt(attempt, settings));
  const analysis = history[0] ?? null;
  const detectedCode = deviceCode ?? history.find(result => result.detectedAsScan && !result.tooShort)?.code ?? '';
  useEffect(() => () => clearTimeout(timer.current), []);
  function analyzeAttempt(attempt: TraceKey[], { avgKeyMs: threshold, minChars, prefix, suffix }: typeof settings): TraceAnalysis {
    let result = analyzeScanTrace(attempt, { threshold, minChars, prefix, suffix, gapRule: 'every' });
    const printable = attempt.filter(entry => entry.key.length === 1);
    const gaps = printable.map((entry, index) => index === 0 ? 0 : entry.timeMs - printable[index - 1].timeMs);
    const gap = brokenScanGap(gaps, threshold);
    if (gap !== null) {
      const largestGap = Math.max(gap, ...gaps.filter(ms => ms >= threshold && ms < WEDGE_END_OF_SCAN_MS));
      // 8 ms is TU analyzeScanTrace's THRESHOLD_HEADROOM_MS.
      const value = Math.ceil(largestGap + 8);
      result = { ...result, detectedAsScan: false, code: '', tooShort: false, nearMiss: true, avgGapMs: gap,
        suggestions: [{ kind: 'raise-threshold', value, settings: { threshold: value } }] };
    }
    return result;
  }
  function finishTrace() {
    const attempt = trace.current;
    trace.current = [];
    setAttempts(previous => [attempt, ...previous].slice(0, 5));
    const result = analyzeAttempt(attempt, latest.current);
    if (result.detectedAsScan && !result.tooShort) {
      setDeviceCode(null);
      playScanFeedback(latest.current, 'success');
    }
  }
  function captureKey(event: NativeSyntheticEvent<TextInputKeyPressEventData>) {
    recordKey(event.nativeEvent.key, keyClock(event.nativeEvent));
  }
  function recordKey(key: string, timeMs: number) {
    clearTimeout(timer.current);
    const first = trace.current.length === 0;
    trace.current.push({ key, timeMs });
    setKeyDisplay(previous => (first ? '' : previous) + keyGlyph(key));
    timer.current = setTimeout(finishTrace, SCANNER_TEST_SETTLE_MS);
  }
  const isWeb = Platform.OS === 'web';
  const readoutProps: ComponentProps<typeof InputField> = {
    className: 'bg-accent font-mono text-accent-foreground',
    // React Native Web also sets HTML disabled for the ARIA prop, preventing keyboard selection.
    ref: isWeb ? node => {
      if (node instanceof HTMLInputElement) node.setAttribute('aria-disabled', 'true');
    } : undefined,
  };
  useEffect(() => {
    if (!isWeb) return;
    const handler = (event: KeyboardEvent) => {
      const target = event.target;
      if (target instanceof HTMLElement && (target.matches('input, textarea, select') || target.isContentEditable)) return;
      if (!event.repeat) recordKey(event.key, keyClock(event));
    };
    window.addEventListener('keydown', handler, true);
    return () => window.removeEventListener('keydown', handler, true);
  }, [isWeb]);
  return <View testID="settings-scanner" className="gap-6">
    <BarcodeScanningSettings key={resetCount} values={values} fieldMark={fieldMark}
      sound={{ values: { enabled: settings.playSound, theme: settings.soundTheme, volume: settings.soundVolume,
        success: settings.soundSuccess, failure: settings.soundFailure, ...(Platform.OS !== 'web' && { haptic: settings.soundHaptic }) },
        onChange: (change) => {
          try {
            save(applySoundChange(settings, change));
            setSwitchError(null);
          } catch (err) { setSwitchError(err instanceof Error ? err.message : 'Could not save.'); }
        }, onTest: (theme, kind) => playScanTone(theme, kind, settings.soundVolume) }}
      onChange={onChange} inputSources={useScannerInputSources()} test={{ analysis, keys, history,
        onOpenTroubleshooting: () => { void Linking.openURL(`${SCANNER_GUIDE_URL}#if-a-scan-doesnt-come-through`); }, capture: <View className="gap-3 py-3">
        <Field label="Keypress Event" accessibilityLabel="Keypress Event" testID="settings-scanner-test-keys" {...readoutProps}
          help={isWeb ? 'Scan a barcode with this page open.' : 'Click or tap here, then scan a barcode.'}
          value={keyDisplay} editable={!isWeb} onKeyPress={isWeb ? undefined : captureKey} blurOnSubmit={false} submitBehavior="submit" />
        <Field label="Detected Barcode" accessibilityLabel="Detected Barcode" testID="settings-scanner-test-code" {...readoutProps}
          aria-disabled={isWeb ? undefined : true} editable={false} value={detectedCode} />
      </View> }} />
    {error ? <Text testID="settings-scanner-error" role="alert" className="text-sm text-destructive">{error}</Text> : null}
    <Button variant="outline" className="min-h-11" accessibilityRole="button" testID="settings-scanner-reset" onPress={() => {
      try {
        save({ ...settings, avgKeyMs: DEFAULT_SCANNER_SETTINGS.avgKeyMs, minChars: DEFAULT_SCANNER_SETTINGS.minChars,
          prefix: DEFAULT_SCANNER_SETTINGS.prefix, suffix: DEFAULT_SCANNER_SETTINGS.suffix });
      } catch (err) { setError(err instanceof Error ? err.message : 'Could not save.'); return; }
      refusedKeys.current.clear();
      setError(null);
      setFieldMark(null);
      setResetCount(count => count + 1);
    }}><TallyText>Reset to defaults</TallyText></Button>
    {cameraSupported ? <SettingsGroup title="Camera" divider>
      <SettingsRow label="Use camera" actionAlign="end"
        description={`Shows a camera button beside the Sale's search box. The ${Platform.OS === 'web' ? 'browser' : 'device'} asks for the camera the first time.`} action={
        <Switch size="sm" accessibilityLabel="Use camera to scan barcodes" testID="settings-scanner-camera" className="flex-row" checked={settings.camera} onCheckedChange={(checked) => {
          try { save({ ...settings, camera: checked }); setSwitchError(null); }
          catch (err) { setSwitchError(err instanceof Error ? err.message : 'Could not save.'); }
        }} />
      } />
    </SettingsGroup> : null}
    {switchError ? <Text testID="settings-scanner-switch-error" role="alert" className="text-sm text-destructive">{switchError}</Text> : null}
  </View>;
}

const SCALE_LABELS: Record<ScaleChoice, string> = { auto: 'Auto', compact: 'Compact', regular: 'Regular', spacious: 'Spacious' };

function ThemeSection() {
  const { choice, save } = useThemeChoice(defaultStorage());
  const { choice: scale, save: saveScale } = useScaleChoice(defaultStorage());
  const [mark, setMark] = useState<{ name: 'theme' | 'scale'; outcome: MarkOutcome } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  function showSaved(name: 'theme' | 'scale', written: boolean) {
    clearTimeout(timer.current);
    setMark(defaultStorage() && { name, outcome: written ? 'saved' : 'failed' });
    timer.current = setTimeout(() => setMark(null), SAVED_HOLD_MS);
  }
  return <SettingsGroup title="Appearance" description="Choose a theme for the app. Custom themes provide different color schemes. Saved on this till only." testID="settings-theme">
    <View className="gap-3 p-4">
      <View className="flex-row items-center gap-2">
        <Text className="shrink-0 text-sm text-muted-foreground" testID="settings-theme-current">{choice === 'system' ? 'Following system theme' : `Current theme: ${THEME_LABELS[choice]}`}</Text>
        {mark?.name === 'theme' && <SavedMark {...mark} />}
      </View>
      <ThemeTiles choice={choice} choices={THEME_CHOICES} onChoose={(value) => { if (value !== choice) showSaved('theme', save(value)); }} />
    </View>
    <View className="border-t border-border p-4 gap-2" testID="settings-scale">
      <Text className="text-foreground font-medium">Scale</Text>
      <Text className="text-sm text-muted-foreground">Auto follows the window size. Saved on this till only.</Text>
      <View className="flex-row items-center gap-2">
        <Text className="shrink-0 text-sm text-muted-foreground" testID="settings-scale-current">Current scale: {SCALE_LABELS[scale]}</Text>
        {mark?.name === 'scale' && <SavedMark {...mark} />}
      </View>
      <ToggleGroup type="single" variant="outline" attached aria-label="Scale" value={scale} className="self-start"
        onValueChange={(value) => { if (value && value !== scale) showSaved('scale', saveScale(value as ScaleChoice)); }}>
        {/* v2 tints the chosen segment pale, as the Closures tabs do. */}
        {SCALE_CHOICES.map((id) => <ToggleGroupItem key={id} value={id} testID={`scale-choice-${id}`}>
          <TallyText>{SCALE_LABELS[id]}</TallyText>
        </ToggleGroupItem>)}
      </ToggleGroup>
    </View>
    <IconPicker />
    <FontPicker />
  </SettingsGroup>;
}
