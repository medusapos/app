// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Platform } from 'react-native';
import { Text } from '@tallyui/components';
import { router } from 'expo-router';
import { medusaProductTraits } from '@tallyui/connector-medusa';
import type { ProductEdit, ProductEditSnapshot, ProductEditTarget } from '@tallyui/core';
import { PortalHost } from '@tallyui/primitives';
import ProductsAreaScreen from '../components/products-screen';
import { RECORD_JSON_COPY_TOAST_MS } from '../components/record-json-view';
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
const platform = Platform.OS;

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
  Platform.OS = platform;
  vi.unstubAllGlobals();
  vi.useRealTimers();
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

const price = (amount: number) => ({ basePrice: { amount, currency: 'EUR', taxInclusive: false } });
// The catalogue with the right to edit; the store answers a read with `amount`.
const editable = (amount = 1000, over: Partial<CatalogueSnapshot> = {}) => {
  vi.mocked(useProductPermissions).mockReturnValue({ editProducts: 'allowed', editVariants: 'unknown' });
  const productEdit = { read: vi.fn<ProductEdit['read']>().mockResolvedValue(price(amount)), update: vi.fn<ProductEdit['update']>() };
  const syncContext = { connectorId: 'medusa', baseUrl: session.baseUrl, headers: {} };
  return { productEdit, syncContext, catalogue: sale({ productEdit, syncContext, ...over }) };
};
const openSheet = async (id: string) => {
  await act(async () => { press(id); });
  return within(screen.getByTestId(sheetId));
};
// On the web the price is a button that opens a keypad above the sheet, outside its dialog.
const priceId = 'product-edit-basePrice';
const openPrice = () => act(async () => { press(priceId); });
const keyPrice = (text: string) => {
  for (const key of text) press(`${priceId}-keypad-key-${key === '.' ? 'decimal' : key}`);
};
const keyedPrice = () => screen.getByTestId(`${priceId}-value`).textContent;
const donePrice = () => act(async () => { press(`${priceId}-done`); });
const savePrice = async (text: string) => {
  await openPrice();
  keyPrice(text);
  expect(keyedPrice()).toBe(text);
  await donePrice();
};
const priceButton = (sheet: Awaited<ReturnType<typeof openSheet>>) => sheet.getByRole('button', { name: /^Regular price/ });

it('edits the regular price of a product with one variant, and shows its other rows and its JSON', async () => {
  const { productEdit, syncContext, catalogue } = editable();
  productEdit.update.mockResolvedValue({ status: 'saved', snapshot: price(1250) });
  mount(catalogue);
  const sheet = await openSheet('product-open-v1');
  const target = { productId: 'p1', variantId: 'v1' };
  expect(sheet.getByText('Edit E2E product 1')).toBeTruthy();
  for (const field of ['name', 'sku', 'categories']) {
    expect(sheet.getByTestId(`${sheetId}-readonly-${field}`).textContent).toContain('Not editable from the till.');
  }
  expect(sheet.queryByTestId(`${sheetId}-row-salePrice`)).toBeNull();
  // The price is the one field to edit: below the contract that edits stock, the count is text.
  const button = priceButton(sheet);
  expect(button).toBe(sheet.getByTestId(priceId));
  expect(sheet.queryByRole('textbox')).toBeNull();
  expect(sheet.queryByTestId('product-edit-stockOnHand')).toBeNull();
  expect(productEdit.read.mock.calls).toEqual([[syncContext, target]]);
  // A sync redraws the screen while the cashier types. Opening the keypad has read the price again.
  await openPrice();
  keyPrice('12.5');
  act(() => publishCatalogue({ ...catalogue, products: [...products] }));
  expect(keyedPrice()).toBe('12.5');
  keyPrice('0');
  expect(keyedPrice()).toBe('12.50');
  expect(productEdit.read.mock.calls).toEqual([[syncContext, target], [syncContext, target]]);
  expect(productEdit.update).not.toHaveBeenCalled();
  await donePrice();
  expect(productEdit.update.mock.calls).toEqual([[syncContext, target,
    { field: 'basePrice', from: 1000, to: 1250, basis: { currency: 'EUR', taxInclusive: false } }]]);
  expect(button.textContent).toBe('€12.50');
  fireEvent.click(sheet.getByTestId(`${sheetId}-tabs-tab-json`));
  expect(within(sheet.getByTestId(`${sheetId}-tabs-json`)).getByText('"p1"')).toBeTruthy();
});

const statusOptions = [{ value: 'draft', label: 'Draft', leavesTill: false }, { value: 'published', label: 'Published', leavesTill: false }];
const details = { name: { value: 'E2E product 1' }, status: { value: 'published', options: statusOptions },
  categories: { ids: ['c1'], options: [{ id: 'c1', name: 'Shoes' }, { id: 'c2', name: 'Hats' }], label: 'Categories' } };
const product = (productId: string) => ({ productId });
const variant = { productId: 'p1', variantId: 'v1' };
type Rights = Partial<ReturnType<typeof useProductPermissions>>;
// A store that keeps what is saved. `update` can be overridden per test.
const keeping = (rights: Rights = {}) => {
  const { productEdit, syncContext, catalogue } = editable();
  vi.mocked(useProductPermissions).mockReturnValue({ editProducts: 'allowed', editVariants: 'allowed', editProductDetails: 'allowed', ...rights });
  let ofProduct: ProductEditSnapshot = details;
  let ofVariant: ProductEditSnapshot = { ...price(1000), sku: { value: 'E2E-1' }, barcode: { value: null } };
  const stored = (target: ProductEditTarget) => target.variantId ? ofVariant : ofProduct;
  const save: ProductEdit['update'] = async (_, target, change) => {
    if (change.field === 'basePrice') ofVariant = { ...ofVariant, ...price(change.to) };
    if (change.field === 'sku') ofVariant = { ...ofVariant, sku: { value: change.to } };
    if (change.field === 'name') ofProduct = { ...ofProduct, name: { value: change.to } };
    if (change.field === 'status') ofProduct = { ...ofProduct, status: { value: change.to, options: statusOptions } };
    if (change.field === 'categories') ofProduct = { ...ofProduct, categories: { ...details.categories, ids: change.to } };
    return { status: 'saved', snapshot: stored(target) };
  };
  productEdit.read.mockImplementation(async (_, target) => stored(target));
  productEdit.update.mockImplementation(save);
  const reads = () => productEdit.read.mock.calls.map(([, target]) => target);
  return { productEdit, syncContext, catalogue, save, reads };
};
type Sheet = Awaited<ReturnType<typeof openSheet>>;
const field = (sheet: Sheet, name: 'name' | 'sku') => sheet.queryByTestId(`${sheetId}-input-${name}`) as HTMLInputElement | null;
const type = (sheet: Sheet, name: 'name' | 'sku', value: string) => fireEvent.change(field(sheet, name)!, { target: { value } });
const pressIn = (id: string) => act(async () => { press(`${sheetId}-${id}`); });

it('saves name, status, categories, SKU and price one by one, each on its own target', async () => {
  const { productEdit, syncContext, catalogue, reads } = keeping();
  mount(catalogue);
  const sheet = await openSheet('product-open-v1');
  expect(reads()).toEqual([variant, variant, product('p1')]);
  type(sheet, 'name', 'Canvas shoe');
  await pressIn('save-name');
  press(`${sheetId}-status-select`);
  press(`${sheetId}-status-select-draft`);
  await pressIn('save-status');
  press(`${sheetId}-category-c2`);
  await pressIn('save-categories');
  type(sheet, 'sku', 'SHOE-1');
  await pressIn('save-sku');
  await savePrice('12.50');
  expect(productEdit.update.mock.calls).toEqual([
    [syncContext, product('p1'), { field: 'name', from: 'E2E product 1', to: 'Canvas shoe' }],
    [syncContext, product('p1'), { field: 'status', from: 'published', to: 'draft' }],
    [syncContext, product('p1'), { field: 'categories', from: ['c1'], to: ['c1', 'c2'] }],
    [syncContext, variant, { field: 'sku', from: 'E2E-1', to: 'SHOE-1' }],
    [syncContext, variant, { field: 'basePrice', from: 1000, to: 1250, basis: { currency: 'EUR', taxInclusive: false } }],
  ]);
  expect(field(sheet, 'name')!.value).toBe('Canvas shoe');
  expect(field(sheet, 'sku')!.value).toBe('SHOE-1');
  expect(sheet.getByTestId(`${sheetId}-status-select`).textContent).toBe('Draft');
  expect(priceButton(sheet).textContent).toBe('€12.50');
});

it('keeps an SKU and a price typed before the name is saved', async () => {
  const { productEdit, catalogue, save } = keeping();
  let answer = () => {};
  productEdit.update.mockImplementationOnce((...call) => new Promise((resolve) => { answer = () => resolve(save(...call)); }));
  mount(catalogue);
  const sheet = await openSheet('product-open-v1');
  type(sheet, 'name', 'Canvas shoe');
  await pressIn('save-name');
  type(sheet, 'sku', 'SHOE-1');
  await openPrice();
  keyPrice('12.50');
  await act(async () => { answer(); });
  expect(field(sheet, 'name')!.value).toBe('Canvas shoe');
  expect(field(sheet, 'sku')!.value).toBe('SHOE-1');
  expect(keyedPrice()).toBe('12.50');
  await donePrice();
  await pressIn('save-sku');
  expect(productEdit.update.mock.calls.map(([, , change]) => [change.field, change.to]))
    .toEqual([['name', 'Canvas shoe'], ['basePrice', 1250], ['sku', 'SHOE-1']]);
});

it('edits only name, status and categories of a product with several variants', async () => {
  const { productEdit, syncContext, catalogue, reads } = keeping();
  mount(catalogue);
  const sheet = await openSheet('product-open-p4');
  expect(sheet.getAllByRole('textbox')).toEqual([field(sheet, 'name')]);
  expect(sheet.queryByTestId(priceId)).toBeNull();
  expect(sheet.getByTestId(`${sheetId}-status-select`)).toBeTruthy();
  expect(sheet.getByTestId(`${sheetId}-category-c1`)).toBeTruthy();
  expect(sheet.getByTestId(`${sheetId}-readonly-sku`).textContent).toContain('Not editable from the till.');
  type(sheet, 'name', 'Shirt');
  await pressIn('save-name');
  expect(reads()).toEqual([product('p4')]);
  expect(productEdit.update).toHaveBeenCalledExactlyOnceWith(syncContext, product('p4'), { field: 'name', from: 'E2E product 1', to: 'Shirt' });
});

it('edits the SKU and price of an opened variation, without Name, Categories or Status', async () => {
  const { productEdit, catalogue, reads } = keeping();
  mount(catalogue);
  press('product-variations-p4');
  const sheet = await openSheet('product-open-v4b');
  const target = { productId: 'p4', variantId: 'v4b' };
  for (const row of ['name', 'categories', 'status']) expect(sheet.queryByTestId(`${sheetId}-row-${row}`)).toBeNull();
  type(sheet, 'sku', 'SHIRT-B');
  await pressIn('save-sku');
  expect(reads()).toEqual([target, target]);
  await savePrice('26');
  expect(reads()).toEqual([target, target, target]); // the keypad reads as it opens
  expect(productEdit.update.mock.calls.map(([, saved, change]) => [saved, change.field, change.to]))
    .toEqual([[target, 'sku', 'SHIRT-B'], [target, 'basePrice', 2600]]);
});

it.each([
  ['editProducts', [], variant],
  ['editVariants', [`${sheetId}-input-sku`], variant],
  ['editProductDetails', [`${sheetId}-input-name`], product('p1')],
] as const)('with only %s allowed shows only its own fields and reads only its own target', async (right, inputs, target) => {
  const { catalogue, reads } = keeping({ editProducts: 'denied', editVariants: 'unknown', editProductDetails: 'denied', [right]: 'allowed' });
  mount(catalogue);
  const sheet = await openSheet('product-open-v1');
  expect(sheet.queryAllByRole('textbox').map((input) => input.getAttribute('data-testid'))).toEqual(inputs);
  expect(!!sheet.queryByRole('button', { name: /^Regular price/ })).toBe(right === 'editProducts');
  expect(!!sheet.queryByTestId(priceId)).toBe(right === 'editProducts');
  expect(!!sheet.queryByTestId(`${sheetId}-status-select`)).toBe(right === 'editProductDetails');
  expect(!!sheet.queryByTestId(`${sheetId}-category-c1`)).toBe(right === 'editProductDetails');
  expect(reads()).toEqual([target]);
});

it.each([1280, 390])('at %i wide says above Sync that changes need a connection, only while offline', async (width) => {
  setWindowWidth(width, 844);
  const { catalogue } = keeping();
  const synced = { ...catalogue, sync: vi.fn() };
  mount(synced);
  await openSheet('product-open-v1');
  // Going offline takes the sheet's edit target away, and the sheet is drawn anew: look it up each time.
  const sheet = () => within(screen.getByTestId(sheetId));
  expect(sheet().queryByTestId('product-sheet-offline')).toBeNull();
  act(() => publishCatalogue({ ...synced, pullState: 'offline' }));
  const line = sheet().getByTestId('product-sheet-offline');
  expect(line.textContent).toBe('Changes need a connection.');
  expect(line.compareDocumentPosition(sheet().getByTestId('product-sheet-sync'))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  act(() => publishCatalogue({ ...catalogue, pullState: 'offline' }));
  expect(sheet().queryByTestId('product-sheet-sync')).toBeNull();
  expect(sheet().getByTestId('product-sheet-offline')).toBeTruthy();
  act(() => publishCatalogue(synced));
  expect(sheet().queryByTestId('product-sheet-offline')).toBeNull();
});

it.each([
  ['a login without rights', 'product-open-v1', { editProducts: 'denied', editVariants: 'denied', editProductDetails: 'denied' }, {}, false],
  ['a store without an edit adapter', 'product-open-v1', {}, { productEdit: undefined }, false],
  ['a product with several variants and an editable name', 'product-open-p4', {}, {}, true],
  ['a product with several variants and only prices to edit', 'product-open-p4', { editVariants: 'denied', editProductDetails: 'denied' }, {}, false],
] as const)('offline, the sheet of %s: %s, %o', async (_, open, rights, over, shown) => {
  const { catalogue } = keeping(rights);
  mount({ ...catalogue, ...over, sync: vi.fn(), pullState: 'offline' });
  const sheet = await openSheet(open);
  expect(sheet.getByTestId('product-sheet-sync')).toBeTruthy();
  expect(!!sheet.queryByTestId('product-sheet-offline')).toBe(shown);
});

it('leaves price and SKU editable when the product cannot be read, and reads it again once its notice is dismissed', async () => {
  const { productEdit, catalogue, reads } = keeping();
  const read = productEdit.read.getMockImplementation()!;
  productEdit.read.mockImplementation(async (context, target) => {
    if (!target.variantId) throw new Error('down');
    return read(context, target);
  });
  mount(catalogue);
  const sheet = await openSheet('product-open-v1');
  expect(sheet.getAllByRole('textbox')).toEqual([field(sheet, 'sku')]);
  expect(priceButton(sheet)).toBe(sheet.getByTestId(priceId));
  expect(within(sheet.getByTestId(`${sheetId}-row-name`)).getByTestId(`${sheetId}-notice-name`)).toBeTruthy();
  productEdit.read.mockClear().mockImplementation(read);
  await pressIn('notice-name-dismiss');
  expect(reads()).toContainEqual(product('p1'));
  expect(field(sheet, 'name')!.value).toBe('E2E product 1');
  expect(sheet.queryByTestId(`${sheetId}-notice-name`)).toBeNull();
});

it.each(['name', 'sku', 'basePrice'] as const)('keeps the other draft and rereads only %s on dismissal', async (part) => {
  const { productEdit, catalogue, reads } = keeping();
  const read = productEdit.read.getMockImplementation()!;
  if (part === 'name') productEdit.read.mockImplementation((ctx, target) =>
    target.variantId ? read(ctx, target) : Promise.reject(new Error('down')));
  mount(catalogue);
  const sheet = await openSheet('product-open-v1');
  productEdit.read.mockImplementation(read);
  if (part === 'sku') {
    productEdit.update.mockRejectedValueOnce(new Error('unconfirmed'));
    type(sheet, 'sku', 'NEW-SKU');
    await pressIn('save-sku');
  }
  const dirty = part === 'name' ? 'sku' : 'name';
  type(sheet, dirty, 'Unsaved');
  if (part === 'basePrice') {
    productEdit.read.mockRejectedValueOnce(new Error('down'));
    await openPrice();
    // The unread price is no longer editable, so its keypad goes with it.
    expect(screen.queryByTestId(`${priceId}-dialog`)).toBeNull();
    expect(sheet.queryByTestId(priceId)).toBeNull();
  }
  productEdit.read.mockClear();
  const row = within(sheet.getByTestId(`${sheetId}-row-${part}`));
  await act(async () => { fireEvent.click(row.getByRole('button', { name: 'Dismiss' })); });
  expect(field(sheet, dirty)!.value).toBe('Unsaved');
  expect(reads()).toEqual([part === 'name' ? product('p1') : variant]);
  if (part === 'basePrice') expect(priceButton(sheet)).toBe(sheet.getByTestId(priceId));
  else expect(field(sheet, part)!.value).toBe(part === 'name' ? 'E2E product 1' : 'NEW-SKU');
});

it('reads only the price target when opening a table price with the sheet closed', async () => {
  const { catalogue, reads } = keeping();
  mount(catalogue);
  await act(async () => { fireEvent.click(screen.getByTestId('product-edit-basePrice-v1')); });
  expect(reads()).toEqual([variant]);
});

it('shows one message when nothing can be read, and Read again reads everything', async () => {
  const { productEdit, catalogue, reads } = keeping();
  const read = productEdit.read.getMockImplementation()!;
  productEdit.read.mockRejectedValue(new Error('down'));
  mount(catalogue);
  const sheet = await openSheet('product-open-v1');
  expect(sheet.getAllByTestId(`${sheetId}-read-notice`)).toHaveLength(1);
  expect(sheet.queryByTestId('product-edit-notice')).toBeNull();
  productEdit.read.mockClear().mockImplementation(read);
  await pressIn('read-again');
  expect(reads()).toEqual([variant, variant, product('p1')]);
  expect(sheet.queryByTestId(`${sheetId}-read-notice`)).toBeNull();
  expect(sheet.getAllByRole('textbox')).toEqual([field(sheet, 'name'), field(sheet, 'sku')]);
  expect(priceButton(sheet)).toBe(sheet.getByTestId(priceId));
});

it('shows each refusal beside its own field, and dismissing one leaves the other', async () => {
  const { productEdit, catalogue } = keeping();
  productEdit.update.mockImplementation(async (_, __, change) => ({ status: 'refused', code: 'invalid', message: `No to ${change.field}.` }));
  mount(catalogue);
  const sheet = await openSheet('product-open-v1');
  type(sheet, 'name', 'Canvas shoe');
  await pressIn('save-name');
  type(sheet, 'sku', 'SHOE-1');
  await pressIn('save-sku');
  const notice = (name: string) => within(sheet.getByTestId(`${sheetId}-row-${name}`)).queryByTestId(`${sheetId}-notice-${name}`);
  expect(notice('name')!.textContent).toContain('No to name.');
  expect(notice('sku')!.textContent).toContain('No to sku.');
  await pressIn('notice-name-dismiss');
  expect(notice('name')).toBeNull();
  expect(notice('sku')!.textContent).toContain('No to sku.');
  expect(field(sheet, 'sku')).toBeTruthy();
});

it.each([1024, 390])('says above the table at width %i that names can be edited here, for a login that may', (width) => {
  setWindowWidth(width, 844);
  mount(keeping().catalogue);
  expect(screen.getByTestId('products-admin-note').textContent).toMatch(width === 390 ? /^Names and regular prices can / : /^Names, /);
});

it.each([['without the right to edit product details', { editProductDetails: 'denied' }, undefined],
  ['while the store is out of reach', {}, 'offline']] as const)('does not say that names can be edited here %s', (_, rights, pullState) => {
  mount({ ...keeping(rights).catalogue, pullState });
  const note = screen.getByTestId('products-admin-note').textContent;
  expect(note).not.toMatch(/names.* can be edited here/i);
  expect(note).toMatch(/Edit names/);
});

it('edits and reads nothing while the store is out of reach, whatever the login may edit', async () => {
  const { productEdit, catalogue } = keeping();
  mount({ ...catalogue, pullState: 'offline' });
  const sheet = await openSheet('product-open-v1');
  expect(sheet.getByTestId(`${sheetId}-row-name`)).toBeTruthy();
  expect(sheet.queryByRole('textbox')).toBeNull();
  expect(sheet.queryByTestId(priceId)).toBeNull();
  expect(productEdit.read).not.toHaveBeenCalled();
});

it('opens the name and the SKU together, once every read has answered', async () => {
  const { productEdit, catalogue, reads } = keeping();
  const read = productEdit.read.getMockImplementation()!;
  let answer = () => {};
  productEdit.read.mockImplementation((context, target) => target.variantId ? read(context, target)
    : new Promise((resolve) => { answer = () => resolve(read(context, target)); }));
  mount(catalogue);
  const sheet = await openSheet('product-open-v1');
  expect(reads()).toEqual([variant, variant, product('p1')]);
  expect([field(sheet, 'name'), field(sheet, 'sku')]).toEqual([null, null]);
  await act(async () => { answer(); });
  expect(field(sheet, 'name')!.value).toBe('E2E product 1');
  expect(field(sheet, 'sku')!.value).toBe('E2E-1');
});

it('says at the price that the store does not know the variant, and still saves the name', async () => {
  const { productEdit, syncContext, catalogue } = keeping({ editVariants: 'denied' });
  const read = productEdit.read.getMockImplementation()!;
  productEdit.read.mockImplementation(async (context, target) => target.variantId ? null : read(context, target));
  mount(catalogue);
  const sheet = await openSheet('product-open-v1');
  expect(within(sheet.getByTestId(`${sheetId}-row-basePrice`)).getByTestId('product-edit-notice')).toBeTruthy();
  expect(sheet.queryByTestId(`${sheetId}-notice-name`)).toBeNull();
  type(sheet, 'name', 'Canvas shoe');
  await pressIn('save-name');
  expect(productEdit.update).toHaveBeenCalledExactlyOnceWith(syncContext, product('p1'), { field: 'name', from: 'E2E product 1', to: 'Canvas shoe' });
  expect(field(sheet, 'name')!.value).toBe('Canvas shoe');
});

it('leaves a counted stock as text without the stock edit, though the price read carries the count', async () => {
  const { productEdit, catalogue } = keeping();
  productEdit.read.mockImplementation(async (_, target) => target.variantId
    ? { ...price(1000), stockOnHand: { quantity: 7 } } : details);
  const [first] = products;
  mount({ ...catalogue, products: [{ ...first, variants: [{ ...first.variants[0], manage_inventory: true, inventory_quantity: 7 }] }] });
  const sheet = await openSheet('product-open-v1');
  expect(sheet.getByTestId('product-edit-basePrice')).toBeTruthy();
  expect(sheet.getByTestId('product-stock-quantity').textContent).toBe('7');
  expect(sheet.queryByTestId('product-edit-stockOnHand')).toBeNull();
});

it('edits an open variation, without a Name row', async () => {
  setWindowWidth(390, 844);
  const { productEdit, syncContext, catalogue } = editable(2500);
  productEdit.update.mockResolvedValue({ status: 'saved', snapshot: price(2600) });
  mount(catalogue);
  press('product-variations-p4');
  const sheet = await openSheet('product-open-v4b');
  expect(sheet.queryByTestId(`${sheetId}-row-name`)).toBeNull();
  const read = [syncContext, { productId: 'p4', variantId: 'v4b' }];
  expect(productEdit.read.mock.calls).toEqual([read]);
  await savePrice('26');
  expect(productEdit.read.mock.calls).toEqual([read, read]); // the keypad reads as it opens
  expect(productEdit.update).toHaveBeenCalledExactlyOnceWith(syncContext, { productId: 'p4', variantId: 'v4b' },
    expect.objectContaining({ field: 'basePrice', from: 2500, to: 2600 }));
});

it('shows why the store refused a price in the sheet', async () => {
  const { productEdit, catalogue } = editable();
  productEdit.update.mockResolvedValue({ status: 'refused', code: 'invalid', message: 'Too high for this store.' });
  mount(catalogue);
  const sheet = await openSheet('product-open-v1');
  await savePrice('99');
  expect(sheet.getByTestId('product-edit-notice').textContent).toContain('Too high for this store.');
  expect(priceButton(sheet).textContent).toBe('€10.00');
  fireEvent.click(sheet.getByRole('button', { name: 'Dismiss' }));
  expect(sheet.queryByTestId('product-edit-notice')).toBeNull();
});

it.each([['a product with several variants', 'p4', {}, 'allowed'], ['a user without the right', 'v1', {}, 'denied'],
  ['a store out of reach', 'v1', { pullState: 'offline' }, 'allowed']] as const)('is read-only for %s and reads nothing', async (_, id, over, right) => {
  const { productEdit, catalogue } = editable(1000, over);
  vi.mocked(useProductPermissions).mockReturnValue({ editProducts: right, editVariants: 'unknown' });
  mount(catalogue);
  const sheet = await openSheet(`product-open-${id}`);
  expect(sheet.getByTestId(`${sheetId}-row-basePrice`)).toBeTruthy();
  expect(sheet.queryByRole('textbox')).toBeNull();
  expect(sheet.queryByTestId(priceId)).toBeNull();
  expect(productEdit.read).not.toHaveBeenCalled();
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
  expect(json.getByText('"v4b"')).toBeTruthy();
  expect(json.queryByText('"p4"')).toBeNull();
  expect(json.queryByRole('button', { name: /^variants/ })).toBeNull();
  press(`${sheetId}-close`);
  if (variations === 'list') press('products-place-back');
  press('product-open-p4');
  const parent = within(screen.getByTestId(sheetId));
  expect(parent.getByText('Edit E2E product 4')).toBeTruthy();
  expect(within(parent.getByTestId(`${sheetId}-readonly-sku`)).getByText('E2E-4')).toBeTruthy();
  press(`${sheetId}-tabs-tab-json`);
  const whole = within(parent.getByTestId(`${sheetId}-tabs-json`));
  expect(whole.getByText('"p4"')).toBeTruthy();
  expect(whole.getByRole('button', { name: 'variants, 2 items' })).toBeTruthy();
});

const openVariationJson = () => {
  mount();
  press('product-variations-p4');
  press('product-open-v4b');
  press(`${sheetId}-tabs-tab-json`);
};
const copyError = `${sheetId}-json-copy-error`;

it('web: copies the open variation, not its product', async () => {
  const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
  openVariationJson();
  await act(async () => press(`${sheetId}-tabs-json-copy-root`));
  expect(writeText).toHaveBeenCalledTimes(1);
  expect(JSON.parse(writeText.mock.calls[0]![0])).toEqual(products[1].variants[1]);
  expect(screen.queryByTestId(copyError)).toBeNull();
});

it('web: a refused copy says so inside the sheet for a moment', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: vi.fn().mockRejectedValue(new Error('Permission denied')) } });
  openVariationJson();
  await act(async () => press(`${sheetId}-tabs-json-copy-root`));
  expect(within(screen.getByTestId(sheetId)).getByTestId(copyError).textContent).toBe('Could not copy');
  act(() => { vi.advanceTimersByTime(RECORD_JSON_COPY_TOAST_MS - 1); });
  expect(screen.getByTestId(copyError)).toBeTruthy();
  act(() => { vi.advanceTimersByTime(1); });
  expect(screen.queryByTestId(copyError)).toBeNull();
});

it('native: the JSON tab has no copy button', () => {
  Platform.OS = 'ios';
  openVariationJson();
  expect(screen.getByTestId(`${sheetId}-tabs-json-toggle-root`)).toBeTruthy();
  expect(screen.queryAllByTestId(new RegExp(`^${sheetId}-tabs-json-copy-`))).toHaveLength(0);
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
