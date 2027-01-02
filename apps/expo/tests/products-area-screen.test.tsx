// @vitest-environment jsdom
// @ts-expect-error no @types/react-dom in this Expo/React Native app
import { createPortal } from 'react-dom';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { useState, type ReactNode } from 'react';
import { BackHandler, Platform } from 'react-native';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMedusaAdminUserConnector, medusaProductTraits } from '@tallyui/connector-medusa';
import { MoneyFormatProvider, StoreSettingsError, type ProductEdit, type ProductTraits, type StoreSettings as PricingSettings, type SyncContext, type VariantSummary } from '@tallyui/core';
import { DEFAULT_CATALOGUE_TABLE_COLUMNS, DEFAULT_TILE_FIELDS, ScanHubProvider, useScanHub, useStoreSettings } from '@tallyui/pos';
import { PortalHost } from '@tallyui/primitives';
import type { Session } from '../lib/session';
import { clearAreaState } from '../lib/area-state';
import { publishCatalogue, useCatalogueSnapshot, withdrawCatalogue, type CatalogueSnapshot } from '../lib/catalogue-snapshot';
import { formatRecordAge } from '../lib/format-date';
import {
  PRODUCTS_NONE_WITH_OPTIONS,
  PRODUCTS_ADMIN_NOTE, productsAdminNote, PRODUCTS_EDIT_DENIED, PRODUCTS_EMPTY, PRODUCTS_LOADING, PRODUCTS_LOAD_FAILED, PRODUCTS_NONE_MATCH,
  PRODUCTS_TAGS_NONE, PRODUCTS_TAGS_SEARCH,
} from '../lib/products-area';
import { fetchStoreSettings, loadSettingsChoice, saveCachedPricing, saveCachedSettings, type StoreSettings } from '../lib/store-settings';
import { playScanTone } from '../lib/scan-beep';
import { DEFAULT_SCANNER_SETTINGS, saveScannerSettings } from '../lib/scanner-settings';
import { useProductSettings } from '../lib/product-settings';
import { useNetworkOnline } from '../lib/use-network-online';
import { useReplicatedProducts } from '../lib/use-replicated-products';
import { capabilities, storeSettings } from './pos-connector-mock';
import ProductsAreaScreen from '../components/products-screen';
import { SCAN_TOAST_MS } from '../components/scan-toast';
import { AppFrame, useFrameAccountPublisher } from '../components/app-frame';
import { setWindowWidth } from './window-width';

vi.mock('../lib/use-network-online', () => ({ useNetworkOnline: vi.fn(() => true) }));

const { sessionState } = vi.hoisted(() => ({ sessionState: {
  session: null as Session | null, signOut: () => {}, reportUnauthorized: () => {}, reportNoPosAccess: () => {},
  mergeCapabilities: () => {},
} }));
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en' }] }));
vi.mock('expo-router', () => ({
  Redirect: ({ href }: { href: string }) => <span>redirect:{href}</span>,
  router: { replace: vi.fn(), push: vi.fn(), dismissTo: vi.fn(), setParams: vi.fn() }, usePathname: () => '/products',
  useLocalSearchParams: () => ({}),
  Stack: { Screen: ({ options }: { options: { title?: string; headerShown?: boolean; headerLeft?: () => ReactNode; headerRight?: () => ReactNode } }) =>
    <><div data-testid="header-left" data-header-shown={String(options.headerShown)} data-title={options.title}>
      {options.headerLeft?.()}</div>
      {/* The stack draws headerRight only when the header shows, outside the screen's main landmark. */}
      {createPortal(<div data-testid="header-right">{options.headerShown && options.headerRight?.()}</div>, document.body)}</> },
}));

function AccountPublisher({ open }: { open: () => void }) {
  useFrameAccountPublisher({ displayName: 'Dana Cole', initials: 'DC', open });
  return null;
}
vi.mock('../lib/session-context', () => ({ useSession: () => sessionState }));
// The area's own catalogue read goes through the Sale's gate: its connector, store settings and replication, driven per test.
vi.mock('../lib/pos-connector', async (importOriginal) => (await import('./pos-connector-mock')).mockPosConnector(importOriginal));
vi.mock('../lib/use-replicated-products', () => ({ useReplicatedProducts: vi.fn() }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: () => ({ savesInFlight: 0 }) }));
vi.mock('../lib/scan-beep', () => ({ playScanTone: vi.fn(), vibrateScanFailure: vi.fn() }));
vi.mock('@tallyui/pos', async (importOriginal) => ({
  ...await importOriginal<typeof import('@tallyui/pos')>(), useStoreSettings: vi.fn(),
}));
// The price and count cells open a keypad on the web and are inputs on a native till: both ways are driven here.
const cells = vi.hoisted(() => ({ keypad: true, open: false }));
vi.mock('@tallyui/components', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tallyui/components')>();
  return { ...actual, get KEYPAD_CELLS() { return cells.keypad && actual.KEYPAD_CELLS; } };
});
vi.mock('../lib/store-settings', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/store-settings')>(), fetchStoreSettings: vi.fn(),
}));

type Doc = { id: string; title: string; variants: VariantSummary[]; categories?: { id: string; name: string }[];
  tags?: { id: string; value: string }[] };
const traits = {
  getName: (doc: Doc) => doc.title,
  getVariantCount: (doc: Doc) => doc.variants.length,
  getVariants: (doc: Doc) => doc.variants,
  getCategories: (doc: Doc) => doc.categories ?? [],
  getCategoryNames: (doc: Doc) => (doc.categories ?? []).map((category) => category.name),
  getImageUrl: () => undefined,
} as unknown as ProductTraits;
const eur = (amount: number) => [{ amount, currency: 'EUR', kind: 'base' as const }];
const products: Doc[] = [
  { id: 'p1', title: 'E2E product 1', variants: [
    { id: 'v1', title: 'Default', sku: 'E2E-1', prices: eur(1000), stock: { status: 'in_stock', quantity: 5 } }] },
  { id: 'p4', title: 'E2E product 4', variants: [
    { id: 'v4a', title: 'A', sku: 'E2E-4', prices: eur(2000), stock: { status: 'in_stock', quantity: 2 } },
    { id: 'v4b', title: 'B', sku: 'E2E-4B', prices: eur(2500), stock: { status: 'backorder' } }] },
];
// The same catalogue as Medusa documents, as the area's own read replicates them (the Medusa connector's traits).
const medusaProducts = [
  { id: 'p1', title: 'E2E product 1', status: 'published', variants: [
    { id: 'v1', title: 'Default', sku: 'E2E-1', prices: [{ amount: 10, currency_code: 'eur' }] }] },
];
const session: Session = { baseUrl: 'https://store.test', email: 'admin@store.test', token: 't' };
const sale = (over: Partial<CatalogueSnapshot> = {}): CatalogueSnapshot =>
  ({ owner: 'sale', baseUrl: session.baseUrl, products, traits, currency: 'EUR', status: 'ready', ...over });
// The Category pill's menu renders in a portal.
const mount = () => render(<><ProductsAreaScreen /><PortalHost /></>);
const press = (testID: string) => fireEvent.click(screen.getByTestId(testID));
// react-native-web drops Tailwind classes from the DOM, so read the className props of the node's React ancestors.
type Fiber = { memoizedProps?: { className?: unknown } | null; return: Fiber | null };
const classes = (node: Element) => {
  const key = Object.keys(node).find((name) => name.startsWith('__reactFiber$'))!;
  const found: string[] = [];
  for (let fiber: Fiber | null = (node as unknown as Record<string, Fiber>)[key]; fiber; fiber = fiber.return) {
    const className = fiber.memoizedProps?.className;
    if (typeof className === 'string') found.push(className);
  }
  return found.join(' | ');
};
// The node's own classes only: the first entry that is not the css-… class react-native-web puts in the DOM.
const ownClasses = (node: Element) => classes(node).split(' | ').find((entry) => !entry.startsWith('css-')) ?? '';
/** A price or count cell with what it shows as `value`, which a keypad's button lacks. */
const findCell = async (testID: string) => {
  const cell = await screen.findByTestId(testID);
  if (cells.keypad) Object.defineProperty(cell, 'value', { configurable: true, get: () => cell.textContent });
  return cell as HTMLInputElement;
};
const enterCell = async (cell: HTMLElement) => {
  await act(async () => { if (cells.keypad) fireEvent.click(cell); else fireEvent.focus(cell); });
  cells.open = true;
};
const leaveCell = async (cell: HTMLElement) => {
  await act(async () => { if (cells.keypad) press(`${cell.dataset.testid}-done`); else fireEvent.blur(cell); });
  cells.open = false;
};
/** One key of a keyboard at a cashier's pace, 200 ms after the last one: a quick burst reads as a scan. */
let keyAt = 0;
const pressKey = (key: string) => {
  vi.setSystemTime(keyAt = Math.max(keyAt, Date.now()) + 200);
  fireEvent.keyDown(document, { key });
  vi.useRealTimers();
};
/** Replaces the cell's text. A keypad that a commit has closed is opened again, as the cashier must. */
const typeInCell = async (cell: HTMLElement, text: string) => {
  if (!cells.keypad) return void fireEvent.change(cell, { target: { value: text } });
  const id = cell.dataset.testid;
  if (!cells.open) await enterCell(cell);
  for (const _ of screen.getByTestId(`${id}-value`).textContent!) press(`${id}-keypad-key-backspace`);
  for (const key of text) {
    const button = `${id}-keypad-key-${key === '.' ? 'decimal' : key}`;
    if (screen.queryByTestId(button)) press(button); else pressKey(key);
  }
};
const escapeCell = (cell: HTMLElement) => act(async () => {
  if (cells.keypad) pressKey('Escape'); else fireEvent.keyDown(cell, { key: 'Escape' });
  cells.open = false;
});
/** Takes the connection away or gives it back, as the device's network or as a catalogue out of reach. */
const connect = (online: boolean, catalogue: CatalogueSnapshot, source = 'network') => act(async () => {
  vi.mocked(useNetworkOnline).mockReturnValue(online || source !== 'network');
  publishCatalogue({ ...catalogue, pullState: online || source === 'network' ? 'synced' : 'offline' });
});
const order = () => screen.getAllByTestId(/^product-row-/).map((row) => row.getAttribute('data-testid'));
const inStock = () => screen.getByTestId('filter-chip-group-stock');
const pickStock = (status: 'in_stock' | 'out_of_stock' | 'backorder') => {
  press('filter-chip-group-stock');
  press(`filter-chip-group-stock-${status}`);
};
const expectStock = (label: string | null) => {
  expect(inStock().textContent).toBe(label ?? 'In Stock');
  expect(!!screen.queryByTestId('filter-chip-group-stock-remove')).toBe(label !== null);
};
// Ticks a category in the Category chip's list, then closes the list with the chip.
const pickCategory = (id: string) => {
  press('products-categories');
  press(`products-category-${id}`);
  press('products-categories');
};
const mountRead = async () => {
  let view!: ReturnType<typeof render>;
  await act(async () => { view = mount(); });
  return view;
};

type Replicated = ReturnType<typeof useReplicatedProducts>;
const replicated = (over: Partial<Replicated>) => ({ products: [], state: 'syncing', error: null, stockOverlay: undefined,
  ...over }) as Replicated;
const settings: StoreSettings = { storeName: 'Test shop', currency: 'EUR', location: { id: 'loc', name: 'Main', countryCode: 'dk' } };
const pricing: PricingSettings = {
  currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 250000 },
  pricingContext: { region_id: 'reg_eu', currency_code: 'eur', publishable_key: 'pk_1' },
};

// The tests that press p4's toggle expecting sub-rows run on Expanded rows: storage holding the Sale's Variations
// choice 'popover' for the store (a new device is on Open in place, as the Variations choice tests show).
const EXPANDED_ROWS = ['medusapos.product-settings.https://store.test', JSON.stringify({ variations: 'popover' })] as const;
const stubExpandedRows = () => {
  const data = new Map<string, string>([EXPANDED_ROWS]);
  vi.stubGlobal('localStorage', { getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); }, removeItem: (key: string) => { data.delete(key); } });
};

beforeEach(() => {
  Object.assign(cells, { keypad: true, open: false });
  vi.mocked(useNetworkOnline).mockReturnValue(true);
  stubExpandedRows();
  capabilities.mockResolvedValue(undefined);
  vi.mocked(fetchStoreSettings).mockResolvedValue(settings);
  vi.mocked(useStoreSettings).mockReturnValue({ state: 'ready', settings: pricing, refresh: () => {} });
  vi.mocked(useReplicatedProducts).mockReset();
  vi.mocked(useReplicatedProducts).mockReturnValue(replicated({}));
  setWindowWidth(1024, 768);
});

afterEach(() => {
  cleanup();
  act(() => { withdrawCatalogue('sale'); withdrawCatalogue('products'); });
  sessionState.session = null;
  vi.unstubAllGlobals();
});

describe('ProductsAreaScreen', () => {
  describe('price tax tooltips', () => {
    const columnsKey = 'medusapos.products-area-columns.https://store.test';
    const priceCell = (id: string, price: string) =>
      within(screen.getByTestId(`product-row-${id}`)).getByText(price).closest('[role="cell"]')!;
    const trigger = (id: string, price: string) => priceCell(id, price).querySelector<HTMLElement>('[tabindex="0"]');

    beforeEach(() => {
      sessionState.session = session;
      localStorage.setItem(columnsKey, JSON.stringify({ regularPrice: false, salePrice: false }));
    });

    it('shows tax on focus and keeps the single-variant price visible', () => {
      publishCatalogue(sale({ pricing }));
      mount();
      const price = trigger('v1', '€10.00')!;
      act(() => price.focus());
      expect(screen.getByRole('tooltip').textContent).toBe('excl. €2.50 tax');
      expect(price.textContent).toBe('€10.00');
      fireEvent.click(price);
      expect(screen.queryByTestId('product-edit-sheet')).toBeNull();
    });

    it('puts a trigger on each expanded variant and leaves the product range alone', () => {
      publishCatalogue(sale({ pricing }));
      mount();
      press('product-variations-p4');
      expect(trigger('p4', '€20.00 – €25.00')).toBeNull();
      expect(trigger('v4a', '€20.00')).toBeTruthy();
      expect(trigger('v4b', '€25.00')).toBeTruthy();
    });

    it('has no price triggers without snapshot pricing, even with cached pricing', () => {
      saveCachedPricing(localStorage, session.baseUrl, pricing);
      publishCatalogue(sale());
      mount();
      press('product-variations-p4');
      expect(trigger('v1', '€10.00')).toBeNull();
      expect(trigger('p4', '€20.00 – €25.00')).toBeNull();
      expect(trigger('v4a', '€20.00')).toBeNull();
      expect(trigger('v4b', '€25.00')).toBeNull();
    });

    it('updates the focused price when the read-only owner publishes new pricing', async () => {
      vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: medusaProducts, state: 'synced' }));
      const view = await mountRead();
      const { result } = renderHook(useCatalogueSnapshot);
      expect(result.current).toMatchObject({ owner: 'products', pricing });
      act(() => trigger('v1', '€10.00')!.focus());
      expect(screen.getByRole('tooltip').textContent).toBe('excl. €2.50 tax');
      const changed = { ...pricing, taxRatesPpm: { default: 100000 } };
      vi.mocked(useStoreSettings).mockReturnValue({ state: 'ready', settings: changed, refresh: () => {} });
      view.rerender(<><ProductsAreaScreen /><PortalHost /></>);
      expect(result.current?.pricing).toEqual(changed);
      expect(screen.getByRole('tooltip').textContent).toBe('excl. €1.00 tax');
    });
  });

  describe('date columns', () => {
    const newer = '2021-06-02T12:05:00Z';
    const older = '2021-06-02T13:04:00+01:00';
    const modified = '2022-10-10T12:00:00Z';

    beforeEach(() => {
      localStorage.setItem('medusapos.products-area-columns.https://store.test', JSON.stringify({ dateCreated: true, dateModified: true }));
      sessionState.session = session;
      publishCatalogue(sale({ products: [
        { id: 'plain', title: 'Blank', variants: [{ ...products[0].variants[0], id: 'blank' }] },
        { ...products[0], created_at: newer, updated_at: modified },
        { ...products[1], created_at: older, updated_at: '2021-09-10T12:00:00Z' },
      ] }));
      mount();
    });

    it('D4 shows record ages and leaves missing dates blank', () => {
      expect(screen.getByTestId('product-created-v1').textContent).toBe(formatRecordAge(newer));
      expect(screen.getByTestId('product-modified-v1').textContent).toBe(formatRecordAge(modified));
      expect(screen.getByTestId('product-created-blank').textContent).toBe('');
      expect(screen.getByTestId('product-modified-blank').textContent).toBe('');
    });

    it('D5 sorts Date Created by instant, oldest then newest first, with blank dates last both ways', () => {
      press('product-table-sort-dateCreated');
      expect(order()).toEqual(['product-row-p4', 'product-row-v1', 'product-row-blank']);
      press('product-table-sort-dateCreated');
      expect(order()).toEqual(['product-row-v1', 'product-row-p4', 'product-row-blank']);
    });

    it('D6 has no Date Modified sort button and a header press leaves the order alone', () => {
      const header = screen.getByRole('columnheader', { name: 'Date Modified' });
      expect(within(header).queryByRole('button')).toBeNull();
      const before = order();
      fireEvent.click(header);
      expect(order()).toEqual(before);
    });
  });

  it('refreshes a recent Date Modified every minute', () => {
    vi.useFakeTimers();
    try {
      localStorage.setItem('medusapos.products-area-columns.https://store.test', JSON.stringify({ dateModified: true }));
      sessionState.session = session;
      const updated_at = new Date(Date.now() - 59_000).toISOString();
      publishCatalogue(sale({ products: [{ ...products[0], updated_at }] }));
      mount();
      expect(screen.getByTestId('product-modified-v1').textContent).toBe('less than a minute ago');
      act(() => { vi.advanceTimersByTime(60_000); });
      expect(screen.getByTestId('product-modified-v1').textContent).toBe('1 minute ago');
    } finally {
      vi.useRealTimers();
    }
  });

  it('saves the chosen SKU sort for this store', () => {
    localStorage.setItem('medusapos.products-area-columns.https://store.test', JSON.stringify({ sku: true }));
    sessionState.session = session;
    publishCatalogue(sale());
    mount();
    fireEvent.click(screen.getByTestId('product-table-sort-sku'));
    expect(JSON.parse(localStorage.getItem('medusapos.products-sort.https://store.test')!)).toEqual({ field: 'sku', dir: 'asc' });
  });

  it('opens with the stored descending SKU sort', () => {
    localStorage.setItem('medusapos.products-area-columns.https://store.test', JSON.stringify({ sku: true }));
    localStorage.setItem('medusapos.products-sort.https://store.test', JSON.stringify({ field: 'sku', dir: 'desc' }));
    sessionState.session = session;
    publishCatalogue(sale());
    mount();
    expect(screen.getByTestId('product-table-sort-sku-desc')).toBeTruthy();
  });

  it('opens on Product, A to Z when the stored sort is null', () => {
    localStorage.setItem('medusapos.products-sort.https://store.test', 'null');
    sessionState.session = session;
    publishCatalogue(sale());
    mount();
    expect(screen.getByTestId('product-table-sort-name-asc')).toBeTruthy();
  });

  it('opens on Product, A to Z when the stored sort names a column that cannot sort', () => {
    localStorage.setItem('medusapos.products-sort.https://store.test', JSON.stringify({ field: 'tags', dir: 'desc' }));
    sessionState.session = session;
    publishCatalogue(sale());
    mount();
    expect(screen.getByTestId('product-table-sort-name-asc')).toBeTruthy();
  });

  it('N1 sorts Stock ascending by number: 200 before 1,000', () => {
    sessionState.session = session;
    publishCatalogue(sale({ products: [
      { ...products[0], variants: [{ ...products[0].variants[0], stock: { status: 'in_stock', quantity: 1000 } }] },
      { ...products[1], variants: [{ ...products[1].variants[0], stock: { status: 'in_stock', quantity: 200 } }] },
    ] }));
    mount();
    press('product-table-sort-stock');
    expect(screen.getByTestId('product-table-sort-stock-asc')).toBeTruthy();
    expect(order()).toEqual(['product-row-v4a', 'product-row-v1']);
  });

  it('N2 sorts Price descending by number on the second press: 1,000.00 before 200.00', () => {
    sessionState.session = session;
    publishCatalogue(sale({ products: [
      { ...products[0], variants: [{ ...products[0].variants[0], prices: eur(20000) }] },
      { ...products[1], variants: [{ ...products[1].variants[0], prices: eur(100000) }] },
    ] }));
    mount();
    press('product-table-sort-price');
    press('product-table-sort-price');
    expect(order()).toEqual(['product-row-v4a', 'product-row-v1']);
  });

  it('saves Price ascending again on the third press and sorts descending on the fourth', () => {
    sessionState.session = session;
    publishCatalogue(sale({ products: [
      { ...products[0], variants: [{ ...products[0].variants[0], prices: eur(100000) }] },
      { ...products[1], variants: [{ ...products[1].variants[0], prices: eur(20000) }] },
    ] }));
    mount();
    press('product-table-sort-price');
    press('product-table-sort-price');
    press('product-table-sort-price');
    expect(screen.getByTestId('product-table-sort-price-asc')).toBeTruthy();
    expect(order()).toEqual(['product-row-v4a', 'product-row-v1']);
    expect(JSON.parse(localStorage.getItem('medusapos.products-sort.https://store.test')!)).toEqual({ field: 'price', dir: 'asc' });
    press('product-table-sort-price');
    expect(screen.getByTestId('product-table-sort-price-desc')).toBeTruthy();
    expect(order()).toEqual(['product-row-v1', 'product-row-v4a']);
  });

  it('N3 sorts a product by its lowest price and keeps its variants directly below it', () => {
    sessionState.session = session;
    publishCatalogue(sale({ products: [
      { ...products[0], variants: [{ ...products[0].variants[0], prices: eur(2100) }] },
      { ...products[1], variants: [products[1].variants[1], products[1].variants[0]] },
    ] }));
    mount();
    press('product-variations-p4');
    press('product-table-sort-price');
    expect(order()).toEqual(['product-row-p4', 'product-row-v4b', 'product-row-v4a', 'product-row-v1']);
  });

  it('shows the Offline mark before the search while offline', () => {
    vi.mocked(useNetworkOnline).mockReturnValue(false);
    sessionState.session = session;
    publishCatalogue(sale());
    mount();
    const mark = screen.getByTestId('products-offline');
    expect(mark.textContent).toBe('Offline');
    expect(mark.compareDocumentPosition(screen.getByTestId('products-search')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('hides the Offline mark while online', () => {
    sessionState.session = session;
    publishCatalogue(sale());
    mount();
    expect(screen.queryByTestId('products-offline')).toBeNull();
  });

  it('redirects to /login with no session', () => {
    mount();
    expect(screen.getByText('redirect:/login')).toBeTruthy();
  });

  it('lists each variant of the published catalogue with name, SKU, price and stock, under the admin note', () => {
    localStorage.setItem('medusapos.products-area-columns.https://store.test', JSON.stringify({ sku: true, regularPrice: false, salePrice: false }));
    sessionState.session = session;
    publishCatalogue(sale());
    mount();
    expect(screen.getByTestId('products-admin-note').textContent).toBe(PRODUCTS_ADMIN_NOTE);
    expect(screen.getByTestId('products-table')).toBeTruthy();
    const cells = (id: string) => within(screen.getByTestId(`product-row-${id}`)).getAllByText(/./).map((node) => node.textContent);
    expect(cells('v1')).toEqual(['E2E product 1', 'E2E-1', '5', 'In stock', '€10.00']);
    press('product-variations-p4');
    expect(cells('v4a')).toEqual(['A', 'E2E-4', '2', 'In stock', '€20.00']);
    expect(cells('v4b')).toEqual(['B', 'E2E-4B', 'On backorder', 'On backorder', '€25.00']);
  });

  it('filters to a SKU, and says when nothing matches', () => {
    sessionState.session = session;
    publishCatalogue(sale());
    mount();
    fireEvent.change(screen.getByTestId('products-search'), { target: { value: 'E2E-4B' } });
    expect(Array.from(document.querySelectorAll('[data-testid^="product-row-"]')).map((row) => row.getAttribute('data-testid')))
      .toEqual(['product-row-p4', 'product-row-v4b']);
    fireEvent.change(screen.getByTestId('products-search'), { target: { value: 'hat' } });
    expect(document.querySelector('[data-testid^="product-row-"]')).toBeNull();
    expect(screen.getByText(PRODUCTS_NONE_MATCH(2, ['“hat”']))).toBeTruthy();
  });

  it.each([[1, "The only product doesn't match “hat”, In Stock"], [2, 'None of the 2 products match “hat”, In Stock'],
    [12345, 'None of the 12,345 products match “hat”, In Stock']])('words an empty list of %i products', (total, sentence) => {
    expect(PRODUCTS_NONE_MATCH(total, ['“hat”', 'In Stock'])).toBe(sentence);
  });

  it('Clear filters empties the search and turns In stock and On sale off', () => {
    sessionState.session = session;
    publishCatalogue(sale());
    mount();
    const search = screen.getByTestId('products-search') as HTMLInputElement;
    fireEvent.change(search, { target: { value: 'hat' } });
    pickStock('in_stock');
    press('filter-chip-onSale');
    expect(screen.getByTestId('products-no-match').textContent).toContain('In Stock, On Sale');
    expect(screen.getByTestId('products-no-match').textContent).toBe(PRODUCTS_NONE_MATCH(2, ['“hat”', 'In Stock', 'On Sale']));
    press('products-clear-filters');
    expect(search.value).toBe('');
    expectStock(null);
    expect(screen.getByTestId('filter-chip-onSale').getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByTestId('products-no-match')).toBeNull();
    expect(rowIds()).toEqual(['p4', 'v1']);
  });

  it('says the catalogue is empty, not that nothing matches, for an empty catalogue with no search', () => {
    sessionState.session = session;
    publishCatalogue(sale({ products: [] }));
    mount();
    expect(screen.getByText(PRODUCTS_EMPTY)).toBeTruthy();
    expect(screen.getByTestId('products-empty-description').textContent).toBe('Products you add to the store will appear here.');
    expect(screen.queryByTestId('products-clear-filters')).toBeNull();
    expect(screen.queryByText(/No products match/)).toBeNull();
  });

  it("says the store's products are in another sales channel, and not for a search or an unfinished pull", () => {
    sessionState.session = session;
    const empty = { products: [], pullState: 'synced' as const, unlisted: { count: 12, stale: false } };
    publishCatalogue(sale(empty));
    mount();
    expect(screen.getByText('No products in this sales channel')).toBeTruthy();
    expect(screen.getByTestId('products-empty-description').textContent)
      .toBe("12 products in the store aren't in this till's sales channel. Add them to the channel in Medusa Admin.");
    act(() => publishCatalogue(sale({ ...empty, pullState: 'offline' })));
    expect(screen.getByText(PRODUCTS_EMPTY)).toBeTruthy();
    act(() => publishCatalogue(sale(empty)));
    fireEvent.change(screen.getByTestId('products-search'), { target: { value: 'hat' } });
    expect(screen.getByTestId('products-no-match')).toBeTruthy();
    expect(screen.queryByText('No products in this sales channel')).toBeNull();
  });

  it('names the channel from its own read once the count arrives, while no Sale holds a catalogue', async () => {
    sessionState.session = session;
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ state: 'synced' }));
    const view = await mountRead();
    expect(screen.getByText(PRODUCTS_EMPTY)).toBeTruthy();
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ state: 'synced', unlisted: { count: 1, stale: false } }));
    act(() => view.rerender(<><ProductsAreaScreen /><PortalHost /></>));
    expect(screen.getByTestId('products-empty-description').textContent)
      .toBe("1 product in the store isn't in this till's sales channel. Add it to the channel in Medusa Admin.");
  });

  it('shows loading rows for an unmatched search until sync ends or a match arrives', () => {
    sessionState.session = session;
    const partial = sale({ products: [products[1]], syncing: true });
    publishCatalogue(partial);
    mount();
    press('product-table-sort-name');
    fireEvent.change(screen.getByTestId('products-search'), { target: { value: 'E2E-1' } });
    const loading = within(screen.getByTestId('products-syncing-rows'));
    expect(loading.getByRole('progressbar', { name: PRODUCTS_LOADING })).toBeTruthy();
    expect(loading.getByTestId('product-table-sort-name-desc')).toBeTruthy();
    expect(loading.getAllByTestId('product-table-skeleton-row').length).toBeGreaterThan(0);
    expect(screen.queryByTestId('products-loading')).toBeNull();
    expect(screen.queryByTestId('products-no-match')).toBeNull();
    expect(screen.queryByTestId('products-clear-filters')).toBeNull();
    act(() => publishCatalogue({ ...partial, syncing: false }));
    expect(screen.getByTestId('products-no-match')).toBeTruthy();
    expect(screen.getByTestId('products-clear-filters')).toBeTruthy();
    expect(screen.queryByTestId('products-syncing-rows')).toBeNull();
    act(() => publishCatalogue(sale({ syncing: true })));
    expect(screen.getByTestId('product-row-v1')).toBeTruthy();
    expect(screen.queryByTestId('products-syncing-rows')).toBeNull();
  });

  it.each([1024, 390])('shows loading rows for an empty catalogue while syncing at width %i', (width) => {
    setWindowWidth(width, 844);
    sessionState.session = session;
    publishCatalogue(sale({ products: [], syncing: true }));
    mount();
    const loading = within(screen.getByTestId('products-syncing-rows'));
    expect(loading.getByRole('progressbar', { name: PRODUCTS_LOADING })).toBeTruthy();
    expect(loading.getAllByTestId(width === 390 ? 'list-skeleton-line' : 'product-table-skeleton-row').length).toBeGreaterThan(0);
    expect(screen.queryByTestId('products-empty')).toBeNull();
  });

  it('keeps the no-match message when a search stops matching the variants open in place during sync', () => {
    localStorage.removeItem(EXPANDED_ROWS[0]);
    sessionState.session = session;
    publishCatalogue(sale({ products: [{ ...products[1], title: 'Hat' }], syncing: true }));
    mount();
    fireEvent.change(screen.getByTestId('products-search'), { target: { value: 'hat' } });
    press('product-variations-p4');
    act(() => publishCatalogue(sale({ syncing: true })));
    expect(screen.getByTestId('products-place-back')).toBeTruthy();
    expect(screen.getByText(PRODUCTS_NONE_MATCH(2, ['“hat”']))).toBeTruthy();
    expect(screen.queryByTestId('products-syncing-rows')).toBeNull();
  });

  it('loads skeleton rows under the saved columns in order without changing the saved sort on press', () => {
    localStorage.setItem('medusapos.products-area-columns.https://store.test', JSON.stringify({ sku: true, price: false }));
    localStorage.setItem('medusapos.products-area-column-order.https://store.test', JSON.stringify(['image', 'sku', 'name']));
    const sortKey = 'medusapos.products-sort.https://store.test';
    const saved = JSON.stringify({ field: 'name', dir: 'desc' });
    localStorage.setItem(sortKey, saved);
    sessionState.session = session;
    publishCatalogue(sale({ status: 'loading' }));
    mount();
    const loading = within(screen.getByTestId('products-loading'));
    expect(loading.getByRole('progressbar', { name: PRODUCTS_LOADING })).toBeTruthy();
    expect(loading.getAllByRole('columnheader').map((head) => head.getAttribute('aria-label') ?? head.textContent))
      .toEqual(['Image', 'SKU', 'Product', 'Stock', 'Stock Status', 'Categories', 'Regular Price', 'Sale Price', 'Actions']);
    expect(loading.getAllByTestId('product-table-skeleton-row').length).toBeGreaterThan(0);
    expect(screen.queryAllByTestId(/^product-row-/)).toHaveLength(0);
    expect(screen.queryByTestId('products-table')).toBeNull();
    expect(screen.queryByTestId('products-table-card')).toBeNull();
    expect(loading.queryByRole('button')).toBeNull();
    expect(loading.queryByTestId(/^product-table-resize-/)).toBeNull();
    fireEvent.click(loading.getByRole('columnheader', { name: 'SKU' }));
    expect(localStorage.getItem(sortKey)).toBe(saved);
  });

  it('loads the list skeleton without column headers on a phone', () => {
    setWindowWidth(390, 844);
    sessionState.session = session;
    publishCatalogue(sale({ status: 'loading' }));
    mount();
    const loading = within(screen.getByTestId('products-loading'));
    expect(loading.getAllByTestId('list-skeleton-line')).toHaveLength(15);
    expect(loading.queryByRole('columnheader')).toBeNull();
  });

  it('starts the catalogue read itself when no Sale catalogue is published', async () => {
    localStorage.setItem('medusapos.products-area-columns.https://store.test', JSON.stringify({ sku: true }));
    sessionState.session = session;
    const view = await mountRead();
    expect(useReplicatedProducts).toHaveBeenCalled();
    expect(vi.mocked(useReplicatedProducts).mock.calls.at(-1)![1]).toMatchObject({ baseUrl: session.baseUrl });
    expect(within(screen.getByTestId('products-loading')).getByLabelText(PRODUCTS_LOADING)).toBeTruthy();
    expect(screen.queryByTestId('products-table')).toBeNull();
    vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: medusaProducts, state: 'synced' }));
    act(() => view.rerender(<ProductsAreaScreen />));
    expect(screen.getByTestId('products-table')).toBeTruthy();
    const cells = within(screen.getByTestId('product-row-v1')).getAllByText(/./).map((node) => node.textContent);
    expect(cells.slice(0, 2)).toEqual(['E2E product 1', 'E2E-1']);
    expect(screen.queryByTestId('products-loading')).toBeNull();
  });

  it('shows the read\'s error with a Retry that restarts the read', async () => {
    sessionState.session = session;
    const failed = replicated({ state: 'error', error: 'Medusa API error: 500' });
    // Each mounted read is one hook instance; a Retry that restarts the read mounts a second one.
    const reads = new Set<object>();
    vi.mocked(useReplicatedProducts).mockImplementation(() => {
      const [instance] = useState(() => ({}));
      reads.add(instance);
      return failed;
    });
    await mountRead();
    expect(screen.getByTestId('products-error').textContent).toBe(PRODUCTS_LOAD_FAILED);
    expect(screen.getByTestId('products-error').getAttribute('role')).toBe('alert');
    expect(reads.size).toBe(1);
    await act(async () => { fireEvent.click(screen.getByTestId('products-retry')); });
    expect(reads.size).toBe(2);
    expect(screen.getByTestId('products-error')).toBeTruthy();
  });

  describe('the Sale\'s failed read', () => {
    const rawError = 'Medusa API error: 500';
    const failedSale = (over: Partial<CatalogueSnapshot> = {}) => sale({ products: [], status: 'error', error: rawError, ...over });
    let warn: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      sessionState.session = session;
      warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    });
    afterEach(() => { warn.mockRestore(); });
    const warnings = () => warn.mock.calls.filter(([text]: unknown[]) => text === 'Could not load the catalogue:');

    it('shows the plain sentence, and its Retry syncs; both go once the products are there', () => {
      const sync = vi.fn();
      publishCatalogue(failedSale({ sync }));
      mount();
      expect(screen.getByTestId('products-error').textContent).toBe(PRODUCTS_LOAD_FAILED);
      expect(document.body.textContent).not.toContain('Medusa API error');
      press('products-retry');
      expect(sync).toHaveBeenCalledTimes(1);
      act(() => publishCatalogue(sale({ sync })));
      expect(screen.queryByTestId('products-error')).toBeNull();
      expect(screen.queryByTestId('products-retry')).toBeNull();
      expect(screen.getByTestId('products-table')).toBeTruthy();
    });

    it('prefers the read\'s own retry over its sync', () => {
      const sync = vi.fn();
      const retry = vi.fn();
      publishCatalogue(failedSale({ sync, retry }));
      mount();
      press('products-retry');
      expect(retry).toHaveBeenCalledTimes(1);
      expect(sync).not.toHaveBeenCalled();
    });

    it('disables Retry while the catalogue syncs', () => {
      const sync = vi.fn();
      publishCatalogue(failedSale({ sync, syncing: true }));
      mount();
      expect((screen.getByTestId('products-retry') as HTMLButtonElement).disabled).toBe(true);
      press('products-retry');
      expect(sync).not.toHaveBeenCalled();
    });

    it('gives the raw error to the console once per different error, and nothing without one', () => {
      publishCatalogue(failedSale({ error: undefined }));
      mount();
      expect(warnings()).toEqual([]);
      act(() => publishCatalogue(failedSale()));
      act(() => publishCatalogue(failedSale({ sync: vi.fn() })));
      act(() => publishCatalogue(failedSale({ status: 'loading' })));
      act(() => publishCatalogue(failedSale()));
      expect(warnings()).toEqual([['Could not load the catalogue:', rawError]]);
      act(() => publishCatalogue(failedSale({ error: 'Failed to fetch' })));
      expect(warnings()).toHaveLength(2);
    });
  });

  it('does not start a second read under the Sale\'s catalogue', async () => {
    sessionState.session = session;
    publishCatalogue(sale());
    await mountRead();
    expect(useReplicatedProducts).not.toHaveBeenCalled();
    expect(screen.getByTestId('product-row-v1')).toBeTruthy();
    cleanup();
    act(() => withdrawCatalogue('sale'));

    const view = await mountRead();
    expect(screen.getByTestId('products-loading')).toBeTruthy();
    const calls = vi.mocked(useReplicatedProducts).mock.calls.length;
    act(() => publishCatalogue(sale()));
    act(() => view.rerender(<ProductsAreaScreen />));
    expect(vi.mocked(useReplicatedProducts).mock.calls.length).toBe(calls);
    press('product-variations-p4');
    expect(screen.getByTestId('product-row-v4b')).toBeTruthy();
    expect(screen.queryByTestId('products-loading')).toBeNull();
  });

  it('starts its own read when only another store\'s Sale catalogue is published', async () => {
    sessionState.session = session;
    publishCatalogue(sale({ baseUrl: 'https://other.test' }));
    await mountRead();
    expect(useReplicatedProducts).toHaveBeenCalled();
    expect(screen.getByTestId('products-loading')).toBeTruthy();
    expect(screen.queryByTestId('product-row-v1')).toBeNull();
    expect(screen.getByTestId('products-admin-note')).toBeTruthy();
  });

  // Intended (ruling on #414): the catalogue read needs the till's region, channel and location, as the Sale does,
  // so a till with no saved choice is set up here, and the choice is the same per-store one the Sale reads.
  it('sets the till up when opened without the Sale and no saved choice, then reads the catalogue with it', async () => {
    const data = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => { data.set(key, value); }, removeItem: (key: string) => { data.delete(key); } });
    const actual = await vi.importActual<typeof import('@tallyui/pos')>('@tallyui/pos');
    vi.mocked(useStoreSettings).mockImplementation(actual.useStoreSettings);
    capabilities.mockResolvedValue({ orderCreate: 3, taxRounding: { granularity: 'per_order', mode: 'half_away_from_zero' } });
    storeSettings.mockReset()
      .mockRejectedValueOnce(new StoreSettingsError('choice_required', 'Choose', { regions: [{ id: 'reg_eu', name: 'Europe' }] }))
      .mockResolvedValueOnce({ ...pricing, taxRatesPpm: { default: 250000, 'override:txr_red': 100000 },
        allTaxRates: [{ id: 'txr_red', name: 'Reduced', rate: '10', location: { country: 'dk' },
          rules: [{ reference: 'product', referenceId: 'p1' }] }] });
    sessionState.session = session;
    await mountRead();
    expect((await screen.findAllByTestId(/^choice-option-/)).length).toBeGreaterThan(0);
    expect(useReplicatedProducts).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('radio', { name: 'Europe' }));
    await act(async () => { fireEvent.click(screen.getByText('Continue')); });
    expect(await screen.findByTestId('products-loading')).toBeTruthy();
    expect(vi.mocked(useReplicatedProducts).mock.lastCall![1])
      .toMatchObject({ baseUrl: session.baseUrl, pricingContext: pricing.pricingContext });
    expect(loadSettingsChoice(localStorage, session.baseUrl)).toEqual({ region: 'reg_eu' });
    const { result } = renderHook(useCatalogueSnapshot);
    expect(result.current?.owner).toBe('products');
    expect(result.current?.taxClasses).toContainEqual({ id: 'override:txr_red', label: 'Reduced' });
  });

  const categorized: Doc[] = [
    { ...products[0], categories: [{ id: 'cat_drinks', name: 'Drinks' }] },
    { ...products[1], categories: [{ id: 'cat_food', name: 'Food' }] },
  ];
  const rowIds = () => Array.from(document.querySelectorAll('[data-testid^="product-row-"]'))
    .map((row) => row.getAttribute('data-testid')!.replace('product-row-', '')).sort();
  // This Node's test environment has no working localStorage (as the till-setup case above), so these cases stub one,
  // on Expanded rows.
  const stubStorage = stubExpandedRows;

  // React Native Web drops Tailwind classes from the DOM. Read the nearest className, before the enclosing cell's.
  const cellClasses = (node: Element) => {
    type Fiber = { memoizedProps?: { className?: string } | null; return: Fiber | null };
    const key = Object.keys(node).find((name) => name.startsWith('__reactFiber$'))!;
    let fiber = (node as unknown as Record<string, Fiber>)[key].return;
    while (fiber && !fiber.memoizedProps?.className) fiber = fiber.return;
    return fiber?.memoizedProps?.className?.split(' ');
  };

  describe('Category cells', () => {
    beforeEach(() => {
      sessionState.session = session;
      publishCatalogue(sale({ products: [...categorized, {
        id: 'p5', title: 'E2E product 5', categories: [{ id: 'cat_drinks', name: 'Drinks' }, { id: 'cat_food', name: 'Food' }],
        variants: [{ id: 'v5', title: 'Default', sku: 'E2E-5', prices: eur(500), stock: { status: 'in_stock', quantity: 3 } }],
      }] }));
      mount();
    });

    it('C1 shows each category as a button in row order', () => {
      const header = screen.getByRole('columnheader', { name: /Categories/ });
      const index = screen.getAllByRole('columnheader').indexOf(header);
      const cell = within(screen.getByTestId('product-row-v5')).getAllByRole('cell')[index];
      expect(cell.textContent).toBe('Drinks, Food');
      expect(within(cell).getAllByRole('button').map((button) => button.textContent)).toEqual(['Drinks', 'Food']);
    });

    it('C2 filters by the second category', () => {
      expect(cellClasses(screen.getByTestId('product-category-v5-cat_food'))).toContain('text-sm');
      press('product-category-v5-cat_food');
      expect(screen.getByTestId('products-categories').textContent).toBe('Food');
      expect(rowIds()).toEqual(['p4', 'v5']);
    });

    it('C3 keeps the search and In Stock when pressing a category', () => {
      fireEvent.change(screen.getByTestId('products-search'), { target: { value: 'E2E-5' } });
      pickStock('in_stock');
      press('product-category-v5-cat_food');
      expect((screen.getByTestId('products-search') as HTMLInputElement).value).toBe('E2E-5');
      expectStock('In Stock');
    });

    it('C4 shows category buttons on the parent and its variations', () => {
      press('product-variations-p4');
      for (const id of ['p4', 'v4a', 'v4b']) {
        expect(within(screen.getByTestId(`product-row-${id}`)).getByRole('button', { name: 'Food' }))
          .toBe(screen.getByTestId(`product-category-${id}-cat_food`));
      }
    });
  });

  it('restores the category chosen in an earlier visit until the session ends', () => {
    sessionState.session = session;
    publishCatalogue(sale({ products: categorized }));
    mount();
    pickCategory('cat_food');
    cleanup();
    mount();
    expect(screen.getByTestId('products-categories').textContent).toBe('Food');
    press('product-variations-p4');
    expect(rowIds()).toEqual(['p4', 'v4a', 'v4b']);
    press('products-categories-remove');
    expect(screen.getByTestId('products-categories').textContent).toBe('Category');
    pickCategory('cat_food');
    cleanup();
    clearAreaState();
    mount();
    expect(screen.getByTestId('products-categories').textContent).toBe('Category');
    press('product-variations-p4');
    expect(rowIds()).toEqual(['p4', 'v1', 'v4a', 'v4b']);
  });

  // v2's category-pill.tsx: several at once, any of them counts, and the pill reads the first and how many more.
  describe('several categories', () => {
    const chip = () => screen.getByTestId('products-categories');
    const show = () => {
      sessionState.session = session;
      publishCatalogue(sale({ products: [...categorized, {
        id: 'p5', title: 'E2E product 5', categories: [{ id: 'cat_drinks', name: 'Drinks' }, { id: 'cat_food', name: 'Food' }],
        tags: [{ id: 'tag_organic', value: 'Organic' }],
        variants: [{ id: 'v5', title: 'Default', sku: 'E2E-5', prices: eur(500), stock: { status: 'in_stock', quantity: 3 } }],
      }, { id: 'p6', title: 'E2E product 6', categories: [{ id: 'cat_gifts', name: 'Gifts' }], variants: [
        { id: 'v6', title: 'Default', sku: 'E2E-6', prices: eur(500), stock: { status: 'in_stock', quantity: 3 } }] }] }));
      mount();
    };
    const foodThenDrinks = () => {
      press('products-categories');
      press('products-category-cat_food');
      press('products-category-cat_drinks');
    };

    it('ticks Food then Drinks with the list open, lists both once, and unticks Food', () => {
      show();
      foodThenDrinks();
      expect(chip().textContent).toBe('Food +1');
      expect(chip().getAttribute('aria-label')).toBe('Category: Food, Drinks');
      expect(within(screen.getByTestId('products-categories-menu')).getAllByRole('checkbox')
        .map((item) => [item.textContent, item.getAttribute('aria-checked'), !!item.querySelector('svg')]))
        .toEqual([['Drinks', 'true', true], ['Food', 'true', true], ['Gifts', 'false', false]]);
      expect(rowIds()).toEqual(['p4', 'v1', 'v5']);
      expect(screen.queryByTestId('products-filter-clear-all')).toBeNull();
      press('products-category-cat_food');
      expect(chip().textContent).toBe('Drinks');
      expect(rowIds()).toEqual(['v1', 'v5']);
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(screen.queryByTestId('products-categories-menu')).toBeNull();
    });

    it('keeps the search text on a tick, and the arrow keys and Space work on the rows', () => {
      show();
      press('products-categories');
      const search = screen.getByTestId('products-categories-search') as HTMLInputElement;
      expect(search.getAttribute('placeholder')).toBe('Search categories');
      fireEvent.change(search, { target: { value: 'hat' } });
      expect(within(screen.getByTestId('products-categories-menu')).getByText('No category found')).toBeTruthy();
      fireEvent.change(search, { target: { value: 'foo' } });
      act(() => { search.focus(); });
      fireEvent.keyDown(search, { key: 'ArrowDown' });
      const food = screen.getByTestId('products-category-cat_food');
      expect(document.activeElement).toBe(food);
      expect(fireEvent.keyDown(food, { key: ' ' })).toBe(false);
      expect(food.getAttribute('aria-checked')).toBe('true');
      expect(search.value).toBe('foo');
    });

    it('takes both off with the cross, and names both when nothing matches', () => {
      show();
      foodThenDrinks();
      fireEvent.change(screen.getByTestId('products-search'), { target: { value: 'E2E-6' } });
      expect(screen.getByTestId('products-no-match').textContent).toBe(PRODUCTS_NONE_MATCH(4, ['“E2E-6”', 'Food', 'Drinks']));
      fireEvent.change(screen.getByTestId('products-search'), { target: { value: '' } });
      expect(screen.getByTestId('products-categories-remove').getAttribute('aria-label')).toBe('Remove category');
      press('products-categories-remove');
      expect(chip().textContent).toBe('Category');
      expect(rowIds()).toEqual(['p4', 'v1', 'v5', 'v6']);
    });

    it('replaces both with the category pressed in the table, and Tags still closes on a choice', () => {
      show();
      foodThenDrinks();
      press('products-categories');
      press('product-category-v5-cat_drinks');
      expect(chip().textContent).toBe('Drinks');
      expect(rowIds()).toEqual(['v1', 'v5']);
      press('products-tags');
      press('products-tag-tag_organic');
      expect(screen.queryByTestId('products-tags-menu')).toBeNull();
      expect(rowIds()).toEqual(['v5']);
    });
  });

  it('Clear and Refresh clears the chosen category across visits', () => {
    stubStorage();
    const clearAndRefresh = vi.fn();
    sessionState.session = session;
    publishCatalogue(sale({ products: categorized, sync: vi.fn(), clearAndRefresh }));
    mount();
    pickCategory('cat_food');
    expect(screen.getByTestId('products-categories').textContent).toBe('Food');
    expect(rowIds()).toEqual(['p4']);
    fireEvent.contextMenu(screen.getByTestId('catalogue-sync'));
    fireEvent.click(screen.getByTestId('catalogue-clear-refresh'));
    expect(clearAndRefresh).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('products-categories').textContent).toBe('Category');
    press('product-variations-p4');
    expect(rowIds()).toEqual(['p4', 'v1', 'v4a', 'v4b']);
    cleanup();
    mount();
    expect(screen.getByTestId('products-categories').textContent).toBe('Category');
  });

  it('keeps the choice per store', () => {
    sessionState.session = { ...session, baseUrl: 'https://other.test' };
    publishCatalogue(sale({ baseUrl: sessionState.session.baseUrl, products: categorized }));
    mount();
    pickCategory('cat_food');
    cleanup();
    sessionState.session = session;
    publishCatalogue(sale({ products: categorized }));
    mount();
    expect(screen.getByTestId('products-categories').textContent).toBe('Category');
    press('product-variations-p4');
    expect(rowIds()).toEqual(['p4', 'v1', 'v4a', 'v4b']);
  });

  it('shows All products for a chosen category missing from the catalogue', () => {
    sessionState.session = session;
    publishCatalogue(sale({ products: categorized }));
    mount();
    pickCategory('cat_food');
    cleanup();
    publishCatalogue(sale({ products: [categorized[0], products[1]] }));
    mount();
    expect(screen.getByTestId('products-categories').textContent).toBe('Category');
    press('product-variations-p4');
    expect(rowIds()).toEqual(['p4', 'v1', 'v4a', 'v4b']);
  });

  it('narrows to in-stock rows with the In Stock pill, with category and search, and keeps them all for the session', () => {
    stubStorage();
    sessionState.session = session;
    publishCatalogue(sale({ products: categorized }));
    mount();
    expectStock(null);
    pickStock('in_stock');
    expectStock('In Stock');
    press('product-variations-p4');
    expect(rowIds()).toEqual(['p4', 'v1', 'v4a']);
    pickCategory('cat_food');
    expect(rowIds()).toEqual(['p4', 'v4a']);
    fireEvent.change(screen.getByTestId('products-search'), { target: { value: 'E2E-4B' } });
    expect(rowIds()).toEqual([]);
    expect(screen.getByText(PRODUCTS_NONE_MATCH(2, ['“E2E-4B”', 'In Stock', 'Food']))).toBeTruthy();
    cleanup();
    mount();
    expectStock('In Stock');
    expect(screen.getByTestId('products-categories').textContent).toBe('Food');
    expect((screen.getByTestId('products-search') as HTMLInputElement).value).toBe('E2E-4B');
    expect(rowIds()).toEqual([]);
    fireEvent.change(screen.getByTestId('products-search'), { target: { value: '' } });
    press('product-variations-p4');
    expect(rowIds()).toEqual(['p4', 'v4a']);
  });

  it('names a category whose products have no variant to list, and Clear filters brings the list back', () => {
    stubStorage();
    sessionState.session = session;
    publishCatalogue(sale({ products: [...categorized, { id: 'p6', title: 'E2E product 6', categories: [{ id: 'cat_gifts', name: 'Gifts' }], variants: [] }] }));
    mount();
    pickCategory('cat_gifts');
    expect(rowIds()).toEqual([]);
    expect(screen.getByTestId('products-no-match').textContent).toBe(PRODUCTS_NONE_MATCH(2, ['Gifts']));
    expect(screen.queryByText(PRODUCTS_EMPTY)).toBeNull();
    press('products-clear-filters');
    expect(rowIds()).toEqual(['p4', 'v1']);
  });

  it('says nothing is in stock when the In Stock pill leaves no row and there is no search', () => {
    sessionState.session = session;
    publishCatalogue(sale({ products: [{ ...products[1], variants: [products[1].variants[1]] }] }));
    mount();
    pickStock('in_stock');
    expect(rowIds()).toEqual([]);
    expect(screen.getByText(PRODUCTS_NONE_MATCH(1, ['In Stock']))).toBeTruthy();
  });

  it('shows the In Stock pill when the catalogue has no categories', () => {
    sessionState.session = session;
    publishCatalogue(sale());
    mount();
    expect(inStock()).toBeTruthy();
    expect(screen.queryByTestId('products-categories')).toBeNull();
  });

  it('In Stock and On Sale show their active states independently', () => {
    sessionState.session = session;
    publishCatalogue(sale());
    mount();
    const salePressed = () => screen.getByTestId('filter-chip-onSale').getAttribute('aria-pressed');
    expectStock(null);
    expect(salePressed()).toBe('false');
    pickStock('in_stock');
    expectStock('In Stock');
    expect(salePressed()).toBe('false');
    press('filter-chip-onSale');
    expectStock('In Stock');
    expect(salePressed()).toBe('true');
    press('filter-chip-group-stock-remove');
    expectStock(null);
    expect(salePressed()).toBe('true');
  });

  describe('the footer and card', () => {
    const footer = () => screen.getByTestId('products-footer').textContent;

    it('shows just the count until the loaded catalogue changes with stored tax settings', () => {
      setWindowWidth(390, 844);
      sessionState.session = session;
      publishCatalogue(sale());
      mount();
      expect(screen.queryByTestId('products-tax-based-on')).toBeNull();
      expect(footer()).toBe('Showing 2 of 2');

      saveCachedSettings(localStorage, session.baseUrl, { ...settings, taxRates: [{ name: 'VAT', rate: 25, isDefault: true }] });
      saveCachedPricing(localStorage, session.baseUrl, pricing);
      act(() => publishCatalogue(sale()));
      const bar = within(screen.getByTestId('products-footer'));
      expect(bar.getByText('Showing 2 of 2')).toBeTruthy();
      fireEvent.click(bar.getByTestId('products-tax-based-on'));
      expect(screen.getByText('25% · Default')).toBeTruthy();
      expect(screen.getByText('Prices exclude tax')).toBeTruthy();
    });

    it('the open mark names the rates stored meanwhile for this store, and not for another', async () => {
      sessionState.session = session;
      saveCachedSettings(localStorage, session.baseUrl, { ...settings, taxRates: [{ name: 'VAT', rate: 25, isDefault: true }] });
      saveCachedPricing(localStorage, session.baseUrl, pricing);
      publishCatalogue(sale());
      mount();
      fireEvent.click(screen.getByTestId('products-tax-based-on'));
      expect(screen.getByText('25% · Default')).toBeTruthy();
      const next = { ...settings, taxRates: [{ name: 'VAT', rate: 20, isDefault: true }] };
      await act(async () => { saveCachedSettings(localStorage, 'https://other.test', next); });
      expect(screen.getByText('25% · Default')).toBeTruthy();
      await act(async () => { saveCachedSettings(localStorage, session.baseUrl, next); });
      expect(screen.getByText('20% · Default')).toBeTruthy();
      expect(screen.queryByText('25% · Default')).toBeNull();
    });

    it('without the stored settings, refused by the browser, shows just the count', () => {
      const { getItem } = localStorage;
      vi.stubGlobal('localStorage', { ...localStorage, getItem: (key: string) => { if (/^medusapos\.(settings|pricing)\./.test(key)) throw new Error('Storage refused'); return getItem.call(localStorage, key); } });
      sessionState.session = session;
      publishCatalogue(sale());
      mount();
      expect(screen.queryByTestId('products-tax-based-on')).toBeNull();
      expect(footer()).toBe('Showing 2 of 2');
    });

    it('on a tablet the table sits in a card, with Showing n of m under it', () => {
      sessionState.session = session;
      publishCatalogue(sale());
      mount();
      const card = screen.getByTestId('products-table-card');
      expect(card.contains(screen.getByTestId('products-table'))).toBe(true);
      expect(footer()).toBe('Showing 2 of 2');
      expect(card.contains(screen.getByTestId('products-footer'))).toBe(false);
      expect(screen.getByTestId('products-settings-button')).toBeTruthy();
    });

    it('shows a resize handle for name but not image or actions', () => {
      sessionState.session = session;
      publishCatalogue(sale());
      mount();
      expect(screen.getByTestId('product-table-resize-name')).toBeTruthy();
      expect(screen.queryByTestId('product-table-resize-image')).toBeNull();
      expect(screen.queryByTestId('product-table-resize-actions')).toBeNull();
    });

    it('shows a resize handle for the Barcode column, as for SKU', () => {
      stubStorage();
      localStorage.setItem('medusapos.products-area-columns.https://store.test', JSON.stringify({ sku: true, barcode: true }));
      sessionState.session = session;
      publishCatalogue(sale());
      mount();
      expect(screen.getByTestId('product-table-resize-sku')).toBeTruthy();
      expect(screen.getByTestId('product-table-resize-barcode')).toBeTruthy();
    });

    it('widens the name column with ArrowRight immediately after mount', () => {
      sessionState.session = session;
      publishCatalogue(sale());
      mount();
      const width = 120;
      // A flexing › column would be measured narrow (as on a real tablet) and leave no room to widen (TallyUI#2369);
      // with its fixed width it has no layout handler, so the 50 never applies.
      act(() => {
        for (const head of screen.getAllByTestId(/^product-table-head-/)) {
          const node = head as HTMLElement & { __reactLayoutHandler?: (event: unknown) => void };
          node.__reactLayoutHandler?.({ nativeEvent: { layout: { width: head.dataset.testid === 'product-table-head-actions' ? 50 : width } } });
        }
      });
      fireEvent.keyDown(screen.getByTestId('product-table-resize-name'), { key: 'ArrowRight' });
      expect(screen.getByTestId('product-table-head-name').style.width).toBe(`${width + 16}px`);
    });

    it('keeps the actions column 56px wide', () => {
      sessionState.session = session;
      publishCatalogue(sale());
      mount();
      expect(screen.getByTestId('product-table-head-actions').style.width).toBe('56px');
    });

    it('keeps the image column 96px wide, also after the name column resizes', () => {
      sessionState.session = session;
      publishCatalogue(sale());
      mount();
      expect(screen.getByTestId('product-table-head-image').style.width).toBe('96px');
      const width = 120;
      act(() => {
        for (const head of screen.getAllByTestId(/^product-table-head-/)) {
          const node = head as HTMLElement & { __reactLayoutHandler?: (event: unknown) => void };
          node.__reactLayoutHandler?.({ nativeEvent: { layout: { width: head.dataset.testid === 'product-table-head-actions' ? 50 : width } } });
        }
      });
      fireEvent.keyDown(screen.getByTestId('product-table-resize-name'), { key: 'ArrowRight' });
      const imageHead = screen.getByTestId('product-table-head-image');
      expect(imageHead.style.width).toBe('96px');
      expect(imageHead.style.flex).toBe('');
    });

    it('n follows the search, the category and the In Stock pill; m stays the catalogue', () => {
      stubStorage();
      sessionState.session = session;
      publishCatalogue(sale({ products: categorized }));
      mount();
      press('product-variations-p4');
      expect(rowIds()).toHaveLength(4);
      expect(footer()).toBe('Showing 2 of 2');
      pickStock('in_stock');
      expect(rowIds()).toHaveLength(3);
      expect(footer()).toBe('Showing 2 of 2');
      pickCategory('cat_food');
      expect(rowIds()).toHaveLength(2);
      expect(footer()).toBe('Showing 1 of 2');
      fireEvent.change(screen.getByTestId('products-search'), { target: { value: 'E2E-4B' } });
      expect(rowIds()).toHaveLength(0);
      expect(footer()).toBe('Showing 0 of 2');
    });

    it('on a phone the list has the same footer and no card', () => {
      setWindowWidth(390, 844);
      sessionState.session = session;
      publishCatalogue(sale());
      mount();
      expect(screen.getByTestId('products-list')).toBeTruthy();
      expect(screen.queryByTestId('products-table-card')).toBeNull();
      expect(footer()).toBe('Showing 2 of 2');
      fireEvent.change(screen.getByTestId('products-search'), { target: { value: 'E2E-4B' } });
      expect(footer()).toBe('Showing 1 of 2');
    });

    it('no footer while the catalogue loads', () => {
      sessionState.session = session;
      publishCatalogue(sale({ status: 'loading' }));
      mount();
      expect(screen.getByTestId('products-loading')).toBeTruthy();
      expect(screen.queryByTestId('products-footer')).toBeNull();
    });
  });

  // v2's footer ends with the catalogue sync arrow, after "Showing n of m"; it acts on the catalogue the screen shows.
  describe('the footer sync icon', () => {
    const footer = () => screen.getByTestId('products-footer');

    it('on a tablet the arrow follows Showing n of m in the footer and a tap syncs the Sale\'s catalogue', () => {
      const sync = vi.fn();
      const clearAndRefresh = vi.fn();
      sessionState.session = session;
      publishCatalogue(sale({ sync, clearAndRefresh }));
      mount();
      const button = screen.getByTestId('catalogue-sync');
      expect(footer().contains(button)).toBe(true);
      expect(screen.getByText('Showing 2 of 2').compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(footer().textContent).toBe('Showing 2 of 2');
      fireEvent.click(button);
      expect(sync).toHaveBeenCalledTimes(1);
      expect(clearAndRefresh).not.toHaveBeenCalled();
    });

    it('on a phone the footer has the arrow too', () => {
      setWindowWidth(390, 844);
      const sync = vi.fn();
      sessionState.session = session;
      publishCatalogue(sale({ sync, clearAndRefresh: vi.fn() }));
      mount();
      const button = screen.getByTestId('catalogue-sync');
      expect(footer().contains(button)).toBe(true);
      fireEvent.click(button);
      expect(sync).toHaveBeenCalledTimes(1);
    });

    it('on the screen\'s own read it syncs that read; Clear and Refresh also empties the search and turns In stock off', async () => {
      const syncNow = vi.fn();
      const clearAndRefresh = vi.fn();
      vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: medusaProducts, state: 'synced', syncNow, clearAndRefresh }));
      sessionState.session = session;
      // The menu renders in a portal.
      await act(async () => { render(<><ProductsAreaScreen /><PortalHost /></>); });
      fireEvent.click(screen.getByTestId('catalogue-sync'));
      expect(syncNow).toHaveBeenCalledTimes(1);
      fireEvent.change(screen.getByTestId('products-search'), { target: { value: 'E2E' } });
      pickStock('in_stock');
      expectStock('In Stock');
      fireEvent.contextMenu(screen.getByTestId('catalogue-sync'));
      fireEvent.click(screen.getByTestId('catalogue-clear-refresh'));
      expect(clearAndRefresh).toHaveBeenCalledTimes(1);
      expect((screen.getByTestId('products-search') as HTMLInputElement).value).toBe('');
      expectStock(null);
    });

    it('no arrow for a catalogue published without sync and Clear and Refresh', () => {
      sessionState.session = session;
      publishCatalogue(sale());
      mount();
      expect(footer().textContent).toBe('Showing 2 of 2');
      expect(within(footer()).queryByTestId('catalogue-sync')).toBeNull();
    });
  });

  // v2's Tags pill, by Medusa product tags: one tag at a time, its value on the chip with a cross, kept for the session.
  describe('the Tags chip', () => {
    const organic = { id: 'tag_organic', value: 'Organic' };
    const seasonal = { id: 'tag_seasonal', value: 'Seasonal' };
    const tagged: Doc[] = [
      { ...categorized[0], tags: [organic] },
      { ...categorized[1], tags: [seasonal] },
      { id: 'p5', title: 'E2E product 5', categories: [{ id: 'cat_food', name: 'Food' }], tags: [seasonal, organic], variants: [
        { id: 'v5', title: 'Default', sku: 'E2E-5', prices: eur(500), stock: { status: 'out_of_stock', quantity: 0 } }] },
    ];
    // The tag list renders in a portal.
    const mountTags = () => render(<><ProductsAreaScreen /><PortalHost /></>);
    const chip = () => screen.getByTestId('products-tags');
    const footer = () => screen.getByTestId('products-footer').textContent;
    const menuIds = () => Array.from(within(screen.getByTestId('products-tags-menu')).queryAllByRole('radio'))
      .map((item) => item.getAttribute('data-testid'));
    const pick = (tag: { id: string }) => {
      press('products-tags');
      press(`products-tag-${tag.id}`);
    };

    it('shows only the picked stock status, names it on no match, and restores every row on clear', () => {
      stubStorage();
      sessionState.session = session;
      publishCatalogue(sale({ products: tagged }));
      mountTags();
      press('product-variations-p4');
      pickStock('backorder');
      expectStock('On Backorder');
      expect(rowIds()).toEqual(['p4', 'v4b']);
      pickStock('out_of_stock');
      expectStock('Out of Stock');
      expect(rowIds()).toEqual(['v5']);
      const search = screen.getByTestId('products-search');
      fireEvent.change(search, { target: { value: 'hat' } });
      expect(screen.getByTestId('products-no-match').textContent).toBe(PRODUCTS_NONE_MATCH(3, ['“hat”', 'Out of Stock']));
      fireEvent.change(search, { target: { value: '' } });
      press('filter-chip-group-stock-remove');
      expectStock(null);
      expect(rowIds()).toEqual(['p4', 'v1', 'v4a', 'v4b', 'v5']);
    });

    it('centres the Stock and Stock status cells', () => {
      sessionState.session = session;
      publishCatalogue(sale());
      mount();
      for (const id of ['product-stock-v1', 'product-stock-status-v1']) {
        // Its own classes: the row and the page above it have items-center too.
        expect(ownClasses(screen.getByTestId(id).closest('[role="cell"]')!)).toContain('items-center');
      }
    });

    it('under On Backorder a mixed product row reads its shown backorder sub-row (#1328)', () => {
      sessionState.session = session;
      publishCatalogue(sale());
      mount();
      press('product-variations-p4');
      pickStock('backorder');
      const stockCells = () => ['product-stock-status-p4', 'product-stock-p4'].map((id) =>
        within(screen.getByTestId('product-row-p4')).getByTestId(id).textContent);
      expect(rowIds()).toEqual(['p4', 'v4b']);
      expect(stockCells()).toEqual(['On backorder', 'On backorder']);
      const badge = screen.getByTestId('product-stock-status-p4');
      expect(cellClasses(within(badge).getByText('On backorder'))).toEqual(expect.arrayContaining(['shrink', 'text-sm']));
      expect(cellClasses(badge.firstElementChild!)).toContain('shrink-0');
      press('filter-chip-group-stock-remove');
      expect(stockCells()).toEqual(['In stock', 'In stock']);
    });

    it('hides the Tags column by default even when the catalogue has tags', () => {
      stubStorage();
      sessionState.session = session;
      publishCatalogue(sale({ products: tagged }));
      mountTags();
      expect(within(screen.getByTestId('products-table')).queryByRole('columnheader', { name: 'Tags' })).toBeNull();
    });

    it('shows unsortable Tags in row order and filters by the pressed name', () => {
      stubStorage();
      localStorage.setItem('medusapos.products-area-columns.https://store.test', JSON.stringify({ tags: true }));
      sessionState.session = session;
      publishCatalogue(sale({ products: [categorized[0], tagged[1], tagged[2]] }));
      mountTags();
      const header = screen.getByRole('columnheader', { name: 'Tags' });
      expect(within(header).queryByRole('button')).toBeNull();
      const index = screen.getAllByRole('columnheader').indexOf(header);
      const cell = (row: string) => within(screen.getByTestId(`product-row-${row}`)).getAllByRole('cell')[index];
      expect(cell('v1').textContent).toBe('');
      expect(cell('v5').textContent).toBe('Tags Seasonal, Organic');
      expect(within(cell('v5')).getAllByRole('button').map((button) => button.textContent)).toEqual(['Seasonal', 'Organic']);
      press('product-variations-p4');
      expect(cell('p4').textContent).toBe('Tags Seasonal');
      expect(cell('v4a').textContent).toBe('Tags Seasonal');
      press(`product-tag-v5-${organic.id}`);
      expect(chip().getAttribute('aria-label')).toBe('Tag: Organic');
      expect(rowIds()).toEqual(['v5']);
    });

    it('the Tags chip leads with the folder icon and no check', () => {
      stubStorage();
      sessionState.session = session;
      publishCatalogue(sale({ products: tagged }));
      mountTags();
      expect(within(chip()).getByTestId('products-tags-icon-folder')).toBeTruthy();
      expect(within(chip()).queryByTestId('products-tags-icon-check')).toBeNull();
      pick(organic);
      expect(within(chip()).getByTestId('products-tags-icon-folder')).toBeTruthy();
      expect(within(chip()).queryByTestId('products-tags-icon-check')).toBeNull();
    });

    it("wears the bar's pill look: outlined off, tinted when a tag is picked", () => {
      stubStorage();
      sessionState.session = session;
      publishCatalogue(sale({ products: tagged }));
      mountTags();
      // A node's fiber is the one it was created with, so each state is read on a fresh mount in the same session.
      const label = (text: string) => within(chip()).getByText(text);
      expect(classes(label('Tags'))).toContain('rounded-full border border-border bg-card');
      expect(classes(label('Tags'))).toContain('min-h-11 flex-row items-center gap-1.5 pl-3 pr-3');
      expect(classes(label('Tags'))).toContain('text-sm text-foreground');
      pick(organic);
      cleanup();
      mountTags();
      expect(classes(label('Organic'))).toContain('rounded-full border border-primary/30 bg-primary/10');
      expect(classes(label('Organic'))).toContain('min-h-11 flex-row items-center gap-1.5 pl-3 pr-[3px]');
      expect(classes(label('Organic'))).toContain('text-sm text-primary');
      expect(classes(screen.getByTestId('products-tags-remove'))).toContain('min-h-11');
      expect(classes(screen.getByTestId('products-tags-remove'))).toContain('pl-[3px] pr-3');
      expect(classes(screen.getByTestId('products-tags-remove'))).toContain('text-primary');
    });

    it('on a tablet lists the catalogue\'s tags sorted, and a picked tag narrows the rows and shows on the chip', () => {
      stubStorage();
      sessionState.session = session;
      publishCatalogue(sale({ products: tagged }));
      mountTags();
      expect(chip().textContent).toBe('Tags');
      expect(chip().getAttribute('aria-label')).toBe('Tags');
      expect(screen.queryByTestId('products-tags-menu')).toBeNull();
      press('products-tags');
      expect(menuIds()).toEqual(['products-tag-tag_organic', 'products-tag-tag_seasonal']);
      expect(screen.getByTestId('products-tag-tag_organic').getAttribute('aria-checked')).toBe('false');
      press('products-tag-tag_organic');
      expect(screen.queryByTestId('products-tags-menu')).toBeNull();
      expect(rowIds()).toEqual(['v1', 'v5']);
      expect(chip().textContent).toBe('Organic');
      expect(chip().getAttribute('aria-label')).toBe('Tag: Organic');
      expect(footer()).toBe('Showing 2 of 3');
      press('products-tags');
      expect(screen.getByTestId('products-tag-tag_organic').getAttribute('aria-checked')).toBe('true');
      press('products-tag-tag_seasonal');
      press('product-variations-p4');
      expect(rowIds()).toEqual(['p4', 'v4a', 'v4b', 'v5']);
      expect(chip().textContent).toBe('Seasonal');
      expect(footer()).toBe('Showing 2 of 3');
    });

    // The list's panel, and the areas in and around it that scroll its search box or its rows.
    const picker = (id: string) => {
      const menu = screen.getByTestId(`${id}-menu`);
      const scrollers = Array.from(menu.querySelectorAll<HTMLElement>('*')).filter((node) => getComputedStyle(node).overflowY === 'auto');
      return { menu, scrollers, search: screen.getByTestId(`${id}-search`) };
    };
    const pickers = [['products-tags', 'products-tag-tag_organic'], ['products-categories', 'products-category-cat_food']];

    it.each(pickers)('on a phone the %s list is a bottom sheet with its focused search box above the one scrolling list', async (id, row) => {
      setWindowWidth(390, 844);
      sessionState.session = session;
      publishCatalogue(sale({ products: tagged }));
      mountTags();
      const trigger = screen.getByTestId(id);
      act(() => { trigger.focus(); });
      press(id);
      const { menu, scrollers, search } = picker(id);
      expect(document.activeElement).toBe(search);
      expect(classes(menu)).toContain('bottom-0');
      expect(menu.style.width).toBe('');
      expect(scrollers).toHaveLength(1);
      expect(scrollers[0].contains(screen.getByTestId(row))).toBe(true);
      expect(scrollers[0].contains(search)).toBe(false);
      expect(getComputedStyle(scrollers[0]).maxHeight).not.toBe('280px');
      fireEvent.keyDown(search, { key: 'ArrowDown' });
      expect(document.activeElement).toBe(menu.querySelector('[role="radio"], [role="checkbox"]'));
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByTestId(`${id}-menu`)).toBeNull());
      expect(document.activeElement).toBe(trigger);
    });

    it.each(pickers)('at 1280 the %s list stays the anchored panel, 320 wide and its rows at most 280 high', (id) => {
      setWindowWidth(1280);
      sessionState.session = session;
      publishCatalogue(sale({ products: tagged }));
      mountTags();
      press(id);
      const { menu, scrollers, search } = picker(id);
      expect(document.activeElement).toBe(search);
      expect(classes(menu)).not.toContain('bottom-0');
      expect(getComputedStyle(menu).width).toBe('320px');
      expect(scrollers.map((node) => getComputedStyle(node).maxHeight)).toEqual(['280px']);
    });

    it('the search box narrows the tag list, says when no tag matches, and is empty again on the next opening', () => {
      sessionState.session = session;
      publishCatalogue(sale({ products: tagged }));
      mountTags();
      press('products-tags');
      const search = () => screen.getByTestId('products-tags-search') as HTMLInputElement;
      expect(document.activeElement).toBe(search());
      expect(search().getAttribute('placeholder')).toBe(PRODUCTS_TAGS_SEARCH);
      fireEvent.change(search(), { target: { value: ' SEA ' } });
      expect(menuIds()).toEqual(['products-tag-tag_seasonal']);
      fireEvent.change(search(), { target: { value: 'hat' } });
      expect(menuIds()).toEqual([]);
      expect(within(screen.getByTestId('products-tags-menu')).getByText(PRODUCTS_TAGS_NONE)).toBeTruthy();
      press('products-tags');
      expect(screen.queryByTestId('products-tags-menu')).toBeNull();
      press('products-tags');
      expect(document.activeElement).toBe(search());
      expect(search().value).toBe('');
      expect(menuIds()).toHaveLength(2);
    });

    it('moves focus from the search box through the tags and back without picking one', () => {
      sessionState.session = session;
      publishCatalogue(sale({ products: tagged }));
      mountTags();
      press('products-tags');
      const search = screen.getByTestId('products-tags-search');
      const first = screen.getByTestId('products-tag-tag_organic');
      const last = screen.getByTestId('products-tag-tag_seasonal');
      act(() => { search.focus(); });
      expect(fireEvent.keyDown(search, { key: 'ArrowDown' })).toBe(false);
      expect(document.activeElement).toBe(first);
      expect(fireEvent.keyDown(first, { key: 'ArrowDown' })).toBe(false);
      expect(document.activeElement).toBe(last);
      expect(fireEvent.keyDown(last, { key: 'ArrowDown' })).toBe(false);
      expect(document.activeElement).toBe(last);
      expect(fireEvent.keyDown(last, { key: 'ArrowUp' })).toBe(false);
      expect(document.activeElement).toBe(first);
      expect(fireEvent.keyDown(first, { key: 'ArrowUp' })).toBe(false);
      expect(document.activeElement).toBe(search);
      expect(chip().textContent).toBe('Tags');
      expect(screen.getByTestId('products-tags-menu')).toBeTruthy();
    });

    it('skips the clear button, leaves Shift+Down alone and keeps focus in the box with no matches', () => {
      sessionState.session = session;
      publishCatalogue(sale({ products: tagged }));
      mountTags();
      press('products-tags');
      const search = screen.getByTestId('products-tags-search');
      act(() => { search.focus(); });
      fireEvent.change(search, { target: { value: 'sea' } });
      expect(screen.getByTestId('products-tags-search-clear')).toBeTruthy();
      expect(fireEvent.keyDown(search, { key: 'ArrowDown', shiftKey: true })).toBe(true);
      expect(document.activeElement).toBe(search);
      fireEvent.keyDown(search, { key: 'ArrowDown' });
      expect(document.activeElement).toBe(screen.getByTestId('products-tag-tag_seasonal'));
      act(() => { search.focus(); });
      fireEvent.change(search, { target: { value: 'hat' } });
      fireEvent.keyDown(search, { key: 'ArrowDown' });
      expect(document.activeElement).toBe(search);
    });

    it('narrows together with the category, In stock and the search', () => {
      stubStorage();
      sessionState.session = session;
      publishCatalogue(sale({ products: tagged }));
      mountTags();
      pick(seasonal);
      pickCategory('cat_drinks');
      expect(rowIds()).toEqual([]);
      expect(screen.getByText(PRODUCTS_NONE_MATCH(3, ['Drinks', 'Seasonal']))).toBeTruthy();
      press('products-categories-remove');
      pickCategory('cat_food');
      press('product-variations-p4');
      expect(rowIds()).toEqual(['p4', 'v4a', 'v4b', 'v5']);
      pickStock('in_stock');
      expect(rowIds()).toEqual(['p4', 'v4a']);
      expect(footer()).toBe('Showing 1 of 3');
      fireEvent.change(screen.getByTestId('products-search'), { target: { value: 'E2E-5' } });
      expect(rowIds()).toEqual([]);
      expect(screen.getByText(PRODUCTS_NONE_MATCH(3, ['“E2E-5”', 'In Stock', 'Food', 'Seasonal']))).toBeTruthy();
    });

    it('Clear filters takes the tag and the category off, as v2', () => {
      stubStorage();
      sessionState.session = session;
      publishCatalogue(sale({ products: tagged }));
      mountTags();
      pick(organic);
      pickCategory('cat_drinks');
      fireEvent.change(screen.getByTestId('products-search'), { target: { value: 'hat' } });
      press('products-clear-filters');
      expect(chip().textContent).toBe('Tags');
      expect(screen.queryByTestId('products-tags-remove')).toBeNull();
      expect(screen.getByTestId('products-categories').textContent).toBe('Category');
      cleanup();
      mountTags();
      expect(chip().textContent).toBe('Tags');
      expect(screen.getByTestId('products-categories').textContent).toBe('Category');
    });

    it('the cross takes the tag off without opening the list', () => {
      stubStorage();
      sessionState.session = session;
      publishCatalogue(sale({ products: tagged }));
      mountTags();
      expect(screen.queryByTestId('products-tags-remove')).toBeNull();
      pick(organic);
      expect(rowIds()).toEqual(['v1', 'v5']);
      expect(screen.getByTestId('products-tags-remove').getAttribute('aria-label')).toBe('Remove tag');
      press('products-tags-remove');
      press('product-variations-p4');
      expect(rowIds()).toEqual(['p4', 'v1', 'v4a', 'v4b', 'v5']);
      expect(chip().textContent).toBe('Tags');
      expect(screen.queryByTestId('products-tags-remove')).toBeNull();
      expect(screen.queryByTestId('products-tags-menu')).toBeNull();
    });

    it('ignores the category and tag saved by older versions on mount', () => {
      localStorage.setItem('medusapos.products-area.' + session.baseUrl, JSON.stringify({ category: 'cat_food' }));
      localStorage.setItem('medusapos.products-area-tag.' + session.baseUrl, JSON.stringify({ tag: organic.id }));
      sessionState.session = session;
      publishCatalogue(sale({ products: tagged }));
      mountTags();
      expect([screen.getByTestId('products-categories').textContent, chip().textContent]).toEqual(['Category', 'Tags']);
    });

    it('restores the tag only in the same session and counts a tag gone from the catalogue as none', () => {
      sessionState.session = session;
      publishCatalogue(sale({ products: tagged }));
      mountTags();
      pick(organic);
      cleanup();
      mountTags();
      expect(chip().textContent).toBe('Organic');
      expect(rowIds()).toEqual(['v1', 'v5']);
      cleanup();
      clearAreaState();
      mountTags();
      expect(chip().textContent).toBe('Tags');
      cleanup();
      sessionState.session = { ...session, baseUrl: 'https://other.test' };
      publishCatalogue(sale({ baseUrl: sessionState.session.baseUrl, products: tagged }));
      mountTags();
      pick(organic);
      cleanup();
      sessionState.session = session;
      publishCatalogue(sale({ products: tagged }));
      mountTags();
      expect(chip().textContent).toBe('Tags');
      press('product-variations-p4');
      expect(rowIds()).toEqual(['p4', 'v1', 'v4a', 'v4b', 'v5']);
      pick(organic);
      cleanup();
      publishCatalogue(sale({ products: tagged.map((doc) => ({ ...doc, tags: doc.tags?.filter((tag) => tag.id !== organic.id) })) }));
      mountTags();
      expect(chip().textContent).toBe('Tags');
      press('product-variations-p4');
      expect(rowIds()).toEqual(['p4', 'v1', 'v4a', 'v4b', 'v5']);
      expect(footer()).toBe('Showing 3 of 3');
    });

    it('no Tags chip when the catalogue has no tags', () => {
      sessionState.session = session;
      publishCatalogue(sale({ products: categorized }));
      mountTags();
      expect(inStock()).toBeTruthy();
      expect(screen.queryByTestId('products-tags')).toBeNull();
    });

    it('on a phone the chip shows and narrows the two-line list', () => {
      setWindowWidth(390, 844);
      stubStorage();
      sessionState.session = session;
      publishCatalogue(sale({ products: tagged }));
      mountTags();
      pick(organic);
      expect(Array.from(document.querySelectorAll('[data-testid^="product-list-row-"]'))
        .map((row) => row.getAttribute('data-testid'))).toEqual(['product-list-row-v1', 'product-list-row-v5']);
    });

    it('Clear and Refresh clears the chosen tag across visits', () => {
      stubStorage();
      const clearAndRefresh = vi.fn();
      sessionState.session = session;
      publishCatalogue(sale({ products: tagged, sync: vi.fn(), clearAndRefresh }));
      mountTags();
      pick(organic);
      expect(chip().textContent).toBe('Organic');
      expect(rowIds()).toEqual(['v1', 'v5']);
      fireEvent.contextMenu(screen.getByTestId('catalogue-sync'));
      fireEvent.click(screen.getByTestId('catalogue-clear-refresh'));
      expect(clearAndRefresh).toHaveBeenCalledTimes(1);
      expect(chip().textContent).toBe('Tags');
      press('product-variations-p4');
      expect(rowIds()).toEqual(['p4', 'v1', 'v4a', 'v4b', 'v5']);
      cleanup();
      mountTags();
      expect(chip().textContent).toBe('Tags');
    });
  });

  // The Collections pill keeps one choice for the cashier's session.
  describe('the Collections chip', () => {
    const organic = { id: 'tag_organic', value: 'Organic' };
    const seasonal = { id: 'tag_seasonal', value: 'Seasonal' };
    const inStockVariant = (id: string, sku: string) => [{ id, title: 'Default', sku, prices: eur(700), stock: { status: 'in_stock' as const, quantity: 1 } }];
    // Featured: p1 (in stock, Drinks) and p5 (out of stock, Food); Summer: p4; p6 has none; p7's collection has no title.
    const collected: (Doc & { collection_id?: string })[] = [
      { ...categorized[0], tags: [organic], collection_id: 'pcol_featured' },
      { ...categorized[1], tags: [seasonal], collection_id: 'pcol_summer' },
      { id: 'p5', title: 'E2E product 5', categories: [{ id: 'cat_food', name: 'Food' }], tags: [seasonal, organic],
        collection_id: 'pcol_featured', variants: [
          { id: 'v5', title: 'Default', sku: 'E2E-5', prices: eur(500), stock: { status: 'out_of_stock', quantity: 0 } }] },
      { id: 'p6', title: 'E2E product 6', variants: inStockVariant('v6', 'E2E-6') },
      { id: 'p7', title: 'E2E product 7', collection_id: 'pcol_untitled', variants: inStockVariant('v7', 'E2E-7') },
    ];
    // Storage on Expanded rows with the store's cached pricing (its publishable key) unless `cached` is false, and a
    // fetch answering the store's collections with `status`.
    const stub = ({ cached = true, status = 200 } = {}) => {
      const data = new Map<string, string>([EXPANDED_ROWS]);
      if (cached) data.set(`medusapos.pricing.${session.baseUrl}`, JSON.stringify(pricing));
      vi.stubGlobal('localStorage', { getItem: (key: string) => data.get(key) ?? null,
        setItem: (key: string, value: string) => { data.set(key, value); }, removeItem: (key: string) => { data.delete(key); } });
      const fetchMock = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => !String(input).includes('/store/collections')
        ? new Response('{}', { status: 404 })
        : status === 200 ? new Response(JSON.stringify({ collections: [{ id: 'pcol_featured', title: 'Featured' },
          { id: 'pcol_summer', title: 'Summer' }] }), { status: 200 }) : new Response('{}', { status }));
      vi.stubGlobal('fetch', fetchMock);
      return fetchMock;
    };
    const collectionReads = (fetchMock: ReturnType<typeof stub>) =>
      fetchMock.mock.calls.filter(([input]) => String(input).includes('/store/collections'));
    // The collection list renders in a portal; the chip shows once the titles are read.
    const mountCollections = async () => {
      await act(async () => { render(<><ProductsAreaScreen /><PortalHost /></>); });
    };
    const chip = () => screen.getByTestId('products-collections');
    const footer = () => screen.getByTestId('products-footer').textContent;
    const menuIds = () => Array.from(within(screen.getByTestId('products-collections-menu')).queryAllByRole('radio'))
      .map((item) => item.getAttribute('data-testid'));
    const pick = (id: string) => {
      press('products-collections');
      press(`products-collection-${id}`);
    };
    const search = (value: string) => fireEvent.change(screen.getByTestId('products-search'), { target: { value } });

    it('Clear all shows at two filters and turns every filter off, keeping the search (R1)', async () => {
      stub();
      sessionState.session = session;
      publishCatalogue(sale({ products: collected }));
      await mountCollections();
      await screen.findByTestId('products-collections');
      press('filter-chip-onSale');
      expect(screen.queryByTestId('products-filter-clear-all')).toBeNull();
      pick('pcol_featured');
      expect(within(screen.getByTestId('products-filter-row')).getByTestId('products-filter-clear-all').textContent).toBe('Clear all');
      pickCategory('cat_drinks');
      press('products-tags');
      press(`products-tag-${organic.id}`);
      pickStock('in_stock');
      search('E2E-4');
      press('products-filter-clear-all');
      expect(screen.getByTestId('filter-chip-onSale').getAttribute('aria-pressed')).toBe('false');
      expectStock(null);
      expect(chip().textContent).toBe('Collections');
      expect(screen.getByTestId('products-tags').textContent).toBe('Tags');
      expect(screen.getByTestId('products-categories').textContent).toBe('Category');
      expect((screen.getByTestId('products-search') as HTMLInputElement).value).toBe('E2E-4');
      expect(screen.queryByTestId('products-filter-clear-all')).toBeNull();
      cleanup();
      await mountCollections();
      expect(screen.getByTestId('products-tags').textContent).toBe('Tags');
      expect(screen.getByTestId('products-categories').textContent).toBe('Category');
    });

    it('hides the Collection column by default even when collection titles are known', async () => {
      stub();
      sessionState.session = session;
      publishCatalogue(sale({ products: collected }));
      await mountCollections();
      await screen.findByTestId('products-collections');
      expect(screen.queryByRole('columnheader', { name: 'Collection' })).toBeNull();
    });

    it('shows unsortable Collection titles on products only and filters without opening the product', async () => {
      stub();
      localStorage.setItem('medusapos.products-area-columns.https://store.test', JSON.stringify({ collection: true }));
      sessionState.session = session;
      publishCatalogue(sale({ products: collected }));
      await mountCollections();
      await screen.findByTestId('products-collections');
      const header = screen.getByRole('columnheader', { name: 'Collection' });
      expect(within(header).queryByRole('button')).toBeNull();
      const index = screen.getAllByRole('columnheader').indexOf(header);
      const cell = (row: string) => within(screen.getByTestId(`product-row-${row}`)).getAllByRole('cell')[index];
      expect(within(cell('v1')).getByTestId('product-collection-v1-pcol_featured').textContent).toBe('Featured');
      expect(cell('v6').textContent).toBe('');
      expect(cell('v7').textContent).toBe('');
      expect(within(cell('p4')).getByRole('button', { name: 'Summer' })).toBe(screen.getByTestId('product-collection-p4-pcol_summer'));
      press('product-collection-p4-pcol_summer');
      expect(chip().getAttribute('aria-label')).toBe('Collection: Summer');
      expect(rowIds()).toEqual(['p4']);
      expect(screen.queryByTestId('product-edit-sheet')).toBeNull();
      press('product-variations-p4');
      expect(cell('v4a').textContent).toBe('');
    });

    it('the Collections chip leads with the folder icon and no check', async () => {
      stub();
      sessionState.session = session;
      publishCatalogue(sale({ products: collected }));
      await mountCollections();
      const collections = within(await screen.findByTestId('products-collections'));
      expect(collections.getByTestId('products-collections-icon-folder')).toBeTruthy();
      expect(collections.queryByTestId('products-collections-icon-check')).toBeNull();
    });

    it("reads the catalogue's collection titles with the cached key, lists the titled ones, and a pick narrows the rows", async () => {
      const fetchMock = stub();
      sessionState.session = session;
      publishCatalogue(sale({ products: collected }));
      await mountCollections();
      expect((await screen.findByTestId('products-collections')).textContent).toBe('Collections');
      expect(chip().getAttribute('aria-label')).toBe('Collections');
      const reads = collectionReads(fetchMock);
      expect(reads).toHaveLength(1);
      const [input, init] = reads[0];
      expect(String(input).startsWith('https://store.test/store/collections?')).toBe(true);
      expect(new URL(String(input)).searchParams.getAll('id[]')).toEqual(['pcol_featured', 'pcol_summer', 'pcol_untitled']);
      expect(new Headers(init?.headers).get('x-publishable-api-key')).toBe('pk_1');
      press('products-collections');
      expect(document.activeElement).toBe(screen.getByTestId('products-collections-search'));
      expect(menuIds()).toEqual(['products-collection-pcol_featured', 'products-collection-pcol_summer']);
      press('products-collection-pcol_featured');
      expect(screen.queryByTestId('products-collections-menu')).toBeNull();
      expect(rowIds()).toEqual(['v1', 'v5']);
      expect(chip().textContent).toBe('Featured');
      expect(chip().getAttribute('aria-label')).toBe('Collection: Featured');
      expect(footer()).toBe('Showing 2 of 5');
    });

    it("draws exactly the bar's In Stock and On Sale pills, then the Category, Tags and Collections chips", async () => {
      stub();
      sessionState.session = session;
      publishCatalogue(sale({ products: collected }));
      await mountCollections();
      await screen.findByTestId('products-collections');
      const pills = Array.from(document.querySelectorAll('[data-testid^="filter-chip-"]'))
        .map((el) => (el as HTMLElement).dataset.testid!).filter((id) => !/-(remove|menu|search)$/.test(id));
      expect(pills).toEqual(['filter-chip-group-stock', 'filter-chip-onSale']);
      pills.push('products-categories');
      expect(pills.map((id) => screen.getByTestId(id).textContent)).toEqual(['In Stock', 'On Sale', 'Category']);
      const row = [...pills, 'products-tags', 'products-collections'].map((id) => screen.getByTestId(id));
      row.slice(1).forEach((el, i) => expect(row[i].compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy());
    });

    it('draws icons inside the stock and sale pills and the folder on Category and Tags', async () => {
      stub();
      sessionState.session = session;
      publishCatalogue(sale({ products: collected }));
      await mountCollections();
      for (const chip of ['onSale', 'group-stock']) {
        const pill = await screen.findByTestId(`filter-chip-${chip}`);
        expect(within(pill).getByTestId(`chip-icon-${chip}`).querySelector('svg')).not.toBeNull();
      }
      expect(screen.getByTestId('products-categories').textContent).toBe('Category');
      for (const id of ['products-categories', 'products-tags']) {
        expect(within(screen.getByTestId(id)).getByTestId(`${id}-icon-folder`).querySelector('svg')).not.toBeNull();
      }
    });

    it('keeps all five filter pills inside the same scroll row', async () => {
      stub();
      sessionState.session = session;
      publishCatalogue(sale({ products: collected }));
      await mountCollections();
      await screen.findByTestId('products-collections');
      const row = screen.getByTestId('products-filter-row');
      for (const id of ['filter-chip-onSale', 'products-categories', 'filter-chip-group-stock', 'products-tags', 'products-collections']) {
        expect(row.contains(screen.getByTestId(id))).toBe(true);
      }
    });

    it('narrows together with In stock and the search, and the Tags chip still narrows alone', async () => {
      stub();
      sessionState.session = session;
      publishCatalogue(sale({ products: collected }));
      await mountCollections();
      await screen.findByTestId('products-collections');
      pick('pcol_featured');
      expect(rowIds()).toEqual(['v1', 'v5']);
      expect(footer()).toBe('Showing 2 of 5');
      search('E2E-5');
      expect(rowIds()).toEqual(['v5']);
      expect(footer()).toBe('Showing 1 of 5');
      search('');
      pickStock('in_stock');
      expect(rowIds()).toEqual(['v1']);
      expect(footer()).toBe('Showing 1 of 5');
      press('filter-chip-group-stock-remove');
      press('products-collections-remove');
      press('products-tags');
      press('products-tag-tag_seasonal');
      expect(rowIds()).toEqual(['p4', 'v5']);
      expect(screen.getByTestId('products-tags').getAttribute('aria-label')).toBe('Tag: Seasonal');
      expect(chip().textContent).toBe('Collections');
      expect(footer()).toBe('Showing 2 of 5');
    });

    it('says no product matches the search, else none in the collection when In stock empties it', async () => {
      stub();
      sessionState.session = session;
      publishCatalogue(sale({ products: collected }));
      await mountCollections();
      await screen.findByTestId('products-collections');
      pick('pcol_featured');
      search('E2E-4');
      expect(rowIds()).toEqual([]);
      expect(screen.getByText(PRODUCTS_NONE_MATCH(5, ['“E2E-4”', 'Featured']))).toBeTruthy();
      expect(screen.queryByText(PRODUCTS_NONE_MATCH(5, ['Featured']))).toBeNull();
      search('');
      pickCategory('cat_food');
      expect(rowIds()).toEqual(['v5']);
      pickStock('in_stock');
      expect(rowIds()).toEqual([]);
      expect(screen.getByText(PRODUCTS_NONE_MATCH(5, ['In Stock', 'Food', 'Featured']))).toBeTruthy();
    });

    it('the cross removes the collection and a new pick survives remount until cleared', async () => {
      stub();
      sessionState.session = session;
      publishCatalogue(sale({ products: collected }));
      await mountCollections();
      await screen.findByTestId('products-collections');
      expect(screen.queryByTestId('products-collections-remove')).toBeNull();
      pick('pcol_featured');
      expect(rowIds()).toEqual(['v1', 'v5']);
      expect(screen.getByTestId('products-collections-remove').getAttribute('aria-label')).toBe('Remove collection');
      press('products-collections-remove');
      expect(rowIds()).toEqual(['p4', 'v1', 'v5', 'v6', 'v7']);
      expect(chip().textContent).toBe('Collections');
      expect(screen.queryByTestId('products-collections-remove')).toBeNull();
      expect(screen.queryByTestId('products-collections-menu')).toBeNull();
      pick('pcol_featured');
      cleanup();
      await mountCollections();
      expect(chip().textContent).toBe('Featured');
      expect(rowIds()).toEqual(['v1', 'v5']);
      cleanup();
      clearAreaState();
      await mountCollections();
      expect((await screen.findByTestId('products-collections')).textContent).toBe('Collections');
      expect(rowIds()).toEqual(['p4', 'v1', 'v5', 'v6', 'v7']);
      expect(footer()).toBe('Showing 5 of 5');
    });

    it('no chip and no read when no product has a collection or no key is cached, and no chip when the read is refused', async () => {
      let fetchMock = stub();
      sessionState.session = session;
      publishCatalogue(sale({ products: collected.map((doc) => ({ ...doc, collection_id: undefined })) }));
      await mountCollections();
      expect(screen.getByTestId('products-tags')).toBeTruthy();
      expect(screen.queryByTestId('products-collections')).toBeNull();
      expect(collectionReads(fetchMock)).toEqual([]);
      cleanup();
      fetchMock = stub({ cached: false });
      publishCatalogue(sale({ products: collected }));
      await mountCollections();
      expect(screen.getByTestId('products-tags')).toBeTruthy();
      expect(screen.queryByTestId('products-collections')).toBeNull();
      expect(collectionReads(fetchMock)).toEqual([]);
      cleanup();
      fetchMock = stub({ status: 403 });
      await mountCollections();
      await vi.waitFor(() => expect(collectionReads(fetchMock)).toHaveLength(1));
      await act(async () => {});
      expect(screen.getByTestId('products-tags')).toBeTruthy();
      expect(screen.queryByTestId('products-collections')).toBeNull();
    });
  });

  // The On Sale chip keeps the choice for the cashier's session.
  describe('the On sale chip', () => {
    const organic = { id: 'tag_organic', value: 'Organic' };
    const seasonal = { id: 'tag_seasonal', value: 'Seasonal' };
    const onSale = (base: number, sale: number) => [...eur(base), { amount: sale, currency: 'EUR', kind: 'sale' as const }];
    // On sale: v1 (in stock), v4b (backorder) and v5 (out of stock); v4a is base-only.
    const saleDocs: Doc[] = [
      { ...categorized[0], tags: [organic], variants: [{ ...products[0].variants[0], prices: onSale(1000, 800) }] },
      { ...categorized[1], tags: [seasonal], variants: [products[1].variants[0], { ...products[1].variants[1], prices: onSale(2500, 2000) }] },
      { id: 'p5', title: 'E2E product 5', categories: [{ id: 'cat_food', name: 'Food' }], tags: [organic], variants: [
        { id: 'v5', title: 'Default', sku: 'E2E-5', prices: onSale(500, 400), stock: { status: 'out_of_stock', quantity: 0 } }] },
    ];
    // The tag list renders in a portal.
    const mountSale = () => render(<><ProductsAreaScreen /><PortalHost /></>);
    const chip = () => screen.getByTestId('filter-chip-onSale');
    const footer = () => screen.getByTestId('products-footer').textContent;

    it('sits between In Stock and Category and keeps every variant of products on sale', () => {
      stubStorage();
      sessionState.session = session;
      publishCatalogue(sale({ products: saleDocs }));
      mountSale();
      expect(chip().textContent).toBe('On Sale');
      expect(inStock().compareDocumentPosition(chip()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(chip().compareDocumentPosition(screen.getByTestId('products-categories')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(chip().getAttribute('aria-pressed')).toBe('false');
      press('product-variations-p4');
      expect(rowIds()).toEqual(['p4', 'v1', 'v4a', 'v4b', 'v5']);
      expect(screen.getByTestId('product-sale-price-v4a').textContent).toBe('–');
      expect(screen.getByTestId('product-sale-price-v4b').textContent).toBe('€20.00');
      expect(screen.getByTestId('product-sale-price-p4').textContent).toBe('€20.00');
      press('filter-chip-onSale');
      expect(chip().getAttribute('aria-pressed')).toBe('true');
      expect(rowIds()).toEqual(['p4', 'v1', 'v4a', 'v4b', 'v5']);
      press('filter-chip-onSale');
      expect(chip().getAttribute('aria-pressed')).toBe('false');
      expect(rowIds()).toEqual(['p4', 'v1', 'v4a', 'v4b', 'v5']);
    });

    it('narrows together with In stock, the category, the tag and the search; the footer counts n of the catalogue', () => {
      stubStorage();
      sessionState.session = session;
      publishCatalogue(sale({ products: saleDocs }));
      mountSale();
      press('filter-chip-onSale');
      expect(footer()).toBe('Showing 3 of 3');
      pickStock('in_stock');
      expect(rowIds()).toEqual(['p4', 'v1']);
      expect(footer()).toBe('Showing 2 of 3');
      press('filter-chip-group-stock-remove');
      pickCategory('cat_food');
      press('product-variations-p4');
      expect(rowIds()).toEqual(['p4', 'v4a', 'v4b', 'v5']);
      expect(footer()).toBe('Showing 2 of 3');
      press('products-tags');
      press(`products-tag-${seasonal.id}`);
      expect(rowIds()).toEqual(['p4', 'v4a', 'v4b']);
      expect(footer()).toBe('Showing 1 of 3');
      fireEvent.change(screen.getByTestId('products-search'), { target: { value: 'E2E-5' } });
      expect(rowIds()).toEqual([]);
      expect(footer()).toBe('Showing 0 of 3');
    });

    it('stays pressed on remount until cleared, then shows every row', () => {
      stubStorage();
      sessionState.session = session;
      publishCatalogue(sale({ products: saleDocs }));
      mountSale();
      press('filter-chip-onSale');
      press('product-variations-p4');
      expect(rowIds()).toEqual(['p4', 'v1', 'v4a', 'v4b', 'v5']);
      cleanup();
      mountSale();
      expect(chip().getAttribute('aria-pressed')).toBe('true');
      press('product-variations-p4');
      expect(rowIds()).toEqual(['p4', 'v1', 'v4a', 'v4b', 'v5']);
      cleanup();
      clearAreaState();
      mountSale();
      expect(chip().getAttribute('aria-pressed')).toBe('false');
      press('product-variations-p4');
      expect(rowIds()).toEqual(['p4', 'v1', 'v4a', 'v4b', 'v5']);
    });

    it('shows no matches without a sale or for a missing search, and keeps in-stock siblings of sale variants', () => {
      sessionState.session = session;
      publishCatalogue(sale());
      mount();
      expect(chip()).toBeTruthy();
      press('filter-chip-onSale');
      expect(rowIds()).toEqual([]);
      expect(screen.getByText(PRODUCTS_NONE_MATCH(2, ['On Sale']))).toBeTruthy();
      cleanup();
      act(() => withdrawCatalogue('sale'));
      publishCatalogue(sale({ products: [{ ...products[1], variants: [products[1].variants[0],
        { ...products[1].variants[1], prices: onSale(2500, 2000) }] }] }));
      // On Sale is still on from the first visit.
      mount();
      press('product-variations-p4');
      expect(rowIds()).toEqual(['p4', 'v4a', 'v4b']);
      pickStock('in_stock');
      expect(rowIds()).toEqual(['p4', 'v4a']);
      expect(footer()).toBe('Showing 1 of 1');
      fireEvent.change(screen.getByTestId('products-search'), { target: { value: 'hat' } });
      expect(screen.getByText(PRODUCTS_NONE_MATCH(1, ['“hat”', 'In Stock', 'On Sale']))).toBeTruthy();
    });

    it('on a phone the chip keeps both variants in the two-line list', () => {
      setWindowWidth(390, 844);
      stubStorage();
      sessionState.session = session;
      publishCatalogue(sale({ products: saleDocs }));
      mountSale();
      press('filter-chip-onSale');
      press('product-variations-p4');
      expect(Array.from(document.querySelectorAll('[data-testid^="product-list-row-"]')).map((row) => row.getAttribute('data-testid')))
        .toEqual(['product-list-row-v1', 'product-list-row-p4', 'product-list-row-v4a', 'product-list-row-v4b', 'product-list-row-v5']);
    });

    it('Clear and Refresh on the screen\'s own read turns On sale off', async () => {
      const clearAndRefresh = vi.fn();
      vi.mocked(useReplicatedProducts).mockReturnValue(replicated({ products: medusaProducts, state: 'synced', syncNow: vi.fn(),
        clearAndRefresh }));
      sessionState.session = session;
      // The menu renders in a portal.
      await act(async () => { render(<><ProductsAreaScreen /><PortalHost /></>); });
      press('filter-chip-onSale');
      expect(chip().getAttribute('aria-pressed')).toBe('true');
      fireEvent.contextMenu(screen.getByTestId('catalogue-sync'));
      fireEvent.click(screen.getByTestId('catalogue-clear-refresh'));
      expect(clearAndRefresh).toHaveBeenCalledTimes(1);
      expect(chip().getAttribute('aria-pressed')).toBe('false');
    });
  });
});

describe('the header', () => {
  it('on a wide window there is no title bar; the main landmark is named Products', () => {
    sessionState.session = session;
    publishCatalogue(sale());
    setWindowWidth(1024, 768);
    render(<AppFrame signedIn><ProductsAreaScreen /></AppFrame>);
    const header = screen.getByTestId('header-left');
    expect(header.dataset.headerShown).toBe('false');
    expect(header.dataset.title).toBe('Products');
    expect(screen.queryByTestId('frame-menu')).toBeNull();
    expect(screen.getByRole('main', { name: 'Products' }).contains(screen.getByTestId('products-search'))).toBe(true);
  });

  it('on a phone the header stays, with the frame\'s Menu', () => {
    sessionState.session = session;
    publishCatalogue(sale());
    setWindowWidth(390, 844);
    render(<AppFrame signedIn><ProductsAreaScreen /></AppFrame>);
    const header = screen.getByTestId('header-left');
    expect(header.dataset.headerShown).toBe('true');
    expect(header.contains(screen.getByTestId('frame-menu'))).toBe(true);
  });
  it('the account avatar ends the search row on a wide window and is the header\'s right button on a phone (row 14a)', () => {
    const open = vi.fn();
    const mountFramed = () => render(<AppFrame signedIn><AccountPublisher open={open} /><ProductsAreaScreen /></AppFrame>);
    sessionState.session = session;
    publishCatalogue(sale());
    setWindowWidth(1024, 768);
    const { unmount } = mountFramed();
    const avatar = screen.getByTestId('area-user-menu');
    expect(screen.getByRole('main', { name: 'Products' }).contains(avatar)).toBe(true);
    expect(avatar.parentElement!.contains(screen.getByTestId('products-search'))).toBe(true);
    expect(avatar.parentElement!.lastElementChild).toBe(avatar);
    fireEvent.click(avatar);
    expect(open).toHaveBeenCalledOnce();
    unmount();
    setWindowWidth(390, 844);
    mountFramed();
    const phoneAvatar = screen.getByTestId('area-user-menu');
    expect(screen.getByRole('main', { name: 'Products' }).contains(phoneAvatar)).toBe(false);
    expect(screen.getByTestId('header-right').contains(phoneAvatar)).toBe(true);
  });

});

describe('on a phone', () => {
  beforeEach(() => setWindowWidth(390, 844));
  const listRows = () => Array.from(document.querySelectorAll('[data-testid^="product-list-row-"]'));
  const listRowIds = () => listRows().map((row) => row.getAttribute('data-testid')!.replace('product-list-row-', ''));
  const texts = (id: string) => within(screen.getByTestId(`product-list-row-${id}`)).getAllByText(/./).map((node) => node.textContent);
  const openP4 = () => fireEvent.click(screen.getByTestId('product-variations-p4'));

  it.each([390, 599, 600, 767])('at %i px lists two-line rows instead of the table, by name ascending', (width) => {
    setWindowWidth(width, 844);
    sessionState.session = session;
    const reversed = [{ ...products[1], variants: [...products[1].variants].reverse() }, products[0]];
    publishCatalogue(sale({ products: reversed }));
    mount();
    expect(screen.getByTestId('products-list')).toBeTruthy();
    expect(screen.queryByTestId('products-table')).toBeNull();
    openP4();
    expect(listRowIds()).toEqual(['v1', 'p4', 'v4b', 'v4a']);
    expect(texts('v1')).toEqual(['E2E product 1', 'E2E-1', '€10.00', '5 · In stock']);
    expect(texts('v4b')).toEqual(['B', 'E2E-4B', '€25.00', 'On backorder']);
    const productName = within(screen.getByTestId('product-list-row-p4')).getByText('E2E product 4');
    const singleVariantLabel = within(screen.getByTestId('product-list-row-v1')).getByText('E2E product 1');
    const sku = within(screen.getByTestId('product-list-row-v1')).getByText('E2E-1');
    expect(getComputedStyle(productName).whiteSpace).toBe('nowrap');
    expect(getComputedStyle(singleVariantLabel).whiteSpace).toBe('nowrap');
    expect(getComputedStyle(sku).whiteSpace).toBe('nowrap');
  });

  it('lists the rows in the sort saved from the wide table, as v2', () => {
    localStorage.setItem('medusapos.products-sort.https://store.test', JSON.stringify({ field: 'name', dir: 'desc' }));
    sessionState.session = session;
    publishCatalogue(sale());
    mount();
    expect(listRowIds()).toEqual(['p4', 'v1']);
  });

  it('P4: keeps product and variation photos cropped to 40px squares', () => {
    sessionState.session = session;
    publishCatalogue(sale({ traits: { ...traits, getImageUrl: () => 'https://store.test/photo.jpg' } }));
    mount();
    openP4();
    for (const id of ['v1', 'p4', 'v4a']) {
      const photo = screen.getByTestId(`product-image-${id}`);
      expect(photo.style.width).toBe('40px');
      expect(photo.style.height).toBe('40px');
      expect(getComputedStyle(photo.firstElementChild!).backgroundSize).toBe('cover');
    }
  });

  // v2's phone row starts with the product's image tile while the Image column is on (its default).
  it('starts each row with a 40px square placeholder when there is no image', () => {
    sessionState.session = session;
    publishCatalogue(sale());
    mount();
    openP4();
    expect(listRowIds()).toEqual(['v1', 'p4', 'v4a', 'v4b']);
    for (const id of listRowIds()) {
      const tile = within(screen.getByTestId(`product-list-row-${id}`)).getByTestId(`product-image-placeholder-${id}`);
      expect(tile).toBeTruthy();
      expect(tile.style.width).toBe('40px');
      expect(tile.style.height).toBe('40px');
    }
  });

  it('shows the sliders button in the search row', () => {
    sessionState.session = session;
    publishCatalogue(sale());
    mount();
    expect(screen.getByTestId('products-settings-button').parentElement!.contains(screen.getByTestId('products-search'))).toBe(true);
  });

  it('its Product Settings sheet holds only Image, Variations, Restore and Close', () => {
    sessionState.session = session;
    publishCatalogue(sale());
    mount();
    fireEvent.click(screen.getByTestId('products-settings-button'));
    const sheet = screen.getByTestId('products-settings-sheet');
    const controls = within(sheet);
    const image = controls.getByTestId('products-settings-column-image');
    expect(controls.getByRole('switch', { name: 'Image' })).toBe(image);
    expect(image.getAttribute('aria-checked')).toBe('true');
    expect(sheet.querySelectorAll('[role="switch"]')).toHaveLength(1);
    for (const id of ['variations-list', 'variations-popover', 'restore', 'close']) {
      expect(controls.getByTestId(`products-settings-${id}`)).toBeTruthy();
    }
    for (const id of ['drag-name', 'product', 'column-sku']) {
      expect(controls.queryByTestId(`products-settings-${id}`)).toBeNull();
    }
    expect(sheet.textContent).not.toContain('Columns');
  });

  it('Image off drops the row thumbnails, and Restore brings them back', () => {
    sessionState.session = session;
    publishCatalogue(sale());
    mount();
    openP4();
    fireEvent.click(screen.getByTestId('products-settings-button'));
    fireEvent.click(screen.getByTestId('products-settings-column-image'));
    fireEvent.click(screen.getByTestId('products-settings-close'));
    expect(listRowIds()).toEqual(['v1', 'p4', 'v4a', 'v4b']);
    for (const id of listRowIds()) {
      const row = within(screen.getByTestId(`product-list-row-${id}`));
      expect(row.queryByTestId(`product-image-placeholder-${id}`)).toBeNull();
      expect(row.queryByTestId(`product-image-${id}`)).toBeNull();
    }
    fireEvent.click(screen.getByTestId('products-settings-button'));
    fireEvent.click(screen.getByTestId('products-settings-restore'));
    fireEvent.click(screen.getByTestId('products-settings-close'));
    for (const id of ['v1', 'p4', 'v4a', 'v4b']) {
      expect(within(screen.getByTestId(`product-list-row-${id}`)).getByTestId(`product-image-placeholder-${id}`)).toBeTruthy();
    }
  });

  it('restores and saves Name ascending after sorting the table by Price', () => {
    setWindowWidth(1024, 768);
    sessionState.session = session;
    publishCatalogue(sale());
    mount();
    press('product-table-sort-price');
    press('product-table-sort-price');
    expect(order()).toEqual(['product-row-p4', 'product-row-v1']);
    press('products-settings-button');
    press('products-settings-restore');
    expect(order()).toEqual(['product-row-v1', 'product-row-p4']);
    expect(JSON.parse(localStorage.getItem('medusapos.products-sort.' + session.baseUrl)!)).toEqual({ field: 'name', dir: 'asc' });
  });

  it('rows are not press targets and each carries a button to open its product or variation', () => {
    sessionState.session = session;
    publishCatalogue(sale());
    mount();
    openP4();
    expect(listRows()).toHaveLength(4);
    for (const [id, buttons] of Object.entries({ v1: ['product-open-v1'], p4: ['product-variations-p4', 'product-open-p4'],
      v4a: ['product-open-v4a'], v4b: ['product-open-v4b'] })) {
      const row = screen.getByTestId(`product-list-row-${id}`);
      expect(row.closest('button, [role="button"]')).toBeNull();
      expect(within(row).queryAllByRole('button').map((button) => button.getAttribute('data-testid'))).toEqual(buttons);
      const target = within(row).getByTestId(`product-row-press-${id}`);
      const key = Object.keys(target).find((name) => name.startsWith('__reactFiber$'))!;
      type Fiber = { return: Fiber; memoizedProps: { className?: string } };
      let fiber = (target as unknown as Record<string, Fiber>)[key].return;
      while (!fiber.memoizedProps.className) fiber = fiber.return;
      expect(fiber.memoizedProps.className.split(' ')).toEqual(expect.arrayContaining(['items-center', 'border-b-0']));
    }
  });

  it('narrows with the search and the In Stock pill, and says when nothing matches', () => {
    sessionState.session = session;
    publishCatalogue(sale());
    mount();
    fireEvent.change(screen.getByTestId('products-search'), { target: { value: 'E2E-4B' } });
    expect(listRowIds()).toEqual(['p4', 'v4b']);
    fireEvent.change(screen.getByTestId('products-search'), { target: { value: 'hat' } });
    expect(listRowIds()).toEqual([]);
    expect(screen.getByText(PRODUCTS_NONE_MATCH(2, ['“hat”']))).toBeTruthy();
    fireEvent.change(screen.getByTestId('products-search'), { target: { value: '' } });
    pickStock('in_stock');
    openP4();
    expect(listRowIds()).toEqual(['v1', 'p4', 'v4a']);
  });

  it('shows the table from 768 px wide', () => {
    sessionState.session = session;
    publishCatalogue(sale());
    setWindowWidth(768, 800);
    mount();
    expect(screen.getByTestId('products-table')).toBeTruthy();
    expect(screen.queryByTestId('products-list')).toBeNull();
  });
});

// v2: "On the Products and Orders screens, a scan goes into that screen's search box instead".
describe('a barcode scan', () => {
  const scanner = { ...DEFAULT_SCANNER_SETTINGS, prefix: '#', suffix: '!', playSound: true };
  const rowIds = () => Array.from(document.querySelectorAll('[data-testid^="product-row-"]'))
    .map((row) => row.getAttribute('data-testid')!.replace('product-row-', ''));
  const box = () => screen.getByTestId('products-search') as HTMLInputElement;
  const mountWith = (settings: typeof scanner, renderScreen = mount) => {
    const data = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => { data.set(key, value); }, removeItem: (key: string) => { data.delete(key); } });
    saveScannerSettings(localStorage, session.baseUrl, settings);
    sessionState.session = session;
    publishCatalogue(sale());
    renderScreen();
  };
  // Types `raw` into the focused box `gapMs` apart, the field's value following each key as a real one does, then Enter.
  const typeInBox = (raw: string, gapMs: number) => {
    let t = 1_000;
    for (const key of Array.from(raw)) {
      vi.setSystemTime(t); t += gapMs;
      fireEvent.keyDown(box(), { key });
      fireEvent.change(box(), { target: { value: box().value + key } });
    }
    vi.setSystemTime(t);
    fireEvent.keyDown(box(), { key: 'Enter' });
  };
  // A wedge scan with nothing editable focused: keys land on the body.
  const scanOnBody = (raw: string) => {
    let t = 1_000;
    for (const key of [...Array.from(raw), 'Enter']) { vi.setSystemTime(t); t += 10; fireEvent.keyDown(document.body, { key }); }
    act(() => { vi.advanceTimersByTime(150); });
  };

  const tones = () => vi.mocked(playScanTone).mock.calls.map(([, outcome]) => outcome);

  beforeEach(() => { vi.useFakeTimers(); vi.mocked(playScanTone).mockClear(); });
  afterEach(() => vi.useRealTimers());

  it('typed into the search box puts the bare code in the box, filters the table and beeps', () => {
    mountWith(scanner);
    typeInBox('#E2E-4B!', 10);
    expect(box().value).toBe('E2E-4B');
    expect(rowIds()).toEqual(['p4', 'v4b']);
    expect(vi.mocked(playScanTone).mock.calls).toEqual([[scanner.soundTheme, 'success', scanner.soundVolume]]);
    const toast = within(screen.getByTestId('scan-toast'));
    expect(toast.getByText('Barcode scanned: E2E-4B')).toBeTruthy();
    expect(toast.getByText('1 product matches')).toBeTruthy();
    expect(screen.getByTestId('products-footer').textContent).toBe('Showing 1 of 2');
  });

  it('warns on a short wedge scan without replacing the search or beeping', () => {
    mountWith(scanner);
    fireEvent.change(box(), { target: { value: 'shirt' } });
    scanOnBody('#12!');
    expect(screen.getByText('Barcode scanned: 12')).toBeTruthy();
    expect(screen.getByText('Barcode must be at least 3 characters long')).toBeTruthy();
    expect(box().value).toBe('shirt');
    expect(playScanTone).not.toHaveBeenCalled();
  });

  it('with nothing focused fills the box the same way', () => {
    mountWith(scanner);
    scanOnBody('#E2E-4B!');
    expect(box().value).toBe('E2E-4B');
    expect(rowIds()).toEqual(['p4', 'v4b']);
    expect(vi.mocked(playScanTone).mock.calls).toEqual([[scanner.soundTheme, 'success', scanner.soundVolume]]);
    const toast = within(screen.getByTestId('scan-toast'));
    expect(toast.getByText('Barcode scanned: E2E-4B')).toBeTruthy();
    expect(toast.getByText('1 product matches')).toBeTruthy();
    act(() => { vi.advanceTimersByTime(SCAN_TOAST_MS); });
    expect(screen.queryByTestId('scan-toast')).toBeNull();
  });

  it('goes to sign-in when the session ends while Products is open', () => {
    sessionState.session = session;
    publishCatalogue(sale());
    const view = mount();
    expect(screen.queryByText('redirect:/login')).toBeNull();
    sessionState.session = null;
    view.rerender(<><ProductsAreaScreen /><PortalHost /></>);
    expect(screen.getByText('redirect:/login')).toBeTruthy();
  });

  it('ignores a wedge scan until the product sheet closes', () => {
    mountWith(scanner, () => {
      publishCatalogue(sale({ products: medusaProducts, traits: medusaProductTraits }));
      return mount();
    });
    fireEvent.change(box(), { target: { value: 'E2E-1' } });
    press('product-open-v1');
    expect(screen.getByTestId('product-edit-sheet')).toBeTruthy();
    scanOnBody('#E2E-4B!');
    expect(box().value).toBe('E2E-1');
    expect(screen.queryByTestId('scan-toast')).toBeNull();
    expect(playScanTone).not.toHaveBeenCalled();
    press('product-edit-sheet-close');
    expect(screen.queryByTestId('product-edit-sheet')).toBeNull();
    scanOnBody('#E2E-4B!');
    expect(box().value).toBe('E2E-4B');
    expect(screen.getByTestId('scan-toast')).toBeTruthy();
    expect(playScanTone).toHaveBeenCalledOnce();
  });

  it('puts a device scan into the box, filters the rows and shows the match count', () => {
    const hub: { current?: ReturnType<typeof useScanHub> } = {};
    function HubProbe() { hub.current = useScanHub(); return null; }
    mountWith(scanner, () => render(<ScanHubProvider profiles={{ read: async () => [], save: async () => {} }}
      settings={{ prefix: '', suffix: '', minChars: 3 }}><HubProbe /><ProductsAreaScreen /></ScanHubProvider>));
    act(() => { hub.current!.emit({ code: 'E2E-4B', source: { kind: 'hid-pos' }, timestamp: Date.now() }); });
    expect(box().value).toBe('E2E-4B');
    expect(rowIds()).toEqual(['p4', 'v4b']);
    const toast = within(screen.getByTestId('scan-toast'));
    expect(toast.getByText('Barcode scanned: E2E-4B')).toBeTruthy();
    expect(toast.getByText('1 product matches')).toBeTruthy();
  });

  it('counts the exact SKU once while the table also shows the longer SKU', () => {
    mountWith(scanner);
    scanOnBody('#E2E-4!');
    expect(rowIds()).toEqual(['p4', 'v4a', 'v4b']);
    expect(within(screen.getByTestId('scan-toast')).getByText('1 product matches')).toBeTruthy();
  });

  it('counts a matching SKU hidden by the stock filter', () => {
    mountWith(scanner);
    pickStock('in_stock');
    scanOnBody('#E2E-4B!');
    expect(rowIds()).toEqual([]);
    expect(within(screen.getByTestId('scan-toast')).getByText('1 product matches')).toBeTruthy();
  });

  it('reports no matches for a partial SKU while still filtering the rows', () => {
    mountWith(scanner);
    scanOnBody('#2E-4B!');
    expect(box().value).toBe('2E-4B');
    expect(rowIds()).toEqual(['p4', 'v4b']);
    expect(within(screen.getByTestId('scan-toast')).getByText('No products match')).toBeTruthy();
  });

  it('announces a scan with no matching products as an alert', () => {
    mountWith(scanner);
    scanOnBody('#NOPE1!');
    const alert = within(screen.getByRole('alert'));
    expect(alert.getByText('Barcode scanned: NOPE1')).toBeTruthy();
    expect(alert.getByText('No products match')).toBeTruthy();
    expect(tones()).toEqual(['failure']);
  });

  it.each([
    ['there is no catalogue yet', null],
    ['the catalogue is loading', { status: 'loading', products: [] }],
    ['the catalogue is ready but syncing', { syncing: true }],
  ] as const)('says products are still loading for a code without a match while %s', async (_when, over) => {
    mountWith(scanner);
    act(() => { if (over) publishCatalogue(sale(over)); else withdrawCatalogue('sale'); });
    scanOnBody('#NOPE1!');
    expect(screen.getByRole('alert').textContent)
      .toBe('Products are still loadingNOPE1 — not on this device yet. Scan it again in a moment');
    expect(box().value).toBe('NOPE1');
    expect(tones()).toEqual(['failure']);
  });

  it('shows the match count while the catalogue is syncing', () => {
    mountWith(scanner);
    act(() => publishCatalogue(sale({ syncing: true })));
    scanOnBody('#E2E-4B!');
    expect(screen.getByTestId('scan-toast').textContent).toBe('Barcode scanned: E2E-4B1 product matches');
    expect(tones()).toEqual(['success']);
  });

  it('keeps No products match after a failed product update', () => {
    mountWith(scanner);
    act(() => publishCatalogue(sale({ pullState: 'error', syncing: false })));
    scanOnBody('#NOPE1!');
    expect(screen.getByRole('alert').textContent).toBe('Barcode scanned: NOPE1No products match');
  });

  it('filters without a beep while Play a sound on scan is off', () => {
    mountWith({ ...scanner, playSound: false });
    typeInBox('#E2E-4B!', 10);
    expect(box().value).toBe('E2E-4B');
    expect(rowIds()).toEqual(['p4', 'v4b']);
    expect(playScanTone).not.toHaveBeenCalled();
  });

  it('leaves slow typing as typed, with no beep', () => {
    mountWith(scanner);
    typeInBox('E2E-4B', 200);
    expect(box().value).toBe('E2E-4B');
    expect(rowIds()).toEqual(['p4', 'v4b']);
    expect(playScanTone).not.toHaveBeenCalled();
    expect(screen.queryByTestId('scan-toast')).toBeNull();
  });
});

describe('Products table row presses', () => {
  const columnsKey = 'medusapos.products-area-columns.https://store.test';
  const sheet = 'product-edit-sheet';
  const catalogue = sale({ traits: medusaProductTraits, products: [
    { ...medusaProducts[0], variants: [{ ...medusaProducts[0].variants[0], inventory_quantity: 5, barcode: 'code-v1' }] },
    { id: 'p4', title: 'E2E product 4', categories: [{ id: 'cat_food', name: 'Food' }], variants: [
      { id: 'v4a', title: 'A', sku: 'E2E-4', prices: [{ amount: 20, currency_code: 'eur' }] },
      { id: 'v4b', title: 'B', sku: 'E2E-4B', prices: [{ amount: 25, currency_code: 'eur' }] },
    ] },
  ] });

  beforeEach(() => {
    sessionState.session = session;
    localStorage.setItem(columnsKey, JSON.stringify({ actions: false, barcode: true }));
  });

  it.each([
    ['v1', 'Edit E2E product 1'], ['p4', 'Edit E2E product 4'], ['v4b', 'Edit E2E product 4 · B'],
  ])('with Actions hidden, row %s opens its own sheet', (id, title) => {
    publishCatalogue(catalogue);
    mount();
    if (id === 'v4b') press('product-variations-p4');
    press(`product-row-${id}`);
    expect(within(screen.getByTestId(sheet)).getByText(title)).toBeTruthy();
    if (id === 'v4b') expect(screen.getByTestId(`${sheet}-readonly-sku`).textContent).toContain('E2E-4B');
  });

  it('pressing the price opens the variation sheet when Actions is hidden', () => {
    publishCatalogue({ ...catalogue, pricing });
    mount();
    press('product-variations-p4');
    const price = within(screen.getByTestId('product-row-v4b')).getAllByText('€25.00')[0];
    fireEvent.click(price);
    expect(within(screen.getByTestId(sheet)).getByText('Edit E2E product 4 · B')).toBeTruthy();
  });

  it('in place a press on a row opens its sheet, and a swipe from the left edge goes back with the search, filter and sort', async () => {
    localStorage.removeItem(EXPANDED_ROWS[0]);
    publishCatalogue(catalogue);
    mount();
    press('product-table-sort-price');
    fireEvent.change(screen.getByTestId('products-search'), { target: { value: 'E2E' } });
    pickCategory('cat_food');
    const table = screen.getByTestId('products-table');
    press('product-variations-p4');
    const row = within(screen.getByTestId('products-place-swipe')).getByTestId('product-row-v4a');
    fireEvent.click(row);
    press(`${sheet}-close`);
    const touch = (pageX: number) => [{ identifier: 0, pageX, pageY: 300 }];
    fireEvent.touchStart(row, { touches: touch(10), changedTouches: touch(10) });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); // the edge is measured
    fireEvent.touchEnd(row, { touches: [], changedTouches: touch(90) });
    expect(screen.queryByTestId('products-place')).toBeNull();
    expect((screen.getByTestId('products-search') as HTMLInputElement).value).toBe('E2E');
    expect(screen.queryByTestId('product-row-v1')).toBeNull();
    expect(screen.getByTestId('product-table-sort-price-asc')).toBeTruthy();
    expect(screen.getByTestId('products-table')).toBe(table);
  });

  it('with Actions hidden, editors, the variations toggle and a category link leave the sheet closed', async () => {
    sessionState.session = { ...session, capabilities: { pluginContract: 32 } as Session['capabilities'] };
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ permissions: { editProducts: true, editVariants: true } })));
    const syncContext: SyncContext = { connectorId: 'medusa', baseUrl: session.baseUrl, headers: { Authorization: 'Bearer t' }, pricingContext: pricing.pricingContext };
    const productEdit = { read: vi.fn<ProductEdit['read']>().mockResolvedValue({ barcode: { value: 'code-v1' } }),
      update: vi.fn<ProductEdit['update']>().mockResolvedValue({ status: 'saved', snapshot: { barcode: { value: '456' } } }) };
    publishCatalogue({ ...catalogue, syncContext, productEdit });
    await mountRead();
    const barcode = screen.getByTestId('product-edit-barcode');
    for (const field of [screen.getByTestId('product-edit-basePrice-v1'), screen.getByTestId('product-edit-stockOnHand-v1'), barcode]) {
      fireEvent.click(field);
      expect(screen.queryByTestId(sheet)).toBeNull();
    }
    await act(async () => { fireEvent.focus(barcode); });
    fireEvent.change(barcode, { target: { value: '456' } });
    await act(async () => { fireEvent.keyDown(barcode, { key: 'Enter' }); fireEvent.keyUp(barcode, { key: 'Enter' }); });
    expect(productEdit.update).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId(sheet)).toBeNull();
    press('product-variations-p4');
    expect(screen.getByTestId('product-row-v4a')).toBeTruthy();
    expect(screen.queryByTestId(sheet)).toBeNull();
    press('product-category-p4-cat_food');
    expect(screen.getByTestId('products-categories').textContent).toBe('Food');
    expect(screen.queryByTestId(sheet)).toBeNull();
  });

  it('with Actions shown, only the caret opens the product', () => {
    localStorage.setItem(columnsKey, JSON.stringify({ actions: true }));
    publishCatalogue(catalogue);
    mount();
    press('product-row-v1');
    expect(screen.queryByTestId(sheet)).toBeNull();
    press('product-open-v1');
    expect(within(screen.getByTestId(sheet)).getByText('Edit E2E product 1')).toBeTruthy();
  });
});

// v2's Expanded rows: a product with several variants is one row; "2 variations ›" opens its variants as rows under it.
describe('variation sub-rows', () => {
  const rowIds = () => Array.from(document.querySelectorAll('[data-testid^="product-row-"]'))
    .map((row) => row.getAttribute('data-testid')!.replace('product-row-', ''));
  const cells = (id: string) => within(screen.getByTestId(`product-row-${id}`)).getAllByText(/./).map((node) => node.textContent);
  const toggle = () => screen.getByTestId('product-variations-p4');
  const show = () => {
    sessionState.session = session;
    publishCatalogue(sale());
    mount();
  };

  describe('stock status press', () => {
    it('S1: pressing an in-stock product selects In Stock and keeps only in-stock rows', () => {
      show();
      press('product-variations-p4');
      expect(rowIds()).toEqual(['v1', 'p4', 'v4a', 'v4b']);
      press('product-stock-filter-p4');
      expectStock('In Stock');
      expect(rowIds()).toEqual(['v1', 'p4', 'v4a']);
    });

    it('S2: pressing a variant status keeps the search and applies both filters', () => {
      show();
      const search = screen.getByTestId('products-search') as HTMLInputElement;
      fireEvent.change(search, { target: { value: 'E2E-4' } });
      expect(rowIds()).toEqual(['p4', 'v4a', 'v4b']);
      press('product-stock-filter-v4a');
      expect(search.value).toBe('E2E-4');
      expectStock('In Stock');
      expect(rowIds()).toEqual(['p4', 'v4a']);
    });

    it('S3: an unknown status has no filter button', () => {
      sessionState.session = session;
      const product: Doc = { ...products[0], variants: [{ ...products[0].variants[0], stock: { status: 'unknown' } }] };
      publishCatalogue(sale({ products: [product] }));
      mount();
      expect(screen.getByTestId('product-stock-status-v1').textContent).toBe('—');
      expect(screen.queryByTestId('product-stock-filter-v1')).toBeNull();
    });

    it('S4: the button names the matching stock filter option', () => {
      show();
      press('product-variations-p4');
      expect(screen.getByRole('button', { name: 'Filter by On Backorder' })).toBe(screen.getByTestId('product-stock-filter-v4b'));
      press('product-stock-filter-v4b');
      expectStock('On Backorder');
      expect(rowIds()).toEqual(['p4', 'v4b']);
    });
  });

  it('on a tablet p4 is one closed row; its toggle shows the sub-rows A and B right after it, and hides them again', () => {
    localStorage.setItem('medusapos.products-area-columns.https://store.test', JSON.stringify({ sku: true, regularPrice: false, salePrice: false }));
    show();
    expect(rowIds()).toEqual(['v1', 'p4']);
    expect(toggle().textContent).toBe('2 variations');
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    expect(toggle().getAttribute('aria-label')).toBe('2 variations, E2E product 4');
    expect(within(screen.getByTestId('product-row-p4')).getByTestId('product-variations-p4')).toBeTruthy();
    const productName = within(screen.getByTestId('product-row-p4')).getByText('E2E product 4');
    expect(getComputedStyle(productName).whiteSpace).toBe('nowrap');
    expect(getComputedStyle(productName).textOverflow).toBe('ellipsis');
    fireEvent.click(toggle());
    const variantLabel = within(screen.getByTestId('product-row-v4a')).getByText('A');
    expect(getComputedStyle(variantLabel).whiteSpace).not.toBe('nowrap');
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
    expect(rowIds()).toEqual(['v1', 'p4', 'v4a', 'v4b']);
    expect(screen.queryByTestId('product-collapse-p4')).toBeNull();
    expect(cells('v4a')).toEqual(['A', 'E2E-4', '2', 'In stock', '€20.00']);
    expect(cells('v4b')).toEqual(['B', 'E2E-4B', 'On backorder', 'On backorder', '€25.00']);
    fireEvent.click(toggle());
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    expect(rowIds()).toEqual(['v1', 'p4']);
  });

  it('in Expanded rows the chevron comes before the count both closed and open', () => {
    show();
    expect(toggle().querySelector('svg')!.compareDocumentPosition(within(toggle()).getByText('2 variations'))
      & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(toggle());
    expect(toggle().querySelector('svg')!.compareDocumentPosition(within(toggle()).getByText('2 variations'))
      & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('P1: shows the whole photo across the cell at 80px high', () => {
    sessionState.session = session;
    publishCatalogue(sale({ traits: { ...traits, getImageUrl: () => 'https://store.test/photo.jpg' } }));
    mount();
    for (const id of ['v1', 'p4']) {
      const photo = screen.getByTestId(`product-image-${id}`);
      expect(photo.style.width).toBe('100%');
      expect(photo.style.height).toBe('80px');
      expect(getComputedStyle(photo.firstElementChild!).backgroundSize).toBe('contain');
    }
  });

  it('P2: fills the cell with an 80px high tile when there is no photo', () => {
    show();
    const tile = screen.getByTestId('product-image-placeholder-v1');
    expect(tile.style.height).toBe('80px');
    expect(tile.style.width).toBe('100%');
    const svg = tile.querySelector('svg');
    expect(svg?.querySelector('circle')).toBeTruthy();
    expect(svg?.querySelector('path')).toBeTruthy();
  });

  it('replaces a failed photo with the placeholder and tries a new URL on the same row', () => {
    sessionState.session = session;
    const url = 'https://store.test/broken.jpg';
    publishCatalogue(sale({ products: [products[0]], traits: { ...traits, getImageUrl: () => url } }));
    // react-native-web loads the photo on a separate Image, outside the rendered tree.
    const src = vi.spyOn(HTMLImageElement.prototype, 'src', 'set');
    try {
      mount();
      expect(screen.getByTestId('product-image-v1')).toBeTruthy();
      const photo = src.mock.contexts.find(image => image instanceof HTMLImageElement && image.src === url && image.onerror);
      fireEvent.error(photo as HTMLImageElement);
    } finally { src.mockRestore(); }
    expect(screen.getByTestId('product-image-placeholder-v1').querySelector('svg')).toBeTruthy();
    expect(screen.queryByTestId('product-image-v1')).toBeNull();

    const next = 'https://store.test/replacement.jpg';
    act(() => publishCatalogue(sale({ products: [products[0]], traits: { ...traits, getImageUrl: () => next } })));
    expect(screen.getByTestId('product-image-v1').querySelector('img')?.src).toBe(next);
    expect(screen.queryByTestId('product-image-placeholder-v1')).toBeNull();
  });

  it('P3: indents the 80px high variation tile inside the image cell', () => {
    show();
    press('product-image-toggle-p4');
    const tile = screen.getByTestId('product-image-placeholder-v4a');
    expect(tile.style.height).toBe('80px');
    // react-native-web drops Tailwind classes from the DOM. Read the wrapping View's props.
    const box = tile.parentElement!;
    const key = Object.keys(box).find((name) => name.startsWith('__reactFiber$'))!;
    type Fiber = { memoizedProps: { className?: string }; return: Fiber };
    expect((box as unknown as Record<string, Fiber>)[key].return.memoizedProps.className).toBe('pl-3');
  });

  it("p4's image opens and closes its variation rows", () => {
    show();
    const image = () => screen.getByTestId('product-image-toggle-p4');
    expect(rowIds()).toEqual(['v1', 'p4']);
    expect(image().getAttribute('aria-label')).toBe('Show variations, E2E product 4');
    fireEvent.click(image());
    expect(rowIds()).toEqual(['v1', 'p4', 'v4a', 'v4b']);
    expect(image().getAttribute('aria-expanded')).toBe('true');
    expect(image().getAttribute('aria-label')).toBe('Hide variations, E2E product 4');
    fireEvent.click(image());
    expect(rowIds()).toEqual(['v1', 'p4']);
    expect(image().getAttribute('aria-expanded')).toBe('false');
  });

  it("the variations button closes the rows opened by p4's image", () => {
    show();
    press('product-image-toggle-p4');
    expect(rowIds()).toEqual(['v1', 'p4', 'v4a', 'v4b']);
    press('product-variations-p4');
    expect(rowIds()).toEqual(['v1', 'p4']);
  });

  it('the single variant and the variation sub-rows have no image toggle', () => {
    show();
    press('product-variations-p4');
    for (const id of ['v1', 'v4a', 'v4b']) {
      const row = within(screen.getByTestId(`product-row-${id}`));
      expect(row.queryByTestId(/^product-image-toggle-/)).toBeNull();
    }
  });

  it("p4's row shows its price range and stock status, with no SKU", () => {
    localStorage.setItem('medusapos.products-area-columns.https://store.test', JSON.stringify({ sku: true, regularPrice: false, salePrice: false }));
    show();
    expect(cells('p4')).toEqual(['E2E product 4', '2 variations', 'In stock', 'In stock', '€20.00 – €25.00']);
    expect(screen.getByTestId('product-stock-status-p4').textContent).toBe('In stock');
  });

  it('a search for a SKU opens p4 with only that variant under it', () => {
    show();
    fireEvent.change(screen.getByTestId('products-search'), { target: { value: 'E2E-4B' } });
    expect(rowIds()).toEqual(['p4', 'v4b']);
    expect(toggle().textContent).toBe('1 of 2 variations');
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('products-footer').textContent).toBe('Showing 1 of 2');
  });

  it('a search for its own name leaves p4 closed until pressed, and that choice outlives a new search', () => {
    show();
    const search = (value: string) => fireEvent.change(screen.getByTestId('products-search'), { target: { value } });
    search('E2E product 4');
    expect(rowIds()).toEqual(['p4']);
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle());
    expect(rowIds()).toEqual(['p4', 'v4a', 'v4b']);
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
    search('product 4');
    expect(rowIds()).toEqual(['p4', 'v4a', 'v4b']);
  });

  it('a search for the name plus a variation opens p4 with only that variant', () => {
    show();
    fireEvent.change(screen.getByTestId('products-search'), { target: { value: 'product 4 B' } });
    expect(rowIds()).toEqual(['p4', 'v4b']);
  });

  it('the In Stock pill narrows p4 to v4a', () => {
    show();
    pickStock('in_stock');
    expect(rowIds()).toEqual(['v1', 'p4']);
    expect(toggle().textContent).toBe('1 of 2 variations');
    fireEvent.click(toggle());
    expect(rowIds()).toEqual(['v1', 'p4', 'v4a']);
  });

  // The header cycles asc, desc, none; the table starts ascending, so one press sorts descending.
  it('sorting the Product column descending puts p4 first, its sub-rows A then B right under it', () => {
    show();
    fireEvent.click(toggle());
    fireEvent.click(screen.getByTestId('product-table-sort-name'));
    expect(rowIds()).toEqual(['p4', 'v4a', 'v4b', 'v1']);
  });

  it('on a phone p4 is one list row with the toggle, which shows its sub-rows after it', () => {
    setWindowWidth(390, 844);
    show();
    const listRowIds = () => Array.from(document.querySelectorAll('[data-testid^="product-list-row-"]'))
      .map((row) => row.getAttribute('data-testid')!.replace('product-list-row-', ''));
    expect(listRowIds()).toEqual(['v1', 'p4']);
    expect(within(screen.getByTestId('product-list-row-p4')).getByTestId('product-variations-p4').textContent).toBe('2 variations');
    fireEvent.click(toggle());
    expect(listRowIds()).toEqual(['v1', 'p4', 'v4a', 'v4b']);
  });

  it('on a phone shows the variations count below the expanded rows until the product collapses', () => {
    setWindowWidth(390, 844);
    show();
    fireEvent.click(toggle());
    expect(screen.getByTestId('products-variations-showing-p4').textContent).toBe('Showing 2 of 2');
    fireEvent.click(toggle());
    expect(screen.queryByTestId('products-variations-showing-p4')).toBeNull();
    expect(screen.queryByTestId('products-variations-sync-p4')).toBeNull();
  });
});

// v2 reads a variable product's variations again each time its row opens.
describe('stock read on opening variations', () => {
  const optioned = { ...products[1], options: [{ id: 'size', title: 'Size', values: [{ value: 'A' }, { value: 'B' }] }],
    variants: products[1].variants.map((variant) => ({ ...variant, options: [{ option_id: 'size', value: variant.title }] })) };
  const show = (refreshStock?: CatalogueSnapshot['refreshStock']) => {
    sessionState.session = session;
    publishCatalogue(sale({ products: [products[0], optioned], refreshStock }));
    mount();
  };
  const pressed = (testID: string) => act(async () => { press(testID); });
  const newRead = () => vi.fn(async (_ids: string[]) => {});

  it.each(['product-variations-p4', 'product-image-toggle-p4'])('%s reads p4 once per opening and nothing on closing', async (testID) => {
    const read = newRead();
    show(read);
    expect(read).not.toHaveBeenCalled();
    await pressed(testID);
    expect(read).toHaveBeenCalledExactlyOnceWith(['p4']);
    act(() => publishCatalogue(sale({ products: [products[0], { ...optioned }], refreshStock: read })));
    await pressed(testID);
    expect(screen.queryByTestId('product-row-v4a')).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
    await pressed(testID);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('an option reads on a closed row, not on an open one, and its filter chip reads nothing', async () => {
    const read = newRead();
    show(read);
    await pressed('product-option-p4-Size-A');
    expect(read).toHaveBeenCalledExactlyOnceWith(['p4']);
    await pressed('product-option-p4-Size-B');
    await pressed('product-p4-option-size-remove');
    expect(screen.getByTestId('product-row-v4a')).toBeTruthy();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('a search that opens rows reads nothing', async () => {
    const read = newRead();
    show(read);
    await act(async () => { fireEvent.change(screen.getByTestId('products-search'), { target: { value: 'E2E-4B' } }); });
    expect(screen.getByTestId('product-row-v4b')).toBeTruthy();
    expect(read).not.toHaveBeenCalled();
  });

  it.each(['product-variations-p4', 'product-option-p4-Size-A'])('in place %s reads p4 once per opening, going back nothing', async (testID) => {
    localStorage.removeItem(EXPANDED_ROWS[0]);
    const read = newRead();
    show(read);
    await pressed(testID);
    expect(screen.getByTestId('products-place-name')).toBeTruthy();
    expect(read).toHaveBeenCalledExactlyOnceWith(['p4']);
    await pressed('products-place-back');
    expect(read).toHaveBeenCalledTimes(1);
    await pressed(testID);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('on a phone the arrow beside Showing n of m reads again, busy until every read of p4 settles', async () => {
    setWindowWidth(390, 844);
    const settle: (() => void)[] = [];
    const read = vi.fn((_ids: string[]) => new Promise<void>((done) => { settle.push(done); }));
    show(read);
    const sync = () => screen.getByTestId('products-variations-sync-p4');
    // The glyph's DOM node keeps an old fiber when only its class changes, so look it up in the committed tree.
    type Node = { memoizedProps?: { testID?: string; className?: string } | null; child: Node | null; sibling: Node | null; return: Node | null; stateNode: { current: Node } };
    const find = (node: Node | null): string | undefined => node ? (node.memoizedProps?.testID === 'products-variations-sync-p4-glyph'
      ? node.memoizedProps.className : undefined) ?? find(node.child) ?? find(node.sibling) : undefined;
    const expectBusy = (busy: boolean) => {
      expect(sync().getAttribute('aria-busy')).toBe(String(busy));
      let top = (sync() as unknown as Record<string, Node>)[Object.keys(sync()).find((name) => name.startsWith('__reactFiber$'))!];
      while (top.return) top = top.return;
      expect(find(top.stateNode.current)!.includes('animate-spin')).toBe(busy);
    };
    await pressed('product-variations-p4');
    expect(read).toHaveBeenCalledExactlyOnceWith(['p4']);
    expect(sync().getAttribute('aria-label')).toBe('Sync variations');
    expect(ownClasses(sync())).toContain('h-11 w-11');
    expect(screen.getByTestId('products-variations-showing-p4').textContent).toBe('Showing 2 of 2');
    expectBusy(true);
    await pressed('products-variations-sync-p4');
    expect(read).toHaveBeenCalledTimes(1);
    // Closed and opened again while the first read runs: the arrow turns until both are done.
    await pressed('product-variations-p4');
    await pressed('product-variations-p4');
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => settle[0]());
    expectBusy(true);
    await act(async () => settle[1]());
    expectBusy(false);
    await pressed('products-variations-sync-p4');
    expect(read.mock.calls).toEqual([[['p4']], [['p4']], [['p4']]]);
    expectBusy(true);
    await act(async () => settle[2]());
    expectBusy(false);
  });

  it('on a phone without refreshStock there is no arrow and opening still works', async () => {
    setWindowWidth(390, 844);
    show();
    await pressed('product-variations-p4');
    expect(screen.getByTestId('products-variations-showing-p4').textContent).toBe('Showing 2 of 2');
    expect(screen.queryByTestId('products-variations-sync-p4')).toBeNull();
  });
});

// v2's Product Settings › Variations, shared with the Sale's product panel: Open in place (a new device) fills the list with
// the product's variants under a Products back link; Expanded rows is the sub-rows above.
describe('the Variations choice', () => {
  const rowIds = () => Array.from(document.querySelectorAll('[data-testid^="product-row-"]'))
    .map((row) => row.getAttribute('data-testid')!.replace('product-row-', ''));
  const cells = (id: string) => within(screen.getByTestId(`product-row-${id}`)).getAllByText(/./).map((node) => node.textContent);
  const toggle = () => screen.getByTestId('product-variations-p4');
  const footer = () => screen.getByTestId('products-footer').textContent;
  // A new device: storage with nothing in it, or `entries` only.
  const storage = (...entries: [string, string][]) => {
    const data = new Map<string, string>(entries);
    vi.stubGlobal('localStorage', { getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => { data.set(key, value); }, removeItem: (key: string) => { data.delete(key); } });
    return data;
  };
  // The sheet renders in a portal.
  const show = (catalogue: CatalogueSnapshot['products'] = products) => {
    sessionState.session = session;
    publishCatalogue(sale({ products: catalogue }));
    render(<><ProductsAreaScreen /><PortalHost /></>);
  };

  const hoodie = { id: 'p6', title: 'Hoodie', options: [
    { id: 'size', title: 'Size', values: [{ value: 'S' }, { value: 'M' }] },
    { id: 'color', title: 'Color', values: [{ value: 'Blue' }, { value: 'Red' }] },
  ], variants: ['S', 'M'].flatMap((size) => ['Blue', 'Red'].map((color) => ({
    id: `${size}-${color}`, title: `${size} ${color}`, prices: eur(1000),
    stock: { status: size === 'S' && color === 'Red' ? 'out_of_stock' as const : 'in_stock' as const },
    options: [{ option_id: 'size', value: size }, { option_id: 'color', value: color }],
  }))) };

  describe("v2's option filters in place", () => {
    const jacket: Doc = { id: 'p7', title: 'Jacket', variants: [
      { id: 'v7', title: 'Default', prices: eur(1000), stock: { status: 'in_stock' } }] };
    const openHoodie = () => { storage(); show([...products, hoodie]); press('product-variations-p6'); };
    const pick = (id: string, value: string) => { press(`products-option-${id}`); press(`products-option-${id}-value-${value}`); };
    const ownClasses = (node: Element) => {
      type Fiber = { type: unknown; memoizedProps?: { className?: string }; return: Fiber | null };
      const key = Object.keys(node).find((name) => name.startsWith('__reactFiber$'))!;
      let fiber = (node as unknown as Record<string, Fiber>)[key].return;
      while (fiber && typeof fiber.type !== 'string' && !fiber.memoizedProps?.className) fiber = fiber.return;
      return fiber && typeof fiber.type !== 'string' ? fiber.memoizedProps?.className : '';
    };

    it('uses compact option chips in place and keeps Tags and expanded row chips full height', () => {
      storage();
      show([{ ...hoodie, tags: [{ id: 'tag_organic', value: 'Organic' }] }]);
      press('product-variations-p6');
      const size = ownClasses(screen.getByTestId('products-option-size'));
      expect(size).toContain('h-[30px]');
      expect(size).not.toContain('min-h-11');
      expect(ownClasses(screen.getByTestId('products-tags'))).toContain('min-h-11');
      press('products-settings-button');
      press('products-settings-variations-popover');
      press('products-settings-close');
      press('product-variations-p6');
      expect(ownClasses(screen.getByTestId('product-p6-option-size'))).toContain('min-h-11');
    });

    it('focuses Products on entry, keeps focus through a catalogue refresh and goes back to the list', () => {
      openHoodie();
      expect(document.activeElement).toBe(screen.getByTestId('products-place-back'));
      const search = screen.getByTestId('products-search');
      act(() => { search.focus(); });
      act(() => publishCatalogue(sale({ products: [...products, { ...hoodie, title: 'Blue Hoodie' }] })));
      expect(screen.getByTestId('products-place-name').textContent).toBe('Blue Hoodie');
      expect(document.activeElement).toBe(search);
      press('products-place-back');
      expect(screen.queryByTestId('products-place')).toBeNull();
      press('product-variations-p4');
      expect(document.activeElement).toBe(screen.getByTestId('products-place-back'));
    });

    it('searching for Jacket closes Hoodie in place and shows only Jacket', () => {
      storage();
      show([hoodie, jacket]);
      press('product-variations-p6');
      expect(screen.getByTestId('products-place-name').textContent).toBe('Hoodie');
      fireEvent.change(screen.getByTestId('products-search'), { target: { value: 'Jacket' } });
      expect(screen.queryByTestId('products-place')).toBeNull();
      expect(rowIds()).toEqual(['v7']);
    });

    it('clearing the search after searching for Jacket leaves Hoodie closed', () => {
      storage();
      show([hoodie, jacket]);
      press('product-variations-p6');
      const search = screen.getByTestId('products-search');
      fireEvent.change(search, { target: { value: 'Jacket' } });
      fireEvent.change(search, { target: { value: '' } });
      expect(screen.queryByTestId('products-place')).toBeNull();
      expect(rowIds()).toEqual(['p6', 'v7']);
    });

    it('opening Hoodie from the search results keeps the search text', () => {
      storage();
      show([hoodie]);
      fireEvent.change(screen.getByTestId('products-search'), { target: { value: 'Hood' } });
      press('product-variations-p6');
      expect(screen.getByTestId('products-place-name').textContent).toBe('Hoodie');
      expect((screen.getByTestId('products-search') as HTMLInputElement).value).toBe('Hood');
    });

    it('an option chip leads with the check icon, off and on', () => {
      openHoodie();
      const size = within(screen.getByTestId('products-option-size'));
      expect(size.getByTestId('products-option-size-icon-check')).toBeTruthy();
      expect(size.queryByTestId('products-option-size-icon-folder')).toBeNull();
      expect(within(screen.getByTestId('products-option-color')).getByTestId('products-option-color-icon-check')).toBeTruthy();
      pick('size', 'M');
      expect(within(screen.getByTestId('products-option-size')).getByTestId('products-option-size-icon-check')).toBeTruthy();
    });

    it('tapping M on the product row opens Hoodie in place with Size set to M', () => {
      storage();
      show([...products, hoodie]);
      const medium = screen.getByTestId('product-option-p6-Size-M');
      expect(medium.getAttribute('role')).toBe('button');
      expect(medium.getAttribute('aria-label')).toBe('Size: M, Hoodie');
      // React Native Web drops Tailwind classes from the DOM. Read the button's Text props.
      type Fiber = { memoizedProps: { className?: string }; return: Fiber };
      const key = Object.keys(medium).find((name) => name.startsWith('__reactFiber$'))!;
      let fiber = (medium as unknown as Record<string, Fiber>)[key].return;
      while (!fiber.memoizedProps.className) fiber = fiber.return;
      expect(fiber.memoizedProps.className.split(' ')).toEqual(expect.arrayContaining(['text-xs', 'text-primary']));
      expect(medium.parentElement?.textContent).toBe('Size: S, M');
      fireEvent.click(medium);
      expect(screen.getByTestId('products-place-name').textContent).toBe('Hoodie');
      expect(rowIds()).toEqual(['M-Blue', 'M-Red']);
      expect(screen.getByTestId('products-option-size').textContent).toBe('Size: M');
      expect(screen.getByTestId('products-option-color').textContent).toBe('Color');
    });

    it('tapping M keeps the search and shows both M variants in place', () => {
      storage();
      show([hoodie]);
      const search = screen.getByTestId('products-search') as HTMLInputElement;
      fireEvent.change(search, { target: { value: 'S Blue' } });
      expect(rowIds()).toEqual(['p6', 'S-Blue']);
      press('product-option-p6-Size-M');
      expect(search.value).toBe('S Blue');
      expect(screen.getByTestId('products-place-name').textContent).toBe('Hoodie');
      expect(rowIds()).toEqual(['M-Blue', 'M-Red']);
      press('products-option-size-remove');
      expect(rowIds()).toEqual(['S-Blue', 'S-Red', 'M-Blue', 'M-Red']);
      press('products-place-back');
      expect(search.value).toBe('S Blue');
      expect(rowIds()).toEqual(['p6', 'S-Blue']);
    });

    it('typing another search after tapping M closes Hoodie and filters the list', () => {
      storage();
      show([hoodie, jacket]);
      const search = screen.getByTestId('products-search') as HTMLInputElement;
      fireEvent.change(search, { target: { value: 'S Blue' } });
      press('product-option-p6-Size-M');
      expect(search.value).toBe('S Blue');
      expect(screen.getByTestId('products-place-name').textContent).toBe('Hoodie');
      fireEvent.change(search, { target: { value: 'Jacket' } });
      expect(screen.queryByTestId('products-place')).toBeNull();
      expect(rowIds()).toEqual(['v7']);
    });

    it('Android Back handles only the product open in place and returns to the searched list', () => {
      const platform = Platform.OS;
      let back: Parameters<typeof BackHandler.addEventListener>[1] | undefined;
      const add = vi.spyOn(BackHandler, 'addEventListener').mockImplementation((_, listener) => {
        back = listener;
        return { remove: () => { back = undefined; } };
      });
      try {
        Platform.OS = 'android';
        storage();
        show([hoodie]);
        const search = screen.getByTestId('products-search') as HTMLInputElement;
        fireEvent.change(search, { target: { value: 'S Blue' } });
        expect(add).not.toHaveBeenCalled();
        press('product-option-p6-Size-M');
        expect(screen.getByTestId('products-place-name').textContent).toBe('Hoodie');
        act(() => { expect(back!()).toBe(true); });
        expect(back).toBeUndefined();
        expect(screen.queryByTestId('products-place')).toBeNull();
        expect(search.value).toBe('S Blue');
        expect(rowIds()).toEqual(['p6', 'S-Blue']);
      } finally {
        Platform.OS = platform;
        add.mockRestore();
      }
    });

    it('in Expanded rows the footer counts each product once before and after expansion and search', () => {
      show([hoodie, jacket]);
      expect(footer()).toBe('Showing 2 of 2');
      press('product-variations-p6');
      expect(rowIds()).toContain('S-Blue');
      expect(footer()).toBe('Showing 2 of 2');
      fireEvent.change(screen.getByTestId('products-search'), { target: { value: 'S Blue' } });
      expect(rowIds()).toEqual(['p6', 'S-Blue']);
      expect(footer()).toBe('Showing 1 of 2');
    });

    it('in Expanded rows a value filters variants and a second value narrows them and clears search', () => {
      show([hoodie]);
      expect(rowIds()).toEqual(['p6']);
      press('product-option-p6-Size-M');
      expect(rowIds()).toEqual(['p6', 'M-Blue', 'M-Red']);
      expect(footer()).toBe('Showing 1 of 1');
      const search = screen.getByTestId('products-search') as HTMLInputElement;
      fireEvent.change(search, { target: { value: 'S Blue' } });
      expect(rowIds()).toEqual(['p6']);
      expect(screen.getByTestId('product-variations-p6').textContent).toBe('0 of 4 variations');
      expect(footer()).toBe('Showing 1 of 1');
      press('product-option-p6-Color-Red');
      expect(search.value).toBe('');
      expect(rowIds()).toEqual(['p6', 'M-Red']);
      expect(footer()).toBe('Showing 1 of 1');
      press('product-p6-option-size-remove');
      expect(rowIds()).toEqual(['p6', 'S-Red', 'M-Red']);
    });

    it('in Expanded rows Collapse closes only its product and reopening shows every variation', () => {
      show([hoodie, { ...hoodie, id: 'p7', title: 'Jacket',
        variants: hoodie.variants.map((variant) => ({ ...variant, id: `j-${variant.id}` })) }]);
      expect(screen.queryByTestId('product-collapse-p6')).toBeNull();
      press('product-option-p6-Size-M');
      press('product-option-p7-Size-S');
      expect(rowIds()).toEqual(['p6', 'M-Blue', 'M-Red', 'p7', 'j-S-Blue', 'j-S-Red']);
      const filters = within(screen.getByTestId('product-option-filters-p6'));
      expect(filters.getByTestId('product-collapse-p6').getAttribute('aria-label')).toBe('Collapse, Hoodie');
      press('product-collapse-p6');
      expect(screen.queryByTestId('product-collapse-p6')).toBeNull();
      expect(rowIds()).toEqual(['p6', 'p7', 'j-S-Blue', 'j-S-Red']);
      press('product-variations-p6');
      expect(screen.getByTestId('product-p6-option-size').textContent).toBe('Size');
      expect(rowIds()).toEqual(['p6', 'S-Blue', 'S-Red', 'M-Blue', 'M-Red', 'p7', 'j-S-Blue', 'j-S-Red']);
    });

    it('reopens p6 with all four variations while p7 keeps its choice', () => {
      show([hoodie, { ...hoodie, id: 'p7', title: 'Jacket',
        variants: hoodie.variants.map((variant) => ({ ...variant, id: `j-${variant.id}` })) }]);
      press('product-option-p6-Size-M');
      press('product-option-p7-Size-M');
      press('product-p7-option-size');
      press('product-p7-option-size-value-S');
      press('product-variations-p6');
      expect(screen.queryByTestId('product-option-filters-p6')).toBeNull();
      expect(rowIds()).toEqual(['p6', 'p7', 'j-S-Blue', 'j-S-Red']);
      expect(screen.getByTestId('product-variations-p6').textContent).toBe('4 variations');
      press('product-image-toggle-p6');
      expect(rowIds()).toEqual(['p6', 'S-Blue', 'S-Red', 'M-Blue', 'M-Red', 'p7', 'j-S-Blue', 'j-S-Red']);
      expect(footer()).toBe('Showing 2 of 2');
    });

    it('clearing the search closes a search-expanded product and forgets the size picked with its pill', () => {
      show([hoodie]);
      const search = screen.getByTestId('products-search');
      fireEvent.change(search, { target: { value: 'Hoodie Blue' } });
      press('product-p6-option-size');
      press('product-p6-option-size-value-M');
      expect(rowIds()).toEqual(['p6', 'M-Blue']);
      fireEvent.change(search, { target: { value: '' } });
      expect(rowIds()).toEqual(['p6']);
      press('product-variations-p6');
      expect(rowIds()).toEqual(['p6', 'S-Blue', 'S-Red', 'M-Blue', 'M-Red']);
      expect(screen.getByTestId('product-p6-option-size').textContent).toBe('Size');
    });

    it('pressing a row option during search clears the search and keeps the product expanded with that option', () => {
      show([hoodie]);
      const search = screen.getByTestId('products-search') as HTMLInputElement;
      fireEvent.change(search, { target: { value: 'S Blue' } });
      expect(rowIds()).toEqual(['p6', 'S-Blue']);
      press('product-option-p6-Size-M');
      expect(search.value).toBe('');
      expect(rowIds()).toEqual(['p6', 'M-Blue', 'M-Red']);
      expect(screen.getByTestId('product-p6-option-size').textContent).toBe('Size: M');
    });

    it('on a phone the expanded product has a pill per option and changing one filters its rows', () => {
      setWindowWidth(390, 844);
      show([hoodie]);
      press('product-variations-p6');
      const pills = within(screen.getByTestId('product-list-row-p6')).getByTestId('product-option-filters-p6');
      expect(within(pills).getByTestId('product-p6-option-size').textContent).toBe('Size');
      press('product-p6-option-color');
      press('product-p6-option-color-value-Blue');
      expect(within(pills).getByTestId('product-p6-option-color').textContent).toBe('Color: Blue');
      expect(screen.getByTestId('product-list-row-M-Blue')).toBeTruthy();
      expect(screen.queryByTestId('product-list-row-M-Red')).toBeNull();
      expect(footer()).toBe('Showing 1 of 1');
    });

    it('tapping the only Fit value opens Hoodie in place with all variations and Fit set to Regular', () => {
      storage();
      const fit = { id: 'fit', title: 'Fit', values: [{ value: 'Regular' }] };
      const variants = hoodie.variants.map((variant) => ({
        ...variant, options: [...variant.options, { option_id: 'fit', value: 'Regular' }],
      }));
      show([{ ...hoodie, options: [...hoodie.options, fit], variants }]);
      const row = within(screen.getByTestId('product-row-p6'));
      fireEvent.click(row.getByRole('button', { name: 'Fit: Regular, Hoodie' }));
      expect(screen.getByTestId('products-place-name').textContent).toBe('Hoodie');
      expect(rowIds()).toEqual(['S-Blue', 'S-Red', 'M-Blue', 'M-Red']);
      expect(screen.getByTestId('products-option-fit').textContent).toBe('Fit: Regular');
    });

    it('an option no variation carries stays a plain text line', () => {
      const fit = { id: 'fit', title: 'Fit', values: [{ value: 'Regular' }] };
      show([{ ...hoodie, options: [...hoodie.options, fit] }]);
      const row = within(screen.getByTestId('product-row-p6'));
      expect(row.getByText('Regular').parentElement?.textContent).toBe('Fit: Regular');
      expect(row.queryByTestId('product-option-p6-Fit-Regular')).toBeNull();
      expect(row.queryByRole('button', { name: /Regular/ })).toBeNull();
    });

    it('the tappable size values still read as one comma-separated line', () => {
      show([hoodie]);
      expect(screen.getByTestId('product-option-p6-Size-S').parentElement?.textContent).toBe('Size: S, M');
    });

    it('a product in place shows a chip per option; a picked value narrows the variants and reads "Size: M", and its cross takes it off', () => {
      openHoodie();
      expect(screen.queryByTestId(/^product-collapse-/)).toBeNull();
      const slot = within(screen.getByTestId('products-place-options'));
      const size = slot.getByTestId('products-option-size');
      expect(size.textContent).toBe('Size');
      expect(slot.getByTestId('products-option-color').textContent).toBe('Color');
      press('products-option-size');
      expect(screen.queryByTestId('products-option-size-search')).toBeNull();
      press('products-option-size-value-M');
      expect(rowIds()).toEqual(['M-Blue', 'M-Red']);
      expect(footer()).toBe('Showing 2 of 4');
      expect(size.textContent).toBe('Size: M');
      expect(size.getAttribute('aria-label')).toBe('Size: M');
      press('products-option-size-remove');
      expect(size.textContent).toBe('Size');
      expect(rowIds()).toHaveLength(4);
      expect(footer()).toBe('Showing 4 of 4');
    });

    // A product whose Size option has `count` values, open in place with the Size list open.
    const openSizes = (count: number) => {
      const values = Array.from({ length: count }, (_, i) => `W${i + 1}`);
      storage();
      show([{ id: 'p8', title: 'Jeans', options: [{ id: 'size', title: 'Size', values: values.map((value) => ({ value })) }],
        variants: values.map((value) => ({ id: value, title: value, prices: eur(1000), stock: { status: 'in_stock' as const },
          options: [{ option_id: 'size', value }] })) }]);
      press('product-variations-p8');
      press('products-option-size');
    };
    const sizeIds = () => within(screen.getByTestId('products-option-size-menu')).getAllByRole('radio').map((row) => row.getAttribute('data-testid'));
    const size = (value: string) => screen.getByTestId(`products-option-size-value-${value}`);
    const key = (name: string) => act(() => { fireEvent.keyDown(document.activeElement!, { key: name }); });

    it('ten values open as a plain list without a search box', () => {
      openSizes(10);
      expect(screen.queryByTestId('products-option-size-search')).toBeNull();
      expect(sizeIds()).toHaveLength(10);
      press('products-option-size-value-W10');
      expect(rowIds()).toEqual(['W10']);
    });

    it('eleven values keep the search box, which has the focus and narrows the list', () => {
      openSizes(11);
      const search = screen.getByTestId('products-option-size-search');
      expect(search.getAttribute('placeholder')).toBe('Search Size');
      expect(document.activeElement).toBe(search);
      expect(sizeIds()).toHaveLength(11);
      fireEvent.change(search, { target: { value: 'W11' } });
      expect(sizeIds()).toEqual(['products-option-size-value-W11']);
      key('ArrowDown');
      expect(document.activeElement).toBe(size('W11'));
      key('ArrowUp');
      expect(document.activeElement).toBe(search);
    });

    it('a plain list opens on the first or the chosen value; the arrows stop at the ends, Enter picks, Escape goes back to the chip', () => {
      openSizes(3);
      expect(document.activeElement).toBe(size('W1'));
      for (const [name, value] of [['ArrowUp', 'W1'], ['ArrowDown', 'W2'], ['ArrowDown', 'W3'], ['ArrowDown', 'W3'], ['ArrowUp', 'W2']]) {
        key(name);
        expect(document.activeElement).toBe(size(value));
      }
      const row = size('W2');
      act(() => { fireEvent.keyDown(row, { key: 'Enter' }); fireEvent.keyUp(row, { key: 'Enter' }); });
      expect(screen.queryByTestId('products-option-size-menu')).toBeNull();
      expect(rowIds()).toEqual(['W2']);
      press('products-option-size');
      expect(document.activeElement).toBe(size('W2'));
      key('Escape');
      expect(screen.queryByTestId('products-option-size-menu')).toBeNull();
      expect(document.activeElement).toBe(screen.getByTestId('products-option-size'));
      expect(rowIds()).toEqual(['W2']);
    });

    it('a plain list moves no focus on a phone or tablet app', () => {
      const original = Platform.OS;
      Platform.OS = 'ios';
      try {
        openSizes(3);
        expect(size('W1')).toBeTruthy();
        expect(screen.getByTestId('products-option-size-menu').contains(document.activeElement)).toBe(false);
      } finally { Platform.OS = original; }
    });

    it('two chips narrow together and with In stock; a combination with no variant says so and keeps the chips', () => {
      openHoodie();
      pick('color', 'Red');
      expect(footer()).toBe('Showing 2 of 4');
      pickStock('in_stock');
      expect(rowIds()).toEqual(['M-Red']);
      expect(footer()).toBe('Showing 1 of 4');
      pick('size', 'S');
      expect(rowIds()).toEqual([]);
      expect(screen.getByText(PRODUCTS_NONE_WITH_OPTIONS)).toBeTruthy();
      expect(screen.queryByTestId('products-clear-filters')).toBeNull();
      expect(screen.getByTestId('products-place-options')).toBeTruthy();
    });

    it('with an option chosen, On Sale keeps the matching variations in place', () => {
      openHoodie();
      pick('size', 'M');
      expect(rowIds()).toEqual(['M-Blue', 'M-Red']);
      press('filter-chip-onSale');
      expect(rowIds()).toEqual(['M-Blue', 'M-Red']);
      expect(screen.queryByTestId('products-no-match')).toBeNull();
      expect(screen.queryByText(PRODUCTS_NONE_WITH_OPTIONS)).toBeNull();
      expect(screen.getByTestId('products-place-options')).toBeTruthy();
      press('filter-chip-onSale');
      expect(rowIds()).toEqual(['M-Blue', 'M-Red']);
    });

    it('options still narrow Hoodie when the category excludes it from the list', () => {
      storage();
      show([{ ...jacket, categories: [{ id: 'coats', name: 'Coats' }] }, hoodie]);
      press('product-variations-p6');
      pickCategory('coats');
      pick('size', 'S');
      expect(rowIds()).toEqual(['S-Blue', 'S-Red']);
      pickStock('in_stock');
      pick('color', 'Red');
      expect(rowIds()).toEqual([]);
      expect(screen.getByText(PRODUCTS_NONE_WITH_OPTIONS)).toBeTruthy();
    });

    it('going back or opening the product again starts with no choice; the list, Expanded rows and p4 show no option chips', () => {
      openHoodie();
      pick('size', 'M');
      press('products-place-back');
      expect(screen.queryByTestId('products-place-options')).toBeNull();
      press('product-variations-p6');
      expect(screen.getByTestId('products-option-size').textContent).toBe('Size');
      expect(footer()).toBe('Showing 4 of 4');
      press('products-place-back');
      press('product-variations-p4');
      expect(screen.queryByTestId('products-place-options')).toBeNull();
      press('products-settings-button');
      press('products-settings-variations-popover');
      press('products-settings-close');
      press('product-variations-p6');
      expect(rowIds()).toContain('M-Red');
      expect(screen.queryByTestId('products-place-options')).toBeNull();
    });

    it('Escape with an option chosen goes back to the list, and the product opens again with no choice', () => {
      openHoodie();
      pick('size', 'M');
      expect(footer()).toBe('Showing 2 of 4');
      act(() => { fireEvent.keyDown(document.body, { key: 'Escape' }); });
      expect(screen.queryByTestId('products-place')).toBeNull();
      expect(screen.queryByTestId('products-place-options')).toBeNull();
      press('product-variations-p6');
      expect(screen.getByTestId('products-option-size').textContent).toBe('Size');
      expect(footer()).toBe('Showing 4 of 4');
    });

    it('switching Variations away and back with an option chosen shows the list, not the product with its choice', () => {
      openHoodie();
      pick('size', 'M');
      expect(footer()).toBe('Showing 2 of 4');
      press('products-settings-button');
      press('products-settings-variations-popover');
      press('products-settings-close');
      press('products-settings-button');
      press('products-settings-variations-list');
      press('products-settings-close');
      expect(screen.queryByTestId('products-place')).toBeNull();
      expect(screen.queryByTestId('products-place-options')).toBeNull();
      press('product-variations-p6');
      expect(screen.getByTestId('products-option-size').textContent).toBe('Size');
      expect(footer()).toBe('Showing 4 of 4');
    });

    it('on a tablet the option chips sit under the column heads, above the first row', () => {
      openHoodie();
      const table = within(screen.getByTestId('products-table'));
      const head = table.getByTestId('product-table-head-name');
      const slot = table.getByTestId('products-place-options');
      const firstRow = table.getAllByTestId(/^product-row-/)[0];
      expect(head.compareDocumentPosition(slot) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(slot.compareDocumentPosition(firstRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('with no variant left the option chips still show', () => {
      openHoodie();
      pick('color', 'Red');
      pickStock('in_stock');
      pick('size', 'S');
      const slot = within(screen.getByTestId('products-place-options'));
      expect(slot.getByTestId('products-option-size')).toBeTruthy();
      expect(slot.getByTestId('products-option-color')).toBeTruthy();
      expect(rowIds()).toEqual([]);
    });

    it('on a phone the chips sit above the in-place list and narrow it', () => {
      setWindowWidth(390, 844);
      openHoodie();
      pick('color', 'Blue');
      const list = screen.getByTestId('products-list');
      const slot = within(list).getByTestId('products-place-options');
      const rows = list.querySelectorAll('[data-testid^="product-list-row-"]');
      expect(Array.from(rows, (row) => row.getAttribute('data-testid'))).toEqual(['product-list-row-S-Blue', 'product-list-row-M-Blue']);
      expect(slot.compareDocumentPosition(rows[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });
  });

  it("Open in place keeps p4's thumbnail without an image toggle", () => {
    storage();
    show();
    expect(screen.queryByTestId('product-image-toggle-p4')).toBeNull();
    expect(screen.getByTestId('product-image-placeholder-p4')).toBeTruthy();
  });

  it('a new device opens p4 in place: its variants A and B under a Products back link, which returns to the list', () => {
    storage();
    show();
    expect(rowIds()).toEqual(['v1', 'p4']);
    expect(toggle().hasAttribute('aria-expanded')).toBe(false);
    expect(toggle().textContent).toBe('2 variations');
    expect(toggle().getAttribute('aria-label')).toBe('2 variations, E2E product 4');
    expect(toggle().querySelector('svg')!.compareDocumentPosition(within(toggle()).getByText('2 variations'))
      & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    expect(screen.queryByTestId('products-place')).toBeNull();
    fireEvent.click(toggle());
    expect(screen.getByTestId('products-place-name').textContent).toBe('E2E product 4');
    expect(screen.getByTestId('products-place').contains(screen.getByTestId('products-place-back'))).toBe(true);
    expect(screen.getByTestId('products-place-back').textContent).toBe('Products');
    expect(rowIds()).toEqual(['v4a', 'v4b']);
    expect(cells('v4a')[0]).toBe('A');
    expect(cells('v4b')[0]).toBe('B');
    expect(footer()).toBe('Showing 2 of 2');
    press('products-place-back');
    expect(screen.queryByTestId('products-place')).toBeNull();
    expect(rowIds()).toEqual(['v1', 'p4']);
    expect(toggle().hasAttribute('aria-expanded')).toBe(false);
    expect(footer()).toBe('Showing 2 of 2');
  });

  describe('list filters with p4 open in place', () => {
    beforeEach(async () => {
      storage([`medusapos.pricing.${session.baseUrl}`, JSON.stringify(pricing)]);
      vi.stubGlobal('fetch', async () => Response.json({ collections: [{ id: 'pcol_featured', title: 'Featured' }] }));
      show([
        { ...products[0], categories: [{ id: 'cat_drinks', name: 'Drinks' }], tags: [{ id: 'tag_organic', value: 'Organic' }],
          collection_id: 'pcol_featured', variants: [{ ...products[0].variants[0],
            prices: [...eur(1000), { amount: 800, currency: 'EUR', kind: 'sale' }] }] },
        { ...products[1], variants: products[1].variants.map((variant) => ({ ...variant, stock: { status: 'out_of_stock', quantity: 0 } })) },
      ]);
      await screen.findByTestId('products-collections');
      fireEvent.click(toggle());
    });

    it.each([
      ['Category', () => pickCategory('cat_drinks')],
      ['Tags', () => { press('products-tags'); press('products-tag-tag_organic'); }],
      ['Collections', () => { press('products-collections'); press('products-collection-pcol_featured'); }],
      ['On Sale', () => press('filter-chip-onSale')],
    ] as const)('%s keeps both variations and filters the list on Back', (_, choose) => {
      choose();
      expect(rowIds()).toEqual(['v4a', 'v4b']);
      expect(footer()).toBe('Showing 2 of 2');
      press('products-place-back');
      expect(rowIds()).toEqual(['v1']);
      expect(footer()).toBe('Showing 1 of 2');
    });

    it('names only In Stock when p4 has no stock and list filters are selected', () => {
      pickCategory('cat_drinks');
      press('products-tags');
      press('products-tag-tag_organic');
      press('products-collections');
      press('products-collection-pcol_featured');
      press('filter-chip-onSale');
      pickStock('in_stock');
      expect(rowIds()).toEqual([]);
      expect(screen.getByTestId('products-no-match').textContent).toBe(PRODUCTS_NONE_MATCH(2, ['In Stock']));
      press('products-clear-filters');
      expect(rowIds()).toEqual(['v4a', 'v4b']);
      press('products-place-back');
      expect(rowIds()).toEqual(['v1', 'p4']);
    });
  });

  it('in place the In Stock pill narrows the variants, and n counts them of the product', () => {
    storage();
    show();
    pickStock('in_stock');
    fireEvent.click(toggle());
    expect(rowIds()).toEqual(['v4a']);
    expect(footer()).toBe('Showing 1 of 2');
  });

  it('a search shows the matching variant under p4 in the list and in place; back keeps the search and the chips', () => {
    storage();
    show();
    fireEvent.change(screen.getByTestId('products-search'), { target: { value: 'E2E-4B' } });
    expect(rowIds()).toEqual(['p4', 'v4b']);
    expect(toggle().hasAttribute('aria-expanded')).toBe(false);
    fireEvent.click(toggle());
    expect(rowIds()).toEqual(['v4b']);
    expect(footer()).toBe('Showing 1 of 2');
    // No variant left: the empty-state text, with the back row still shown.
    pickStock('in_stock');
    expect(rowIds()).toEqual([]);
    expect(screen.getByText(PRODUCTS_NONE_MATCH(2, ['“E2E-4B”', 'In Stock']))).toBeTruthy();
    expect(screen.getByTestId('products-place-back')).toBeTruthy();
    press('products-place-back');
    expect(screen.queryByTestId('products-place')).toBeNull();
    expect((screen.getByTestId('products-search') as HTMLInputElement).value).toBe('E2E-4B');
    expectStock('In Stock');
  });

  it('removes the search for this visit only and applies it again on reopening p4', () => {
    storage();
    show();
    fireEvent.change(screen.getByTestId('products-search'), { target: { value: 'E2E-4B' } });
    fireEvent.click(toggle());
    const chip = screen.getByTestId('products-place-search');
    expect(chip.textContent).toBe('E2E-4B');
    expect(within(chip).getByRole('button', { name: 'Remove search' })).toBe(screen.getByTestId('products-place-search-remove'));
    expect(rowIds()).toEqual(['v4b']);
    press('products-place-search-remove');
    expect(rowIds()).toEqual(['v4a', 'v4b']);
    expect(footer()).toBe('Showing 2 of 2');
    expect(screen.queryByTestId('products-place-search')).toBeNull();
    expect((screen.getByTestId('products-search') as HTMLInputElement).value).toBe('E2E-4B');
    expect(screen.getByTestId('products-place')).toBeTruthy();
    press('products-place-back');
    fireEvent.click(toggle());
    expect(screen.getByTestId('products-place-search').textContent).toBe('E2E-4B');
    expect(rowIds()).toEqual(['v4b']);
  });

  it('shows no search chip when the product name matches both variants', () => {
    storage();
    show();
    fireEvent.change(screen.getByTestId('products-search'), { target: { value: 'E2E product 4' } });
    fireEvent.click(toggle());
    expect(rowIds()).toEqual(['v4a', 'v4b']);
    expect(screen.queryByTestId('products-place-search')).toBeNull();
  });

  it('names only the stock pill when it leaves no variants after removing the search in place', () => {
    storage();
    show();
    fireEvent.change(screen.getByTestId('products-search'), { target: { value: 'E2E-4B' } });
    fireEvent.click(toggle());
    press('products-place-search-remove');
    pickStock('out_of_stock');
    expect(rowIds()).toEqual([]);
    expect(screen.getByTestId('products-no-match').textContent).toBe(PRODUCTS_NONE_MATCH(2, ['Out of Stock']));
  });

  it('on web Escape in place goes back to the list and keeps the search and the chips', () => {
    storage();
    show();
    fireEvent.change(screen.getByTestId('products-search'), { target: { value: 'E2E-4B' } });
    fireEvent.click(toggle());
    pickStock('in_stock');
    expect(screen.getByTestId('products-place')).toBeTruthy();
    act(() => { fireEvent.keyDown(document.body, { key: 'Escape' }); });
    expect(screen.queryByTestId('products-place')).toBeNull();
    expect((screen.getByTestId('products-search') as HTMLInputElement).value).toBe('E2E-4B');
    expectStock('In Stock');
    expect(rowIds()).toEqual([]);
  });

  it('on web Escape typed in the search box keeps the product open in place', () => {
    storage();
    show();
    fireEvent.click(toggle());
    const search = screen.getByTestId('products-search');
    act(() => { search.focus(); });
    act(() => { fireEvent.keyDown(search, { key: 'Escape' }); });
    expect(screen.getByTestId('products-place')).toBeTruthy();
  });

  it('on web Escape with the Product Settings sheet open does not go back', () => {
    storage();
    show();
    fireEvent.click(toggle());
    press('products-settings-button');
    act(() => { fireEvent.keyDown(document.body, { key: 'Escape' }); });
    expect(screen.getByTestId('products-place')).toBeTruthy();
    if (screen.queryByTestId('products-settings-close')) press('products-settings-close');
    act(() => { fireEvent.keyDown(document.body, { key: 'Escape' }); });
    expect(screen.queryByTestId('products-place')).toBeNull();
  });

  it('Escape on the list with nothing open in place changes nothing', () => {
    storage();
    show();
    expect(rowIds()).toEqual(['v1', 'p4']);
    expect(() => act(() => { fireEvent.keyDown(document.body, { key: 'Escape' }); })).not.toThrow();
    expect(rowIds()).toEqual(['v1', 'p4']);
  });

  it('shows variants in store order under plain headings and returns to the descending Product list', () => {
    storage();
    show();
    press('product-table-sort-name');
    fireEvent.click(toggle());
    expect(rowIds()).toEqual(['v4a', 'v4b']);
    expect(document.querySelector('[data-testid^="product-table-sort-"], [aria-sort], [data-testid^="product-table-resize-"]')).toBeNull();
    press('products-place-back');
    expect(rowIds()).toEqual(['p4', 'v1']);
    expect(within(screen.getByTestId('product-table-sort-name')).getByTestId('product-table-sort-name-desc')).toBeTruthy();
  });

  it('is kept per store: Expanded rows stored for this store gives sub-rows, stored for another store leaves Open in place', () => {
    storage(['medusapos.product-settings.https://store.test', JSON.stringify({ variations: 'popover' })]);
    show();
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle());
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
    expect(rowIds()).toEqual(['v1', 'p4', 'v4a', 'v4b']);
    expect(screen.queryByTestId('products-place')).toBeNull();
    cleanup();
    act(() => withdrawCatalogue('sale'));
    storage(['medusapos.product-settings.https://other.test', JSON.stringify({ variations: 'popover' })]);
    show();
    expect(toggle().hasAttribute('aria-expanded')).toBe(false);
    fireEvent.click(toggle());
    expect(screen.getByTestId('products-place-name').textContent).toBe('E2E product 4');
  });

  it('choosing Expanded rows in the sheet while p4 is open in place returns to the list with the sub-row toggle', () => {
    const data = storage();
    show();
    fireEvent.click(toggle());
    expect(rowIds()).toEqual(['v4a', 'v4b']);
    press('products-settings-button');
    expect(screen.getByTestId('products-settings-variations-list').getAttribute('aria-pressed')).toBe('true');
    press('products-settings-variations-popover');
    expect(screen.getByTestId('products-settings-variations-popover').getAttribute('aria-pressed')).toBe('true');
    expect(JSON.parse(data.get('medusapos.product-settings.https://store.test')!)).toEqual({ variations: 'popover', tileFields: DEFAULT_TILE_FIELDS, browse: 'tiles', tableColumns: DEFAULT_CATALOGUE_TABLE_COLUMNS, filterBar: { hidden: [] } });
    press('products-settings-close');
    expect(screen.queryByTestId('products-place')).toBeNull();
    expect(rowIds()).toEqual(['v1', 'p4']);
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle());
    expect(rowIds()).toEqual(['v1', 'p4', 'v4a', 'v4b']);
  });

  it('switching from Expanded rows to Open in place and back closes all products and clears their options', () => {
    show([products[1], hoodie]);
    press('product-variations-p4');
    press('product-option-p6-Size-M');
    expect(rowIds()).toEqual(['p4', 'v4a', 'v4b', 'p6', 'M-Blue', 'M-Red']);
    press('products-settings-button');
    press('products-settings-variations-list');
    press('products-settings-variations-popover');
    press('products-settings-close');
    expect(rowIds()).toEqual(['p4', 'p6']);
    press('product-variations-p6');
    expect(rowIds()).toEqual(['p4', 'p6', 'S-Blue', 'S-Red', 'M-Blue', 'M-Red']);
    expect(screen.getByTestId('product-p6-option-size').textContent).toBe('Size');
  });

  it('pressing the already chosen Expanded rows keeps the product open with its option', () => {
    show([hoodie]);
    press('product-option-p6-Size-M');
    press('products-settings-button');
    press('products-settings-variations-popover');
    press('products-settings-close');
    expect(rowIds()).toEqual(['p6', 'M-Blue', 'M-Red']);
    expect(screen.getByTestId('product-p6-option-size').textContent).toBe('Size: M');
  });

  // #592: the area's Variations save spreads the stored settings, so the Sale's Tile Fields choice survives it.
  it("choosing the other Variations option keeps the store's non-default Tile Fields", () => {
    const key = 'medusapos.product-settings.https://store.test';
    const tileFields = { ...DEFAULT_TILE_FIELDS, price: false, sku: true };
    const data = storage([key, JSON.stringify({ variations: 'list', tileFields })]);
    show();
    press('products-settings-button');
    expect(screen.getByTestId('products-settings-variations-list').getAttribute('aria-pressed')).toBe('true');
    press('products-settings-variations-popover');
    const stored = JSON.parse(data.get(key)!);
    expect(stored.variations).toBe('popover');
    expect(stored.tileFields).toEqual(tileFields);
  });

  it("is the Sale's own setting: a save through the Sale's hook is what the area shows, and the area's choice is what the Sale reads", () => {
    storage();
    show();
    const { result } = renderHook(() => useProductSettings(localStorage, session.baseUrl));
    expect(result.current.settings).toEqual({ variations: 'list', tileFields: DEFAULT_TILE_FIELDS, browse: 'tiles', tableColumns: DEFAULT_CATALOGUE_TABLE_COLUMNS, filterBar: { hidden: [] } });
    act(() => result.current.save({ variations: 'popover', tileFields: DEFAULT_TILE_FIELDS, browse: 'chips', tableColumns: DEFAULT_CATALOGUE_TABLE_COLUMNS, filterBar: { hidden: [] } }));
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    press('products-settings-button');
    press('products-settings-variations-list');
    expect(result.current.settings).toEqual({ variations: 'list', tileFields: DEFAULT_TILE_FIELDS, browse: 'chips', tableColumns: DEFAULT_CATALOGUE_TABLE_COLUMNS, filterBar: { hidden: [] } });
    expect(toggle().hasAttribute('aria-expanded')).toBe(false);
  });

  it('on a phone opens p4 in place: its variant rows under the back row, and back returns to the list', () => {
    setWindowWidth(390, 844);
    storage();
    show();
    const listRowIds = () => Array.from(document.querySelectorAll('[data-testid^="product-list-row-"]'))
      .map((row) => row.getAttribute('data-testid')!.replace('product-list-row-', ''));
    expect(listRowIds()).toEqual(['v1', 'p4']);
    fireEvent.click(toggle());
    expect(listRowIds()).toEqual(['v4a', 'v4b']);
    expect(screen.getByTestId('products-place').compareDocumentPosition(screen.getByTestId('products-list'))
      & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(footer()).toBe('Showing 2 of 2');
    press('products-place-back');
    expect(listRowIds()).toEqual(['v1', 'p4']);
  });
});

// The till reads product types from Medusa to display or sort by Type.
describe('the Type column', () => {
  const typed = [products[0], { ...products[1], type_id: 'ptyp_apparel' }];
  const stub = (...extraTypes: { id: string; value: string }[]) => {
    const data = new Map<string, string>([EXPANDED_ROWS]);
    vi.stubGlobal('localStorage', { getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => { data.set(key, value); }, removeItem: (key: string) => { data.delete(key); } });
    const fetchMock = vi.fn(async (input: string | URL | Request) => String(input).includes('/admin/product-types')
      ? new Response(JSON.stringify({ product_types: [{ id: 'ptyp_apparel', value: 'Apparel' }, ...extraTypes] }), { status: 200 })
      : new Response('{}', { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  };
  const typeReads = (fetchMock: ReturnType<typeof stub>) =>
    fetchMock.mock.calls.map(([input]) => String(input)).filter((url) => url.includes('/admin/product-types'));

  it('reads no product types while Type is off', async () => {
    const fetchMock = stub();
    sessionState.session = session;
    publishCatalogue(sale({ products: typed }));
    await mountRead();
    expect(screen.queryByTestId('product-type-p4')).toBeNull();
    expect(typeReads(fetchMock)).toEqual([]);
  });

  it('reads types once and applies the saved Type sort while the column is hidden', async () => {
    const fetchMock = stub({ id: 'ptyp_shoes', value: 'Shoes' });
    localStorage.setItem('medusapos.products-sort.https://store.test', JSON.stringify({ field: 'type', dir: 'asc' }));
    sessionState.session = session;
    publishCatalogue(sale({ products: [{ ...typed[0], type_id: 'ptyp_shoes' }, typed[1]] }));
    await mountRead();
    await waitFor(() => expect(screen.getAllByTestId(/^product-row-/).map((row) => row.getAttribute('data-testid')))
      .toEqual(['product-row-p4', 'product-row-v1']));
    expect(typeReads(fetchMock)).toHaveLength(1);
    expect(screen.queryAllByTestId(/^product-type-/)).toHaveLength(0);
  });

  it("with Type on reads the catalogue's type ids and shows the value on the product row and its sub-rows", async () => {
    const fetchMock = stub();
    localStorage.setItem('medusapos.products-area-columns.https://store.test', JSON.stringify({ type: true }));
    sessionState.session = session;
    publishCatalogue(sale({ products: typed }));
    await mountRead();
    expect(await screen.findByText('Apparel')).toBeTruthy();
    const reads = typeReads(fetchMock);
    expect(reads).toHaveLength(1);
    expect(new URL(reads[0]).searchParams.getAll('id[]')).toEqual(['ptyp_apparel']);
    expect(reads[0].startsWith('https://store.test/admin/product-types?')).toBe(true);
    expect(screen.getByTestId('product-type-p4').textContent).toBe('Apparel');
    expect(screen.getByTestId('product-type-v1').textContent).toBe('');
    fireEvent.click(screen.getByTestId('product-variations-p4'));
    expect(screen.getByTestId('product-type-v4a').textContent).toBe('Apparel');
    expect(screen.getByTestId('product-type-v4b').textContent).toBe('Apparel');
    expect(typeReads(fetchMock)).toHaveLength(1);
  });
});

it.each([
  [{ prices: false, stock: false, barcodes: false }, PRODUCTS_ADMIN_NOTE],
  [{ prices: true, stock: false, barcodes: false },
    'Regular prices can be edited here. Edit names, sale prices and stock in Medusa Admin.'],
  [{ prices: true, stock: true, barcodes: false },
    'Regular prices and stock counts can be edited here. Edit names and sale prices in Medusa Admin.'],
  [{ prices: false, stock: false, barcodes: true },
    'Barcodes can be edited here. Edit names, prices and stock in Medusa Admin.'],
  [{ prices: true, stock: false, barcodes: true },
    'Regular prices and barcodes can be edited here. Edit names, sale prices and stock in Medusa Admin.'],
  [{ prices: true, stock: true, barcodes: true },
    'Regular prices, stock counts and barcodes can be edited here. Edit names and sale prices in Medusa Admin.'],
  [{ prices: false, stock: false, barcodes: false, details: true },
    'Names can be edited here. Edit prices and stock in Medusa Admin.'],
  [{ prices: false, stock: false, barcodes: true, details: true },
    'Names and barcodes can be edited here. Edit prices and stock in Medusa Admin.'],
  [{ prices: true, stock: false, barcodes: false, details: true },
    'Names and regular prices can be edited here. Edit sale prices and stock in Medusa Admin.'],
  [{ prices: true, stock: false, barcodes: true, details: true },
    'Names, regular prices and barcodes can be edited here. Edit sale prices and stock in Medusa Admin.'],
  [{ prices: true, stock: true, barcodes: false, details: true },
    'Names, regular prices and stock counts can be edited here. Edit sale prices in Medusa Admin.'],
  [{ prices: true, stock: true, barcodes: true, details: true },
    'Names, regular prices, stock counts and barcodes can be edited here. Edit sale prices in Medusa Admin.'],
])('productsAdminNote describes the available edits for %j', (edits, expected) => {
  expect(productsAdminNote(edits)).toBe(expected);
});

describe('the Barcode column edit', () => {
  const syncContext: SyncContext = { connectorId: 'medusa', baseUrl: session.baseUrl, headers: { Authorization: 'Bearer t' }, pricingContext: pricing.pricingContext };
  const target = { productId: 'p1', variantId: 'v1' };
  const coded = products.map(product => ({ ...product,
    variants: product.variants.map(variant => ({ ...variant, barcode: 'code-' + variant.id })) }));
  const setUp = ({ editProducts = false, editVariants = true, contract = 32, pullOffline = false } = {}) => {
    localStorage.setItem('medusapos.products-area-columns.https://store.test', JSON.stringify({ barcode: true, regularPrice: true }));
    const fetchMock = vi.fn(async (input: string | URL | Request) => String(input).endsWith('/tally/v1/permissions')
      ? Response.json({ permissions: { editProducts, editVariants } }) : new Response('{}', { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);
    const productEdit = { read: vi.fn<ProductEdit['read']>().mockResolvedValue({ barcode: { value: 'code-v1' } }),
      update: vi.fn<ProductEdit['update']>() };
    const sync = vi.fn();
    sessionState.session = { ...session, capabilities: { pluginContract: contract } as Session['capabilities'] };
    publishCatalogue(sale({ products: coded, syncContext, productEdit, sync, pullState: pullOffline ? 'offline' : undefined }));
    return { productEdit, sync, fetchMock };
  };
  const row = (id: string) => within(screen.getByTestId(`product-row-${id}`));
  const input = (id: string) => row(id).getByTestId('product-edit-barcode') as HTMLInputElement;
  const typeBarcode = async (value: string) => {
    await mountRead();
    const field = input('v1');
    await act(async () => { fireEvent.focus(field); });
    fireEvent.change(field, { target: { value } });
    return field;
  };

  it('on a phone, where no barcode is edited, the note does not name barcodes', async () => {
    setWindowWidth(390, 844);
    setUp();
    await mountRead();
    await screen.findByTestId('products-list');
    expect(screen.getByTestId('products-admin-note').textContent).toBe(PRODUCTS_ADMIN_NOTE);
  });

  it('B1: editVariants alone enables each variant barcode and leaves product rows and Regular price read-only', async () => {
    const { fetchMock } = setUp();
    await mountRead();
    press('product-variations-p4');
    for (const id of ['v1', 'v4a', 'v4b']) expect(input(id).value).toBe('code-' + id);
    expect(screen.getByTestId('products-admin-note').textContent).toBe('Barcodes can be edited here. Edit names, prices and stock in Medusa Admin.');
    expect(row('p4').queryByTestId('product-edit-barcode')).toBeNull();
    expect(screen.queryAllByTestId(/^product-edit-basePrice-/)).toHaveLength(0);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/tally/v1/permissions'))).toHaveLength(1);
  });

  it.each([{ contract: 32, editVariants: false }, { contract: 31, editVariants: true }])(
    'B2: editProducts enables only Regular price with %j', async options => {
      setUp({ ...options, editProducts: true });
      await mountRead();
      expect(screen.queryByTestId('product-edit-barcode')).toBeNull();
      expect(row('v1').getByText('code-v1')).toBeTruthy();
      expect(screen.getByTestId('product-edit-basePrice-v1')).toBeTruthy();
    });

  it('B3: blur saves the trimmed barcode once and syncs without reading stock levels', async () => {
    const { productEdit, sync, fetchMock } = setUp();
    productEdit.update.mockResolvedValue({ status: 'saved', snapshot: { barcode: { value: '456' } } });
    const field = await typeBarcode('  456  ');
    await act(async () => { fireEvent.blur(field); });
    expect(productEdit.read).toHaveBeenCalledWith(syncContext, target);
    expect(productEdit.update).toHaveBeenCalledTimes(1);
    expect(productEdit.update).toHaveBeenCalledWith(syncContext, target, { field: 'barcode', from: 'code-v1', to: '456' });
    expect(sync).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/tally/v1/stock-levels'))).toHaveLength(0);
  });

  it('B4: a duplicate shows the store message in the row and restores the old barcode without syncing', async () => {
    const { productEdit, sync } = setUp();
    const message = 'Product variant with barcode: 123, already exists.';
    productEdit.update.mockResolvedValue({ status: 'refused', code: 'invalid', message });
    const field = await typeBarcode('123');
    await act(async () => { fireEvent.blur(field); });
    expect(row('v1').getByTestId('product-edit-notice').textContent).toContain(message);
    expect(input('v1').value).toBe('code-v1');
    expect(sync).not.toHaveBeenCalled();
  });

  it.each(['network', 'catalogue'])('B5: the barcode is read-only when the %s is offline', async source => {
    vi.mocked(useNetworkOnline).mockReturnValue(source !== 'network');
    setUp({ pullOffline: source === 'catalogue' });
    await mountRead();
    expect(screen.getByTestId('products-admin-note').textContent).toBe(PRODUCTS_ADMIN_NOTE);
    expect(screen.queryByTestId('product-edit-barcode')).toBeNull();
    expect(row('v1').getByText('code-v1')).toBeTruthy();
  });

  it('B6: Enter on an emptied barcode writes null', async () => {
    const { productEdit } = setUp();
    productEdit.update.mockResolvedValue({ status: 'saved', snapshot: { barcode: { value: null } } });
    const field = await typeBarcode('');
    await act(async () => { fireEvent.keyDown(field, { key: 'Enter' }); });
    expect(productEdit.update).toHaveBeenCalledWith(syncContext, target, { field: 'barcode', from: 'code-v1', to: null });
  });
});

// Row 78: a user the store allows edits a variant row's Regular price in place, through TallyUI's useProductEdit.
describe.each(['keypad', 'input'])('the Regular price edit, %s', (way) => {
  const keypad = way === 'keypad';
  beforeEach(() => { cells.keypad = keypad; });
  const syncContext: SyncContext = { connectorId: 'medusa', baseUrl: session.baseUrl, headers: { Authorization: 'Bearer t' }, pricingContext: pricing.pricingContext };
  const snapshot = (amount: number) => ({ basePrice: { amount, currency: 'EUR', taxInclusive: false } });
  const setUp = ({ editProducts = true, contract = 12, withEdit = true } = {}) => {
    const data = new Map<string, string>([EXPANDED_ROWS,
      ['medusapos.products-area-columns.https://store.test', JSON.stringify({ regularPrice: true })]]);
    vi.stubGlobal('localStorage', { getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => { data.set(key, value); }, removeItem: (key: string) => { data.delete(key); } });
    const fetchMock = vi.fn(async (input: string | URL | Request) => String(input).endsWith('/tally/v1/permissions')
      ? new Response(JSON.stringify({ permissions: { editProducts } }), { status: 200 }) : new Response('{}', { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);
    const productEdit = { read: vi.fn<ProductEdit['read']>().mockResolvedValue(snapshot(1000)), update: vi.fn<ProductEdit['update']>() };
    const sync = vi.fn();
    sessionState.session = { ...session, capabilities: { pluginContract: contract } as Session['capabilities'] };
    const catalogue = sale({ syncContext, sync, clearAndRefresh: () => {}, ...(withEdit ? { productEdit } : {}) });
    publishCatalogue(catalogue);
    const permissionReads = () => fetchMock.mock.calls.filter(([input]) => String(input).endsWith('/tally/v1/permissions'));
    return { productEdit, sync, permissionReads, catalogue };
  };
  const inputs = () => document.querySelectorAll('[data-testid^="product-edit-basePrice-"]');
  const openInput = async (productEdit: ReturnType<typeof setUp>['productEdit']) => {
    const input = await findCell('product-edit-basePrice-v1');
    await enterCell(input);
    await vi.waitFor(() => expect(input.value).toBe('10.00'));
    expect(productEdit.read).toHaveBeenCalledWith(syncContext, { productId: 'p1', variantId: 'v1' });
    return input;
  };
  const typeAndBlur = async (input: HTMLInputElement, text: string) => {
    await typeInCell(input, text);
    await leaveCell(input);
  };

  it('U1: with editProducts each variant row has an input, a product row none, and the note says prices can be edited', async () => {
    setUp();
    await mountRead();
    expect(await screen.findByTestId('product-edit-basePrice-v1')).toBeTruthy();
    fireEvent.click(screen.getByTestId('product-variations-p4'));
    expect(screen.getByTestId('product-edit-basePrice-v4a')).toBeTruthy();
    expect(screen.getByTestId('product-edit-basePrice-v4b')).toBeTruthy();
    expect(screen.queryByTestId('product-edit-basePrice-p4')).toBeNull();
    expect(screen.getByTestId('product-regular-price-p4').textContent).toBe('€20.00 – €25.00');
    expect((await findCell('product-edit-basePrice-v1')).value).toBe('€10.00');
    expect(screen.getByTestId('product-edit-basePrice-v1').tagName).toBe(keypad ? 'BUTTON' : 'INPUT');
    expect(screen.getByTestId('products-admin-note').textContent).toBe('Regular prices can be edited here. Edit names, sale prices and stock in Medusa Admin.');
  });

  it.runIf(!keypad).each([['ios', false], ['web', false], ['ios', true]] as const)(
    'selects the fresh regular price once only on focused native inputs (%s, early blur %s)', async (os, earlyBlur) => {
      const original = Platform.OS;
      Platform.OS = os;
      try {
        const { productEdit } = setUp();
        productEdit.read.mockResolvedValue(snapshot(725));
        await mountRead();
        const input = await findCell('product-edit-basePrice-v1');
        const setSelection = vi.fn(() => input.value);
        Object.assign(input, { setSelection });
        await act(async () => { input.focus(); if (earlyBlur) input.blur(); });
        expect(input.value).toBe('7.25');
        if (os === 'web' || earlyBlur) {
          expect(setSelection).not.toHaveBeenCalled();
          return;
        }
        expect(setSelection).toHaveBeenCalledWith(0, '7.25'.length);
        expect(setSelection).toHaveReturnedWith('7.25');
        fireEvent.change(input, { target: { value: '8' } });
        expect(input.value).toBe('8');
        fireEvent.change(input, { target: { value: '7.25' } });
        expect(setSelection).toHaveBeenCalledTimes(1);
      } finally { Platform.OS = original; }
    });

  it.each([
    ['prices and stock with the right', {}, true, productsAdminNote({ prices: true, stock: true, barcodes: false })],
    ['nothing without the right', { editProducts: false }, true, PRODUCTS_ADMIN_NOTE],
    ['nothing without an edit adapter', { withEdit: false }, true, PRODUCTS_ADMIN_NOTE],
    ['nothing while offline', {}, false, PRODUCTS_ADMIN_NOTE],
  ])('on a phone, where the sheet edits, the note names %s', async (_, options, online, note) => {
    vi.mocked(useNetworkOnline).mockReturnValue(online);
    setWindowWidth(390, 844);
    setUp({ contract: 19, ...options });
    await mountRead();
    await screen.findByTestId('products-list');
    expect(inputs()).toHaveLength(0);
    expect(screen.getByTestId('products-admin-note').textContent).toBe(note);
  });

  it('explains a denial on variant regular prices and counted stock only', async () => {
    setUp({ editProducts: false, contract: 19 });
    await mountRead();
    press('product-variations-p4');
    for (const id of ['product-regular-price-v1', 'product-stock-v1', 'product-regular-price-v4b']) {
      const trigger = screen.getByTestId(id).parentElement!;
      expect(trigger.tabIndex).toBe(0);
      expect(trigger.getAttribute('role')).toBe('presentation');
      fireEvent.focus(trigger);
      expect(screen.getByRole('tooltip').textContent).toBe("You don't have permission to edit products. An administrator can grant it in Medusa Admin.");
      fireEvent.blur(trigger);
      expect(screen.queryByRole('tooltip')).toBeNull();
    }
    for (const id of ['product-regular-price-p4', 'product-stock-p4', 'product-stock-v4b']) {
      expect(screen.getByTestId(id).closest('[tabindex="0"]')).toBeNull();
    }
  });

  it('U2: without editProducts, or on plugin contract 11 (which never asks), no input and the old note', async () => {
    const { permissionReads } = setUp({ editProducts: false });
    await mountRead();
    await vi.waitFor(() => expect(permissionReads()).toHaveLength(1));
    await act(async () => {});
    expect(inputs()).toHaveLength(0);
    expect(screen.getByTestId('product-regular-price-v1').textContent).toBe('€10.00');
    expect(screen.getByTestId('products-admin-note').textContent).toBe(PRODUCTS_ADMIN_NOTE);
    cleanup();
    act(() => withdrawCatalogue('sale'));
    const old = setUp({ contract: 11 });
    await mountRead();
    expect(inputs()).toHaveLength(0);
    expect(screen.getByTestId('products-admin-note').textContent).toBe(PRODUCTS_ADMIN_NOTE);
    expect(old.permissionReads()).toEqual([]);
    for (const id of ['product-regular-price-v1', 'product-stock-v1']) {
      expect(screen.getByTestId(id).closest('[tabindex="0"]')).toBeNull();
    }
    expect(screen.queryByText(/permission to edit products/)).toBeNull();
  });

  it('U3: with editProducts but no productEdit on the snapshot, no input', async () => {
    const { permissionReads } = setUp({ withEdit: false });
    await mountRead();
    await vi.waitFor(() => expect(permissionReads()).toHaveLength(1));
    await act(async () => {});
    expect(inputs()).toHaveLength(0);
    expect(screen.getByTestId('products-admin-note').textContent).toBe(PRODUCTS_ADMIN_NOTE);
  });

  it('does not reuse an earlier permission while a returning session awaits a fresh answer', async () => {
    setUp();
    const view = await mountRead();
    await screen.findByTestId('product-edit-basePrice-v1');
    const original = sessionState.session!;
    const answers: ((response: Response) => void)[] = [];
    vi.stubGlobal('fetch', () => new Promise<Response>(resolve => answers.push(resolve)));
    for (const token of ['other', original.token]) {
      sessionState.session = { ...original, token };
      view.rerender(<ProductsAreaScreen />);
      expect(inputs()).toHaveLength(0);
    }
    await act(async () => answers[0](Response.json({ permissions: { editProducts: true } })));
    expect(inputs()).toHaveLength(0);
    await act(async () => answers[1](Response.json({ permissions: { editProducts: false } })));
    expect(inputs()).toHaveLength(0);
  });

  it('shows a transparent border at rest and a box while focused', async () => {
    const { productEdit } = setUp();
    await mountRead();
    const input = await screen.findByTestId('product-edit-basePrice-v1');
    // React Native Web drops Tailwind classes. Read the current input props through the host fiber.
    type Fiber = { memoizedProps: { className?: string }; return: Fiber; alternate: Fiber | null };
    const keys = Object.keys(input);
    for (const focused of [false, true]) {
      if (focused) await openInput(productEdit);
      const host = (input as unknown as Record<string, Fiber>)[keys.find(key => key.startsWith('__reactFiber$'))!];
      const props = (input as unknown as Record<string, unknown>)[keys.find(key => key.startsWith('__reactProps$'))!];
      let fiber = (host.alternate && host.alternate.memoizedProps === props ? host.alternate : host).return;
      while (!fiber.memoizedProps.className) fiber = fiber.return;
      expect(fiber.memoizedProps.className).toContain(focused ? 'border-border bg-background' : 'border-transparent');
    }
  });

  it('U4: focus reads the variant, 12.50 and a blur writes the base price, and a save syncs the catalogue once', async () => {
    const { productEdit, sync, catalogue } = setUp();
    let saved!: () => void;
    productEdit.update.mockImplementation(() => new Promise((resolve) => {
      saved = () => resolve({ status: 'saved', snapshot: snapshot(1250) });
    }));
    await mountRead();
    const input = await openInput(productEdit);
    await typeAndBlur(input, '12.50');
    expect(screen.getByTestId('product-edit-busy-v1')).toBeTruthy();
    expect(input.value).toBe('12.50');
    await act(async () => { saved(); });
    expect(productEdit.update).toHaveBeenCalledWith(syncContext, { productId: 'p1', variantId: 'v1' },
      { field: 'basePrice', from: 1000, to: 1250, basis: { currency: 'EUR', taxInclusive: false } });
    // The closed keypad cell reads as money before the list has caught up, and after it. The native input keeps its text.
    expect(input.value).toBe(keypad ? '€12.50' : '12.50');
    expect(sync).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('product-edit-notice-v1')).toBeNull();
    const variant = { ...products[0].variants[0], prices: eur(1250) };
    act(() => publishCatalogue({ ...catalogue, products: [{ ...products[0], variants: [variant] }, products[1]] }));
    expect(input.value).toBe(keypad ? '€12.50' : '12.50');
  });

  it('shows a later catalogue price after leaving the regular price unchanged', async () => {
    const { productEdit, catalogue } = setUp();
    await mountRead();
    const input = await openInput(productEdit);
    await leaveCell(input);
    expect(input.value).toBe(keypad ? '€10.00' : '10.00');
    const variant = { ...products[0].variants[0], prices: eur(1400) };
    act(() => publishCatalogue({ ...catalogue, products: [{ ...products[0], variants: [variant] }, products[1]] }));
    expect(input.value).toBe('€14.00');
  });

  const blurWithStalePrice = async () => {
    const { productEdit, catalogue } = setUp();
    await mountRead();
    const input = await openInput(productEdit);
    await typeInCell(input, '12.50');
    const variant = { ...products[0].variants[0], prices: eur(1400) };
    act(() => publishCatalogue({ ...catalogue, products: [{ ...products[0], variants: [variant] }, products[1]] }));
    await typeAndBlur(input, '10.00');
    expect(productEdit.update).not.toHaveBeenCalled();
    expect(screen.getByTestId('product-edit-error-v1').textContent).toBe(
      'The price changed to €14.00 while this field was open. Press the field to read it again.');
    expect(input.value).toBe('10.00');
    return { productEdit, input, catalogue };
  };

  it('keeps the typed old price with a warning until refocus, then writes from the fresh price', async () => {
    const { productEdit, input } = await blurWithStalePrice();
    productEdit.read.mockResolvedValue(snapshot(1400));
    productEdit.update.mockResolvedValue({ status: 'saved', snapshot: snapshot(1000) });
    await enterCell(input);
    expect(screen.queryByTestId('product-edit-error-v1')).toBeNull();
    expect(input.value).toBe('14.00');
    await typeAndBlur(input, '10.00');
    expect(productEdit.update).toHaveBeenCalledTimes(1);
    expect(productEdit.update).toHaveBeenCalledWith(syncContext, { productId: 'p1', variantId: 'v1' },
      { field: 'basePrice', from: 1400, to: 1000, basis: { currency: 'EUR', taxInclusive: false } });
  });

  it('says nothing when the price field is read again and left untouched while the catalogue changes', async () => {
    const { productEdit, input, catalogue } = await blurWithStalePrice();
    productEdit.read.mockResolvedValue(snapshot(1400));
    await enterCell(input);
    const variant = { ...products[0].variants[0], prices: eur(1600) };
    act(() => publishCatalogue({ ...catalogue, products: [{ ...products[0], variants: [variant] }, products[1]] }));
    await leaveCell(input);
    expect(screen.queryByTestId('product-edit-error-v1')).toBeNull();
    expect(input.value).toBe('€16.00');
  });

  it('accepts typing back to the original price silently when the catalogue has not changed', async () => {
    const { productEdit } = setUp();
    await mountRead();
    const input = await openInput(productEdit);
    await typeInCell(input, '12.50');
    await typeAndBlur(input, '10.00');
    expect(screen.queryByTestId('product-edit-error-v1')).toBeNull();
    expect(productEdit.update).not.toHaveBeenCalled();
  });

  it.runIf(!keypad)('Escape clears the stale price warning and shows the catalogue price', async () => {
    const { productEdit, input } = await blurWithStalePrice();
    await act(async () => { fireEvent.keyDown(input, { key: 'Escape' }); });
    expect(screen.queryByTestId('product-edit-error-v1')).toBeNull();
    expect(input.value).toBe('€14.00');
    expect(productEdit.update).not.toHaveBeenCalled();
  });

  it('U5: a refused forbidden write shows its notice and does not sync', async () => {
    const { productEdit, sync } = setUp();
    productEdit.update.mockResolvedValue({ status: 'refused', code: 'forbidden' });
    await mountRead();
    const input = await openInput(productEdit);
    await typeAndBlur(input, '12.50');
    const notice = await screen.findByTestId('product-edit-notice-v1');
    expect(notice.getAttribute('role')).toBe('alert');
    expect(notice.textContent).toContain('This store does not let you edit products.');
    expect(input.value).toBe('10.00');
    expect(sync).not.toHaveBeenCalled();
    await typeInCell(input, '11.00');
    expect(input.value).toBe('11.00');
    fireEvent.click(within(notice).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByTestId('product-edit-notice-v1')).toBeNull();
    expect(input.value).toBe('11.00');
  });

  it('an unconfirmed write shows the catalogue price', async () => {
    const { productEdit } = setUp();
    productEdit.update.mockRejectedValue(new Error('Connection lost'));
    await mountRead();
    const input = await openInput(productEdit);
    await typeAndBlur(input, '12.50');
    expect((await screen.findByTestId('product-edit-notice-v1')).textContent).toContain('did not confirm');
    expect(input.value).toBe('€10.00');
  });

  it('offline: an open price stays with its text, and is plain once it is closed', async () => {
    const { productEdit, catalogue } = setUp();
    await mountRead();
    const input = await openInput(productEdit);
    if (!keypad) await act(async () => { input.focus(); }); // Escape blurs only a field that has the focus.
    await typeInCell(input, '4.25');
    await connect(false, catalogue);
    expect(screen.getByTestId('product-edit-basePrice-v1')).toBe(input);
    expect(keypad ? screen.getByTestId('product-edit-basePrice-v1-value').textContent : input.value).toBe('4.25');
    await escapeCell(input);
    expect(inputs()).toHaveLength(0);
    expect(screen.getByTestId('product-regular-price-v1').textContent).toBe('€10.00');
    expect(productEdit.update).not.toHaveBeenCalled();
  });

  it.each([
    ['unconfirmed', 'The store did not confirm the change. Check it in the store before trying again.'],
    ['refused', 'This store does not let you edit products.'],
  ])('offline: a price being saved stays, and its %s change is readable', async (outcome, message) => {
    const { productEdit, catalogue } = setUp();
    let settle!: () => void;
    productEdit.update.mockImplementation(() => new Promise((resolve, reject) => {
      settle = () => outcome === 'refused' ? resolve({ status: 'refused', code: 'forbidden' }) : reject(new Error('Connection lost'));
    }));
    await mountRead();
    const input = await openInput(productEdit);
    await typeAndBlur(input, '12.50');
    await connect(false, catalogue);
    expect(screen.getByTestId('product-edit-basePrice-v1')).toBe(input);
    expect(input.value).toBe('12.50');
    await act(async () => { settle(); });
    const notice = screen.getByTestId('product-edit-notice-v1');
    expect(notice.textContent).toContain(message);
    fireEvent.click(within(notice).getByRole('button', { name: 'Dismiss' }));
    expect(inputs()).toHaveLength(0);
    expect(screen.getByTestId('product-regular-price-v1')).toBeTruthy();
  });

  it('offline: a denied login keeps its cell with the tooltip', async () => {
    const { catalogue } = setUp({ editProducts: false, contract: 19 });
    await mountRead();
    await connect(false, catalogue);
    fireEvent.focus(screen.getByTestId('product-regular-price-v1').parentElement!);
    expect(screen.getByRole('tooltip').textContent).toContain("You don't have permission to edit products.");
  });

  it('U6: abc and a blur shows the error line and writes nothing', async () => {
    const { productEdit } = setUp();
    await mountRead();
    const input = await openInput(productEdit);
    await typeAndBlur(input, 'abc');
    expect(input.value).toBe('abc');
    expect(screen.getByTestId('product-edit-error-v1').textContent).toBe('Enter a number.');
    expect(screen.getByTestId('product-edit-error-v1').getAttribute('role')).toBe('alert');
    expect(productEdit.update).not.toHaveBeenCalled();
  });

  it.runIf(!keypad)('E1: Escape restores the price and blurs without writing', async () => {
    const { productEdit } = setUp();
    await mountRead();
    const input = await openInput(productEdit);
    await act(async () => { input.focus(); });
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: '12.50' } });
    await act(async () => { fireEvent.keyDown(input, { key: 'Escape' }); });
    expect(input.value).toBe('10.00');
    expect(document.activeElement).not.toBe(input);
    await act(async () => { fireEvent.blur(input); });
    expect(productEdit.update).not.toHaveBeenCalled();
  });

  it.runIf(!keypad)('E2: Escape clears the price error and restores the price without writing', async () => {
    const { productEdit } = setUp();
    await mountRead();
    const input = await openInput(productEdit);
    await typeAndBlur(input, 'abc');
    expect(screen.getByTestId('product-edit-error-v1')).toBeTruthy();
    await act(async () => { input.focus(); });
    await act(async () => { fireEvent.keyDown(input, { key: 'Escape' }); });
    expect(screen.queryByTestId('product-edit-error-v1')).toBeNull();
    expect(input.value).toBe('10.00');
    expect(productEdit.update).not.toHaveBeenCalled();
  });

  it.runIf(keypad).each([['EUR', '€10.00', '10.00', 1250], ['JPY', '¥1,000', '1000', 700]] as const)(
    'a price in %s closed without a change reads as money again, and the next press opens the plain number', async (currency, money, plain, to) => {
      const { productEdit, catalogue } = setUp();
      const read = { basePrice: { amount: 1000, currency, taxInclusive: false } };
      productEdit.read.mockResolvedValue(read);
      productEdit.update.mockResolvedValue({ status: 'saved', snapshot: read });
      publishCatalogue({ ...catalogue, currency, products: [{ ...products[0],
        variants: [{ ...products[0].variants[0], prices: [{ amount: 1000, currency, kind: 'base' }] }] }] });
      await mountRead();
      const cell = await findCell('product-edit-basePrice-v1');
      expect(cell.value).toBe(money);
      await enterCell(cell);
      await leaveCell(cell);
      expect(cell.value).toBe(money);
      expect(productEdit.update).not.toHaveBeenCalled();
      await enterCell(cell);
      expect(screen.getByTestId('product-edit-basePrice-v1-value').textContent).toBe(plain);
      await typeAndBlur(cell, currency === 'EUR' ? '12.50' : '700');
      expect(productEdit.update.mock.calls.map(([, , edit]) => [edit.from, edit.to])).toEqual([[1000, to]]);
    });

  // 'XXX' is the currency the formatter has no text for.
  it.runIf(keypad).each([['EUR', '€11.00'], ['XXX', '11.00']])(
    "closed without a change, the cell shows the store's own price in %s", async (currency, shown) => {
      const { productEdit } = setUp();
      productEdit.read.mockResolvedValue({ basePrice: { amount: 1100, currency, taxInclusive: false } });
      await mountRead();
      const cell = await findCell('product-edit-basePrice-v1');
      expect(cell.value).toBe('€10.00');
      await enterCell(cell);
      await leaveCell(cell);
      expect(cell.value).toBe(shown);
      expect(productEdit.update).not.toHaveBeenCalled();
    });

  it.runIf(keypad)('warns when the price seen on the closed cell is typed again and the store has changed it since', async () => {
    const { productEdit } = setUp();
    await act(async () => {
      render(<MoneyFormatProvider format={{ decimalSeparator: ',' }}><ProductsAreaScreen /><PortalHost /></MoneyFormatProvider>);
    });
    const cell = await findCell('product-edit-basePrice-v1');
    await enterCell(cell);
    await leaveCell(cell);
    expect(cell.value).toBe('€10,00');
    let answer!: () => void;
    productEdit.read.mockImplementationOnce(() => new Promise((resolve) => { answer = () => resolve(snapshot(1200)); }));
    await enterCell(cell);
    for (const key of ['1', '0', 'decimal', '0', '0']) press(`product-edit-basePrice-v1-keypad-key-${key}`);
    await leaveCell(cell);
    await act(async () => { answer(); });
    expect(screen.getByTestId('product-edit-error-v1').textContent).toContain('The price changed to €12,00');
    expect(cell.value).toBe('10,00');
    expect(productEdit.update).not.toHaveBeenCalled();
  });

  it.runIf(keypad).each([
    ['EUR', { decimalSeparator: ',' }, '10,00', ['1', '2', 'decimal', '5'], '12,5', 1250],
    ['JPY', undefined, '1000', ['7', '0', '0'], '700', 700],
  ] as const)('the keypad types a price in %s with the separator %o', async (currency, format, shown, keys, typed, to) => {
    const { productEdit, catalogue } = setUp();
    const read = { basePrice: { amount: 1000, currency, taxInclusive: false } };
    productEdit.read.mockResolvedValue(read);
    productEdit.update.mockResolvedValue({ status: 'saved', snapshot: read });
    publishCatalogue({ ...catalogue, currency, products: [{ ...products[0],
      variants: [{ ...products[0].variants[0], prices: [{ amount: 1000, currency, kind: 'base' }] }] }] });
    await act(async () => { render(<MoneyFormatProvider format={format}><ProductsAreaScreen /><PortalHost /></MoneyFormatProvider>); });
    const id = 'product-edit-basePrice-v1';
    const cell = await findCell(id);
    let answer!: () => void;
    productEdit.read.mockImplementationOnce(() => new Promise((resolve) => { answer = () => resolve(read); }));
    await enterCell(cell);
    // The same figure and places before the read as after it.
    for (const settle of [() => {}, () => answer()]) {
      await act(async () => { settle(); });
      expect(screen.getByTestId(`${id}-value`).textContent).toBe(shown);
      expect(!!screen.queryByTestId(`${id}-keypad-key-decimal`)).toBe(currency === 'EUR');
    }
    for (const key of keys) press(`${id}-keypad-key-${key}`);
    expect(screen.getByTestId(`${id}-value`).textContent).toBe(typed);
    await leaveCell(cell);
    expect(productEdit.update.mock.calls.map(([, , edit]) => edit.to)).toEqual([to]);
  });
});

describe.each(['keypad', 'input'])('the Stock count edit, %s', (way) => {
  const keypad = way === 'keypad';
  beforeEach(() => { cells.keypad = keypad; });
  const syncContext: SyncContext = { connectorId: 'medusa', baseUrl: session.baseUrl, headers: { Authorization: 'Bearer t' }, pricingContext: pricing.pricingContext };
  const setUp = ({ editProducts = true, contract = 19, level = 200, getBody }: { editProducts?: boolean; contract?: number; level?: number; getBody?: unknown } = {}) => {
    const store = { quantity: 6 };
    const stockLevel = (variantId: string) => ({ variantId, inventoryItemId: 'i1', location: { id: 'sloc_1', name: 'Main' }, stockedQuantity: store.quantity });
    const fetchMock = vi.fn(async (input: string | URL | Request, options?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/tally/v1/permissions') return Response.json({ permissions: { editProducts } });
      if (url.pathname === '/tally/v1/stock-levels') {
        if (options?.method === 'GET') return Response.json(getBody ?? stockLevel(url.searchParams.get('variantId')!), { status: level });
        if (options?.method === 'POST') {
          const body = JSON.parse(String(options.body));
          if (body.expectedStockedQuantity !== store.quantity) {
            return Response.json({ code: 'stock_changed', message: 'Stock changed', level: stockLevel(body.variantId) }, { status: 409 });
          }
          store.quantity = body.stockedQuantity;
          return Response.json(stockLevel(body.variantId));
        }
      }
      return Response.json({}, { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const productEdit = { read: vi.fn<ProductEdit['read']>().mockResolvedValue({ basePrice: { amount: 1000, currency: 'EUR', taxInclusive: false } }),
      update: vi.fn<ProductEdit['update']>() };
    const sync = vi.fn();
    sessionState.session = { ...session, capabilities: { pluginContract: contract } as Session['capabilities'] };
    const catalogue = sale({ syncContext, productEdit, sync, clearAndRefresh: () => {} });
    publishCatalogue(catalogue);
    const writes = () => fetchMock.mock.calls.filter(([url, options]) => String(url).endsWith('/tally/v1/stock-levels') && options?.method === 'POST')
      .map(([, options]) => JSON.parse(String(options?.body)));
    return { store, fetchMock, writes, sync, catalogue, productEdit };
  };
  const updatedVariant = { ...products[0].variants[0], stock: { status: 'in_stock', quantity: 8 } };
  const updatedProducts = [{ ...products[0], variants: [updatedVariant] }, products[1]];
  const openInput = async () => {
    const input = await findCell('product-edit-stockOnHand-v1');
    expect(input.value).toBe('5');
    await enterCell(input);
    await vi.waitFor(() => expect(input.value).toBe('6'));
    return input;
  };
  const typeAndBlur = async (input: HTMLInputElement, text: string) => {
    await typeInCell(input, text);
    await leaveCell(input);
  };

  it('names editable prices and stock counts with the product and its variant attributes', async () => {
    const { catalogue } = setUp();
    const shirt = { ...products[1], title: 'Shirt', options: [{ id: 'size', title: 'Size', values: [{ value: 'M' }, { value: 'L' }] }],
      variants: products[1].variants.map((variant, index) => {
        const size = index === 0 ? 'M' : 'L';
        return { ...variant, title: size, stock: { status: 'in_stock', quantity: 2 }, options: [{ option_id: 'size', value: size }] };
      }) };
    publishCatalogue({ ...catalogue, products: [shirt] });
    await mountRead();
    fireEvent.click(screen.getByTestId('product-variations-p4'));
    const role = keypad ? 'button' : 'textbox';
    for (const [id, size, price] of [['v4a', 'M', '€20.00'], ['v4b', 'L', '€25.00']]) {
      expect(screen.getByRole(role, { name: `Regular price of Shirt · ${size} (Size: ${size})${keypad ? `: ${price}` : ''}` }))
        .toBe(screen.getByTestId(`product-edit-basePrice-${id}`));
      expect(screen.getByRole(role, { name: `Stock of Shirt · ${size} (Size: ${size})${keypad ? ': 2' : ''}` }))
        .toBe(screen.getByTestId(`product-edit-stockOnHand-${id}`));
    }
  });

  it('S1: a tracked variant row has a stock input, an untracked one and a product row none', async () => {
    setUp();
    await mountRead();
    expect(await screen.findByTestId('product-edit-stockOnHand-v1')).toBeTruthy();
    const field = ownClasses(screen.getByTestId('product-edit-stockOnHand-v1'));
    expect(field).toContain('text-center');
    expect(field).not.toContain('text-right');
    expect(screen.getByTestId('product-edit-stockOnHand-v1').tagName).toBe(keypad ? 'BUTTON' : 'INPUT');
    fireEvent.click(screen.getByTestId('product-variations-p4'));
    expect(screen.getByTestId('product-edit-stockOnHand-v4a')).toBeTruthy();
    expect(screen.queryByTestId('product-edit-stockOnHand-v4b')).toBeNull();
    expect(screen.getByTestId('product-stock-v4b').textContent).toBe('On backorder');
    expect(screen.queryByTestId('product-edit-stockOnHand-p4')).toBeNull();
    expect(screen.getByTestId('product-stock-p4')).toBeTruthy();
    expect(screen.getByTestId('products-admin-note').textContent).toBe('Regular prices and stock counts can be edited here. Edit names and sale prices in Medusa Admin.');
  });

  it.runIf(!keypad).each([['ios', false], ['web', false], ['ios', true]] as const)(
    'selects the fresh stock count once only on focused native inputs (%s, early blur %s)', async (os, earlyBlur) => {
      const original = Platform.OS;
      Platform.OS = os;
      try {
        const { store } = setUp();
        store.quantity = 62;
        await mountRead();
        const input = await findCell('product-edit-stockOnHand-v1');
        const setSelection = vi.fn(() => input.value);
        Object.assign(input, { setSelection });
        await act(async () => { input.focus(); if (earlyBlur) input.blur(); });
        expect(input.value).toBe('62');
        if (os === 'web' || earlyBlur) {
          expect(setSelection).not.toHaveBeenCalled();
          return;
        }
        expect(setSelection).toHaveBeenCalledWith(0, '62'.length);
        expect(setSelection).toHaveReturnedWith('62');
        fireEvent.change(input, { target: { value: '8' } });
        expect(input.value).toBe('8');
        fireEvent.change(input, { target: { value: '62' } });
        expect(setSelection).toHaveBeenCalledTimes(1);
      } finally { Platform.OS = original; }
    });

  it('S2: focus reads the count, 7 and a blur writes it and syncs once', async () => {
    const { fetchMock, writes, sync } = setUp();
    await mountRead();
    const input = await openInput();
    expect(fetchMock).toHaveBeenCalledWith(`${session.baseUrl}/tally/v1/stock-levels?variantId=v1`, expect.objectContaining({ method: 'GET' }));
    await typeAndBlur(input, '7');
    expect(writes()).toEqual([{ variantId: 'v1', locationId: 'sloc_1', expectedStockedQuantity: 6, stockedQuantity: 7 }]);
    expect(sync).toHaveBeenCalledTimes(1);
    expect(input.value).toBe('7');
  });

  it.each([['counted', 19, 5, true], ['counted, below the contract', 18, 5, false], ['not counted', 19, undefined, false]] as const)(
    'the phone sheet and the stock of a variant that is %s', async (_, contract, inventory_quantity, edits) => {
      setWindowWidth(390, 844);
      const { writes, sync, catalogue } = setUp({ contract });
      const [product] = medusaProducts;
      publishCatalogue({ ...catalogue, traits: medusaProductTraits,
        products: [{ ...product, variants: [{ ...product.variants[0], inventory_quantity }] }] });
      await mountRead();
      await act(async () => { press('product-open-v1'); });
      const row = within(screen.getByTestId('product-edit-sheet-row-stock'));
      const stock = 'product-edit-stockOnHand';
      const button = row.queryByTestId(stock);
      expect(!!button).toBe(edits);
      expect(screen.getByTestId('product-edit-basePrice')).toBeTruthy();
      if (!button) {
        expect(row.getByTestId('product-stock-quantity').textContent).toBe(inventory_quantity === undefined ? '—' : '5');
        expect(row.getByText('Not editable from the till.')).toBeTruthy();
        return;
      }
      expect(button.textContent).toBe('6');
      // The count is a button that opens a keypad above the sheet.
      await act(async () => { fireEvent.click(button); });
      await vi.waitFor(() => expect(row.queryByTestId('product-edit-busy')).toBeNull());
      expect(screen.getByTestId(`${stock}-value`).textContent).toBe('6');
      press(`${stock}-keypad-key-8`);
      expect(writes()).toEqual([]);
      await act(async () => { press(`${stock}-done`); });
      expect(writes()).toEqual([{ variantId: 'v1', locationId: 'sloc_1', expectedStockedQuantity: 6, stockedQuantity: 8 }]);
      expect(sync).toHaveBeenCalledTimes(1);
      expect(button.textContent).toBe('8');
    });

  it('a refused stock count restores the store count and keeps the notice', async () => {
    const { fetchMock } = setUp();
    await mountRead();
    const input = await openInput();
    fetchMock.mockResolvedValueOnce(Response.json({}, { status: 422 }));
    await typeAndBlur(input, '9');
    expect((await screen.findByTestId('product-edit-stock-notice-v1')).textContent).toContain('The store refused this value.');
    expect(input.value).toBe('6');
    await typeInCell(input, '8');
    expect(input.value).toBe('8');
  });

  it('S3: a changed store count shows the conflict notice', async () => {
    const { store, sync } = setUp();
    await mountRead();
    const input = await openInput();
    store.quantity = 7;
    await typeAndBlur(input, '9');
    const notice = await screen.findByTestId('product-edit-stock-notice-v1');
    expect(notice.getAttribute('role')).toBe('alert');
    expect(notice.textContent).toContain('The store has changed this to 7. Nothing was saved.');
    expect(input.value).toBe('7');
    expect(sync).not.toHaveBeenCalled();
    fireEvent.click(within(notice).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByTestId('product-edit-stock-notice-v1')).toBeNull();
  });

  it.each([{ editProducts: false, contract: 19 }, { editProducts: true, contract: 18 }])(
    'S4: without editProducts or below contract 19 no stock input ($editProducts, $contract)', async options => {
      const { fetchMock } = setUp(options);
      await mountRead();
      expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/tally/v1/permissions'))).toBe(true);
      expect(document.querySelector('[data-testid^="product-edit-stockOnHand-"]')).toBeNull();
      expect(screen.getByTestId('product-stock-v1').textContent).toBe('5');
    });

  it.each([422, 404, 403])('S5: a variant the store does not track shows its text and no error (%i)', async level => {
    setUp({ level });
    await mountRead();
    const input = await screen.findByTestId('product-edit-stockOnHand-v1');
    await enterCell(input);
    expect(screen.getByTestId('product-stock-v1').textContent).toBe('5');
    expect(screen.queryByTestId('product-edit-stockOnHand-v1')).toBeNull();
    expect(screen.queryByTestId('product-edit-stock-error-v1')).toBeNull();
    expect(screen.queryByTestId('product-edit-stock-notice-v1')).toBeNull();
    // A login that lost the right is told once, above the table.
    expect(screen.queryByTestId('products-stock-setup')?.textContent).toBe(level === 403 ? PRODUCTS_EDIT_DENIED : undefined);
  });

  describe('a count of Medusa stock items', () => {
    const id = 'product-edit-stockOnHand-v1';
    const level = (stocked_quantity: number, reserved_quantity: number, location_id = 'sloc_1') => ({ location_id, stocked_quantity, reserved_quantity });
    const item = (location_levels: ReturnType<typeof level>[], required_quantity = 1) => ({ required_quantity, inventory: { location_levels } });
    const medusa = (...inventory_items: ReturnType<typeof item>[]) => [{ ...medusaProducts[0],
      variants: [{ ...medusaProducts[0].variants[0], manage_inventory: true, inventory_items }] }];
    // As the till builds them: only the levels at its own location count.
    const tillTraits = createMedusaAdminUserConnector({ stockLocationId: 'sloc_1' }).traits.product;
    const start = async (inventory: ReturnType<typeof item>[], inStock: number, options: Parameters<typeof setUp>[0] = {}) => {
      const made = setUp(options);
      made.store.quantity = inStock;
      const show = (...items: ReturnType<typeof item>[]) => act(async () => publishCatalogue({ ...made.catalogue, traits: tillTraits, products: medusa(...items) }));
      await show(...inventory);
      await mountRead();
      const sent = () => made.writes().map((body) => [body.expectedStockedQuantity, body.stockedQuantity]);
      return { ...made, show, sent };
    };
    const line = () => screen.queryByTestId('product-edit-stock-reserved-v1')?.textContent;
    const error = () => screen.queryByTestId('product-edit-stock-error-v1')?.textContent;
    const shown = (cell: HTMLInputElement) => keypad ? screen.getByTestId(`${id}-value`).textContent : cell.value;
    const keys = (text: string) => { for (const key of text) press(`${id}-keypad-key-${key}`); };
    /** The store's next count waits for the returned function. */
    const hold = (fetchMock: ReturnType<typeof setUp>['fetchMock'], stockedQuantity: number) => {
      let settle!: () => void;
      const answer = new Promise<void>((resolve) => { settle = resolve; });
      fetchMock.mockImplementationOnce(() => answer.then(() => Response.json({ variantId: 'v1', inventoryItemId: 'i1',
        location: { id: 'sloc_1', name: 'Main' }, stockedQuantity })));
      return () => act(async () => { settle(); });
    };

    it.each([
      { row: 1, levels: [level(12, 0)], rest: '12', typed: 9, says: undefined, after: '9' },
      { row: 2, levels: [level(12, 2)], rest: '10', typed: 11, says: '12 in stock, 2 reserved', after: '9' },
      { row: 5, levels: [level(12, 2)], rest: '10', typed: 10, says: '12 in stock, 2 reserved', after: '8' },
      { row: 9, levels: [level(12, 0), level(5, 3, 'sloc_2')], rest: '12', typed: 9, says: undefined, after: '9' },
      { row: 13, levels: [level(3, 5)], rest: '-2', typed: 8, says: '3 in stock, 5 reserved', after: '3' },
    ])('row $row: $typed typed after the read is written as the number in stock', async ({ levels, rest, typed, says, after }) => {
      const { stocked_quantity: inStock } = levels[0];
      const { sent } = await start([item(levels)], inStock);
      const cell = await findCell(id);
      expect(cell.value).toBe(rest);
      expect(line()).toBeUndefined();
      await enterCell(cell);
      expect(shown(cell)).toBe(String(inStock));
      expect(line()).toBe(says);
      await typeAndBlur(cell, String(typed));
      expect(sent()).toEqual([[inStock, typed]]);
      expect(error()).toBeUndefined();
      expect(line()).toBeUndefined();
      expect(cell.value).toBe(after);
    });

    it('row 6: opened and left untouched, the row says again what can be sold', async () => {
      const { sent, show } = await start([item([level(12, 2)])], 12);
      const cell = await findCell(id);
      await enterCell(cell);
      expect(shown(cell)).toBe('12');
      await leaveCell(cell);
      expect([cell.value, error(), line()]).toEqual(['10', undefined, undefined]);
      // One more unit is reserved, and then two more are delivered.
      await show(item([level(12, 3)]));
      expect(cell.value).toBe('9');
      await show(item([level(14, 5)]));
      expect(cell.value).toBe('9');
      expect(sent()).toEqual([]);
    });

    it('row 8: the count typed again after the store changed it is not written', async () => {
      const { sent, show } = await start([item([level(12, 2)])], 12);
      const cell = await findCell(id);
      await enterCell(cell);
      await typeInCell(cell, '9');
      await show(item([level(11, 2)]));
      await typeAndBlur(cell, '12');
      expect(sent()).toEqual([]);
      expect(error()).toBe('The count changed to 11 while this field was open. Press the field to read it again.');
      expect(line()).toBe('11 in stock, 2 reserved');
    });

    it('says nothing when the catalogue only catches up with the count just read', async () => {
      const { sent, show } = await start([item([level(7, 2)])], 12);
      const cell = await findCell(id);
      await enterCell(cell);
      await typeInCell(cell, '9');
      await show(item([level(12, 2)]));
      await typeAndBlur(cell, '12');
      expect([sent(), error(), cell.value]).toEqual([[], undefined, '10']);
    });

    it('a refused count keeps the line beside its notice', async () => {
      const { fetchMock } = await start([item([level(12, 2)])], 12);
      const cell = await findCell(id);
      await enterCell(cell);
      fetchMock.mockResolvedValueOnce(Response.json({}, { status: 422 }));
      await typeAndBlur(cell, '9');
      expect(await screen.findByTestId('product-edit-stock-notice-v1')).toBeTruthy();
      expect(line()).toBe('12 in stock, 2 reserved');
    });

    it.runIf(keypad).each([true, false])('rows 3 and 4: the row\'s number typed before the read stops once, then is written (closed before it: %s)', async (closed) => {
      const { fetchMock, sent } = await start([item([level(12, 2)])], 12);
      const cell = await findCell(id);
      for (const written of [[], [[12, 10]]]) {
        const answer = hold(fetchMock, 12);
        await enterCell(cell);
        keys('10');
        if (closed) await leaveCell(cell);
        await answer();
        if (!closed) await leaveCell(cell);
        expect(sent()).toEqual(written);
        if (written.length) continue;
        expect(error()).toBe('10 is what can still be sold: 12 are in stock and 2 of them are reserved. Press the field again to enter the number in stock.');
        expect(line()).toBe('12 in stock, 2 reserved');
      }
      expect([cell.value, error()]).toEqual(['8', undefined]);
    });

    it.runIf(keypad)('a second fast opening after an untouched one still knows the row\'s number', async () => {
      const { fetchMock, sent } = await start([item([level(12, 2)])], 12);
      const cell = await findCell(id);
      await enterCell(cell);
      await leaveCell(cell);
      const answer = hold(fetchMock, 12);
      await enterCell(cell);
      keys('10');
      await leaveCell(cell);
      await answer();
      expect(error()).toContain('10 is what can still be sold');
      expect(sent()).toEqual([]);
    });

    it.runIf(keypad)('row 7: the row\'s number typed before the read, and the store has changed as well', async () => {
      const { fetchMock, sent } = await start([item([level(12, 2)])], 15);
      const cell = await findCell(id);
      const answer = hold(fetchMock, 15);
      await enterCell(cell);
      keys('10');
      await leaveCell(cell);
      await answer();
      expect(sent()).toEqual([]);
      expect(error()).toBe('The count changed to 15 while this field was open. Press the field to read it again.');
    });

    describe('beside a row that may be behind the store', () => {
      const reservedLine = '50 in stock, 3 reserved';
      const early = async (made: Awaited<ReturnType<typeof start>>, cell: HTMLInputElement, typed: string) => {
        const answer = hold(made.fetchMock, made.store.quantity);
        await enterCell(cell);
        keys(typed);
        await leaveCell(cell);
        await answer();
      };

      it.each([
        { row: 1, store: 47, then: 'nothing', after: '47' },
        { row: 2, store: 47, then: 'the sync', synced: level(47, 0), after: '47' },
        { row: 11, store: 47, then: 'a second read', after: '47' },
        { row: 12, store: 53, then: 'the sync', synced: level(53, 3), after: '50' },
      ])('line $row: 50 with 3 reserved, $store in the store, opened and left, then $then', async ({ store, then, synced, after }) => {
        const { sent, show } = await start([item([level(50, 3)])], store);
        const cell = await findCell(id);
        expect(cell.value).toBe('47');
        for (let reads = then === 'a second read' ? 2 : 1; reads > 0; reads -= 1) {
          await enterCell(cell);
          expect([shown(cell), line()]).toEqual([String(store), undefined]);
          await leaveCell(cell);
          expect([cell.value, error(), line()]).toEqual([String(store), undefined, undefined]);
        }
        if (synced) await show(item([synced]));
        expect([cell.value, error(), line()]).toEqual([after, undefined, undefined]);
        expect(sent()).toEqual([]);
      });

      it.each([
        { row: 3, store: 47, says: undefined, typed: 46, after: '46' },
        { row: 4, store: 50, says: reservedLine, typed: 48, after: '45' },
      ])('line $row: 50 with 3 reserved, $store in the store, $typed typed after the read', async ({ store, says, typed, after }) => {
        const { sent } = await start([item([level(50, 3)])], store);
        const cell = await findCell(id);
        await enterCell(cell);
        expect([shown(cell), line()]).toEqual([String(store), says]);
        await typeAndBlur(cell, String(typed));
        expect(sent()).toEqual([[store, typed]]);
        expect([cell.value, error(), line()]).toEqual([after, undefined, undefined]);
      });

      it('the reserved units count again once a later read agrees with the row', async () => {
        const { store } = await start([item([level(50, 3)])], 47);
        const cell = await findCell(id);
        await enterCell(cell);
        await leaveCell(cell);
        expect(cell.value).toBe('47');
        store.quantity = 50;
        await enterCell(cell);
        expect(line()).toBe(reservedLine);
        await leaveCell(cell);
        expect(cell.value).toBe('47');
      });

      it.runIf(keypad).each([
        { row: 5, reserved: 3, store: 50, typed: '48', says: '50 are in stock and 3 of them are reserved. Press the field again to enter the number in stock.', beside: reservedLine, after: '47' },
        { row: 7, reserved: 3, store: 50, typed: '50', after: '47' },
        { row: 8, reserved: 3, store: 47, typed: '46', says: 'The count changed to 47 while this field was open. Press the field to read it again.', after: '47' },
        { row: 9, reserved: 3, store: 50, typed: '47', says: '47 is what can still be sold: 50 are in stock and 3 of them are reserved. Press the field again to enter the number in stock.', beside: reservedLine, after: '47' },
        { row: 10, reserved: 0, store: 50, typed: '48', written: [[50, 48]], after: '48' },
      ])('line $row: 50 with $reserved reserved, $store in the store, $typed typed before the read', async ({ reserved, store, typed, written = [], says, beside, after }) => {
        const made = await start([item([level(50, reserved)])], store);
        const cell = await findCell(id);
        await early(made, cell, typed);
        expect(made.sent()).toEqual(written);
        expect([error(), line()]).toEqual([says, beside]);
        // A shown error keeps the typed number; leaving the field by Escape shows the list's own again.
        if (says) { await enterCell(cell); await escapeCell(cell); }
        expect([cell.value, error(), line()]).toEqual([after, undefined, undefined]);
        expect(made.sent()).toEqual(written);
      });

      it.runIf(keypad)('line 6: stopped once, the next number typed before the read is written', async () => {
        const made = await start([item([level(50, 3)])], 50);
        const cell = await findCell(id);
        await early(made, cell, '48');
        expect(made.sent()).toEqual([]);
        expect(error()).toContain('50 are in stock and 3 of them are reserved.');
        await early(made, cell, '51');
        expect(made.sent()).toEqual([[50, 51]]);
        expect([cell.value, error(), line()]).toEqual(['48', undefined, undefined]);
      });

      describe('after a save', () => {
        const noticed = () => screen.queryByTestId('product-edit-stock-notice-v1')?.textContent;
        const saved48 = async () => {
          const made = await start([item([level(50, 3)])], 50);
          const cell = await findCell(id);
          await enterCell(cell);
          await typeAndBlur(cell, '48');
          expect(made.sent()).toEqual([[50, 48]]);
          expect([cell.value, error(), line()]).toEqual(['45', undefined, undefined]);
          return { ...made, cell };
        };

        it.each([
          { row: 1, typed: '49', says: 'The store has changed this to 47. Nothing was saved.' },
          { row: 2, typed: '47', says: 'The store already has 47.' },
        ])('own save $row: $typed typed, and the store already moved to 47', async ({ typed, says }) => {
          const { store } = await start([item([level(50, 3)])], 50);
          const cell = await findCell(id);
          await enterCell(cell);
          store.quantity = 47;
          await typeAndBlur(cell, typed);
          expect(noticed()).toContain(says);
          expect(line()).toBeUndefined();
          fireEvent.click(within(screen.getByTestId('product-edit-stock-notice-v1')).getByRole('button', { name: 'Dismiss' }));
          expect([cell.value, error(), line()]).toEqual(['47', undefined, undefined]);
        });

        it.each([
          { row: 3, store: 47, after: '47', again: undefined },
          { row: 4, store: 50, after: '47', again: reservedLine },
        ])('own save $row: a price save of the same row brings $store in stock', async ({ store: inStock, after, again }) => {
          const { store, productEdit, sent } = await start([item([level(50, 3)])], 50);
          productEdit.update.mockResolvedValue({ status: 'saved', snapshot: { basePrice: { amount: 1250, currency: 'EUR', taxInclusive: false } } });
          const price = await findCell('product-edit-basePrice-v1');
          await enterCell(price);
          store.quantity = inStock;
          await typeAndBlur(price, '12.50');
          expect(productEdit.update).toHaveBeenCalledTimes(1);
          const cell = await findCell(id);
          expect([cell.value, error(), line()]).toEqual([after, undefined, undefined]);
          await enterCell(cell);
          expect(line()).toBe(again);
          expect(sent()).toEqual([]);
        });

        it('own saves 5 and 6: 48 saved, then opened again before the sync and left', async () => {
          const { cell, sent } = await saved48();
          await enterCell(cell);
          expect([shown(cell), line()]).toEqual(['48', '48 in stock, 3 reserved']);
          await leaveCell(cell);
          expect([cell.value, error(), line()]).toEqual(['45', undefined, undefined]);
          expect(sent()).toHaveLength(1);
        });

        it.runIf(keypad)('own save 7: 48 saved, then the row\'s 45 typed before the read stops once', async () => {
          const { cell, ...made } = await saved48();
          await early(made, cell, '45');
          expect(made.sent()).toHaveLength(1);
          expect(error()).toBe('45 is what can still be sold: 48 are in stock and 3 of them are reserved. Press the field again to enter the number in stock.');
          expect(line()).toBe('48 in stock, 3 reserved');
          await early(made, cell, '45');
          expect(made.sent()).toEqual([[50, 48], [48, 45]]);
        });

        it('own save 8: 48 saved, then the sync brings it', async () => {
          const { cell, show } = await saved48();
          await show(item([level(48, 3)]));
          expect([cell.value, error(), line()]).toEqual(['45', undefined, undefined]);
        });

        it('own save 9: 48 saved, then somebody else makes it 46', async () => {
          const { cell, store } = await saved48();
          // The second time 48 is somebody else's count as well.
          for (const count of [46, 48]) {
            store.quantity = count;
            await enterCell(cell);
            expect([shown(cell), line()]).toEqual([String(count), undefined]);
            await leaveCell(cell);
            expect([cell.value, error(), line()]).toEqual([String(count), undefined, undefined]);
          }
        });

        it.runIf(keypad)('own save 10: a box emptied before the read has not told the store\'s count', async () => {
          const made = await start([item([level(50, 3)])], 53);
          const cell = await findCell(id);
          const answer = hold(made.fetchMock, 53);
          await enterCell(cell);
          await typeInCell(cell, '');
          await leaveCell(cell);
          await answer();
          expect(error()).toBe('Enter a whole number of 0 or more.');
          await early(made, cell, '48');
          expect(error()).toBe('The count changed to 53 while this field was open. Press the field to read it again.');
          expect(made.sent()).toEqual([]);
        });

        it('own save 11: a refused 48 is not a save, even when the store has 48 later', async () => {
          const { fetchMock, store } = await start([item([level(50, 3)])], 50);
          const cell = await findCell(id);
          await enterCell(cell);
          fetchMock.mockResolvedValueOnce(Response.json({}, { status: 422 }));
          await typeAndBlur(cell, '48');
          expect(noticed()).toContain('The store refused this value. Nothing was saved.');
          expect(line()).toBe(reservedLine);
          fireEvent.click(within(screen.getByTestId('product-edit-stock-notice-v1')).getByRole('button', { name: 'Dismiss' }));
          expect([cell.value, error(), line()]).toEqual(['47', undefined, undefined]);
          store.quantity = 48;
          await enterCell(cell);
          expect([shown(cell), line()]).toEqual(['48', undefined]);
        });
      });
    });

    it.each([
      { row: 10, what: 'a kit', inventory: [item([level(60, 0)]), item([level(20, 0)], 2)], reason: 'Made up of several stock items. Count them in Medusa Admin.' },
      { row: 11, what: 'a pack', inventory: [item([level(60, 0)], 6)], reason: 'Uses 6 of its stock item per sale. Count the single items in Medusa Admin.' },
    ])('row $row: $what has no box but a reason, in the table and the sheet', async ({ inventory, reason }) => {
      const { catalogue, fetchMock } = await start(inventory, 60);
      await findCell('product-edit-basePrice-v1');
      const tooltip = () => {
        const trigger = screen.getByTestId('product-stock-v1').parentElement!;
        fireEvent.focus(trigger);
        const text = screen.queryByRole('tooltip')?.textContent;
        fireEvent.blur(trigger);
        return text;
      };
      expect(screen.getByTestId('product-stock-v1').textContent).toBe('10');
      expect(screen.queryByTestId(id)).toBeNull();
      expect(tooltip()).toBe(reason);
      await connect(false, { ...catalogue, traits: tillTraits, products: medusa(...inventory) });
      expect(tooltip()).toBeUndefined();
      await connect(true, { ...catalogue, traits: tillTraits, products: medusa(...inventory) });
      await act(async () => { press('product-open-v1'); });
      expect(screen.getByTestId('product-edit-basePrice')).toBeTruthy();
      expect(screen.queryByTestId('product-edit-stockOnHand')).toBeNull();
      expect(fetchMock.mock.calls.some(([, options]) => options?.method === 'POST')).toBe(false);
    });

    it('a login without the right keeps its own reason on a kit', async () => {
      await start([item([level(60, 0)]), item([level(20, 0)])], 60, { editProducts: false });
      fireEvent.focus((await screen.findByTestId('product-stock-v1')).parentElement!);
      expect(screen.getByRole('tooltip').textContent).toBe(PRODUCTS_EDIT_DENIED);
    });
  });

  it('S6: -1 and 1.5 show the error line and write nothing', async () => {
    const { writes, sync } = setUp();
    await mountRead();
    const input = await openInput();
    for (const invalid of ['-1', '1.5', '9007199254740992']) {
      await typeAndBlur(input, invalid);
      expect(screen.getByTestId('product-edit-stock-error-v1').textContent).toBe('Enter a whole number of 0 or more.');
      expect(screen.getByTestId('product-edit-stock-error-v1').getAttribute('role')).toBe('alert');
      expect(writes()).toEqual([]);
    }
    expect(sync).not.toHaveBeenCalled();
  });

  it('shows a later catalogue count after leaving the stock count unchanged', async () => {
    const { catalogue } = setUp();
    await mountRead();
    const input = await openInput();
    await leaveCell(input);
    expect(input.value).toBe('6');
    act(() => publishCatalogue({ ...catalogue, products: updatedProducts }));
    expect(input.value).toBe('8');
  });

  const blurWithStaleCount = async () => {
    const { catalogue, writes, store } = setUp();
    await mountRead();
    const input = await openInput();
    await typeInCell(input, '9');
    store.quantity = 8;
    act(() => publishCatalogue({ ...catalogue, products: updatedProducts }));
    await typeAndBlur(input, '6');
    expect(writes()).toEqual([]);
    expect(screen.getByTestId('product-edit-stock-error-v1').textContent).toBe(
      'The count changed to 8 while this field was open. Press the field to read it again.');
    expect(input.value).toBe('6');
    return { input, writes, catalogue };
  };

  it('keeps the typed old count with a warning until refocus, then writes from the fresh count', async () => {
    const { input, writes } = await blurWithStaleCount();
    await enterCell(input);
    expect(screen.queryByTestId('product-edit-stock-error-v1')).toBeNull();
    expect(input.value).toBe('8');
    await typeAndBlur(input, '6');
    expect(writes()).toEqual([{ variantId: 'v1', locationId: 'sloc_1', expectedStockedQuantity: 8, stockedQuantity: 6 }]);
  });

  it('says nothing when the count field is read again and left untouched while the catalogue changes', async () => {
    const { input, writes, catalogue } = await blurWithStaleCount();
    await enterCell(input);
    act(() => publishCatalogue({ ...catalogue, products }));
    await leaveCell(input);
    expect(screen.queryByTestId('product-edit-stock-error-v1')).toBeNull();
    expect(input.value).toBe('5');
    expect(writes()).toEqual([]);
  });

  it('accepts typing back to the original count silently when the catalogue has not changed', async () => {
    const { writes } = setUp();
    await mountRead();
    const input = await openInput();
    await typeInCell(input, '9');
    await typeAndBlur(input, '6');
    expect(screen.queryByTestId('product-edit-stock-error-v1')).toBeNull();
    expect(writes()).toEqual([]);
  });

  it.runIf(!keypad)('Escape clears the stale count warning and shows the catalogue count', async () => {
    const { input, writes } = await blurWithStaleCount();
    await act(async () => { fireEvent.keyDown(input, { key: 'Escape' }); });
    expect(screen.queryByTestId('product-edit-stock-error-v1')).toBeNull();
    expect(input.value).toBe('8');
    expect(writes()).toEqual([]);
  });

  it('keeps the saved count until the catalogue brings another count', async () => {
    const { catalogue, writes } = setUp();
    await mountRead();
    const input = await openInput();
    await typeAndBlur(input, '7');
    expect(writes()).toHaveLength(1);
    expect(input.value).toBe('7');
    act(() => publishCatalogue({ ...catalogue, products: updatedProducts }));
    expect(input.value).toBe('8');
  });

  it('keeps the typed count while focused when the catalogue changes', async () => {
    const { catalogue } = setUp();
    await mountRead();
    const input = await openInput();
    await typeInCell(input, '9');
    act(() => publishCatalogue({ ...catalogue, products: updatedProducts }));
    expect(input.value).toBe('9');
  });

  it.runIf(!keypad)('E4: Escape restores the count and blurs without writing', async () => {
    const { writes } = setUp();
    await mountRead();
    const input = await openInput();
    await act(async () => { input.focus(); });
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: '9' } });
    await act(async () => { fireEvent.keyDown(input, { key: 'Escape' }); });
    expect(input.value).toBe('6');
    expect(document.activeElement).not.toBe(input);
    await act(async () => { fireEvent.blur(input); });
    expect(writes()).toEqual([]);
  });

  it.runIf(!keypad)('E5: Escape clears the stock error and restores the count without writing', async () => {
    const { writes } = setUp();
    await mountRead();
    const input = await openInput();
    await typeAndBlur(input, '-1');
    expect(screen.getByTestId('product-edit-stock-error-v1')).toBeTruthy();
    await act(async () => { fireEvent.keyDown(input, { key: 'Escape' }); });
    expect(screen.queryByTestId('product-edit-stock-error-v1')).toBeNull();
    expect(input.value).toBe('6');
    expect(writes()).toEqual([]);
  });

  it('S7: a store configuration message appears once, not as a row error or notice', async () => {
    const message = "This till's sales channel has more than one stock location; set the plugin option locationId to the one the till counts.";
    setUp({ level: 422, getBody: { code: 'store_configuration', message } });
    await mountRead();
    const input = await screen.findByTestId('product-edit-stockOnHand-v1');
    await enterCell(input);
    expect(screen.getAllByTestId('products-stock-setup')).toHaveLength(1);
    expect(screen.getByTestId('products-stock-setup').textContent).toBe(message);
    expect(screen.getByTestId('product-stock-v1').textContent).toBe('5');
    expect(screen.queryByTestId('product-edit-stockOnHand-v1')).toBeNull();
    expect(screen.queryByTestId('product-edit-stock-error-v1')).toBeNull();
    expect(screen.queryByTestId('product-edit-stock-notice-v1')).toBeNull();
  });

  // Both cells in one go: the row shows 5, the store has 6.
  describe.runIf(keypad).each(['basePrice', 'stockOnHand'] as const)('the keypad of %s', (field) => {
    const price = field === 'basePrice';
    const id = `product-edit-${field}-v1`;
    const line = (name: string) => screen.queryByTestId(`product-edit-${price ? '' : 'stock-'}${name}-v1`);
    const amount = (value: number) => ({ basePrice: { amount: value * 100, currency: 'EUR', taxInclusive: false } });
    const [row, store, shown] = price ? ['€5.00', '6.00', '€6.00'] : ['5', '6', '6'];
    const start = async (options: Parameters<typeof setUp>[0] = {}) => {
      const made = setUp(options);
      const { productEdit, fetchMock, catalogue } = made;
      productEdit.read.mockImplementation(async () => amount(6));
      productEdit.update.mockImplementation(async (_context, _target, edit) =>
        ({ status: 'saved', snapshot: amount(Number(edit.to) / 100) }));
      publishCatalogue({ ...catalogue, products: [{ ...products[0], variants: [{ ...products[0].variants[0], prices: eur(500) }] }] });
      await mountRead();
      const cell = await findCell(options.editProducts === false ? `product-${price ? 'regular-price' : 'stock'}-v1` : id);
      expect(cell.value).toBe(row);
      /** The next read waits for the returned function: true lets it through, false fails the product's own read or only the count's. */
      const hold = (countOnly = false) => {
        let settle!: (ok: boolean) => void;
        const answer = new Promise<void>((resolve, reject) => { settle = (ok) => (ok ? resolve() : reject(new Error('down'))); });
        if (!countOnly) productEdit.read.mockImplementationOnce(() => answer.then(() => amount(6)));
        if (!price) fetchMock.mockImplementationOnce(() => (countOnly ? answer : answer.catch(() => {})).then(() => Response.json({ variantId: 'v1', inventoryItemId: 'i1',
          location: { id: 'sloc_1', name: 'Main' }, stockedQuantity: 6 })));
        return (ok: boolean) => act(async () => { settle(ok); });
      };
      const sent = () => price ? productEdit.update.mock.calls.map(([, , edit]) => [Number(edit.from) / 100, Number(edit.to) / 100])
        : made.writes().map((body) => [body.expectedStockedQuantity, body.stockedQuantity]);
      return { cell, hold, sent };
    };

    it('writes what was typed once, as the keypad closes', async () => {
      const { cell, sent } = await start();
      await enterCell(cell);
      expect(screen.getByTestId(`${id}-value`).textContent).toBe(store);
      press(`${id}-keypad-key-7`);
      expect(sent()).toEqual([]);
      await leaveCell(cell);
      expect(sent()).toEqual([[6, 7]]);
    });

    it.each(['Escape', 'a scan', 'no key'])('writes nothing after %s and shows the store\'s value', async (end) => {
      const { cell, sent } = await start();
      await enterCell(cell);
      if (end !== 'no key') press(`${id}-keypad-key-7`);
      await act(async () => {
        if (end === 'Escape') pressKey('Escape');
        else if (end === 'no key') press(`${id}-done`);
        else for (const key of [...'4006381333931', 'Enter']) fireEvent.keyDown(document, { key });
      });
      expect(cell.value).toBe(shown);
      expect(sent()).toEqual([]);
      expect(line('error')).toBeNull();
    });

    it.each(['after', 'before', 'by Escape before'])('keeps a number typed during the read, closed %s the answer', async (when) => {
      const { cell, hold, sent } = await start();
      const answer = hold();
      await enterCell(cell);
      press(`${id}-keypad-key-7`);
      if (when === 'before') await leaveCell(cell);
      if (when === 'by Escape before') await act(async () => { pressKey('Escape'); });
      expect(cell.value).toBe(when === 'by Escape before' ? row : '7');
      expect(sent()).toEqual([]);
      await answer(true);
      if (when === 'after') {
        press(`${id}-keypad-key-1`);
        expect(screen.getByTestId(`${id}-value`).textContent).toBe('71');
        await leaveCell(cell);
      }
      expect(sent()).toEqual(when === 'after' ? [[6, 71]] : when === 'before' ? [[6, 7]] : []);
    });

    it.each([true, false])('a failed read sends nothing and drops the number (closed before it: %s)', async (closed) => {
      const { cell, hold, sent } = await start();
      const answer = hold();
      await enterCell(cell);
      press(`${id}-keypad-key-7`);
      if (closed) await leaveCell(cell);
      await answer(false);
      expect(line('notice')!.textContent).toBe('Could not read this product from the store.Dismiss');
      expect(line('error')).toBeNull();
      if (!closed) await leaveCell(cell);
      expect(cell.value).toBe(row);
      await enterCell(cell);
      expect(cell.value).toBe(store);
      await leaveCell(cell);
      expect(sent()).toEqual([]);
    });

    it('a key after a failed read closes the keypad', async () => {
      const { cell, hold, sent } = await start();
      const answer = hold();
      await enterCell(cell);
      await answer(false);
      expect(screen.getByTestId(`${id}-dialog`)).toBeTruthy();
      await act(async () => { press(`${id}-keypad-key-7`); });
      expect(screen.queryByTestId(`${id}-dialog`)).toBeNull();
      expect(cell.value).toBe(row);
      expect(sent()).toEqual([]);
    });

    it('a number dropped by a failed read is not written when the other cell reads the product again', async () => {
      const { cell, hold, sent } = await start();
      const answer = hold();
      await enterCell(cell);
      press(`${id}-keypad-key-7`);
      await leaveCell(cell);
      await answer(false);
      const other = screen.getByTestId(`product-edit-${price ? 'stockOnHand' : 'basePrice'}-v1`);
      await enterCell(other);
      expect(screen.getByTestId(id).textContent).toBe(shown);
      await leaveCell(other);
      expect(sent()).toEqual([]);
    });

    it.runIf(!price)('opening the count again takes the line about the failed read away', async () => {
      const { cell, hold } = await start();
      const answer = hold(true);
      await enterCell(cell);
      press(`${id}-keypad-key-7`);
      await answer(false);
      const again = hold(true);
      const priceCell = screen.getByTestId('product-edit-basePrice-v1');
      await enterCell(priceCell);
      await leaveCell(priceCell);
      expect(line('error')).not.toBeNull();
      await enterCell(screen.getByTestId(id));
      expect(line('error')).toBeNull();
      await again(true);
      expect(screen.getByTestId(`${id}-value`).textContent).toBe(store);
      await leaveCell(screen.getByTestId(id));
    });

    it.runIf(!price).each(['still open', 'already closed', 'without a key'])('says when only the count could not be read, keypad %s', async (when) => {
      const { cell, hold, sent } = await start();
      const answer = hold(true);
      await enterCell(cell);
      if (when !== 'without a key') press(`${id}-keypad-key-7`);
      if (when === 'already closed') await leaveCell(cell);
      await answer(false);
      expect(screen.getByTestId('product-stock-v1').textContent).toBe(row);
      expect(screen.queryByTestId(id)).toBeNull();
      expect(line('notice')).toBeNull();
      const said = when === 'without a key' ? undefined : 'Could not read this count from the store. Nothing was saved.';
      expect(line('error')?.textContent).toBe(said);
      expect(line('error')?.getAttribute('role')).toBe(said && 'alert');
      // The price's keypad reads the product again, this time with its count.
      const again = hold(true);
      const priceCell = screen.getByTestId('product-edit-basePrice-v1');
      await enterCell(priceCell);
      expect(screen.getByTestId(id).textContent).toBe(row);
      expect(line('error')?.textContent).toBe(said);
      await again(true);
      expect(line('error')).toBeNull();
      expect(screen.getByTestId(id).textContent).toBe(store);
      await leaveCell(priceCell);
      await enterCell(screen.getByTestId(id));
      expect(screen.getByTestId(`${id}-value`).textContent).toBe(store);
      await leaveCell(screen.getByTestId(id));
      expect(sent()).toEqual([]);
    });

    it.each([true, false])('says so when the row\'s own figure was typed and the store has another (closed before the read: %s)', async (closed) => {
      const { cell, hold, sent } = await start();
      const answer = hold();
      await enterCell(cell);
      press(`${id}-keypad-key-5`);
      if (closed) await leaveCell(cell);
      await answer(true);
      if (!closed) await leaveCell(cell);
      expect(sent()).toEqual([]);
      expect(line('error')!.textContent).toBe(
        `The ${price ? 'price changed to €6.00' : 'count changed to 6'} while this field was open. Press the field to read it again.`);
      // Told once, the cashier may mean it.
      const again = hold();
      await enterCell(cell);
      press(`${id}-keypad-key-5`);
      await leaveCell(cell);
      await again(true);
      expect(sent()).toEqual([[6, 5]]);
    });

    it('opens nothing without the right to edit', async () => {
      const { cell } = await start({ editProducts: false });
      await act(async () => { fireEvent.click(cell); });
      expect(screen.queryByTestId(`${id}-dialog`)).toBeNull();
    });
  });

  it.each(['network', 'catalogue'])('offline (%s): prices and counts are plain, read nothing, and are fields again after', async (source) => {
    setWindowWidth(1280, 800);
    const { catalogue, productEdit, fetchMock } = setUp();
    await mountRead();
    const fields = () => document.querySelectorAll('[data-testid^="product-edit-basePrice-"], [data-testid^="product-edit-stockOnHand-"]').length;
    await findCell('product-edit-stockOnHand-v1');
    const online = fields();
    const note = screen.getByTestId('products-admin-note').textContent;
    await connect(false, catalogue, source);
    expect(fields()).toBe(0);
    expect(screen.getByTestId('products-admin-note').textContent).toBe(PRODUCTS_ADMIN_NOTE);
    const requests = fetchMock.mock.calls.length;
    for (const [id, text] of [['product-regular-price-v1', '€10.00'], ['product-stock-v1', '5']]) {
      expect(screen.getByTestId(id).textContent).toBe(text);
      await act(async () => { press(id); fireEvent.focus(screen.getByTestId(id)); });
    }
    expect(fields()).toBe(0);
    expect(productEdit.read).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls).toHaveLength(requests);
    await connect(true, catalogue, source);
    expect(fields()).toBe(online);
    expect(screen.getByTestId('products-admin-note').textContent).toBe(note);
  });

  it('offline: an open count stays with its text, and is plain once it is closed', async () => {
    const { catalogue, writes } = setUp();
    await mountRead();
    const input = await openInput();
    if (!keypad) await act(async () => { input.focus(); }); // Escape blurs only a field that has the focus.
    await typeInCell(input, '9');
    await connect(false, catalogue);
    expect(screen.getByTestId('product-edit-stockOnHand-v1')).toBe(input);
    expect(keypad ? screen.getByTestId('product-edit-stockOnHand-v1-value').textContent : input.value).toBe('9');
    await escapeCell(input);
    expect(screen.queryByTestId('product-edit-stockOnHand-v1')).toBeNull();
    expect(screen.getByTestId('product-stock-v1').textContent).toBe('5');
    expect(writes()).toEqual([]);
  });

  it('offline: a count being saved stays, and its unconfirmed change is readable', async () => {
    const { catalogue, fetchMock } = setUp();
    await mountRead();
    const input = await openInput();
    let lose!: () => void;
    fetchMock.mockImplementationOnce(() => new Promise((_, reject) => { lose = () => reject(new Error('Connection lost')); }));
    await typeAndBlur(input, '9');
    await connect(false, catalogue);
    expect(screen.getByTestId('product-edit-stockOnHand-v1')).toBe(input);
    await act(async () => { lose(); });
    expect(screen.getByTestId('product-edit-stock-notice-v1').textContent).toContain('The store did not confirm the change.');
  });

  it.runIf(keypad)('the steps wait for the count and stop at 0', async () => {
    const { fetchMock, store, writes } = setUp();
    store.quantity = 1;
    await mountRead();
    const cell = await findCell('product-edit-stockOnHand-v1');
    let answer!: () => void;
    const read = new Promise<void>((resolve) => { answer = resolve; });
    fetchMock.mockImplementationOnce(() => read.then(() => Response.json({ variantId: 'v1', inventoryItemId: 'i1',
      location: { id: 'sloc_1', name: 'Main' }, stockedQuantity: 1 })));
    await enterCell(cell);
    const step = (name: string) => screen.getByTestId(`product-edit-stockOnHand-v1-step-${name}`) as HTMLButtonElement;
    expect([step('up').disabled, step('down').disabled]).toEqual([true, true]);
    await act(async () => { answer(); });
    expect([step('up').disabled, step('down').disabled]).toEqual([false, false]);
    fireEvent.click(step('down'));
    await waitFor(() => expect(step('down').disabled).toBe(true));
    expect(screen.getByTestId('product-edit-stockOnHand-v1-value').textContent).toBe('0');
    await leaveCell(cell);
    expect(writes()).toEqual([{ variantId: 'v1', locationId: 'sloc_1', expectedStockedQuantity: 1, stockedQuantity: 0 }]);
  });
});
