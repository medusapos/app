import { expect, type Page } from '@playwright/test';
import { captureCommands, chipsSeed, chooseRefundQuantity, completeSale, expectSalesSynced, openRegister, productTiles, variantIdBySku } from '../helpers';
import { addE2E1, adminToken, backend, cartTab, closeOrderDetail, closeStoreRegister, confirmOfflineTake, createAdminCustomer, createStoreOnlyOrder, discount, inventoryLevel, openArea, openRegisterPanel, openStoreRegister, placeWebOrder, productsTab, refundInModal, sellBySku, setInventoryLevel, signIn, storeRegister, startTender, submitStoreClosure, tenderCash, wedgeScan } from '../helpers';

export type Size = 'desktop' | 'tablet' | 'phone';
export type CaptureRow = {
  id: string;
  title: string;
  state: string;
  skip?: string;
  only?: Size[];
  keepPointer?: true;
  reach: (page: Page, size: Size) => Promise<void>;
  // Runs once the row's shot is taken, to undo state that outlasts the next row's reload.
  after?: (page: Page, size: Size) => Promise<void>;
};

const phone = (size: Size) => size === 'phone';
// Rows 11.5 and 11.6 need more customers than one page holds, and remove them again.
const manyCustomers: string[] = [];
async function sixtyCustomers() {
  const token = await adminToken(), run = crypto.randomUUID().slice(0, 8);
  for (let n = 1; n <= 60; n += 1) {
    manyCustomers.push(await createAdminCustomer(token, `list-${n}-${run}@example.com`, 'Ada', `Lovelace ${String(n).padStart(2, '0')}`));
  }
}
const customersPage = (held: (url: URL) => boolean) => (url: URL) => url.pathname.endsWith('/admin/customers') && held(url);
async function dropSixty(page: Page) {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  const token = await adminToken();
  for (const id of manyCustomers.splice(0)) {
    const removed = await fetch(`${backend}/admin/customers/${id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
    expect(removed.ok, await removed.clone().text()).toBeTruthy();
  }
}
const search = (page: Page) => page.getByPlaceholder('Search products', { exact: true });
const tiles = productTiles;
const headerState = (page: Page) => page.getByTestId('header-register-state');
const nothing = async () => {};

// Adds each SKU as a scan in the search box does.
export async function add(page: Page, ...skus: string[]) {
  for (const sku of skus) {
    await search(page).fill(sku);
    await search(page).press('Enter');
    await expect(search(page)).toHaveValue('');
  }
}

// A phone shows the cart in its own tab.
export async function cart(page: Page, size: Size) {
  if (phone(size)) await cartTab(page).click();
}

// A whole sale for exact cash, from the Products view; ends on a new sale.
async function sell(page: Page, size: Size, ...skus: string[]) {
  await add(page, ...skus);
  await cart(page, size);
  await sellBySku(page, [], 'exact');
  if (phone(size)) await productsTab(page).click();
}

// Rows 10.13.x turn Order Settings' Receipt on; the switches outlast the reload, so later Orders shots get the defaults back.
async function clearOrderColumns(page: Page) {
  await page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('medusapos.order-columns.'))
    .forEach(key => localStorage.removeItem(key)));
}

// The thermal template outlasts its row; the sales of later rows read the standard receipt's Total.
async function clearReceiptTemplate(page: Page) {
  await page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('medusapos.receipt-template.'))
    .forEach(key => localStorage.removeItem(key)));
}

// The till keeps the store's price mode: a load reads it, and the next one starts with it.
const pricePreferences = '**/admin/price-preferences*';
async function loadPriceMode(page: Page) {
  const read = page.waitForResponse(response => response.url().includes('/admin/price-preferences'));
  await page.reload();
  await (await read).finished();
  await expect(page.getByText(/Up to date · \d+ products/)).toBeVisible({ timeout: 60_000 });
}
// From here on the store answers with its other price mode, so a fee parked before has other figures.
async function flipPriceMode(page: Page) {
  await page.route(pricePreferences, async route => {
    const response = await route.fetch();
    const body = await response.json() as { price_preferences: { is_tax_inclusive: boolean }[] };
    await route.fulfill({ response, json: { ...body, price_preferences: body.price_preferences.map(entry => ({ ...entry, is_tax_inclusive: !entry.is_tax_inclusive })) } });
  });
  await loadPriceMode(page);
  await loadPriceMode(page);
}

// Signs out from the user sheet, past "Sign out anyway" while the register is open; ends on the Sign in screen.
async function signOut(page: Page) {
  await page.getByTestId('user-menu').click();
  await page.getByTestId('cashier-sheet-sign-out').click();
  const confirm = page.getByTestId('switch-confirm-confirm');
  await expect(confirm.or(page.getByLabel('Email', { exact: true }))).toBeVisible();
  if (await confirm.isVisible()) await confirm.click();
  await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
}

async function keypad(page: Page, amount: string) {
  const keys = page.getByTestId('tender-keypad');
  await keys.getByRole('button', { name: 'Clear', exact: true }).click();
  for (const digit of amount.replace(/\D/g, '')) await keys.getByRole('button', { name: digit, exact: true }).click();
}

// The count is blind (no expected figure on the count screen), so the cash in the drawer is read off the user sheet
// first; its register row opens the panel, whose Close register opens the count.
async function startClose(page: Page) {
  if ((page.viewportSize()?.width ?? 1280) < 600) await page.getByTestId('user-menu').click();
  else await page.getByRole('button', { name: 'Open register panel', exact: true }).click();
  const drawer = await page.getByTestId('cashier-sheet-drawer').textContent();
  const cash = drawer?.match(/([\d.,]+)\D*$/)?.[1];
  if (!cash) throw new Error(`no cash in the drawer on the user sheet: ${drawer}`);
  await page.getByTestId('cashier-sheet-drawer').click();
  await page.getByTestId('register-panel').getByTestId('register-panel-close').click();
  return cash.replace(/,/g, '');
}

// Counts exactly the drawer's cash and closes (a count already open goes back to selling first); `done` leaves the closure.
export async function finishClose(page: Page, done = true) {
  const count = page.getByTestId('register-count');
  if (await count.isVisible()) {
    await page.getByRole('button', { name: 'Back to selling', exact: true }).click();
    await expect(count).toHaveCount(0);
  }
  const cash = await startClose(page);
  await expect(count).toBeVisible();
  await count.getByTestId('count-amount').fill(cash);
  await count.getByTestId('count-close').click();
  await expect(page.getByTestId('closure-sheet')).toBeVisible();
  if (done) {
    await page.getByTestId('closure-done').click();
    await expect(page.getByTestId('closure-sheet')).toHaveCount(0);
  }
}

const closeRegister = finishClose;

// Find printers asks the shop's network: nothing there leaves the page, and at most one address answers.
const onShopNetwork = (url: URL) => /^(192\.168|10\.0|172\.16)\./.test(url.hostname) || url.hostname.endsWith('.local');
const printerSearch = (page: Page, epson: string | null) => page.route(onShopNetwork, (route) => {
  const url = new URL(route.request().url());
  return url.hostname === epson && url.port === '8008'
    ? route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*' }, body: '' }) : route.abort();
});
const clearPrinterSearch = (page: Page) => page.unroute(onShopNetwork);

async function settings(page: Page, size: Size, id: string) {
  await openArea(page, 'Settings');
  if (phone(size)) {
    await page.getByTestId(`settings-list-${id}`).click();
    await expect(page.getByTestId('settings-back')).toBeVisible();
  } else {
    await page.getByTestId(`settings-nav-${id}`).click();
    await expect(page.getByTestId('settings-section-title')).toBeVisible();
  }
}

async function healthArea(page: Page, size: Size, id: string) {
  if (phone(size)) await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.getByRole('navigation', { name: 'Main' }).getByTestId('nav-item-health').click();
  if (phone(size)) {
    await page.getByTestId(`health-list-${id}`).click();
    await expect(page.getByTestId('health-back')).toBeVisible();
  } else {
    await page.getByTestId(`health-nav-${id}`).click();
    await expect(page.getByTestId('health-section-title')).toBeVisible();
  }
}

// Playwright Chromium has no camera and Linux CI no BarcodeDetector: getUserMedia gets a blank canvas's stream (or
// NotAllowedError), kept on window.__cameraStream; the detector sees `code` while window.__cameraCode is set, as a code
// resting in view.
export function cameraStub({ code, denied, prompt }: { code: string; denied: boolean; prompt?: boolean }) {
  const query = navigator.permissions.query.bind(navigator.permissions);
  const state: PermissionState = prompt ? 'prompt' : denied ? 'denied' : 'granted';
  const status = Object.assign(new EventTarget(), { name: 'camera', state, onchange: null });
  navigator.permissions.query = (descriptor) => descriptor.name === 'camera' ? Promise.resolve(status) : query(descriptor);
  const w = window as unknown as { BarcodeDetector: unknown; __cameraCode?: boolean; __cameraStream?: MediaStream };
  navigator.mediaDevices.getUserMedia = async () => denied ? Promise.reject(new DOMException('denied', 'NotAllowedError'))
    : (w.__cameraStream = Object.assign(document.createElement('canvas'), { width: 640, height: 360 }).captureStream());
  w.BarcodeDetector = class { async detect() { return w.__cameraCode ? [{ rawValue: code, format: 'ean_13' }] : []; } };
}

// Stubs the camera before Settings draws the switch, so the host browser's BarcodeDetector never matters, and turns Use
// camera on by clicking only if a stored choice turned it off. It's on by default, as in v2, so nothing needs restoring.
async function cameraOn(page: Page, size: Size) {
  const stub = await page.addInitScript(cameraStub, { code: '', denied: false });
  try { await page.reload(); } finally { await stub.dispose(); }
  await settings(page, size, 'scanner');
  const camera = page.getByRole('switch', { name: 'Use camera to scan barcodes' });
  if (await camera.getAttribute('aria-checked') === 'false') await camera.click();
  await expect(camera).toHaveAttribute('aria-checked', 'true');
}

async function admin(method: string, route: string, body?: object) {
  const response = await fetch(`${backend}${route}`, { method, body: body && JSON.stringify(body),
    headers: { Authorization: `Bearer ${await adminToken()}`, ...(body && { 'Content-Type': 'application/json' }) } });
  expect(response.ok, await response.clone().text()).toBeTruthy();
  return response.json();
}

// A price list moves no updated_at, so the till sees it at its 30-minute price
// check; a metadata touch on the product brings it into the cached catalogue at the next sync, and a second one (an empty
// value) takes it back out on the next row's reload, once the list is gone.
async function saleOn(sku: string): Promise<() => Promise<void>> {
  const [variant] = (await admin('GET', `/admin/product-variants?limit=1&sku[]=${sku}&fields=id,product_id`)).variants;
  const touch = (value: string) => admin('POST', `/admin/products/${variant.product_id}`, { metadata: { capture_sale: value } });
  const { price_list } = await admin('POST', '/admin/price-lists', { title: 'Capture sale', description: `Capture sale on ${sku}`,
    type: 'sale', status: 'active', prices: [{ variant_id: variant.id, currency_code: 'eur', amount: 3 }] });
  await touch('1');
  return async () => {
    await admin('DELETE', `/admin/price-lists/${price_list.id}`);
    await touch('');
  };
}

// Row 02a.3's pictures, one plain shape each on a light ground, served by Playwright (nothing leaves localhost). A
// thumbnail moves updated_at, so the sync brings them in; taking them off takes them out on the next row's reload.
const SHAPES: Record<string, string> = {
  'E2E-2': '<circle cx="40" cy="40" r="24" fill="#e8892b"/>',
  'E2E-3': '<polygon points="40,14 66,62 14,62" fill="#2f8f6b"/>',
  'E2E-5': '<rect x="18" y="18" width="44" height="44" rx="6" fill="#4c5fd5"/>',
};
async function picturesOn(page: Page): Promise<() => Promise<void>> {
  await page.route('https://images.e2e.test/**', route => route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80">'
    + `<rect width="80" height="80" fill="#eef2f7"/>${SHAPES[route.request().url().split('/').pop()!.replace('.svg', '')]}</svg>` }));
  const query = Object.keys(SHAPES).map(sku => `sku[]=${sku}`).join('&');
  const { variants } = await admin('GET', `/admin/product-variants?${query}&fields=sku,product_id`);
  const set = (sku: string, thumbnail: string | null) => admin('POST', `/admin/products/${variants.find((v: { sku: string }) => v.sku === sku).product_id}`, { thumbnail });
  for (const sku of Object.keys(SHAPES)) await set(sku, `https://images.e2e.test/${sku}.svg`);
  return async () => { for (const sku of Object.keys(SHAPES)) await set(sku, null); };
}

// The e2e store's only payment provider is Manual payment, with no terminal provider, so row 15d adds a Stripe terminal
// row to the plugin's real answer; the section keeps it on screen for the shot after the route is gone.
async function stripeReader(page: Page): Promise<() => Promise<void>> {
  const providers = (url: URL) => url.pathname.endsWith('/tally/v1/payment-providers');
  await page.route(providers, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({ response, json: { ...body, providers: [...body.providers,
      { id: 'pp_stripe_stripe', name: 'Stripe', tillCanTake: false, terminal: true }] } });
  });
  return () => page.unroute(providers);
}

// Undoes 14b.hand.2's demo switch: the session's own email, and the cashier sign-ins and names as they were.
async function undoHandOpenCarts(page: Page) {
  await page.evaluate(() => {
    const email = localStorage.getItem('capture.session-email');
    if (email === null) return;
    const session = JSON.parse(localStorage.getItem('medusapos.session')!);
    for (const [key, saved] of [[`medusapos.cashier-signins.${session.baseUrl}`, 'capture.signins'],
      [`medusapos.cashiers.${session.baseUrl}`, 'capture.names']]) {
      const value = JSON.parse(localStorage.getItem(saved) ?? 'null') as string | null;
      if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value);
      localStorage.removeItem(saved);
    }
    localStorage.setItem('medusapos.session', JSON.stringify({ ...session, email }));
    localStorage.removeItem('capture.session-email');
  });
}

// Row 15d.1: /info advertises the terminal (contract 22) and the store has two readers, so Settings lists them.
// The till reads /info once at load, so the stubs only count after a reload.
async function storeReaders(page: Page, list: { id: string; label: string; status: string; default: boolean }[] | null = [
  { id: 'tmr_front', label: 'Front counter', status: 'online', default: true },
  { id: 'tmr_back', label: 'Back counter', status: 'online', default: false },
  { id: 'tmr_patio', label: 'Patio', status: 'offline', default: false }]): Promise<() => Promise<void>> {
  const info = (url: URL) => url.pathname.endsWith('/tally/v1/info');
  const terminal = (url: URL) => url.pathname.includes('/tally/v1/terminal/');
  await page.route(info, async (route) => {
    // The reload below can cancel a first-load /info read still in flight; that request is gone, and the reload's own read is stubbed.
    try {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), pluginContract: 22, terminal: { provider: 'stripe', currency: ['eur'] } } });
    } catch (error) {
      if (!String(error).includes('already handled') && !String(error).includes('Target page, context or browser has been closed')) throw error;
    }
  });
  await page.route(terminal, (route) => route.fulfill(new URL(route.request().url()).pathname.endsWith('/readers')
    ? !list ? { status: 500 } : { json: { readers: list, defaultReader: list[0]?.id ?? null, lockToDefault: false } }
    : { json: { ok: false, code: 'reader_offline' } }));
  await page.reload();
  return async () => { await page.unroute(info); await page.unroute(terminal); };
}

async function customer(email: string) {
  return createAdminCustomer(await adminToken(), email, 'Ada', 'Lovelace');
}

// Rows share this page's storage and the shot is taken after reach returns, so the next load (the next row's reset)
// puts back the config's seeded product settings once: the stored chips choice (D3), so later rows keep the chips start.
async function restoreProductSettings(page: Page, flag: string) {
  await page.addInitScript(([flag, seed]) => {
    if (sessionStorage.getItem(flag)) return; sessionStorage.setItem(flag, '1');
    localStorage.setItem(seed.name, seed.value);
  }, [flag, chipsSeed] as const);
}

// Picks Browse by: Categories in the sheet; the next load restores the seeded settings.
async function browseByCategories(page: Page, id: string) {
  await page.getByTestId('product-settings-button').click();
  await page.getByTestId('product-settings-browse-tiles').click();
  await expect(page.getByTestId('product-settings-browse-tiles')).toHaveAttribute('aria-selected', 'true');
  await restoreProductSettings(page, `capture-${id}-browse-restored`);
}

const skip = (id: string, title: string, reason: string): CaptureRow => ({ id, title, state: '—', skip: reason, reach: nothing });

async function jsonTreeRoot(page: Page, prefix: string, openBranch?: string) {
  const root = `${prefix}-json-toggle-root`;
  await expect(page.getByTestId(root)).toBeVisible();
  if (openBranch) {
    await page.getByTestId(`${root}.${openBranch}`).click();
    await expect(page.getByTestId(`${root}.${openBranch}.0`)).toBeVisible();
  }
}

async function cartJson(page: Page, size: Size, branch?: string) {
  await addE2E1(page);
  await cart(page, size);
  await page.getByTestId('cart-foot-more').click();
  await page.getByTestId('cart-foot-menu').getByRole('menuitem', { name: 'Order details', exact: true }).click();
  await page.getByTestId('cart-note-field').fill('Gift wrap, please');
  await page.getByTestId('cart-order-tab-json').click();
  await jsonTreeRoot(page, 'cart-order', branch);
}

async function tillJson(page: Page, size: Size, branch?: string) {
  await sell(page, size, 'E2E-2');
  await openArea(page, 'Orders');
  await page.getByRole('button', { name: /^Open order / }).first().click();
  await page.getByTestId('order-detail-sheet').getByTestId('order-detail-tab-json').click();
  await jsonTreeRoot(page, 'order-detail', branch);
}

// A wide table on a mouse opens an order only from its chevron (v2 orders/cells/actions.tsx); elsewhere the row is the button.
async function openOrderRow(page: Page, id: string) {
  const row = page.getByTestId('orders-table').getByTestId(`orders-row-${id}`);
  const chevron = row.getByTestId(`orders-row-${id}-open`);
  await row.waitFor();
  await (await chevron.count() ? chevron : row).click();
}

async function storeJson(page: Page, branch?: string) {
  const order = await createStoreOnlyOrder(await adminToken(), 'E2E-3', `web-${crypto.randomUUID()}@example.com`);
  await openArea(page, 'Orders');
  await openOrderRow(page, order.id);
  await page.getByTestId('store-order-detail-sheet').getByTestId('store-order-tab-json').click();
  await jsonTreeRoot(page, 'store-order', branch);
}

const setupReportPrinter = (page: Page) => page.getByTestId('settings-printers').getByTestId(/^settings-printer-/)
  .filter({ hasText: 'Kitchen' }).filter({ hasText: '192.168.1.61:9100 · Epson' });

async function addSetupReportPrinter(page: Page) {
  await page.getByTestId('settings-add-printer').click();
  const form = page.getByTestId('printer-form');
  await form.getByTestId('printer-form-name').fill('Kitchen');
  await form.getByTestId('printer-form-vendor-epson').click();
  await form.getByTestId('printer-form-address').fill('192.168.1.61');
  await form.getByRole('button', { name: 'Save' }).click();
  await page.getByTestId('printer-saved-done').click();
  await expect(page.getByTestId('printer-dialog')).toBeHidden();
  await expect(setupReportPrinter(page)).toBeVisible();
  return (await setupReportPrinter(page).getAttribute('data-testid'))!;
}

async function deleteSetupReportPrinter(page: Page) {
  const rowId = (await setupReportPrinter(page).getAttribute('data-testid'))!;
  await page.getByTestId(`${rowId}-menu`).click();
  await page.getByTestId(`${rowId}-delete`).click();
  await page.getByTestId('printer-delete-confirm').click();
  await expect(setupReportPrinter(page)).toHaveCount(0);
}

/** Makes a €1.00 coupon in Medusa, signs in again so the till knows about coupons, and applies it to a sale of one E2E-1. */
async function saleWithCoupon(page: Page, size: Size): Promise<string> {
  const code = `E2E-SAVE-${Date.now()}`;
  const response = await fetch(`${backend}/admin/promotions`, { method: 'POST',
    headers: { Authorization: `Bearer ${await adminToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, type: 'standard', status: 'active', is_automatic: false, is_tax_inclusive: false,
      application_method: { type: 'fixed', target_type: 'items', allocation: 'across', value: 1, currency_code: 'eur' } }) });
  if (!response.ok) throw new Error(`promotion: ${response.status}`);
  // The stored session keeps no coupons capability, so after a reload the till offers no Coupon tab until a sign-in.
  await signOut(page);
  await signIn(page, 'Europe', false);
  await add(page, 'E2E-1', 'E2E-1');
  await cart(page, size);
  await page.getByTestId('cart-add-menu').click();
  await page.getByRole('menuitem', { name: 'Add Discount' }).click();
  await page.getByTestId('add-discount-kind-coupon').click();
  await page.getByTestId('add-coupon-combobox').click();
  await page.getByTestId('add-coupon-search-input').fill(code);
  await page.getByTestId('add-coupon-combobox').click();
  await page.getByTestId('add-coupon-submit').click();
  await expect(page.getByTestId('cart-add-discount-sheet')).toHaveCount(0);
  await expect(page.getByTestId(`coupon-row-${code.toLowerCase()}`)).toBeVisible();
  return code.toLowerCase();
}

export const rows: CaptureRow[] = [
  { id: '01', title: 'POS main, empty cart', state: 'Empty Sale', reach: async (page) => {
    await expect(tiles(page).first()).toBeVisible();
  } },
  { id: '01.2', title: 'Browse by categories', state: 'Empty Sale opening on category tiles (Browse by: Categories)', reach: async (page) => {
    await browseByCategories(page, '01.2');
    await page.getByTestId('product-settings-close').click();
    await expect(page.getByTestId('category-tile-all')).toBeVisible();
    // The app's status line carries TallyUI's category tally (19b B3), so TU draws no category-browse-footer of its own.
    await expect(page.getByTestId('catalogue-status-row')).toHaveText(/^\d+ categor(y|ies) · /);
  } },
  // The e2e catalogue has no shirt; "product 4" filters the grid to one tile.
  { id: '02a', title: 'Product tiles, search', state: 'Search box holding "product 4", grid filtered', reach: async (page) => {
    await search(page).fill('product 4');
    await expect(tiles(page)).toHaveCount(1);
  } },
  // The seed tags products 1 and 3 Organic and puts product 2 in the Featured collection; a sale list makes On Sale show.
  { id: '02a.2', title: 'Filter pills', state: 'In Stock, On Sale, Tag and Collection pills; Tag → Organic leaves products 1 and 3', reach: async (page) => {
    const undo = await saleOn('E2E-3');
    try {
      await page.getByTestId('catalogue-sync').click();
      await expect(page.getByTestId('filter-chip-onSale')).toBeVisible();
      await page.getByTestId('filter-chip-group-tag').click();
      await page.getByTestId('filter-chip-group-tag-menu').getByText('Organic', { exact: true }).click();
      await expect(page.getByTestId('filter-chip-group-tag')).toHaveText('Organic');
      for (const chip of ['inStock', 'onSale', 'group-tag', 'group-collection']) await expect(page.getByTestId(`filter-chip-${chip}`)).toBeVisible();
      await expect(tiles(page)).toHaveCount(2);
    } finally {
      // The cached catalogue keeps the sale for the shot; the next load (the next row's reset) drops the pick once.
      await undo();
      await page.addInitScript(() => {
        if (sessionStorage.getItem('capture-02a.2-dropped')) return;
        sessionStorage.setItem('capture-02a.2-dropped', '1');
        for (const key of Object.keys(localStorage)) if (key.startsWith('medusapos.sale-filters.')) localStorage.removeItem(key);
      });
    }
  } },
  // Products 2, 3 and 5 get a picture and 1 and 4 none, so both kinds of tile show; the cached catalogue keeps them for the shot.
  { id: '02a.3', title: 'Tile images', state: 'Medusa thumbnails on products 2, 3 and 5; products 1 and 4 have none', only: ['desktop', 'phone'], reach: async (page) => {
    const undo = await picturesOn(page);
    try {
      await page.getByTestId('catalogue-sync').click();
      for (const n of [2, 3, 5]) await expect.poll(() => page.getByTestId(`product-tile-E2E product ${n}`).locator('img')
        .evaluate((img: HTMLImageElement) => img.complete ? img.naturalWidth : 0).catch(() => 0)).toBeGreaterThan(0);
      for (const n of [1, 4]) await expect(page.getByTestId(`product-tile-E2E product ${n}`).locator('img')).toHaveCount(0);
    } finally {
      await undo();
    }
  } },
  { id: '02a.4', title: 'Save as button', state: 'The Save as button sheet over On Sale + Drinks, named "Sale drinks"', reach: async (page) => {
    const undo = await saleOn('E2E-2');
    try {
      await page.getByTestId('catalogue-sync').click();
      await page.getByTestId('filter-chip-onSale').click();
      await page.getByRole('radiogroup', { name: 'Categories' }).getByRole('radio', { name: 'Drinks', exact: true }).click();
      await page.getByTestId('save-as-button').click();
      await page.getByTestId('save-as-name').fill('Sale drinks');
      await expect(page.getByTestId('save-as-matches')).toHaveText('1 product match on this device');
    } finally {
      await undo();
      await page.addInitScript(() => {
        if (sessionStorage.getItem('capture-02a.4-dropped')) return;
        sessionStorage.setItem('capture-02a.4-dropped', '1');
        for (const key of Object.keys(localStorage)) {
          if (['medusapos.sale-filters.', 'medusapos.saved-filter-buttons.', 'medusapos.catalogue.'].some((prefix) => key.startsWith(prefix))) localStorage.removeItem(key);
        }
      });
    }
  } },
  { id: '02a.8', title: 'Save as button, no name yet', state: 'Save as button just opened over On Sale + Drinks: the name field focused, its placeholder on the chip, an icon per condition', reach: async (page) => {
    const undo = await saleOn('E2E-2');
    try {
      await page.getByTestId('catalogue-sync').click();
      await page.getByTestId('filter-chip-onSale').click();
      await page.getByRole('radiogroup', { name: 'Categories' }).getByRole('radio', { name: 'Drinks', exact: true }).click();
      await page.getByTestId('save-as-button').click();
      await expect(page.getByTestId('save-as-name')).toBeFocused();
      await expect(page.getByTestId('save-as-preview')).toHaveText('e.g. Sale wines');
    } finally {
      await undo();
      await page.addInitScript(() => {
        if (sessionStorage.getItem('capture-02a.8-dropped')) return;
        sessionStorage.setItem('capture-02a.8-dropped', '1');
        for (const key of Object.keys(localStorage)) {
          if (['medusapos.sale-filters.', 'medusapos.saved-filter-buttons.', 'medusapos.catalogue.'].some((prefix) => key.startsWith(prefix))) localStorage.removeItem(key);
        }
      });
    }
  } },
  { id: '02a.5', title: 'Saved filter button', state: 'Phone filter bar with the saved "Sale drinks" button lit after the pills', only: ['phone'], reach: async (page) => {
    const undo = await saleOn('E2E-2');
    try {
      await page.getByTestId('catalogue-sync').click();
      await page.getByTestId('filter-chip-onSale').click();
      await page.getByRole('radiogroup', { name: 'Categories' }).getByRole('radio', { name: 'Drinks', exact: true }).click();
      await page.getByTestId('save-as-button').click();
      await page.getByTestId('save-as-name').fill('Sale drinks');
      await page.getByTestId('save-as-add').click();
      const saved = page.getByTestId('saved-filter-0');
      await expect(saved).toBeVisible();
      await expect(saved).toHaveAttribute('aria-pressed', 'true');
      await saved.scrollIntoViewIfNeeded();
    } finally {
      await undo();
      await page.addInitScript(() => {
        if (sessionStorage.getItem('capture-02a.5-dropped')) return;
        sessionStorage.setItem('capture-02a.5-dropped', '1');
        for (const key of Object.keys(localStorage)) {
          if (['medusapos.sale-filters.', 'medusapos.saved-filter-buttons.', 'medusapos.catalogue.'].some((prefix) => key.startsWith(prefix))) localStorage.removeItem(key);
        }
      });
    }
  } },
  { id: '02a.6', title: 'Add quick filter, starters', state: 'Product settings › Filter bar › Add quick filter: the four starters and Start from scratch', reach: async (page) => {
    await page.getByTestId('product-settings-button').click();
    await page.getByTestId('product-settings-customise-filter-bar').click();
    await page.getByTestId('product-settings-add-quick-filter').click();
    await expect(page.getByTestId('quick-filter-starter-tag')).toBeVisible();
  } },
  { id: '02a.7', title: 'Add quick filter, editor', state: 'New quick filter "Just drinks": In category Drinks, the preview and the matches', reach: async (page) => {
    await rows.find(row => row.id === '02a.6')!.reach(page, 'tablet');
    await page.getByTestId('quick-filter-starter-category').click();
    await page.getByTestId('add-quick-filter-category').click();
    await page.getByRole('option', { name: 'Drinks', exact: true }).click();
    await page.getByTestId('add-quick-filter-name').fill('Just drinks');
    await expect(page.getByTestId('add-quick-filter-matches')).toHaveText('2 products match on this device');
  } },
  { id: '02a.9', title: 'Add quick filter, category list', state: 'New quick filter: the category list open with "dri" typed, Drinks the only one left', reach: async (page) => {
    await rows.find(row => row.id === '02a.6')!.reach(page, 'tablet');
    await page.getByTestId('quick-filter-starter-category').click();
    await page.getByTestId('add-quick-filter-category').click();
    await page.getByTestId('add-quick-filter-category-search').fill('dri');
    await expect(page.getByRole('option')).toHaveText(['Drinks']);
  } },
  { id: '02a.10', title: 'Add quick filter, matching the search', state: 'New quick filter "Product ones" that only holds a search, its preview tiles and Add', reach: async (page) => {
    await rows.find(row => row.id === '02a.6')!.reach(page, 'tablet');
    await page.getByTestId('quick-filter-start-scratch').click();
    await page.getByTestId('add-quick-filter-name').fill('Product ones');
    await page.getByTestId('add-quick-filter-search').fill('product 1');
    await expect(page.getByTestId('add-quick-filter-matches')).toHaveText('1 product match on this device');
    await expect(page.getByTestId('add-quick-filter-add')).toBeEnabled();
    await page.getByTestId('add-quick-filter-search').scrollIntoViewIfNeeded();
  } },
  { id: '02b', title: 'Product table', state: "Table view (a phone: v2's row view, j12-5; #1348)", reach: async (page, size) => {
    await page.getByTestId('view-toggle-table').click();
    if (phone(size)) {
      await expect(page.getByTestId(/^product-row-/).filter({ has: page.getByText('E2E product 1', { exact: true }) })).toBeVisible();
    } else {
      await expect(page.getByTestId('product-table-sort-name')).toBeVisible();
    }
  } },
  { id: '02b.2', title: 'Table columns, SKU on', state: 'SKU turned on in Product settings › Columns; the table view shows the SKU column after Product Name (#1045)', only: ['desktop', 'tablet'], reach: async (page) => {
    const sku = page.getByTestId('product-settings-column-sku');
    await page.getByTestId('product-settings-button').click();
    await sku.scrollIntoViewIfNeeded();
    await sku.click();
    await expect(sku).toHaveAttribute('aria-checked', 'true');
    await page.getByTestId('product-settings-close').click();
    await restoreProductSettings(page, 'capture-02b.2-restored');
    await page.getByTestId('view-toggle-table').click();
    await expect(page.getByTestId('product-table-sort-sku')).toHaveText('SKU');
  } },
  { id: '02c', title: 'Variable product', state: 'Variant chooser open on E2E product 4', reach: async (page) => {
    await page.getByText('E2E product 4', { exact: true }).click();
    await expect(page.locator('[data-testid^="variation-tile-"]').first()).toBeVisible();
  } },
  { id: '02d', title: 'Product display settings', state: 'Product display settings open, scrolled to Tile Fields', reach: async (page) => {
    await page.getByTestId('product-settings-button').click();
    await expect(page.getByTestId('product-settings-sheet')).toBeVisible();
    await page.getByTestId('product-settings-tile-field-stock').scrollIntoViewIfNeeded();
    await expect(page.getByText('Tile Fields', { exact: true })).toBeInViewport();
  } },
  { id: '02d.1', title: 'Browse by', state: 'Product settings open with Browse by: Categories selected', reach: async (page) => {
    await browseByCategories(page, '02d.1');
    await page.getByTestId('product-settings-browse-tiles').scrollIntoViewIfNeeded();
    await expect(page.getByText('Browse by', { exact: true })).toBeInViewport();
  } },
  { id: '02d.2', title: 'Tile Size slider and Sort By select', state: 'Product settings open with Tile Size 4 and Browse by: Categories', only: ['desktop', 'tablet'], reach: async (page) => {
    await browseByCategories(page, '02d.2');
    const slider = page.getByTestId('product-settings-tile-size');
    const thumb = slider.getByRole('slider');
    await thumb.focus();
    for (let press = 0; press < 3; press++) await thumb.press('ArrowRight');
    await expect(thumb).toHaveAttribute('aria-valuenow', '4');
    await slider.scrollIntoViewIfNeeded();
    await page.addInitScript(() => {
      if (sessionStorage.getItem('capture-02d.2-columns-restored')) return;
      sessionStorage.setItem('capture-02d.2-columns-restored', '1');
      for (const key of Object.keys(localStorage)) if (key.startsWith('medusapos.catalogue.')) localStorage.removeItem(key);
    });
  } },
  { id: '02d.4', title: 'Tile fields', state: 'Price off and SKU on in Product settings; grid tiles show name, SKU and stock', reach: async (page) => {
    const field = (name: string) => page.getByTestId(`product-settings-tile-field-${name}`);
    await restoreProductSettings(page, 'capture-02d.4-restored');
    await page.getByTestId('product-settings-button').click();
    for (const [name, on] of [['price', 'false'], ['sku', 'true']] as const) {
      await field(name).click();
      await expect(field(name)).toHaveAttribute('aria-checked', on);
    }
    await page.getByTestId('product-settings-close').click();
    await expect(tiles(page).first()).toContainText('SKU E2E-1');
    await expect(tiles(page).first()).not.toContainText('€');
  } },
  { id: '02d.5', title: 'Columns', state: "Product settings scrolled to v2's Columns: Stock, SKU, Barcode and Categories under Product Name, then SKU, Barcode, Type and Stock (every size since #1348; #1045)", reach: async (page) => {
    await page.getByTestId('product-settings-button').click();
    await expect(page.getByTestId('product-settings-sheet')).toBeVisible();
    await page.getByTestId('product-settings-column-stock').scrollIntoViewIfNeeded();
    const columns = page.getByTestId('product-settings-columns');
    await expect(columns.getByText('Columns', { exact: true })).toBeInViewport();
    await expect(page.getByTestId('product-settings-column-stock')).toBeInViewport();
  } },
  { id: '02d.6', title: 'Filter bar order', state: 'Collection dragged to the top of the Filter bar rows, E2E-3 on sale; the bar reads Collection, In Stock, On Sale, Tag', only: ['desktop', 'tablet'], reach: async (page) => {
    const undo = await saleOn('E2E-3');
    try {
      await page.getByTestId('catalogue-sync').click();
      await expect(page.getByTestId('filter-chip-onSale')).toBeVisible();
      await page.getByTestId('product-settings-button').click();
      await page.getByTestId('product-settings-customise-filter-bar').click();
      const collection = page.getByTestId('product-settings-filter-bar-drag-collection');
      await collection.scrollIntoViewIfNeeded();
      const from = await collection.boundingBox();
      const to = await page.getByTestId('product-settings-filter-bar-drag-inStock').boundingBox();
      if (!from || !to) throw new Error('drag handles not laid out');
      await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
      await page.mouse.down();
      await page.mouse.move(to.x + to.width / 2, to.y + to.height / 4, { steps: 10 });
      await page.mouse.up();
      await expect(page.getByTestId(/^product-settings-filter-bar-drag-/).first()).toHaveAttribute('data-testid', 'product-settings-filter-bar-drag-collection');
      await page.getByTestId('filter-bar-close').click();
      const lefts: number[] = [];
      for (const chip of ['group-collection', 'inStock', 'onSale', 'group-tag']) lefts.push((await page.getByTestId(`filter-chip-${chip}`).boundingBox())!.x);
      expect(lefts).toEqual([...lefts].sort((a, b) => a - b));
    } finally {
      // The cached catalogue keeps the sale for the shot; the next load drops the order once.
      await undo();
      await page.addInitScript((key) => {
        if (sessionStorage.getItem('capture-02d.6-restored')) return;
        localStorage.removeItem(key); sessionStorage.setItem('capture-02d.6-restored', '1');
      }, `medusapos.filter-bar-order.${backend.replace(/\/+$/, '')}`);
    }
  } },
  { id: '02e', title: 'Category filter', state: 'Drinks chip selected', reach: async (page) => {
    await page.getByRole('radiogroup', { name: 'Categories' }).getByRole('radio', { name: 'Drinks', exact: true }).click();
    await expect(tiles(page)).toHaveCount(2);
  } },
  { id: '02f', title: 'Barcode scan on the sale', state: 'Scan toast after a wedge scan of E2E-2', reach: async (page) => {
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await wedgeScan(page, 'E2E-2', { enter: true });
    await expect(page.getByTestId('scan-toast')).toContainText('Added to cart');
  } },
  { id: '02f.5', title: 'Sale search, code miss', state: 'Barcode not found toast after Enter on an unknown code typed in the sale search; the code stays in the box', only: ['tablet'], reach: async (page) => {
    await search(page).fill('4006381333931');
    await search(page).press('Enter');
    await expect(page.getByTestId('scan-toast')).toContainText('Barcode not found');
    await expect(search(page)).toHaveValue('4006381333931');
  } },
  { id: '02f.6', title: 'Scan below the minimum length', state: 'Warning toast after a wedge scan of 12 with a minimum of 3', only: ['tablet'], reach: async (page) => {
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await wedgeScan(page, '12', { enter: true });
    await expect(page.getByTestId('scan-toast')).toContainText('Barcode must be at least 3 characters long');
  } },
  { id: '02.20', title: 'Camera scanner open', state: 'The Sale with the camera scanner open (stubbed camera)', only: ['desktop'], reach: async (page, size) => {
    await cameraOn(page, size);
    await openArea(page, 'POS'); await page.getByTestId('camera-scan-button').click();
    await expect(page.getByTestId('camera-scanner-panel')).toBeVisible();
  } },
  { id: '02.20.2', title: 'Camera scanner, first use', state: 'The camera scanner before the browser was asked: the explanation and Allow camera (v2 bs-3-allow-camera)', only: ['desktop', 'phone'], reach: async (page) => {
    const stub = await page.addInitScript(cameraStub, { code: '', denied: false, prompt: true });
    try { await page.reload(); } finally { await stub.dispose(); }
    await openArea(page, 'POS'); await page.getByTestId('camera-scan-button').click();
    await expect(page.getByTestId('camera-permission-request')).toBeVisible();
  } },
  { id: '03a', title: 'Cart with items', state: 'Three lines in the cart', reach: async (page, size) => {
    await add(page, 'E2E-1', 'E2E-2', 'E2E-3');
    await cart(page, size);
  } },
  { id: '03b', title: 'Line qty / price edit', state: 'Quantity keypad open on a line', reach: async (page, size) => {
    await addE2E1(page);
    await cart(page, size);
    await page.getByTestId('quantity-popover-trigger').first().click();
    await expect(page.getByTestId('quantity-popover')).toBeVisible();
  } },
  { id: '03c', title: 'Line discount', state: 'Price keypad with quick-discount keys (a phone: the quantity popover, it has no price column)', reach: async (page, size) => {
    await addE2E1(page);
    await cart(page, size);
    const price = page.getByTestId('price-popover-trigger').first();
    await (await price.isVisible() ? price : page.getByTestId('quantity-popover-trigger').first()).click();
    await expect(page.getByTestId('price-popover-action-discount').first().or(page.getByTestId('quantity-popover'))).toBeVisible();
  } },
  // v2's swipe on a line (TU CartLineStrip): a tap on the line's Total slides it off Edit and Remove (e2e/cart-line-strip.spec.ts).
  { id: '03d', title: 'Line strip', state: 'Edit and Remove revealed on a line', reach: async (page, size) => {
    await addE2E1(page);
    await cart(page, size);
    await page.getByTestId('cart-line-total').first().click();
    await expect(page.getByTestId('cart-line-strip').first()).not.toHaveAttribute('aria-hidden', 'true');
  } },
  // v2's in-cart count (TU InCartBadge from the sale's lines, e2e/sale-in-cart-count.spec.ts); a phone stays on its Products tab.
  { id: '03.22', title: 'Phone products, search count', state: 'Phone Products searched for E2E-4: the footer reads the number of products found and nothing else', only: ['phone'], reach: async (page) => {
    await search(page).fill('E2E-4');
    await expect(page.getByTestId('catalogue-status-row')).toHaveText(/^\d+ products?$/);
  } },
  { id: '03.21', title: 'In-cart count', state: 'E2E product 1 twice and a variant of E2E product 4 in the cart; their tiles show 2 and 1', reach: async (page) => {
    await add(page, 'E2E-1', 'E2E-1');
    await page.getByText('E2E product 4', { exact: true }).click();
    await page.locator('[data-testid^="variation-tile-"]:not([data-testid^="variation-tile-"] *)')
      .filter({ has: page.locator('[data-testid$="-chips"]').getByText('B', { exact: true }) }).click();
    await page.getByTestId('variations-parent-tile').click();
    for (const [n, count] of [[1, 2], [4, 1]]) {
      await expect(page.getByTestId(`product-tile-E2E product ${n}`).getByLabel(`${count} in cart`, { exact: true })).toBeVisible();
    }
  } },
  { id: '04a', title: 'Customer picker', state: 'Customer picker searching for Ada Lovelace', reach: async (page, size) => {
    const email = `ada-${crypto.randomUUID()}@example.com`;
    await customer(email);
    await cart(page, size);
    await page.getByRole('button', { name: 'Customer: Guest', exact: true }).click();
    await page.getByTestId('customer-dropdown-search').fill(email);
    await expect(page.getByLabel(`Ada Lovelace, ${email}`, { exact: true })).toBeVisible();
  } },
  // AUDIT 9: v2 greys the pin until billing has a street, city or postcode (pos/cart/customer.tsx:53).
  ...(['country only', 'with a street and city'] as const).map((state, index): CaptureRow => ({
    id: `04a.${index + 5}`, title: `Address pin, ${state}`, state: `Cart customer whose billing address has ${index ? 'a street and city: the pin is dark' : 'a country only: the pin is grey'}`,
    reach: async (page, size) => {
      const email = `ada-${crypto.randomUUID()}@example.com`;
      await admin('POST', `/admin/customers/${await customer(email)}/addresses`, { country_code: 'dk', is_default_billing: true,
        ...(index ? { address_1: '1 Market St', city: 'Copenhagen' } : {}) });
      await cart(page, size);
      await page.getByRole('button', { name: 'Customer: Guest', exact: true }).click();
      await page.getByTestId('customer-dropdown-search').fill(email);
      await page.getByLabel(`Ada Lovelace, ${email}`, { exact: true }).click();
      await expect(page.getByTestId('customer-dropdown-address').locator('svg').locator('..')).toHaveClass(index ? /text-foreground/ : /text-muted-foreground/);
    } })),
  // AUDIT 9: v2's chip prefers the billing name to the account name (pos/cart/customer.tsx).
  { id: '04a.7', title: 'Cart chip, billing name', state: "Cart customer Ada Lovelace whose billing address names Grace Hopper: the chip shows 'Grace Hopper' and GH", reach: async (page, size) => {
    const email = `ada-${crypto.randomUUID()}@example.com`;
    await admin('POST', `/admin/customers/${await customer(email)}/addresses`, { first_name: 'Grace', last_name: 'Hopper',
      address_1: '1 Market St', city: 'Copenhagen', country_code: 'dk', is_default_billing: true });
    await cart(page, size);
    await page.getByRole('button', { name: 'Customer: Guest', exact: true }).click();
    await page.getByTestId('customer-dropdown-search').fill(email);
    await page.getByLabel(new RegExp(`, ${email}$`)).click();
    await expect(page.getByRole('button', { name: 'Customer: Grace Hopper', exact: true })).toBeVisible();
  } },
  { id: '04b', title: 'New customer', state: 'New-customer form', reach: async (page, size) => {
    await cart(page, size);
    await page.getByTestId('cart-add-menu').click();
    await page.getByTestId('cart-add-new-customer').click();
    await expect(page.getByPlaceholder('First name')).toBeVisible();
  } },
  { id: '04c', title: 'Order note', state: '⋮ Order details sheet with its Form | JSON tabs (#511)', reach: async (page, size) => {
    await addE2E1(page);
    await cart(page, size);
    await page.getByTestId('cart-foot-more').click();
    await page.getByTestId('cart-foot-menu').getByRole('menuitem', { name: 'Order details', exact: true }).click();
    await expect(page.getByTestId('cart-order-tab-json')).toBeVisible();
    await page.getByTestId('cart-note-field').fill('Gift wrap, please');
  } },
  { id: '04c.3', title: 'Order details JSON', state: 'Cart Order details sheet, JSON tab as the tree, root open (v2 ref-7 / oa-4)', only: ['tablet', 'phone'], reach: cartJson },
  { id: '04c.3.1', title: 'Order details JSON, one node open', state: 'Cart JSON tree with lineItems opened (v2 ref-9)', only: ['tablet'], reach: (page, size) => cartJson(page, size, 'lineItems') },
  { id: '04c.4', title: 'Order details custom fields', state: 'Custom fields section with one field (order.create 12)', reach: async (page, size) => {
    await addE2E1(page);
    await cart(page, size);
    await page.getByTestId('cart-foot-more').click();
    await page.getByTestId('cart-foot-menu').getByRole('menuitem', { name: 'Order details', exact: true }).click();
    await page.getByTestId('order-custom-field-add').click();
    await page.getByTestId('order-custom-field-new-key').fill('table_number');
    await page.getByTestId('order-custom-field-new-value').fill('12');
    await page.getByTestId('order-custom-field-new-save').click();
    await expect(page.getByTestId('order-custom-field-value-0')).toHaveValue('12');
  } },
  { id: '05a', title: 'Cart add menu', state: 'Cart "+" menu open', reach: async (page, size) => {
    await addE2E1(page);
    await cart(page, size);
    await page.getByTestId('cart-add-menu').click();
    await expect(page.getByRole('menuitem', { name: 'Add Fee', exact: true })).toBeVisible();
  } },
  { id: '05a.1', title: 'Add Fee sheet', state: 'Add Fee sheet open from the cart "+" menu', reach: async (page, size) => {
    await addE2E1(page);
    await cart(page, size);
    await page.getByTestId('cart-add-menu').click();
    await expect(page.getByRole('menuitem', { name: 'Add Fee', exact: true })).toBeVisible();
    await page.getByRole('menuitem', { name: 'Add Fee', exact: true }).click();
    await expect(page.getByTestId('cart-add-dialog').getByRole('heading', { name: 'Add Fee', exact: true })).toBeVisible();
  } },
  { id: '05a.2', title: 'Add Shipping sheet', state: 'Add Shipping sheet open from the cart "+" menu', reach: async (page, size) => {
    await addE2E1(page);
    await cart(page, size);
    await page.getByTestId('cart-add-menu').click();
    await expect(page.getByRole('menuitem', { name: 'Add Shipping', exact: true })).toBeVisible();
    await page.getByRole('menuitem', { name: 'Add Shipping', exact: true }).click();
    await expect(page.getByTestId('cart-add-dialog').getByRole('heading', { name: 'Add Shipping', exact: true })).toBeVisible();
  } },
  { id: '05a.3', title: 'Add Discount sheet, cart on the left', state: 'Add Discount open from the cart "+" menu with the cart on the left: the sheet takes the right edge and leaves the cart in view (31a; v2 cart/buttons)', only: ['desktop', 'tablet'], reach: async (page) => {
    await page.getByTestId('cart-settings-button').click();
    await page.getByTestId('cart-settings-side-left').click();
    await page.getByTestId('cart-settings-close').click();
    await addE2E1(page);
    await page.getByTestId('cart-add-menu').click();
    await page.getByRole('menuitem', { name: 'Add Discount', exact: true }).click();
    const sheet = page.getByTestId('cart-add-discount-sheet');
    await expect(sheet).toBeVisible();
    const total = (await page.getByTestId('cart-checkout').boundingBox())!;
    await expect.poll(async () => (await sheet.boundingBox())!.x).toBeGreaterThanOrEqual(total.x + total.width);
  }, after: async (page) => {
    await page.keyboard.press('Escape');
    await page.getByTestId('cart-settings-button').click();
    await page.getByTestId('cart-settings-side-right').click();
    await page.getByTestId('cart-settings-close').click();
  } },
  { id: '05a.4', title: 'Add Discount, Coupon tab offline', state: 'Coupon tab with the network off: "New coupon" is grey, the pointer rests on it and shows the reason', keepPointer: true, reach: async (page, size) => {
    await addE2E1(page);
    await cart(page, size);
    await page.getByTestId('cart-add-menu').click();
    await page.getByRole('menuitem', { name: 'Add Discount', exact: true }).click();
    await page.getByTestId('add-discount-kind-coupon').click();
    const add = page.getByTestId('add-coupon-new');
    await expect(add).toBeEnabled();
    await page.waitForLoadState('networkidle');
    await page.context().setOffline(true);
    await expect(add).toBeDisabled();
    await add.hover({ force: true });
    await expect(page.getByText('Coupons are created when the store is reachable').filter({ visible: true }).first()).toBeVisible();
  } },
  { id: '05b', title: 'Fee / shipping line', state: 'A fee and a shipping line added', reach: async (page, size) => {
    await addE2E1(page);
    await cart(page, size);
    for (const [kind, name, amount] of [['Add Fee', 'Gift wrap', '2.00'], ['Add Shipping', 'Local delivery', '4.95']]) {
      await page.getByTestId('cart-add-menu').click();
      await page.getByRole('menuitem', { name: kind, exact: true }).click();
      const form = page.getByTestId('charge-form');
      const nameLabels: Record<string, string> = { 'Add Fee': 'Fee Name', 'Add Shipping': 'Shipping Method Title' };
      await form.getByLabel(nameLabels[kind], { exact: true }).fill(name);
      await form.getByLabel('Amount', { exact: true }).fill(amount);
      await form.getByRole('button', { name: 'Add to Cart', exact: true }).click();
      await expect(form).toHaveCount(0);
    }
  } },
  { id: '05c', title: 'Order discount', state: 'A 10% order discount applied', reach: async (page, size) => {
    await add(page, 'E2E-1', 'E2E-2');
    await cart(page, size);
    await discount(page, 'order', 'Percent', '10');
  } },
  { id: '05d', title: 'Cart settings', state: 'Cart settings open', reach: async (page, size) => {
    await cart(page, size);
    await page.getByTestId('cart-settings-button').click();
    await expect(page.getByTestId('cart-settings-sheet')).toBeVisible();
  } },
  { id: '05d.1', title: 'Cart settings columns', state: 'Columns section in Cart Settings', reach: async (page, size) => {
    await cart(page, size);
    await page.getByTestId('cart-settings-button').click();
    const grip = page.getByTestId('cart-settings-drag-total');
    await grip.scrollIntoViewIfNeeded();
    await expect(grip).toBeInViewport();
  } },
  { id: '05d.3', title: 'Cart settings, Price off', state: 'Columns section with Price turned off: its On Sale switch is gone, Qty and Name keep theirs', reach: async (page, size) => {
    await cart(page, size);
    await page.getByTestId('cart-settings-button').click();
    await page.getByTestId('cart-settings-column-price').click();
    await expect(page.getByTestId('cart-settings-column-price-onSale')).toHaveCount(0);
    await page.getByTestId('cart-settings-column-price').scrollIntoViewIfNeeded();
  }, after: async (page) => { await page.getByTestId('cart-settings-column-price').click(); } },
  { id: '05d.4', title: 'Cart settings, quick discount keypad', state: 'The second quick discount pressed: its field, with the keypad open at it and 12 pressed on it', reach: async (page, size) => {
    await cart(page, size);
    await page.getByTestId('cart-settings-button').click();
    const key = (n: number) => page.getByTestId(`cart-settings-discount-${n}`);
    const pad = page.getByTestId('cart-settings-discount-keypad');
    const press = async (...names: string[]) => { for (const name of names) await page.getByTestId(`cart-settings-discount-keypad-key-${name}`).click(); };
    const field = (n: number) => page.getByLabel(`Quick discount ${n}`, { exact: true });
    // Real clicks: the field keeps the focus, so blur does not save at the first digit.
    await key(1).click();
    await press('2', '0');
    await expect(field(1)).toHaveValue('20');
    await expect(field(1)).toBeFocused();
    // Escape drops the edit and closes the keypad alone.
    await page.keyboard.press('Escape');
    await expect(pad).toHaveCount(0);
    await expect(page.getByTestId('cart-settings-sheet')).toBeVisible();
    await expect(key(1)).toHaveText('−5%');
    // Done saves; so does a press elsewhere in the sheet.
    await key(1).click();
    await press('8', 'done');
    await expect(pad).toHaveCount(0);
    await expect(key(1)).toHaveText('−8%');
    await key(3).click();
    await press('3', '0');
    await page.getByTestId('cart-settings-discounts-help').click();
    await expect(pad).toHaveCount(0);
    await expect(key(3)).toHaveText('−30%');
    // Another key saves the open one and opens itself; a press on the field leaves the keypad open.
    await key(1).click();
    await press('6');
    await key(2).click();
    await expect(key(1)).toHaveText('−6%');
    await field(2).click();
    await press('1', '2');
    await expect(field(2)).toHaveValue('12');
    await expect(pad).toBeVisible();
  }, after: async (page) => {
    await page.keyboard.press('Escape');
    await page.getByTestId('cart-settings-restore').click();
    await expect(page.getByTestId('cart-settings-discount-1')).toHaveText('−5%');
  } },
  { id: '05a.5', title: 'Order details, draft receipt', state: 'Print pressed in Order details on an unpaid sale: the heading reads Receipt, with the amount still due under it (v2 receipt modal)', reach: async (page, size) => {
    await add(page, 'E2E-2');
    await cart(page, size);
    await page.getByTestId('cart-foot-more').click();
    await page.getByTestId('cart-foot-menu').getByRole('menuitem', { name: 'Order details', exact: true }).click();
    await page.getByTestId('cart-note-print').click();
    await expect(page.getByTestId('cart-receipt-not-paid')).toHaveText(/^Not paid · €\d+\.\d{2} due$/);
  } },
  { id: '05a.5.2', title: 'Order details, thermal draft receipt', state: "The open cart's receipt with Thermal 80 mm chosen: the amount due, both lists and the zoom (v2 rc-5-receipt-view)", reach: async (page, size) => {
    await rows.find(row => row.id === '05a.5')!.reach(page, size);
    await page.getByTestId('receipt-template-select').click();
    await page.getByTestId('receipt-template-option-thermal-80mm').click();
    await expect(page.getByTestId('receipt-thermal-frame')).toBeVisible();
    await expect(page.getByTestId('cart-receipt-not-paid')).toBeVisible();
  } },
  { id: '05d.2', title: 'Cart sale line', state: 'E2E-3 with its regular price struck above the sale price', only: ['desktop', 'tablet'], reach: async (page) => {
    const undo = await saleOn('E2E-3');
    try {
      await page.getByTestId('catalogue-sync').click();
      await expect(page.getByTestId('filter-chip-onSale')).toBeVisible();
      await add(page, 'E2E-3');
      const regular = page.getByLabel('Regular price €4.25');
      await expect(regular).toBeVisible();
      await expect(regular).toHaveCSS('text-decoration-line', 'line-through');
    } finally { await undo(); }
  } },
  { id: '06a', title: 'Tender, cash', state: 'Cash tender open', reach: async (page, size) => {
    await addE2E1(page);
    await cart(page, size);
    await page.getByTestId('cart-checkout').click();
    await expect(page.getByTestId('tender-pane')).toBeVisible();
  } },
  // Host row 4 moves the change shot to the paid screen.
  { id: '06b', title: 'Change due', state: 'Paid screen after €10.00 cash for €2.50, change due', reach: async (page, size) => {
    await addE2E1(page);
    await cart(page, size);
    await page.getByTestId('cart-checkout').click();
    await keypad(page, '10.00');
    await page.getByTestId('tender-take').click();
    await expect(page.getByTestId('paid-change-figure').filter({ hasText: 'Change €7.50' })).toBeVisible();
  } },
  // Host row 4 moves the split payment shot to the paid screen.
  { id: '06c', title: 'Split payment', state: 'Paid screen after €2.00 card terminal, then €5.00 cash', reach: async (page, size) => {
    await add(page, 'E2E-1', 'E2E-1');
    await cart(page, size);
    await page.getByTestId('cart-checkout').click();
    await page.getByTestId('tender-method-external').click();
    await keypad(page, '2.00');
    await page.getByTestId('tender-take').click();
    await expect(page.getByTestId('tender-headline')).toHaveText(/^Remaining/);
    await page.getByTestId('tender-method-cash').click();
    await keypad(page, '5.00');
    await page.getByTestId('tender-take').click();
    await expect(page.getByTestId('paid-change-figure').filter({ hasText: 'Change €2.00' })).toBeVisible();
  } },
  { id: '06c.1', title: 'Split payment, items picked', state: "Two of E2E-1 at the tender with Split on: one unit taken by card terminal, its line reading 1 E2E product 1 in the ledger; on a wide screen the pane is full height and the register header sits over the bill (v2 split-5-part-taken)", only: ['desktop', 'tablet'], reach: async (page, size) => {
    await add(page, 'E2E-1', 'E2E-1');
    await cart(page, size);
    await page.getByTestId('cart-checkout').click();
    await expect(page.getByTestId('tender-column-header')).toBeVisible();
    await page.getByTestId('tender-split-chip').click();
    await page.getByTestId('tender-method-external').click();
    await page.getByTestId('tender-order-summary').locator('[data-testid$="-pick-plus"]').click();
    await page.getByTestId('tender-take').click();
    await expect(page.locator('[data-testid^="tender-leg-"][data-testid$="-note"]')).toHaveText(/^1 /);
  } },
  { id: '07', title: 'Paid / receipt', state: 'Paid screen after a cash sale, with the Template and Printer pickers (#512)', reach: async (page, size) => {
    await addE2E1(page);
    await cart(page, size);
    await page.getByTestId('cart-checkout').click();
    await page.getByTestId('tender-quick-exact').click();
    await page.getByTestId('tender-take').click();
    await completeSale(page);
    await expect(page.getByTestId('receipt-template-select')).toBeVisible();
    await expect(page.getByTestId('receipt-printer-select')).toBeVisible();
  } },
  { id: '07p', title: 'Paid receipt, Printer list', state: 'Paid screen after a cash sale, the Printer list open: Auto first, then the print dialog', only: ['tablet', 'phone'], reach: async (page, size) => {
    await rows.find(row => row.id === '07')!.reach(page, size);
    await page.getByTestId('receipt-printer-select').click();
    await expect(page.getByTestId('receipt-printer-auto')).toBeVisible();
    await expect(page.getByTestId('receipt-printer-option-system')).toHaveText('Print dialog');
  } },
  { id: '07z', title: 'Paid receipt zoom', state: 'Paid screen after a cash sale, the preview zoomed out to 80% (v2 j2-6)', only: ['tablet', 'phone'], reach: async (page, size) => {
    await rows.find(row => row.id === '07')!.reach(page, size);
    const zoomOut = page.getByRole('button', { name: 'Zoom out', exact: true });
    await zoomOut.click();
    await zoomOut.click();
    await expect(page.getByTestId('receipt-zoom-percent')).toHaveText('80%');
  } },
  { id: '07z.1', title: 'Paid receipt at its smallest zoom', state: 'Paid screen after a cash sale, the preview zoomed out as far as it goes: 10%, Zoom out disabled (v2 stops at 10%)', only: ['tablet'], reach: async (page, size) => {
    await rows.find(row => row.id === '07')!.reach(page, size);
    const zoomOut = page.getByRole('button', { name: 'Zoom out', exact: true });
    for (let i = 0; i < 12 && await zoomOut.isEnabled(); i++) await zoomOut.click();
    await expect(page.getByTestId('receipt-zoom-percent')).toHaveText('10%');
    await expect(zoomOut).toBeDisabled();
  } },
  { id: '07z.2', title: 'Paid receipt zoom, pointed at', state: 'Paid screen after a cash sale, the pointer on the minus button: its tooltip says Zoom out (v2 receipt-preview-viewport.web.tsx)', only: ['tablet'], keepPointer: true, reach: async (page, size) => {
    await rows.find(row => row.id === '07')!.reach(page, size);
    await page.getByRole('button', { name: 'Zoom out', exact: true }).hover();
    await expect(page.getByRole('tooltip')).toHaveText('Zoom out');
  } },
  { id: '07p', title: 'Orders in print, paid sale waiting', state: 'Orders printed (print media) while a cash sale waits on the paid screen (r2)', only: ['tablet'], reach: async (page, size) => {
    await rows.find(row => row.id === '07')!.reach(page, size);
    await openArea(page, 'Orders');
    await expect(page.getByPlaceholder('Search Orders', { exact: true })).toBeVisible();
    await page.emulateMedia({ media: 'print' });
  } },
  { id: '07.1', title: 'Paid summary table', state: 'Paid screen after an exact cash sale of E2E-3 on sale: the summary heads and the struck regular price', only: ['desktop', 'tablet'], reach: async (page, size) => {
    const undo = await saleOn('E2E-3');
    try {
      await page.getByTestId('catalogue-sync').click();
      await expect(page.getByTestId('filter-chip-onSale')).toBeVisible();
      await add(page, 'E2E-3');
      await cart(page, size);
      await page.getByTestId('cart-checkout').click();
      await page.getByTestId('tender-quick-exact').click();
      await page.getByTestId('tender-take').click();
      await completeSale(page);
      const regular = page.getByTestId('paid-summary').getByLabel('Regular price €4.25');
      await expect(regular).toBeVisible();
      await expect(regular).toHaveCSS('text-decoration-line', 'line-through');
      await expect(page.getByTestId('paid-summary-title')).toBeVisible();
    } finally { await undo(); }
  } },
  // AUDIT 13: v2 receipt-stage.tsx prints where the receipt went under the paid amounts, not under the buttons.
  { id: '07.2', title: 'Paid, receipt printed', state: 'Paid screen after a cash sale and Print receipt: "Sent to the print dialog" under the paid amounts (v2 rc-2-printed)', reach: async (page, size) => {
    await page.evaluate(() => { window.print = () => {}; });
    await addE2E1(page);
    await cart(page, size);
    await page.getByTestId('cart-checkout').click();
    await page.getByTestId('tender-quick-exact').click();
    await page.getByTestId('tender-take').click();
    await completeSale(page);
    await page.getByTestId('paid-print').click();
    await expect(page.getByTestId('paid-print-done')).toBeVisible();
  } },
  // AUDIT 13: v2 stilled-cart.tsx scrolls the paid summary under a fixed title and column heads (v2 j2-6).
  { id: '07.3', title: 'Paid summary, long sale', state: 'Paid screen after a five-line cash sale, the summary scrolled to its end under the fixed title and column heads, the tax tag beside its rate (v2 j2-6)', only: ['desktop', 'tablet'], reach: async (page, size) => {
    await add(page, 'E2E-1', 'E2E-2', 'E2E-3', 'E2E-4', 'E2E-5');
    await cart(page, size);
    await page.getByTestId('cart-checkout').click();
    await page.getByTestId('tender-quick-exact').click();
    await page.getByTestId('tender-take').click();
    await completeSale(page);
    const scroll = page.getByTestId('paid-summary-scroll');
    await expect(scroll.getByTestId('paid-in-full')).toBeAttached();
    await scroll.evaluate(element => { element.scrollTop = element.scrollHeight; });
    await expect(page.getByTestId('paid-summary-title')).toBeVisible();
  } },
  { id: '07.4', title: 'Paid, PDF downloaded', state: 'Paid screen after a cash sale and Download PDF: the passing "PDF downloaded" toast above the footer (v2 receipt.pdf_downloaded)', only: ['tablet'], reach: async (page, size) => {
    await addE2E1(page);
    await cart(page, size);
    await page.getByTestId('cart-checkout').click();
    await page.getByTestId('tender-quick-exact').click();
    await page.getByTestId('tender-take').click();
    await completeSale(page);
    const download = page.waitForEvent('download');
    await page.getByTestId('paid-download-pdf').click();
    await download;
    await expect(page.getByTestId('paid-pdf-done')).toBeVisible();
    await expect(page.getByTestId('paid-download-pdf-loading')).toHaveCount(0);
  } },
  // 25a: v2's paid screen sits in the till's own columns, with their divider and cart side (pos-columns.tsx:59-134).
  { id: '07.5', title: 'Paid, cart on the left and divider moved', state: 'Paid screen after a cash sale with the cart on the left and the divider moved two steps on the till: the summary keeps that side and width', only: ['desktop', 'tablet'], reach: async (page) => {
    await page.getByTestId('cart-settings-button').click();
    await page.getByTestId('cart-settings-side-left').click();
    await page.getByTestId('cart-settings-close').click();
    await page.getByTestId('till-panels-handle').press('ArrowLeft');
    await page.getByTestId('till-panels-handle').press('ArrowLeft');
    const till = (await page.getByTestId('till-panels-end').boundingBox())!;
    await addE2E1(page);
    await page.getByTestId('cart-checkout').click();
    await page.getByTestId('tender-quick-exact').click();
    await page.getByTestId('tender-take').click();
    await completeSale(page);
    await expect(page.getByTestId('receipt-template-select')).toBeVisible();
    const paid = (await page.getByTestId('paid-layout-end').boundingBox())!;
    expect(Math.abs(paid.x - till.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(paid.width - till.width)).toBeLessThanOrEqual(1);
  } },
  // AUDIT 13: v2's paid column is the cart itself, read-only, with the cashier's columns and order (stilled-cart.tsx).
  { id: '07.9', title: "Paid summary, the cashier's cart columns", state: 'Cart Settings with SKU and Subtotal on, Price off and Sort items by name, then a cash sale of E2E-2 and E2E-1: the paid summary shows the same columns, E2E product 1 first', only: ['desktop', 'tablet'], reach: async (page, size) => {
    await page.getByTestId('cart-settings-button').click();
    for (const switchId of ['sku', 'subtotal', 'price']) await page.getByTestId(`cart-settings-column-${switchId}`).click();
    await page.getByTestId('cart-settings-sort-items').click();
    await page.getByRole('option', { name: 'Name', exact: true }).click();
    await page.getByTestId('cart-settings-close').click();
    await add(page, 'E2E-2', 'E2E-1');
    await cart(page, size);
    await page.getByTestId('cart-checkout').click();
    await page.getByTestId('tender-quick-exact').click();
    await page.getByTestId('tender-take').click();
    await completeSale(page);
    await expect(page.getByTestId('paid-summary').getByRole('columnheader').filter({ hasText: 'Subtotal' })).toBeVisible();
    await expect(page.getByTestId(/^paid-summary-line-/).first()).toContainText('E2E product 1');
  }, after: async (page) => {
    await page.getByRole('button', { name: 'New sale', exact: true }).click();
    await page.getByTestId('cart-settings-button').click();
    await page.getByTestId('cart-settings-restore').click();
    await page.getByTestId('cart-settings-close').click();
  } },
  // AUDIT 13: v2 floats a print failure as a warning that stays until it is closed.
  { id: '07.8', title: 'Paid, print failed', state: 'Paid screen after a cash sale and Print receipt with a print dialog that fails: the warning floats above the footer', only: ['tablet', 'phone'], reach: async (page, size) => {
    await page.evaluate(() => { window.print = () => { throw new Error('no dialog'); }; });
    await addE2E1(page);
    await cart(page, size);
    await page.getByTestId('cart-checkout').click();
    await page.getByTestId('tender-quick-exact').click();
    await page.getByTestId('tender-take').click();
    await completeSale(page);
    await page.getByTestId('paid-print').click();
    await expect(page.getByTestId('paid-print-failed')).toBeVisible();
    await expect(page.getByTestId('paid-print-status')).toBeVisible();
  } },
  // AUDIT 13: v2 keeps the open orders strip where Cart Settings puts it, on the paid screen too.
  { id: '07.7', title: 'Paid, open orders at the top', state: 'Cart Settings Open orders position Top, one sale parked, then a cash sale: the strip sits under the paid column header, above the summary', only: ['desktop', 'tablet'], reach: async (page, size) => {
    await page.getByTestId('cart-settings-button').click();
    await page.getByTestId('cart-settings-open-orders-top').click();
    await page.getByTestId('cart-settings-close').click();
    const empty = page.getByTestId('cart-empty');
    const again = page.getByText(/park it again/);
    await add(page, 'E2E-2');
    await expect(page.getByTestId(/^open-sale-tab-.*-who$/)).toHaveCount(1);
    await page.getByTestId('new-sale-tab').click();
    await expect(empty.or(again).first()).toBeVisible();
    if (await again.isVisible()) await page.getByTestId('new-sale-tab').click();
    await expect(empty).toBeVisible();
    await addE2E1(page);
    await cart(page, size);
    await page.getByTestId('cart-checkout').click();
    await page.getByTestId('tender-quick-exact').click();
    await page.getByTestId('tender-take').click();
    await completeSale(page);
    const strip = (await page.getByTestId('open-sale-tabs').boundingBox())!;
    const summary = (await page.getByTestId('paid-summary').boundingBox())!;
    expect(strip.y + strip.height).toBeLessThanOrEqual(summary.y + 1);
  }, after: async (page) => {
    // The setting outlasts the reload; later rows expect the strip at the bottom.
    await page.getByRole('button', { name: 'New sale', exact: true }).click();
    await page.getByTestId('cart-settings-button').click();
    await page.getByTestId('cart-settings-open-orders-bottom').click();
    await page.getByTestId('cart-settings-close').click();
  } },
  // AUDIT 13: v2 (receipt-preview-viewport.web.tsx) keeps the printed receipt on white paper in a dark theme.
  { id: '07.11', title: 'Paid, Dark theme', state: 'Paid screen in the Dark theme after a cash sale: the Standard receipt on white paper with dark ink', only: ['tablet', 'desktop'], reach: async (page, size) => {
    await settings(page, size, 'theme');
    await expect(() => page.getByTestId('theme-tile-dark').scrollIntoViewIfNeeded({ timeout: 2000 })).toPass();
    await page.getByTestId('theme-tile-dark').click();
    await openArea(page, 'POS');
    await rows.find(row => row.id === '07')!.reach(page, size);
    await expect(page.getByTestId('paid-receipt')).toHaveAttribute('data-receipt-paper', 'light');
  }, after: async (page, size) => {
    await page.getByRole('button', { name: 'New sale', exact: true }).click();
    await settings(page, size, 'theme');
    await expect(() => page.getByTestId('theme-tile-light').scrollIntoViewIfNeeded({ timeout: 2000 })).toPass();
    await page.getByTestId('theme-tile-light').click();
  } },
  // AUDIT 13: v2's Template and Printer selects and their options are 48 px tall (min-h-12).
  { id: '07.10', title: 'Paid, Template menu open', state: 'Paid screen after a cash sale with the Template menu open: 48 px trigger and options (v2 j2-6)', only: ['phone', 'tablet'], reach: async (page, size) => {
    await rows.find(row => row.id === '07')!.reach(page, size);
    await page.getByTestId('receipt-template-select').click();
    await expect(page.getByTestId('receipt-template-option-thermal-80mm')).toBeVisible();
  } },
  // AUDIT 13: v2 warns under the pickers when a thermal template goes to the print dialog.
  { id: '07.6', title: 'Paid, thermal template and the print dialog', state: 'Paid screen after a cash sale, the thermal 80mm template picked with only the print dialog to print on: the note between the pickers and the preview', reach: async (page, size) => {
    await rows.find(row => row.id === '07')!.reach(page, size);
    await page.getByTestId('receipt-template-select').click();
    await page.getByTestId('receipt-template-option-thermal-80mm').click();
    await expect(page.getByTestId('receipt-printer-mismatch')).toBeVisible();
    await expect(page.getByTestId('receipt-thermal-frame')).toBeVisible();
  }, after: clearReceiptTemplate },
  { id: '07e', title: 'Email receipt (paid screen)', state: 'Email receipt open on the paid screen', reach: async (page, size) => {
    await addE2E1(page);
    await cart(page, size);
    await page.getByTestId('cart-checkout').click();
    await page.getByTestId('tender-quick-exact').click();
    await page.getByTestId('tender-take').click();
    await completeSale(page);
    await page.getByTestId('receipt-email-open').click();
    await expect(page.getByTestId('receipt-email-dialog')).toBeVisible();
  } },
  // AUDIT 13: v2 (receipt-actions.tsx onCloseAutoFocus) puts focus back on Email receipt when its dialog closes.
  { id: '07e.12', title: 'Paid, Email receipt dialog closed', state: 'Paid screen after Email receipt opened and its X closed it: focus is back on Email receipt', only: ['tablet', 'desktop'], reach: async (page, size) => {
    await rows.find(row => row.id === '07e')!.reach(page, size);
    await page.getByTestId('receipt-email-x').click();
    await expect(page.getByTestId('receipt-email-dialog')).toHaveCount(0);
    await expect(page.getByTestId('receipt-email-open')).toBeFocused();
  } },
  { id: '07e.9', title: 'Paid, email sent', state: 'Paid screen after a receipt email went straight out: the passing "Email sent" toast, no line in the footer (v2 receipt.email_sent)', only: ['tablet', 'phone'], reach: async (page, size) => {
    await page.route('**/receipt-email', route => route.fulfill({ status: 200, contentType: 'application/json', body: '{}',
      headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST, OPTIONS' } }));
    await rows.find(row => row.id === '07e')!.reach(page, size);
    await page.getByTestId('receipt-email-field').fill('buyer@example.com');
    // Until the sale is synced the button queues the receipt ("Send when online"), which shows no toast.
    await expect(page.getByTestId('receipt-email-send')).toHaveText('Send');
    await page.getByTestId('receipt-email-send').click();
    await expect(page.getByTestId('email-sent-toast')).toHaveText('Email sent');
    await expect(page.getByTestId('receipt-email-sent')).toHaveCount(0);
  } },
  { id: '07e.10', title: 'Email receipt, sending', state: 'Email receipt while the store sends it: a spinner in front of Send, both buttons off (v2 email.tsx loading)', only: ['tablet', 'phone'], reach: async (page, size) => {
    // Never answered: the dialog stays on "sending" for the shot.
    await page.route('**/receipt-email', () => {});
    await rows.find(row => row.id === '07e')!.reach(page, size);
    await page.getByTestId('receipt-email-field').fill('buyer@example.com');
    await expect(page.getByTestId('receipt-email-send')).toHaveText('Send');
    await page.getByTestId('receipt-email-send').click();
    await expect(page.getByTestId('receipt-email-sending')).toBeVisible();
    await expect(page.getByTestId('receipt-email-send')).toHaveText('Send');
  } },
  { id: '07f', title: 'Paid, offline (awaiting store)', state: 'Paid while offline: Awaiting store', reach: async (page, size) => {
    await page.context().setOffline(true);
    await add(page, 'E2E-2');
    await cart(page, size);
    await page.getByTestId('cart-checkout').click();
    await page.getByTestId('tender-quick-exact').click();
    await page.getByTestId('tender-take').click();
    await confirmOfflineTake(page);
    await completeSale(page);
    await expect(page.getByTestId('paid-awaiting-status')).toHaveText('Awaiting store · Cash');
  } },
  { id: '07f.1', title: 'Paid, offline, Paper theme', state: 'Paid while offline in the Paper theme: Awaiting store in the darker warning text colour (v2 off-4)', only: ['tablet'], reach: async (page, size) => {
    await settings(page, size, 'theme');
    await expect(() => page.getByTestId('theme-tile-paper').scrollIntoViewIfNeeded({ timeout: 2000 })).toPass();
    await page.getByTestId('theme-tile-paper').click();
    await openArea(page, 'POS');
    await page.context().setOffline(true);
    await add(page, 'E2E-2');
    await cart(page, size);
    await page.getByTestId('cart-checkout').click();
    await page.getByTestId('tender-quick-exact').click();
    await page.getByTestId('tender-take').click();
    await confirmOfflineTake(page);
    await completeSale(page);
    await expect(page.getByTestId('paid-awaiting-status')).toHaveText('Awaiting store · Cash');
  }, after: async (page, size) => {
    await page.context().setOffline(false);
    await page.getByRole('button', { name: 'New sale', exact: true }).click();
    await settings(page, size, 'theme');
    await expect(() => page.getByTestId('theme-tile-light').scrollIntoViewIfNeeded({ timeout: 2000 })).toPass();
    await page.getByTestId('theme-tile-light').click();
  } },
  { id: '07e.1', title: 'Email receipt, offline', state: 'Email receipt open on the paid screen while offline (Awaiting store)', only: ['tablet'], reach: async (page, size) => {
    await page.context().setOffline(true);
    await add(page, 'E2E-2');
    await cart(page, size);
    await page.getByTestId('cart-checkout').click();
    await page.getByTestId('tender-quick-exact').click();
    await page.getByTestId('tender-take').click();
    await confirmOfflineTake(page);
    await completeSale(page);
    await expect(page.getByTestId('paid-awaiting-status')).toHaveText('Awaiting store · Cash');
    await page.getByTestId('receipt-email-open').click();
    await expect(page.getByTestId('receipt-email-send')).toHaveText('Send when online');
  } },
  // AUDIT 13: v2 floats "Receipt email queued" with its second line when the receipt waits for the store.
  { id: '07e.11', title: 'Paid, receipt email queued', state: 'Paid offline, then Send when online: the passing "Receipt email queued" toast with its second line, and the queued line in the footer', only: ['tablet', 'phone'], reach: async (page, size) => {
    await page.context().setOffline(true);
    await add(page, 'E2E-2');
    await cart(page, size);
    await page.getByTestId('cart-checkout').click();
    await page.getByTestId('tender-quick-exact').click();
    await page.getByTestId('tender-take').click();
    await confirmOfflineTake(page);
    await completeSale(page);
    await page.getByTestId('receipt-email-open').click();
    await page.getByTestId('receipt-email-field').fill('buyer@example.com');
    await page.getByTestId('receipt-email-send').click();
    await expect(page.getByTestId('email-queued-toast')).toBeVisible();
  } },
  { id: '07e.2', title: 'Email receipt, empty field', state: 'Email receipt open with an empty Email Address field', only: ['tablet'], reach: async (page, size) => {
    await rows.find(row => row.id === '07e')!.reach(page, size);
    await page.getByTestId('receipt-email-field').fill('');
    const send = page.getByTestId('receipt-email-send');
    await expect(send).toBeEnabled();
    await expect(send).toHaveText('Send');
  } },
  { id: '07e.3', title: 'Email receipt, empty Send pressed', state: 'Send pressed on an empty Email Address field', only: ['tablet'], reach: async (page, size) => {
    await rows.find(row => row.id === '07e.2')!.reach(page, size);
    await page.getByTestId('receipt-email-send').click();
    await expect(page.getByTestId('receipt-email-required')).toHaveText('Enter an email address');
    await expect(page.getByTestId('receipt-email-dialog')).toBeVisible();
  } },
  { id: '08', title: 'Open orders / parked', state: 'Two open sales as tabs, a third in the cart', reach: async (page, size) => {
    // Every sale holding items has a tab, the one in the cart too.
    const tabs = page.getByTestId(/^open-sale-tab-.*-who$/);
    const empty = page.getByTestId('cart-empty');
    const again = page.getByText(/park it again/);
    for (const [parked, sku] of ['E2E-1', 'E2E-2'].entries()) {
      await add(page, sku);
      await cart(page, size);
      await expect(tabs).toHaveCount(parked + 1);
      // A park that lands while the line still saves is refused ("park it again"); it is parked again then.
      await page.getByTestId('new-sale-tab').click();
      await expect(empty.or(again).first()).toBeVisible();
      if (await again.isVisible()) await page.getByTestId('new-sale-tab').click();
      await expect(empty).toBeVisible();
      if (phone(size)) await productsTab(page).click();
    }
    await add(page, 'E2E-3');
    await cart(page, size);
    await expect(tabs).toHaveCount(3);
  } },
  { id: '08.3', title: 'Open orders list', state: 'Three or more open sales, the strip overflowing, the oldest one on the till, the Open orders list open', reach: async (page, size) => {
    const empty = page.getByTestId('cart-empty');
    const again = page.getByText(/park it again/);
    const tablist = page.getByTestId('open-sale-tabs').getByRole('tablist');
    const skus = ['E2E-1', 'E2E-2', 'E2E-3'];
    for (let parked = 0; parked < 10; parked++) {
      if (parked > 0 && phone(size)) await productsTab(page).click();
      await add(page, skus[parked % skus.length]);
      await cart(page, size);
      await expect(tablist.getByRole('tab')).toHaveCount(parked + 1);
      await page.getByTestId('new-sale-tab').click();
      await expect(empty.or(again).first()).toBeVisible();
      if (await again.isVisible()) await page.getByTestId('new-sale-tab').click();
      await expect(empty).toBeVisible();
      if (parked + 1 >= 3 && await tablist.evaluate(el => el.scrollWidth > el.clientWidth + 1)) break;
    }
    const count = page.getByTestId('open-orders-count');
    await expect(count).toBeVisible();
    await count.click();
    const list = page.getByTestId('open-orders-list');
    await expect(list).toBeVisible();
    await expect(list.getByTestId(/^open-orders-row-.*-state$/).nth(2)).toBeVisible();
    // Put the oldest sale back on the till: its age still counts from its first item, so it reaches a minute.
    await list.getByTestId(/^open-orders-row-.*-total$/).first().click();
    await expect(list).toHaveCount(0);
    await count.click();
    await expect(list.getByTestId(/^open-orders-row-.*-state$/).first()).toHaveText('On the till');
    await expect(list.getByTestId(/^open-orders-row-.*-age$/).first()).toHaveText(/min$/, { timeout: 130_000 });
  } },
  { id: '08.4', title: 'Open orders list, stale orders', state: "The list with a sale of three products on the till and the clock an hour on: every product is named, and the orders an hour old or more have an amber clock and age", only: ['tablet', 'phone'], reach: async (page, size) => {
    await rows.find(row => row.id === '08.3')!.reach(page, size);
    const list = page.getByTestId('open-orders-list');
    await list.getByTestId(/^open-orders-row-.*-total$/).first().click();
    await expect(list).toHaveCount(0);
    for (const sku of ['E2E-1', 'E2E-2', 'E2E-3']) {
      if (phone(size)) await productsTab(page).click();
      await add(page, sku);
      await cart(page, size);
    }
    // Only this page's clock moves; the next row loads a new page.
    await page.evaluate(() => { const now = Date.now; Date.now = () => now() + 61 * 60_000; });
    await page.getByTestId('open-orders-count').click();
    await expect(list.getByTestId(/^open-orders-row-.*-items$/).first()).toContainText('3 items · ');
    await expect(list.getByTestId(/^open-orders-row-.*-age$/).first()).toHaveText(/^1 h/);
  } },
  { id: '08.5', title: 'Open orders list, tab pressed', state: 'The list open over the cart, then the first tab of the strip pressed: the list is closed and that sale is on the till (v2 cart/tabs)',
    only: ['tablet', 'phone'], reach: async (page, size) => {
    await rows.find(row => row.id === '08.3')!.reach(page, size);
    const list = page.getByTestId('open-orders-list');
    await expect(list).toBeVisible();
    const tab = page.getByTestId('open-sale-tabs').getByRole('tab').first();
    await tab.click();
    await expect(list).toHaveCount(0);
    await expect(tab).toHaveAttribute('aria-selected', 'true');
  } },
  { id: '08.6', title: 'Discard a parked sale', state: 'A parked sale with €10.00 cash that no longer opens after a tax setting changed: the refusal with its Discard sale button, and the panel over it asking about the cash', reach: async (page, size) => {
    await addE2E1(page);
    await cart(page, size);
    await page.getByTestId('cart-add-menu').click();
    await page.getByRole('menuitem', { name: 'Add Fee', exact: true }).click();
    const form = page.getByTestId('charge-form');
    await form.getByLabel('Fee Name', { exact: true }).fill('Gift wrap');
    await form.getByLabel('Amount', { exact: true }).fill('20.00');
    await form.getByRole('button', { name: 'Add to Cart', exact: true }).click();
    await page.getByTestId('cart-checkout').click();
    await keypad(page, '10.00');
    await page.getByTestId('tender-take').click();
    await expect(page.getByTestId('tender-headline')).toHaveText(/^Remaining/);
    // A phone's Back out of a part-paid tender asks to void the payment; a wide screen's keeps it on the sale.
    const viewport = page.viewportSize()!;
    if (phone(size)) {
      await page.setViewportSize({ width: 1280, height: 800 });
      await expect(page.getByTestId('till-panels')).toBeVisible();
    }
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('tender-pane')).toHaveCount(0);
    await page.setViewportSize(viewport);
    await cart(page, size);
    await page.getByTestId('new-sale-tab').click();
    await expect(page.getByTestId('cart-empty')).toBeVisible();
    await flipPriceMode(page);
    await cart(page, size);
    await page.getByTestId(/^open-sale-tab-.*-who$/).click();
    await page.getByTestId('open-sale-discard').click();
    await page.getByTestId(/^parked-discard-(?!confirm|cancel)/).click();
    await expect(page.getByTestId(/^parked-discard-confirm-/)).toBeDisabled();
  }, after: async (page) => {
    // The reload reads the store's own setting again; the next row's load starts with it.
    await page.unroute(pricePreferences);
    await loadPriceMode(page);
  } },
  // Switch register is locked while a session exists, even a closed one; Clear all local data unbinds the till.
  { id: '09a', title: 'Choose register', state: 'Register picker on a till with no register bound', reach: async (page, size) => {
    await settings(page, size, 'store');
    await page.getByTestId('clear-local-data').scrollIntoViewIfNeeded();
    await page.getByTestId('clear-local-data').click();
    await page.getByTestId('clear-local-data-word').fill('CLEAR');
    await page.getByTestId('clear-local-data-confirm').click();
    await expect(page.getByLabel('Email', { exact: true })).toBeVisible();
    await signIn(page, 'Europe', false);
    await expect(headerState(page)).toHaveText('Choose register');
    if (phone(size)) await headerState(page).click();
    await expect(page.getByTestId('register-picker')).toBeVisible();
  } },
  { id: '09a.2', title: 'Price check notice', state: 'Register closed: v2\'s price-check card under the filter chips', reach: async (page, size) => {
    await closeRegister(page);
    if (phone(size)) await productsTab(page).click();
    await expect(page.getByTestId('price-check-banner')).toBeVisible();
  } },
  { id: '09b', title: 'Open register / float', state: 'Open-register float form after a close, with the Last closure row under it (A2)', reach: async (page, size) => {
    await closeRegister(page);
    if (phone(size)) await headerState(page).click();
    await expect(page.getByTestId('open-register-amount')).toBeVisible();
    await expect(page.getByTestId('open-register-last-closure')).toBeVisible();
    // reset() opened the register moments ago: its open toast (3 s) would still cover the card.
    await expect(page.getByTestId('register-open-toast')).toBeHidden({ timeout: 10_000 });
  } },
  { id: '09b.1', title: 'Last closure / session', state: 'Last closure sheet after a close, scrolled to the Session block (A2)', reach: async (page, size) => {
    await closeRegister(page);
    if (phone(size)) await headerState(page).click();
    await expect(page.getByTestId('open-register-amount')).toBeVisible();
    await expect(page.getByTestId('open-register-last-closure')).toBeVisible();
    await expect(page.getByTestId('register-open-toast')).toBeHidden({ timeout: 10_000 });
    await page.getByTestId('open-register-last-closure').click();
    await expect(page.getByTestId('last-closure')).toBeVisible();
    const session = page.getByTestId('last-closure-session');
    await session.scrollIntoViewIfNeeded();
    await expect(session).toBeVisible();
  } },
  { id: '09c', title: 'Register panel / cashier sheet', state: 'Session open: the header register entry opens the one sheet (#513)', reach: async (page, size) => {
    if (phone(size)) await page.getByTestId('user-menu').click();
    else await page.getByRole('button', { name: 'Open register panel', exact: true }).click();
    await expect(page.getByTestId('cashier-sheet-drawer')).toBeVisible();
  } },
  { id: '09d', title: 'Pay in / out', state: 'Pay in open', reach: async (page) => {
    await openRegisterPanel(page);
    await page.getByTestId('register-panel').getByTestId('register-panel-paid-in').click();
    await page.getByTestId('movement-sheet').getByTestId('movement-keypad-key-5').click();
    await page.getByTestId('movement-sheet').getByTestId('movement-reason').fill('Change for the float');
  } },
  // Left unconfirmed so later rows see no cash movement.
  { id: '09d.2', title: 'Pay out', state: 'Pay out open', reach: async (page) => {
    await openRegisterPanel(page);
    await page.getByTestId('register-panel').getByTestId('register-panel-paid-out').click();
    await page.getByTestId('movement-sheet').getByTestId('movement-keypad-key-5').click();
    await page.getByTestId('movement-sheet').getByTestId('movement-reason-supplier').click();
  } },
  // Left unconfirmed, so no No sale is recorded for the rows after it.
  { id: '09d.5', title: 'No sale', state: 'No sale sheet with Drawer check', reach: async (page) => {
    await openRegisterPanel(page);
    await page.getByTestId('register-panel').getByTestId('register-panel-no-sale').click();
    await page.getByTestId('movement-sheet').getByTestId('movement-reason-drawer-check').click();
    await expect(page.getByTestId('movement-sheet').getByTestId('movement-reason')).toHaveValue('Drawer check');
  } },
  { id: '09e', title: 'Count / close', state: 'Count screen', reach: async (page) => {
    await openRegisterPanel(page);
    await page.getByTestId('register-panel').getByTestId('register-panel-close').click();
    await expect(page.getByTestId('register-count')).toBeVisible();
  } },
  { id: '09e.1', title: 'Count, the shift goes on', state: 'The count screen left open for an hour: the shift age has moved on and the counted amount is still there', only: ['tablet', 'phone'], reach: async (page) => {
    await openRegisterPanel(page);
    await page.getByTestId('register-panel').getByTestId('register-panel-close').click();
    await page.getByTestId('count-amount').fill('90.00');
    const before = await page.getByTestId('count-description').textContent();
    // Only this page's clock moves; the next row loads a new page.
    await page.evaluate(() => { const now = Date.now; Date.now = () => now() + 61 * 60_000; });
    await expect(page.getByTestId('count-description')).not.toHaveText(before!, { timeout: 20_000 });
    await expect(page.getByTestId('count-description')).toContainText(/1 h/);
    await expect(page.getByTestId('count-amount')).toHaveValue('90.00');
  }, after: async (page) => {
    await page.getByRole('button', { name: 'Back to selling', exact: true }).click();
    await expect(page.getByTestId('register-count')).toHaveCount(0);
  } },
  { id: '09f', title: 'Closure (Z)', state: 'Closure sheet after closing', reach: async (page) => {
    await closeRegister(page, false);
  } },
  { id: '10', title: 'Orders', state: 'Orders after two sales and a web order', reach: async (page, size) => {
    await sell(page, size, 'E2E-2');
    await sell(page, size, 'E2E-3');
    const order = await createStoreOnlyOrder(await adminToken(), 'E2E-3', `web-${crypto.randomUUID()}@example.com`);
    await openArea(page, 'Orders');
    await expect(page.getByTestId('orders-table').getByTestId(`orders-row-${order.id}`)).toBeVisible();
    await expect(page.getByRole('button', { name: /^Open order / }).nth(1)).toBeVisible();
  } },
  // 22k: v2's data-table keeps its header outside the scrolling body; the demo pins the heading row on wide web.
  { id: '10.0s', title: 'Orders headings pinned while scrolling', state: 'Desktop Orders on a short window scrolled to the end of the list: the column headings stay at the top of the scroll area, above the last rows (v2 data-table header)', only: ['desktop'], reach: async (page, size) => {
    await sell(page, size, 'E2E-3');
    await sell(page, size, 'E2E-3');
    await page.setViewportSize({ width: 1280, height: 420 });
    await openArea(page, 'Orders');
    await expect(page.getByRole('button', { name: /^Open order / }).nth(1)).toBeVisible();
    const scroll = page.getByTestId('orders-scroll');
    await scroll.evaluate((node) => { node.scrollTop = node.scrollHeight; });
    expect(await scroll.evaluate((node) => node.scrollTop)).toBeGreaterThan(40);
    const total = page.getByTestId('orders-table').getByRole('columnheader').filter({ hasText: 'Total' });
    await expect(total).toBeInViewport();
    expect(Math.abs((await total.boundingBox())!.y - (await scroll.boundingBox())!.y)).toBeLessThanOrEqual(2);
  }, after: async (page) => { await page.setViewportSize({ width: 1280, height: 800 }); } },
  { id: '10.1', title: 'Orders no match, in the card', state: 'Orders searched to "zzz": the card keeps its heads, with the search icon, "No orders match these filters" and Clear filters in its body (v2 or-2-no-match)', only: ['tablet'], reach: async (page, size) => {
    await sell(page, size, 'E2E-3');
    await openArea(page, 'Orders');
    const card = page.getByTestId('orders-table-card');
    await expect(card.getByTestId(/^orders-row-(?!day-)/).first()).toBeVisible();
    await page.getByTestId('orders-search').fill('zzz');
    await expect(card.getByTestId('orders-table-empty').getByTestId('orders-empty')).toHaveText('No orders match these filters');
    await expect(card.getByTestId('orders-clear-filters')).toBeVisible();
    await expect(card.getByRole('columnheader').first()).toBeVisible();
    const cardBox = await card.boundingBox();
    const footerBox = await page.getByTestId('orders-footer').boundingBox();
    if (!cardBox || !footerBox) throw new Error('Orders card or footer not laid out');
    const gap = footerBox.y - (cardBox.y + cardBox.height);
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThanOrEqual(32);
  } },
  { id: '10.1e', title: 'Orders, empty store, in the card', state: 'Orders for a store with no orders (the list read answered empty): "No orders yet" in the card body under its heads', only: ['tablet'], reach: async (page) => {
    const orders = '**/admin/orders?**';
    await page.route(orders, route => route.request().method() === 'GET'
      ? route.fulfill({ status: 200, json: { orders: [], count: 0, offset: 0, limit: 20 } })
      : route.continue());
    try {
      await openArea(page, 'Orders');
      const card = page.getByTestId('orders-table-card');
      await expect(card.getByTestId('orders-table-empty').getByTestId('orders-empty')).toHaveText('No orders yet');
      const cardBox = await card.boundingBox();
      const footerBox = await page.getByTestId('orders-footer').boundingBox();
      if (!cardBox || !footerBox) throw new Error('Orders card or footer not laid out');
      const gap = footerBox.y - (cardBox.y + cardBox.height);
      expect(gap).toBeGreaterThanOrEqual(0);
      expect(gap).toBeLessThanOrEqual(32);
    } finally {
      await page.unroute(orders);
    }
  } },
  // AUDIT 18: v2 keeps the table's headings over its skeleton rows. The store never answers here.
  { id: '10.1f', title: 'Orders, loading', state: "Orders before the store answers: skeleton rows under the table's own headings; a phone keeps the plain lines", only: ['tablet', 'phone'], reach: async (page) => {
    await page.waitForLoadState('networkidle');
    await page.route('**/admin/orders?**', () => {});
    await openArea(page, 'Orders');
    await expect(page.getByTestId('orders-loading')).toBeVisible();
    await expect(page.getByTestId('list-skeleton-line').first()).toBeVisible();
  }, after: (page) => page.unroute('**/admin/orders?**') },
  { id: '10.3', title: 'Order JSON (till sale)', state: "A till sale's Orders sheet, JSON tab as the tree, root open (v2 ref-7)", only: ['tablet'], reach: tillJson },
  { id: '10.3z', title: 'Orders reprint zoom', state: "A till sale's Orders Receipt with the zoom control, zoomed out to 80%", only: ['tablet'], reach: async (page, size) => {
    await sell(page, size, 'E2E-2');
    await openArea(page, 'Orders');
    await page.getByRole('button', { name: /^Open order / }).first().click();
    await page.getByTestId('order-detail-receipt').click();
    const zoomOut = page.getByRole('button', { name: 'Zoom out', exact: true });
    await zoomOut.click();
    await zoomOut.click();
    await expect(page.getByTestId('receipt-zoom-percent')).toHaveText('80%');
  } },
  { id: '10.3z.2', title: 'Orders reprint, gift receipt', state: "A till sale's Orders Receipt with the Gift Receipt template, scrolled to its foot: the order number and the day (v2 gift-receipt.html)", reach: async (page, size) => {
    await sell(page, size, 'E2E-2');
    await openArea(page, 'Orders');
    await page.getByRole('button', { name: /^Open order / }).first().click();
    await page.getByTestId('order-detail-receipt').click();
    await page.getByTestId('receipt-template-select').click();
    await page.getByTestId('receipt-template-option-gift').click();
    const frame = page.getByTestId('receipt-thermal-frame').contentFrame();
    await frame.getByText(/^#.+ · \d{4}-\d{2}-\d{2}$/).scrollIntoViewIfNeeded();
  }, after: clearReceiptTemplate },
  { id: '10.3z.1', title: 'Orders reprint, thermal template and the print dialog', state: "A till sale's Orders Receipt with the thermal 80mm template and only the print dialog to print on: the note under the pickers (v2 mismatch-badge.tsx)", reach: async (page, size) => {
    await sell(page, size, 'E2E-2');
    await openArea(page, 'Orders');
    await page.getByRole('button', { name: /^Open order / }).first().click();
    await page.getByTestId('order-detail-receipt').click();
    await page.getByTestId('receipt-template-select').click();
    await page.getByTestId('receipt-template-option-thermal-80mm').click();
    await expect(page.getByTestId('receipt-printer-mismatch')).toBeVisible();
    await expect(page.getByTestId('receipt-thermal-frame')).toBeVisible();
  }, after: clearReceiptTemplate },
  { id: '10.3e', title: 'Orders reprint, Email Receipt', state: 'A synced till receipt with Back, Email Receipt, Download PDF and Print receipt as the main button, last (v2 print-sheet.tsx)', only: ['tablet', 'phone'], reach: async (page, size) => {
    await sell(page, size, 'E2E-2');
    await openArea(page, 'Orders');
    await page.getByRole('button', { name: /^Open order / }).first().click();
    const sheet = page.getByTestId('order-detail-sheet');
    await expect(sheet.getByText('Completed', { exact: true })).toBeVisible();
    await sheet.getByTestId('order-detail-receipt').click();
    await expect(sheet.getByTestId('receipt-email-open')).toBeVisible();
  } },
  { id: '10.3e.3', title: 'Orders reprint, Print again', state: 'The same reprint after a print has been sent: its main button reads Print again (v2 print-sheet.tsx)', only: ['tablet'], reach: async (page, size) => {
    await rows.find(row => row.id === '10.3e')!.reach(page, size);
    await page.evaluate(() => { window.print = () => undefined; });
    await page.getByTestId('order-detail-sheet').getByTestId('paid-print').click();
    await expect(page.getByTestId('order-detail-sheet').getByRole('button', { name: 'Print again', exact: true })).toBeVisible();
  } },
  { id: '10.3e.1', title: 'Orders reprint, receipt sent', state: 'The reprint footer confirms the email address sent to', only: ['tablet'], reach: async (page, size) => {
    await rows.find(row => row.id === '10.3e')!.reach(page, size);
    await page.route('**/receipt-email', route => route.fulfill({ status: 200, contentType: 'application/json', body: '{}', headers: {
      'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST, OPTIONS',
    } }));
    try {
      await page.getByTestId('order-detail-sheet').getByTestId('receipt-email-open').click();
      await page.getByTestId('receipt-email-field').fill('reprint@example.com');
      await page.getByTestId('receipt-email-send').click();
      await expect(page.getByTestId('order-detail-sheet').getByTestId('receipt-email-sent')).toBeVisible();
    } finally { await page.unroute('**/receipt-email'); }
  } },
  { id: '10.3e.2', title: 'Orders reprint, receipt queued offline', state: 'The offline reprint footer shows the queued address', only: ['tablet'], reach: async (page, size) => {
    await rows.find(row => row.id === '10.3e')!.reach(page, size);
    await page.context().setOffline(true);
    await page.getByTestId('order-detail-sheet').getByTestId('receipt-email-open').click();
    await page.getByTestId('receipt-email-field').fill('reprint@example.com');
    const send = page.getByTestId('receipt-email-send');
    await expect(send).toHaveText('Send when online');
    await send.click();
    await expect(page.getByTestId('order-detail-sheet').getByTestId('receipt-email-queued')).toBeVisible();
  } },
  { id: '10.3.1', title: 'Order JSON (till sale), one node open', state: 'Till sale JSON tree with lines opened (v2 ref-9)', only: ['tablet'], reach: (page, size) => tillJson(page, size, 'lines') },
  { id: '10.3.2', title: 'Order JSON (store order)', state: "A web order's store-order sheet, JSON tab as the tree, root open (v2 ref-7)", only: ['tablet'], reach: page => storeJson(page) },
  { id: '10.3.3', title: 'Order JSON (store order), one node open', state: 'Store order JSON tree with lines opened (v2 ref-9)', only: ['tablet'], reach: page => storeJson(page, 'lines') },
  { id: '10.3.4', title: 'Order sheet actions row', state: "A long till sale's Orders sheet scrolled to the bottom: Sync/Refund left, Close and Receipt right in the pinned row (v2 or-4, or-7)", only: ['tablet', 'desktop'], reach: async (page, size) => {
    await sell(page, size, 'E2E-2', 'E2E-3', 'E2E-4', 'E2E-5');
    await openArea(page, 'Orders');
    await page.getByRole('button', { name: /^Open order / }).first().click();
    const sheet = page.getByTestId('order-detail-sheet');
    await expect(sheet.getByTestId('order-detail-actions')).toBeVisible();
    await sheet.getByTestId('order-detail').evaluate(scroll => { scroll.scrollTop = scroll.scrollHeight; });
  } },
  { id: '10.3.5', title: 'Order sheet payment, cash with change', state: "A €2.50 cash sale for E2E-1: the Orders sheet's Payment shows Cash, the green dot and Paid, Tendered €10.00 · change €7.50, and Paid in full (v2 or-5)", only: ['tablet'], reach: async (page) => {
    await sellBySku(page, ['E2E-1'], 10);
    await openArea(page, 'Orders');
    await page.getByRole('button', { name: /^Open order / }).first().click();
    const paid = page.getByTestId('order-detail-paid-in-full');
    await expect(paid).toBeVisible();
    await paid.scrollIntoViewIfNeeded();
  } },
  { id: '10.3.6', title: 'Order sheet payment, split', state: "Two E2E-1: €2.00 card terminal then €3.00 cash; the sheet shows both legs with their status, the cash leg's Tendered €5.00 · change €2.00, and Paid in full (v2 or-3)", only: ['tablet'], reach: async (page, size) => {
    await rows.find(row => row.id === '06c')!.reach(page, size);
    await page.getByRole('button', { name: 'New sale', exact: true }).click();
    await openArea(page, 'Orders');
    await page.getByRole('button', { name: /^Open order / }).first().click();
    const paid = page.getByTestId('order-detail-paid-in-full');
    await expect(paid).toBeVisible();
    await paid.scrollIntoViewIfNeeded();
  } },
  { id: '10.3.7', title: 'Order sheet Customer block', state: "The till sheet scrolled past Payment to Ada Lovelace's initials and name; its billing address is Ada's own 1 Market St, Copenhagen, which the till sends with the sale since ab8 (v2 or-3)", only: ['tablet', 'phone'], reach: async (page, size) => {
    const email = `ada-${crypto.randomUUID()}@example.com`;
    const id = await customer(email);
    const created = await fetch(`${backend}/admin/customers/${id}/addresses`, { method: 'POST',
      headers: { Authorization: `Bearer ${await adminToken()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ first_name: 'Ada', last_name: 'Lovelace', address_1: '1 Market St', city: 'Copenhagen',
        country_code: 'dk', phone: '+45 12 34 56 78', is_default_billing: true }) });
    expect(created.ok, await created.clone().text()).toBeTruthy();
    await add(page, 'E2E-1');
    await cart(page, size);
    await page.getByRole('button', { name: 'Customer: Guest', exact: true }).click();
    await page.getByTestId('customer-dropdown-search').fill(email);
    await page.getByLabel(`Ada Lovelace, ${email}`, { exact: true }).click();
    await sellBySku(page, [], 'exact');
    await openArea(page, 'Orders');
    await page.getByRole('button', { name: /^Open order / }).first().click();
    const sheet = page.getByTestId('order-detail-sheet');
    await sheet.getByTestId('order-detail').evaluate(scroll => { scroll.scrollTop = scroll.scrollHeight; });
    await expect(sheet.getByTestId('order-detail-customer')).toBeVisible();
    await expect(sheet.getByTestId('order-detail-phone')).toHaveText('+45 12 34 56 78'); // 22s
  } },
  // 25b: v2 shows the Customer block on every order, a guest's with a muted person glyph (orders/edit/view.tsx:134-140).
  { id: '10.3.16', title: 'Order sheet Customer block, guest', state: "A guest cash sale's sheet scrolled past Payment: the Customer block says Guest beside the muted person glyph", only: ['tablet'], reach: async (page) => {
    await sellBySku(page, ['E2E-1'], 'exact');
    await openArea(page, 'Orders');
    await page.getByRole('button', { name: /^Open order / }).first().click();
    const sheet = page.getByTestId('order-detail-sheet');
    await sheet.getByTestId('order-detail').evaluate(scroll => { scroll.scrollTop = scroll.scrollHeight; });
    await expect(sheet.getByTestId('order-detail-customer').getByText('Guest', { exact: true })).toBeInViewport();
    await expect(sheet.getByTestId('order-detail-customer-avatar').locator('svg')).toBeInViewport();
  } },
  // 22e: v2 shows the customer note in a tinted panel after the name and email, above the addresses (orders/view/sections/customer.tsx).
  { id: '10.3.7.2', title: 'Order sheet Customer block, customer note', state: "A sale for Ada Lovelace with the order note 'Leave at the side door', the till sheet scrolled to her Customer block: the note panel sits under her name and email, above the billing address (22e; v2 or-3)", only: ['tablet', 'phone'], reach: async (page, size) => {
    const email = `ada-${crypto.randomUUID()}@example.com`;
    await customer(email);
    await add(page, 'E2E-1');
    await cart(page, size);
    await page.getByTestId('cart-foot-more').click();
    await page.getByTestId('cart-foot-menu').getByRole('menuitem', { name: 'Order details', exact: true }).click();
    await page.getByPlaceholder('Order note', { exact: true }).fill('Leave at the side door');
    await page.getByTestId('cart-note-close').click();
    await page.getByRole('button', { name: 'Customer: Guest', exact: true }).click();
    await page.getByTestId('customer-dropdown-search').fill(email);
    await page.getByLabel(`Ada Lovelace, ${email}`, { exact: true }).click();
    await sellBySku(page, [], 'exact');
    await openArea(page, 'Orders');
    await page.getByRole('button', { name: /^Open order / }).first().click();
    const sheet = page.getByTestId('order-detail-sheet');
    await sheet.getByTestId('order-detail').evaluate(scroll => { scroll.scrollTop = scroll.scrollHeight; });
    await expect(sheet.getByTestId('order-detail-note-text')).toHaveText('Leave at the side door');
  } },
  { id: '10.3.7.3', title: 'Order sheet Customer block, long name and email', state: 'A sale for a customer whose name and email are wider than the sheet: each stays on one line with an ellipsis (30c)', reach: async (page, size) => {
    const email = `adelaide.wolfeschlegelsteinhausenbergerdorff.${crypto.randomUUID().slice(0, 8)}@a-very-long-company-name-indeed.example.com`;
    await createAdminCustomer(await adminToken(), email, 'Adelaide Wilhelmina Theodora', 'Wolfeschlegelsteinhausenbergerdorff-Lovelace');
    await add(page, 'E2E-1');
    await cart(page, size);
    await page.getByRole('button', { name: 'Customer: Guest', exact: true }).click();
    await page.getByTestId('customer-dropdown-search').fill(email);
    await page.getByLabel(`Adelaide Wilhelmina Theodora Wolfeschlegelsteinhausenbergerdorff-Lovelace, ${email}`, { exact: true }).click();
    await sellBySku(page, [], 'exact');
    await openArea(page, 'Orders');
    await page.getByRole('button', { name: /^Open order / }).first().click();
    const sheet = page.getByTestId('order-detail-sheet');
    await sheet.getByTestId('order-detail').evaluate(scroll => { scroll.scrollTop = scroll.scrollHeight; });
    const block = (await sheet.getByTestId('order-detail-customer').boundingBox())!, line = (await sheet.getByTestId('order-detail-email').boundingBox())!;
    expect(line.x + line.width).toBeLessThanOrEqual(block.x + block.width);
    expect(line.height).toBeLessThan(24);
  } },
  { id: '10.3.7.1', title: 'Order sheet Customer block, default customer', state: "A sale started on the Settings default customer, Ada Lovelace, the till sheet scrolled past Payment to her Customer block; its billing address is her own 1 Market St, Copenhagen, which the till read from Medusa when the sale started (ad1, #1001; v2 or-3)", only: ['tablet'], reach: async (page) => {
    const email = `ada-${crypto.randomUUID()}@example.com`;
    const id = await customer(email);
    const created = await fetch(`${backend}/admin/customers/${id}/addresses`, { method: 'POST',
      headers: { Authorization: `Bearer ${await adminToken()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ first_name: 'Ada', last_name: 'Lovelace', address_1: '1 Market St', city: 'Copenhagen',
        country_code: 'dk', is_default_billing: true }) });
    expect(created.ok, await created.clone().text()).toBeTruthy();
    await openArea(page, 'Settings');
    await page.getByTestId('settings-nav-store').click();
    await page.getByTestId('settings-default-customer-field').click();
    await page.getByTestId('customer-picker-search').fill(email);
    const refresh = page.waitForResponse(response => response.ok() && response.request().method() === 'GET'
      && new URL(response.url()).pathname === `/admin/customers/${id}` && response.url().includes('addresses'));
    await page.getByLabel(`Ada Lovelace, ${email}`, { exact: true }).click();
    await expect(page.getByTestId('settings-default-customer-current')).toHaveText('Ada Lovelace');
    await openArea(page, 'POS');
    await expect(page.getByRole('button', { name: 'Customer: Ada Lovelace', exact: true })).toBeVisible();
    await refresh;
    await add(page, 'E2E-1');
    await sellBySku(page, [], 'exact');
    await openArea(page, 'Orders');
    await page.getByRole('button', { name: /^Open order / }).first().click();
    const sheet = page.getByTestId('order-detail-sheet');
    await sheet.getByTestId('order-detail').evaluate(scroll => { scroll.scrollTop = scroll.scrollHeight; });
    const block = sheet.getByTestId('order-detail-customer');
    await expect(block).toBeVisible();
    await expect(block).toContainText('1 Market St');
  }, after: async (page) => {
    await closeOrderDetail(page);
    await openArea(page, 'Settings');
    await page.getByTestId('settings-nav-store').click();
    await page.getByTestId('settings-default-customer-field').click();
    await page.getByTestId('customer-picker-option-guest').click();
    await expect(page.getByTestId('settings-default-customer-current')).toHaveText('Guest');
  } },
  { id: '10.3.8', title: 'Store order sheet Customer block', state: "The store sheet scrolled past Payment to the Customer block with Grace Hopper's name, company and billing address, one line each (v2 or-3)", only: ['tablet'], reach: async (page) => {
    const order = await createStoreOnlyOrder(await adminToken(), 'E2E-3', `web-${crypto.randomUUID()}@example.com`,
      { first_name: 'Grace', last_name: 'Hopper', company: 'Hopper Systems', address_1: 'Nørregade 1', city: 'Copenhagen', postal_code: '1165', country_code: 'dk', phone: '+45 87 65 43 21' });
    await openArea(page, 'Orders');
    await openOrderRow(page, order.id);
    const sheet = page.getByTestId('store-order-detail-sheet');
    await sheet.getByTestId('store-order-detail').evaluate(scroll => { scroll.scrollTop = scroll.scrollHeight; });
    await expect(sheet.getByTestId('store-order-detail-customer')).toBeVisible();
    await expect(sheet.getByTestId('store-order-detail-phone')).toHaveText('+45 87 65 43 21'); // 22s
    await expect(sheet.getByTestId('store-order-detail-billing')).toContainText(/Grace Hopper\s+Hopper Systems\s+Nørregade 1/);
  } },
  { id: '10.3.9', title: 'Order sheet meta line, till sale', state: `A till sale's Orders sheet: "Today · time · Store name · cashier" with the store name in the foreground colour and v2's POS badge at the line's end (v2 or-4)`, only: ['tablet'], reach: async (page) => {
    await sellBySku(page, ['E2E-1'], 10);
    await openArea(page, 'Orders');
    await page.getByRole('button', { name: /^Open order / }).first().click();
    await expect(page.getByTestId('order-detail-pos')).toBeVisible();
  } },
  { id: '10.3.9.1', title: 'Order sheet meta line, web order', state: "A web order's store sheet: the store name in the foreground colour and no POS badge (v2 or-4)", only: ['tablet'], reach: async (page) => {
    const order = await createStoreOnlyOrder(await adminToken(), 'E2E-3', `web-${crypto.randomUUID()}@example.com`);
    await openArea(page, 'Orders');
    await openOrderRow(page, order.id);
    const sheet = page.getByTestId('store-order-detail-sheet');
    await expect(sheet.getByTestId('order-detail-meta-emphasis')).toBeVisible();
    await expect(sheet.getByTestId('order-detail-pos')).toHaveCount(0);
  } },
  { id: '10.3.17', title: 'Order sheet item picture, web order', state: "A web order for a product with a Medusa thumbnail: the store sheet's item line shows the picture (v2 or-4)", only: ['tablet', 'phone'], reach: async (page) => {
    const undo = await picturesOn(page);
    try {
      const order = await createStoreOnlyOrder(await adminToken(), 'E2E-3', `web-${crypto.randomUUID()}@example.com`);
      await openArea(page, 'Orders');
      await openOrderRow(page, order.id);
      // The box keeps its size while the picture loads, so wait for the picture itself.
      const picture = page.getByTestId('store-order-detail-sheet').getByTestId('order-detail-line-image-0').locator('img');
      await expect.poll(() => picture.evaluate((img: HTMLImageElement) => img.complete ? img.naturalWidth : 0).catch(() => 0)).toBeGreaterThan(0);
    } finally {
      await undo();
    }
  } },
  { id: '10.3.14', title: 'Order sheet Sync, store order', state: 'A web order canceled in Medusa Admin while its sheet is open: Sync reads it again and the sheet turns to Cancelled (v2 orders View tab)', only: ['tablet', 'phone'], reach: async (page) => {
    const token = await adminToken();
    const order = await createStoreOnlyOrder(token, 'E2E-3', `web-${crypto.randomUUID()}@example.com`);
    await openArea(page, 'Orders');
    await openOrderRow(page, order.id);
    const sheet = page.getByTestId('store-order-detail-sheet');
    await expect(sheet.getByTestId('order-detail-status')).not.toHaveText(/cancel/i);
    const canceled = await fetch(`${backend}/admin/orders/${order.id}/cancel`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    if (!canceled.ok) throw new Error(`cancel ${canceled.status}`);
    await sheet.getByTestId('order-detail-sync').click();
    await expect(sheet.getByTestId('order-detail-status')).toHaveText(/cancel/i);
  } },
  { id: '10.3.15', title: 'Order sheet Sync, store out of reach', state: "Sync pressed while the store does not answer: \"Couldn't refresh this order.\" over the sheet, whose copy stays (v2 orders View tab)", only: ['tablet', 'phone'], reach: async (page) => {
    const order = await createStoreOnlyOrder(await adminToken(), 'E2E-3', `web-${crypto.randomUUID()}@example.com`);
    await openArea(page, 'Orders');
    await openOrderRow(page, order.id);
    await page.route(`**/admin/orders/${order.id}?**`, (route) => route.abort());
    const sheet = page.getByTestId('store-order-detail-sheet');
    await sheet.getByTestId('order-detail-sync').click();
    await expect(sheet.getByTestId('store-order-sync-failed')).toBeVisible();
  } },
  { id: '10.3.15s', title: 'Order sheet Sync on this till\'s own sale, store out of reach', state: "A synced till sale keeps v2's Sync beside Refund; pressed while the store does not answer: \"Couldn't refresh this order.\" over the sheet, whose copy stays (v2 or-4)", only: ['tablet', 'phone'], reach: async (page, size) => {
    await sell(page, size, 'E2E-3');
    await openArea(page, 'Orders');
    await page.getByRole('button', { name: /^Open order / }).first().click();
    const sheet = page.getByTestId('order-detail-sheet');
    await expect(sheet.getByText(/ · #\d+/).first()).toBeVisible({ timeout: 30_000 });
    await page.waitForLoadState('networkidle');
    await page.route(/\/admin\/orders\/order_/, (route) => route.abort());
    await sheet.getByTestId('order-detail-sync').click();
    await expect(sheet.getByTestId('order-sync-failed')).toBeVisible();
    await page.unroute(/\/admin\/orders\/order_/); // The rows after this one read orders too.
  } },
  { id: '10.3.9.2', title: 'Order sheet item lines', state: "A till sale of two E2E-2 and one E2E-3: each line's SKU chip and unit price beside its total, under the name on a phone (v2 or-4)", only: ['tablet', 'phone'], reach: async (page, size) => {
    await sell(page, size, 'E2E-2', 'E2E-2', 'E2E-3');
    await openArea(page, 'Orders');
    await page.getByRole('button', { name: /^Open order / }).first().click();
    await expect(page.getByTestId('order-detail-line-sku-1')).toBeVisible();
    await expect(page.getByTestId('order-detail-line-price-1')).toBeVisible();
  } },
  // A4: a sale another till rang (a second browser context, so another device with no pos_orders of its own) is a store
  // order on this till, with the till's client id: its payment reads Paid, then Paid in full, as the till sale's sheet.
  { id: '10.3.11', title: 'Order sheet Refunds section', state: "A synced refund on the till sheet's Refunds section: the card is headed Refund # and the store's refund id, the negative amount on the right (v2 or-3 refunds section)", only: ['tablet'], reach: async (page, size) => {
    // One E2E-2 sold and refunded with a reason, as row 13.1; E2E-2's stock is put back. The sheet is reopened until the
    // store's copy carries the refund, so the card shows the store's reference instead of a pending card.
    const token = await adminToken();
    const start = await inventoryLevel(token, 'E2E-2');
    const sheet = page.getByTestId('order-detail-sheet');
    try {
      await sell(page, size, 'E2E-2');
      await expectSalesSynced(page);
      await openArea(page, 'Orders');
      await page.getByRole('button', { name: /^Open order / }).first().click();
      await expect(sheet.getByTestId('order-detail-refund')).toBeVisible({ timeout: 15_000 });
      await sheet.getByTestId('order-detail-refund').click();
      await refundInModal(page, { reason: 'Strap too small' });
      await closeOrderDetail(page);
    } finally {
      const now = await inventoryLevel(token, 'E2E-2');
      if (now.stockedQuantity !== start.stockedQuantity) await setInventoryLevel(token, start.inventoryItemId, start.locationId, start.stockedQuantity);
    }
    await page.getByRole('button', { name: /^Open order / }).first().click();
    const title = sheet.getByTestId('order-refunds-card-0-title');
    await expect(title).toHaveText(/^Refund #\S+$/, { timeout: 15_000 });
    // 22u: a refund made moments ago reads as v2's relative age.
    await expect(sheet.getByTestId('order-refunds-card-0-date')).toHaveText(/ago$/);
    await sheet.getByTestId('order-refunds').scrollIntoViewIfNeeded();
  } },
  // 27a: v2's refund sheet: a full-height panel on the right. Nothing is refunded here.
  { id: '10.3.11b', title: 'Order sheet, partially refunded', state: "Two E2E-2 sold, one refunded: the badge at the top of the sheet reads Partially refunded", only: ['tablet'], reach: async (page, size) => {
    // Two E2E-2 sold and one and refunded with a reason, as row 13.1; E2E-2's stock is put back. The sheet is reopened until the
    // store's copy carries the refund, so the card shows the store's reference instead of a pending card.
    const token = await adminToken();
    const start = await inventoryLevel(token, 'E2E-2');
    const sheet = page.getByTestId('order-detail-sheet');
    try {
      await sell(page, size, 'E2E-2', 'E2E-2');
      await expectSalesSynced(page);
      await openArea(page, 'Orders');
      await page.getByRole('button', { name: /^Open order / }).first().click();
      await expect(sheet.getByTestId('order-detail-refund')).toBeVisible({ timeout: 15_000 });
      await sheet.getByTestId('order-detail-refund').click();
      await refundInModal(page, { units: 1, reason: 'Strap too small' });
      await closeOrderDetail(page);
    } finally {
      const now = await inventoryLevel(token, 'E2E-2');
      if (now.stockedQuantity !== start.stockedQuantity) await setInventoryLevel(token, start.inventoryItemId, start.locationId, start.stockedQuantity);
    }
    await page.getByRole('button', { name: /^Open order / }).first().click();
    const title = sheet.getByTestId('order-refunds-card-0-title');
    await expect(title).toHaveText(/^Refund #\S+$/, { timeout: 15_000 });
    // 22u: a refund made moments ago reads as v2's relative age.
    await expect(sheet.getByTestId('order-refunds-card-0-date')).toHaveText(/ago$/);
    await expect(sheet.getByText('Partially refunded', { exact: true })).toBeVisible();
  } },
  // 27a: v2's refund sheet: a full-height panel on the right. Nothing is refunded here.
  { id: '10.3.18', title: 'Refund panel', state: "Refund on a synced till sale: the form in a full-height right-hand panel, one unit chosen, its buttons in view (v2 orders/refund.tsx)", reach: async (page, size) => {
    await sell(page, size, 'E2E-2');
    await expectSalesSynced(page);
    await openArea(page, 'Orders');
    await page.getByRole('button', { name: /^Open order / }).first().click();
    const refund = page.getByTestId('order-detail-sheet').getByTestId('order-detail-refund');
    await expect(refund).toBeVisible({ timeout: 15_000 });
    await refund.click();
    const panel = page.getByTestId('refund-modal');
    await chooseRefundQuantity(panel.getByTestId(/^refund-qty-/).first(), 1);
    await expect(panel.getByTestId('refund-submit')).toBeInViewport({ ratio: 1 });
    const box = (await panel.boundingBox())!;
    const { width, height } = page.viewportSize()!;
    expect(box.width).toBeLessThanOrEqual(640);
    expect(Math.round(box.x + box.width)).toBe(width);
    expect(Math.round(box.height)).toBe(height);
  } },
  // 22t: v2's reprint of an unsynced sale says so on the slip, as its paid screen does (receipt/use-receipt-document.ts).
  { id: '10.3.12', title: 'Orders reprint, awaiting store', state: "A sale paid offline, reopened from Orders and reprinted: the slip says Awaiting store, not yet confirmed", only: ['tablet'], reach: async (page, size) => {
    await rows.find(row => row.id === '07f')!.reach(page, size);
    await page.getByRole('button', { name: 'New sale', exact: true }).click();
    await openArea(page, 'Orders');
    await page.getByRole('button', { name: /^Open order / }).first().click();
    const sheet = page.getByTestId('order-detail-sheet');
    await sheet.getByTestId('order-detail-receipt').click();
    await expect(sheet.getByTestId('order-detail-receipt-view')).toContainText('Awaiting store · not yet confirmed');
  } },
  { id: '10.3.10', title: "Store order sheet payments, another till's sale", state: "Another till's cash sale in this till's store sheet: the payment row with its Paid status and Paid in full (v2 or-3)", only: ['tablet'], reach: async (page) => {
    // Till B opens register-1 at the store, so this till closes its own session first (as 13b.8) and B's is closed
    // after; the next row's reset opens this till's register again.
    await closeRegister(page);
    const other = await page.context().browser()!.newContext({ baseURL: new URL(page.url()).origin, viewport: { width: 1280, height: 800 } });
    try {
      const tillB = await other.newPage();
      await signIn(tillB);
      await sellBySku(tillB, ['E2E-1'], 'exact');
      await expectSalesSynced(tillB);
    } finally {
      await other.close();
      await closeStoreRegister();
    }
    await openArea(page, 'Orders');
    await page.getByRole('button', { name: /^Open order / }).first().click();
    const sheet = page.getByTestId('store-order-detail-sheet');
    await expect(sheet.getByTestId('store-order-detail-paid-in-full')).toHaveText('Paid in full');
    await expect(sheet.getByText(/^Captured /)).toBeVisible();
  } },
  { id: '10.3.19', title: "Order sheet, Edit tab of this till's sale", state: "This till's own synced sale, Edit tab: the billing address with Edit, the store's address locked, Close in the ruled footer (v2 orders/edit/form.tsx)", reach: async (page, size) => {
    await sell(page, size, 'E2E-2');
    await expectSalesSynced(page);
    await openArea(page, 'Orders');
    await page.getByRole('button', { name: /^Open order / }).first().click();
    await page.getByTestId('order-detail-tab-edit').click();
    await expect(page.getByTestId('order-detail-edit-form')).toBeVisible();
    await expect(page.getByTestId('order-detail-edit-close')).toBeInViewport();
  } },
  { id: '10.3.20', title: 'Order sheet, Edit tab, the note', state: "This till's own synced sale, Edit tab after its note was saved: the Note row with the saved text (v2 orders/edit/form.tsx Customer Note)", reach: async (page, size) => {
    await rows.find(row => row.id === '10.3.19')!.reach(page, size);
    const note = page.getByTestId('order-detail-edit-form-note-input');
    await note.fill('Ring the side bell');
    await page.getByTestId('order-detail-edit-form-note-save').click();
    await expect(page.getByTestId('order-detail-edit-form-note-save')).toBeDisabled();
    await page.getByTestId('order-detail-tab-view').click();
    await expect(page.getByTestId('order-detail-note-text')).toHaveText('Ring the side bell');
    await page.getByTestId('order-detail-tab-edit').click();
    await expect(note).toHaveValue('Ring the side bell');
    await note.scrollIntoViewIfNeeded();
  } },
  { id: '10.3.10.1', title: "Store order sheet, Edit tab of another till's sale", state: "Another till's cash sale, Edit tab: the Cashier row with Set at the sale above the form and Close in the ruled footer (v2 orders/edit/form.tsx)", only: ['tablet'], reach: async (page, size) => {
    await rows.find(row => row.id === '10.3.10')!.reach(page, size);
    await page.getByTestId('store-order-tab-edit').click();
    await expect(page.getByTestId('store-order-edit-form')).toBeVisible();
    await expect(page.getByTestId('store-order-edit-cashier')).toBeVisible();
    await expect(page.getByTestId('store-order-edit-close')).toBeInViewport();
  } },
  { id: '10.3.10.2', title: 'Store order sheet, Edit tab, how it was paid', state: "Another till's cash sale, Edit tab scrolled to its end: the locked Payment row with Set at checkout (v2 orders/edit/form.tsx)", only: ['tablet', 'phone'], reach: async (page, size) => {
    await rows.find(row => row.id === '10.3.10')!.reach(page, size);
    await page.getByTestId('store-order-tab-edit').click();
    await page.getByTestId('store-order-edit-payment').scrollIntoViewIfNeeded();
    await expect(page.getByTestId('store-order-edit-payment')).toContainText('Set at checkout');
  } },
  { id: '10.3.10.3', title: 'Store order reprint, Email Receipt', state: "The reprint of another till's cash sale offers Email Receipt beside Print, and its dialog opens (v2 orders/edit/order-actions.tsx)", only: ['tablet', 'phone'], reach: async (page, size) => {
    await rows.find(row => row.id === '10.3.10')!.reach(page, size);
    const sheet = page.getByTestId('store-order-detail-sheet');
    await sheet.getByTestId('order-detail-receipt').click();
    await expect(sheet.getByTestId('store-order-receipt-view')).toBeVisible();
    await sheet.getByTestId('receipt-email-open').click();
    await expect(page.getByTestId('receipt-email-dialog')).toBeVisible();
  } },
  { id: '10.4', title: 'Order Settings', state: 'Order Settings open after Date Created was dragged above Status', only: ['desktop', 'tablet'], reach: async (page) => {
    await openArea(page, 'Orders');
    await page.getByTestId('orders-settings-button').click();
    const date = page.getByTestId('orders-settings-drag-date');
    await date.scrollIntoViewIfNeeded();
    const from = await date.boundingBox();
    const to = await page.getByTestId('orders-settings-drag-status').boundingBox();
    if (!from || !to) throw new Error('drag handles not laid out');
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 4, { steps: 10 });
    await page.mouse.up();
    await expect(page.getByTestId(/^orders-settings-drag-/).first()).toHaveAttribute('data-testid', 'orders-settings-drag-date');
  } },
  { id: '10.6', title: 'Orders footer', state: 'Orders after a sale, with "Showing x of y ⟳" pinned at the bottom', reach: async (page, size) => {
    await sell(page, size, 'E2E-3');
    await openArea(page, 'Orders');
    await expect(page.getByTestId('orders-count')).toBeVisible();
  } },
  { id: '10.7', title: 'Orders offline', state: 'Orders with the network off: "● Offline" before the search', reach: async (page) => {
    await openArea(page, 'Orders');
    await page.context().setOffline(true);
    await expect(page.getByTestId('orders-offline')).toBeVisible();
  } },
  { id: '10.8', title: 'Orders on a tablet, in the card', state: 'Orders with every column on: a till sale (Guest) and a web order whose customer is a chip; Total and › inside the card', only: ['tablet', 'desktop'], reach: async (page, size) => {
    await sell(page, size, 'E2E-3');
    const order = await createStoreOnlyOrder(await adminToken(), 'E2E-3', `web-${crypto.randomUUID()}@example.com`);
    await openArea(page, 'Orders');
    const card = page.getByTestId('orders-table-card');
    await expect(card).toBeVisible();
    await expect(card.getByTestId(`orders-row-${order.id}-customer-chip`)).toBeVisible();
    const row = card.getByTestId(`orders-row-${order.id}`);
    expect(await row.evaluate(node => node.getBoundingClientRect().right)).toBeLessThanOrEqual(page.viewportSize()!.width);
    expect(await page.getByTestId('orders-scroll').evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  } },
  // AUDIT 18: v2's orders/cells/actions.tsx makes the chevron the Open button for a mouse.
  { id: '10.17', title: 'Orders, one match', state: 'Orders searched down to one order: the table card still reaches the footer (v2 data-table surface)', only: ['desktop', 'tablet'], reach: async (page, size) => {
    await sell(page, size, 'E2E-2');
    await openArea(page, 'Orders');
    const first = page.getByTestId(/^orders-row-(?!day-)/).filter({ hasText: /#\d+/ }).first();
    await expect(first).toBeVisible();
    const reference = (await first.innerText()).match(/#(\d+)/)![1]!;
    await page.getByTestId('orders-search').fill(`#${reference}`);
    await expect(page.getByTestId('orders-count')).toHaveText(/^Showing 1 of/);
  } },
  { id: '10.18', title: 'Orders, next page loading', state: 'Load more pressed with the next page held: a spinner under the last row, above Load more (v2 list-footer)', only: ['desktop', 'phone'], reach: async (page, size) => {
    await sell(page, size, 'E2E-2');
    // The store says there is another page, and that page never answers.
    await page.route('**/admin/orders?**', async (route) => {
      const url = new URL(route.request().url());
      if (route.request().method() !== 'GET' || !url.searchParams.has('offset')) return route.continue();
      if (Number(url.searchParams.get('offset')) > 0) return;
      const response = await route.fetch();
      const body = await response.json() as { orders: unknown[]; count: number };
      await route.fulfill({ response, json: { ...body, count: body.orders.length + 15 } });
    });
    await openArea(page, 'Orders');
    await page.waitForLoadState('networkidle'); // before the held request, which would keep it from ever coming
    await page.getByTestId('orders-load-more').click();
    await expect(page.getByTestId('orders-loading-more')).toBeVisible();
    await page.getByTestId('orders-load-more').scrollIntoViewIfNeeded();
  } },
  { id: '10.15', title: 'Orders chevron opens on a mouse', state: 'Orders on a desktop with Actions shown: the pointer over the till sale\'s chevron, a button named Open order; the row itself is not a button (v2 cells/actions.tsx)', only: ['desktop'], reach: async (page, size) => {
    await sell(page, size, 'E2E-3');
    await openArea(page, 'Orders');
    const card = page.getByTestId('orders-table-card');
    const chevron = card.getByTestId(/^orders-row-.*-open$/).first();
    await expect(chevron).toHaveAccessibleName(/^Open order /);
    await expect(card.getByRole('button', { name: /^Open order / })).toHaveCount(await card.getByTestId(/^orders-row-.*-open$/).count());
    await chevron.hover();
  } },
  { id: '10.9', title: 'Order Settings, Customer Note', state: 'Order Settings open with the defaults: Customer Note on, after Billing Address (v2 or-3)', only: ['tablet'], reach: async (page) => {
    await openArea(page, 'Orders');
    await page.getByTestId('orders-settings-button').click();
    const toggle = page.getByTestId('orders-settings-column-note');
    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
  } },
  { id: '10.10', title: 'Orders with a Customer Note', state: "Orders with every default column on: a till sale with a note and a web order without one ('—'), inside the card (v2 or-1)", only: ['tablet'], reach: async (page, size) => {
    const note = 'Leave at the side door';
    await add(page, 'E2E-3');
    await page.getByTestId('cart-foot-more').click();
    await page.getByTestId('cart-foot-menu').getByRole('menuitem', { name: 'Order details', exact: true }).click();
    await page.getByPlaceholder('Order note', { exact: true }).fill(note);
    await page.getByTestId('cart-note-close').click();
    await cart(page, size);
    await sellBySku(page, [], 'exact');
    const order = await createStoreOnlyOrder(await adminToken(), 'E2E-3', `web-${crypto.randomUUID()}@example.com`);
    await openArea(page, 'Orders');
    const card = page.getByTestId('orders-table-card');
    await expect(card.getByTestId(`orders-row-${order.id}-note`)).toHaveText('—');
    await expect(card.getByTestId(/-note$/).filter({ hasText: note }).first()).toHaveText(note);
    const row = card.getByTestId(`orders-row-${order.id}`);
    expect(await row.evaluate(node => node.getBoundingClientRect().right)).toBeLessThanOrEqual(page.viewportSize()!.width);
    expect(await page.getByTestId('orders-scroll').evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  } },
  { id: '10.5r', title: 'Phone Orders row, refunded with a note', state: "A till sale with a note, refunded, on a 390 px phone: number · customer and the note icon, then status, short day and payment; the total over the refund at the chevron (v2 orders/row.tsx)", only: ['tablet'], reach: async (page, size) => {
    // Sold and refunded on the tablet (its cart has the note menu and the refund modal), then shot at the phone's width.
    const token = await adminToken();
    const start = await inventoryLevel(token, 'E2E-2');
    const sheet = page.getByTestId('order-detail-sheet');
    try {
      await add(page, 'E2E-2');
      await page.getByTestId('cart-foot-more').click();
      await page.getByTestId('cart-foot-menu').getByRole('menuitem', { name: 'Order details', exact: true }).click();
      await page.getByPlaceholder('Order note', { exact: true }).fill('Gift wrap, please');
      await page.getByTestId('cart-note-close').click();
      await cart(page, size);
      await sellBySku(page, [], 'exact');
      await expectSalesSynced(page);
      await openArea(page, 'Orders');
      await page.getByRole('button', { name: /^Open order / }).first().click();
      await expect(sheet.getByTestId('order-detail-refund')).toBeVisible({ timeout: 15_000 });
      await sheet.getByTestId('order-detail-refund').click();
      await refundInModal(page, { reason: 'Strap too small' });
      await closeOrderDetail(page);
    } finally {
      const now = await inventoryLevel(token, 'E2E-2');
      if (now.stockedQuantity !== start.stockedQuantity) await setInventoryLevel(token, start.inventoryItemId, start.locationId, start.stockedQuantity);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    const refunded = page.getByTestId('orders-table').getByTestId(/^orders-row-[^-]+.*-refunded$/).first();
    await expect(refunded).toHaveText(/^−/, { timeout: 15_000 });
    await expect(page.getByTestId('orders-table').getByTestId(/-note-icon$/).first()).toBeVisible();
  }, after: async (page) => { await page.setViewportSize({ width: 1024, height: 768 }); } },
  { id: '10.5s', title: 'Phone Orders, sorted by Total', state: 'Orders sorted by Total, lowest first, on the tablet, then the same list at 390 px: the phone rows keep that order and show no day headings (v2 orders table)', only: ['tablet'], reach: async (page, size) => {
    // The cheaper sale comes first, so newest first would list them the other way round.
    for (const sku of ['E2E-1', 'E2E-2']) await sell(page, size, sku);
    await openArea(page, 'Orders');
    await page.getByTestId('orders-sort-total').click();
    await expect(page.getByTestId('orders-sort-total-asc')).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByTestId('orders-sort-total')).toHaveCount(0);
    await expect(page.getByTestId('orders-table').getByTestId(/^orders-row-day-/)).toHaveCount(0);
  }, after: async (page) => {
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.getByTestId('orders-sort-date').click();
    await expect(page.getByTestId('orders-sort-date-asc')).toBeVisible();
    await page.getByTestId('orders-sort-date').click();
    await expect(page.getByTestId('orders-sort-date-desc')).toBeVisible();
  } },
  { id: '10.3.8.1', title: 'Orders: a long billing address in full', state: 'Orders with a web order whose billing address runs long (street, apartment, city, postcode): the Billing Address cell shows all of it, wrapped, no two-line cut (v2 or-1)', only: ['tablet', 'desktop'], reach: async (page) => {
    const order = await createStoreOnlyOrder(await adminToken(), 'E2E-3', `web-${crypto.randomUUID()}@example.com`,
      { first_name: 'Grace', last_name: 'Hopper', company: 'Hopper Systems', address_1: '127 Long Meadow Boulevard', address_2: 'Apartment 12B, Building C, Fourth Floor', city: 'Copenhagen', postal_code: '2100', country_code: 'dk' });
    await openArea(page, 'Orders');
    const row = page.getByTestId('orders-table').getByTestId(`orders-row-${order.id}`);
    await expect(row.getByTestId(`orders-row-${order.id}-billing`)).toContainText(/Fourth Floor.*Copenhagen.*2100/);
  } },
  { id: '10.11', title: 'Needs attention, billing read out', state: 'A sale sold without stock sits in Needs attention with its store order listed. With the row details read held off, Billing Address reads “—” and Customer Note shows no icon.',
    only: ['tablet'], reach: async (page, size) => {
    const token = await adminToken();
    const start = await inventoryLevel(token, 'E2E-4');
    const details = (url: URL) => url.pathname.endsWith('/admin/orders') && url.searchParams.has('id[]');
    try {
      await setInventoryLevel(token, start.inventoryItemId, start.locationId, 0);
      await page.route(details, route => route.request().method() === 'GET' ? route.abort() : route.continue());
      await sell(page, size, 'E2E-4');
      await openArea(page, 'Orders');
      const billing = page.getByTestId('orders-attention').getByTestId(/-billing$/).first();
      const billingId = (await billing.getAttribute('data-testid'))!;
      await expect(page.getByTestId(billingId.replace('orders-attention-row-', 'orders-row-'))).toHaveText('');
      await expect(billing).toHaveText('—');
      await expect(page.getByTestId(billingId.replace(/-billing$/, '-note'))).toHaveText('');
    } finally {
      await page.unroute(details);
      await setInventoryLevel(token, start.inventoryItemId, start.locationId, start.stockedQuantity);
    }
  }, after: async (page) => {
    // The shot needs the attention row; a reload keeps the unhandled sale and badges every later shot.
    const billing = page.getByTestId('orders-attention').getByTestId(/-billing$/).first();
    const billingId = (await billing.getAttribute('data-testid'))!;
    await page.getByTestId(billingId.replace(/-billing$/, '-handled')).click();
    await expect(page.getByTestId(billingId.replace(/-billing$/, ''))).toHaveCount(0);
    await expect(page.getByTestId('nav-item-orders-badge')).toHaveCount(0);
  } },
  { id: '10.12', title: 'Orders filtered by a status badge', state: "A till sale's Completed badge pressed: the Status pill reads Completed and the pending web order is gone (v2 or-1)",
    only: ['tablet'], reach: async (page, size) => {
    const commands = captureCommands<{ clientOrderId: string }>(page);
    await sell(page, size, 'E2E-3');
    await expect.poll(() => commands.length > 0 && commands.every(({ status }) => status === 'applied'), { timeout: 30_000 }).toBe(true);
    const web = await createStoreOnlyOrder(await adminToken(), 'E2E-3', `status-${crypto.randomUUID()}@example.com`);
    await openArea(page, 'Orders');
    const card = page.getByTestId('orders-table-card');
    const pending = card.getByTestId(`orders-row-${web.id}`);
    await expect(pending).toBeVisible();
    const chip = card.getByTestId(`orders-row-${commands[0]!.payload.clientOrderId}-status-chip`);
    await chip.and(page.getByLabel('Filter orders by Completed', { exact: true })).click();
    await expect(page.getByTestId('order-filter-status')).toContainText('Completed');
    await expect(pending).toHaveCount(0);
    await expect(chip).toBeVisible();
  } },
  { id: '10.0k', title: 'Orders on a phone: keyboard focus', state: 'Orders on a phone after ArrowDown twice: the second order carries the focus ring (Enter opens it), as the wide table', only: ['phone'], reach: async (page, size) => {
    await sell(page, size, 'E2E-2');
    await sell(page, size, 'E2E-2');
    await openArea(page, 'Orders');
    const table = page.getByTestId('orders-table');
    const rows = table.getByRole('button', { name: /^Open order / });
    await expect(rows.nth(1)).toBeVisible();
    await table.getByTestId(/^orders-row-day-/).first().click();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await expect(rows.nth(1)).toBeFocused();
  } },
  { id: '10.12.1', title: 'Orders, Status picker', state: 'The Status pill open: On hold listed among the statuses (v2 orders status filter)', only: ['tablet'], reach: async (page) => {
    await openArea(page, 'Orders');
    await page.getByTestId('order-filter-status').click();
    await expect(page.getByText('On hold', { exact: true })).toBeVisible();
  } },
  { id: '10.13', title: 'Order Settings, Receipt', state: 'Order Settings scrolled to its end: Receipt listed after Payment Method, off (v2 or-3, Receipt off at first)', only: ['tablet'], reach: async (page) => {
    await openArea(page, 'Orders');
    await page.getByTestId('orders-settings-button').click();
    const toggle = page.getByTestId('orders-settings-column-receipt');
    await toggle.scrollIntoViewIfNeeded();
    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
  } },
  { id: '10.13.1', title: 'Orders, Receipt column on', state: "Orders with Receipt turned on: a printer button on the till sale's row, after Total as in v2", only: ['tablet'], reach: async (page, size) => {
    await sell(page, size, 'E2E-2');
    await openArea(page, 'Orders');
    await page.getByTestId('orders-settings-button').click();
    await page.getByTestId('orders-settings-column-receipt').click();
    await expect(page.getByTestId('orders-settings-column-receipt')).toHaveAttribute('aria-checked', 'true');
    await page.getByTestId('orders-settings-close').click();
    await expect(page.getByTestId('orders-settings-sheet')).toBeHidden();
    await expect(page.getByTestId('orders-table-card').getByTestId(/-receipt-button$/).first()).toBeVisible();
  }, after: clearOrderColumns },
  // 30c: v2 names both icons on hover (orders/cells/receipt.tsx, orders/ui-settings).
  { id: '10.13.11', title: 'Orders, Receipt tooltip', state: "The till sale's printer button hovered: the Receipt tooltip", only: ['tablet'], keepPointer: true, reach: async (page, size) => {
    await rows.find(row => row.id === '10.13.1')!.reach(page, size);
    await page.getByTestId('orders-table-card').getByTestId(/-receipt-button$/).first().hover();
    await expect(page.getByRole('tooltip')).toHaveText('Receipt');
  }, after: clearOrderColumns },
  { id: '10.13.12', title: 'Orders, Order Settings tooltip', state: 'The Order Settings button hovered: its tooltip', only: ['tablet'], keepPointer: true, reach: async (page) => {
    await openArea(page, 'Orders');
    await page.getByTestId('orders-settings-button').hover();
    await expect(page.getByRole('tooltip')).toHaveText('Order Settings');
  } },
  { id: '10.13.2', title: 'Orders reprint from the Receipt column', state: "The till sale's printer button pressed: the sheet opens on the reprint, with Email Receipt, Download PDF, Print receipt and Back", only: ['tablet'], reach: async (page, size) => {
    await rows.find(row => row.id === '10.13.1')!.reach(page, size);
    await page.getByTestId('orders-table-card').getByTestId(/-receipt-button$/).first().click();
    const sheet = page.getByTestId('order-detail-sheet');
    await expect(sheet.getByTestId('order-detail-receipt-view')).toBeVisible();
    await expect(sheet.getByTestId('receipt-email-open')).toBeVisible();
  }, after: clearOrderColumns },
  // AUDIT 18: v2 (receipt/print-sheet.tsx) keeps Print and Close below the scrolling receipt, always in view.
  { id: '10.13.13', title: 'Orders reprint on a phone', state: "A till sale's reprint on a phone: the receipt scrolls above, Print receipt and Back stay in view below it", only: ['phone'], reach: async (page, size) => {
    await sell(page, size, 'E2E-2');
    await openArea(page, 'Orders');
    await page.getByRole('button', { name: /^Open order / }).first().click();
    const sheet = page.getByTestId('order-detail-sheet');
    await expect(sheet.getByText('Completed', { exact: true })).toBeVisible();
    await sheet.getByTestId('order-detail-receipt').click();
    await expect(sheet.getByTestId('order-detail-receipt-view-scroll')).toBeVisible();
    await expect(sheet.getByTestId('paid-print')).toBeInViewport();
    await expect(sheet.getByTestId('paid-new-sale')).toBeInViewport();
  } },
  { id: '10.13.3', title: "Orders reprint from a store order's Receipt button", state: "A web order's printer button pressed: the store order's sheet opens on its reprint, as v2's Receipt on every row (A3)", only: ['tablet'], reach: async (page, size) => {
    const web = await placeWebOrder(await adminToken(), 'E2E-2');
    await rows.find(row => row.id === '10.13.1')!.reach(page, size);
    const button = page.getByTestId('orders-table-card').getByTestId(`orders-row-${web.id}-receipt-button`);
    await expect(button).toBeVisible({ timeout: 30_000 });
    await button.click();
    await expect(page.getByTestId('store-order-detail-sheet').getByTestId('store-order-receipt-view')).toBeVisible();
  }, after: clearOrderColumns },
  // 22n: v2's Date Modified column, off at first (initial-settings.json date_modified_gmt). The web order is saved again in
  // Medusa, so its two dates can differ.
  { id: '10.13.8', title: 'Orders, Date Modified column on', state: 'Date Modified turned on in Order Settings: the column after Date Created, in the same format, for a store order (v2 orders date cell)', only: ['tablet'], reach: async (page) => {
    const order = await createStoreOnlyOrder(await adminToken(), 'E2E-3', `web-${crypto.randomUUID()}@example.com`);
    await admin('POST', `/admin/orders/${order.id}`, { metadata: { capture: 'modified' } });
    await openArea(page, 'Orders');
    await page.getByTestId('orders-settings-button').click();
    const toggle = page.getByTestId('orders-settings-column-dateModified');
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await toggle.click();
    await page.getByTestId('orders-settings-close').click();
    await expect(page.getByTestId(`orders-row-${order.id}-dateModified`)).not.toHaveText('');
  }, after: clearOrderColumns },
  { id: '10.13.14', title: 'Orders, Date paid column on', state: 'Date paid turned on in Order Settings: a till sale shows its capture time, an unpaid web order is empty (v2 orders date_paid_gmt)', only: ['tablet'], reach: async (page, size) => {
    const commands = captureCommands<{ clientOrderId: string }>(page);
    await sell(page, size, 'E2E-3');
    await expect.poll(() => commands.length > 0 && commands.every(({ status }) => status === 'applied'), { timeout: 30_000 }).toBe(true);
    const web = await createStoreOnlyOrder(await adminToken(), 'E2E-3', `unpaid-${crypto.randomUUID()}@example.com`);
    await openArea(page, 'Orders');
    await page.getByTestId('orders-settings-button').click();
    const toggle = page.getByTestId('orders-settings-column-datePaid');
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await toggle.click();
    await page.getByTestId('orders-settings-close').click();
    await expect(page.getByTestId(`orders-row-${commands[0]!.payload.clientOrderId}-datePaid`)).not.toHaveText('');
    await expect(page.getByTestId(`orders-row-${web.id}-datePaid`)).toHaveText('');
  }, after: clearOrderColumns },
  // 23e: v2 lists Actions, the arrow that opens the order, among the columns; with it off a row press still opens it.
  { id: '10.13.9', title: 'Orders, Actions column off', state: 'Actions turned off in Order Settings: the rows end at Total with no arrow (v2 orders Actions column)', only: ['tablet'], reach: async (page, size) => {
    await sell(page, size, 'E2E-2');
    await openArea(page, 'Orders');
    const arrow = page.getByTestId('orders-table-card').getByTestId(/^orders-row-.*-actions$/);
    await expect(arrow.first()).toBeVisible();
    await page.getByTestId('orders-settings-button').click();
    const toggle = page.getByTestId('orders-settings-column-actions');
    await toggle.scrollIntoViewIfNeeded();
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await page.getByTestId('orders-settings-close').click();
    await expect(arrow).toHaveCount(0);
  }, after: clearOrderColumns },
  { id: '10.13.10', title: 'Orders, Total column off', state: 'Total turned off in Order Settings: the rows end at Payment Method and the arrow (v2 orders Total column)', only: ['tablet'], reach: async (page, size) => {
    await sellBySku(page, ['E2E-1'], 10);
    await openArea(page, 'Orders');
    await page.getByTestId('orders-settings-button').click();
    const toggle = page.getByTestId('orders-settings-column-total');
    await toggle.scrollIntoViewIfNeeded();
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await expect(page.getByTestId('orders-settings-column-totalPayment')).toHaveCount(0);
    await page.getByTestId('orders-settings-close').click();
    await expect(page.getByTestId('orders-settings-sheet')).toBeHidden();
    await expect(page.getByTestId('orders-table').getByRole('columnheader', { name: 'Total' })).toHaveCount(0);
  }, after: clearOrderColumns },
  { id: '10.13.7', title: 'Orders, Register chip pressed', state: "Orders with Register on and this till's chip pressed: the Register pill carries the till's name and the list is its sales (v2 orders Register cell)", only: ['tablet'], reach: async (page, size) => {
    await sell(page, size, 'E2E-2');
    await openArea(page, 'Orders');
    await page.getByTestId('orders-settings-button').click();
    await page.getByTestId('orders-settings-column-register').click();
    await expect(page.getByTestId('orders-settings-column-register')).toHaveAttribute('aria-checked', 'true');
    await page.getByTestId('orders-settings-close').click();
    await expect(page.getByTestId('orders-settings-sheet')).toBeHidden();
    const chip = page.locator('[data-testid^="orders-row-"][data-testid$="-register-chip"]').first();
    const till = await chip.innerText();
    await chip.click();
    await expect(page.getByTestId('order-filter-register')).toHaveText(till);
    await expect(chip).toBeVisible();
  }, after: clearOrderColumns },
  // 22l: v2's Total column has a Payment Method sub-option, off at first (initial-settings.json, orders/cells/total.tsx).
  { id: '10.13.4', title: 'Order Settings, Payment Method under Total', state: 'Order Settings scrolled to its end: Total with its own switch and handle, on, and an indented Payment Method switch, turned on (v2 or-3)', only: ['tablet'], reach: async (page) => {
    await openArea(page, 'Orders');
    await page.getByTestId('orders-settings-button').click();
    const toggle = page.getByTestId('orders-settings-column-totalPayment');
    await toggle.scrollIntoViewIfNeeded();
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
  }, after: clearOrderColumns },
  { id: '10.13.5', title: 'Orders, Payment Method under Total', state: "Orders with Payment Method under Total on: the till sale's Total shows its amount with Cash beneath (v2 orders Total cell)", only: ['tablet'], reach: async (page, size) => {
    await sell(page, size, 'E2E-2');
    await rows.find(row => row.id === '10.13.4')!.reach(page, size);
    await page.getByTestId('orders-settings-close').click();
    await expect(page.getByTestId('orders-settings-sheet')).toBeHidden();
    await expect(page.getByTestId('orders-table-card').getByTestId(/-total-payment$/).first()).toBeVisible();
  }, after: clearOrderColumns },
  // 22r: a column's display switches go away with it and keep their choices (v2 columns-form ColumnDisplayOptions).
  { id: '10.13.6', title: 'Order Settings, Customer off', state: 'Order Settings with Customer off: no Billing Address and Shipping Address switches under it; the separate address columns stay', only: ['tablet'], reach: async (page) => {
    await openArea(page, 'Orders');
    await page.getByTestId('orders-settings-button').click();
    await expect(page.getByTestId('orders-settings-column-customerBilling')).toBeVisible();
    await page.getByTestId('orders-settings-column-customer').click();
    await expect(page.getByTestId('orders-settings-column-customerBilling')).toHaveCount(0);
    await expect(page.getByTestId('orders-settings-column-customerShipping')).toHaveCount(0);
    await expect(page.getByTestId('orders-settings-column-billing')).toBeVisible();
  }, after: clearOrderColumns },
  { id: '11', title: 'Customers', state: 'Customers searched to Ada Lovelace', reach: async (page) => {
    const email = `ada-${crypto.randomUUID()}@example.com`;
    await customer(email);
    await openArea(page, 'Customers');
    await page.getByTestId('customers-search').fill(email);
    await expect(page.getByLabel(`Ada Lovelace, ${email}`, { exact: true })).toBeVisible();
  } },
  { id: '11.1', title: 'Customers, load failed', state: 'Customers when the customer list request fails; Retry shown', reach: async (page) => {
    const customers = (url: URL) => url.pathname.endsWith('/admin/customers');
    await page.route(customers, route => route.request().method() === 'GET' ? route.abort() : route.continue());
    try {
      await openArea(page, 'Customers');
      await expect(page.getByTestId('customers-retry')).toBeVisible();
    } finally {
      await page.unroute(customers);
    }
  } },
  { id: '11.7', title: 'Add customer, optional details', state: 'Add Customer from Customers: no Company field, and Company first of the three add buttons', reach: async (page) => {
    await openArea(page, 'Customers');
    await page.getByTestId('customers-add').click();
    await page.getByTestId('customer-add-company').scrollIntoViewIfNeeded();
    await expect(page.getByTestId('customer-add-shipping')).toBeVisible();
  } },
  { id: '11.7.1', title: 'Add customer, Company added', state: 'Add Customer after pressing Company: the empty Company field among the names, and two add buttons left', only: ['tablet', 'phone'], reach: async (page) => {
    await openArea(page, 'Customers');
    await page.getByTestId('customers-add').click();
    await page.getByTestId('customer-add-company').click();
    await expect(page.getByTestId('customer-add-company')).toHaveCount(0);
    await page.getByText('Company', { exact: true }).scrollIntoViewIfNeeded();
  } },
  { id: '11.8', title: 'Add customer, buttons in view', state: 'Add Customer from Customers with both addresses open and a refused email: the message, Cancel and Add Customer stay in view under the scrolling fields', reach: async (page) => {
    const email = `ada-${crypto.randomUUID()}@example.com`;
    await customer(email);
    await openArea(page, 'Customers');
    await page.getByTestId('customers-add').click();
    await page.getByTestId('customer-add-billing').click();
    await page.getByTestId('customer-add-shipping').click();
    await page.getByPlaceholder('email@example.com').fill(email);
    await page.getByTestId('customer-save').click();
    await page.waitForLoadState('networkidle');
    await expect(page.getByTestId('customer-save')).toBeInViewport({ ratio: 1 });
    await expect(page.getByTestId('customer-cancel')).toBeInViewport({ ratio: 1 });
  } },
  { id: '11.8.1', title: 'Add customer from the cart, buttons in view', state: "The cart's Add Customer dialog with both addresses open: Cancel and Add Customer stay in view", only: ['tablet', 'phone'], reach: async (page, size) => {
    await cart(page, size);
    await page.getByTestId('cart-add-menu').click();
    await page.getByTestId('cart-add-new-customer').click();
    await page.getByTestId('customer-add-billing').click();
    await page.getByTestId('customer-add-shipping').click();
    await expect(page.getByTestId('customer-save')).toBeInViewport({ ratio: 1 });
    await expect(page.getByTestId('customer-cancel')).toBeInViewport({ ratio: 1 });
  } },
  { id: '11.9', title: 'Customers, Add tooltip', state: 'The add button hovered: its tooltip', only: ['tablet'], keepPointer: true, reach: async (page) => {
    await openArea(page, 'Customers');
    await page.getByTestId('customers-add').hover();
    await expect(page.getByRole('tooltip')).toHaveText('Add new customer');
  } },
  { id: '11.9.1', title: 'Customers, Customer Settings tooltip', state: 'The Customer Settings button hovered: its tooltip', only: ['tablet'], keepPointer: true, reach: async (page) => {
    await openArea(page, 'Customers');
    await page.getByTestId('customers-settings-button').hover();
    await expect(page.getByRole('tooltip')).toHaveText('Customer Settings');
  } },
  { id: '11.13', title: 'Customers, sorted by ID', state: 'Customers with the ID column on, sorted by it from its heading: the arrow on ID, lowest first', only: ['desktop', 'tablet'], reach: async (page) => {
    const tag = crypto.randomUUID().slice(0, 8);
    const ids: string[] = [];
    for (const name of ['ada', 'ben', 'cal']) ids.push(await customer(`${name}-${tag}@example.com`));
    const key = `medusapos.customer-columns.${backend.replace(/\/+$/, '')}`;
    await page.evaluate(key => localStorage.setItem(key, JSON.stringify({ avatar: true, id: true, firstName: true,
      lastName: true, email: true, billing: false, shipping: false, createdAt: false })), key);
    try {
      await page.reload();
      await openArea(page, 'Customers');
      await page.getByTestId('customers-search').fill(tag);
      await expect(page.getByTestId(/^customer-row-(?!.*-open$)/)).toHaveCount(3);
      await page.getByTestId('customers-sort-id').click();
      await expect(page.getByTestId('customers-sort-id-asc')).toBeVisible();
      await expect(page.getByTestId(/^customer-row-(?!.*-open$)/).first()).toHaveAttribute('data-testid', `customer-row-${[...ids].sort()[0]}`);
    } finally { await page.evaluate(key => localStorage.removeItem(key), key); }
  } },
  { id: '11.2', title: 'Customer Settings', state: 'Customer Settings open with Email dragged above First Name', only: ['desktop', 'tablet'], reach: async (page) => {
    await openArea(page, 'Customers');
    await page.getByTestId('customers-settings-button').click();
    await page.addInitScript((key) => {
      if (sessionStorage.getItem('capture-11.2-restored')) return;
      localStorage.removeItem(key); sessionStorage.setItem('capture-11.2-restored', '1');
    }, `medusapos.customer-column-order.${backend.replace(/\/+$/, '')}`);
    const email = page.getByTestId('customers-settings-drag-email');
    await email.scrollIntoViewIfNeeded();
    const from = await email.boundingBox();
    const to = await page.getByTestId('customers-settings-drag-firstName').boundingBox();
    if (!from || !to) throw new Error('drag handles not laid out');
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 4, { steps: 10 });
    await page.mouse.up();
    await expect(page.getByTestId(/^customers-settings-drag-/).nth(2)).toHaveAttribute('data-testid', 'customers-settings-drag-email');
  } },
  { id: '11.3', title: 'Customers, shipping address shown', state: 'Customers searched to a customer with a default shipping address', only: ['desktop', 'tablet'], reach: async (page) => {
    const email = `shipping-${crypto.randomUUID()}@example.com`;
    const id = await customer(email);
    await admin('POST', `/admin/customers/${id}/addresses`, { address_1: '1 Old St', city: 'London', postal_code: 'N1 1AA',
      country_code: 'gb', is_default_shipping: true });
    await openArea(page, 'Customers');
    await page.getByTestId('customers-settings-button').click();
    await page.addInitScript((key) => {
      if (sessionStorage.getItem('capture-11.3-restored')) return;
      localStorage.removeItem(key); sessionStorage.setItem('capture-11.3-restored', '1');
    }, `medusapos.customer-columns.${backend.replace(/\/+$/, '')}`);
    await page.getByTestId('customers-settings-column-shipping').click();
    await page.getByTestId('customers-settings-close').click();
    await page.getByTestId('customers-search').fill(email);
    await expect(page.getByTestId(`customer-cell-${id}-shipping`).getByText('1 Old St')).toBeVisible();
  } },
  { id: '11.4', title: 'Customers no match', state: 'Customers searched to a name no customer has; heads and the foot stay', reach: async (page) => {
    await openArea(page, 'Customers');
    await page.getByTestId('customers-search').fill('zzz-no-such-customer');
    await expect(page.getByTestId('customers-clear-search')).toBeVisible();
  } },
  { id: '11.5', title: 'Customers, scrolled to the end while the next page loads', state: 'Sixty customers, scrolled to the end of the first fifty: the headings stay (desktop, tablet) and a small loader sits under the last row; page two held back (30d; v2 data-table list-footer)', reach: async (page) => {
    await sixtyCustomers();
    await page.route(customersPage(url => Number(url.searchParams.get('offset')) > 0), () => {});
    await openArea(page, 'Customers');
    await expect(page.getByTestId(/^customer-row-(?!.*-open$)/)).toHaveCount(50);
    await page.waitForLoadState('networkidle'); // before the held request, which would keep it from ever coming
    const list = page.getByTestId('customers-list');
    await list.evaluate(node => { node.scrollTop = node.scrollHeight; });
    await expect(page.getByTestId('customers-loading-more')).toBeVisible();
    await list.evaluate(node => { node.scrollTop = node.scrollHeight; });
    const heading = page.getByTestId('customers-table').getByText('Email', { exact: true });
    if (await heading.count()) expect((await heading.boundingBox())!.y).toBeLessThan((await list.boundingBox())!.y + 48);
  }, after: dropSixty },
  { id: '11.6', title: 'Customers, a changed search pending', state: 'A search typed over listed customers, its answer held back: the rows stay, dimmed, under a thin line (30d; v2 list-frame)', reach: async (page) => {
    await sixtyCustomers();
    await page.route(customersPage(url => !!url.searchParams.get('q')), () => {});
    await openArea(page, 'Customers');
    await expect(page.getByTestId(/^customer-row-(?!.*-open$)/)).toHaveCount(50);
    await page.waitForLoadState('networkidle'); // before the held request, which would keep it from ever coming
    await page.getByTestId('customers-search').fill('ada');
    await expect(page.getByTestId('customers-searching-line')).toBeVisible();
    await expect(page.getByTestId(/^customer-row-(?!.*-open$)/)).toHaveCount(50);
  }, after: dropSixty },
  { id: '11.10', title: 'Customers on a tablet, every column on', state: 'Customers with every column switched on, searched to one customer; the › inside the card', only: ['tablet'], reach: async (page) => {
    const email = `ada-${crypto.randomUUID()}@example.com`;
    const id = await customer(email);
    const key = `medusapos.customer-columns.${backend.replace(/\/+$/, '')}`;
    try {
      await page.evaluate(key => localStorage.setItem(key, JSON.stringify({ avatar: true, id: true, firstName: true,
        lastName: true, email: true, billing: true, shipping: true, createdAt: true })), key);
      await page.reload();
      await openArea(page, 'Customers');
      await page.getByTestId('customers-search').fill(email);
      const row = page.getByTestId(`customer-row-${id}`);
      await expect(row).toBeVisible();
      expect(await row.evaluate(node => node.getBoundingClientRect().right)).toBeLessThanOrEqual(page.viewportSize()!.width);
    } finally { await page.evaluate(key => localStorage.removeItem(key), key); }
  } },
  { id: '11.11', title: 'Cart Edit customer sheet, Tax ID', state: "The cart chip's Edit customer sheet with a per-sale Tax ID row: EU VAT, DE123456789, DE (m5; v2 cti-1)", only: ['tablet'], reach: async (page, size) => {
    const email = `ada-${crypto.randomUUID()}@example.com`;
    await customer(email);
    await cart(page, size);
    await page.getByRole('button', { name: 'Customer: Guest', exact: true }).click();
    await page.getByTestId('customer-dropdown-search').fill(email);
    await page.getByLabel(`Ada Lovelace, ${email}`, { exact: true }).click();
    await page.getByRole('button', { name: 'Edit Customer Address', exact: true }).click();
    await page.getByTestId('customer-form-tax-ids-add').click();
    await page.getByTestId('customer-form-tax-ids-0-type').click();
    await page.getByTestId('customer-form-tax-ids-0-type-eu_vat').click();
    await page.getByTestId('customer-form-tax-ids-0-value').fill('DE123456789');
    const country = page.getByTestId('customer-form-tax-ids-0-country');
    await country.fill('DE');
    await country.press('Tab');
    await page.getByTestId('customer-form-tax-ids-0').scrollIntoViewIfNeeded();
  } },
  { id: '11.12', title: 'Receipt Tax ID', state: "A paid cash sale for Ada Lovelace with a per-sale EU VAT DE123456789: the Standard receipt prints \"VAT ID: DE123456789\" under the Customer line (TU 6.19.0, #1045; v2 cti-1)", only: ['tablet'], reach: async (page, size) => {
    await rows.find(row => row.id === '11.11')!.reach(page, size);
    const dialog = page.getByTestId('customer-address-dialog');
    await dialog.getByLabel('City', { exact: true }).fill('Berlin');
    await dialog.getByTestId('customer-save').click();
    await expect(dialog).toBeHidden();
    await addE2E1(page);
    await cart(page, size);
    await page.getByTestId('cart-checkout').click();
    await page.getByTestId('tender-quick-exact').click();
    await page.getByTestId('tender-take').click();
    await completeSale(page);
    const line = page.getByTestId('paid-receipt').getByTestId('receipt-customer-tax-id');
    await expect(line).toHaveText('VAT ID: DE123456789');
    await line.scrollIntoViewIfNeeded();
  } },
  { id: '12', title: 'Products', state: 'Products area', reach: async (page) => {
    await openArea(page, 'Products');
    await expect(page.getByTestId('products-footer')).toBeVisible();
  } },
  { id: '12.20', title: 'Products, no match', state: 'Products area: “watch” with In Stock and On Sale on', only: ['tablet'], reach: async (page) => {
    await openArea(page, 'Products');
    const products = page.getByRole('main', { name: 'Products' });
    await products.getByTestId('products-search').fill('watch');
    await products.getByTestId('filter-chip-group-stock').click();
    await page.getByTestId('filter-chip-group-stock-in_stock').click();
    await products.getByTestId('filter-chip-onSale').click();
    await expect(products.getByTestId('products-no-match')).toBeVisible();
    await expect(products.getByTestId('products-no-match')).toContainText('In Stock, On Sale');
  } },
  { id: '12.21', title: 'Products, phone sliders', state: 'Products area on a phone: the sliders button beside the search', only: ['phone'], reach: async (page) => {
    await openArea(page, 'Products');
    await expect(page.getByTestId('products-list')).toBeVisible();
    await expect(page.getByTestId('products-settings-button')).toBeVisible();
  } },
  // AUDIT 30: v2's phone row opens the product from a press anywhere on it, not only the chevron.
  { id: '12.45', title: 'Products, Tags picker', state: 'Products area with the Tags picker open: 320 px wide, the search box focused (v2 combobox)', only: ['desktop', 'phone'], reach: async (page) => {
    await openArea(page, 'Products');
    await page.getByTestId('products-tags').click();
    await expect(page.getByTestId('products-tags-menu').getByRole('radio', { name: 'Organic', exact: true })).toBeVisible();
    await expect(page.getByTestId('products-tags-search')).toBeFocused();
  } },
  { id: '12.46', title: 'Products, sale price of a product with variations', state: "One of E2E product 4's two variations on sale at 3.00: the product's Sale price cell shows it (v2 variable sale price)", only: ['tablet'], reach: async (page) => {
    const undo = await saleOn('E2E-4B');
    try {
      await openArea(page, 'Products');
      await page.getByTestId('catalogue-sync').filter({ visible: true }).click();
      await page.getByTestId('products-search').fill('E2E product 4');
      await expect(page.getByTestId(/^product-sale-price-/).first()).toHaveText('€3.00');
    } finally {
      await undo();
    }
  } },
  { id: '12.47', title: 'Products, shop address tax', state: 'The footer tax chip open: the shop address, its tax rates and whether prices include tax (v2 tax-based-on)', reach: async (page) => {
    await openArea(page, 'Products');
    await page.getByTestId('products-tax-based-on').click();
    await expect(page.getByText('Tax based on: Shop address', { exact: true })).toBeVisible();
  } },
  { id: '12.42', title: 'Products, phone row press', state: 'Products area on a phone: E2E product 1 pressed on its name, its product sheet open (v2 p1-2)', only: ['phone'], reach: async (page) => {
    await openArea(page, 'Products');
    await page.getByTestId('products-list').getByText('E2E product 1', { exact: true }).click();
    await expect(page.getByTestId('product-edit-sheet').getByText('Edit E2E product 1', { exact: true })).toBeVisible();
  } },
  { id: '12.22', title: 'Products, phone settings', state: 'Product Settings open on a phone: Image, Variations, Restore and Close', only: ['phone'], reach: async (page) => {
    await openArea(page, 'Products');
    await page.getByTestId('products-settings-button').click();
    await expect(page.getByTestId('products-settings-column-image')).toBeVisible();
  } },
  { id: '12.22.2', title: 'Products, Barcode column', state: 'Products area with the Barcode column on: a 13-digit code readable in its input, and a resize handle', only: ['desktop', 'tablet'], reach: async (page) => {
    await openArea(page, 'Products');
    await page.getByTestId('products-settings-button').click();
    await page.getByTestId('products-settings-column-barcode').click();
    await page.getByTestId('products-settings-close').click();
    await expect(page.getByTestId('product-table-resize-barcode')).toBeAttached();
  }, after: async (page) => {
    await page.getByTestId('products-settings-button').click();
    await page.getByTestId('products-settings-restore').click();
  } },
  { id: '12.23', title: 'Products, phone Image off', state: 'Products area on a phone with Image off: rows without thumbnails', only: ['phone'], reach: async (page) => {
    await openArea(page, 'Products');
    await page.addInitScript((key) => {
      if (sessionStorage.getItem('capture-12.23-restored')) return;
      localStorage.removeItem(key); sessionStorage.setItem('capture-12.23-restored', '1');
    }, `medusapos.products-area-columns.${backend.replace(/\/+$/, '')}`);
    await page.getByTestId('products-settings-button').click();
    await page.getByTestId('products-settings-column-image').click();
    await page.getByTestId('products-settings-close').click();
    await expect(page.getByTestId('products-settings-sheet')).toBeHidden();
  } },
  { id: '12.24.9', title: 'Products, a variable product opened', state: 'Products area: E2E product 4, which has two variations, opened: Regular Price is a dash (v2 p1-3-edit-variable-product).', only: ['tablet'], reach: async (page) => {
    await openArea(page, 'Products');
    await page.getByTestId('products-search').fill('E2E product 4');
    await page.getByRole('button', { name: 'Open product', exact: true }).first().click();
    await expect(page.getByTestId('product-edit-sheet-row-basePrice')).toContainText('—');
  } },
  { id: '12.29.1', title: 'Products, two categories at once', state: 'Products area: the Category list open with Food and Drinks ticked, the pill reads "Food +1" and the table lists the products of both.', reach: async (page) => {
    await openArea(page, 'Products');
    await page.getByTestId('products-categories').click();
    const list = page.getByTestId('products-categories-menu');
    for (const name of ['Food', 'Drinks']) await list.getByRole('checkbox', { name, exact: true }).click();
    await expect(page.getByTestId('products-categories')).toHaveText('Food +1');
  }, after: async (page) => { await page.keyboard.press('Escape'); await page.getByTestId('products-categories-remove').click(); } },
  { id: '12.24.12', title: 'Products, a search that finds a variation', state: 'Products area searched for the SKU E2E-4B: its product is open on the variation found, a search for the product by name leaves it closed', reach: async (page) => {
    await openArea(page, 'Products');
    const open = page.locator('[data-testid^="product-variations-"][aria-expanded="true"]');
    await page.getByTestId('products-search').fill('E2E product 4');
    await expect(page.getByText('E2E product 4', { exact: true }).filter({ visible: true }).first()).toBeVisible();
    await expect(open).toHaveCount(0);
    await page.getByTestId('products-search').fill('E2E-4B');
    await expect(page.locator('[data-testid^="product-row-"]')).toHaveCount(2);
  } },
  { id: '12.24.11', title: 'Products, a product with ten sizes', state: 'A product of ten sizes open in place, the tenth chosen and its list opened again: no search box, and the list has scrolled to the chosen size (v2 variations/filters.tsx)', reach: async (page) => {
    const { shipping_profiles: [profile] } = await admin('GET', '/admin/shipping-profiles?type=default&order=created_at&limit=1');
    const { products: [seeded] } = await admin('GET', '/admin/products?handle=e2e-1&fields=sales_channels.id');
    const sizes = ['34', '35', '36', '37', '38', '39', '40', '41', '42', '43'];
    const found = (await admin('GET', '/admin/products?handle=capture-shoe&fields=id')).products[0];
    if (!found) await admin('POST', '/admin/products', { title: 'Capture shoe', handle: 'capture-shoe', status: 'published', shipping_profile_id: profile.id,
      sales_channels: [{ id: seeded.sales_channels[0].id }], options: [{ title: 'Size', values: sizes }],
      variants: sizes.map(size => ({ title: size, sku: `SHOE-${size}`, manage_inventory: false, options: { Size: size }, prices: [{ currency_code: 'eur', amount: 60 }] })) });
    await page.reload();
    await openArea(page, 'Products');
    await page.getByTestId('products-search').fill('Capture shoe');
    await page.getByRole('button', { name: /variations, Capture shoe$/ }).click({ timeout: 45_000 });
    const chip = page.getByTestId('products-place-options').getByRole('button', { name: /^Size/ }).first();
    await chip.click();
    await expect(page.getByRole('radio')).toHaveCount(10);
    await expect(page.getByRole('radio').first()).toBeFocused();
    await page.getByRole('radio', { name: '43', exact: true }).click();
    if (await page.getByRole('radio').count()) await page.keyboard.press('Escape');
    await expect(page.getByRole('radio')).toHaveCount(0);
    await chip.click();
    await expect(page.getByRole('radio', { name: '43', exact: true })).toBeFocused();
    await expect(page.getByRole('radio', { name: '43', exact: true })).toBeInViewport({ ratio: 1 });
  }, after: async () => {
    const [shoe] = (await admin('GET', '/admin/products?handle=capture-shoe&fields=id')).products;
    if (shoe) await admin('DELETE', `/admin/products/${shoe.id}`);
  } },
  { id: '12.24', title: 'Products, option chips in place', state: 'Products area, E2E product 4 open in place: the Variant chip with its check icon, Tags and Collections with folders appear in a band under the column heads on the tablet and above the list on the phone.',
    only: ['tablet', 'phone'], reach: async (page) => {
    await openArea(page, 'Products');
    await page.getByRole('button', { name: '2 variations, E2E product 4', exact: true }).click();
    await expect(page.getByTestId('products-place-options')).toBeVisible();
  } },
  { id: '12.24.10', title: 'Products, a search inside the open product', state: 'Products area searched for E2E-4B, then its product opened in place: the search is the first chip of a 48 px band, with a cross; the other variation is hidden until the cross is pressed (v2 variations/filters.tsx).',
    only: ['tablet', 'phone'], reach: async (page) => {
    await openArea(page, 'Products');
    await page.getByTestId('products-search').fill('E2E-4B');
    await page.getByRole('button', { name: /variations?, E2E product 4$/ }).click();
    await expect(page.getByTestId('products-place-search')).toBeVisible();
  } },
  // 22a: v2 closes the product in place when the search changes (products.tsx drill.search); restoring it does not reopen.
  { id: '12.24.1', title: 'Products, search closes the product in place', state: 'Products area: E2E product 4 opened in place, then E2E-1 typed in the search: the list of matching products shows, with no Products back link or option chips (v2 p1-1).',
    only: ['tablet', 'phone'], reach: async (page) => {
    await openArea(page, 'Products');
    await page.getByRole('button', { name: '2 variations, E2E product 4', exact: true }).click();
    await expect(page.getByTestId('products-place')).toBeVisible();
    await page.getByRole('main', { name: 'Products' }).getByTestId('products-search').fill('E2E-1');
    await expect(page.getByTestId('products-place')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Open product', exact: true }).first()).toBeVisible();
  } },
  { id: '12.25', title: 'Products settings, Variations', state: 'Products area Product Settings open: the joined Variations control above Columns',
    only: ['desktop', 'tablet'], reach: async (page) => {
    await openArea(page, 'Products');
    await page.getByTestId('products-settings-button').click();
    await expect(page.getByTestId('products-settings-variations-list')).toBeVisible();
  } },
  { id: '12.26', title: 'Products, stock count edit', state: "Products area searched for E2E-1: on the tablet its Stock cell is open for edit with the store's count read; on a phone the rows stay read-only",
    only: ['tablet', 'phone'], reach: async (page, size) => {
    await openArea(page, 'Products');
    await page.getByRole('main', { name: 'Products' }).getByTestId('products-search').fill('E2E-1');
    if (size !== 'phone') {
      const stock = page.locator('[data-testid^="product-edit-stockOnHand-"]').first();
      await stock.click();
      await expect(page.getByTestId(/^product-edit-stock-busy-/)).toHaveCount(0);
      await expect(stock).toHaveText(/^\d+$/);
    } else {
      await expect(page.getByTestId('products-list')).toBeVisible();
    }
  } },
  // AUDIT 30: v2's cells/barcode.tsx, an input in the Barcode column for a login that may edit the variant.
  { id: '12.44', title: 'Products, barcode edit', state: "Products area with the Barcode column on: E2E product 1's barcode typed into E2E product 2, refused in Medusa's words", only: ['desktop', 'tablet'], reach: async (page) => {
    await openArea(page, 'Products');
    await page.getByTestId('products-settings-button').click();
    for (const id of ['stockStatus', 'salePrice', 'barcode']) await page.getByTestId(`products-settings-column-${id}`).click();
    await page.getByTestId('products-settings-close').click();
    const row = page.locator('[data-testid^="product-row-"]').filter({ hasText: 'E2E product 2' });
    const input = row.getByTestId('product-edit-barcode');
    await input.click();
    await expect(row.getByTestId('product-edit-busy')).toHaveCount(0);
    await input.fill('2000000000011');
    await input.press('Enter');
    await expect(row.getByTestId('product-edit-notice')).toBeVisible();
  } },
  { id: '12.27', title: 'Product sheet, Sync', state: 'E2E product 1 open from the Products area after a Sync from its foot; the sheet stays open', reach: async (page) => {
    await openArea(page, 'Products');
    await page.getByRole('main', { name: 'Products' }).getByTestId('products-search').fill('E2E-1');
    await page.getByRole('button', { name: 'Open product', exact: true }).first().click();
    const sync = page.getByTestId('product-edit-sheet').getByTestId('product-sheet-sync');
    await sync.click();
    await expect(sync).toBeEnabled();
    await expect(page.getByTestId('product-edit-sheet')).toBeVisible();
  } },
  { id: '12.48', title: 'Product sheet, stock edit', state: "E2E product 1's sheet with the keypad of its Stock quantity open, the store's count read (v2 p1-2)", reach: async (page) => {
    await openArea(page, 'Products');
    await page.getByRole('main', { name: 'Products' }).getByTestId('products-search').fill('E2E-1');
    await page.getByRole('button', { name: 'Open product', exact: true }).first().click();
    const sheet = page.getByTestId('product-edit-sheet');
    await sheet.getByTestId('product-edit-stockOnHand').click();
    await expect(sheet.getByTestId('product-edit-busy')).toHaveCount(0);
    await expect(page.getByTestId('product-edit-stockOnHand-value')).toHaveText(/^\d+$/);
  } },
  { id: '12.50', title: 'Product sheet, name and categories', state: "E2E product 1's sheet with a new name typed and not saved: its Save beside it, then SKU, Status and the categories to tick (v2 product form)", reach: async (page) => {
    await openArea(page, 'Products');
    await page.getByRole('main', { name: 'Products' }).getByTestId('products-search').fill('E2E-1');
    await page.getByRole('button', { name: 'Open product', exact: true }).first().click();
    const sheet = page.getByTestId('product-edit-sheet');
    await sheet.getByTestId('product-edit-sheet-input-name').fill('E2E product 1, new name');
    await expect(sheet.getByTestId('product-edit-sheet-save-name')).toBeEnabled();
    await expect(sheet.getByTestId('product-edit-sheet-busy')).toHaveCount(0);
  } },
  { id: '12.28', title: 'Products, date columns', state: 'Products area with Date Created and Date Modified turned on (Regular price, Sale price and Stock status off to make room)', only: ['desktop'], reach: async (page) => {
    await openArea(page, 'Products');
    await page.addInitScript((key) => {
      if (sessionStorage.getItem('capture-12.28-restored')) return;
      localStorage.removeItem(key); sessionStorage.setItem('capture-12.28-restored', '1');
    }, `medusapos.products-area-columns.${backend.replace(/\/+$/, '')}`);
    await page.getByTestId('products-settings-button').click();
    for (const id of ['stockStatus', 'regularPrice', 'salePrice', 'dateCreated', 'dateModified']) await page.getByTestId(`products-settings-column-${id}`).click();
    await page.getByTestId('products-settings-close').click();
    await expect(page.getByTestId('product-table-sort-dateCreated')).toBeVisible();
  } },
  // 22g: v2's variable-image.tsx opens a variable product's variation rows from its thumbnail (Expanded rows mode).
  { id: '12.30', title: 'Products, image opens variations', state: "Products area in Expanded rows: E2E product 4's image pressed, its two variant rows listed under it (v2 p1-1)",
    only: ['tablet'], reach: async (page) => {
    await openArea(page, 'Products');
    await page.getByTestId('products-settings-button').click();
    await page.getByTestId('products-settings-variations-popover').click();
    await page.getByTestId('products-settings-x').click();
    await page.getByTestId(/^product-image-toggle-/).first().click();
    await expect(page.getByTestId(/^product-image-toggle-/).first()).toHaveAttribute('aria-expanded', 'true');
  }, after: async (page) => {
    // Later Products rows open E2E product 4 in place, the default.
    await page.getByTestId('products-settings-button').click();
    await page.getByTestId('products-settings-variations-list').click();
    await page.getByTestId('products-settings-x').click();
  } },
  // AUDIT 30: v2's variable-product-row/variations/footer.tsx ends an expanded product with "Showing n of m".
  { id: '12.43', title: 'Products, phone expanded variations count', state: 'Products on a phone, E2E product 4 expanded: its two variations, then "Showing 2 of 2" under the last one (v2 variations footer)', only: ['phone'], reach: async (page) => {
    await openArea(page, 'Products');
    await page.getByTestId('products-settings-button').click();
    await page.getByTestId('products-settings-variations-popover').click();
    await page.getByTestId('products-settings-x').click();
    await page.getByRole('button', { name: '2 variations, E2E product 4', exact: true }).click();
    await expect(page.getByTestId(/^products-variations-showing-/)).toHaveText('Showing 2 of 2');
  }, after: async (page) => {
    await page.getByRole('button', { name: '2 variations, E2E product 4', exact: true }).click();
    await page.getByTestId('products-settings-button').click();
    await page.getByTestId('products-settings-variations-list').click();
    await page.getByTestId('products-settings-x').click();
  } },
  { id: '12.39', title: 'Products, expanded rows filtered by an option', state: "Products area in Expanded rows: value B pressed on E2E product 4: only that variation is listed under it, with the option's pill (v2 variable product row)",
    only: ['tablet', 'phone'], reach: async (page, size) => {
    await openArea(page, 'Products');
    await page.getByTestId('products-settings-button').click();
    await page.getByTestId('products-settings-variations-popover').click();
    await page.getByTestId('products-settings-x').click();
    if (size === 'phone') { // A phone row has no attribute links: the opened product's chip filters it.
      await page.getByRole('button', { name: '2 variations, E2E product 4', exact: true }).click();
      await page.getByTestId(/^product-option-filters-/).getByRole('button').first().click();
      await page.getByTestId(/-value-/).filter({ hasText: /^B$/ }).first().click();
    } else await page.getByTestId(/^product-option-.*-B$/).first().click();
    await expect(page.getByRole('button', { name: '1 of 2 variations, E2E product 4', exact: true })).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByTestId(/^product-option-filters-/)).toBeVisible();
  }, after: async (page) => {
    await page.getByTestId('products-settings-button').click();
    await page.getByTestId('products-settings-variations-list').click();
    await page.getByTestId('products-settings-x').click();
  } },
  // 27d: v2 opens a variation's own sheet from its row's chevron (products/table/rows.tsx).
  { id: '12.35', title: 'Variation sheet', state: "E2E product 4 opened in place, then the chevron of its variation B: the sheet named for the variation, with its own SKU and price",
    reach: async (page) => {
    const variantId = await variantIdBySku(await adminToken(), 'E2E-4B');
    await openArea(page, 'Products');
    await page.getByRole('button', { name: '2 variations, E2E product 4', exact: true }).click();
    await page.getByTestId(`product-open-${variantId}`).click();
    const sheet = page.getByTestId('product-edit-sheet');
    await expect(sheet.getByText(/^Edit E2E product 4 · /)).toBeVisible();
    await expect(sheet.getByTestId('product-edit-sheet-input-sku')).toHaveValue('E2E-4B');
    expect(new URL(page.url()).searchParams.get('variantId')).toBe(variantId);
  } },
  { id: '12.49', title: 'Variation sheet, JSON', state: "Variation B's sheet on its JSON tab after a copy the browser refused: the variation's own record, a copy button on each node, Could not copy under it (v2 p1-5)",
    reach: async (page) => {
    const variantId = await variantIdBySku(await adminToken(), 'E2E-4B');
    await openArea(page, 'Products');
    await page.getByRole('button', { name: '2 variations, E2E product 4', exact: true }).click();
    await page.getByTestId(`product-open-${variantId}`).click();
    await page.getByTestId('product-edit-sheet-tabs-tab-json').click();
    const json = page.getByTestId('product-edit-sheet-tabs-json');
    await expect(json.getByText('"E2E-4B"')).toBeVisible();
    await expect(json.getByText('"E2E-4"')).toHaveCount(0);
    const copy = page.getByTestId('product-edit-sheet-tabs-json-copy-root');
    // Headless Chromium has no clipboard permission: a stand-in keeps the first copy and refuses the second.
    await page.evaluate(() => { const copied: string[] = []; Object.assign(window, { copied });
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { if (copied.push(text) > 1) throw new Error('refused'); } } }); });
    await copy.click();
    expect(JSON.parse(await page.evaluate(() => (window as unknown as { copied: string[] }).copied[0]!)).id).toBe(variantId);
    await copy.click();
    await expect(page.getByTestId('product-edit-sheet-json-copy-error')).toBeInViewport();
  } },
  { id: '12.38', title: 'Products, Product Settings tooltip', state: 'The Product Settings button hovered: its tooltip', only: ['tablet'], keepPointer: true, reach: async (page) => {
    await openArea(page, 'Products');
    await page.getByTestId('products-settings-button').hover();
    await expect(page.getByRole('tooltip')).toHaveText('Product Settings');
  } },
  { id: '12.31', title: 'Products, stock status press', state: 'Products area searched to E2E-1, its In Stock status pressed: the stock filter reads In Stock and the search stays (v2 status-filter-cell)', only: ['tablet'], reach: async (page) => {
    await openArea(page, 'Products');
    const area = page.getByRole('main', { name: 'Products' });
    await area.getByTestId('products-search').fill('E2E-1');
    await area.getByRole('button', { name: 'Filter by In Stock' }).first().click();
    await expect(area.getByTestId('product-filter-bar')).toContainText('In Stock');
    await expect(area.getByTestId('products-search')).toHaveValue('E2E-1');
  }, after: async (page) => {
    await page.reload();
    await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
  } },
  { id: '12.32', title: 'Products, sorted by Stock', state: 'Products area sorted by Stock from its heading, lowest count first, by number (v2 products table stock sort)', only: ['tablet'], reach: async (page) => {
    await openArea(page, 'Products');
    const area = page.getByRole('main', { name: 'Products' });
    await area.getByTestId('product-table-sort-stock').click();
    await expect(area.getByTestId('product-table-sort-stock-asc')).toBeVisible();
  }, after: async (page) => {
    const area = page.getByRole('main', { name: 'Products' });
    await area.getByTestId('product-table-sort-name').click();
    await expect(area.getByTestId('product-table-sort-name-asc')).toBeVisible();
  } },
  { id: '12.36', title: 'Phone Products, sorted by Name descending', state: 'Products area sorted by Product, Z first, on the tablet, then the same list at 390 px: the phone rows keep that order (v2 products table)', only: ['tablet'], reach: async (page) => {
    await openArea(page, 'Products');
    const area = page.getByRole('main', { name: 'Products' });
    await area.getByTestId('product-table-sort-name').click();
    await expect(area.getByTestId('product-table-sort-name-desc')).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(area.getByTestId('product-table-sort-name')).toHaveCount(0);
  }, after: async (page) => {
    await page.setViewportSize({ width: 1024, height: 768 });
    const area = page.getByRole('main', { name: 'Products' });
    // From descending the heading goes to unsorted, then ascending.
    await area.getByTestId('product-table-sort-name').click();
    await expect(area.getByTestId('product-table-sort-name-desc')).toHaveCount(0);
    await area.getByTestId('product-table-sort-name').click();
    await expect(area.getByTestId('product-table-sort-name-asc')).toBeVisible();
  } },
  // AUDIT 30: v2 keeps the table's headings over its skeleton rows while the products load. The store never answers here.
  { id: '12.37', title: 'Products, loading', state: 'Products area right after Clear and Refresh, before the store answers: skeleton rows under the table\'s own headings; a phone keeps the plain lines', only: ['tablet', 'phone'], reach: async (page) => {
    await openArea(page, 'Products');
    await expect(page.getByTestId('products-loading')).toHaveCount(0);
    await page.route('**/admin/products?**', () => {});
    await page.getByTestId('catalogue-sync').filter({ visible: true }).click({ delay: 700 });
    await page.getByTestId('catalogue-clear-refresh').click();
    await expect(page.getByTestId('products-loading')).toBeVisible();
  }, after: (page) => page.unroute('**/admin/products?**') },
  // 23b: v2's image cell draws the whole photo (contain) in an 80px high box. E2E product 2's picture is made tall here.
  { id: '12.33', title: 'Products, whole photos', state: 'Products area: the photos are whole, the tall one of E2E product 2 included, 80px high in the Image column; products with no photo show the grey picture artwork of v2. Phone rows keep the small square (v2 p1-1)',
    only: ['tablet', 'phone'], reach: async (page) => {
    const undo = await picturesOn(page);
    try {
      await page.route('https://images.e2e.test/E2E-2.svg', route => route.fulfill({ contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="60" height="140"><rect width="60" height="140" fill="#dfe6ee"/><circle cx="30" cy="18" r="12" fill="#e8892b"/><circle cx="30" cy="122" r="12" fill="#2f8f6b"/></svg>' }));
      await page.getByTestId('catalogue-sync').click();
      for (const n of [2, 3, 5]) await expect(page.getByTestId(`product-tile-E2E product ${n}`).locator('img')).toBeVisible();
      await openArea(page, 'Products');
      await expect(page.getByTestId(/^product-image-(?!placeholder|toggle)/)).toHaveCount(3);
    } finally {
      await undo();
    }
  } },
  // AUDIT 30: v2 explains a price the login may not edit. The store's own answer is replaced by a clear no.
  { id: '12.41', title: 'Products, editing not allowed', state: 'A login that may not edit products rests on a Regular price: the figure is greyed and the tooltip says who can grant it', only: ['tablet'], keepPointer: true, reach: async (page) => {
    await page.route('**/tally/v1/permissions', (route) => route.fulfill({ json: { permissions: { editProducts: false } } }));
    await openArea(page, 'Products');
    await page.getByRole('main', { name: 'Products' }).getByTestId(/^product-regular-price-/).first().hover();
    await expect(page.getByRole('tooltip')).toContainText('permission to edit products');
  }, after: (page) => page.unroute('**/tally/v1/permissions') },
  // AUDIT 30: v2 counts the variants with exactly the scanned code, not the rows that contain it.
  { id: '12.40', title: 'Products, code scanned', state: 'Products area after a wedge scan of E2E-4: the table lists that product with E2E-4B too, and the toast says 1 product matches', only: ['tablet', 'phone'], reach: async (page) => {
    await openArea(page, 'Products');
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await wedgeScan(page, 'E2E-4', { enter: true });
    await expect(page.getByTestId('scan-toast').filter({ visible: true })).toContainText('1 product matches');
    await expect(page.getByRole('main', { name: 'Products' }).getByTestId('products-search')).toHaveValue('E2E-4');
  } },
  // 22d: v2's Category cell filters by the pressed name. E2E product 1 is put in Drinks and Food for the row, and Food (its
  // second name) is pressed; the after hook puts it back in Drinks alone and forgets the stored category.
  { id: '12.29', title: 'Products, category name pressed', state: 'Products area after pressing Food, the second category of E2E product 1 (in Drinks and Food): the Category pill reads Food and only Food rows show', only: ['tablet'], reach: async (page) => {
    const [variant] = (await admin('GET', '/admin/product-variants?limit=1&sku[]=E2E-1&fields=id,product_id')).variants;
    const { product_categories: categories } = await admin('GET', '/admin/product-categories?limit=50&fields=id,name');
    const id = (name: string) => categories.find((category: { name: string }) => category.name === name).id;
    await admin('POST', `/admin/products/${variant.product_id}`, { categories: [{ id: id('Drinks') }, { id: id('Food') }], metadata: { capture_category: '1' } });
    await page.getByTestId('catalogue-sync').click();
    await openArea(page, 'Products');
    const cell = page.getByTestId(`product-category-${variant.id}-${id('Food')}`);
    await expect(page.getByTestId(`product-row-${variant.id}`)).toContainText('Drinks, Food');
    await cell.click();
    await expect(page.getByTestId('products-categories')).toHaveText('Food');
    await expect(page.getByTestId(`product-row-${variant.id}`)).toBeVisible();
  }, after: async () => {
    const [variant] = (await admin('GET', '/admin/product-variants?limit=1&sku[]=E2E-1&fields=id,product_id')).variants;
    const { product_categories: categories } = await admin('GET', '/admin/product-categories?limit=50&fields=id,name');
    const drinks = categories.find((category: { name: string }) => category.name === 'Drinks').id;
    await admin('POST', `/admin/products/${variant.product_id}`, { categories: [{ id: drinks }], metadata: { capture_category: '' } });
  } },
  // 22w: every column has a switch, Product and Actions too; Product's display switches go away with it (v2 columns-form).
  { id: '12.34', title: 'Products settings, Product and Actions off', state: 'Product Settings with Product and Actions off: no SKU, Barcode and Attributes switches under Product, and the table behind has neither column', only: ['tablet'], reach: async (page) => {
    await openArea(page, 'Products');
    await page.getByTestId('products-settings-button').click();
    await page.getByTestId('products-settings-column-name').click();
    await page.getByTestId('products-settings-column-actions').click();
    await expect(page.getByTestId('products-settings-product-sku')).toHaveCount(0);
    await expect(page.getByTestId('product-table-head-name')).toHaveCount(0);
    await expect(page.getByTestId('product-table-head-actions')).toHaveCount(0);
  }, after: async (page) => {
    await page.getByTestId('products-settings-restore').click();
  } },
  { id: '13', title: 'Reports', state: 'Reports after a sale', reach: async (page, size) => {
    await sell(page, size, 'E2E-2');
    await openArea(page, 'Reports');
    await expect(page.getByTestId('sales-filters')).toBeVisible();
  } },
  { id: '13.7', title: 'Reports: Print summary sheet', state: 'Print summary pressed after a sale: the Sales summary sheet with its scope line, the document preview and Print summary, as v2', only: ['tablet', 'desktop'], reach: async (page, size) => {
    await sell(page, size, 'E2E-2');
    await openArea(page, 'Reports');
    await page.getByTestId('reports-print-summary').click();
    const sheet = page.getByTestId('receipt-dialog');
    await expect(sheet.getByTestId('reports-summary-sheet-scope')).toContainText('Today');
    await expect(page.frameLocator('[data-testid="reports-summary-preview"]').locator('h2')).toHaveText('Sales summary');
  } },
  // AUDIT 17: v2's print-scope.ts names the period with its dates, the register, the cashier and the status.
  { id: '13.7.1', title: 'Reports: Print summary, this week and a cashier', state: "Print summary pressed with This Week and the signed-in cashier chosen: the scope line reads 'This Week · its dates · All registers · the cashier · All orders'", reach: async (page, size) => {
    await sell(page, size, 'E2E-2');
    await openArea(page, 'Reports');
    await page.getByTestId('sales-filter-period').click();
    await page.getByTestId('sales-filter-period-thisWeek').click();
    await page.getByTestId('sales-filter-cashier').click();
    await page.getByTestId(/^sales-filter-cashier-option-.+@/).first().click();
    await page.getByTestId('reports-print-summary').click();
    await expect(page.getByTestId('receipt-dialog').getByTestId('reports-summary-sheet-scope')).toHaveText(/^This Week · .+ · All registers · [^@]+ · All orders$/);
  } },
  // AUDIT 17: the category filter is v2's menu chip (reports/bar.tsx), tinted while it narrows the report.
  { id: '13.8', title: 'Reports: Top products by category', state: 'Top products narrowed to Food: the tinted category chip with its x, and its menu open with Food ticked', only: ['tablet', 'phone'], reach: async (page, size) => {
    await sell(page, size, 'E2E-3');
    await openArea(page, 'Reports');
    await page.getByTestId('card-products-open').click();
    const chip = page.getByTestId('report-sheet').getByTestId('report-sheet-category');
    await chip.click();
    await page.getByRole('radio', { name: 'Food', exact: true }).click();
    await expect(page.getByTestId('report-sheet-category-clear')).toBeVisible();
    await chip.click();
    await expect(page.getByRole('radio', { name: 'Food', exact: true })).toBeChecked();
  } },
  { id: '13b', title: 'Closure history', state: 'Closures view after a close', reach: async (page) => {
    await closeRegister(page);
    await openArea(page, 'Reports');
    await page.getByTestId('register-strip-open-closures').click();
    await expect(page.getByTestId('closures-view')).toBeVisible();
  } },
  { id: '13b.6', title: 'Closure history: columns', state: 'Closures view after an exact close and a close €2.00 short',
    only: ['tablet', 'phone'], reach: async (page) => {
    await closeRegister(page);
    await openRegister(page, '100.00', true, false);
    const cash = await startClose(page);
    const count = page.getByTestId('register-count');
    await count.getByTestId('count-amount').fill((Number(cash) - 2).toFixed(2));
    await count.getByTestId('count-close').click();
    await expect(page.getByTestId('closure-sheet')).toBeVisible();
    await page.getByTestId('closure-done').click();
    await expect(page.getByTestId('closure-sheet')).toHaveCount(0);
    await openArea(page, 'Reports');
    await page.getByTestId('register-strip-open-closures').click();
    await expect(page.getByTestId('closures-view')).toBeVisible();
    await expect(page.getByTestId(/^closure-row-.+-result$/).filter({ hasText: /^Short$/ }).first()).toBeVisible();
  } },
  { id: '13c', title: 'Closure recount', state: "Recount sheet over a closure's store panel", reach: async (page) => {
    await closeRegister(page);
    await openArea(page, 'Reports');
    await page.getByTestId('register-strip-open-closures').click();
    const row = (await page.getByTestId(/^closure-row-.+-title$/).first().getAttribute('data-testid'))!.replace(/-title$/, '');
    // Until the store has the closure, a press opens the till's own sheet, which has no Recount.
    await expect(page.getByTestId(`${row}-unsynced`)).toHaveCount(0);
    await page.getByTestId(`${row}-open`).click();
    await page.getByTestId('closure-panel-recount').click();
    await expect(page.getByTestId('recount-sheet')).toBeVisible();
  } },
  { id: '13b.7', title: 'Closure history: corrected', state: 'Closures view after a close and one recount: the newest closure shows the Corrected chip',
    only: ['tablet'], reach: async (page) => {
    await closeRegister(page);
    await openArea(page, 'Reports');
    await page.getByTestId('register-strip-open-closures').click();
    const newest = page.getByRole('row').filter({ has: page.getByTestId(/^closure-row-.+-title$/) }).first();
    const corrected = page.getByTestId(`${await newest.getAttribute('data-testid')}-corrected`);
    await newest.getByRole('button', { name: /^Recount closure #/ }).click();
    await page.getByTestId('closure-panel-recount').click();
    await expect(page.getByTestId('recount-sheet')).toBeVisible();
    await page.getByTestId('recount-tender-cash').fill('101.25');
    await page.getByTestId('recount-reason').fill('Capture recount');
    await page.getByTestId('recount-save').click();
    await expect(page.getByTestId(/^closure-panel-correction-\d+$/).filter({ hasText: 'Capture recount' })).toBeVisible();
    await expect(corrected).toHaveText('Corrected');
  } },
  { id: '13b.8', title: 'Closure history: store-judged', state: "Closures view after another till's closure: Exact. Cash activity agrees with the rows, using the store's €100.00, not the till's €105.00.",
    only: ['tablet'], reach: async (page) => {
    await closeRegister(page);
    const counter = await openStoreRegister('Counter till');
    await closeStoreRegister();
    const last = (await storeRegister()).counters!.lastClosureNumber;
    const closureId = await submitStoreClosure(counter, last + 1, 'register-1', { tillExpectedMinor: 10500 });
    await openArea(page, 'Reports');
    await page.getByTestId('register-strip-open-closures').click();
    await expect(page.getByTestId(`earlier-closure-${closureId}-result`)).toHaveText('Exact');
  } },
  { id: '13b.9', title: 'Closure history: closure detail', state: "Closures view after a close: the newest closure open in the store's panel with Print closure", reach: async (page) => {
    await closeRegister(page);
    await openArea(page, 'Reports');
    await page.getByTestId('register-strip-open-closures').click();
    await expect(page.getByTestId('closures-view')).toBeVisible();
    await page.getByRole('button', { name: /^Open closure #/ }).first().click();
    await expect(page.getByTestId('closure-panel')).toBeVisible();
  } },
  // A6: another till's closure, listed under Other tills today, opens in the same store panel as this till's own.
  { id: '13b.10', title: "Closure history: another till's closure detail", state: "Closures view after another till's closure: that closure open in the store's panel (no Print: this till doesn't hold it)",
    only: ['tablet'], reach: async (page) => {
    await closeRegister(page);
    const counter = await openStoreRegister('Counter till');
    await closeStoreRegister();
    const last = (await storeRegister()).counters!.lastClosureNumber;
    const closureId = await submitStoreClosure(counter, last + 1, 'register-1', { tillExpectedMinor: 10000 });
    await openArea(page, 'Reports');
    await page.getByTestId('register-strip-open-closures').click();
    await page.getByTestId(`earlier-closure-${closureId}-open`).click();
    await expect(page.getByTestId('closure-panel')).toBeVisible();
  } },
  { id: '13b.13', title: 'Closure history, cashier menu', state: 'Closures view with the cashier chip pressed: its menu opens over the page, the current choice ticked', reach: async (page) => {
    await closeRegister(page);
    await openArea(page, 'Reports');
    await page.getByTestId('register-strip-open-closures').click();
    await page.getByTestId('closures-cashier').click();
    await expect(page.getByTestId('closures-cashier-menu')).toBeVisible();
    await expect(page.getByTestId('closures-cashier-option-all')).toHaveAttribute('aria-checked', 'true');
  } },
  { id: '13b.14', title: 'Closure history, cashier chosen', state: 'Closures view with a cashier chosen: the chip is coloured, with an ✕ that clears it', reach: async (page) => {
    await closeRegister(page);
    await openArea(page, 'Reports');
    await page.getByTestId('register-strip-open-closures').click();
    await page.getByTestId('closures-cashier').click();
    await page.getByTestId(/^closures-cashier-option-(?!all$)/).first().click();
    await expect(page.getByTestId('closures-cashier-menu')).toHaveCount(0);
    await expect(page.getByTestId('closures-cashier-remove')).toBeVisible();
  } },
  { id: '13b.12', title: 'Closure history, a page failed', state: 'Load more failed: the closures loaded stay, with the message and Retry alone', only: ['tablet', 'phone'], reach: async (page) => {
    await closeRegister(page);
    // The store answers the first page as holding more, and fails the next one.
    await page.route(/\/tally\/v1\/registers\/[^/]+\/closures\?/, async (route) => {
      if (new URL(route.request().url()).searchParams.has('before')) return route.fulfill({ status: 500, json: {} });
      const answer = await route.fetch();
      return route.fulfill({ response: answer, json: { ...await answer.json(), more: true } });
    });
    await openArea(page, 'Reports');
    await page.getByTestId('register-strip-open-closures').click();
    await page.getByTestId('earlier-closures-more').click();
    await expect(page.getByTestId('earlier-closures-error')).toBeVisible();
    await expect(page.getByTestId('earlier-closures-more')).toHaveCount(0);
    await page.getByTestId('earlier-closures-retry').scrollIntoViewIfNeeded();
  }, after: async (page) => { await page.unroute(/\/tally\/v1\/registers\/[^/]+\/closures\?/); } },
  { id: '13b.11', title: 'Closure history, offline', state: 'Closures view with the network off: the tabs have no session count, as earlier closures need a connection', reach: async (page) => {
    await openArea(page, 'Reports');
    await page.getByTestId('register-strip-open-closures').click();
    await expect(page.getByTestId('closures-count')).toBeVisible();
    await page.waitForLoadState('networkidle');
    await page.context().setOffline(true);
    await expect(page.getByTestId('earlier-closures-offline')).toBeVisible();
    await expect(page.getByTestId('closures-count')).toHaveCount(0);
  } },
  { id: '13b.15', title: 'Closure history, more to load', state: 'Closures view while the store holds closures not loaded yet: Sessions says so. On a phone the five figures wrap above the list', only: ['tablet', 'phone'], reach: async (page) => {
    await closeRegister(page);
    await page.route(/\/tally\/v1\/registers\/[^/]+\/closures\?/, async (route) => {
      const answer = await route.fetch();
      return route.fulfill({ response: answer, json: { ...await answer.json(), more: true } });
    });
    await openArea(page, 'Reports');
    await page.getByTestId('register-strip-open-closures').click();
    await expect(page.getByTestId('closures-stat-sessions-detail')).toHaveText(/^\d+ loaded · more to load$/);
  }, after: async (page) => { await page.unroute(/\/tally\/v1\/registers\/[^/]+\/closures\?/); } },
  // AUDIT 17: v2's closures-table.tsx day headings carry the full weekday and year; closure-stats.tsx greens an over.
  { id: '13b.16', title: 'Closure history, earlier day over', state: "Closures view with the store's closures moved three days back and one of them €2.00 over: the full date heads that day, and Discrepancy is green", reach: async (page) => {
    await closeRegister(page);
    const counter = await openStoreRegister('Counter till');
    await closeStoreRegister();
    const last = (await storeRegister()).counters!.lastClosureNumber;
    const closureId = await submitStoreClosure(counter, last + 1);
    const day = new Date(Date.now() - 3 * 86_400_000).toLocaleDateString('sv-SE');
    await page.route(/\/tally\/v1\/registers\/[^/]+\/closures\?/, async (route) => {
      const answer = await route.fetch();
      const body = await answer.json();
      return route.fulfill({ response: answer, json: { ...body, more: false, closures: body.closures
        .map((closure: { closureId: string }) => ({ ...closure, businessDay: day, counted: { cash: 10000 }, expected: { cash: 10000 }, variance: { cash: 0 },
          ...(closure.closureId === closureId ? { counted: { cash: 10200 }, variance: { cash: 200 } } : {}) })) } });
    });
    await openArea(page, 'Reports');
    await page.getByTestId('register-strip-open-closures').click();
    await expect(page.getByTestId(`earlier-closure-${closureId}-result`)).toHaveText('Over');
  }, after: async (page) => { await page.unroute(/\/tally\/v1\/registers\/[^/]+\/closures\?/); } },
  { id: '13.1', title: 'Reports refunds', state: 'Reports after a refunded sale', only: ['desktop'], reach: async (page, size) => {
    // The whole of the newest sale refunded from its Orders sheet, as e2e/reports.spec.ts does; E2E-2's stock is put back.
    const token = await adminToken();
    const start = await inventoryLevel(token, 'E2E-2');
    try {
      await sell(page, size, 'E2E-2');
      await expectSalesSynced(page);
      await openArea(page, 'Orders');
      await page.getByRole('button', { name: /^Open order / }).first().click();
      const sheet = page.getByTestId('order-detail-sheet');
      await expect(sheet.getByTestId('order-detail-refund')).toBeVisible({ timeout: 15_000 });
      await sheet.getByTestId('order-detail-refund').click();
      await refundInModal(page, { reason: 'capture refund' });
      await closeOrderDetail(page);
    } finally {
      const now = await inventoryLevel(token, 'E2E-2');
      if (now.stockedQuantity !== start.stockedQuantity) await setInventoryLevel(token, start.inventoryItemId, start.locationId, start.stockedQuantity);
    }
    await openArea(page, 'Reports');
    const card = page.getByTestId('card-refunds');
    await expect(card.getByTestId('card-refunds-figure')).toBeVisible();
    await expect(card.getByTestId('card-refunds-none')).toHaveCount(0, { timeout: 15_000 });
    await card.scrollIntoViewIfNeeded();
  } },
  { id: '13.2', title: 'Reports channels', state: 'The Channels sheet with its status line (orders and amount across every channel; this store has till orders only)', only: ['desktop'], reach: async (page) => {
    await openArea(page, 'Reports');
    await page.getByTestId('card-where-sold-open').click();
    await expect(page.getByTestId('report-sheet')).toBeVisible();
    await expect(page.getByTestId('report-sheet-status')).toBeVisible();
  } },
  { id: '13.3', title: 'Reports filters: an order left out', state: 'One order left out: the chip among the filter chips, the print button at the right end (a phone: its icon beside the period)', reach: async (page, size) => {
    await sell(page, size, 'E2E-2');
    await openArea(page, 'Reports');
    await page.getByTestId('card-orders-open').click();
    await page.getByTestId('report-sheet-tick').first().click();
    await page.getByTestId('report-sheet-close').click();
    await expect(page.getByTestId('sales-filters-chips').getByTestId('reports-orders-left-out')).toBeVisible();
    await expect(page.getByTestId('sales-filters-actions').getByTestId('reports-print-summary')).toBeVisible();
    await page.getByTestId('sales-filters').evaluate((node) => node.scrollIntoView({ block: 'center' }));
  }, after: async (page) => {
    await page.getByTestId('reports-orders-left-out-clear').click();
  } },
  { id: '13.3.1', title: 'Reports Orders: counted footer', state: 'The Orders report with one order unticked: the footer reads "n of m counted · the numbers follow", as v2', only: ['tablet', 'phone'], reach: async (page, size) => {
    await sell(page, size, 'E2E-2');
    await openArea(page, 'Reports');
    await page.getByTestId('card-orders-open').click();
    const status = page.getByTestId('report-sheet-status');
    await expect(status).toHaveText(/^(\d+) of \1 counted$/);
    await page.getByTestId('report-sheet-tick').first().click();
    await expect(status).toHaveText(/^\d+ of \d+ counted · the numbers follow$/);
  }, after: async (page) => {
    await page.getByTestId('report-sheet-tick').first().click();
    await expect(page.getByTestId('report-sheet-status')).toHaveText(/^(\d+) of \1 counted$/);
  } },
  { id: '13.4', title: 'Reports: failed export', state: 'The Orders report after an export the browser refused: "Export failed. Try again."', only: ['desktop', 'phone'], reach: async (page, size) => {
    await sell(page, size, 'E2E-2');
    await openArea(page, 'Reports');
    await page.getByTestId('card-orders-open').click();
    await page.evaluate(() => { URL.createObjectURL = () => { throw new Error('capture'); }; });
    await page.getByTestId('report-sheet-export').click();
    await expect(page.getByTestId('report-sheet-export-error')).toBeVisible();
  } },
  { id: '13.5', title: 'Reports: a report on a phone', state: 'The Orders report as a page in place of the Sales room, under the app header, with the way back to Sales', only: ['phone'], reach: async (page, size) => {
    await sell(page, size, 'E2E-2');
    await openArea(page, 'Reports');
    const open = page.getByTestId('card-orders-open');
    await open.scrollIntoViewIfNeeded();
    const top = (await open.boundingBox())!.y;
    await open.click();
    await expect(page.getByTestId('report-sheet-close')).toBeFocused();
    // Escape closes the menu over the report, then the report; the Sales room is where it was left.
    await page.getByRole('button', { name: 'Menu', exact: true }).click();
    await expect(page.getByTestId('nav-drawer-panel')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('nav-drawer-panel')).toHaveCount(0);
    await expect(page.getByTestId('report-sheet')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('report-sheet')).toHaveCount(0);
    expect(Math.abs((await open.boundingBox())!.y - top)).toBeLessThan(2);
    await open.click();
    await expect(page.getByTestId('report-sheet-title')).toBeInViewport();
  } },
  { id: '13.6', title: 'Reports: the orders checklist', state: 'The Orders report with one of two orders left out: its row is pale, and each row names its cashier', reach: async (page, size) => {
    await sell(page, size, 'E2E-2');
    await sell(page, size, 'E2E-1');
    await openArea(page, 'Reports');
    await page.getByTestId('card-orders-open').click();
    const rows = page.getByTestId('report-sheet-row');
    await expect(rows.first()).toContainText(/\d{1,2}:\d{2}( [AP]M)? · \S/);
    await expect(rows.first()).not.toContainText('Unknown');
    await page.getByTestId('report-sheet-tick').first().click();
    await expect(page.getByTestId('report-sheet-left-out')).toHaveText('1 left out');
    await expect(rows.first()).toHaveCSS('opacity', '0.5');
    await expect(rows.nth(1)).toHaveCSS('opacity', '1');
  }, after: async (page) => {
    await page.getByTestId('report-sheet-close').click();
    await page.getByTestId('reports-orders-left-out-clear').click();
  } },
  { id: '14a', title: 'Navigation (rail / header)', state: 'The Sale shell (a phone: its header)', reach: async (page) => {
    await expect(page.getByTestId('user-menu')).toBeVisible();
  } },
  { id: '14b', title: 'User menu', state: 'User sheet open', reach: async (page) => {
    await page.getByTestId('user-menu').click();
    await expect(page.getByTestId('cashier-sheet')).toBeVisible();
  } },
  { id: '14b.sales', title: 'User menu, sales today', state: "User sheet after two sales: Your sales today and its amount on one row, no sales-count line (v2 j1-3)", only: ['phone', 'tablet'], reach: async (page, size) => {
    await sell(page, size, 'E2E-2');
    await sell(page, size, 'E2E-2');
    await page.getByTestId('user-menu').click();
    await expect(page.getByTestId('cashier-sheet-sales-today')).toBeVisible();
    await expect(page.getByTestId('cashier-sheet-sales-count')).toHaveCount(0);
  } },
  // 26d: v2's header line is the store, the register and since when; a named cashier's login email is not on the sheet.
  { id: '14b.name', title: 'User menu, named cashier', state: "User sheet of a cashier with a name: the store and since when under it, no login email (v2 user-sheet)", only: ['tablet'], reach: async (page) => {
    const email = await page.evaluate(() => {
      const stored = localStorage.getItem('medusapos.session')!;
      localStorage.setItem('capture.session', stored);
      const session = JSON.parse(stored);
      localStorage.setItem('medusapos.session', JSON.stringify({ ...session, name: 'Sam Rivera' }));
      return session.email as string;
    });
    await page.reload();
    await page.getByTestId('user-menu').click();
    const sheet = page.getByTestId('cashier-sheet');
    await expect(sheet.getByText('Sam Rivera', { exact: true })).toBeVisible();
    await expect(sheet.getByTestId('cashier-sheet-description')).not.toContainText(email);
  }, after: async (page) => {
    await page.evaluate(() => {
      const stored = localStorage.getItem('capture.session');
      if (stored) localStorage.setItem('medusapos.session', stored);
      localStorage.removeItem('capture.session');
    });
    await page.reload();
  } },
  { id: '14b.offline', title: 'User menu, offline', state: 'User sheet open while offline', reach: async (page) => {
    await page.context().setOffline(true);
    await expect(headerState(page)).toHaveText('Offline');
    await page.getByTestId('user-menu').click();
    await expect(page.getByTestId('cashier-sheet')).toBeVisible();
  } },
  { id: '14b.hand', title: 'User menu, hand the till to', state: 'User sheet with two other cashiers recorded on this device', reach: async (page) => {
    await page.evaluate(() => {
      const { baseUrl } = JSON.parse(localStorage.getItem('medusapos.session')!);
      const signIns = `medusapos.cashier-signins.${baseUrl}`;
      const names = `medusapos.cashiers.${baseUrl}`;
      const now = Date.now();
      localStorage.setItem(signIns, JSON.stringify([...JSON.parse(localStorage.getItem(signIns) ?? '[]'),
        { email: 'ana@example.com', at: new Date(now - 120_000).toISOString() },
        { email: 'ben@example.com', at: new Date(now - 60_000).toISOString() }]));
      localStorage.setItem(names, JSON.stringify({ ...JSON.parse(localStorage.getItem(names) ?? '{}'),
        'ana@example.com': 'Ana Silva', 'ben@example.com': 'Ben Okafor' }));
    });
    await page.getByTestId('user-menu').click();
    await expect(page.getByTestId('cashier-sheet-hand-to-ana@example.com')).toBeVisible();
  } },
  { id: '14b.hand.10', title: 'User menu, hand the till to, ten cashiers', state: 'User sheet with ten other cashiers recorded on this device: all of them are offered, latest sign-in first (v2 j1-3)', only: ['tablet', 'phone'], reach: async (page) => {
    await page.evaluate(() => {
      const { baseUrl } = JSON.parse(localStorage.getItem('medusapos.session')!);
      const signIns = `medusapos.cashier-signins.${baseUrl}`;
      const now = Date.now();
      localStorage.setItem(signIns, JSON.stringify([...JSON.parse(localStorage.getItem(signIns) ?? '[]'),
        ...Array.from({ length: 10 }, (_, index) => ({ email: `till${index}@example.com`, at: new Date(now - (index + 1) * 60_000).toISOString() }))]));
    });
    await page.getByTestId('user-menu').click();
    const section = page.getByTestId('cashier-sheet-hand-to');
    await expect(section.getByTestId('cashier-sheet-hand-to-till0@example.com')).toBeVisible();
    await section.getByTestId('cashier-sheet-another-account').scrollIntoViewIfNeeded();
    await expect(section.getByTestId('cashier-sheet-hand-to-till9@example.com')).toBeVisible();
  } },
  { id: '14b.hand.2', title: 'User menu, hand the till to, open carts', state: "A cart parked by the e2e cashier, then Ana signed in: Hand the till to counts the e2e cashier's open cart (A1)", reach: async (page, size) => {
    const empty = page.getByTestId('cart-empty');
    const again = page.getByText(/park it again/);
    await add(page, 'E2E-1');
    await cart(page, size);
    await page.getByTestId('new-sale-tab').click();
    await expect(empty.or(again).first()).toBeVisible();
    if (await again.isVisible()) await page.getByTestId('new-sale-tab').click();
    await expect(empty).toBeVisible();
    // The draft is stamped with the e2e cashier's email; a demo-only switch of the session's email to Ana's shows it on
    // the e2e cashier's Hand the till to row, as a second cashier signing in on this till would see it.
    await page.evaluate(() => {
      const session = JSON.parse(localStorage.getItem('medusapos.session')!);
      const signIns = `medusapos.cashier-signins.${session.baseUrl}`;
      const names = `medusapos.cashiers.${session.baseUrl}`;
      const now = Date.now();
      localStorage.setItem('capture.session-email', session.email);
      localStorage.setItem('capture.signins', JSON.stringify(localStorage.getItem(signIns)));
      localStorage.setItem('capture.names', JSON.stringify(localStorage.getItem(names)));
      localStorage.setItem(signIns, JSON.stringify([...JSON.parse(localStorage.getItem(signIns) ?? '[]'),
        { email: session.email, at: new Date(now - 120_000).toISOString() },
        { email: 'ben@example.com', at: new Date(now - 60_000).toISOString() }]));
      localStorage.setItem(names, JSON.stringify({ ...JSON.parse(localStorage.getItem(names) ?? '{}'),
        [session.email]: 'Sam Rivera', 'ben@example.com': 'Ben Okafor' }));
      localStorage.setItem('medusapos.session', JSON.stringify({ ...session, email: 'ana@example.com' }));
    });
    // The shot is taken after reach returns, so `after` undoes the switch; a failure here undoes it at once.
    try {
      await page.reload();
      await page.getByTestId('user-menu').click();
      await expect(page.getByTestId(/^cashier-sheet-open-carts-/)).toHaveText('1 open cart');
    } catch (error) {
      await undoHandOpenCarts(page);
      throw error;
    }
  }, after: undoHandOpenCarts },
  // 25c: v2 keeps the user sheet open behind the hand-over confirm (user-sheet.tsx:661-669).
  { id: '14b.hand.3', title: 'User menu, hand-over confirm', state: 'Another account… pressed: the hand-over confirm over the user sheet; Cancel goes back to the sheet', reach: async (page) => {
    await page.getByTestId('user-menu').click();
    await page.getByTestId('cashier-sheet-another-account').click();
    await page.getByTestId('switch-confirm-cancel').click();
    await expect(page.getByTestId('switch-confirm')).toBeHidden();
    await expect(page.getByTestId('cashier-sheet')).toBeVisible();
    await page.getByTestId('cashier-sheet-another-account').click();
    await expect(page.getByTestId('switch-confirm-confirm')).toBeVisible();
    await expect(page.getByTestId('cashier-sheet')).toBeVisible();
  } },
  { id: '14b.hand.4', title: 'User menu, hand-over confirm with the register closed', state: 'Another account… pressed after a close: the hand-over confirm does not say a drawer stays open', only: ['tablet', 'phone'], reach: async (page) => {
    await closeRegister(page);
    await expect(page.getByTestId('register-open-toast')).toBeHidden({ timeout: 10_000 });
    await page.getByTestId('user-menu').click();
    await page.getByTestId('cashier-sheet-another-account').click();
    await expect(page.getByTestId('switch-confirm-confirm')).toBeVisible();
    await expect(page.getByTestId('switch-confirm')).not.toContainText('stays open');
  } },
  { id: '14b.signout', title: 'User menu, sign-out confirm', state: 'Sign out pressed with the register open: the confirm over the user sheet', reach: async (page) => {
    await page.getByTestId('user-menu').click();
    await expect(page.getByTestId('cashier-sheet')).toBeVisible();
    await page.getByTestId('cashier-sheet-sign-out').click();
    await expect(page.getByTestId('switch-confirm-confirm')).toBeVisible();
  } },
  { id: '14b.signin', title: 'Sign in, store address with its clear button', state: 'The sign-in screen after a sign-out: the store address is kept, with a clear button in the field (v2 url-input)', reach: async (page) => {
    await page.getByTestId('user-menu').click();
    await page.getByTestId('cashier-sheet-sign-out').click();
    await page.getByTestId('switch-confirm-confirm').click();
    await expect(page.getByTestId('login-url-clear')).toBeVisible();
  } },
  { id: '14b.short', title: 'Sign in on a phone on its side', state: 'The sign-in screen at 844 x 390 scrolled to its last links; the form scrolls (v2 auth/connect.tsx)', only: ['phone'], reach: async (page) => {
    await page.getByTestId('user-menu').click();
    await page.getByTestId('cashier-sheet-sign-out').click();
    await page.getByTestId('switch-confirm-confirm').click();
    await expect(page.getByTestId('login-url-clear')).toBeVisible();
    await page.setViewportSize({ width: 844, height: 390 });
    await page.getByRole('link', { name: 'Send feedback' }).scrollIntoViewIfNeeded();
  } },
  { id: '14b.awaiting', title: 'User menu, awaiting store', state: 'User sheet offline with one sale waiting in the outbox', only: ['desktop', 'tablet'], reach: async (page, size) => {
    await page.context().setOffline(true);
    await add(page, 'E2E-2');
    await cart(page, size);
    await page.getByTestId('cart-checkout').click();
    await page.getByTestId('tender-quick-exact').click();
    await page.getByTestId('tender-take').click();
    await confirmOfflineTake(page);
    await completeSale(page);
    await expect(page.getByTestId('paid-awaiting-status')).toHaveText('Awaiting store · Cash');
    await page.getByRole('button', { name: 'New sale', exact: true }).click();
    await page.getByTestId('user-menu').click();
    await expect(page.getByTestId('cashier-sheet-awaiting-store')).toBeVisible();
  } },
  skip('14c', 'Notifications', 'N/A: WCPOS notification service; Medusa has no cashier inbox'),
  { id: '14d', title: 'Online / sync status', state: 'Offline header state', reach: async (page) => {
    await page.context().setOffline(true);
    await expect(headerState(page)).toHaveText('Offline');
  } },
  skip('14e', 'Store health', 'N/A: WordPress/WooCommerce plugin health'),
  skip('14f', 'Support', 'N/A: WCPOS product support chat'),
  { id: '15a', title: 'Settings, general', state: 'Settings › General', reach: (page, size) => settings(page, size, 'store') },
  { id: '15a.11', title: 'Settings, theme: saved', state: 'Settings › Theme just after a theme was chosen: Saved beside the current theme', reach: async (page, size) => {
    await settings(page, size, 'theme');
    await expect(() => page.getByTestId('theme-tile-paper').scrollIntoViewIfNeeded({ timeout: 2000 })).toPass();
    // The mark leaves after 1.2 s, sooner than the shot; only this page's timer is longer.
    await page.evaluate(() => {
      const real = window.setTimeout;
      window.setTimeout = ((run: () => void, ms?: number) => real(run, ms === 1200 ? 20_000 : ms)) as typeof window.setTimeout;
    });
    await page.getByTestId('theme-tile-paper').click();
    await expect(page.getByTestId('saved-theme')).toHaveText('Saved');
    // The theme change can remount the line while it is scrolled to.
    await expect(() => page.getByTestId('settings-theme-current').scrollIntoViewIfNeeded({ timeout: 2000 })).toPass();
  }, after: async (page) => {
    await page.getByTestId('theme-tile-light').click();
  } },
  { id: '15a.6', title: 'Settings, general: clear local data', state: 'Settings › General scrolled to its foot, Clear All Local Data', only: ['tablet', 'phone'], reach: async (page, size) => {
    await settings(page, size, 'store');
    const row = page.getByTestId('settings-clear-local-data');
    await row.scrollIntoViewIfNeeded();
    await expect(row).toBeVisible();
  } },
  { id: '15a.9', title: 'Settings, phone section list', state: 'Settings on a phone: the list of section names, each with a chevron', only: ['phone'], reach: async (page) => {
    await openArea(page, 'Settings');
    await expect(page.getByTestId('settings-list')).toBeVisible();
  } },
  { id: '15a.10', title: 'Settings, general: cashier switch row', state: 'Settings › General on a phone, scrolled to the Default customer is cashier switch', only: ['phone'], reach: async (page, size) => {
    await settings(page, size, 'store');
    const row = page.getByTestId('settings-default-customer-is-cashier');
    await row.scrollIntoViewIfNeeded();
    await expect(row).toBeVisible();
  } },
  skip('15b', 'Settings, tax', 'N/A: Medusa sets tax per region in Medusa Admin'),
  { id: '15c', title: 'Settings, printing', state: 'Settings › Printing', reach: (page, size) => settings(page, size, 'printing') },
  { id: '15c.12', title: 'Settings, printing: test page sent', state: 'Test Print pressed in the printer form: Sent to Counter, then the test page number and its width (v2 printer dialog)', only: ['desktop', 'phone'], reach: async (page, size) => {
    const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST, OPTIONS' };
    await page.route('**/cgi-bin/epos/service.cgi*', (route) => route.request().method() === 'OPTIONS'
      ? route.fulfill({ status: 204, headers })
      : route.fulfill({ status: 200, headers: { ...headers, 'content-type': 'text/xml' }, body: '<response success="true" code="" status="0" battery="0"/>' }));
    await settings(page, size, 'printing');
    await page.getByTestId('settings-add-printer').click();
    const form = page.getByTestId('printer-form');
    await form.getByTestId('printer-form-name').fill('Counter');
    await form.getByTestId('printer-form-vendor-epson').click();
    await form.getByTestId('printer-form-address').fill('127.0.0.1');
    await form.getByTestId('printer-form-test').click();
    const line = page.getByTestId('printer-form-test-page');
    await expect(line).toHaveText('Test page 1 · 42 characters per line');
    await line.scrollIntoViewIfNeeded();
  } },
  { id: '15c.4', title: 'Settings, printing: printer form', state: 'Add printer open, an Epson with Auto-open cash drawer on; nothing saved', only: ['desktop', 'phone'], reach: async (page, size) => {
    await settings(page, size, 'printing');
    await page.getByTestId('settings-add-printer').click();
    const form = page.getByTestId('printer-form');
    await form.getByTestId('printer-form-name').fill('Counter');
    await form.getByTestId('printer-form-vendor-epson').click();
    await form.getByTestId('printer-form-address').fill('192.168.1.50');
    await form.getByRole('switch', { name: 'Auto-open cash drawer' }).click();
    // The form scrolls inside its sheet; the shot shows the drawer switch and its connector.
    await form.getByTestId('printer-form-drawer-connector').scrollIntoViewIfNeeded();
    await expect(form.getByTestId('printer-form-drawer-connector')).toBeInViewport();
  } },
  { id: '15c.10', title: 'Settings, printing: a printer is set up', state: 'A printer just added as the default: its name is set up, it is the default, Done (v2 add-printer)', only: ['desktop', 'phone'], reach: async (page, size) => {
    await settings(page, size, 'printing');
    await page.getByTestId('settings-add-printer').click();
    const form = page.getByTestId('printer-form');
    await form.getByTestId('printer-form-name').fill('Counter');
    await form.getByTestId('printer-form-vendor-epson').click();
    await form.getByTestId('printer-form-address').fill('192.168.1.50');
    await expect(form.getByTestId('printer-form-default')).toBeChecked(); // The first printer.
    await form.getByTestId('printer-form-save').click();
    await expect(page.getByTestId('printer-saved')).toBeVisible();
  } },
  // Every address a search asks fails at once, except the one that answers as an Epson printer.
  { id: '15c.13', title: 'Settings, printing: Find printers', state: 'Find printers pressed in the printer form: the Epson that answered is listed under the button', only: ['desktop', 'phone'], reach: async (page, size) => {
    await printerSearch(page, '192.168.1.77');
    await settings(page, size, 'printing');
    await page.getByTestId('settings-add-printer').click();
    await page.getByTestId('printer-form-discover').click();
    await expect(page.getByTestId('printer-form-found-0')).toBeVisible({ timeout: 30_000 });
  }, after: clearPrinterSearch },
  { id: '15c.14', title: 'Settings, printing: Find printers, none found', state: 'Find printers pressed and nothing on the network answered', only: ['desktop', 'phone'], reach: async (page, size) => {
    await printerSearch(page, null);
    await settings(page, size, 'printing');
    await page.getByTestId('settings-add-printer').click();
    await page.getByTestId('printer-form-discover').click();
    await expect(page.getByTestId('printer-form-found-empty')).toBeVisible({ timeout: 30_000 });
  }, after: clearPrinterSearch },
  // Nothing answers or refuses, so each address waits out its own limit.
  { id: '15c.15', title: 'Settings, printing: a search running', state: 'Find printers pressed and still looking: how many addresses were tried, and Stop (v2 j1-2)', only: ['desktop', 'phone'], reach: async (page, size) => {
    // Gateways refuse, so their networks are searched whole; the rest never answer: a search long enough for the shot.
    await page.route(onShopNetwork, (route) => (new URL(route.request().url()).hostname.endsWith('.1') ? route.abort() : undefined));
    await settings(page, size, 'printing');
    await page.getByTestId('settings-add-printer').click();
    await page.waitForLoadState('networkidle'); // The shot waits for it too, and by then the search has ended.
    await page.getByTestId('printer-form-discover').click();
    await expect(page.getByTestId('printer-form-progress')).toContainText(/[1-9]\d* (of|\/) \d+/, { timeout: 30_000 });
    await expect(page.getByTestId('printer-form-discover-stop')).toBeVisible();
  }, after: clearPrinterSearch },
  { id: '15t', title: 'Settings, tax', state: 'Settings › Tax: Calculation and Tax Rates (v2 settings/tax)', reach: (page, size) => settings(page, size, 'tax') },
  { id: '15c.7', title: 'Settings, printing: a Star printer in StarPRNT', state: 'A Star network printer saved, its edit sheet showing Printer Language StarPRNT', only: ['desktop', 'phone'], reach: async (page, size) => {
    await settings(page, size, 'printing');
    await page.getByTestId('settings-add-printer').click();
    const form = page.getByTestId('printer-form');
    await form.getByTestId('printer-form-name').fill('Bar');
    await form.getByTestId('printer-form-vendor-star').click();
    await form.getByTestId('printer-form-address').fill('192.168.1.60');
    await form.getByTestId('printer-form-language').click();
    await page.getByTestId('printer-form-language-star-prnt').click();
    await form.getByRole('button', { name: 'Save' }).click();
    await page.getByTestId('printer-saved-done').click();
    await expect(page.getByTestId('printer-dialog')).toBeHidden();
    const row = page.getByTestId('settings-printers').getByTestId(/^settings-printer-/)
      .filter({ hasText: 'Bar' }).filter({ hasText: '192.168.1.60:9100 · Star' });
    await expect(row).toBeVisible();
    const rowId = await row.getAttribute('data-testid');
    await page.getByTestId(`${rowId}-edit`).click();
    await expect(form.getByTestId('printer-form-language')).toContainText('StarPRNT');
  }, after: async (page) => {
    await page.getByTestId('printer-dialog-close').click();
    const row = page.getByTestId('settings-printers').getByTestId(/^settings-printer-/)
      .filter({ hasText: 'Bar' }).filter({ hasText: '192.168.1.60:9100 · Star' });
    const rowId = await row.getAttribute('data-testid');
    await page.getByTestId(`${rowId}-menu`).click();
    await page.getByTestId(`${rowId}-delete`).click();
    await page.getByTestId('printer-delete-confirm').click();
    await expect(row).toHaveCount(0);
  } },
  // Host row 31 (desk 2026-12-21): v2's Copy setup report in the printer row menu (printing/printer-row.tsx).
  { id: '15c.8', title: 'Settings, printing: Copy setup report in the printer menu', state: "A network printer's menu open: Edit, Set Default, Copy setup report, Delete (v2's printer-row menu)", only: ['desktop', 'phone'], reach: async (page, size) => {
    await settings(page, size, 'printing');
    const rowId = await addSetupReportPrinter(page);
    await page.getByTestId(`${rowId}-menu`).click();
    await expect(page.getByTestId(`${rowId}-copy-report`)).toHaveText('Copy setup report');
  }, after: async (page) => {
    await page.keyboard.press('Escape');
    await deleteSetupReportPrinter(page);
  } },
  { id: '15c.9', title: 'Settings, printing: setup report copied', state: 'Copy setup report pressed on the web: "Setup report copied." under the printer row', only: ['desktop', 'phone'], reach: async (page, size) => {
    await settings(page, size, 'printing');
    const rowId = await addSetupReportPrinter(page);
    // Headless Chromium has no clipboard permission: the shot shows the row's line, not the clipboard.
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => undefined } }));
    await page.getByTestId(`${rowId}-menu`).click();
    await page.getByTestId(`${rowId}-copy-report`).click();
    await expect(page.getByTestId(`${rowId}-report-status`)).toHaveText('Setup report copied.');
  }, after: (page) => deleteSetupReportPrinter(page) },
  { id: '15d', title: 'Settings, card readers', state: 'Settings › Card readers, a Stripe reader Not paired', reach: async (page, size) => {
    const undo = await stripeReader(page);
    try {
      await settings(page, size, 'card-readers');
      await expect(page.getByTestId('settings-card-reader-pp_stripe_stripe-state')).toHaveText('Not paired');
      await expect(page.getByTestId('settings-payment-provider-pp_system_default')).toBeVisible();
    } finally {
      await undo();
    }
  } },
  // ADR 0027: the store's Stripe readers (/info `terminal` and the readers route answered as in e2e/card-reader.spec.ts).
  // 15d.1, not 15e: 15e is the customer display row, and rows.find takes the first id.
  { id: '15d.1', title: 'Settings, card readers (store reader)', state: 'Settings › Card readers, one store reader Selected, one Use this reader, and an offline one with no button (v2 offers it only online)', reach: async (page, size) => {
    const undo = await storeReaders(page);
    try {
      await settings(page, size, 'card-readers');
      await expect(page.getByTestId('settings-card-reader-tmr_front-state')).toHaveText('Selected');
      await expect(page.getByTestId('settings-card-reader-tmr_back-use')).toBeVisible();
      await expect(page.getByTestId('settings-card-reader-tmr_patio-status')).toHaveText('Offline');
      await expect(page.getByTestId('settings-card-reader-tmr_patio-use')).toHaveCount(0);
    } finally {
      await undo();
    }
  } },
  { id: '15d.2', title: 'Settings, card readers (none set up)', state: 'Settings › Card readers, the store terminal on with no readers: No card readers are set up (v2 cr-1)', only: ['tablet'], reach: async (page, size) => {
    const undo = await storeReaders(page, []);
    try {
      await settings(page, size, 'card-readers');
      await expect(page.getByTestId('settings-card-readers-empty')).toBeVisible();
    } finally {
      await undo();
    }
  } },
  { id: '15d.3', title: 'Settings, card readers (could not load)', state: "Settings › Card readers, the readers request refused: Couldn't load the store's card readers, with Retry", reach: async (page, size) => {
    const undo = await storeReaders(page, null);
    try {
      await settings(page, size, 'card-readers');
      await expect(page.getByTestId('settings-card-readers-retry')).toBeEnabled();
      await page.getByTestId('settings-card-readers-retry').click();
      await expect(page.getByTestId('settings-card-readers-retry')).toBeEnabled();
      await expect(page.getByTestId('settings-card-readers-failed')).toBeVisible();
    } finally {
      await undo();
    }
  } },
  { id: '15e', title: 'Settings, customer display', state: 'Settings › Customer Display scrolled to the Display page address with Copy URL and Open in browser', reach: async (page, size) => {
    await settings(page, size, 'customer-display');
    await page.getByTestId('display-page-url-open').scrollIntoViewIfNeeded();
    await expect(page.getByTestId('display-page-url')).toContainText('/display?store=');
  } },
  { id: '15f', title: 'Settings, barcode scanning', state: 'Settings › Barcode Scanning', reach: (page, size) => settings(page, size, 'scanner') },
  // AUDIT 25: v2's saved-mark.tsx. The mark goes after 1.2 s, so the page's clock is stopped for the shot.
  { id: '15f.saved', title: 'Settings, barcode scanning: a saved field', state: 'Settings › Barcode Scanning, the threshold changed to 60: Saved beside the field', reach: async (page, size) => {
    await settings(page, size, 'scanner');
    await page.clock.install();
    await page.clock.pauseAt(Date.now() + 1000);
    await page.getByLabel('Barcode Average Time Input Threshold (ms)').fill('60');
    await expect(page.getByTestId('settings-barcode-threshold-saved')).toBeVisible();
  }, after: async (page) => {
    await page.clock.resume();
    await page.getByTestId('settings-scanner-reset').click();
  } },
  // AUDIT 18: v2's customer filter names each customer's email under the name.
  { id: '02a.cust', title: 'Orders, customer filter with emails', state: 'Orders, the Customer filter searched for Lovelace: each customer with the email under the name', reach: async (page) => {
    const token = await adminToken(), run = crypto.randomUUID().slice(0, 8);
    for (const first of ['Ada', 'Grace']) await createAdminCustomer(token, `${first.toLowerCase()}-${run}@example.com`, first, `Lovelace${run}`);
    await openArea(page, 'Orders');
    await page.getByTestId('order-filter-customer').click();
    await page.getByTestId('order-filter-customer-search').fill(`Lovelace${run}`);
    await expect(page.getByTestId('order-filter-customer-list').getByText(`grace-${run}@example.com`)).toBeVisible();
  } },
  { id: '15f.1', title: 'Settings, barcode scanning: Sound', state: "Settings › Barcode Scanning, Play a sound on scan on, the Sound section's themes, volume and switches", only: ['tablet'], reach: async (page, size) => {
    await settings(page, size, 'scanner');
    await page.getByTestId('barcode-sound-enabled').click();
    await expect(page.getByTestId('barcode-sound-options')).toBeVisible();
    await page.getByTestId('barcode-sound').scrollIntoViewIfNeeded();
    await page.addInitScript(flag => {
      if (sessionStorage.getItem(flag)) return; sessionStorage.setItem(flag, '1');
      for (const key of Object.keys(localStorage)) if (/^medusapos\.scanner(-sounds)?\./.test(key))
        localStorage.setItem(key, JSON.stringify({ ...JSON.parse(localStorage.getItem(key)!), playSound: false }));
    }, 'capture-15f.1-sound-off');
  } },
  { id: '15f.2', title: 'Settings, barcode scanning: Use camera', state: 'Settings › Barcode Scanning, Use camera on', only: ['desktop'], reach: (page, size) => cameraOn(page, size) },
  { id: '15f.4', title: 'Settings, barcode scanning: test panel', state: 'Settings › Barcode Scanning, a slow then a fast scan in the test', only: ['desktop'], reach: async (page, size) => {
    await settings(page, size, 'scanner');
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await wedgeScan(page, '4006381333931', { gapMs: 40, enter: true });
    await expect(page.getByTestId('barcode-test-history-0')).toBeVisible();
    await wedgeScan(page, '4006381333931', { enter: true });
    await expect(page.getByTestId('barcode-test-history-1')).toBeVisible();
    await page.getByTestId('barcode-test-verdict').scrollIntoViewIfNeeded();
  } },
  { id: '15f.5', title: 'Settings, barcode scanning: Direct connection sheet', state: "Settings › Barcode Scanning, the Direct connection sheet open beside v2's Scanner setup guide link", only: ['desktop', 'tablet'], reach: async (page, size) => {
    await settings(page, size, 'scanner');
    await page.getByTestId('scanner-setup-guide-link').scrollIntoViewIfNeeded();
    await page.getByTestId('scanner-advanced-trigger').click();
    await expect(page.getByTestId('scanner-advanced-content')).toBeVisible();
  } },
  { id: '15g', title: 'Settings, theme', state: 'Settings › Theme', reach: (page, size) => settings(page, size, 'theme') },
  { id: '15g.2', title: 'Settings, theme: Scale', state: 'Settings › Theme scrolled to the joined Scale control', only: ['desktop', 'tablet'], reach: async (page, size) => {
    await settings(page, size, 'theme');
    await page.getByTestId('settings-scale').scrollIntoViewIfNeeded();
    await expect(page.getByTestId('scale-choice-auto')).toBeVisible();
  } },
  { id: '15g.3', title: 'Settings, theme: Fonts', state: 'Settings › Theme scrolled to Fonts: each choice with its text, number and total faces (Aa, 12.50, Total)', reach: async (page, size) => {
    await settings(page, size, 'theme');
    await page.getByTestId('settings-font').scrollIntoViewIfNeeded();
    await expect(page.getByTestId('font-preview-instrument-total')).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
  } },
  { id: '15h', title: 'Store health', state: 'Store health, database', reach: async (page, size) => {
    await healthArea(page, size, 'database');
    await expect(page.getByTestId('settings-health-ready-title')).toHaveText('Ready to sell');
    await expect(page.getByTestId('settings-health-plugin-contract')).toHaveText(/^\d+$/);
    await expect(page.getByTestId('settings-health-plugin-version')).toHaveText(/^\d+\.\d+\.\d+/);
  } },
  { id: '15h.1', title: 'Store health, database', state: 'Store health, scrolled to the Database table', only: ['desktop'], reach: async (page, size) => {
    await healthArea(page, size, 'database');
    await expect(page.getByTestId('health-collection-products-server')).toHaveText(/^\d{1,3}(,\d{3})*$/);
    await page.getByTestId('health-collection-customers').scrollIntoViewIfNeeded();
  } },
  { id: '15h.2', title: 'Store health, logs', state: 'Store health after one sale, scrolled to the Logs table', only: ['desktop'], reach: async (page, size) => {
    await sell(page, size, 'E2E-2');
    await healthArea(page, size, 'logs');
    await expect(page.getByTestId('settings-health-log-line').first()).toBeVisible();
    await page.getByTestId('settings-health-logs-showing').scrollIntoViewIfNeeded();
  } },
  { id: '15h.3', title: 'Store health, database footer', state: 'Store health, scrolled to the Database footer', only: ['desktop'], reach: async (page, size) => {
    await healthArea(page, size, 'database');
    await expect(page.getByTestId('health-collections-last-check')).toHaveText(/last check: /);
    await page.getByTestId('health-collections-footer').scrollIntoViewIfNeeded();
  } },
  { id: '15h.4', title: 'Health area: database', state: 'Health rail area, Database chosen in its sub-nav', only: ['tablet'], reach: async (page, size) => {
    await healthArea(page, size, 'database');
    await expect(page.getByTestId('settings-health-ready-title')).toHaveText('Ready to sell');
  } },
  { id: '15h.11', title: 'Health area: database, nothing to cover', state: 'Health, Database with no products in the store or on the till: a dash for coverage', only: ['desktop', 'tablet'], reach: async (page, size) => {
    const empty = (key: string) => (route: import('@playwright/test').Route) => route.fulfill({ json: { [key]: [], count: 0, offset: 0, limit: 50 } });
    await page.route('**/admin/products?**', empty('products'));
    await page.route('**/admin/product-variants?**', empty('variants'));
    await healthArea(page, size, 'database');
    await page.getByTestId('health-collection-products-menu').click();
    await page.getByTestId('health-collection-products-clear').click();
    await page.getByTestId('health-collection-products-clear-confirm').click();
    await expect(page.getByTestId('health-collection-products-coverage')).toHaveText('—');
  }, after: async (page) => { await page.unroute('**/admin/products?**'); await page.unroute('**/admin/product-variants?**'); } },
  { id: '15h.5', title: 'Health area: logs', state: 'Health rail area after one sale, Logs chosen in its sub-nav', only: ['tablet'], reach: async (page, size) => {
    await sell(page, size, 'E2E-2');
    await healthArea(page, size, 'logs');
    await expect(page.getByTestId('settings-health-log-line').first()).toBeVisible();
  } },
  { id: '15h.6', title: 'Health area on a phone: logs', state: 'Health › Logs page on a phone after one sale', only: ['phone'], reach: async (page, size) => {
    await sell(page, size, 'E2E-2');
    await healthArea(page, size, 'logs');
    await expect(page.getByTestId('settings-health-log-line').first()).toBeVisible();
  } },
  { id: '15h.7', title: 'Health rail: new error count', state: 'The Sale with 33 new errors logged since Logs was last opened', only: ['tablet'], reach: async (page) => {
    await page.evaluate(() => {
      const entries = JSON.parse(localStorage.getItem('medusapos.logs') ?? '[]');
      for (let index = 1; index <= 33; index++) entries.push({ level: 'error', scope: 'sale', message: `New error ${index}`, timestamp: Date.now() });
      localStorage.setItem('medusapos.logs', JSON.stringify(entries));
    });
    await page.reload();
    await expect(page.getByTestId('nav-item-health-badge')).toHaveText('33');
  } },
  { id: '15h.8', title: 'Health area: performance', state: 'Health › Performance after one sale', reach: async (page, size) => {
    await sell(page, size, 'E2E-2');
    await healthArea(page, size, 'performance');
    await expect(page.getByTestId('performance-status')).toHaveText('✓ Normal');
    await expect(page.getByTestId('performance-summary')).toHaveText(/^— last 24 h: [\d,]+ requests/);
    await expect(page.getByTestId('uptime-cell-23')).toHaveAttribute('aria-label', / — \d+ requests, all ok$/);
    await expect(page.getByTestId('pos-requests-not-enough').or(page.getByTestId('pos-requests-peak'))).toBeVisible();
  } },
  { id: '15h.9', title: 'Health area: logs, one level', state: 'Health › Logs with a refused sale and a retried one; on a phone, tapped down to error', reach: async (page, size) => {
    await page.evaluate(() => {
      const entries = JSON.parse(localStorage.getItem('medusapos.logs') ?? '[]');
      const add = (level: string, message: string, syncRecord: object) =>
        entries.push({ level, scope: 'sync', message, timestamp: Date.now(), syncRecord: { collection: 'pos_orders', recordId: message, ...syncRecord } });
      add('info', 'Sale sent', { outcome: 'ok' });
      add('warn', 'Sale not sent, trying again', { outcome: 'pending', code: 'store_unavailable' });
      add('error', 'Sale refused by the store', { outcome: 'failed', code: 'insufficient_inventory' });
      localStorage.setItem('medusapos.logs', JSON.stringify(entries));
    });
    await page.reload();
    await healthArea(page, size, 'logs');
    await expect(page.getByTestId('settings-health-log-status').filter({ hasText: 'insufficient_inventory' })).toBeVisible();
    if (size === 'phone') {
      await page.getByRole('button', { name: 'Show only error' }).first().click();
      await expect(page.getByTestId('settings-health-logs-level-chip')).toHaveText('error ✕');
    }
  } },
  { id: '15h.10', title: 'Health area: logs, actions and syncs', state: 'Health › Logs with a cashier action, a sync, a notice, a warning and an error, each level under its own name', reach: async (page, size) => {
    await page.evaluate(() => {
      const add = (level: string, message: string, rest: object = {}) => ({ level, scope: 'sale', message, timestamp: Date.now(), ...rest });
      const sync = (outcome: string, code?: string) => ({ syncRecord: { collection: 'pos_orders', recordId: code ?? 'one', outcome, code } });
      localStorage.setItem('medusapos.logs', JSON.stringify([
        add('info', 'Catalogue ready'),
        add('info', 'Register opened', { actor: { id: 'cashier-1', name: 'Ada' } }),
        add('info', 'Sale sent', sync('ok')),
        add('warn', 'Sale not sent, trying again', sync('pending', 'store_unavailable')),
        add('error', 'Sale refused by the store', sync('failed', 'insufficient_inventory')),
      ]));
    });
    await page.reload();
    await healthArea(page, size, 'logs');
    const levels = page.getByTestId('settings-health-log-level');
    for (const level of ['action', 'sync', 'info', 'warn', 'error']) await expect(levels.filter({ hasText: level }).first()).toBeVisible();
    await page.getByRole('button', { name: 'Show only action' }).first().click();
    await expect(page.getByTestId('settings-health-logs-level-chip')).toHaveText('action ✕');
    await expect(page.getByTestId('settings-health-log-line').first()).toContainText('Register opened');
    await page.getByTestId('settings-health-logs-level-chip').click();
  } },
  { id: '16', title: 'Sign-in / connect', state: 'Sign-in screen after Sign out', reach: signOut },
  { id: '17a', title: 'Phone, POS', state: 'The Sale with a line in the cart', only: ['phone'], reach: async (page) => {
    await addE2E1(page);
    await expect(page.getByTestId('phone-tab-cart-count')).toBeVisible();
  } },
  { id: '17b', title: 'Phone, menu', state: 'Drawer menu open', only: ['phone'], reach: async (page) => {
    await page.getByRole('button', { name: 'Menu', exact: true }).click();
    await expect(page.getByTestId('nav-drawer-panel')).toBeVisible();
  } },
  { id: '17c', title: 'Phone, tender', state: 'Tender', only: ['phone'], reach: async (page, size) => {
    await addE2E1(page);
    await cart(page, size);
    await page.getByTestId('cart-checkout').click();
    await expect(page.getByTestId('tender-pane')).toBeVisible();
  } },
  { id: '18', title: 'Coupons', state: 'A €1.00 coupon applied', reach: async (page, size) => {
    await saleWithCoupon(page, size);
  } },
  { id: '18c', title: 'Coupons, at checkout', state: 'The summary beside the tender names the coupon and the 10% order discount with their amounts, without the ✕', only: ['desktop', 'tablet'], reach: async (page, size) => {
    const code = await saleWithCoupon(page, size);
    await discount(page, 'order', 'Percent', '10');
    await expect(page.getByTestId('order-discount-row-0')).toBeVisible();
    // Wait for the coupon's new price after the discount, then compare with the cart's own rows.
    await expect(page.getByText('Checking coupon prices…')).toHaveCount(0);
    const rows = [await page.getByTestId('order-discount-row-0').innerText(), await page.getByTestId(`coupon-row-${code}`).innerText()];
    await page.getByTestId('cart-checkout').click();
    const summary = page.getByTestId('tender-order-summary');
    await expect(summary.getByTestId('order-discount-row-0')).toBeVisible();
    expect([await summary.getByTestId('order-discount-row-0').innerText(), await summary.getByTestId(`coupon-row-${code}`).innerText()]).toEqual(rows);
    await expect(summary.getByRole('button', { name: /^Remove/ })).toHaveCount(0);
  } },
  { id: '18d', title: 'Paid bill with a coupon, a fee and shipping', state: 'The bill beside the receipt: Gift wrap and Local delivery after the product, the coupon under Subtotal, then Fees and Shipping (v2 cart overview)', only: ['desktop', 'tablet'], reach: async (page, size) => {
    const code = await saleWithCoupon(page, size);
    for (const [kind, label, name, amount] of [['Add Fee', 'Fee Name', 'Gift wrap', '2.00'], ['Add Shipping', 'Shipping Method Title', 'Local delivery', '4.95']]) {
      await page.getByTestId('cart-add-menu').click();
      await page.getByRole('menuitem', { name: kind, exact: true }).click();
      const form = page.getByTestId('charge-form');
      await form.getByLabel(label, { exact: true }).fill(name);
      await form.getByLabel('Amount', { exact: true }).fill(amount);
      await form.getByRole('button', { name: 'Add to Cart', exact: true }).click();
      await expect(form).toHaveCount(0);
    }
    await expect(page.getByText('Checking coupon prices…')).toHaveCount(0);
    await startTender(page, 'cash');
    await tenderCash(page, 'exact');
    await completeSale(page);
    const bill = page.getByTestId('paid-summary');
    await expect(bill.getByTestId(/^paid-summary-coupon-/)).toContainText(code.toUpperCase());
    await expect(bill.getByTestId('paid-summary-fee-0')).toContainText('Gift wrap');
    await expect(bill.getByTestId('paid-summary-shipping-0')).toContainText('Local delivery');
  } },
  { id: '18b', title: 'Coupons, Coupon tab', state: "Add Discount's Coupon tab with a typed code", reach: async (page, size) => {
    await signOut(page);
    await signIn(page, 'Europe', false);
    await add(page, 'E2E-1', 'E2E-1');
    await cart(page, size);
    await page.getByTestId('cart-add-menu').click();
    await page.getByRole('menuitem', { name: 'Add Discount' }).click();
    await page.getByTestId('add-discount-kind-coupon').click();
    await page.getByTestId('add-coupon-combobox').click();
    await page.getByTestId('add-coupon-search-input').fill('SAVE5');
  } },
  { id: '18b.1', title: 'Coupons, Coupon tab, the list', state: "Add Discount's Coupon tab with the list open: Percentage discount under an unnamed percentage coupon", reach: async (page, size) => {
    // The e2e store starts without coupons; this one has no campaign name.
    await admin('POST', '/admin/promotions', { code: `E2E-TEN-${Date.now()}`, type: 'standard', status: 'active', is_automatic: false, is_tax_inclusive: false,
      application_method: { type: 'percentage', target_type: 'items', allocation: 'across', value: 10, currency_code: 'eur' } });
    await signOut(page);
    await signIn(page, 'Europe', false);
    await add(page, 'E2E-1', 'E2E-1');
    await cart(page, size);
    await page.getByTestId('cart-add-menu').click();
    await page.getByRole('menuitem', { name: 'Add Discount' }).click();
    await page.getByTestId('add-discount-kind-coupon').click();
    await page.getByTestId('add-coupon-combobox').click();
    await expect(page.getByText('Percentage discount').first()).toBeVisible();
  } },
  { id: '19', title: 'Sale, offline', state: 'The Sale offline with one unsent sale', reach: async (page, size) => {
    await page.context().setOffline(true);
    await expect(headerState(page)).toHaveText('Offline');
    await sell(page, size, 'E2E-2');
    await expect(headerState(page)).toHaveText('Offline · 1 sale to send');
  } },
  // `?` outside a text field (lib/shortcuts.ts), so the search box the scan typed into lets go first.
  { id: '20', title: 'Keyboard shortcuts', state: 'Help sheet open over the Sale', reach: async (page) => {
    await add(page, 'E2E-1');
    await search(page).blur();
    await page.keyboard.press('?');
    await expect(page.getByTestId('shortcuts-sheet')).toBeVisible();
  } },
  // AUDIT 32: the read-only Coupons area (Medusa Admin makes the codes), with a percentage and a fixed code.
  { id: '32', title: 'Coupons', state: 'Coupons area with the store\'s codes', reach: openCoupons },
  { id: '32a', title: 'Coupons no match', state: 'Coupons searched to a code no coupon has: the filters stay', reach: async (page, size) => {
    await openCoupons(page, size);
    await page.getByTestId('coupons-search').fill('ZZZ');
    await expect(page.getByTestId('coupons-clear-search')).toBeVisible();
    await expect(page.getByTestId('coupons-filters')).toBeVisible();
  } },
  { id: '32b', title: 'Coupons Discount Type', state: 'Coupons with the Discount Type menu open', reach: async (page, size) => {
    await openCoupons(page, size);
    await page.getByTestId('coupons-filter-type').click();
    await expect(page.getByTestId('coupons-filter-type-menu')).toBeVisible();
  } },
  { id: '32c', title: 'Coupon Settings', state: 'Coupon Settings sheet open', reach: async (page, size) => {
    await openCoupons(page, size);
    await page.getByTestId('coupons-settings-button').click();
    await expect(page.getByTestId('coupons-settings-sheet')).toBeVisible();
  } },
  { id: '32d', title: 'Coupons phone rows', state: 'Coupons area on a phone', reach: openCoupons },
  // AUDIT 32 paging (contract 33): 150 extra codes, the first 100 with Load more, then a search past row 100.
  { id: '32e', title: 'Coupons paged', state: 'Coupons with 152 codes, scrolled to the end of the first 100: the headings stay, then Load more', only: ['desktop', 'tablet'], reach: async (page, size) => {
    await seedPageCoupons();
    await openCoupons(page, size);
    await expect(page.getByTestId('coupons-count')).toHaveText('Showing 100 of 152');
    await page.getByTestId('coupons-load-more').scrollIntoViewIfNeeded();
    await expect(page.getByTestId('coupons-load-more')).toBeVisible();
    await expect(page.getByRole('columnheader', { name: 'Code' })).toBeInViewport({ ratio: 1 });
  }, after: dropPageCoupons },
  { id: '32f', title: 'Coupons search past 100', state: 'Coupons searched by the server to codes past row 100', only: ['tablet'], reach: async (page, size) => {
    await seedPageCoupons();
    await openCoupons(page, size);
    await page.getByTestId('coupons-search').fill('WINTER-14');
    await expect(page.getByTestId('coupons-count')).toHaveText(/^Showing \d+ of \d+$/);
    await expect(page.getByTestId('coupon-row-WINTER-145')).toBeVisible();
  }, after: dropPageCoupons },
  { id: '32g', title: 'Coupons search pending', state: 'Coupons with a search typed and the store not yet answering: the rows stay, dimmed, under a line', reach: async (page, size) => {
    await openCoupons(page, size);
    await page.waitForLoadState('networkidle');
    await page.route(/\/tally\/v1\/promotions\?.*q=/, () => { /* held until the row ends */ });
    await page.getByTestId('coupons-search').fill('SAVE');
    await expect(page.getByTestId('coupons-searching-line')).toBeVisible();
  }, after: (page) => page.unroute(/\/tally\/v1\/promotions\?.*q=/) },
  { id: '32i', title: 'Coupons, Add tooltip', state: 'The + button hovered: its tooltip', only: ['tablet'], keepPointer: true, reach: async (page, size) => {
    await openCoupons(page, size);
    await page.getByTestId('coupons-add').hover();
    await expect(page.getByRole('tooltip')).toHaveText('Add coupon in Medusa Admin');
  } },
  { id: '32i.1', title: 'Coupons, Coupon Settings tooltip', state: 'The Coupon Settings button hovered: its tooltip', only: ['tablet'], keepPointer: true, reach: async (page, size) => {
    await openCoupons(page, size);
    await page.getByTestId('coupons-settings-button').hover();
    await expect(page.getByRole('tooltip')).toHaveText('Coupon Settings');
  } },
  { id: '32h', title: 'Coupons columns moved', state: 'Code dragged above Active in Coupon Settings: the table shows Code first', only: ['desktop', 'tablet'], reach: async (page, size) => {
    await openCoupons(page, size);
    await page.getByTestId('coupons-settings-button').click();
    const code = page.getByTestId('coupons-settings-drag-code');
    const from = await code.boundingBox();
    const to = await page.getByTestId('coupons-settings-drag-active').boundingBox();
    if (!from || !to) throw new Error('drag handles not laid out');
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 4, { steps: 10 });
    await page.mouse.up();
    await expect(page.getByTestId(/^coupons-settings-drag-/).first()).toHaveAttribute('data-testid', 'coupons-settings-drag-code');
    await page.getByTestId('coupons-settings-close').click();
    await expect(page.getByTestId('coupons-table').getByRole('columnheader').first()).toHaveText('Code');
  }, after: (page) => page.evaluate((key) => localStorage.removeItem(key), `medusapos.coupon-column-order.${backend.replace(/\/+$/, '')}`) },
];

const PAGE_CODES = Array.from({ length: 150 }, (_, i) => `WINTER-${String(i + 1).padStart(3, '0')}`);

async function pageCouponIds() {
  const headers = { Authorization: `Bearer ${await adminToken()}` };
  const response = await fetch(`${backend}/admin/promotions?limit=1000&fields=id,code`, { headers });
  if (!response.ok) throw new Error(`promotion list: ${response.status}`);
  const { promotions } = (await response.json()) as { promotions: { id: string; code: string }[] };
  return promotions.filter(promotion => PAGE_CODES.includes(promotion.code));
}

async function seedPageCoupons() {
  const have = new Set((await pageCouponIds()).map(promotion => promotion.code));
  const headers = { Authorization: `Bearer ${await adminToken()}`, 'Content-Type': 'application/json' };
  for (const code of PAGE_CODES.filter(code => !have.has(code))) {
    const response = await fetch(`${backend}/admin/promotions`, { method: 'POST', headers,
      body: JSON.stringify({ code, type: 'standard', status: 'active', is_automatic: false, is_tax_inclusive: false,
        application_method: { type: 'percentage', value: 5, target_type: 'items', allocation: 'across' } }) });
    if (!response.ok) throw new Error(`promotion ${code}: ${response.status}`);
  }
}

async function dropPageCoupons() {
  const headers = { Authorization: `Bearer ${await adminToken()}` };
  for (const { id } of await pageCouponIds()) {
    const response = await fetch(`${backend}/admin/promotions/${id}`, { method: 'DELETE', headers });
    if (!response.ok) throw new Error(`promotion delete: ${response.status}`);
  }
}

async function openCoupons(page: Page, size: Size) {
    const codes = [['SAVE10', { type: 'percentage', value: 10 }], ['FLAT5', { type: 'fixed', value: 5, currency_code: 'eur' }]] as const;
    for (const [code, method] of codes) {
      const headers = { Authorization: `Bearer ${await adminToken()}`, 'Content-Type': 'application/json' };
      const existing = await fetch(`${backend}/admin/promotions?code=${code}`, { headers });
      if (!existing.ok) throw new Error(`promotion lookup: ${existing.status}`);
      if (((await existing.json()) as { promotions: unknown[] }).promotions.length > 0) continue;
      const response = await fetch(`${backend}/admin/promotions`, { method: 'POST', headers,
        body: JSON.stringify({ code, type: 'standard', status: 'active', is_automatic: false, is_tax_inclusive: false,
          application_method: { ...method, target_type: 'items', allocation: 'across' } }) });
      if (!response.ok) throw new Error(`promotion: ${response.status}`);
    }
    if (phone(size)) await page.getByRole('button', { name: 'Menu', exact: true }).click();
    await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Coupons', exact: true }).click();
    for (const [code] of codes) await expect(page.getByTestId(`coupon-row-${code}`)).toBeVisible();
}
