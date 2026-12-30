// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { medusaProductTraits } from '@tallyui/connector-medusa';
import type { ProductEdit } from '@tallyui/core';
import { PortalHost } from '@tallyui/primitives';
import ProductsAreaScreen from '../components/products-screen';
import { publishCatalogue, withdrawCatalogue, type CatalogueSnapshot } from '../lib/catalogue-snapshot';
import { useProductPermissions } from '../lib/product-edit-permission';
import { setWindowWidth } from './window-width';

const session = { baseUrl: 'https://store.test', email: 'admin@store.test', token: 't' };
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en' }] }));
vi.mock('expo-router', () => ({ Stack: { Screen: () => null }, usePathname: () => '/products',
  useLocalSearchParams: () => ({}), router: { setParams: vi.fn() } }));
vi.mock('../lib/session-context', () => ({ useSession: () => ({ session }) }));
vi.mock('../lib/use-replicated-products', () => ({ useReplicatedProducts: vi.fn() }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: () => ({ savesInFlight: 0 }) }));
vi.mock('../lib/product-edit-permission', () => ({ useProductPermissions: vi.fn() }));

const sheetId = 'product-edit-sheet';
const variant = (id: string, title: string, sku: string, amount: number) => ({ id, title, sku, prices: [{ amount, currency_code: 'eur' }] });
const DENIED = { editProducts: 'denied', editVariants: 'denied', editProductDetails: 'denied' } as const;
const ALLOWED = { editProducts: 'allowed', editVariants: 'allowed', editProductDetails: 'allowed' } as const;
const price = { basePrice: { amount: 1000, currency: 'EUR', taxInclusive: false } };
const details = { name: { value: 'Shoe' }, categories: { ids: [], options: [], label: 'Categories' },
  status: { value: 'published', options: [{ value: 'draft', label: 'Draft', leavesTill: false }, { value: 'published', label: 'Published', leavesTill: false }] } };

/** Shoe (one variant) and Shirt (two), both with `status`, for a login with `rights`. Reads answer unless `read` is given. */
const mount = (status: string | undefined, rights: ReturnType<typeof useProductPermissions>, over: Partial<CatalogueSnapshot> = {},
  read: ProductEdit['read'] = async (_, target) => target.variantId ? price : details) => {
  vi.mocked(useProductPermissions).mockReturnValue(rights);
  const own = status === undefined ? {} : { status };
  publishCatalogue({ owner: 'sale', baseUrl: session.baseUrl, status: 'ready', currency: 'EUR',
    products: [{ id: 'p1', title: 'Shoe', ...own, variants: [variant('v1', 'Default', 'SHOE', 10)] },
      { id: 'p4', title: 'Shirt', ...own, variants: [variant('v4a', 'A', 'SHIRT-A', 20), variant('v4b', 'B', 'SHIRT-B', 25)] }],
    traits: { ...medusaProductTraits, getTaxClass: () => undefined }, productEdit: { read, update: vi.fn<ProductEdit['update']>() },
    syncContext: { connectorId: 'medusa', baseUrl: session.baseUrl, headers: {} }, ...over });
  render(<><ProductsAreaScreen /><PortalHost /></>);
};
const open = async (id: string) => {
  await act(async () => { fireEvent.click(screen.getByTestId(`product-open-${id}`)); });
  return within(screen.getByTestId(sheetId));
};
const openVariation = async () => {
  fireEvent.click(screen.getByTestId('product-variations-p4'));
  return open('v4b');
};
type Sheet = Awaited<ReturnType<typeof open>>;
/** One Status row with this word as text, and no select. */
const expectWord = (sheet: Sheet, word: string) => {
  expect(sheet.getAllByTestId(`${sheetId}-row-status`)).toHaveLength(1);
  expect(within(sheet.getByTestId(`${sheetId}-readonly-status`)).getByText(word)).toBeTruthy();
  expect(sheet.queryByTestId(`${sheetId}-status-select`)).toBeNull();
};
/** What this sheet lets the cashier change. On the web a price is a button that opens a keypad, so the text fields alone don't tell. */
const editable = (sheet: Sheet) => [...sheet.queryAllByRole('textbox'), ...sheet.queryAllByTestId(/^product-edit-[A-Za-z]+$/).filter((part) => part.tagName === 'BUTTON')];
/** The rows of the product itself are gone, and the variation's own are there. */
const expectVariationRows = (sheet: Sheet) => {
  for (const row of ['name', 'categories', 'variations', 'status']) expect(sheet.queryByTestId(`${sheetId}-row-${row}`), row).toBeNull();
  expect(sheet.getByTestId(`${sheetId}-readonly-sku`).textContent).toContain('SHIRT-B');
  expect(sheet.getByTestId(`${sheetId}-row-basePrice`)).toBeTruthy();
};

beforeEach(() => {
  setWindowWidth(1024, 768);
  const data = new Map([[`medusapos.product-settings.${session.baseUrl}`, JSON.stringify({ variations: 'popover' })]]);
  vi.stubGlobal('localStorage', { getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value), removeItem: (key: string) => data.delete(key) });
});
afterEach(() => {
  cleanup();
  withdrawCatalogue('sale');
  vi.unstubAllGlobals();
});

it.each([['R1', 'published', 'Published'], ['R2', 'draft', 'Draft'], ['R2', 'proposed', 'Proposed'], ['R2', 'rejected', 'Rejected'],
  ['R3', 'archived', 'archived']])('%s: without edit rights shows the status %s as %s', async (_, status, word) => {
  mount(status, DENIED);
  expectWord(await open('v1'), word);
});

it('without edit rights a product with several variants keeps its own rows and shows its status', async () => {
  mount('published', DENIED);
  const sheet = await open('p4');
  expectWord(sheet, 'Published');
  for (const row of ['name', 'categories', 'variations']) expect(sheet.getByTestId(`${sheetId}-row-${row}`)).toBeTruthy();
});

it('R4: shows no Status row for a document without a status', async () => {
  mount(undefined, DENIED);
  const sheet = await open('v1');
  expect(sheet.getByTestId(`${sheetId}-row-name`)).toBeTruthy();
  expect(sheet.queryByTestId(`${sheetId}-row-status`)).toBeNull();
});

it('R5: offline shows the status as a word to a login with every right', async () => {
  mount('published', ALLOWED, { pullState: 'offline' });
  expectWord(await open('v1'), 'Published');
});

it('R6: a login that may change the status gets the select in the one Status row, and the word until it is read', async () => {
  let answer = () => {};
  mount('published', { ...DENIED, editProductDetails: 'allowed' }, {}, () => new Promise((resolve) => { answer = () => resolve(details); }));
  const sheet = await open('v1');
  expectWord(sheet, 'Published');
  await act(async () => { answer(); });
  expect(sheet.getAllByTestId(`${sheetId}-row-status`)).toHaveLength(1);
  expect(sheet.getByTestId(`${sheetId}-status-select`).textContent).toBe('Published');
  expect(sheet.queryByTestId(`${sheetId}-readonly-status`)).toBeNull();
});

it('R7: with only the price editable shows the status as a word', async () => {
  mount('published', { ...DENIED, editProducts: 'allowed' });
  const sheet = await open('v1');
  expectWord(sheet, 'Published');
  expect(editable(sheet)).toEqual([sheet.getByTestId('product-edit-basePrice')]);
});

it('R8: without edit rights an opened variation shows only its own rows', async () => {
  mount('published', DENIED);
  const sheet = await openVariation();
  expectVariationRows(sheet);
  expect(editable(sheet)).toEqual([]);
});

it('R9: with the price editable an opened variation shows only its own rows', async () => {
  mount('published', { ...DENIED, editProducts: 'allowed' });
  const sheet = await openVariation();
  expectVariationRows(sheet);
  expect(editable(sheet)).toEqual([sheet.getByTestId('product-edit-basePrice')]);
});
