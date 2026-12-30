// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ToggleGroupProps } from '@tallyui/components';
import { PortalHost } from '@tallyui/primitives';
import { DEFAULT_CATALOGUE_TABLE_COLUMNS, DEFAULT_TILE_FIELDS } from '@tallyui/pos';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ProductsAreaScreen from '../components/products-screen';
import type { ProductAreaRow } from '../lib/products-area';
import { DEFAULT_PRODUCTS_AREA_COLUMN_ORDER, DEFAULT_PRODUCTS_AREA_COLUMNS } from '../lib/products-area-columns';

const toggleGroups = vi.hoisted(() => [] as ToggleGroupProps[]);
vi.mock('@tallyui/components', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tallyui/components')>();
  return { ...actual, ToggleGroup: (props: ToggleGroupProps) => {
    toggleGroups.push(props);
    return <actual.ToggleGroup {...props} />;
  }, DialogFooter: (props: React.ComponentProps<typeof actual.DialogFooter>) =>
    <actual.DialogFooter {...props} testID={props.bordered ? 'bordered-footer' : undefined} /> };
});

// jsdom gives react-native-web no window width; a tablet's, so the table (not the phone list) renders.
let windowWidth: number;
vi.mock('react-native', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-native')>(),
  useWindowDimensions: () => ({ width: windowWidth, height: 768, scale: 1, fontScale: 1 }),
}));
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en' }] }));
vi.mock('expo-router',() => ({ Redirect: () => null, usePathname: () => '/products', Stack: { Screen: () => null },
  useLocalSearchParams: () => ({}), router: { setParams: vi.fn() } }));
vi.mock('./app-frame', () => ({ AreaAccountButton: () => null, FrameMenuButton: () => null, useFrameMenu: () => undefined }));
vi.mock('../lib/session-context', () => ({ useSession: () => ({
  session: { baseUrl: 'https://store.test', email: 'admin@store.test', token: 't' },
  signOut: () => {}, reportUnauthorized: () => {}, reportNoPosAccess: () => {}, mergeCapabilities: () => {},
}) }));
// The Sale holds a ready catalogue for the store, so the area reads nothing itself.
vi.mock('../lib/catalogue-snapshot', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/catalogue-snapshot')>(),
  useCatalogueSnapshot: () => ({ owner: 'sale', baseUrl: 'https://store.test', status: 'ready', products: [], traits: {}, currency: 'EUR' }),
}));
const tea: ProductAreaRow = {
  id: 'p1', name: 'Tea', sku: 'TEA-1', barcode: '4006381333931', price: '€3.00', stock: '12', stockStatus: 'in_stock',
  categories: 'Drinks', categoryIds: ['c1'], tagIds: [], collectionId: null, imageUrl: 'https://img.test/tea.png',
  regularPrice: '€3.00', salePrice: '', onSale: false, type: 'Hot drinks', attributes: 'Size: Large, Leaf: Green',
  createdAt: '', updatedAt: '', stockValue: 12, priceValue: 300,
};
// A product with no image (the placeholder tile), on sale.
const coffee: ProductAreaRow = { ...tea, id: 'p2', name: 'Coffee', sku: 'COF-1', imageUrl: undefined,
  price: '€2.00', regularPrice: '€2.50', salePrice: '€2.00', onSale: true, type: '', attributes: '' };
vi.mock('../lib/products-area', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/products-area')>(),
  productAreaRows: () => [tea, coffee],
}));
vi.mock('@tallyui/pos', async (importOriginal) => ({
  ...await importOriginal<typeof import('@tallyui/pos')>(),
  listCategories: () => [],
}));

const KEY = 'medusapos.products-area-columns.https://store.test';
const CASHIER_KEY = KEY + '|admin@store.test';
const IDS = ['image', 'id', 'name', 'type', 'sku', 'barcode', 'stock', 'stockStatus', 'category', 'tags', 'collection', 'price', 'regularPrice', 'salePrice',
  'dateCreated', 'dateModified', 'actions'] as const;
const column = (id: string) => screen.getByTestId(`products-settings-column-${id}`);
const LINES = [['sku', 'SKU'], ['barcode', 'Barcode'], ['attributes', 'Attributes']] as const;
const subSwitch = (line: string) => screen.getByTestId(`products-settings-product-${line}`);
// A head's text without the sort arrow the sorted column carries ("Product ▲").
// The › Open product column's header text is hidden.
const heads = () => screen.getAllByRole('columnheader').map((head) => head.textContent?.replace(/ [▲▼]$/, ''));

// A fresh store per test; jsdom here has no localStorage of its own.
beforeEach(() => {
  windowWidth = 1024;
  toggleGroups.length = 0;
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function openSheet() {
  render(<><ProductsAreaScreen /><PortalHost /></>);
  expect(screen.getByTestId('product-row-p1')).toBeTruthy();
  fireEvent.click(screen.getByTestId('products-settings-button'));
}

it('shows Product Settings on hover and opens the sheet on press', async () => {
  vi.useFakeTimers();
  try {
    render(<><ProductsAreaScreen /><PortalHost /></>);
    const button = screen.getByTestId('products-settings-button');
    fireEvent.pointerEnter(button, { pointerType: 'mouse' });
    await act(async () => { await vi.advanceTimersByTimeAsync(700); });
    expect(screen.getByRole('tooltip').textContent).toBe('Product Settings');
    fireEvent.click(button);
    expect(screen.getByTestId('products-settings-sheet')).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it('shows a Columns heading and keeps Restore and Close in the bordered footer', () => {
  openSheet();
  expect(screen.getByRole('heading', { name: 'Columns' })).toBeTruthy();
  const footer = screen.getByTestId('bordered-footer');
  expect(footer.contains(screen.getByTestId('products-settings-restore'))).toBe(true);
  expect(footer.contains(screen.getByTestId('products-settings-close'))).toBe(true);
});

it('omits the Columns heading on a phone', () => {
  windowWidth = 390;
  render(<><ProductsAreaScreen /><PortalHost /></>);
  fireEvent.click(screen.getByTestId('products-settings-button'));
  expect(column('image')).toBeTruthy();
  expect(screen.queryByRole('heading', { name: 'Columns' })).toBeNull();
});

it('D1 lists Date Created and Date Modified off, and adds their headers before Open product when enabled', () => {
  openSheet();
  const sheet = screen.getByTestId('products-settings-sheet');
  expect(sheet.textContent).toContain('Product Settings');
  expect(sheet.querySelectorAll('[role="switch"]')).toHaveLength(20);
  const labels = IDS.map((id) => document.getElementById(`products-settings-column-${id}-label`)?.textContent);
  expect(labels).toEqual(['Image', 'ID', 'Product', 'Type', 'SKU', 'Barcode', 'Stock', 'Stock Status', 'Categories', 'Tags', 'Collection', 'Price', 'Regular Price', 'Sale Price',
    'Date Created', 'Date Modified', 'Actions']);
  const off = ['id', 'type', 'sku', 'barcode', 'tags', 'collection', 'dateCreated', 'dateModified'];
  for (const id of IDS) expect(column(id).getAttribute('aria-checked')).toBe(off.includes(id) ? 'false' : 'true');
  expect(column('name').getAttribute('role')).toBe('switch');
  expect(column('actions').getAttribute('role')).toBe('switch');
  for (const [line, label] of LINES) {
    expect(document.getElementById(`products-settings-product-${line}-label`)?.textContent).toBe(label);
    expect(subSwitch(line).getAttribute('aria-checked')).toBe('false');
  }
  const order = Array.from(sheet.querySelectorAll('[data-testid^="products-settings-column-"], [data-testid^="products-settings-product"]'))
    .map((node) => node.getAttribute('data-testid')!.replace('products-settings-', ''));
  expect(order.slice(0, 7)).toEqual(['column-image', 'column-id', 'column-name', 'product-sku', 'product-barcode', 'product-attributes', 'column-type']);
  expect(order.slice(-3)).toEqual(['column-dateCreated', 'column-dateModified', 'column-actions']);
  expect(heads().slice(-2)).toEqual(['Sale Price', '']);
  fireEvent.click(column('dateCreated'));
  fireEvent.click(column('dateModified'));
  expect(heads().slice(-4)).toEqual(['Sale Price', 'Date Created', 'Date Modified', '']);
  expect(screen.getAllByRole('columnheader').at(-1)?.getAttribute('aria-label')).toBe('Actions');
});

it('hides Product and its sub-switches together and keeps their choices', () => {
  openSheet();
  fireEvent.click(subSwitch('sku'));
  fireEvent.click(column('name'));
  expect(screen.queryByTestId('product-table-head-name')).toBeNull();
  expect(screen.queryByTestId('product-line-sku-p1')).toBeNull();
  expect(screen.getByTestId('product-row-p1').textContent).toContain('€3.00');
  expect(screen.getByTestId('product-row-p2').textContent).toContain('€2.00');
  for (const [line] of LINES) expect(screen.queryByTestId(`products-settings-product-${line}`)).toBeNull();
  expect(JSON.parse(localStorage.getItem(CASHIER_KEY) ?? 'null')).toEqual({ ...DEFAULT_PRODUCTS_AREA_COLUMNS, name: false, productSku: true });
  fireEvent.click(column('name'));
  expect(heads()).toContain('Product');
  for (const [line] of LINES) expect(subSwitch(line).getAttribute('aria-checked')).toBe(String(line === 'sku'));
  expect(screen.getByTestId('product-line-sku-p1').textContent).toBe('TEA-1');
});

it('hides and restores the Actions head and Open product buttons', () => {
  openSheet();
  fireEvent.click(column('actions'));
  expect(screen.queryByTestId('product-table-head-actions')).toBeNull();
  expect(screen.queryAllByTestId(/^product-open-/)).toHaveLength(0);
  fireEvent.click(column('actions'));
  expect(screen.getByTestId('product-table-head-actions').getAttribute('aria-label')).toBe('Actions');
  expect(screen.getByTestId('product-open-p1')).toBeTruthy();
  expect(screen.getByTestId('product-open-p2')).toBeTruthy();
});

it("shows v2's Type column right after Product when its switch goes on, each row's type, and saves the choice", () => {
  openSheet();
  expect(heads()).not.toContain('Type');
  fireEvent.click(column('type'));
  expect(column('type').getAttribute('aria-checked')).toBe('true');
  expect(heads()).toEqual(['', 'Product', 'Type', 'Stock', 'Stock Status', 'Categories', 'Price', 'Regular Price', 'Sale Price', '']);
  expect(screen.getByTestId('product-type-p1').textContent).toBe('Hot drinks');
  expect(screen.getByTestId('product-type-p2').textContent).toBe('');
  expect(JSON.parse(localStorage.getItem(CASHIER_KEY) ?? 'null')).toMatchObject({ type: true });
});

it("adds each Product sub-switch's line under the variant row's name, apart from the SKU and Barcode columns", () => {
  localStorage.setItem(KEY, JSON.stringify({ sku: true }));
  openSheet();
  const values = { sku: 'TEA-1', barcode: '4006381333931', attributes: 'Size: Large, Leaf: Green' };
  for (const [line] of LINES) {
    expect(screen.queryByTestId(`product-line-${line}-p1`)).toBeNull();
    fireEvent.click(subSwitch(line));
    expect(subSwitch(line).getAttribute('aria-checked')).toBe('true');
    const shown = screen.getByTestId(`product-line-${line}-p1`);
    expect(shown.textContent).toBe(values[line]);
    expect(shown.parentElement?.firstChild?.textContent).toBe('Tea');
  }
  // Coffee has no attributes: no empty line.
  expect(screen.getByTestId('product-line-sku-p2').textContent).toBe('COF-1');
  expect(screen.queryByTestId('product-line-attributes-p2')).toBeNull();
  // The standalone columns stay as they were: SKU on, Barcode off.
  expect(heads()).toEqual(['', 'Product', 'SKU', 'Stock', 'Stock Status', 'Categories', 'Price', 'Regular Price', 'Sale Price', '']);
  expect(JSON.parse(localStorage.getItem(CASHIER_KEY) ?? 'null'))
    .toMatchObject({ productSku: true, productBarcode: true, productAttributes: true, sku: true, barcode: false });
  fireEvent.click(subSwitch('barcode'));
  expect(screen.queryByTestId('product-line-barcode-p1')).toBeNull();
  expect(screen.getByTestId('product-line-sku-p1')).toBeTruthy();
  fireEvent.click(screen.getByTestId('products-settings-restore'));
  for (const [line] of LINES) {
    expect(subSwitch(line).getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByTestId(`product-line-${line}-p1`)).toBeNull();
  }
});

// jsdom's react-native-web drops className, so the greying is checked in the browser (e2e/products-area.spec.ts).
it("shows v2's Regular price and Sale price columns when their switches go on, and saves the choice", () => {
  localStorage.setItem(KEY, JSON.stringify({ regularPrice: false, salePrice: false }));
  openSheet();
  fireEvent.click(column('regularPrice'));
  fireEvent.click(column('salePrice'));
  expect(heads()).toEqual(['', 'Product', 'Stock', 'Stock Status', 'Categories', 'Price', 'Regular Price', 'Sale Price', '']);
  expect(screen.getByTestId('product-regular-price-p2').textContent).toBe('€2.50');
  expect(screen.getByTestId('product-sale-price-p2').textContent).toBe('€2.00');
  expect(screen.getByTestId('product-regular-price-p1').textContent).toBe('€3.00');
  expect(screen.getByTestId('product-sale-price-p1').textContent).toBe('–');
  expect(JSON.parse(localStorage.getItem(CASHIER_KEY) ?? 'null')).toMatchObject({ regularPrice: true, salePrice: true });
});

it('shows the ID and Barcode columns, in v2\'s order, when their switches go on, and saves the choice', () => {
  openSheet();
  expect(heads()).not.toContain('ID');
  expect(heads()).not.toContain('Barcode');
  fireEvent.click(column('id'));
  fireEvent.click(column('barcode'));
  expect(heads()).toEqual(['', 'ID', 'Product', 'Barcode', 'Stock', 'Stock Status', 'Categories', 'Price', 'Regular Price', 'Sale Price', '']);
  const row = screen.getByTestId('product-row-p1');
  expect(row.textContent).toContain('p1');
  expect(row.textContent).toContain('4006381333931');
  expect(JSON.parse(localStorage.getItem(CASHIER_KEY) ?? 'null')).toMatchObject({ id: true, barcode: true });
});

it('hides the SKU column when its switch goes off, keeps Product, and saves the choice for the cashier', () => {
  localStorage.setItem(KEY, JSON.stringify({ sku: true }));
  openSheet();
  expect(heads()).toContain('SKU');
  fireEvent.click(column('sku'));
  expect(column('sku').getAttribute('aria-checked')).toBe('false');
  expect(heads()).not.toContain('SKU');
  expect(heads()).toContain('Product');
  expect(JSON.parse(localStorage.getItem(CASHIER_KEY) ?? 'null')).toMatchObject({ sku: false });
});

it('D7 honours a stored choice on first render, and Restore Default Settings turns both dates back off', () => {
  localStorage.setItem(KEY, JSON.stringify({ price: false, category: false, dateCreated: true, dateModified: true }));
  openSheet();
  expect(heads()).not.toContain('Price');
  expect(heads()).not.toContain('Categories');
  expect(heads().slice(-3)).toEqual(['Date Created', 'Date Modified', '']);
  fireEvent.click(screen.getByTestId('products-settings-restore'));
  expect(heads()).toEqual(['', 'Product', 'Stock', 'Stock Status', 'Categories', 'Price', 'Regular Price', 'Sale Price', '']);
  for (const id of IDS) expect(column(id).getAttribute('aria-checked')).toBe(String(DEFAULT_PRODUCTS_AREA_COLUMNS[id]));
});

it("shows v2's image column by default: each row's thumbnail, a plain tile without one, and a head with no label", () => {
  openSheet();
  const table = screen.getByTestId('products-table');
  expect(table.querySelector('[data-testid="product-image-p1"]')).not.toBeNull();
  const head = screen.getAllByRole('columnheader')[0];
  expect(head.textContent).toBe('');
  expect(head.getAttribute('aria-label')).toBe('Image');
  expect(table.querySelector('[data-testid="product-image-placeholder-p2"]')).not.toBeNull();
  expect(table.querySelector('[data-testid="product-image-p2"]')).toBeNull();
  expect(table.querySelector('[data-testid="product-image-placeholder-p1"]')).toBeNull();
});

it('hides the image column and its empty head when Image goes off, and saves the choice', () => {
  openSheet();
  expect(heads()[0]).toBe('');
  fireEvent.click(column('image'));
  expect(column('image').getAttribute('aria-checked')).toBe('false');
  expect(screen.getByTestId('products-table').querySelectorAll('[data-testid^="product-image-"]')).toHaveLength(0);
  expect(heads()).toEqual(['Product', 'Stock', 'Stock Status', 'Categories', 'Price', 'Regular Price', 'Sale Price', '']);
  expect(JSON.parse(localStorage.getItem(CASHIER_KEY) ?? 'null')).toMatchObject({ image: false });
});

// v2's Variations choice leads the sheet; it is the Sale's own setting, so it is stored under the Sale's key.
const SALE_KEY = 'medusapos.product-settings.https://store.test';
const choice = (variations: string) => screen.getByTestId(`products-settings-variations-${variations}`);

it('renders Variations as an attached toggle group and keeps the selected choice on a second press', () => {
  openSheet();
  expect(toggleGroups).toContainEqual(expect.objectContaining({ 'aria-label': 'Variations', attached: true }));
  expect(choice('list').getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(choice('popover'));
  expect(choice('popover').getAttribute('aria-pressed')).toBe('true');
  expect(JSON.parse(localStorage.getItem(SALE_KEY) ?? 'null')).toMatchObject({ variations: 'popover' });
  fireEvent.click(choice('popover'));
  expect(JSON.parse(localStorage.getItem(SALE_KEY) ?? 'null')).toMatchObject({ variations: 'popover' });
});

it('starts with Variations before Columns, Open in place selected on a new device, and stores Expanded rows when pressed', () => {
  openSheet();
  const sheet = screen.getByTestId('products-settings-sheet');
  const text = sheet.textContent ?? '';
  expect(text.indexOf('Variations')).toBeGreaterThan(-1);
  expect(text.indexOf('Variations')).toBeLessThan(text.indexOf('Columns'));
  expect(choice('list').compareDocumentPosition(choice('popover')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(choice('popover').compareDocumentPosition(column('image')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(choice('list').textContent).toBe('Open in place');
  expect(choice('popover').textContent).toBe('Expanded rows');
  expect(choice('list').getAttribute('aria-pressed')).toBe('true');
  expect(choice('popover').getAttribute('aria-pressed')).toBe('false');
  fireEvent.click(choice('popover'));
  expect(choice('popover').getAttribute('aria-pressed')).toBe('true');
  expect(choice('list').getAttribute('aria-pressed')).toBe('false');
  expect(JSON.parse(localStorage.getItem(SALE_KEY) ?? 'null')).toEqual({ variations: 'popover', tileFields: DEFAULT_TILE_FIELDS, browse: 'tiles', tableColumns: DEFAULT_CATALOGUE_TABLE_COLUMNS, filterBar: { hidden: [] } });
});

it('Restore Default Settings puts a switched-on column back off and leaves Expanded rows selected', () => {
  openSheet();
  fireEvent.click(choice('popover'));
  fireEvent.click(column('sku'));
  expect(column('sku').getAttribute('aria-checked')).toBe('true');
  fireEvent.click(screen.getByTestId('products-settings-restore'));
  expect(column('sku').getAttribute('aria-checked')).toBe('false');
  expect(choice('popover').getAttribute('aria-pressed')).toBe('true');
  expect(JSON.parse(localStorage.getItem(SALE_KEY) ?? 'null')).toEqual({ variations: 'popover', tileFields: DEFAULT_TILE_FIELDS, browse: 'tiles', tableColumns: DEFAULT_CATALOGUE_TABLE_COLUMNS, filterBar: { hidden: [] } });
});

it('closes the sheet on Close', () => {
  openSheet();
  expect(screen.getByTestId('products-settings-sheet')).toBeTruthy();
  fireEvent.click(screen.getByTestId('products-settings-close'));
  expect(screen.queryByTestId('products-settings-sheet')).toBeNull();
});

// The column order sits apart from the switches, under its own key; each Columns row starts with its drag handle.
const ORDER_KEY = 'medusapos.products-area-column-order.https://store.test';
const handles = () => Array.from(screen.getByTestId('products-settings-sheet').querySelectorAll('[data-testid^="products-settings-drag-"]'))
  .map((node) => node.getAttribute('data-testid')!.replace('products-settings-drag-', ''));

it('draws a stored order in the table heads and in the sheet\'s Columns rows, each row with its drag handle', () => {
  // Stock first, Price before Product.
  const order = ['stock', 'image', 'id', 'price', 'name', 'type', 'sku', 'barcode', 'stockStatus', 'category', 'tags', 'collection', 'regularPrice', 'salePrice'];
  localStorage.setItem(ORDER_KEY, JSON.stringify(order));
  openSheet();
  expect(heads()).toEqual(['Stock', '', 'Price', 'Product', 'Stock Status', 'Categories', 'Regular Price', 'Sale Price', '']);
  expect(handles()).toEqual([...order, 'dateCreated', 'dateModified', 'actions']);
  expect(screen.getByTestId('products-settings-drag-name').getAttribute('aria-label')).toBe('Drag to move Product');
  expect(screen.getByTestId('products-settings-drag-actions').getAttribute('aria-label')).toBe('Drag to move Actions');
  expect(screen.getByTestId('products-settings-drag-price').getAttribute('aria-label')).toBe('Drag to move Price');
  // Product's block moves as one unit: its sub-switches still follow its switch.
  expect(column('name').compareDocumentPosition(subSwitch('sku')) & Node.DOCUMENT_POSITION_FOLLOWING)
    .toBeTruthy();
  expect(subSwitch('attributes').compareDocumentPosition(column('type')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it('draws Actions first in saved order and restores both Product and Actions with Actions last', () => {
  localStorage.setItem(ORDER_KEY, JSON.stringify(['actions', ...IDS.slice(0, -1)]));
  openSheet();
  expect(screen.getAllByRole('columnheader')[0].getAttribute('aria-label')).toBe('Actions');
  fireEvent.click(column('name'));
  fireEvent.click(column('actions'));
  fireEvent.click(screen.getByTestId('products-settings-restore'));
  expect(column('name').getAttribute('aria-checked')).toBe('true');
  expect(column('actions').getAttribute('aria-checked')).toBe('true');
  expect(screen.getAllByRole('columnheader').at(-1)?.getAttribute('aria-label')).toBe('Actions');
  expect(handles()).toEqual(IDS);
});

it("each Columns handle draws v2's six-dot grip", () => {
  openSheet();
  for (const handle of screen.getAllByTestId(/^products-settings-drag-/)) {
    expect(handle.querySelectorAll('circle')).toHaveLength(6);
    expect(handle.querySelector('line')).toBeNull();
  }
});

it('the row being dragged lifts with a shadow; the others and the dropped row have none', () => {
  openSheet();
  const priceHandle = screen.getByTestId('products-settings-drag-price');
  const priceRow = priceHandle.parentElement!.parentElement!;
  const skuRow = screen.getByTestId('products-settings-drag-sku').parentElement!.parentElement!;
  fireEvent.pointerDown(priceHandle, { clientY: 100 });
  fireEvent.pointerMove(window, { clientY: 130 });
  expect(priceRow.style.boxShadow).not.toBe('');
  expect(skuRow.style.boxShadow).toBe('');
  fireEvent.pointerUp(window);
  expect(priceRow.style.boxShadow).toBe('');
});

it('Restore Default Settings brings back the default head order and the default row order', () => {
  localStorage.setItem(ORDER_KEY, JSON.stringify(['price', 'stock', 'image', 'id', 'name', 'type', 'sku', 'barcode', 'stockStatus', 'category', 'tags', 'collection',
    'regularPrice', 'salePrice']));
  openSheet();
  expect(heads()).toEqual(['Price', 'Stock', '', 'Product', 'Stock Status', 'Categories', 'Regular Price', 'Sale Price', '']);
  fireEvent.click(screen.getByTestId('products-settings-restore'));
  expect(heads()).toEqual(['', 'Product', 'Stock', 'Stock Status', 'Categories', 'Price', 'Regular Price', 'Sale Price', '']);
  expect(handles()).toEqual(['image', 'id', 'name', 'type', 'sku', 'barcode', 'stock', 'stockStatus', 'category', 'tags', 'collection', 'price', 'regularPrice',
    'salePrice', 'dateCreated', 'dateModified', 'actions']);
  expect(JSON.parse(localStorage.getItem(ORDER_KEY + '|admin@store.test') ?? 'null')).toEqual(DEFAULT_PRODUCTS_AREA_COLUMN_ORDER);
});
