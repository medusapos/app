// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { PortalHost } from '@tallyui/primitives';
import type { PosOrder } from '@tallyui/pos';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ProductsScreen from '../components/sale-screen';
import { OpenOrdersStrip } from '../components/open-orders';
import { PaidFooter } from '../components/paid-footer';
import { StripHeightContext } from '../components/store-refused';
import { DEFAULT_CART_SETTINGS, saveCartSettings } from '../lib/cart-settings';
import { draftsCollection, openOrderStore } from '../lib/order-store';
import { useOutboxContext } from '../lib/outbox-context';
import { PAID_PANE_PRINT_MARK } from '../lib/paid-print-style';
import { printerProfilesOf } from '../lib/printers';
import { downloadReceiptPdf } from '../lib/receipt-pdf';
import { useRegister } from '../lib/register-context';
import { useSession } from '../lib/session-context';
import { loadSplitRatio, saveSplitRatio } from '../lib/split-ratio';
import { fetchStoreSettings } from '../lib/store-settings';
import { useReplicatedProducts } from '../lib/use-replicated-products';
import { capabilities, storeSettings } from './pos-connector-mock';
import { openRegisterFixture } from './register-fixture';
import { sessionFixture } from './session-fixture';
import { cartLineCells, takeLeg } from './tender-pane';
import { setWindowWidth } from './window-width';
import { installTabLayout, overflowTabs } from './tab-overflow';

vi.mock('../lib/pos-connector', async (original) => (await import('./pos-connector-mock')).mockPosConnector(original));
vi.mock('../lib/receipt-pdf', async (original) => ({
  ...await original<typeof import('../lib/receipt-pdf')>(), downloadReceiptPdf: vi.fn(async () => {}),
}));
vi.mock('expo-router', () => ({ usePathname: () => '/', Redirect: () => null, router: { setParams: vi.fn() },
  Stack: { Screen: ({ options }: { options: { title: string; headerShown: boolean; headerRight: () => ReactNode } }) =>
    <header data-testid="header" data-title={options.title} data-header-shown={options.headerShown}>
      {options.headerShown && options.headerRight()}
    </header> },
}));
vi.mock('expo-localization', () => ({ getCalendars: () => [{ uses24hourClock: null }], getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('../lib/session-context', () => ({ useSession: vi.fn() }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: vi.fn(), useOutboxOrders: () => null }));
vi.mock('../lib/use-replicated-products', () => ({ useReplicatedProducts: vi.fn() }));
vi.mock('../lib/register-context', async (original) => ({
  ...await original<typeof import('../lib/register-context')>(), useRegister: vi.fn(),
}));
vi.mock('../lib/store-settings', async (original) => ({
  ...await original<typeof import('../lib/store-settings')>(), fetchStoreSettings: vi.fn(),
}));
vi.mock('../components/open-orders', async (original) => {
  const actual = await original<typeof import('../components/open-orders')>();
  return { ...actual, OpenOrdersStrip: vi.fn(actual.OpenOrdersStrip) };
});
vi.mock('../components/paid-footer', async (original) => {
  const actual = await original<typeof import('../components/paid-footer')>();
  return { ...actual, PaidFooter: vi.fn(actual.PaidFooter) };
});

let store: Awaited<ReturnType<typeof openOrderStore>>;
let baseUrl: string;
const record = vi.fn(async (_order: PosOrder) => {});
beforeEach(async () => {
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  baseUrl = `https://paid-${crypto.randomUUID()}.test`;
  const session = { baseUrl, email: 'admin@store.test', token: 'jwt',
    capabilities: { orderCreate: 4, taxRounding: { granularity: 'per_order' as const, mode: 'half_away_from_zero' as const } } };
  vi.mocked(useSession).mockReturnValue(sessionFixture(session));
  capabilities.mockResolvedValue(session.capabilities);
  storeSettings.mockResolvedValue({ currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 250000 },
    pricingContext: { region_id: 'reg_eu', currency_code: 'eur', publishable_key: 'pk_1' } });
  vi.mocked(fetchStoreSettings).mockResolvedValue({ storeName: 'Test shop', currency: 'EUR',
    location: { id: 'loc', name: 'Main', countryCode: 'dk' } });
  vi.mocked(useRegister).mockReturnValue(openRegisterFixture());
  vi.mocked(useReplicatedProducts).mockReturnValue({ products: [{ id: 'shirt', title: 'Shirt', status: 'published',
    variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE', prices: [{ amount: 19.2, currency_code: 'eur' }] }] }],
    state: 'synced', error: null, lastSyncedAt: null, stockOverlay: undefined, lastStockCheckAt: null,
    reconcileStock: vi.fn(async () => {}), pullNotice: undefined, resumePull: vi.fn(), syncNow: vi.fn(), clearAndRefresh: vi.fn(), unlisted: undefined });
  store = await openOrderStore(session.baseUrl);
  vi.mocked(useOutboxContext).mockReturnValue({ orders: store.orders, record, state: { pending: 0, sending: false },
    recent: [], savesInFlight: 0, stuckCommandIds: [], flush: vi.fn(), requeue: vi.fn(), discard: vi.fn(), markAttentionHandled: vi.fn(),
    cancelOnStore: vi.fn(), payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), correctTender: vi.fn(), checkTenderCorrection: vi.fn(), askPaymentOutcomes: vi.fn().mockResolvedValue(undefined), isStored: vi.fn(async () => true) });
});
afterEach(async () => {
  cleanup();
  document.getElementById('paid-scroll-print-style')?.remove();
  await store.close();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function mount(width = 1280, stripHeight = 0) {
  setWindowWidth(width, 800);
  await act(async () => {
    render(<StripHeightContext.Provider value={stripHeight}><ProductsScreen /><PortalHost /></StripHeightContext.Provider>);
  });
  await screen.findByTestId('product-tile-Shirt');
}
const click = (id: string) => act(async () => { fireEvent.click(screen.getByTestId(id)); });
async function payCash() {
  await click('product-tile-Shirt');
  if (screen.queryByTestId('phone-tab-cart')) await click('phone-tab-cart');
  await click('cart-checkout');
  await act(async () => { takeLeg('cash', '24.00'); });
  await screen.findByTestId('paid-footer');
}

it('uses the stored split for the paid receipt and summary', async () => {
  saveSplitRatio(localStorage, baseUrl, 0.5);
  await mount();
  await payCash();
  const start = screen.getByTestId('paid-layout-start');
  const end = screen.getByTestId('paid-layout-end');
  expect(start.style.flexGrow).toBe('0.5');
  expect(end.style.flexGrow).toBe('0.5');
  expect(within(start).getByTestId('paid-pane')).toBeTruthy();
  expect(within(end).getByTestId('paid-summary')).toBeTruthy();
});

it('puts the whole paid pane on the card surface, as its footer is', async () => {
  await mount();
  await payCash();
  const pane = screen.getByTestId('paid-pane');
  // React Native Web drops className from the DOM. Read the pane's own View.
  type Fiber = { type: unknown; memoizedProps?: { className?: string }; return: Fiber | null };
  const key = Object.keys(pane).find((name) => name.startsWith('__reactFiber$'))!;
  let fiber = (pane as unknown as Record<string, Fiber>)[key].return;
  while (fiber && typeof fiber.type !== 'string' && !fiber.memoizedProps?.className) fiber = fiber.return;
  expect(fiber?.memoizedProps?.className?.split(/\s+/)).toEqual(['flex-1', 'bg-card']);
});

it.each([['left', 'row-reverse'], ['right', 'row']] as const)('keeps the paid summary on the %s', async (cartSide, direction) => {
  saveCartSettings(localStorage, baseUrl, { ...DEFAULT_CART_SETTINGS, cartSide });
  await mount();
  await payCash();
  expect(screen.getByTestId('paid-layout').style.flexDirection).toBe(direction);
});

it('saves a paid divider step for the store and carries it into New sale', async () => {
  await mount();
  await payCash();
  fireEvent.keyDown(screen.getByTestId('paid-layout-handle'), { key: 'ArrowRight' });
  expect(loadSplitRatio(localStorage, baseUrl)).toBeCloseTo(0.65);
  await click('paid-new-sale');
  expect(screen.getByTestId('till-panels-handle').getAttribute('aria-valuenow')).toBe('65');
});

it('puts the header over the bill and both tender columns below the strip until Back', async () => {
  await mount(1280, 48);
  await click('product-tile-Shirt');
  await click('cart-checkout');
  const header = screen.getByTestId('header');
  expect(header.dataset.headerShown).toBe('false');
  const columnHeader = screen.getByTestId('tender-column-header');
  expect(within(columnHeader).getByText('Test shop · Register 1')).toBeTruthy();
  for (const id of ['user-menu', 'wide-header-register']) {
    expect(within(columnHeader).getByTestId(id)).toBe(screen.getByTestId(id));
  }
  const bill = screen.getByTestId('tender-order-summary').parentElement!;
  const slot = screen.getByTestId('tender-slot');
  expect(columnHeader.parentElement).toBe(bill);
  expect(slot.contains(columnHeader)).toBe(false);
  const inset = screen.getByTestId('tender-strip-inset');
  expect(inset.style.height).toBe('48px');
  expect(inset.compareDocumentPosition(screen.getByTestId('till-panels')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.queryByTestId('paid-column-header')).toBeNull();
  fireEvent.click(within(slot).getByRole('button', { name: 'Back' }));
  expect(header.dataset.headerShown).toBe('true');
  expect(screen.queryByTestId('tender-column-header')).toBeNull();
  expect(screen.queryByTestId('tender-strip-inset')).toBeNull();
});

it('keeps the phone tender close button in the navigation header', async () => {
  await mount(390);
  await click('product-tile-Shirt');
  await click('phone-tab-cart');
  await click('cart-checkout');
  const header = screen.getByTestId('header');
  expect(header.dataset.headerShown).toBe('true');
  expect(header.dataset.title).toMatch(/^Checkout Order /);
  expect(within(header).getByTestId('tender-close')).toBeTruthy();
  expect(screen.queryByTestId('tender-column-header')).toBeNull();
});

it('keeps the cart title, register and avatar outside the marked paid receipt', async () => {
  await mount();
  const header = screen.getByTestId('header');
  expect(header.dataset.headerShown).toBe('true');
  expect(header.dataset.title).toBe('Test shop · Register 1');
  await payCash();
  expect(header.dataset.headerShown).toBe('false');
  expect(screen.queryByTestId('tender-column-header')).toBeNull();
  const columnHeader = screen.getByTestId('paid-column-header');
  expect(within(columnHeader).getByText('Test shop · Register 1')).toBeTruthy();
  const avatar = within(columnHeader).getByTestId('user-menu');
  const controls = within(columnHeader).getByTestId('wide-header-register').parentElement!;
  type Fiber = { type: unknown; memoizedProps?: { className?: string }; return: Fiber | null };
  const key = Object.keys(controls).find((name) => name.startsWith('__reactFiber$'))!;
  let fiber = (controls as unknown as Record<string, Fiber>)[key].return;
  while (fiber && typeof fiber.type !== 'string' && !fiber.memoizedProps?.className) fiber = fiber.return;
  const classes = fiber?.memoizedProps?.className?.split(/\s+/);
  expect(classes).toContain('ml-auto');
  expect(classes).not.toContain('flex-1');
  const column = columnHeader.closest('[data-print="hide"]');
  expect(column).not.toBeNull();
  expect(screen.getByTestId('paid-summary').parentElement!.closest('[data-print="hide"]')).toBe(column);
  expect(screen.getByTestId('paid-receipt').contains(avatar)).toBe(false);
  expect(screen.getByTestId('paid-pane').dataset.print).toBe(PAID_PANE_PRINT_MARK);
  expect(document.getElementById('paid-scroll-print-style')).not.toBeNull();
  await click('paid-new-sale');
  expect(header.dataset.headerShown).toBe('true');
  expect(screen.queryByTestId('paid-column-header')).toBeNull();
  expect(document.getElementById('paid-scroll-print-style')).toBeNull();
});

it.each([[900, true], [600, false]] as const)('puts the paid header over the summary column at %i px: %s', async (width, overSummary) => {
  await mount(width);
  await payCash();
  const header = screen.getByTestId('header');
  expect(header.dataset.headerShown).toBe(String(!overSummary));
  if (overSummary) {
    expect(within(screen.getByTestId('paid-column-header')).getByTestId('user-menu')).toBeTruthy();
    expect(within(screen.getByTestId('paid-column-header')).getByTestId('wide-header-register')).toBeTruthy();
  } else {
    expect(screen.queryByTestId('paid-column-header')).toBeNull();
    expect(within(header).getByTestId('user-menu')).toBeTruthy();
  }
});

it('keeps the paid headline and pickers outside paid-scroll and the receipt inside it', async () => {
  await mount();
  await payCash();
  const pane = within(screen.getByTestId('paid-pane'));
  const scroll = pane.getByTestId('paid-scroll');
  for (const id of ['paid-change-due', 'receipt-template-select', 'receipt-printer-select']) {
    expect(scroll.contains(pane.getByTestId(id))).toBe(false);
  }
  expect(scroll.contains(pane.getByTestId('paid-receipt'))).toBe(true);
});

it("keeps the cashier's cart columns in the paid summary", async () => {
  saveCartSettings(localStorage, baseUrl, { ...DEFAULT_CART_SETTINGS,
    columns: { ...DEFAULT_CART_SETTINGS.columns, price: { show: false }, subtotal: { show: true } } });
  await mount();
  await payCash();
  const heads = within(screen.getByTestId('paid-summary')).getAllByRole('columnheader').map((head) => head.textContent);
  expect(heads).toContain('Subtotal');
  expect(heads).not.toContain('Price');
});

it.each(['paid-summary', 'open-orders-list'])('places one Top strip between the paid column header and %s', async (content) => {
  saveCartSettings(localStorage, baseUrl, { ...DEFAULT_CART_SETTINGS, openOrders: 'top' });
  if (content === 'open-orders-list') {
    installTabLayout();
    overflowTabs();
  }
  await mount();
  await payCash();
  if (content === 'open-orders-list') await click('open-orders-count');
  const header = screen.getByTestId('paid-column-header');
  const strip = screen.getByTestId('open-sale-tabs');
  expect(header.compareDocumentPosition(strip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(strip.compareDocumentPosition(screen.getByTestId(content)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it('shows a screen-only note between the pickers and preview for a thermal template with the print dialog', async () => {
  await mount();
  await payCash();
  const pane = within(screen.getByTestId('paid-pane'));
  expect(pane.queryByTestId('receipt-printer-mismatch')).toBeNull();
  await click('receipt-template-select');
  await click('receipt-template-option-thermal-80mm');
  const note = pane.getByTestId('receipt-printer-mismatch');
  expect(note.textContent).toBe('This thermal template will print its on-screen preview through the print dialog. To print it as designed, choose a receipt printer (add one in Settings > Printing) or an HTML template.');
  for (const id of ['receipt-template-select', 'receipt-printer-select']) {
    expect(pane.getByTestId(id).compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  }
  expect(note.compareDocumentPosition(pane.getByTestId('receipt-thermal-frame')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(pane.getByTestId('paid-scroll').contains(note)).toBe(false);
  expect(note.closest('[data-print="hide"]')).not.toBeNull();
  await click('receipt-template-select');
  await click('receipt-template-option-standard');
  expect(pane.queryByTestId('receipt-printer-mismatch')).toBeNull();
  await click('receipt-template-select');
  await click('receipt-template-option-gift');
  expect(pane.queryByTestId('receipt-printer-mismatch')).toBeNull();
});

it('hides the thermal template note when a saved network printer is chosen', async () => {
  await printerProfilesOf(store.orders)!.insert({ id: 'counter', name: 'Counter', connectionType: 'network',
    vendor: 'epson', address: '10.0.0.5', port: 9100, language: 'esc-pos', autoOpenDrawer: false });
  await mount();
  await payCash();
  await click('receipt-template-select');
  await click('receipt-template-option-thermal-80mm');
  await click('receipt-printer-select');
  await click('receipt-printer-option-system');
  expect(screen.getByTestId('receipt-printer-mismatch')).toBeTruthy();
  await click('receipt-printer-select');
  await click('receipt-printer-option-counter');
  expect(screen.queryByTestId('receipt-printer-mismatch')).toBeNull();
});

it('keeps the paid column header above the open orders list', async () => {
  installTabLayout();
  overflowTabs();
  await mount();
  await payCash();
  await click('open-orders-count');
  const header = screen.getByTestId('paid-column-header');
  expect(header.compareDocumentPosition(screen.getByTestId('open-orders-list')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it('keeps the Standard receipt on light paper in the four dark themes', async () => {
  await mount();
  await payCash();
  expect(screen.getByTestId('paid-receipt').getAttribute('data-receipt-paper')).toBe('light');

  const css = readFileSync(resolve(__dirname, '../global.css'), 'utf8');
  const tokens = readFileSync(resolve(__dirname, '../node_modules/@tallyui/theme/src/tokens.css'), 'utf8');
  const light = tokens.match(/@variant light\s*\{([^}]*)\}/)![1];
  const paper = ":is(.dark, .ocean, .sunset, .monochrome) [data-receipt-paper='light']";
  const rules = css.replace(/\/\*[\s\S]*?\*\//g, '').split('}').filter(rule => rule.includes('data-receipt-paper'));
  expect(rules).toHaveLength(1);
  const [selector, declarations] = rules[0].split('{');
  expect(selector.trim().replace(/\s+/g, ' ')).toBe(`${paper}, ${paper} *`);
  for (const name of ['card', 'card-foreground', 'foreground', 'muted-foreground', 'border', 'primary', 'primary-foreground', 'destructive']) {
    const token = light.match(new RegExp(`--color-${name}:[^;]+;`))![0];
    expect(declarations).toContain(token);
  }
});

it('downloads the same receipt column and file name before and after picking a zoom', async () => {
  await mount();
  await payCash();
  const receipt = screen.getByTestId('paid-receipt');
  const column = receipt.lastElementChild;
  expect(column).not.toBeNull();
  expect(receipt.contains(within(screen.getByTestId('paid-pane')).getByTestId('receipt-zoom-control'))).toBe(false);
  await click('paid-download-pdf');
  await click('receipt-zoom-in');
  expect(screen.getByTestId('receipt-zoom-percent').textContent).toBe('110%');
  await click('paid-download-pdf');
  const calls = vi.mocked(downloadReceiptPdf).mock.calls;
  expect(calls).toHaveLength(2);
  for (const [source, fileName] of calls) {
    expect('element' in source && source.element).toBe(column);
    expect(fileName).toMatch(/^receipt.*\.pdf$/);
    expect(fileName).toBe(calls[0][1]);
  }
});

it.each([['user-menu', 'cashier-sheet'], ['register-bar-open-panel', 'register-panel']])('opens %s from the paid header', async (entry, sheet) => {
  await mount();
  await payCash();
  await click(entry);
  if (entry === 'register-bar-open-panel') await click('cashier-sheet-drawer');
  expect(await screen.findByTestId(sheet)).toBeTruthy();
});

it('starts an empty cart from the strip under the summary using the footer handler', async () => {
  await mount();
  await payCash();
  const summary = screen.getByTestId('paid-summary');
  const strip = screen.getByTestId('open-sale-tabs');
  expect(summary.parentElement!.closest('[data-print="hide"]')?.contains(strip)).toBe(true);
  expect(summary.compareDocumentPosition(strip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(vi.mocked(OpenOrdersStrip).mock.lastCall![0].onNew).toBe(vi.mocked(PaidFooter).mock.lastCall![0].newSale);
  await click('new-sale-tab');
  expect(screen.queryByTestId('paid-footer')).toBeNull();
  expect(screen.getByTestId('cart-empty')).toBeTruthy();
  expect(record).toHaveBeenCalledOnce();
  expect(await draftsCollection(store.orders)!.find().exec()).toHaveLength(0);
});

it('opens a parked cart from its tab on the paid screen', async () => {
  await mount();
  await click('product-tile-Shirt');
  await click('product-tile-Shirt');
  await click('new-sale-tab');
  const [draft] = await draftsCollection(store.orders)!.find().exec();
  await payCash();
  await click(`open-sale-tab-${draft.id}`);
  expect(screen.queryByTestId('paid-footer')).toBeNull();
  expect(cartLineCells('Shirt')[0]).toBe('2');
});

it('keeps the phone header, footer actions and close without a summary or strip', async () => {
  await mount(390);
  await payCash();
  expect(screen.getByTestId('header').dataset.headerShown).toBe('true');
  for (const id of ['paid-layout', 'paid-layout-handle', 'paid-summary', 'open-sale-tabs']) expect(screen.queryByTestId(id)).toBeNull();
  const footer = within(screen.getByTestId('paid-footer'));
  for (const name of ['Print receipt', 'New sale']) expect(footer.getByRole('button', { name })).toBeTruthy();
  expect(within(screen.getByTestId('paid-pane')).getByTestId('paid-close')).toBeTruthy();
});
