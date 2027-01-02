import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useContext } from 'react';
import { Platform, View } from 'react-native';
import { AppText as Text } from '../components/app-text';
import { Redirect, router, Stack, usePathname } from 'expo-router';
import { getCalendars } from 'expo-localization';

import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, Button, Cart,
  Catalogue, ConfirmDialog, CustomerDropdown, IconButton, orderReference, PaidBackToast, Receipt, ResizableSplit, SyncStatus, syncStatusQuiet, Tender, Text as UiText, useTender, XIcon,
  DEFAULT_PRODUCT_FILTERS, I18nProvider, posProductColumns, type ProductFilters,
} from '@tallyui/components';
import { ConnectorProvider, ConnectorUnauthorizedError, currencySymbol, formatMoney, resolvePrice } from '@tallyui/core';
import { medusaTaxClassLabels } from '@tallyui/connector-medusa';
import {
  capturedMinor, catalogueEntries, findEntryByCode, getDeviceId, inCategory, listCategories, listTermGroups, needsAttention, openCartCounts, openSales, parkedFor, REGISTER_CLOSING, saleLogger, SALE_SAVING, summarizeOutboxHealth, useParkedSales, useSale,
  normalizeCatalogueViewState, productSortValue, searchProducts, sortProducts, useCameraScan, useSaleDisplay, type CatalogueViewState,
  reopenRefusedOrder, ReopenRefusedOrderError, useTax, type Order, type Payment, type PosOrder, type ProductSort,
  INFORMATIONAL_EXTRAS_ORDER_CREATE_VERSION, isInMotion, META_CHANGE_REFUSED, META_INVALID,
} from '@tallyui/pos';

import { AccountButton } from '../components/account-button';
import { customerSafeSale } from '../lib/customer-display';
import { useCustomerDisplay } from '../lib/customer-display-context';
import { FrameMenuButton, frameStep, sessionAccount, useFrameAccountOpenRequest, useFrameAccountPublisher, useFrameBadge, useFrameMenu } from '../components/app-frame';
import { CartAddMenu } from '../components/cart-add-menu';
import { CartNoteRow, CartNoteSheet } from '../components/cart-note';
import { CartSettingsButton } from '../components/cart-settings';
import { CatalogueSyncButton } from '../components/catalogue-sync-button';
import { filterChipIcon, filterGroupIcon } from '../components/filter-chip-icons';
import { QuickFilterRows, SavedFilterArea, SavedFilterBar } from '../components/saved-filter-buttons';
import { AddQuickFilter } from '../components/add-quick-filter';
import { AppliedCoupons, couponDiscountMinor, couponsEnabled } from '../components/coupon-field';
import { CustomerAddressDialog } from '../components/customer-address-dialog';
import { CustomerSavedToast, useCustomerSavedToast } from '../components/customer-saved-toast';
import { SALE_DONE_TOAST_MS, SaleDoneToast, useSaleDoneToast } from '../components/sale-done-toast';
import { PrintFailedToast, useFailedPrint } from '../components/print-failed-toast';
import { DrawerFailedToast, useFailedDrawer } from '../components/drawer-failed-toast';
import { TotalDiffersToast, useTotalDiffers } from '../components/total-differs-toast';
import { NativeViewfinder, useNativeCameraPermission } from '../components/native-camera';
import { NewCustomerDialog } from '../components/new-customer-dialog';
import { OfflineToast, RestoredToast, useOfflineToast } from '../components/offline-toast';
import { WarningIcon } from '../components/warning-icon';
import { OpenOrdersList, OpenOrdersStrip } from '../components/open-orders';
import { OrderDiscountRow, orderDiscountInRowMinor } from '../components/order-discount-row';
import { ScanToast, scanAddedDescription, scanMiss, useScanToast } from '../components/scan-toast';
import { RegisterOpenToast, useRegisterOpenToast } from '../components/register-open-toast';
import { useReleaseApproval } from '../components/release-approval';
import { countScanMatches, findScanTarget } from '../lib/scan-code';
import { RemovedToast, useRemovedFromCart } from '../components/removed-toast';
import { EarlierSaleNote, EARLIER_SALE_SAVING } from '../components/earlier-sale-note';
import { EmailReceipt, EmailReceiptFailed, EmailReceiptQueued, EmailReceiptSent } from '../components/email-receipt';
import { enqueueReceiptEmail, paidEmailNotice, receiptEmailQueued, useReceiptEmailQueue, useReceiptEmailQueueDrain } from '../lib/receipt-email-queue';
import { useRefundChecks } from '../lib/refund-checks';
import { PaidAwaiting, useAwaitingStore } from '../components/paid-awaiting';
import { PaidChange } from '../components/paid-change';
import { PaidFooter, paidPrintedLabel, PRINT_AND_NEW_SALE_LABEL } from '../components/paid-footer';
import type { PosConnector } from '../lib/pos-connector';
import { PAID_PANE_PRINT_MARK, usePaidPrintStyle } from '../lib/paid-print-style';
import { PaidSummary } from '../components/paid-summary';
import { useParkedDiscard, type SwitchRefusal } from '../components/parked-discard';
import { PhoneTabBar } from '../components/phone-tab-bar';
import { storeRegisterTitle } from '../lib/store-register-title';
import { awaitingStoreCount, HeaderRegisterState, WideHeaderRegister, wideRegisterState } from '../components/header-register-state';
import { RefusedRegisterChip } from '../components/refused-register-chip';
import { PriceCheckBanner, usePriceCheckNotice } from '../components/price-check-banner';
import { GiftReceiptPreview } from '../components/gift-receipt-preview';
import { NativeThermalReceipt } from '../components/native-thermal-receipt';
import { chosenNetworkPrinter, paidReceiptData, ReceiptMismatchNote, ReceiptPickers, resolveReceiptPrinter, ThermalPaidReceipt, thermalPaidPage } from '../components/receipt-pickers';
import { ReceiptZoom } from '../components/receipt-zoom';
import { ProductSettingsButton, type ProductSettingsSheet } from '../components/product-settings';
import {
  GETTING_READY, RegisterClosedSheet, RegisterGate, RegisterPanelSheet, useGatedSale,
} from '../components/register';
import { StripHeightContext } from '../components/store-refused';
import { TenderBackStep } from '../components/tender-back-step';
import { StoreSettingsGate, type TillCatalogueLeafProps } from '../components/till-catalogue-gate';
import { UserSheet } from '../components/user-sheet';
import { DEFAULT_CATALOGUE_SORT, loadCatalogueView, saveCatalogueView, withCatalogueSort } from '../lib/catalogue-view';
import { settlesLater, storePaymentMethods } from '../lib/card-payments';
import { connectReader, READER_UNCHECKED, readerUnchecked, rereadStoreTerminal, resolveReader, restartLookupFor, terminalDriversFor, useCardReaderChoice, useStoreTerminal } from '../lib/card-reader';
import { tillCashRounding } from '../lib/cash-rounding';
import { sortCartOrder, useCartSettings } from '../lib/cart-settings';
import { heldSettings } from '../lib/held-settings';
import { catalogueEmptyTitle } from '../lib/catalogue-empty';
import { catalogueStatus, overlaidCatalogue, publishCatalogue, withdrawCatalogue } from '../lib/catalogue-snapshot';
import { createMedusaDiscountCodes } from '../lib/coupons';
import { loadCustomerAddresses } from '../lib/customer-billing';
import { readFetch } from '../lib/limited-fetch';
import { MEDUSA_TAX_ID_TYPES } from '../lib/customer-tax-ids';
import { saleCustomer, withSaleTaxIds } from '../lib/sale-customer';
import { isDemoAccount } from '../lib/demo';
import { clampNote, clampText } from '../lib/note-text';
import { withDemoSaleEvent } from '../lib/demo-analytics';
import { formatReceiptDate } from '../lib/format-date';
import { markBusy } from '../lib/live-tab';
import { loadCashierNames } from '../lib/cashiers';
import { markUnfinished, otherCashiersSales } from '../lib/open-order-row';
import { draftsCollection, registerCollections } from '../lib/order-store';
import { taxLabelFor } from '../lib/order-detail';
import { saleTaxLabels, withTaxNames } from '../lib/store-settings';
import { useOutboxContext } from '../lib/outbox-context';
import { mergeSales, useOutstandingSales } from '../lib/outstanding-sales';
import { printWindow, usePrintingSettings, useAutoPrintReceipt } from '../lib/printing-settings';
import { usePrinterProfiles } from '../lib/printers';
import { isStoredOpensDrawer, offersReceiptPickers, printReceiptToNetwork, useCashDrawerOnSale } from '../lib/thermal-printing';
import { FILTER_BAR_IDS, useProductSettings, type FilterBarId } from '../lib/product-settings';
import { useFilterBarOrder } from '../lib/filter-bar-order';
import { useProductCollections } from '../lib/product-collections';
import { emptyChannelCount, productCollectionIds, PRODUCTS_NOT_IN_CHANNEL, PRODUCTS_NOT_IN_CHANNEL_DESCRIPTION } from '../lib/products-area';
import { isOnSale, loadSaleFilters, loadSaleInStock, saleTerms, saveSaleFilters, saveSaleInStock, type SaleFilters } from '../lib/sale-filters';
import { dropDeadPicks, filterLabels, knownPicks, matchingProducts, sameSort, useSavedFilterButtons, type SavedFilters } from '../lib/saved-filter-buttons';
import { nativePrintHtml } from '../lib/native-print';
import { printSalePage, RECEIPT_TEMPLATES, receiptPrintPage, useReceiptPrinterPick, useReceiptTemplate } from '../lib/receipt-templates';
import { downloadReceiptPdf, receiptPdfFileName } from '../lib/receipt-pdf';
import { useRegister } from '../lib/register-context';
import { useScannerSettings } from '../lib/scanner-settings';
import { useCameraHeight } from '../lib/camera-height';
import { cameraDecoder } from '../lib/camera-decoder';
import { cameraScanSupported } from '../lib/camera-scan';
import { playScanFeedback } from '../lib/scan-feedback';
import { forgetDeletedDefaultCustomer, refreshDefaultCustomerAddresses, useDefaultCustomer } from '../lib/default-customer';
import { forgetDeletedCashierCustomer, useCashierCustomer } from '../lib/cashier-customer';
import { defaultStorage, REGISTER_ID_KEY } from '../lib/session';
import { DEFAULT_SPLIT_RATIO, loadSplitRatio, saveSplitRatio } from '../lib/split-ratio';
import { useSession } from '../lib/session-context';
import { readStoreCoupons } from '../lib/store-coupons';
import { useReplicatedProducts, type SyncState } from '../lib/use-replicated-products';
import { buildReopenCart, reopenLeftOut, takeReopen, useReopenRequest } from '../lib/reopen-order';
import { refusedStillSold, registerTillReopen, saleVariantGone, tillVariantGone, unknownVariantIds } from '../lib/till-reopen';
import { useIsPhoneWindow } from '../lib/use-is-phone';
import { usePhoneCart } from '../lib/use-phone-cart';
import { useWedgeScanField } from '../lib/use-wedge-scan';
import { useSaleScans } from '../lib/use-sale-scans';
import { useNetworkOnline } from '../lib/use-network-online';
import { usePaidHaptic } from '../lib/use-paid-haptic';
import { useEscapeBack } from '../lib/use-escape-back';
import { useHardwareBack } from '../lib/use-hardware-back';
import { stepSale, useShortcut } from '../lib/shortcuts';

const STATE_LABEL: Record<SyncState, string> = {
  connecting: 'Connecting',
  syncing: 'Syncing',
  synced: 'Up to date',
  error: 'Sync error',
  offline: 'Offline · cached catalogue',
};
// The status line's first words. A cashier can't act on the error's own text, so that goes to the console only.
const statusLabel = (state: SyncState, failed: boolean) =>
  failed && (state === 'synced' || state === 'error') ? "Couldn't update" : STATE_LABEL[state];

// Merchant-facing name of @medusapos/medusa-plugin (#129).
const PLUGIN_NAME = 'the Medusa POS plugin';
// What Catalogue's In Stock filter hides (TallyUI's IN_STOCK_HIDES, not exported) while inStockKeepsBackorder is off, as here.
const IN_STOCK_HIDES: readonly string[] = ['out_of_stock', 'backorder'];

// v2's offline-take question (docs getting-started/offline, off-3), word for word.
const OFFLINE_TAKE_DESCRIPTION = 'The sale is held on this device and sent when the store is back. If the store refuses it, the sale appears under Needs attention in Orders.';
const REFERENCE_MAX = 255; // PAYLOAD_STRING_MAX in @tallyui/pos src/pos-order/command.ts (UTF-16 units).

// TallyUI's CustomerDropdown requests pages of 50 and stops at a shorter page, so the limit must match.
const CUSTOMER_DROPDOWN_PAGE_SIZE = 50;

// Both panes fit beside the rail at 768 px.
const MIN_PANE_WIDTH = 320;

export default function ProductsScreen() {
  const { session, signOut, reportUnauthorized, reportNoPosAccess, mergeCapabilities } = useSession();
  const lastEmail = useRef<string | undefined>(undefined);
  if (!session) return <Redirect href={isDemoAccount(lastEmail.current ?? '') ? '/demo' : '/login'} />;
  lastEmail.current = session.email;
  return <StoreSettingsGate key={session.baseUrl} session={session} signOut={signOut} onUnauthorized={reportUnauthorized}
    onNoPosAccess={reportNoPosAccess} onCapabilities={mergeCapabilities} Leaf={SignedInProducts} />;
}

// Clear the search when the Catalogue leaves the screen, not when typing remounts its footer.
function CatalogueCleanup({ onUnmount }: { onUnmount: () => void }) {
  useEffect(() => onUnmount, [onUnmount]);
  return null;
}

function SignedInProducts({ session, signOut, onUnauthorized, settings, settingsStatus, refreshRegions, pricing, syncContext, onBusy, onStoreReachable, rereadSettings, connector }: TillCatalogueLeafProps) {
  const increment = settings.regions?.find((region) => region.id === pricing.pricingContext?.region_id)?.cashRoundingIncrement;
  // ADR 0027: with the store's terminal flag on, the card method collects on the reader this till resolves (Settings › Card readers).
  const { choice: readerChoice } = useCardReaderChoice(defaultStorage(), session.baseUrl);
  const storeRead = useStoreTerminal(session, pricing.currency, readerChoice);
  // Flag off, the methods keep today's memo inputs, so a store without the terminal never sees them change.
  const storeTerminal = storeRead?.on ? storeRead : null;
  const methods = useMemo(() => storePaymentMethods(tillCashRounding(session.capabilities, increment, pricing.currency), {
    contract: storeTerminal?.contract ?? null, terminal: storeTerminal?.terminal ?? null, currency: pricing.currency, readers: storeTerminal?.readers ?? null,
  }), [session.capabilities?.cashRounding, increment, pricing.currency, storeTerminal]);
  const tokenRef = useRef(session.token);
  tokenRef.current = session.token;
  const { drivers, driver: terminalDriver } = terminalDriversFor(session.baseUrl, () => tokenRef.current);
  const restartLookup = useMemo(() => restartLookupFor(storeTerminal, drivers, methods), [storeTerminal, drivers, methods]);
  const terminalFlag = storeTerminal?.on ?? false;
  useEffect(() => { if (terminalFlag && !drivers.has(terminalDriver.provider)) drivers.register(terminalDriver); }, [drivers, terminalDriver, terminalFlag]);
  const tillReader = storeTerminal?.readers ? resolveReader(storeTerminal.readers, readerChoice) : null;
  useEffect(() => { void connectReader(terminalDriver, tillReader); }, [terminalDriver, tillReader?.id, tillReader?.label]);
  const openReaderSettings = useCallback(() => router.push({ pathname: '/settings', params: { section: 'card-readers' } }), []);
  const traits = connector.traits.product;
  const { setSaleHold } = useSession();
  const {
    products, state, error, lastSyncedAt, stockOverlay, lastStockCheckAt, reconcileStock, unlisted, pullNotice, resumePull, syncNow,
    reconcileIds, refreshStock,
    clearAndRefresh,
  } = useReplicatedProducts(connector, syncContext, onUnauthorized);
  // v2's header "● Offline": losing the device's network shows offline at once (browser events on web, NetInfo on iOS/Android), not only after a pull fails.
  const networkOnline = useNetworkOnline();
  const pullState: SyncState = networkOnline ? state : 'offline';
  // A good update clears the error, so the next failure is written again even with the same text.
  useEffect(() => { if (error) console.warn("The catalogue couldn't be updated:", error); }, [error]);
  const offline = useOfflineToast(networkOnline, state);
  const online = pullState !== 'offline';
  const storeDown = useRef(pullState === 'offline' || pullState === 'error');
  // The store is back (its pull synced after being offline or failing), so re-read failed settings (row 93).
  useEffect(() => {
    if (pullState === 'offline' || pullState === 'error') storeDown.current = true;
    else if (pullState === 'synced' && storeDown.current) {
      storeDown.current = false;
      onStoreReachable?.();
      if (storeRead?.contract == null || storeRead.rememberedAt !== undefined) void rereadStoreTerminal(session.baseUrl);
    }
  }, [pullState, onStoreReachable, storeRead, session.baseUrl]);
  // The owner may change a tax rate in Medusa while the till is open. An open sale keeps its rates: the gate holds an answer until it ends.
  const rereadRates = () => { if (networkOnline) rereadSettings(); };
  const wasOnline = useRef(networkOnline);
  useEffect(() => {
    if (networkOnline && !wasOnline.current) rereadRates();
    wasOnline.current = networkOnline;
  }, [networkOnline]);
  const previousToken = useRef(session.token);
  useEffect(() => {
    if (previousToken.current !== session.token) resumePull();
    previousToken.current = session.token;
  }, [session.token, resumePull]);
  const [registerId] = useState(() => getDeviceId(defaultStorage(), REGISTER_ID_KEY));
  const topInset = useContext(StripHeightContext);
  const { record, isStored, state: outboxState, recent, savesInFlight, orders } = useOutboxContext();
  const printers = usePrinterProfiles(orders);
  const stockWarned = useRef(new Set<string>());
  useEffect(() => {
    const fresh = recent.filter((order) => order.syncStatus === 'applied' && !stockWarned.current.has(order.id)
      && order.warnings?.some((warning) => warning.code === 'insufficient_stock'));
    for (const order of fresh) stockWarned.current.add(order.id);
    // The store was short, so local stock is stale.
    if (fresh.length) void reconcileStock();
  }, [recent, reconcileStock]);
  // The Orders badge counts sales needing attention and card refunds to check.
  const outstanding = useOutstandingSales();
  const sales = useMemo(() => mergeSales(recent, outstanding), [recent, outstanding]);
  const totalDiffers = useTotalDiffers(sales);
  const attentionCount = needsAttention(sales, { stuckCommandIds: outboxState.stuck?.commandIds }).length;
  const refundChecks = useRefundChecks(session);
  useFrameBadge('orders', attentionCount + refundChecks.length);
  const failedDrawer = useFailedDrawer();
  // The session's capability, not the held sync context's: a sale checks what the store accepts now (ADR-062).
  // isStored: after a failed save (TallyUI #149), or every 5 s while a save hangs (#161), the tender offers Continue once
  // the outbox confirms the order is stored; that yes also opens the cash drawer, as Continue never reaches the receipt.
  const drawerIsStored = useMemo(() => isStoredOpensDrawer(isStored, orders, failedDrawer.onKick), [isStored, orders, failedDrawer.onKick]);
  // `session`: complete() stamps the sale with the register session (ADR 0017). The Cart's tender start
  // (useGatedSale) refuses until one is open; useSale pins the session in force at tender start (TallyUI #170), so a
  // close during the tender still reaches the stamp, which then makes the sale late.
  const { register, registerPending, registerOutbox, boundRegisterId, registerName } = useRegister();
  const registerOpenToast = useRegisterOpenToast(register.session?.status);
  const priceCheckNotice = usePriceCheckNotice();
  // v2 dims the product side during the count (row 09e).
  const counting = register.session?.status === 'counting' || register.closing;
  const drafts = draftsCollection(orders);
  const parkedSales = useParkedSales(drafts, orders ? { cash: { earlierCash: register.actions, orders, currency: pricing.currency } } : undefined);
  const { parked } = parkedSales;
  const openCarts = useMemo(() => openCartCounts(parked), [parked]);
  // v2's open carts wait for their cashier; unstamped drafts stay visible to everyone.
  const cashierParked = useMemo(() => parkedFor(parked, session.email), [parked, session.email]);
  // Read again when the parked sales change: their cashier may have signed in since.
  const cashierNames = useMemo(() => loadCashierNames(defaultStorage(), session.baseUrl), [parked, session.baseUrl]);
  const [ordersListOpen, setOrdersListOpen] = useState(false);
  // `leftOut`: no refusal, but what a reopened sale left behind. One state for both, so the newest stands.
  const [switchRefusal, setSwitchRefusal] = useState<(SwitchRefusal & { leftOut?: true }) | null>(null);
  // TallyUI refuses a switch during a close by useSale's registerId, this till's device id, never the register's: so the
  // app's own guard, or a sale parked mid-close is in neither the close's drafts read nor its live-sale read.
  // Every switch replaces the refusal, whoever asked for it: the Discard sale button belongs to the last one.
  const switchSale = async (id: string | null) => {
    if (!register.closing) customerGeneration.current++;
    const text = register.closing ? REGISTER_CLOSING : await sale.switchSale(id);
    // Pressing the reopened sale's own tab keeps its line; a real switch drops it by the sale's id (below).
    setSwitchRefusal((shown) => text !== null ? { id, text, pricing } : shown?.leftOut ? shown : null);
    return text;
  };
  const switchTo = (id: string | null) => void switchSale(id);
  const [newCustomerOpen, setNewCustomerOpen] = useState(false);
  const [addressCustomerId, setAddressCustomerId] = useState<string | null>(null);
  const [noteOpen, setNoteOpen] = useState(false);
  const [metaRefused, setMetaRefused] = useState(false);
  const [filters, setFilters] = useState<ProductFilters>(() => ({ ...DEFAULT_PRODUCT_FILTERS, inStock: loadSaleInStock(defaultStorage(), session.baseUrl) }));
  const initialInStock = useRef(filters.inStock);
  const setInStock = (on: boolean) => {
    setFilters({ ...filters, inStock: on });
    saveSaleInStock(defaultStorage(), session.baseUrl, on);
  };
  // Clear and Refresh (v2): remount Catalogue, empty the search and reset the filters.
  const [catalogueKey, setCatalogueKey] = useState(0);
  const [catalogueQuery, setCatalogueQuery] = useState('');
  const [matchingCount, setMatchingCount] = useState(0);
  const clearCatalogueQuery = useCallback(() => setCatalogueQuery(''), []);
  // Stable, so the published snapshot (the Products area's sync arrow) does not change every render.
  const clearCatalogue = useCallback(() => {
    clearAndRefresh();
    setFilters({ ...DEFAULT_PRODUCT_FILTERS, inStock: true });
    saveSaleInStock(defaultStorage(), session.baseUrl, true);
    setCatalogueQuery('');
    setCatalogueKey((key) => key + 1);
  }, [clearAndRefresh, session.baseUrl]);
  const entriesRef = useRef<ReturnType<typeof catalogueEntries>>([]);
  const token = useRef(session.token);
  token.current = session.token;
  const discountCodes = useMemo(() => createMedusaDiscountCodes({ baseUrl: session.baseUrl, token: () => token.current }), [session.baseUrl]);
  // For the customer dropdown, the cashier search and both customer forms. `syncContext` has no time limit: it also serves other writes.
  const customerContext = useMemo(() => ({ ...syncContext, fetch: readFetch }), [syncContext]);
  const { customer: savedDefaultCustomer } = useDefaultCustomer(defaultStorage(), session.baseUrl);
  // v2's "Default customer is cashier": the Medusa customer with the signed-in admin's email, else the picked default.
  const cashierSearch = useMemo(() => connector.searchCustomers
    ? (q: string) => connector.searchCustomers!(customerContext, q) : undefined, [connector, customerContext]);
  const { customer: cashierCustomer, status: cashierStatus } = useCashierCustomer(defaultStorage(), session, cashierSearch,
    (error) => { if (error instanceof ConnectorUnauthorizedError && error.code === 'unauthorized') onUnauthorized(); });
  const defaultCustomer = cashierCustomer ?? savedDefaultCustomer;
  // The default's stored email stays off the order payload; the paid screen's receipt prefill reads it from storage.
  const saleDefaultCustomer = useMemo(() => defaultCustomer ? { id: defaultCustomer.id, name: defaultCustomer.name,
    ...(defaultCustomer.billing ? { billing: defaultCustomer.billing } : {}),
    ...(defaultCustomer.shipping ? { shipping: defaultCustomer.shipping } : {}) } : null, [defaultCustomer]);
  useEffect(() => {
    // The store no longer has this customer: useSale falls back to Guest on an idle cart or the next sale; an open sale keeps its customer.
    for (const order of recent) {
      forgetDeletedDefaultCustomer(defaultStorage(), session.baseUrl, order.warnings);
      forgetDeletedCashierCustomer(defaultStorage(), session.baseUrl, session.email, order.warnings);
    }
  }, [recent, session.baseUrl, session.email]);
  // Reconciled stock over replicated stock, for everything the catalogue shows (ADR-060).
  const catalogued = useMemo(() => overlaidCatalogue(products, connector, stockOverlay), [products, stockOverlay]);
  const sorted = useMemo(() => catalogued.filter(traits.isSellable), [catalogued]);
  const categoryCount = useMemo(() => listCategories(sorted, traits).length, [sorted, traits]);
  const entries = useMemo(() => catalogueEntries(sorted, traits), [sorted]);
  const allEntries = useMemo(() => catalogueEntries(catalogued, traits), [catalogued]);
  entriesRef.current = entries;
  // TU#1899: a reopened sale's "No longer sold" mark lifts once the loaded catalogue sells the variant again. Undefined
  // while loading, and a new lookup for each catalogue, as useSale checks each (cart, lookup) pair once.
  const catalogueLoaded = !(!entries.length || pullState === 'syncing' || pullState === 'connecting');
  const variantGone = useMemo(() => saleVariantGone({ loaded: catalogueLoaded,
    sells: (id) => entries.some(({ variant }) => variant.id === id) }), [entries, catalogueLoaded]);
  // The tax names a completed sale was stored with. The order handed over keeps no class on its lines, so they come from
  // the sale on screen; a retried save has the same commandId and keeps the first attempt's names.
  const completing = useRef<Order | null>(null);
  const recordedNames = useRef<{ commandId: string; labels: Record<number, string> } | null>(null);
  const recordOrder = isDemoAccount(session.email) ? withDemoSaleEvent(record) : record;
  // The sale on screen, once handed to the outbox and until it is over.
  const handedOver = useRef<string | null>(null);
  const recordNamed = (posOrder: PosOrder) => {
    handedOver.current = completing.current?.id ?? null;
    totalDiffers.watch(posOrder.id);
    if (recordedNames.current?.commandId !== posOrder.commandId) {
      const live = completing.current;
      recordedNames.current = { commandId: posOrder.commandId, labels: saleTaxLabels(live && live.id === posOrder.saleId ? live : posOrder, pricing) };
    }
    return recordOrder(withTaxNames(posOrder, recordedNames.current.labels));
  };
  const sale = useSale(pricing, { defaultCustomer: saleDefaultCustomer, registerId, cashierRef: session.email, capabilities: session.capabilities, onSaleCompleted: recordNamed,
    restartLookup,
    paymentMethods: methods, discountCodes, isStored: drawerIsStored, session: register.saleSession, earlierCash: register.actions, drafts, orders, variantGone, currentPrice: (variantId) => {
      const entry = entriesRef.current.find(({ variant }) => variant.id === variantId);
      return entry ? resolvePrice(entry.variant.prices, pricing.currency)?.current.amount : undefined;
    } });
  completing.current = sale.order;
  // A sale is completed at its receipt, or once Continue leaves a stored sale without one; the till reads its rates again.
  useEffect(() => {
    if (handedOver.current === null || (sale.stage.kind !== 'receipt' && sale.order.id === handedOver.current)) return;
    handedOver.current = null;
    rereadRates();
  }, [sale.stage.kind, sale.order.id]);
  // Every tax row of the till names the tax of the sale on screen; the paid screen keeps the names it was stored with.
  const paidCommandId = sale.stage.kind === 'receipt' ? sale.stage.posOrder.commandId : undefined;
  const taxLabels = useMemo(() => paidCommandId !== undefined && recordedNames.current?.commandId === paidCommandId
    ? recordedNames.current.labels : saleTaxLabels(sale.order, pricing), [paidCommandId, sale.order, pricing]);
  const taxLabel = useCallback((ppm: number) => taxLabelFor(taxLabels, ppm), [taxLabels]);
  const savedId = !cashierCustomer && cashierStatus !== 'resolving' ? savedDefaultCustomer?.id : undefined;
  const liveSale = useRef<typeof sale | null>(null);
  const currentCustomer = useRef(sale.order.customer);
  useLayoutEffect(() => { currentCustomer.current = sale.order.customer; }, [sale.order.customer]);
  useLayoutEffect(() => {
    liveSale.current = savedId && sale.order.customer?.id === savedId ? sale : null;
    return () => { liveSale.current = null; };
  }, [sale, savedId]);
  const refreshId = online && sale.stage.kind === 'cart' && !sale.order.storeOrder && !sale.order.lineItems.length
    && sale.order.customer?.id === savedId ? savedId : undefined;
  const orderId = sale.order.id;
  const lastRefresh = useRef<{ orderId: string; id: string } | null>(null);
  const customerGeneration = useRef(0); // bumped by every write that replaces the sale or its customer while a default-customer address refresh may be in flight
  useEffect(() => {
    if (!refreshId) { lastRefresh.current = null; return; }
    if (lastRefresh.current?.orderId === orderId && lastRefresh.current.id === refreshId) return;
    lastRefresh.current = { orderId, id: refreshId };
    const generation = customerGeneration.current;
    const startingCustomer = sale.order.customer;
    void loadCustomerAddresses(syncContext, refreshId).then((addresses) => {
      if (!refreshDefaultCustomerAddresses(defaultStorage(), session.baseUrl, refreshId, addresses)) return;
      const current = liveSale.current;
      if (current?.order.id !== orderId || current.stage.kind !== 'cart' || current.order.customer?.id !== refreshId) return;
      if (current.order.customer !== startingCustomer || generation !== customerGeneration.current) return;
      const { billing, shipping, ...customer } = current.order.customer;
      current.setCustomer({ ...customer, ...addresses });
    }).catch((error: unknown) => {
      if (error instanceof ConnectorUnauthorizedError && error.code === 'unauthorized') onUnauthorized();
    });
  }, [refreshId, orderId, sale.order.customer, syncContext, session.baseUrl, onUnauthorized]);
  const { sale: cartSale, refused } = useGatedSale(sale);
  const display = useCustomerDisplay();
  const displaySale = useMemo(() => customerSafeSale({ order: sale.order, stage: sale.stage }), [sale.order, sale.stage]);
  // customerSafeSale already replaced each method ID with its customer-facing label.
  useSaleDisplay(display.service, displaySale, { receipt: { storeName: settings.storeName, taxLabels }, methodTitle: (method) => method,
    declinedMessage: 'Payment declined — please try another payment method.' });
  // v2's cart foot: one "Checkout {total}" opens the tender on Cash through the register gate, where the cashier picks
  // the method (Card terminal included), and a ⋮ menu holds Order details (v2's sheet, holding the note) and Void,
  // which asks first: the open sale has no copy to restore.
  const [voidOpen, setVoidOpen] = useState(false);
  const [backRequest, setBackRequest] = useState(0);
  const voidOffered = sale.order.lineItems.length > 0 && sale.order.payments.every(leg => leg.status === 'voided' && !leg.locked && !leg.partial);
  const checkout = {
    onCheckout: () => {
      if (online) refreshRegions();
      return cartSale.startTender('cash');
    },
    note: { text: sale.order.note ?? '', onPress: () => setNoteOpen(true) },
    actions: [{ label: 'Order details', onPress: () => setNoteOpen(true) },
      ...voidOffered ? [{ label: 'Void', destructive: true, onPress: () => setVoidOpen(true) }] : []],
  };
  // The cashier sheet's lock message while the active sale changes.
  const SALE_SWITCHING = 'Opening the other sale. Wait a moment.';
  // Sign out unmounts this screen and closes the outbox, so it waits while `saving`: from complete()'s entry until the
  // save lands, or, after a failed one, until Retry stores it or Continue starts the next sale (the #150 review). It also
  // waits while an earlier sale's save is in flight after Continue: RxDB's close would wait on its write (#85 review).
  // Sign out and hand-over also wait for park, resume or switchSale to finish before unmounting the sale.
  const signOutLocked = sale.saving || sale.switching || savesInFlight > 0;
  // With nothing to keep, sign-out doesn't ask useSale: it would throw while the drafts are not open, and refuse during a close.
  const saleToKeep = sale.stage.kind !== 'receipt'
    && !!(sale.order.lineItems.length || sale.order.fees?.length || sale.order.shipping?.length);
  const lockMessage = sale.saving ? SALE_SAVING : sale.switching ? SALE_SWITCHING : EARLIER_SALE_SAVING;
  // The session's sale hold (ADR 0015): every sign-out waits while saving; automatic ones (a 401, a failed refresh)
  // also wait for the receipt to clear. Released on unmount without running a pending sign-out: whichever release
  // next leaves both holds clear runs it, if the token is unchanged — the next sale screen's, or OutboxProvider's
  // for the saves hold (see ADR 0015, "When the sale screen unmounts for another reason").
  const saleHold = sale.saving ? 'saving' : sale.switching ? 'switching' : sale.stage.kind === 'receipt' ? 'receipt' : null;
  useEffect(() => setSaleHold(saleHold), [saleHold, setSaleHold]);
  useEffect(() => () => setSaleHold(null, false), [setSaleHold]);
  // After every render, so a refused add (a locked sale, a cart error) never leaves the hold on.
  // setBusy bails out on an unchanged value, so this can't loop.
  useEffect(() => onBusy(!sale.idle));
  // The settings hold starts with the tap, in the same render pass as any settings landing with it (a money rule).
  // Returns sale.add's result (a scan's toast reads it), or undefined while counting.
  const add = (entry: Parameters<typeof sale.add>[0]) => { if (counting) return undefined; onBusy(true); return sale.add(entry, traits); };
  useEffect(() => {
    markBusy('payment', sale.stage.kind === 'tender');
    return () => markBusy('payment', false);
  }, [sale.stage.kind]);
  // ADR 0009: v2's device.ts has no layout in between phone mode and two columns.
  // Phone mode (ADR 0009): products or the cart at full height, the tender over both; a new sale starts on products.
  const phone = useIsPhoneWindow();
  const dimmed = counting && !phone;
  const [viewState, setViewState] = useState(() => withCatalogueSort(normalizeCatalogueViewState({
    ...loadCatalogueView(defaultStorage(), session.baseUrl),
  })));
  const { settings: productSettings, save: saveProductSettings, reset: resetProductSettings } = useProductSettings(heldSettings, session.baseUrl);
  const { order: filterBarOrder, saveOrder: saveFilterBarOrder, resetOrder: resetFilterBarOrder } = useFilterBarOrder(heldSettings, session.baseUrl);
  const onViewStateError = (error: unknown) => console.warn('Could not load or save the catalogue view:', error);
  const onViewStateChange = (change: CatalogueViewState) => {
    const next = withCatalogueSort(change);
    setViewState(next);
    try { saveCatalogueView(defaultStorage(), session.baseUrl, next); } catch (error) { onViewStateError(error); }
  };
  const [cartOpen, setCartOpen] = usePhoneCart(phone, sale.stage.kind);
  // The cart shows why it refused a product; out of sight, a toast says it instead.
  const cartHidden = ordersListOpen || (phone && !cartOpen);
  const previousStage = useRef(sale.stage.kind);
  useEffect(() => {
    if (phone && previousStage.current === 'tender' && sale.stage.kind === 'cart') setCartOpen(true);
    previousStage.current = sale.stage.kind;
  }, [phone, sale.stage.kind]);
  useEffect(() => { if (sale.stage.kind === 'receipt') setCartOpen(false); }, [sale.stage.kind]);
  // The Open orders list belongs to the screen it was opened on.
  useEffect(() => { setOrdersListOpen(false); }, [sale.stage.kind]);
  useEffect(() => { if (phone && !cartOpen) setOrdersListOpen(false); }, [phone, cartOpen]);
  // v2's checkout is a modal over the cart: the chip and its address pin exist only in the cart stage, and so do the
  // customer dropdown, the new-customer dialog, the address dialog and the note dialog, so leaving the cart closes them and a cancelled
  // tender does not reopen them.
  useEffect(() => {
    if (sale.stage.kind !== 'cart') { setAddressCustomerId(null); setNewCustomerOpen(false); setNoteOpen(false); }
  }, [sale.stage.kind]);
  const traitContext = useMemo(() => ({ currency: pricing.currency }), [pricing.currency]);

  const taxContext = useTax();
  const checked = useRef(new Set<string>());
  const till = useRef({ orders, drafts, taxContext, session, methods, pullState, switchSale, reconcileIds });
  till.current = { orders, drafts, taxContext, session, methods, pullState, switchSale, reconcileIds };
  useEffect(() => {
    const resume = async (id: string) => {
      const message = await till.current.switchSale(id);
      if (message !== null) throw { reason: 'switch_refused', message };
    };
    return registerTillReopen({ resume, async reopen(order: PosOrder, options) {
      const { orders, drafts, taxContext, session, methods, pullState } = till.current;
      const entries = entriesRef.current;
      if (!entries.length || pullState === 'syncing' || pullState === 'connecting' || !orders || !drafts) throw { reason: 'not_ready' };
      const sells = (id: string) => entries.some(({ variant }) => variant.id === id);
      if (refusedStillSold(order, sells).length && !checked.current.has(order.id)) {
        const pass = pullState === 'offline' ? undefined : till.current.reconcileIds?.();
        if (!pass) throw { reason: 'catalogue_unchecked' };
        void pass.then((result) => { if (result?.complete && result.queued === 0 && !result.braked) checked.current.add(order.id); });
        throw { reason: 'checking_catalogue' };
      }
      const { sessions, closures } = registerCollections(orders);
      try {
        await reopenRefusedOrder(order.id, { orders, drafts, taxContext, sessions, closures, capabilities: session.capabilities,
          // Their cash rounding re-works the rounding of a sale that comes back cheaper than what was paid.
          paymentMethods: methods,
          variantGone: tillVariantGone({ refusedIds: unknownVariantIds(order.error?.message), synced: pullState === 'synced',
            sells }) }, options);
      } catch (error) {
        if (error instanceof ReopenRefusedOrderError) throw { reason: error.reason, toCollectMinor: error.toCollectMinor, toGiveBackMinor: error.toGiveBackMinor };
        throw error;
      }
      await resume(order.id);
    } });
  }, []);
  // Orders' Reopen (lib/reopen-order.ts): taken once, when the catalogue has loaded, as a new tab with the order's lines
  // at today's catalogue prices and its customer; a refusal shows where a tab switch's does and identifies a partial tab.
  const reopenRequest = useReopenRequest();
  const ownReopen = reopenRequest?.storeUrl === session.baseUrl ? reopenRequest : null;
  const reopenWaiting = ownReopen && !catalogueLoaded ? `Order #${ownReopen.order.reference} opens here once the products have loaded.` : null;
  useEffect(() => {
    if (!ownReopen) return;
    setSwitchRefusal(null);
    if (reopenWaiting && phone) setCartOpen(true);
  }, [ownReopen]); // Once per request: a cashier who closes the cart while it waits isn't sent back.
  // What a reopened sale left behind shows on that sale only: the first commit with the line has the new sale's id.
  const leftOutOn = useRef<{ line: SwitchRefusal; orderId: string } | null>(null);
  useLayoutEffect(() => {
    if (!switchRefusal?.leftOut) return;
    if (leftOutOn.current?.line !== switchRefusal) leftOutOn.current = { line: switchRefusal, orderId };
    else if (leftOutOn.current.orderId !== orderId) setSwitchRefusal(null);
  }, [switchRefusal, orderId]);
  useEffect(() => {
    if (!reopenRequest || !catalogueLoaded) return;
    const order = takeReopen(session.baseUrl); if (!order) return;
    const refuse = (text: string) => { setSwitchRefusal({ id: null, text }); if (phone) setCartOpen(true); };
    const cart = buildReopenCart(order, (variantId) => entries.find(({ variant }) => variant.id === variantId),
      { taxIds: (sale.capabilities?.orderCreate ?? 0) >= INFORMATIONAL_EXTRAS_ORDER_CREATE_VERSION });
    if (typeof cart === 'string') { refuse(cart); return; }
    if (counting) { refuse(REGISTER_CLOSING); return; }
    void sale.switchSale(null).then((refused) => {
      if (refused !== null) { refuse(refused); return; }
      setSwitchRefusal(null);
      // Two lines of one variant land on one cart line, so its quantity is their sum.
      const quantities = new Map<string, number>();
      let leftOut = reopenLeftOut(order);
      for (const { entry, quantity } of cart.lines) {
        const added = add(entry);
        if (typeof added !== 'object') {
          refuse(`Reopened only part of order #${order.reference}: ${typeof added === 'string' ? added : REGISTER_CLOSING}`);
          leftOut = null;
          break;
        }
        const total = (quantities.get(added.lineId) ?? 0) + quantity; quantities.set(added.lineId, total);
        if (total > 1) sale.setQuantity(added.lineId, total);
      }
      customerGeneration.current++;
      if (cart.customer?.taxIds) {
        const { taxIds, ...customer } = cart.customer;
        sale.setCustomer(customer);
        sale.setTaxIds(taxIds);
      } else sale.setCustomer(cart.customer);
      if (leftOut !== null) setSwitchRefusal({ id: null, text: leftOut, leftOut: true });
      if (phone) setCartOpen(true);
    });
  }, [reopenRequest, entries, pullState]); // On a request (or the catalogue and pull it waits for), not on every sale change.
  // The Products area reads this catalogue; it stays live while the area is pushed over the Sale.
  const catalogueState = catalogueStatus(products.length, state);
  const catalogueSyncing = pullState === 'syncing' || pullState === 'connecting';
  const taxClasses = useMemo(() => medusaTaxClassLabels(pricing), [pricing]);
  useEffect(() => {
    publishCatalogue({ owner: 'sale', baseUrl: session.baseUrl, products: sorted, traits, currency: pricing.currency, pricing, taxClasses,
      status: catalogueState, error: error ?? undefined, sync: syncNow, clearAndRefresh: clearCatalogue, refreshStock, syncing: catalogueSyncing,
      lastSyncedAt, pullState: pullState, syncContext, productEdit: connector.productEdit, unlisted });
  }, [session.baseUrl, sorted, traits, pricing, taxClasses, catalogueState, error, syncNow, clearCatalogue, refreshStock, catalogueSyncing, syncContext,
    lastSyncedAt, pullState, connector.productEdit, unlisted?.count, unlisted?.stale]);
  useEffect(() => () => withdrawCatalogue('sale'), []);
  const scanToast = useScanToast();
  const clearScanToast = scanToast.clear;
  // The scan toast belongs to its stage: any stage change hides it, so a paid warning never follows New sale into the next cart.
  useEffect(() => { clearScanToast(); }, [sale.stage.kind, clearScanToast]);
  // v2's "<name> saved" after the cart's Add Customer and its map pin's address sheet, the Customers screen's own message; it too belongs to the cart stage.
  const customerSaved = useCustomerSavedToast();
  const saleDone = useSaleDoneToast(recent);
  const failedPrint = useFailedPrint();
  const clearCustomerSaved = customerSaved.clear;
  const cartExits = useRef(0), exitsSeen = cartExits.current; // an address save from before the sale left the cart says nothing
  useEffect(() => { if (sale.stage.kind !== 'cart') { cartExits.current++; clearCustomerSaved(); } }, [sale.stage.kind, clearCustomerSaved]);
  const pathname = usePathname();
  // v2 scans anywhere in the POS; an editable target (search box) keeps its own input, so no double add; off while an area is over the Sale.
  // Every layout and stage takes a scan's keys. The receipt and the tender only refuse the scan (v2's paid warning and tender-scans.tsx);
  // the tender pane puts its typed amount back when it sees those taken keys. The camera stays cart-only.
  const wedgeActive = (sale.stage.kind === 'cart' || sale.stage.kind === 'receipt') && pathname === '/';
  const cameraActive = wedgeActive && sale.stage.kind === 'cart';
  const { settings: scannerSettings } = useScannerSettings(defaultStorage(), session.baseUrl, session.email);
  const searchEnter = useRef<{ event: KeyboardEvent; scanned: boolean } | null>(null);
  const onSearchKey = useWedgeScanField(scannerSettings, () => {
    if (searchEnter.current) searchEnter.current.scanned = true;
  });
  const captureSearchKeys = Platform.OS === 'web' && wedgeActive && {
    onKeyDownCapture(event: React.KeyboardEvent<HTMLElement>) {
      if (!(event.target instanceof HTMLInputElement && event.target.closest('[data-testid="catalogue-search"]'))) return;
      searchEnter.current = event.key === 'Enter' ? { event: event.nativeEvent, scanned: false } : null;
      onSearchKey(event);
    },
  };
  const consumeSearchScan = () => {
    // Catalogue submits synchronously. An Enter it ignored is no longer dispatching when a tile is tapped.
    const enter = searchEnter.current;
    searchEnter.current = null;
    return !!enter?.scanned && enter.event.eventPhase !== Event.NONE;
  };
  const cameraHeight = useCameraHeight(defaultStorage(), session.baseUrl, session.email, scannerSettings.cameraHeight);
  const onTooShort = (code: string) => {
    if (counting) return scanToast.show({ kind: 'counting' });
    if (sale.stage.kind === 'receipt') return scanToast.show({ kind: 'paid' });
    scanToast.show({ kind: 'too-short', code, minChars: scannerSettings.minChars });
  };
  // v2's camera scan (web and native): decodes go to the scan hub, which useSaleScans already hands to onScan, so no second
  // subscription. Short camera reads warn on every decode.
  const camera = useCameraScan({ active: cameraActive, minChars: scannerSettings.minChars, onTooShort });
  const cameraPermission = useNativeCameraPermission();
  const decoder = useMemo(cameraDecoder, []);
  // TU's viewfinder keeps its camera stream while mounted; drawing it only in the Sale's cart stage stops the camera while
  // an area covers the Sale. Hidden where the browser has no camera API.
  const cameraOn = useMemo(() => scannerSettings.camera && cameraScanSupported(), [scannerSettings.camera]);
  const printing = usePrintingSettings(heldSettings, session.baseUrl, session.email);
  const cartSettings = useCartSettings(heldSettings, session.baseUrl, session.email);
  // Sort items changes only the cart view: display rows follow their lines, and the sale's stored order is untouched.
  const sortedCartSale = useMemo(() => {
    const sorted = sortCartOrder(cartSale.order, cartSettings.settings.sortItems);
    return sorted === cartSale.order ? cartSale : { ...cartSale, order: sorted };
  }, [cartSale, cartSettings.settings.sortItems]);
  const removedToast = useRemovedFromCart(sortedCartSale);
  // The Tender pane beside this read-only Cart already shows the sale's error.
  const tenderCartSale = useMemo(() => ({ ...sortedCartSale, error: null }), [sortedCartSale]);
  // v2's Pay by item: one tender reducer for the pane and the bill beside it, so the bill's picks are this payment.
  const uncheckedCard = readerUnchecked(storeRead) ? methods.find((m) => m.kind === 'card' && m.capture.mode === 'manual') : undefined;
  const uncheckedId = useRef(uncheckedCard?.id);
  uncheckedId.current = uncheckedCard?.id;
  const tenderSale = { ...sale, addTender(input: Parameters<typeof sale.addTender>[0]) {
    if (input.method !== 'external' || input.captureMode && input.captureMode !== 'manual' || (input.methodId ?? input.method) !== uncheckedId.current) return sale.addTender(input);
    const reference = input.reference ? `No reader checked · ${input.reference}` : 'No reader checked';
    return sale.addTender({ ...input, reference: clampText(reference, REFERENCE_MAX) });
  } };
  const tender = useTender(tenderSale, methods);
  const { approve: approveRelease, ask: askApproval, dialog: releaseApprovalDialog } = useReleaseApproval(networkOnline && online);
  // A cash sale opens the drawer of a network printer with Open Cash Drawer on, once per sale, never from a reprint.
  useCashDrawerOnSale(sale.stage, orders, failedDrawer.onKick);
  const onScan = (code: string, symbology?: string) => {
    if (sale.stage.kind === 'tender') { playScanFeedback(scannerSettings, 'failure'); scanToast.show({ kind: 'paying' }); return; }
    if (counting) { playScanFeedback(scannerSettings, 'failure'); scanToast.show({ kind: 'counting' }); return; }
    if (sale.stage.kind === 'receipt') { playScanFeedback(scannerSettings, 'failure'); scanToast.show({ kind: 'paid' }); return; }
    const hit = findScanTarget(entries, allEntries, code, symbology);
    // v2's use-barcode.ts leaves missed or unlisted codes in search and clears it on a successful add.
    if (!hit) { playScanFeedback(scannerSettings, 'failure'); setCatalogueQuery(code); scanToast.show(scanMiss(pullState, code)); return; }
    const { entry } = hit;
    // TallyUI#2366: let sale.add explain why an unlisted match isn't for sale.
    if (!hit.sellable) { setCatalogueQuery(code); showAdded(entry, add(entry), true); return; }
    const count = countScanMatches(entries, code);
    if (count > 1) {
      playScanFeedback(scannerSettings, 'failure');
      setCatalogueQuery(code);
      scanToast.show({ kind: 'several', count, code });
      return;
    }
    // v2's use-barcode.ts: backorder still adds, as v2's sellable includes it.
    if (filters.inStock && entry.variant.stock.status === 'out_of_stock') {
      playScanFeedback(scannerSettings, 'failure');
      scanToast.show({ kind: 'out-of-stock', name: scanName(entry), code });
      return;
    }
    const added = add(entry);
    if (typeof added === 'object') clearCatalogueQuery();
    showAdded(entry, added, true);
  };
  const scanName = (entry: Parameters<typeof add>[0]) =>
    scanAddedDescription(traits.getName(entry.product), entry.variant, traits.getVariants?.(entry.product).length ?? 1);
  const showAdded = (entry: Parameters<typeof add>[0], added: ReturnType<typeof add>, scanned: boolean) => {
    if (scanned) playScanFeedback(scannerSettings, typeof added === 'object' ? 'success' : 'failure');
    if (typeof added === 'object') scanToast.show({ kind: 'added', description: scanName(entry) });
    else if (cartHidden) scanToast.show({ kind: 'add-failed', name: scanName(entry), reason: added });
    else scanToast.clear();
  };
  // v2 toasts a code typed or wedged into the search box too: TU's Enter selects findEntryByCode(entries, query) before clearing it.
  const onCatalogueSelect = (entry: Parameters<typeof add>[0]) => {
    const scanned = consumeSearchScan();
    if (counting) {
      if (scanned) playScanFeedback(scannerSettings, 'failure');
      scanToast.show({ kind: 'counting' }); return;
    }
    const added = add(entry);
    const typed = catalogueQuery.trim() ? findEntryByCode(entries, catalogueQuery) : undefined;
    if (scanned || (typeof added !== 'object' && cartHidden) || (typeof added === 'object' && typed && traits.getId(typed.product) === traits.getId(entry.product) && typed.variant.id === entry.variant.id)) showAdded(entry, added, scanned);
    else if (typeof added === 'object') scanToast.tapped(traits.getName(entry.product));
    return added;
  };
  // A short code says nothing in the tender: it may be a cashier's quick digits.
  useSaleScans(pathname === '/', scannerSettings, onScan, sale.stage.kind === 'tender' ? undefined : onTooShort);
  // The offline take's question (v2's off-3): its promise settles once, `false` on any close but confirm and on unmount.
  const [offlineTake, setOfflineTake] = useState<{ amount: string; method: string } | null>(null);
  const [refusedMethod, setRefusedMethod] = useState<string | null>(null);
  const [offlineLegs, setOfflineLegs] = useState<Record<string, ReadonlySet<string>>>({});
  const legNote = (leg: Payment) => {
    const offline = offlineLegs[sale.order.id]?.has(leg.id) ? 'Recorded offline' : null;
    const { units } = leg;
    if (!units) return offline;
    const items = sale.order.lineItems.flatMap((line) => {
      const count = units[String(line.id)];
      return count > 0 ? [`${count} ${line.name}`] : [];
    }).join(', ');
    return [items, offline].filter(Boolean).join(' · ') || null;
  };
  const offlineTakeResolve = useRef<((take: boolean) => void) | null>(null);
  const settleOfflineTake = (take: boolean) => {
    const resolve = offlineTakeResolve.current;
    offlineTakeResolve.current = null;
    setOfflineTake(null);
    resolve?.(take);
  };
  useEffect(() => () => { offlineTakeResolve.current?.(false); offlineTakeResolve.current = null; }, []);
  const confirmOfflineTake = ({ methodId, amountMinor }: { methodId: string; amountMinor: number }) => {
    offlineTakeResolve.current?.(false);
    const method = methods.find((entry) => entry.id === methodId);
    if (method && !settlesLater(method)) {
      setRefusedMethod(method.title);
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      offlineTakeResolve.current = resolve;
      setOfflineTake({ amount: formatMoney({ amount: amountMinor, currency: pricing.currency }) ?? String(amountMinor),
        method: method?.title ?? methodId });
    });
  };
  function requestTenderBack() {
    if (sale.saving) return;
    setBackRequest((count) => count + 1);
  }
  // On phones Back and Escape press ✕; on wider layouts they leave tender with any taken legs kept on the sale.
  const tenderBack = phone ? requestTenderBack : () => {
    if (sale.saving) return;
    sale.cancelTender();
  };
  useEscapeBack(pathname === '/' && sale.stage.kind === 'tender', tenderBack);
  const phoneSearch = phone && catalogueQuery.trim() !== '';
  const sellableCount = phoneSearch ? matchingCount : sorted.length;
  const outsideChannel = emptyChannelCount({ products: sorted, pullState, error: error ?? undefined, unlisted });
  // Both cases name both strings: TallyUI merges changed resources, so a key left out would keep its last text.
  const catalogueResources = useMemo(() => ({ en: {
    'pos_products.catalogue_empty': outsideChannel ? PRODUCTS_NOT_IN_CHANNEL : 'No products yet.',
    'pos_products.catalogue_empty_description': outsideChannel ? PRODUCTS_NOT_IN_CHANNEL_DESCRIPTION(outsideChannel)
      : 'Products you add to the store will appear here.',
  } }), [outsideChannel]);
  // Neither line names the store: the header already does, and v2's footer shows only the count and sync state.
  // The phone line also drops the unlisted count, unless that is why the catalogue is empty.
  const productCount = `${sellableCount.toLocaleString()} ${sellableCount === 1 ? 'product' : 'products'}`;
  const storeName = settings.storeName.trim() ? settings.storeName : connector.name;
  const statusText = phoneSearch && pullState === 'synced' && !error ? productCount
    : `${statusLabel(pullState, !!error)} · ${productCount}`
      + ((!phone || outsideChannel) && unlisted?.count ? ` · ${unlisted.count.toLocaleString()} not sold in this channel${unlisted.stale ? ' (last check failed)' : ''}` : '');
  // Web has no 12/24-hour API and reports none; keep the locale default in that case.
  const clock = getCalendars()[0]?.uses24hourClock;
  const hour12 = clock == null ? undefined : !clock;
  const parkedDiscard = useParkedDiscard({ refusal: switchRefusal, setRefusal: setSwitchRefusal, drafts, sales: parkedSales, sale, register, ask: askApproval,
    online: networkOnline && online, pluginContract: session.capabilities?.pluginContract ?? 0, switchSale, pricing, hour12 });
  // The order store may still be opening when a sale reaches tender (ADR 0015's backstop can take up to 10 s):
  // Complete would have nothing to save to, so the tender pane waits for it, live, instead. Cart and the
  // catalogue don't need a store to add lines, so only this pane is gated.
  const tenderPane = orders === null
    ? <Text accessibilityRole="alert" className="p-4 text-center text-muted-foreground">{GETTING_READY}</Text>
    // The phone uses the header ✕ for Back.
    // Hide the empty phone ledger so payment methods follow the amount.
    // Enable v2's Percent tile and its “Cancel this payment?” confirmation.
    // Offline tiles say which takes can be sent later: ask first for those, and refuse a take that needs the store.
    : <>
      {uncheckedCard && <Text testID="tender-reader-unchecked" className="px-4 py-1 text-sm text-muted-foreground">{READER_UNCHECKED}</Text>}
      <Tender tender={tender} sale={tenderSale} methods={methods} ledger={phone && sale.order.payments.length > 0} back={!phone} backRequest={backRequest} percentSplit confirmVoid pinnedAction
        // The till setting controls whether the final payment completes the sale and is on by default.
        completeOnPaid={cartSettings.settings.completeOnPaid}
        legNote={legNote} drivers={drivers} approveRelease={approveRelease} onOpenReaderSettings={openReaderSettings}
        onTaken={online ? undefined : (id) => setOfflineLegs((legs) => ({ ...legs,
          [sale.order.id]: new Set(legs[sale.order.id]).add(id) }))}
        offline={!online} settlesLater={settlesLater} beforeTake={online ? undefined : confirmOfflineTake}
        pickList={phone ? <I18nProvider><Cart sale={tenderCartSale} taxLabel={taxLabel} columns={cartSettings.settings.columns} orderActions={false}
          picker={tender.picker} orderDiscountChips={false} showTotal={false} checkoutTitle={{ hour12 }} /></I18nProvider> : undefined} />
      <ConfirmDialog open={offlineTake !== null} onOpenChange={(open) => { if (!open) settleOfflineTake(false); }}
        tone="default" testID="tender-offline-confirm" onConfirm={() => settleOfflineTake(true)}
        title={offlineTake ? `Take ${offlineTake.amount} in ${offlineTake.method} while offline?` : ''}
        description={uncheckedCard && offlineTake?.method === uncheckedCard.title ? `${OFFLINE_TAKE_DESCRIPTION} ${READER_UNCHECKED}` : OFFLINE_TAKE_DESCRIPTION}
        confirmLabel={offlineTake ? `Take ${offlineTake.amount} in ${offlineTake.method}` : ''} />
      {refusedMethod !== null && <AlertDialog open onOpenChange={(open) => { if (!open) setRefusedMethod(null); }}>
        <AlertDialogContent testID="tender-offline-refused">
          <AlertDialogHeader><AlertDialogTitle>Needs a connection</AlertDialogTitle>
            <UiText>{refusedMethod} payments need a connection to the store. Take another method, or wait until the till is back online.</UiText>
          </AlertDialogHeader>
          <AlertDialogFooter><AlertDialogAction asChild onPress={() => setRefusedMethod(null)}>
            <Button><UiText>OK</UiText></Button>
          </AlertDialogAction></AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>}
    </>;
  // The register control (ADR 0017): the header state brings up the gate (on a phone, the cart view, even with an empty
  // cart), or the user sheet, the way to the panel, while the session is open.
  const [panelOpen, setPanelOpen] = useState(false);
  const [userSheetOpen, setUserSheetOpen] = useState(false);
  const { displayName, initials } = sessionAccount(session);
  // Every area's avatar opens this sheet (row 14a): opened from an area it, and its register panel, show over the
  // area whatever the sale's stage, and Switch register goes back to the sale before the picker.
  const [sheetFromArea, setSheetFromArea] = useState(false);
  useFrameAccountPublisher({ displayName, initials, open: () => { setSheetFromArea(true); setUserSheetOpen(true); } });
  // The receipt's and the last closure's store (ADR 0018).
  const receiptStore = { name: settings.storeName, address: settings.location.receiptAddress ?? settings.location.addressLine };
  // On a phone the count (and a close to finish) is in the cart view, so it opens there even with an empty cart.
  const registerStatus = register.session?.status;
  useEffect(() => { if (phone && (registerStatus === 'counting' || registerStatus === 'closed')) setCartOpen(true); }, [phone, registerStatus]);
  const [gateFocus, setGateFocus] = useState(0);
  const gateFocusHandled = useRef(0);
  const openGate = () => { if (phone) setCartOpen(true); setGateFocus((count) => count + 1); };
  // v2 has one sheet (row 09c.5): while the session is open the header's register entries open the user sheet, as the
  // avatar does, and its drawer card drills into the panel; a last closure with no session still opens the panel.
  const openUserSheet = () => { setSheetFromArea(false); setUserSheetOpen(true); };
  useFrameAccountOpenRequest(openUserSheet);
  // The panel can't close a register that is being counted, so its entries go to the count, which stands over the cart.
  // Checkout and the paid screen have no gate: there they still open the panel.
  const countAtGate = registerStatus === 'counting' && sale.stage.kind === 'cart';
  const openRegister = () => { if (registerStatus === 'open') openUserSheet(); else if (countAtGate) openGate(); else setPanelOpen(true); };
  const openGateFromSheet = sheetFromArea ? () => { router.dismissTo('/'); openGate(); } : openGate;
  // v2's phone has no register row (row 17a): every state the wide header names shows in the phone header instead.
  const awaitingStore = awaitingStoreCount(online, outboxState);
  const headerRegisterState = phone && sale.stage.kind !== 'tender' ? wideRegisterState(boundRegisterId, online, register, awaitingStore) : null;
  // v2's pills beside In Stock, Medusa's way: sale price lists, product tags and product collections; no Featured or Brand.
  // Picks are kept per store on this device. Catalogue draws and applies the pills from `getTerms` and `termPicks`.
  // A stored pick whose term no product has is kept but not applied.
  const [saleFilters, setSaleFilters] = useState(() => loadSaleFilters(defaultStorage(), session.baseUrl));
  const changeSaleFilters = (change: Partial<SaleFilters>) => {
    const next = { ...saleFilters, ...change };
    setSaleFilters(next);
    saveSaleFilters(defaultStorage(), session.baseUrl, next);
  };
  const collectionIds = useMemo(() => productCollectionIds(sorted), [sorted]);
  const collectionTitles = useProductCollections(session.baseUrl, collectionIds);
  const catalogueTraits = useMemo(() => ({ ...traits, getTerms: (doc: unknown) => saleTerms(doc, collectionTitles) }), [traits, collectionTitles]);
  // v2's Product settings › Columns for the table view. This body renders the ConnectorProvider, so it calls TallyUI's
  // posProductColumns (usePosProductColumns' own body) rather than the hook, which would run outside the provider.
  const tableColumns = useMemo(() => posProductColumns(catalogueTraits, traitContext, {
    show: productSettings.tableColumns.show, underName: productSettings.tableColumns.underName,
    currencySymbol: pricing.currency ? currencySymbol(pricing.currency) : undefined,
  }), [catalogueTraits, traitContext, productSettings.tableColumns, pricing.currency]);
  const anyOnSale = useMemo(() => sorted.some((doc) => isOnSale(doc, traits, pricing.currency)), [sorted, traits, pricing.currency]);
  const onSale = anyOnSale && saleFilters.onSale;
  const savedButtons = useSavedFilterButtons(heldSettings, session.baseUrl);
  const current = useMemo<SavedFilters>(() => ({ categoryId: viewState.categoryId, onSale, tag: saleFilters.tag, collection: saleFilters.collection }),
    [viewState.categoryId, onSale, saleFilters.tag, saleFilters.collection]);
  // The bar lights from stored picks and drops picks no product carries.
  const picked = useMemo<SavedFilters>(() => ({ categoryId: viewState.categoryId, ...saleFilters }), [viewState.categoryId, saleFilters]);
  const known = useMemo(() => knownPicks(sorted, catalogueTraits, collectionIds), [sorted, catalogueTraits, collectionIds]);
  const labels = useMemo(() => filterLabels(sorted, current, catalogueTraits), [sorted, current, catalogueTraits]);
  const activeFilterCount = [onSale, labels.tag, labels.collection, productSettings.browse === 'chips' && viewState.categoryId,
    filters.inStock && !initialInStock.current].filter(Boolean).length;
  // A quick filter's Order by (as24): turning it on remembers the sort before it; turning it off, or applying a
  // button with no Order by, puts that back unless the cashier has changed the sort since.
  const quickSort = useRef<{ before: ProductSort; applied: ProductSort } | null>(null);
  // The grid's sort with no quick filter on.
  const usualSort = () => quickSort.current && sameSort(viewState.sort, quickSort.current.applied) ? quickSort.current.before : viewState.sort;
  // A quick filter's preview: what the grid would show and in what order. Kept stable, so typing a name does not sort again.
  const matchNames = useCallback((picks: SavedFilters, search?: string, sort?: ProductSort | null) => {
    const hits = search ? new Set(searchProducts(sorted, search, catalogueTraits)) : null;
    const matches = matchingProducts(sorted, picks, catalogueTraits, pricing.currency).filter((doc) => (!hits || hits.has(doc))
      && !(filters.inStock && IN_STOCK_HIDES.includes(catalogueTraits.getStock(doc).status)));
    return sortProducts(matches, sort ?? usualSort(), (doc, field) => productSortValue(doc, field, catalogueTraits, { currency: pricing.currency }))
      .map((doc) => catalogueTraits.getName(doc));
  }, [sorted, catalogueTraits, pricing.currency, filters.inStock, viewState.sort]);
  const labelsOf = useCallback((picks: SavedFilters) => filterLabels(sorted, picks, catalogueTraits), [sorted, catalogueTraits]);
  // What the bar and the Filter bar sheet both need to list, edit and remove the quick filters.
  const quickFilters = { buttons: savedButtons.buttons, labelsOf, matchNames, onUpdate: savedButtons.update, onRemove: savedButtons.remove };
  const onApply = (next: SavedFilters, sort?: ProductSort | null, search?: string) => {
    if (search !== undefined) setCatalogueQuery(search);
    changeSaleFilters({ onSale: next.onSale, tag: next.tag, collection: next.collection });
    let nextSort = viewState.sort;
    if (sort) {
      quickSort.current = { before: quickSort.current?.before ?? viewState.sort ?? DEFAULT_CATALOGUE_SORT, applied: sort };
      nextSort = sort;
    } else {
      nextSort = usualSort();
      quickSort.current = null;
    }
    if (next.categoryId !== viewState.categoryId || !sameSort(nextSort, viewState.sort)) {
      onViewStateChange({ ...viewState, categoryId: next.categoryId, sort: nextSort });
    }
  };
  // Clear all, and the empty list's Clear filters. In Stock is set back even when it looks unchanged here: Catalogue's own
  // clear, just before this runs, may have switched it off.
  const clearAllFilters = () => {
    onApply({ categoryId: productSettings.browse === 'tiles' ? viewState.categoryId : null, onSale: false, tag: null, collection: null });
    setInStock(initialInStock.current);
  };
  // v2's sentence for a search or filters that find nothing (AUDIT 3). An open category tile is the place, not a filter.
  const emptyPlace = productSettings.browse === 'tiles' && labels.category !== null ? viewState.categoryId : null;
  const placeCount = useMemo(() => emptyPlace === null ? sorted.length
    : sorted.filter((doc) => inCategory(doc, emptyPlace, catalogueTraits)).length, [sorted, emptyPlace, catalogueTraits]);
  const noResults = sorted.length > 0 && (catalogueQuery.trim() !== '' || activeFilterCount > 0) ? {
    title: catalogueEmptyTitle({ query: catalogueQuery, category: productSettings.browse === 'chips' ? labels.category : null, onSale,
      inStock: filters.inStock && !initialInStock.current, tag: labels.tag, collection: labels.collection,
      place: emptyPlace === null ? null : labels.category, count: placeCount }),
    onClear: clearAllFilters,
  } : undefined;
  // v2's filter chip menu (AUDIT 3): Hide from bar takes a filter off the bar on this device and puts it back to how
  // the panel starts.
  const [settingsSheet, setSettingsSheet] = useState<ProductSettingsSheet>('closed');
  const hidden = productSettings.filterBar.hidden;
  const hideFilter = (id: FilterBarId) => {
    saveProductSettings({ ...productSettings, filterBar: { hidden: [...hidden.filter((item) => item !== id), id] } });
    // In Stock keeps its state: here it is the stored "Show out-of-stock products" setting, already how the panel starts.
    if (id === 'onSale') changeSaleFilters({ onSale: false });
    else if (id !== 'inStock') changeSaleFilters({ [id]: null });
  };
  const barMenu = (id: string) => (FILTER_BAR_IDS as readonly string[]).includes(id) ? [
    { key: 'hide', label: 'Hide from bar', onSelect: () => hideFilter(id as FilterBarId) },
    { key: 'customise', label: 'Customise filter bar', onSelect: () => setSettingsSheet('filterBar') },
  ] : [];
  const termPicks: Record<string, string> = {};
  if (saleFilters.tag !== null) termPicks.tag = saleFilters.tag;
  if (saleFilters.collection !== null) termPicks.collection = saleFilters.collection;
  const productSettingsButton = <ProductSettingsButton viewState={viewState} onViewStateChange={onViewStateChange}
    categoryCount={catalogueLoaded || categoryCount > 0 ? categoryCount : undefined}
    showOutOfStock={!filters.inStock} onShowOutOfStockChange={(show) => setInStock(!show)}
    settings={productSettings} save={saveProductSettings} reset={() => { resetProductSettings(); resetFilterBarOrder(); }}
    sheet={settingsSheet} onSheetChange={setSettingsSheet} hideFilter={hideFilter}
    quickFilters={<QuickFilterRows {...quickFilters} />}
    addQuickFilter={<AddQuickFilter matchNames={matchNames} onAdd={savedButtons.add} options={() => {
      const groups = listTermGroups(sorted, catalogueTraits);
      return { category: listCategories(sorted, catalogueTraits), tag: groups.find(({ id }) => id === 'tag')?.terms ?? [],
        collection: groups.find(({ id }) => id === 'collection')?.terms ?? [] };
    }} />}
    filterBarOrder={filterBarOrder} saveFilterBarOrder={saveFilterBarOrder} />;
  const filterChips = filterBarOrder.filter((id): id is 'inStock' | 'onSale' =>
    (id === 'inStock' || (id === 'onSale' && anyOnSale)) && !hidden.includes(id));
  const termPills = filterBarOrder.filter((id): id is 'tag' | 'collection' => (id === 'tag' || id === 'collection') && !hidden.includes(id));
  // Product settings end the search row; the sync arrow follows the footer text.
  const statusAccessory = <CatalogueSyncButton onSync={() => { syncNow(); rereadRates(); }} onClearAndRefresh={clearCatalogue} syncing={pullState === 'syncing' || pullState === 'connecting'} />;
  // v2 shows the count and the sync arrow in a footer at the bottom right (docs products/sync s1-2).
  const footer = (prefix: string | undefined) => <View testID="catalogue-status-row" className="flex-row items-center justify-end gap-2">
    <Text className="shrink text-right text-xs text-muted-foreground" numberOfLines={1}>
      {(prefix ? `${prefix} · ` : '') + statusText + (!phone && catalogueQuery.trim() ? ` · ${matchingCount.toLocaleString()} matching` : '')}
    </Text>
    {statusAccessory}
  </View>;
  // The register state arrives after the catalogue; its banner and picker would shift controls under a pointer (#786).
  const settling = registerPending && sale.stage.kind === 'cart';
  const quiet = syncStatusQuiet({ state: outboxState, registerState: registerOutbox.state, pullNotice });
  const catalogue = settling ? <View testID="catalogue-settling" className="flex-1" /> : <View className="flex-1">
    {/* minCodeLength: below the till's minimum scan length, Enter in the search stays a search (ADR 0016). */}
    {/* codePrefix / codeSuffix: v2's scanner Prefix and Suffix come off before the Enter lookup (AUDIT 25). */}
    {/* onCodeMiss: text that names a product in TU's own search stays a search with no toast. */}
    {/* v2 offers Grid/Table on every layout (screens/main/pos/products/index.tsx:589), kept per store on this device. */}
    {/* tableRow: v2's j12-5 puts the thumbnail first and "+" or "›" last; the thumbnail and "{count} variations" show variants in place. */}
    {/* The bar ends with v2's saved buttons and Save as button, kept per store on this device. */}
    {/* cartLines: the open sale's Medusa lines give each tile, and each variant in the drill, v2's in-cart count. */}
    {/* variationsStyle: the stored 'list' is labelled "Open in place", which in v2 is TU's 'drill', not its inline list. */}
    {/* tileLayout: v2's poster tile, the picture or its initial with the words over its foot (AUDIT 3). */}
    {/* The notice card dims with the rest of the catalogue while counting on a wide till. */}
    <SavedFilterArea testID="catalogue-area" {...captureSearchKeys} className="flex-1" pointerEvents={dimmed ? 'none' : 'auto'}
      aria-disabled={dimmed} style={{ opacity: dimmed ? 0.5 : 1 }}>
    <CatalogueCleanup onUnmount={clearCatalogueQuery} />
    {/* A failed first pull shows TU's empty state instead of an endless loading skeleton. */}
    <I18nProvider locale="en" resources={catalogueResources}>
    <Catalogue key={catalogueKey} products={catalogued} traits={catalogueTraits} currency={pricing.currency} lastSyncedAt={lastSyncedAt}
      pullError={error} noResults={noResults}
      rowsSlot={priceCheckNotice !== null ? <PriceCheckBanner /> : null}
      lastStockCheckAt={lastStockCheckAt} hour12={hour12} minCodeLength={scannerSettings.minChars}
      codePrefix={scannerSettings.prefix} codeSuffix={scannerSettings.suffix}
      onCodeMiss={(code) => {
        const scanned = consumeSearchScan();
        if (counting) {
          if (scanned) playScanFeedback(scannerSettings, 'failure');
          scanToast.show({ kind: 'counting' }); return;
        }
        const hit = findScanTarget(entries, allEntries, code)?.entry;
        if (hit) { showAdded(hit, add(hit), scanned); clearCatalogueQuery(); return; }
        if (scanned) playScanFeedback(scannerSettings, 'failure');
        if (searchProducts(sorted, code, catalogueTraits).length === 0) scanToast.show(scanMiss(pullState, code));
      }}
      onSelect={onCatalogueSelect} cartLines={sale.order.lineItems} footer={footer}
      query={catalogueQuery} onQueryChange={setCatalogueQuery} onResultsChange={setMatchingCount}
      searchAccessory={productSettingsButton} showViewToggle showCategoryNav
      resizableColumns
      tableRow={{ thumbnail: true, addButton: true, expand: true, variationsButton: true }} columns={tableColumns}
      filterChipIcon={filterChipIcon} filterGroupIcon={filterGroupIcon}
      showFilterBar filterChips={filterChips}
      filterBarOrder={filterBarOrder}
      filterChipMenu={barMenu} filterGroupMenu={barMenu} filters={{ ...filters, onSale }} onFiltersChange={(next) => {
        if (next.inStock !== filters.inStock) setInStock(next.inStock);
        if (next.onSale !== onSale) changeSaleFilters({ onSale: next.onSale });
      }} termPills={termPills} termPicks={termPicks}
      filterBarAccessory={<>
        {/* v2's Clear all resets the filters; the search is TallyUI's own state. */}
        {activeFilterCount >= 2 && <Button size="sm" variant="link" className="self-center" testID="sale-filter-clear-all" onPress={clearAllFilters}><UiText>Clear all</UiText></Button>}
        <SavedFilterBar {...quickFilters} current={current} labels={labels} query={catalogueQuery}
          picked={picked} livePicks={(filters) => dropDeadPicks(filters, known)} sort={viewState.sort}
          onApply={onApply} onAdd={savedButtons.add}
          onCustomise={() => setSettingsSheet('filterBar')} />
      </>}
      onTermPicksChange={(picks) => changeSaleFilters({ tag: picks.tag ?? null, collection: picks.collection ?? null })}
      viewState={viewState} onStateChange={onViewStateChange} variationsStyle={productSettings.variations === 'popover' ? 'popover' : 'drill'} tileFields={productSettings.tileFields}
      tileLayout="poster"
      categoryBrowse={productSettings.browse} onViewStateError={onViewStateError} cameraScan={cameraActive && cameraOn && !counting}
      cameraScanner={{ decoder, viewfinder: NativeViewfinder, permission: cameraPermission, onDetected: camera.offer, onOpen: camera.reset,
        readiness: !online ? 'Offline — only products already on this device will scan.'
          : catalogueState === 'loading' ? 'Sync is still starting — some products may not be found yet.' : undefined,
        scanCount: camera.scanCount, height: cameraHeight.height, onHeightChange: cameraHeight.save }} />
    </I18nProvider>
    </SavedFilterArea>
    {/* v2 shows no sales line (pos-1 / j12-1): hide only “Sales are up to date.” alone; e2e waits on the marker. */}
    {quiet ? <View testID="sync-status-quiet" />
      : <SyncStatus state={outboxState} registerState={registerOutbox.state} pullNotice={pullNotice} pluginName={PLUGIN_NAME} />}
  </View>;
  const paid = sale.stage.kind === 'receipt' ? sale.stage.posOrder : undefined;
  const paidLive = recent.find(order => order.id === paid?.id);
  // The completion snapshot never gains the store's refs; read the outbox row once it is there (#621).
  const paidPosOrder = paidLive ?? paid;
  // v2's "Awaiting store" headline while the paid sale's outbox entry is unsent (offline, or a send failed).
  const awaiting = useAwaitingStore(paidLive, online, outboxState);
  // The till's open sales: the strip's tabs, and the count's "carts still open" line (row 09e.2).
  const tillSales = markUnfinished(openSales(sale.order, cashierParked), cashierParked);
  // Money taken on a sale that is no order yet, whoever parked it. The count never shows over a paid sale's receipt.
  const holdsMoney = (sales: typeof parked) => sales.some(draft => (draft.paidMinor ?? 0) > 0);
  const partlyPaid = holdsMoney(cashierParked) || capturedMinor(sale.order.payments.filter(leg => !leg.locked)) > 0
    ? 'own' : holdsMoney(parked) ? 'other' : null;
  // v2 cart/tabs.tsx uses useAwaitsStore to mark the current paid tab.
  const stripSales = sale.stage.kind === 'receipt' && awaiting ? tillSales.map(tab => tab.current ? { ...tab, awaitingStore: true } : tab) : tillSales;
  const otherSales = otherCashiersSales(sale.order, parked, session.email, cashierNames);
  const openOrdersRow = <OpenOrdersStrip sales={stripSales} otherCount={otherSales.length} currency={pricing.currency} listOpen={ordersListOpen}
    position={cartSettings.settings.openOrders}
    onListOpenChange={setOrdersListOpen} onSelect={(id) => switchTo(id)}
    onNew={sale.stage.kind === 'receipt' ? sale.newSale : () => { setOrdersListOpen(false); switchTo(null); }} />;
  // TallyUI's CartFoot draws v2's note row directly above Checkout.
  // A cart with no lines, fees or shipping draws no foot, so the app's own row shows above the lines.
  const noteSet = (sale.order.note ?? '').trim() !== '';
  const hasLines = sale.order.lineItems.length > 0;
  // Mirrors TallyUI Cart's `empty`, the cart that draws no foot.
  const cartEmpty = !hasLines && !sale.order.fees?.length && !sale.order.shipping?.length;
  // v2's Alt+F / Alt+N / Alt+P (lib/shortcuts.ts), on the Sale's cart stage only; Checkout runs the cart's own Checkout.
  const tillKeys = pathname === '/' && sale.stage.kind === 'cart' && !counting;
  // Stopgap until TallyUI's Catalogue exposes a search focus: its testID wraps the search box's input.
  const focusSearch = () => document.querySelector<HTMLInputElement>('[data-testid="catalogue-search"] input')?.focus();
  useShortcut('search.focus', pathname === '/' && sale.stage.kind === 'cart' ? () => {
    if (phone && cartOpen) {
      setCartOpen(false);
    } else focusSearch();
  } : null);
  useShortcut('sale.new', tillKeys && !sale.saving && !cartEmpty ? () => { setOrdersListOpen(false); switchTo(null); } : null);
  useShortcut('checkout.open', tillKeys && hasLines ? checkout.onCheckout : null);
  const ids = tillSales.map(({ id }) => id);
  const previous = stepSale(ids, sale.order.id, -1), next = stepSale(ids, sale.order.id, 1);
  useShortcut('cart.previous', tillKeys && !sale.saving && previous !== null ? () => { setOrdersListOpen(false); switchTo(previous); } : null);
  useShortcut('cart.next', tillKeys && !sale.saving && next !== null ? () => { setOrdersListOpen(false); switchTo(next); } : null);
  useShortcut('sale.void', tillKeys && voidOffered && !sale.saving && !ordersListOpen && (!phone || cartOpen) ? () => setVoidOpen(true) : null);
  const noteRow = <CartNoteRow note={sale.order.note ?? ''} onPress={() => setNoteOpen(true)} />;
  const appliedCoupons = couponsEnabled(session.capabilities) ? <AppliedCoupons key={sale.order.id} sale={removedToast.sale} /> : null;
  const cartContents = !settling && <>
    {/* v2's Open orders list takes the cart's place beside the strip. */}
    {ordersListOpen ? <OpenOrdersList sales={stripSales} others={otherSales} currency={pricing.currency}
      onSelect={(id) => { setOrdersListOpen(false); switchTo(id); }} onClose={() => setOrdersListOpen(false)} /> : <>
    {/* v2's header: "Customer" and its chip from the left edge, "+" and Cart settings at the right (row 04a). */}
    <View testID="cart-header" className="flex-row items-center gap-4 px-3">
      {/* v2's chip drops its search list in place, Guest first; a new customer stays under the "+" menu. */}
      {connector.searchCustomers && <CustomerDropdown testID="customer-chip" className="min-w-0 shrink"
        selected={sale.order.customer ?? null} online={online}
        // As in v2's cart/customer.tsx, the chip prefers the name on the sale's addresses.
        addresses={sale.order.addresses ?? (sale.order.customer?.billing || sale.order.customer?.shipping
          ? { billing: sale.order.customer.billing, shipping: sale.order.customer.shipping }
          : undefined)}
        search={(q, page) => connector.searchCustomersPage
          ? connector.searchCustomersPage(customerContext, q, { limit: CUSTOMER_DROPDOWN_PAGE_SIZE, page: page ?? 1 }).then(r => r.customers)
          // A connector without searchCustomersPage can only search the first page.
          : page && page > 1 ? Promise.resolve([]) : connector.searchCustomers!(customerContext, q)}
        {...(connector.searchCustomersPage && { browse: (page?: number) => connector.searchCustomersPage!(customerContext, '',
          { limit: CUSTOMER_DROPDOWN_PAGE_SIZE, page: page ?? 1 }).then(r => r.customers) })}
        onSelect={(c) => { if (sale.stage.kind !== 'cart') return; sale.setCustomer(c ? saleCustomer(c) : null); }}
        onError={(error) => { if (error instanceof ConnectorUnauthorizedError && error.code === 'unauthorized') onUnauthorized(); }}
        onEditAddress={sale.order.customer && online && connector.getCustomer && connector.updateCustomer
          ? () => setAddressCustomerId(sale.order.customer?.id ?? null) : undefined}
        // As v2's cart customer.tsx:53: a name, phone or country alone is not an address yet.
        hasAddress={[sale.order.customer?.billing?.address1, sale.order.customer?.billing?.city, sale.order.customer?.billing?.postcode]
          .some((part) => part?.trim())} />}
      {/* ml-auto keeps this group at the right with or without the chip; shrink-0 so a long name never pushes it off. */}
      <View className="ml-auto shrink-0 flex-row items-center gap-4">
        <CartAddMenu sale={cartSale} discountShortcut={tillKeys && hasLines} onAddCustomer={connector.createCustomer && online ? () => setNewCustomerOpen(true) : undefined}
          cartSide={cartSettings.settings.cartSide} phone={phone} online={online}
          readCoupons={() => readStoreCoupons(session, session.capabilities?.pluginContract ?? 0, pricing.currency).catch(error => {
            if (error instanceof ConnectorUnauthorizedError && error.code === 'unauthorized') onUnauthorized();
            return null;
          })} storeBaseUrl={session.baseUrl} />
        <CartSettingsButton {...cartSettings} printing={printing} phone={phone} />
      </View>
    </View>
    {/* Medusa keeps the note in the order's metadata.tally_note, seen only in Admin, so it is an order note (ADR 0024). */}
    {noteSet && cartEmpty && <View className="px-3">{noteRow}</View>}
    {/* v2's cart has no Total row: the total is on the Checkout button. */}
    {/* A single order discount's amount moves to its removable "Discount (10%) ✕" row in the totals;
        several order discounts keep their combined amount in Cart's Discount row. */}
    <Cart sale={removedToast.sale} orderActions={false} orderDiscountChips={false} showTotal={false} taxLabel={taxLabel} canEditPrice lineEditor="popover" lineCommit="close" checkout={checkout}
      chargeTaxSwitch={sale.capabilities?.chargeTaxMode === true}
      quickDiscounts={cartSettings.settings.quickDiscounts} columns={cartSettings.settings.columns}
      afterSubtotal={<><OrderDiscountRow sale={removedToast.sale} />{appliedCoupons}</>}
      couponDiscountMinor={couponDiscountMinor(sale.order) + orderDiscountInRowMinor(sale.order)}
      onPriceChange={(change) => saleLogger.info('Price changed', change)} />
    </>}
  </>;
  // The register's picker or open card above the cart, the cart still usable below it (ADR 0017).
  const cart = settling ? <View testID="cart-settling" className="flex-1" /> : <RegisterGate currency={pricing.currency} storeName={storeName} printStore={receiptStore} online={online} refused={refused} cartEmpty={!sale.order.lineItems.length} openSaleCount={tillSales.length} partlyPaid={partlyPaid} focus={{ key: gateFocus, handled: gateFocusHandled }}
    openToast={registerOpenToast}
    pinnedTop={cartSettings.settings.openOrders === 'top' && openOrdersRow} pinnedBottom={<>
    {cartSettings.settings.openOrders === 'bottom' && openOrdersRow}
    {switchRefusal && !switchRefusal.leftOut ? <Text testID="open-sale-refusal" accessibilityRole="alert" className="px-3 py-1 text-destructive">{switchRefusal.text}</Text>
      : switchRefusal || reopenWaiting ? <Text testID={switchRefusal ? 'reopen-left-out' : 'reopen-waiting'} role="status" accessibilityLiveRegion="polite"
        className="px-3 py-1 text-muted-foreground">{switchRefusal?.text ?? reopenWaiting}</Text> : null}
    {parkedDiscard.button}
    {voidOpen && <AlertDialog open onOpenChange={(next) => { if (!next) setVoidOpen(false); }}>
      <AlertDialogContent testID="cart-void-dialog">
        <AlertDialogHeader><AlertDialogTitle>Void this sale?</AlertDialogTitle></AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel asChild onPress={() => setVoidOpen(false)}>
            <Button variant="outline" testID="cart-void-keep"><UiText>Cancel</UiText></Button>
          </AlertDialogCancel>
          <AlertDialogAction asChild onPress={() => { setVoidOpen(false); sale.newSale(); }}>
            <Button variant="destructive" testID="cart-void-confirm"><UiText>Void</UiText></Button>
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>}
  </>}>{cartContents}</RegisterGate>;

  usePaidPrintStyle(sale.stage.kind === 'receipt' && pathname === '/');
  // v2's divider: the products' (or tender's) share of a wide till, kept per store on this device (au3).
  const [splitRatio, setSplitRatio] = useState(() => loadSplitRatio(defaultStorage(), session.baseUrl) ?? DEFAULT_SPLIT_RATIO);
  const changeSplitRatio = (next: number) => { setSplitRatio(next); saveSplitRatio(defaultStorage(), session.baseUrl, next); };
  const paidHeadline = sale.stage.kind === 'receipt';
  // The paid screen's pickers (and a thermal choice with them): in a browser, on a till with the OS print dialog, and on an iOS till with a network printer.
  const pickers = offersReceiptPickers(printers);
  const [sentReceipt, setSentReceipt] = useState<{ saleId: string; email: string; at: number; display: 'toast' | 'hidden' | 'footer' } | null>(null);
  const [queuedToast, setQueuedToast] = useState<{ saleId: string; email: string } | null>(null);
  // orders.findOne resolves the outbox PosOrder.id; the builder's sale.stage.order.id is a different id.
  const saleId = sale.stage.kind === 'receipt' ? sale.stage.posOrder.id : undefined;
  useEffect(() => {
    if (sentReceipt?.display !== 'toast') return;
    // Keep the send time so an older queued or failed notice stays superseded.
    const hide = () => setSentReceipt({ ...sentReceipt, display: 'hidden' });
    if (sentReceipt.saleId !== saleId || pathname !== '/') return hide();
    const timer = setTimeout(hide, SALE_DONE_TOAST_MS);
    return () => clearTimeout(timer);
  }, [sentReceipt, saleId, pathname]);
  useEffect(() => {
    if (!queuedToast) return;
    if (queuedToast.saleId !== saleId || pathname !== '/') return setQueuedToast(null);
    const timer = setTimeout(() => setQueuedToast(null), SALE_DONE_TOAST_MS);
    return () => clearTimeout(timer);
  }, [queuedToast, saleId, pathname]);
  usePaidHaptic(saleId);
  // Each sale opens on this till's saved template (Settings › Printing); a pick here lasts until New sale.
  const { templateId: receiptTemplateId, setPick: setReceiptTemplateId } = useReceiptTemplate(defaultStorage(), session.baseUrl, saleId);
  const { autoId, pick, printerId, setPick } = useReceiptPrinterPick(defaultStorage(), session.baseUrl, receiptTemplateId, saleId);
  const paper = pickers ? RECEIPT_TEMPLATES.find((t) => t.id === receiptTemplateId)?.paper : undefined;
  const currentSaleId = useRef(saleId);
  currentSaleId.current = saleId;
  const emailQueue = useReceiptEmailQueue(defaultStorage(), session.baseUrl);
  const sendReceiptEmail = (orderId: string, email: string, clientEmailId?: string) => (connector as PosConnector).emailReceipt!(syncContext, orderId, email, { clientEmailId });
  const drainEmails = useReceiptEmailQueueDrain(online && !!connector.emailReceipt,
    recent.filter(order => order.serverRefs?.orderId).length, emailQueue.some(row => row.status === 'pending'), {
      storage: defaultStorage(), baseUrl: session.baseUrl, now: Date.now, onUnauthorized,
      resolveOrderId: async (id) => (await orders?.findOne(id).exec())?.serverRefs?.orderId,
      send: sendReceiptEmail,
      onSent: (row) => {
        setQueuedToast(toast => toast?.saleId === row.saleId && toast.email === row.email ? null : toast);
        if (row.saleId === currentSaleId.current) setSentReceipt({ saleId: row.saleId, email: row.email, at: Date.now(), display: 'footer' });
      },
    });
  const outcome = paidEmailNotice(emailQueue, saleId, sentReceipt);
  const emailSentShown = outcome?.kind === 'sent' && sentReceipt?.display === 'toast';
  const emailQueuedShown = queuedToast !== null && queuedToast.saleId === saleId && pathname === '/';
  const notice = outcome?.kind === 'failed' ? <EmailReceiptFailed email={outcome.email} reason={outcome.reason!} />
    : outcome?.kind === 'queued' ? <EmailReceiptQueued email={outcome.email} />
    : outcome?.kind === 'sent' && sentReceipt?.display === 'footer' ? <EmailReceiptSent email={outcome.email} /> : undefined;
  const emailReceipt = connector.emailReceipt && saleId !== undefined ? <EmailReceipt
    onSentChange={(sent) => {
      setQueuedToast(sent?.queued ? { saleId, email: sent.email } : null);
      if (sent === null) setSentReceipt(null);
      else if (!sent.queued) setSentReceipt({ saleId, email: sent.email, at: Date.now(), display: 'toast' });
    }}
    queue={(email, attempted, clientEmailId) => {
      const storage = defaultStorage();
      enqueueReceiptEmail(storage, session.baseUrl, saleId, email, Date.now(), attempted, undefined, clientEmailId);
      const queued = receiptEmailQueued(storage, session.baseUrl, saleId, email);
      if (queued) drainEmails();
      return queued;
    }}
    orderId={paidLive?.serverRefs?.orderId}
    online={online} defaultEmail={paid?.customer?.email
      ?? (paid?.customer && paid.customer.id === defaultCustomer?.id ? defaultCustomer?.email : undefined)}
    send={sendReceiptEmail} onUnauthorized={onUnauthorized} /> : undefined;
  const paidArgs = sale.stage.kind === 'receipt' ? { order: sale.stage.order, awaitingStore: awaiting,
    registerName: registerName ?? undefined,
    posOrder: paidPosOrder, paymentMethods: methods, store: receiptStore, cashier: session.name || session.email, registerId, taxLabels } : undefined;
  const thermalArgs = paper && paidArgs ? { paper, ...paidArgs } : undefined;
  const page = Platform.OS !== 'web' ? undefined : thermalArgs ? thermalPaidPage(thermalArgs)
    : pickers && receiptTemplateId === 'gift' && paidArgs ? receiptPrintPage('gift', paidReceiptData(paidArgs)) : undefined;
  const networkPrinter = paper ? chosenNetworkPrinter(receiptTemplateId, printers,
    resolveReceiptPrinter(receiptTemplateId, printers, printerId, autoId).printer.id) : undefined;
  const [lastPrint, setLastPrint] = useState<{ saleId: string; label: string }>();
  const printedLabel = lastPrint?.saleId === saleId ? lastPrint?.label : undefined;
  const onPrintDone = () => {
    const label = paidPrintedLabel(networkPrinter, Platform.OS);
    if (saleId && saleId === currentSaleId.current && label) setLastPrint({ saleId, label });
  };
  // A native till draws thermal templates directly and sends the chosen template's page to the OS print dialog.
  const nativeArgs = nativePrintHtml ? paidArgs : undefined;
  const printPaidReceipt = thermalArgs && networkPrinter ? () => printReceiptToNetwork(networkPrinter, paidReceiptData(thermalArgs), thermalArgs.paper)
    : nativeArgs ? () => printSalePage(receiptPrintPage(receiptTemplateId, paidReceiptData(nativeArgs)))
    : page !== undefined ? () => printSalePage(page) : printWindow;
  // v2's auto-print: the paid screen prints each finished sale's receipt once, never a reprint from Orders.
  // v2's "Automatically show receipt after checkout" off skips the paid screen; an auto-print still prints from it first.
  const footerKey = `${receiptTemplateId}:${networkPrinter?.id ?? 'system'}`;
  // v2's Download PDF (web): the chosen template as a file, whatever printer is chosen; Standard is the receipt alone,
  // its card column (TU's Receipt renders it last, after an optional inset), not the pane-wide wrapper around it.
  const paidReceiptRef = useRef<View>(null);
  const downloadPdf = Platform.OS === 'web' && sale.stage.kind === 'receipt' ? (() => {
    const fileName = receiptPdfFileName(paidReceiptData({ order: sale.stage.order, posOrder: paidPosOrder, store: receiptStore,
      registerName: registerName ?? undefined,
      cashier: session.name || session.email, registerId, paymentMethods: methods }).header.orderNumber);
    return () => downloadReceiptPdf(page !== undefined ? { html: page }
      : { element: (paidReceiptRef.current as unknown as HTMLElement).lastElementChild as HTMLElement }, fileName);
  })() : undefined;
  const { job: autoPrint, pending: autoPrintPending } = useAutoPrintReceipt(saleId, printing.settings.autoPrintReceipt,
    // The picker can change before the scheduled job reaches its footer.
    cartSettings.settings.autoShowReceipt ? async () => { await printPaidReceipt(); onPrintDone(); } : printPaidReceipt,
    cartSettings.settings.autoShowReceipt ? undefined : () => {
      if (paid) saleDone.watch(paid.id);
      sale.newSale();
    }, footerKey, cartSettings.settings.autoShowReceipt ? undefined : failedPrint.report);
  useHardwareBack(pathname === '/' && (sale.stage.kind === 'tender' || sale.stage.kind === 'receipt'), () => {
    if (sale.stage.kind === 'tender') tenderBack();
    else if (sale.stage.kind === 'receipt' && !autoPrintPending) sale.newSale();
  });
  // With no headline beside the ✕, the leading block starts under it (the ✕ is 44 px, 8 px down).
  const leadInset = topInset + (paidHeadline ? 0 : 52);
  // v2's paid pane: the receipt scrolls above the footer bar pinned to the pane's bottom, and a ✕ at its top right starts
  // the next sale as New sale does; the bar and the ✕ are screen only, not printed.
  const paidReceipt = sale.stage.kind === 'receipt' ? <View testID="paid-pane" dataSet={{ print: PAID_PANE_PRINT_MARK }} className="flex-1 bg-card">
    {/* v2 leads the paid screen with the change, or an unsent sale with "Awaiting store"; screen only, not printed. */}
    {paidHeadline && <View dataSet={{ print: 'hide' }} style={{ paddingTop: topInset + 16 }} className="w-full max-w-md self-center px-4">
      {awaiting ? <PaidAwaiting order={sale.stage.order} posOrder={paidPosOrder ?? sale.stage.posOrder} methods={methods} />
        : <PaidChange order={sale.stage.order} posOrder={paidPosOrder ?? sale.stage.posOrder} methods={methods} />}
      {printedLabel ? <Text testID="paid-print-done" className="mt-2 text-center text-muted-foreground">{printedLabel}</Text> : null}
    </View>}
    {pickers && <ReceiptPickers templateId={receiptTemplateId} onTemplateChange={setReceiptTemplateId} printers={printers}
      autoPrinterId={autoId} printerPick={pick} onPrinterChange={setPick} topInset={paidHeadline ? 0 : leadInset} />}
    {paper && !networkPrinter && <ReceiptMismatchNote />}
    <View className={`min-h-0 flex-1 px-3 pb-3${pickers && (!paper || networkPrinter) ? ' pt-3' : ''}`}>
      <ReceiptZoom frame={{ scrollTestID: 'paid-scroll' }} enlarge={!!thermalArgs}>{page !== undefined ? <ThermalPaidReceipt page={page} />
        : Platform.OS !== 'web' && receiptTemplateId === 'gift' && paidArgs ? <GiftReceiptPreview receipt={paidReceiptData(paidArgs)} />
        : Platform.OS !== 'web' && thermalArgs ? <NativeThermalReceipt receipt={paidReceiptData(thermalArgs)} paper={thermalArgs.paper} />
        : <View testID="paid-receipt" dataSet={{ receiptPaper: 'light' }} ref={paidReceiptRef}>
          <Receipt itemLayout="columns" order={sale.stage.order} posOrder={paidPosOrder} awaitingStore={awaiting} store={receiptStore} paymentMethods={methods} actions={false}
            registerName={registerName ?? undefined}
            topInset={paidHeadline || pickers ? 0 : leadInset} formatDate={formatReceiptDate} taxLabel={taxLabel}
            cashier={session.name || session.email} registerId={registerId} />
        </View>}</ReceiptZoom>
    </View>
    {/* A pending or failed print belongs to this template and printer only. */}
    <PaidFooter key={footerKey} autoPrint={autoPrint} emailReceipt={emailReceipt} newSale={sale.newSale} downloadPdf={downloadPdf}
      notice={notice} primaryFirst={phone} autoPrintPending={autoPrintPending}
      doneLabel={printing.settings.autoPrintReceipt ? PRINT_AND_NEW_SALE_LABEL : 'New sale'}
      print={printPaidReceipt} printAgain={!!printedLabel} onPrintDone={onPrintDone} />
    <View dataSet={{ print: 'hide' }} className="absolute right-2" style={{ top: topInset + 8 }}>
      <IconButton testID="paid-close" accessibilityLabel="Close" className="h-11 w-11" onPress={sale.newSale} disabled={autoPrintPending}>
        <View className="text-foreground"><XIcon size={24} /></View>
      </IconButton>
    </View>
  </View> : null;
  const phoneTender = phone && sale.stage.kind === 'tender';
  const frameMenu = useFrameMenu();
  const headerTitle = phoneTender ? `Checkout Order ${orderReference(sale.order)}` : storeRegisterTitle(storeName, boundRegisterId, registerName);
  const showColumnHeader = !phone && (sale.stage.kind === 'receipt' || sale.stage.kind === 'tender');
  // pr-4 mirrors the title's own left inset (Header.js's marginHorizontal: 16); min-h-11 keeps each a 44 px target.
  const headerControls = (<View dataSet={{ print: 'hide' }} className={showColumnHeader ? 'ml-auto flex-row items-center gap-4 pr-4' : phone ? 'flex-row items-center gap-4 pr-4' : 'flex-1 flex-row items-center gap-4 pr-4'}>
    {!phone && <WideHeaderRegister currency={pricing.currency} online={online} awaitingStore={awaitingStore} onOpenPanel={openRegister} onGate={openGate} />}
    {headerRegisterState && <HeaderRegisterState label={headerRegisterState}
      onPress={registerStatus === 'open' ? openUserSheet : openGate} />}
    {phone && <RefusedRegisterChip currency={pricing.currency} />}
    {!phoneTender && <AccountButton testID="user-menu" displayName={displayName} initials={initials}
      onPress={openUserSheet} />}
    {phoneTender && <IconButton testID="tender-close" accessibilityLabel="Close" className="h-11 w-11"
      disabled={sale.saving} onPress={requestTenderBack}>
      <View className="text-foreground"><XIcon size={24} /></View>
    </IconButton>}
  </View>);
  const columnHeader = showColumnHeader ? (
    <View testID={sale.stage.kind === 'tender' ? 'tender-column-header' : 'paid-column-header'}
      className="flex-row flex-wrap items-center gap-x-2 border-b border-border pl-4 py-2 min-h-16">
      <View className="min-w-0 max-w-full flex-row items-center"><FrameMenuButton />
        <Text numberOfLines={1} className="min-w-0 flex-shrink text-base font-semibold text-foreground">{headerTitle}</Text>
      </View>
      {headerControls}
    </View>
  ) : null;
  const paidSummaryColumn = !phone && sale.stage.kind === 'receipt' ? <View dataSet={{ print: 'hide' }} className="flex-1 self-stretch" style={{ paddingTop: topInset }}>
    {columnHeader}
    {cartSettings.settings.openOrders === 'top' && openOrdersRow}
    {ordersListOpen ? <OpenOrdersList sales={stripSales} others={otherSales} currency={pricing.currency}
      onSelect={(id) => { setOrdersListOpen(false); switchTo(id); }} onClose={() => setOrdersListOpen(false)} /> :
      <PaidSummary order={sale.stage.order} posOrder={paidPosOrder ?? sale.stage.posOrder} storeName={receiptStore.name}
        columns={cartSettings.settings.columns} sortItems={cartSettings.settings.sortItems}
        taxLabel={taxLabel} hour12={hour12} awaiting={awaiting} methods={methods} />}
    {cartSettings.settings.openOrders === 'bottom' && openOrdersRow}
  </View> : null;
  const registerOpenShown = registerOpenToast.float !== null && sale.stage.kind === 'cart';
  const offlineShown = offline.kind !== null && sale.stage.kind === 'cart' && (!phone || !cartOpen);
  const restoredShown = offline.restored && sale.stage.kind === 'cart' && (!phone || !cartOpen);
  const scanToastStage = scanToast.toast?.kind === 'paid' ? 'receipt' : scanToast.toast?.kind === 'paying' ? 'tender' : 'cart';
  const scanToastShown = scanToast.toast !== null && sale.stage.kind === scanToastStage;
  const removedShown = removedToast.toast !== null && sale.stage.kind === 'cart';
  const customerSavedShown = customerSaved.name !== null && sale.stage.kind === 'cart';
  const saleDoneShown = saleDone.text !== null && sale.stage.kind === 'cart';
  const printFailedShown = failedPrint.text !== null && sale.stage.kind === 'cart';
  // One toast in both hosts: the drawer is kicked as the receipt appears, or behind Continue, which goes back to the cart.
  const drawerFailed = failedDrawer.reason !== null && (sale.stage.kind === 'cart' || sale.stage.kind === 'receipt')
    ? <DrawerFailedToast reason={failedDrawer.reason} close={failedDrawer.close} /> : null;
  const openOrders = (params: { saleId?: string; view?: 'receipt' }) => {
    const { method, href } = frameStep('sale', 'orders')!;
    router[method]({ pathname: href, params });
  };
  // As v2's Reprint: the sale's receipt in Orders, where another printer or template can be picked. The sale stays under it.
  const openFailedReceipt = () => {
    failedPrint.close();
    openOrders({ saleId: failedPrint.saleId, view: 'receipt' });
  };
  // One toast in both hosts too: the store may answer while the receipt still shows, or during a later sale.
  const totalDiffersToast = totalDiffers.unread.length > 0 && (sale.stage.kind === 'cart' || sale.stage.kind === 'receipt')
    ? <TotalDiffersToast unread={totalDiffers.unread} close={totalDiffers.close} onOpen={(saleId) => openOrders(saleId ? { saleId } : {})} /> : null;
  // v2: tender takes the products' side, the order summary stays beside it; phone unchanged.
  const tillStart = sale.stage.kind === 'tender' ? <View testID="tender-slot" className="flex-1 min-h-0 bg-card">{tenderPane}</View> : catalogue;
  const tillEnd = <View className="flex-1 border-t border-border bg-card">
    {columnHeader}
    {sale.stage.kind === 'cart' ? cart : <View testID="tender-order-summary" className="flex-1 min-h-0">
      <I18nProvider><Cart sale={tenderCartSale} taxLabel={taxLabel} columns={cartSettings.settings.columns} orderActions={false} picker={tender.picker}
        orderDiscountChips={false} showTotal={false} checkoutTitle={{ hour12 }}
        afterSubtotal={<><OrderDiscountRow sale={tenderCartSale} readOnly />
          {couponsEnabled(session.capabilities) ? <AppliedCoupons sale={tenderCartSale} readOnly /> : null}</>}
        couponDiscountMinor={couponDiscountMinor(sale.order) + orderDiscountInRowMinor(sale.order)}
        tenderLedger={{ methods, drivers, approveRelease, confirmVoid: true, readOnlyLines: true, legNote }} /></I18nProvider>
    </View>}
  </View>;
  return (
    <ConnectorProvider connector={connector} traitContext={traitContext}>
      {parkedDiscard.panel}
      {/* Only on the till's own path: the router must hear a Back that comes from another area. */}
      {phoneTender && pathname === '/' && <TenderBackStep onBack={requestTenderBack} />}
      {releaseApprovalDialog}
      <Stack.Screen options={{
        // The title names the store and register as v2's title bar does, and on a phone as v2's phone header does on
        // Products and Cart alike; the phone tender shows "Checkout Order" followed by the order reference and a close button.
        title: headerTitle, headerShown: !showColumnHeader,
        // React Navigation sizes the title for a 52 px right button; the title shrinks to what the right controls
        // leave. native-stack's types omit these, but its web view spreads the options onto elements' Header.
        // Without the menu button, React Navigation's 4 px start would leave the title left of the content under it.
        ...{ headerTitleContainerStyle: { flexShrink: 1, ...(frameMenu ? {} : { marginStart: 12 }) }, headerRightContainerStyle: { flexBasis: 'auto', flexShrink: 0 } },
        // Orders, Reports and Settings are in the app frame (the rail, or on a phone the drawer this button opens).
        headerLeft: () => phoneTender || showColumnHeader ? null : <FrameMenuButton />,
        headerRight: () => showColumnHeader ? null : headerControls,
      }} />
      <RegisterPanelSheet currency={pricing.currency} store={receiptStore} online={online} open={panelOpen} onOpenChange={setPanelOpen}
        onCounting={sheetFromArea ? () => router.dismissTo('/') : undefined} />
      <UserSheet session={session} displayName={displayName} initials={initials} storeName={receiptStore.name} storeAddress={receiptStore.address} currency={pricing.currency}
        online={online} openCarts={openCarts} cashierParked={cashierParked.length} paying={sale.order.payments.some(isInMotion)}
        outbox={summarizeOutboxHealth(outboxState, registerOutbox.state)} parkedSales={parked.length} paidMinor={capturedMinor(sale.order.payments)}
        open={userSheetOpen} onOpenChange={setUserSheetOpen} onRegister={countAtGate ? openGateFromSheet : () => setPanelOpen(true)}
        onChooseRegister={openGateFromSheet}
        signOut={signOut} parkSale={saleToKeep ? () => switchSale(null) : undefined} signOutLocked={signOutLocked} lockMessage={lockMessage} />
      <RegisterClosedSheet currency={pricing.currency} store={receiptStore} />
      {connector.createCustomer && <NewCustomerDialog open={newCustomerOpen && sale.stage.kind === 'cart'} onOpenChange={setNewCustomerOpen}
        defaultCountry={settings.location.countryCode}
        create={(input) => connector.createCustomer!(customerContext, input)}
        update={connector.updateCustomer && ((id, patch) => connector.updateCustomer!(customerContext, id, patch))}
        onSaved={(c) => { customerGeneration.current++; sale.setCustomer(saleCustomer(c)); }}
        onAdded={(c) => customerSaved.show(c.name)} onUnauthorized={onUnauthorized} />}
      {connector.getCustomer && connector.updateCustomer && <CustomerAddressDialog customerId={sale.stage.kind === 'cart' ? addressCustomerId : null}
        onClose={() => setAddressCustomerId(null)} getCustomer={(id) => connector.getCustomer!(customerContext, id)}
        loadAddresses={(id) => loadCustomerAddresses(customerContext, id)}
        update={(id, patch) => connector.updateCustomer!(customerContext, id, patch)}
        taxIds={(sale.capabilities?.orderCreate ?? 0) >= INFORMATIONAL_EXTRAS_ORDER_CREATE_VERSION ? {
          value: sale.order.customer?.taxIds ?? [], onChange: (next) => sale.setTaxIds(next), types: MEDUSA_TAX_ID_TYPES,
        } : undefined}
        onSaved={(c) => { customerGeneration.current++; sale.setCustomer(withSaleTaxIds(saleCustomer(c), currentCustomer.current));
          if (exitsSeen === cartExits.current) customerSaved.show(c.name); }}
        onUnauthorized={onUnauthorized} cartSide={cartSettings.settings.cartSide} phone={phone} />}
      <CartNoteSheet open={noteOpen && sale.stage.kind === 'cart'} onOpenChange={(open) => { setMetaRefused(false); setNoteOpen(open); }} value={sale.order.note ?? ''}
        customFields={(sale.capabilities?.orderCreate ?? 0) >= INFORMATIONAL_EXTRAS_ORDER_CREATE_VERSION ? {
          entries: sale.order.meta ?? [],
          readOnly: capturedMinor(sale.order.payments) !== 0 || sale.order.payments.some(isInMotion),
          onSet: (key, value) => { const ok = sale.setMeta(key, value); setMetaRefused(!ok); return ok; },
          onDismissError: () => setMetaRefused(false),
          error: metaRefused && (sale.error === META_INVALID || sale.error === META_CHANGE_REFUSED) ? sale.error : null,
        } : undefined}
        onChangeText={(text) => sale.setNote(clampNote(text))} cartSide={cartSettings.settings.cartSide} phone={phone}
        order={sale.order} store={receiptStore} cashier={session.name || session.email} registerId={registerId}
        registerName={registerName ?? undefined} taxLabels={taxLabels}
        onVoid={voidOffered ? () => setVoidOpen(true) : undefined} />
      {/* No navigation header during a wide tender, so the notes below and both columns clear the strip here. */}
      {!phone && sale.stage.kind === 'tender' ? <View testID="tender-strip-inset" style={{ height: topInset }} /> : null}
      <EarlierSaleNote saving={sale.saving} receipt={sale.stage.kind === 'receipt'} />
      {sale.stage.kind === 'receipt' ? !phone ? <ResizableSplit testID="paid-layout" direction={cartSettings.settings.cartSide === 'left' ? 'row-reverse' : 'row'}
        start={paidReceipt} end={paidSummaryColumn} ratio={splitRatio} onRatioChange={changeSplitRatio} minStart={MIN_PANE_WIDTH} minEnd={MIN_PANE_WIDTH} />
      : paidReceipt :
        <View dataSet={{ print: 'hide' }} className="flex-1 bg-background">
          {/* The header and toast already say Offline (v2 off-1, row 93). */}
          {settingsStatus ? <View testID="till-settings-notice" className="flex-row items-start gap-2 rounded-md border border-warning bg-warning/15 p-3">
            <View className="text-foreground"><WarningIcon size={16} /></View>
            <Text className="min-w-0 flex-1 font-semibold">{settingsStatus}</Text>
          </View> : null}
          {/* v2's Panel position applies only to the split. */}
          {!phone ? <ResizableSplit testID="till-panels" direction={cartSettings.settings.cartSide === 'left' ? 'row-reverse' : 'row'}
            start={tillStart} end={tillEnd} ratio={splitRatio} onRatioChange={changeSplitRatio} minStart={MIN_PANE_WIDTH} minEnd={MIN_PANE_WIDTH} />
          : sale.stage.kind === 'tender' ? <View className="flex-1 min-h-0 bg-card">
            {/* Phone: Pay by item is TallyUI's Pick items toggle in the pane (pickList), with no bill beside it. */}
            {tenderPane}</View>
            : <>{cartOpen ? <View className="flex-1 bg-card">
              {cart}
            </View> : catalogue}
              <PhoneTabBar active={cartOpen ? 'cart' : 'products'}
                itemCount={sale.order.lineItems.reduce((count, line) => count + line.quantity, 0)}
                onSelect={(tab) => setCartOpen(tab === 'cart')} />
            </>}
          {/* The till's one toast host, floating over the top of the screen in every layout; the empty sides stay tappable.
              v2's "Device went offline" and "Connection restored" toasts show over the products only, the register-open and scan toasts
              and v2's "removed from cart", "<name> saved" and "Payment completed for order #n" in the whole cart stage; a refused scan's toast in the tender too. */}
          {(registerOpenShown || offlineShown || restoredShown || scanToastShown || removedShown || customerSavedShown || saleDoneShown || printFailedShown || drawerFailed || totalDiffersToast) && <View pointerEvents="box-none" className="absolute inset-x-0 top-2 items-center gap-2 px-2">
            {registerOpenShown && <RegisterOpenToast float={registerOpenToast.float!} />}
            {offlineShown && <OfflineToast kind={offline.kind!} onClose={offline.close} />}
            {restoredShown && <RestoredToast />}
            {scanToastShown && <ScanToast toast={scanToast.toast!} onViewStatus={() => {
              clearScanToast();
              router.push({ pathname: '/health', params: { section: 'database' } });
            }} />}
            {removedShown && <RemovedToast toast={removedToast.toast!} onUndo={removedToast.undo} onClose={removedToast.close} />}
            {customerSavedShown && <CustomerSavedToast name={customerSaved.name!} />}
            {saleDoneShown && <SaleDoneToast text={saleDone.text!} />}
            {printFailedShown && <PrintFailedToast text={failedPrint.text!} retry={{ onPress: openFailedReceipt }} close={failedPrint.close} />}
            {drawerFailed}
            {totalDiffersToast}
          </View>}
          {/* TallyUI's host-placed toast for a discard-and-pay-back (TU#1895). */}
          <PaidBackToast paidBack={sale.paidBack} />
        </View>}
      {sale.stage.kind === 'receipt' && (scanToastShown || emailSentShown || emailQueuedShown || drawerFailed || totalDiffersToast) && <View pointerEvents="box-none" dataSet={{ print: 'hide' }} className="absolute inset-x-0 top-2 items-center gap-2 px-2">
        {scanToastShown && <ScanToast toast={scanToast.toast!} />}
        {emailSentShown && <SaleDoneToast testID="email-sent-toast" text="Email sent" />}
        {emailQueuedShown && <SaleDoneToast testID="email-queued-toast" text="Receipt email queued"
          detail="It will send as soon as this device can reach your store." />}
        {drawerFailed}
        {totalDiffersToast}
      </View>}
    </ConnectorProvider>
  );
}
