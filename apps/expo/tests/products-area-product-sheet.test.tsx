// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Text } from '@tallyui/components';
import { router } from 'expo-router';
import { medusaProductTraits } from '@tallyui/connector-medusa';
import type { ProductEdit } from '@tallyui/core';
import { PortalHost } from '@tallyui/primitives';
import ProductsAreaScreen from '../app/products';
import { publishCatalogue, withdrawCatalogue, type CatalogueSnapshot } from '../lib/catalogue-snapshot';
import { useProductPermissions } from '../lib/product-edit-permission';
import { setWindowWidth } from './window-width';

const session = { baseUrl: 'https://store.test', email: 'admin@store.test', token: 't' };
vi.mock('expo-router', () => ({ Stack: { Screen: () => null }, usePathname: () => '/products',
  useLocalSearchParams: () => ({}), router: { setParams: vi.fn() } }));
vi.mock('../lib/session-context', () => ({ useSession: () => ({ session }) }));
vi.mock('../lib/use-replicated-products', () => ({ useReplicatedProducts: vi.fn() }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: () => ({ savesInFlight: 0 }) }));
vi.mock('../lib/product-edit-permission', () => ({ useProductPermissions: vi.fn() }));

const products = [
  { id: 'p1', title: 'E2E product 1', variants: [
    { id: 'v1', title: 'Default', sku: 'E2E-1', prices: [{ amount: 10, currency_code: 'eur' }] }] },
  { id: 'p4', title: 'E2E product 4', variants: [
    { id: 'v4a', title: 'A', sku: 'E2E-4', prices: [{ amount: 20, currency_code: 'eur' }] },
    { id: 'v4b', title: 'B', sku: 'E2E-4B', prices: [{ amount: 25, currency_code: 'eur' }] }] },
];
const sale = (over: Partial<CatalogueSnapshot> = {}): CatalogueSnapshot => ({ owner: 'sale', baseUrl: session.baseUrl,
  status: 'ready', currency: 'EUR', products, traits: { ...medusaProductTraits, getTaxClass: () => undefined }, ...over });
const mount = (snapshot = sale()) => {
  publishCatalogue(snapshot);
  render(<><ProductsAreaScreen /><PortalHost /></>);
};
const press = (id: string) => fireEvent.click(screen.getByTestId(id));
const sheetId = 'product-edit-sheet';

beforeEach(() => {
  setWindowWidth(1024, 768);
  vi.mocked(useProductPermissions).mockReturnValue({ editProducts: 'denied', editVariants: 'unknown' });
  const data = new Map([[`medusapos.product-settings.${session.baseUrl}`, JSON.stringify({ variations: 'popover' })]]);
  vi.stubGlobal('localStorage', { getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value), removeItem: (key: string) => data.delete(key) });
});
afterEach(() => {
  cleanup();
  withdrawCatalogue('sale');
  vi.unstubAllGlobals();
});

it('opens and closes the product sheet without edit permission or an edit adapter', () => {
  mount();
  press('product-open-v1');
  const sheet = within(screen.getByTestId(sheetId));
  expect(sheet.getByText('Edit E2E product 1')).toBeTruthy();
  expect(sheet.getByTestId(`${sheetId}-row-basePrice`).textContent).toContain('10');
  fireEvent.click(sheet.getByTestId(`${sheetId}-close`));
  expect(screen.queryByTestId(sheetId)).toBeNull();
});

it('shows a dash for the regular price of a product with multiple variants', () => {
  mount();
  press('product-open-p4');
  const price = screen.getByTestId(`${sheetId}-row-basePrice`).textContent;
  expect(price).toContain('—');
  expect(price).not.toContain('20');
  expect(price).not.toContain('25');
});

it('sets the expanded variation name in semibold in the table', () => {
  mount();
  press('product-variations-p4');
  const name = within(screen.getByTestId('product-row-v4b')).getByText('B');
  type Fiber = { type: unknown; memoizedProps?: { className?: string }; return: Fiber | null };
  const key = Object.keys(name).find((key) => key.startsWith('__reactFiber$'))!;
  let fiber = (name as unknown as Record<string, Fiber>)[key].return;
  while (fiber && typeof fiber.type !== 'string' && fiber.type !== Text) fiber = fiber.return;
  expect(fiber?.type).toBe(Text);
  expect(fiber?.memoizedProps?.className?.split(/\s+/)).toContain('font-semibold');
});

it('syncs the catalogue from the read-only sheet without clearing it or closing the sheet', () => {
  const sync = vi.fn();
  const clearAndRefresh = vi.fn();
  mount(sale({ sync, clearAndRefresh }));
  press('product-open-v1');
  const footer = within(screen.getByTestId(`${sheetId}-footer`));
  const button = footer.getByTestId('product-sheet-sync');
  expect(button.textContent).toBe('Sync');
  fireEvent.click(button);
  expect(sync).toHaveBeenCalledTimes(1);
  expect(clearAndRefresh).not.toHaveBeenCalled();
  expect(screen.getByTestId(sheetId)).toBeTruthy();
});

it.each(['offline', 'error'] as const)('warns inside the sheet on %s only after Sync, until a successful pull', (pullState) => {
  const sync = vi.fn();
  const synced = sale({ sync, pullState: 'synced', lastSyncedAt: new Date(1000) });
  const failed = { ...synced, pullState };
  mount(synced);
  press('product-open-v1');
  act(() => publishCatalogue(failed));
  expect(screen.queryByTestId('product-sheet-sync-failed')).toBeNull();
  act(() => publishCatalogue(synced));
  press('product-sheet-sync');
  act(() => publishCatalogue(failed));
  const footer = within(screen.getByTestId(`${sheetId}-footer`));
  const toast = footer.getByTestId('product-sheet-sync-failed');
  expect(toast.getAttribute('role')).toBe('alert');
  expect(toast.textContent).toContain("Couldn't refresh.");
  expect(toast.textContent).toContain('The copy on this device is unchanged. Check your connection and try again.');
  fireEvent.click(footer.getByTestId('product-sheet-sync'));
  expect(sync).toHaveBeenCalledTimes(2);
  act(() => publishCatalogue({ ...synced, lastSyncedAt: new Date(2000) }));
  expect(screen.queryByTestId('product-sheet-sync-failed')).toBeNull();
  act(() => publishCatalogue({ ...failed, lastSyncedAt: new Date(2000) }));
  expect(screen.queryByTestId('product-sheet-sync-failed')).toBeNull();
  expect(screen.getByTestId(sheetId)).toBeTruthy();
});

it('forgets a sheet Sync when the pull finishes without leaving synced', () => {
  const sync = vi.fn();
  mount(sale({ sync, pullState: 'synced', lastSyncedAt: new Date(1000) }));
  press('product-open-v1');
  press('product-sheet-sync');
  const completed = sale({ sync, pullState: 'synced', lastSyncedAt: new Date(2000) });
  act(() => publishCatalogue(completed));
  act(() => publishCatalogue({ ...completed, pullState: 'offline' }));
  expect(screen.queryByTestId('product-sheet-sync-failed')).toBeNull();
});

it('leaves a failed Sync behind when closing the sheet and opening another product', () => {
  mount(sale({ sync: vi.fn(), pullState: 'offline' }));
  press('product-open-v1');
  press('product-sheet-sync');
  expect(screen.getByTestId('product-sheet-sync-failed')).toBeTruthy();
  press(`${sheetId}-close`);
  press('product-open-p4');
  expect(within(screen.getByTestId(sheetId)).queryByTestId('product-sheet-sync-failed')).toBeNull();
});

it('shows the new product name in the open sheet when the catalogue is published again', () => {
  const sync = vi.fn();
  mount(sale({ sync }));
  press('product-open-v1');
  expect(within(screen.getByTestId(sheetId)).getByText('Edit E2E product 1')).toBeTruthy();
  press('product-sheet-sync');
  act(() => publishCatalogue(sale({ sync, products: [{ ...products[0], title: 'Renamed' }, products[1]] })));
  expect(within(screen.getByTestId(sheetId)).getByText('Edit Renamed')).toBeTruthy();
});

it('disables Sync in the sheet while the catalogue is syncing', () => {
  const sync = vi.fn();
  mount(sale({ sync, syncing: true }));
  press('product-open-v1');
  const button = within(screen.getByTestId(sheetId)).getByTestId('product-sheet-sync');
  expect(button.textContent).toBe('Sync');
  expect(button.getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(button);
  expect(sync).not.toHaveBeenCalled();
});

it('omits Sync and the sheet footer when the catalogue has no sync action', () => {
  mount();
  press('product-open-v1');
  const sheet = within(screen.getByTestId(sheetId));
  expect(sheet.queryByTestId('product-sheet-sync')).toBeNull();
  expect(sheet.queryByTestId(`${sheetId}-footer`)).toBeNull();
});

it('opens the owning product sheet from each top-level phone row', () => {
  setWindowWidth(390, 844);
  mount();
  for (const [id, title] of [['v1', 'Edit E2E product 1'], ['p4', 'Edit E2E product 4']]) {
    const row = within(screen.getByTestId(`product-list-row-${id}`));
    vi.mocked(router.setParams).mockClear();
    fireEvent.click(row.getByTestId(`product-open-${id}`));
    expect(router.setParams).toHaveBeenCalledTimes(1);
    expect(within(screen.getByTestId(sheetId)).getByText(title)).toBeTruthy();
    press(`${sheetId}-close`);
  }
});

it.each([['v1', 'E2E product 1'], ['p4', 'E2E product 4']])('opens the product sheet from the name in phone row %s', (id, name) => {
  setWindowWidth(390, 844);
  mount();
  const row = within(screen.getByTestId(`product-list-row-${id}`));
  fireEvent.click(row.getByText(name));
  expect(within(screen.getByTestId(sheetId)).getByText(`Edit ${name}`)).toBeTruthy();
  expect(row.getByTestId(`product-row-press-${id}`).tabIndex).toBe(-1);
});

it('expands phone variations without opening the sheet, then opens the variation from its name', () => {
  setWindowWidth(390, 844);
  mount();
  press('product-variations-p4');
  const row = within(screen.getByTestId('product-list-row-v4b'));
  expect(screen.queryByTestId(sheetId)).toBeNull();
  fireEvent.click(row.getByText('B'));
  const sheet = within(screen.getByTestId(sheetId));
  expect(sheet.getByText('Edit E2E product 4 · B')).toBeTruthy();
  expect(sheet.queryByTestId(`${sheetId}-row-salePrice`)).toBeNull();
  expect(sheet.getByTestId(`${sheetId}-row-sku`)).toBeTruthy();
  expect(within(sheet.getByTestId(`${sheetId}-readonly-sku`)).getByText('E2E-4B')).toBeTruthy();
  const price = sheet.getByTestId(`${sheetId}-row-basePrice`).textContent;
  expect(price).toContain('25');
  expect(price).not.toContain('20');
});

it('filters variations from a phone row option chip without opening the sheet', () => {
  setWindowWidth(390, 844);
  const product = products[1];
  mount(sale({ products: [{ ...product, options: [{ id: 'size', title: 'Size' }],
    variants: product.variants.map((variant) => ({ ...variant, options: [{ option_id: 'size', value: variant.title }] })) }] }));
  press('product-variations-p4');
  press('product-p4-option-size');
  expect(screen.queryByTestId(sheetId)).toBeNull();
  press('product-p4-option-size-value-B');
  expect(screen.queryByTestId('product-list-row-v4a')).toBeNull();
  expect(screen.getByTestId('product-list-row-v4b')).toBeTruthy();
  expect(screen.queryByTestId(sheetId)).toBeNull();
});

it('shows the override label rather than its key in the Tax row', () => {
  mount(sale({ traits: { ...medusaProductTraits, getTaxClass: () => 'override:txr_red' },
    taxClasses: [{ id: 'override:txr_red', label: 'Reduced' }] }));
  press('product-open-v1');
  const sheet = within(screen.getByTestId(sheetId));
  expect(sheet.getByTestId(`${sheetId}-readonly-tax`).textContent).toBe('Reduced');
  expect(sheet.queryByText('override:txr_red')).toBeNull();
});

it('shows the owning product and its JSON without editing, even when the table can edit', () => {
  vi.mocked(useProductPermissions).mockReturnValue({ editProducts: 'allowed', editVariants: 'unknown' });
  const productEdit = { read: vi.fn<ProductEdit['read']>(), update: vi.fn<ProductEdit['update']>() };
  mount(sale({ productEdit, syncContext: { connectorId: 'medusa', baseUrl: session.baseUrl, headers: {} } }));
  expect(screen.getByTestId('product-edit-basePrice-v1')).toBeTruthy();
  const row = within(screen.getByTestId('product-row-v1'));
  fireEvent.click(row.getByRole('button', { name: 'Open product' }));
  const sheet = within(screen.getByTestId(sheetId));
  expect(sheet.getByText('Edit E2E product 1')).toBeTruthy();
  expect(sheet.getByTestId(`${sheetId}-row-basePrice`)).toBeTruthy();
  expect(sheet.queryByTestId(`${sheetId}-row-salePrice`)).toBeNull();
  expect(sheet.getByTestId(`${sheetId}-row-sku`)).toBeTruthy();
  const sku = within(sheet.getByTestId(`${sheetId}-readonly-sku`));
  expect(sku.getByText('E2E-1')).toBeTruthy();
  expect(sku.getByText('Not editable from the till.')).toBeTruthy();
  expect(sheet.queryByRole('textbox')).toBeNull();
  expect(sheet.queryByRole('button', { name: 'Save' })).toBeNull();
  const json = sheet.getByTestId(`${sheetId}-tabs-tab-json`);
  fireEvent.click(json);
  expect(json.getAttribute('aria-selected')).toBe('true');
  expect(within(sheet.getByTestId(`${sheetId}-tabs-json`)).getByText('"p1"')).toBeTruthy();
  expect(productEdit.read).not.toHaveBeenCalled();
  expect(productEdit.update).not.toHaveBeenCalled();
});

it('shows the regular price above the sale price for a product with a calculated sale', () => {
  const product = products[0];
  mount(sale({ products: [{ ...product, variants: [{ ...product.variants[0],
    calculated_price: { currency_code: 'eur', original_amount: 10, calculated_amount: 8,
      calculated_price: { price_list_type: 'sale' } } }] }] }));
  press('product-open-v1');
  const sheet = within(screen.getByTestId(sheetId));
  const regular = sheet.getByTestId(`${sheetId}-row-basePrice`);
  const discounted = sheet.getByTestId(`${sheetId}-row-salePrice`);
  expect(regular.textContent).toContain('€10.00');
  expect(discounted.textContent).toContain('€8.00');
  expect(regular.compareDocumentPosition(discounted) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it.each([
  [1024, 'popover'], [390, 'popover'], [1024, 'list'], [390, 'list'],
] as const)('opens separate product and variation sheets at width %i with variations set to %s', (width, variations) => {
  setWindowWidth(width, width === 390 ? 844 : 768);
  localStorage.setItem(`medusapos.product-settings.${session.baseUrl}`, JSON.stringify({ variations }));
  mount();
  press('product-open-p4');
  expect(within(screen.getByTestId(sheetId)).getByText('Edit E2E product 4')).toBeTruthy();
  press(`${sheetId}-close`);
  press('product-variations-p4');
  const row = within(screen.getByTestId(width === 390 ? 'product-list-row-v4b' : 'product-row-v4b'));
  const button = row.getByRole('button', { name: 'Open variation' });
  expect(button).toBe(row.getByTestId('product-open-v4b'));
  fireEvent.click(button);
  const sheet = within(screen.getByTestId(sheetId));
  expect(sheet.getByText('Edit E2E product 4 · B')).toBeTruthy();
  expect(within(sheet.getByTestId(`${sheetId}-readonly-sku`)).getByText('E2E-4B')).toBeTruthy();
  const price = sheet.getByTestId(`${sheetId}-row-basePrice`).textContent;
  expect(price).toContain('25');
  expect(price).not.toContain('20');
  press(`${sheetId}-tabs-tab-json`);
  const json = within(sheet.getByTestId(`${sheetId}-tabs-json`));
  fireEvent.click(json.getByRole('button', { name: 'variants, 1 item' }));
  press(`${sheetId}-tabs-json-toggle-root.variants.0`);
  expect(json.getByText('"v4b"')).toBeTruthy();
  expect(json.queryByText('"v4a"')).toBeNull();
  press(`${sheetId}-close`);
  if (variations === 'list') press('products-place-back');
  press('product-open-p4');
  const parent = within(screen.getByTestId(sheetId));
  expect(parent.getByText('Edit E2E product 4')).toBeTruthy();
  expect(within(parent.getByTestId(`${sheetId}-readonly-sku`)).getByText('E2E-4')).toBeTruthy();
});

it('closes the sheet when only the open variation leaves and stays closed when it returns', () => {
  mount();
  press('product-variations-p4');
  press('product-open-v4b');
  expect(within(screen.getByTestId(sheetId)).getByText('Edit E2E product 4 · B')).toBeTruthy();
  const [p1, p4] = products;
  act(() => publishCatalogue(sale({ products: [p1, { ...p4, variants: [p4.variants[0]] }], pullState: 'syncing' })));
  expect(screen.queryByTestId(sheetId)).toBeNull();
  act(() => publishCatalogue(sale()));
  expect(screen.queryByTestId(sheetId)).toBeNull();
});

it('closes the sheet when its product leaves the catalogue and stays closed when it returns', () => {
  mount();
  press('product-open-v1');
  expect(screen.getByTestId(sheetId)).toBeTruthy();
  act(() => publishCatalogue(sale({ products: [products[1]] })));
  expect(screen.queryByTestId(sheetId)).toBeNull();
  act(() => publishCatalogue(sale()));
  expect(screen.queryByTestId(sheetId)).toBeNull();
});
