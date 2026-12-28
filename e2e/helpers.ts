import { readFile } from 'node:fs/promises';
import { expect, test as base, type BrowserContext, type Locator, type Page, type Request, type Response } from '@playwright/test';
import { E2E_RUN } from './ports';

// The current build (TallyUI 6.45) says "Search products", and released builds driven by the carry-over spec say "Search or scan barcode / SKU".
export const productSearchPlaceholder = /^(?:Search products|Search or scan barcode \/ SKU)$/;

// Both the quiet marker and the released build's idle text mean no sale or till update is queued.
export async function expectSalesSynced(page: Page, options?: { timeout?: number }): Promise<void> {
  await expect(page.getByTestId('sync-status-quiet').or(page.getByText('Sales are up to date.', { exact: true })).first())
    .toBeAttached(options);
}

// The drill's stack layers and the poster tile's parts share the product tile test ID prefix.
export function productTiles(page: Page): Locator {
  return page.locator('[data-testid^="product-tile-"]:not([data-testid^="product-tile-"] *)');
}

// The e2e Medusa store this run talks to (per-checkout port, e2e/ports.ts).
export const backend = process.env.E2E_BACKEND_URL ?? `http://localhost:${E2E_RUN.backendPort}`;
// D3: a new device opens the Sale on category tiles. The suite was written on the chips start, so every context is seeded
// with a stored chips choice under the key the app forms from session.baseUrl (normalizeBaseUrl of the URL signIn types).
export const chipsSeed = { name: `medusapos.product-settings.${backend.trim().replace(/\/+$/, '')}`, value: '{"browse":"chips"}' };
export const chipsStorageState = (appUrl: string) => ({ cookies: [], origins: [{ origin: new URL(appUrl).origin, localStorage: [chipsSeed] }] });
export const credentials = { email: process.env.E2E_EMAIL ?? 'e2e@tally.test', password: process.env.E2E_PASSWORD ?? 'e2e-password' };

// CSP gate (#154, ADR 0002): this auto fixture collects CSP violations in the test's context from its first navigation
// (page events and Chromium console reports) and, taking `page` to read them before it closes, fails the test with any
// at its end. Page events live in each document and are lost on navigation; the console channel keeps those too.
// Specs take `test` from here: a top-level afterEach in this module would bind only to the first spec file loading it.
type CspViolation = { violatedDirective: string; blockedURI: string; sourceFile: string } | { console: string };
type CspWindow = Window & { __cspViolations?: CspViolation[] };
const cspConsole = new Map<BrowserContext, string[]>();
let cspArmedFor: string | undefined;
let lastStockResetFile: string | undefined;
export const test = base.extend<{ cspGate: void; freshScale: boolean }>({ cspGate: [async ({ page, freshScale }, use, testInfo) => {
  // Reset per file, not per test: a test may rely on stock an earlier test in the same file left.
  // After a failure, Playwright starts a new worker for the rest of the file, so the reset can run mid-file;
  // each test restores any stock it sells or sets.
  if (process.env.E2E_BACKEND_URL === undefined && lastStockResetFile !== testInfo.file) {
    await resetSeedStock(await adminToken());
    lastStockResetFile = testInfo.file;
  }
  cspArmedFor = testInfo.testId;
  await watchCsp(page.context());
  // Suite layouts were written at Regular; a test that needs a fresh till's default sets test.use({ freshScale: true }).
  if (!freshScale) await page.context().addInitScript(() => {
    try { localStorage['medusapos.scale'] ??= 'regular'; } catch { /* no localStorage on this document */ }
  });
  await use();
  const violations = (await Promise.all([...cspConsole.keys()].map(cspViolations))).flat();
  cspConsole.clear();
  // A route handler still in route.fetch() as the page closes fails the test (#2064). Offline first: without its route a
  // call the test had blocked would reach the store.
  await page.context().setOffline(true);
  // Only the pages still open: some tests close theirs and go on in another tab.
  for (const open of page.context().pages()) await open.unrouteAll({ behavior: 'ignoreErrors' });
  expect(violations, 'Content-Security-Policy violations').toEqual([]);
}, { auto: true }], freshScale: [false, { option: true }] });

// #667: a classic (15px) scrollbar, as on Windows and desktop Linux. Headless Chromium hides scrollbars and a launch option
// cannot be set for one describe group, so `classic` tests take their context from a browser launched without
// --hide-scrollbars. That draws classic scrollbars on Linux (CI); macOS overlays them unless its scroll bars are set to
// always show, so the group skips on a measured width of 0 there (app#1219). The launch keeps the runner's own options (headless, so
// --headed, and the traces dir); the runner traces every context made and saves the trace as the context closes, so the
// context closes before its browser.
export const classic = test.extend({
  context: async ({ playwright, launchOptions, headless, baseURL, viewport, userAgent, deviceScaleFactor, storageState }, use, testInfo) => {
    const browser = await playwright.chromium.launch({ ...launchOptions, headless, ignoreDefaultArgs: ['--hide-scrollbars'] });
    const context = await browser.newContext({ baseURL, viewport, userAgent, deviceScaleFactor, storageState });
    if (process.platform === 'darwin') {
      const page = await context.newPage();
      const classicBar = await page.evaluate(() => {
        const probe = document.body.appendChild(document.createElement('div'));
        probe.style.cssText = 'width: 100px; height: 100px; overflow: scroll';
        const width = probe.offsetWidth - probe.clientWidth;
        probe.remove();
        return width;
      });
      await page.close();
      if (classicBar === 0) {
        await context.close();
        await browser.close();
        return testInfo.skip(true, 'macOS overlays scrollbars here, so there is no classic bar to measure; Linux CI runs these tests');
      }
    }
    await use(context);
    await context.close();
    await browser.close();
  },
});

async function watchCsp(context: BrowserContext) {
  if (cspConsole.has(context)) return;
  const reports = cspConsole.set(context, []).get(context)!;
  context.on('console', message => { if (/Content[- ]Security[- ]Policy/.test(message.text())) reports.push(message.text()); });
  await context.addInitScript(() => {
    const found: CspViolation[] = (window as CspWindow).__cspViolations = [];
    addEventListener('securitypolicyviolation', ({ violatedDirective, blockedURI, sourceFile }) => found.push({ violatedDirective, blockedURI, sourceFile }));
  });
}

export async function cspViolations(context: BrowserContext): Promise<CspViolation[]> {
  const events = await Promise.all(context.pages().map(page => page.evaluate(() => (window as CspWindow).__cspViolations ?? []).catch(() => [])));
  return [...events.flat(), ...(cspConsole.get(context) ?? []).map(text => ({ console: text }))];
}

export async function resetCspViolations(context: BrowserContext) {
  cspConsole.get(context)?.splice(0);
  await Promise.all(context.pages().map(page => page.evaluate(() => (window as CspWindow).__cspViolations?.splice(0)).catch(() => {})));
}

// The e2e store has two regions and no default one, so a fresh till shows "Set up this till";
// the existing specs keep Europe (dk, 25% exclusive). Returns whether the choice screen showed;
// with `region` null it returns there, without choosing. Then opens the register, unless `register` is false; 'unsynced'
// opens it without waiting for the store, for a till whose register commands can't reach it (aborted, or no register capability).
// `as` signs in as another user than E2E_EMAIL (e2e/rbac).
export async function signIn(page: Page, region: string | null = 'Europe', register: boolean | 'unsynced' = true, as = credentials): Promise<boolean> {
  await submitSignIn(page, as);
  // The header heading since #361; a released build (e2e/carryover) shows the title only as TallyUI's body text.
  const setUp = page.getByRole('heading', { name: 'Set up this till', exact: true })
    .or(page.getByText('Set up this till', { exact: true })).first();
  const hosted = process.env.E2E_BACKEND_URL !== undefined;
  await expect(setUp.or(page.getByText(/Up to date · /))).toBeVisible({ timeout: hosted ? 5 * 60_000 : undefined });
  const chose = await setUp.isVisible();
  if (chose && region === null) return true;
  if (chose) await chooseRegion(page, region!);
  if (hosted) {
    await expect(page.getByText(/Up to date · [\d,.  ]+ products/)).toBeVisible({ timeout: 5 * 60_000 });
  } else {
    await expect(page.getByText(/Up to date · 5 products/)).toBeVisible();
  }
  if (register) await openRegister(page, undefined, register !== 'unsynced');
  return chose;
}

// Fills the sign-in form as `as` and submits it, with no wait for what follows.
export async function submitSignIn(page: Page, as = credentials) {
  expect(cspArmedFor, "CSP gate is off: take `test` from './helpers'").toBe(test.info().testId);
  await watchCsp(page.context());
  // e2e/carryover also signs in on the released build, whose field is still called Backend URL.
  const address = page.getByLabel(/^(Your store's address|Backend URL)$/);
  await page.goto('/login');
  await page.waitForLoadState('networkidle');
  await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
  await expect(address).toBeEditable();
  await expect(async () => {
    await address.clear();
    await address.fill(backend);
    await page.getByLabel('Email', { exact: true }).fill(as.email);
    await page.getByLabel('Password', { exact: true }).fill(as.password);
    await expect(address).toHaveValue(backend, { timeout: 1000 });
    await expect(page.getByLabel('Email', { exact: true })).toHaveValue(as.email, { timeout: 1000 });
    await expect(page.getByLabel('Password', { exact: true })).toHaveValue(as.password, { timeout: 1000 });
    await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeEnabled({ timeout: 1000 });
  }).toPass({ timeout: 20000 });
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

// Sale follows v2's device.ts phone boundary (ADR 0009, amended 2026-12-15).
export function phoneViewport(page: Page): boolean {
  const viewport = page.viewportSize();
  return viewport !== null && (viewport.width < 768 || viewport.height < 480);
}

// ADR 0017: paying needs an open register session. Binds this fresh till to Register 1 through the picker and
// opens it with `float` through the open card, both above the cart. On a phone they show in the cart view, which
// the header's register state opens even with an empty cart (the state is gone once open); it then returns to Products. The store keeps one open session per
// register (spec-42) and every earlier till left Register 1 open there, so this first closes the store's session, then
// waits for the store to apply this till's open (unless not `synced`): a refused open (ADR-078's conflict) fails here, not in a later sale; a missing open times out in 30 seconds.
// Not `picker`: the till is bound already (a demo cashier's own register, D0), so its open card shows with no picker.
// Returns the applied open (when `synced`).
export async function openRegister(page: Page, float = '100.00', synced = true, picker = true) {
  const phone = phoneViewport(page);
  await closeStoreRegister();
  const opened = synced && page.waitForResponse(response => isCommandPost(response.request())
    && (response.request().postDataJSON().commands as PostedCommand<unknown>[]).some(({ type }) => type === 'register.session.open'), { timeout: 30_000 });
  if (phone) await page.getByTestId('header-register-state').click();
  if (picker) await page.getByTestId('register-picker-row-register-1').click();
  await page.getByTestId('open-register-amount').fill(float);
  await page.getByTestId('open-register-button').click();
  let applied: PostedCommand<{ registerId: string }> | undefined;
  if (opened) {
    const response = await opened;
    const opens = (response.request().postDataJSON().commands as PostedCommand<{ registerId: string }>[]).filter(({ type }) => type === 'register.session.open');
    const { results = [] } = await response.json() as { results?: { id: string; status: string }[] };
    const result = results.find(({ id }) => opens.some(open => open.id === id));
    expect(result?.status, `The store refused this till's register.session.open: ${JSON.stringify(result)}`).toBe('applied');
    applied = opens.find(({ id }) => id === result!.id);
  }
  if (phone) await expect(page.getByTestId('header-register-state')).toHaveCount(0);
  else await expect(page.getByRole('button', { name: 'Open register panel', exact: true })).toBeVisible();
  await expect(page.getByTestId('open-register-card')).toHaveCount(0);
  if (phone) await productsTab(page).click();
  return applied;
}

// The register panel while a session is open: v2's one sheet (row 09c.5). Wide, the header's "Register ›", a phone (no
// register row, row 17a) the avatar, opens the user sheet; its "Pay in · Pay out · Close register" row opens the panel.
export async function openRegisterPanel(page: Page) {
  if (phoneViewport(page)) await page.getByTestId('user-menu').click();
  else await page.getByRole('button', { name: 'Open register panel', exact: true }).click();
  await page.getByTestId('cashier-sheet-drawer').click();
  await expect(page.getByTestId('register-panel')).toBeVisible();
}

export const cartTab = (page: Page) => page.getByRole('tab', { name: /^Cart/ });
export const productsTab = (page: Page) => page.getByRole('tab', { name: 'Products', exact: true });

// On "Set up this till": pick a region and continue.
export async function chooseRegion(page: Page, region: string) {
  await page.getByRole('radio', { name: region, exact: true }).click();
  await page.getByText('Continue', { exact: true }).click();
}

// The app frame: the rail on a window at least 768 x 480 (TallyUI's boundary), else the drawer behind the header's Menu.
export async function openArea(page: Page, area: 'POS' | 'Products' | 'Orders' | 'Reports' | 'Settings' | 'Customers') {
  const { width, height } = page.viewportSize() ?? { width: 1280, height: 720 };
  if (width < 768 || height < 480) await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: area, exact: true }).click();
}

// A TallyUI Switch's root is its track and its first child the thumb (row 15x.1, #480): the thumb lies inside the
// track, its centre right of the track's centre when the switch is on and left of it when off.
export async function expectSwitchThumbInTrack(sw: Locator) {
  const id = await sw.getAttribute('data-testid');
  const on = (await sw.getAttribute('aria-checked')) === 'true';
  const state = on ? 'on' : 'off';
  await expect(async () => {
    const r = await sw.boundingBox();
    const t = await sw.locator('> *').first().boundingBox();
    if (!r || !t) throw new Error(`no box for switch ${id} (${state})`);
    console.log(`switch ${id} ${state}: root ${r.x}-${r.x + r.width}, thumb ${t.x}-${t.x + t.width}`);
    expect(t.x >= r.x - 0.5 && t.x + t.width <= r.x + r.width + 0.5, `${id} (${state}) thumb inside its root`).toBe(true);
    const offset = t.x + t.width / 2 - (r.x + r.width / 2);
    if (on) expect(offset, `${id} (on) thumb centre right of the root centre`).toBeGreaterThan(0);
    else expect(offset, `${id} (off) thumb centre left of the root centre`).toBeLessThan(0);
  }).toPass();
}

// The current till completes on the last take. Carryover step A drives released tills that still
// need Complete sale, including the separate split tender. Wait for the paid screen in either case.
export async function completeSale(page: Page) {
  const paid = page.getByRole('button', { name: 'New sale', exact: true });
  const complete = page.getByTestId('tender-complete').or(page.getByTestId('split-tender-complete'))
    .or(page.getByRole('button', { name: 'Complete sale', exact: true })).and(page.getByRole('button', { disabled: false }));
  await expect(paid.or(complete).first()).toBeVisible();
  // The pane can disappear as the save lands, so check and press in the same browser turn.
  await complete.filter({ visible: true }).evaluateAll(([button]) => (button as HTMLElement | undefined)?.click());
  await expect(paid).toBeVisible();
}

// Numeric cash is in EUR major units. Return the displayed receipt total before New sale.
export async function sellBySku(page: Page, skus: string[], cash: 'exact' | number | 'external') {
  const search = page.getByPlaceholder(productSearchPlaceholder);
  for (const sku of skus) {
    await search.fill(sku);
    await search.press('Enter');
    try {
      await expect(search).toHaveValue('');
    } catch (error) {
      try {
        const snapshot = await page.evaluate(() => (window as Window & { __medusaposCatalogue?: unknown }).__medusaposCatalogue);
        const body = JSON.stringify(snapshot ?? null, null, 2);
        console.log(`Catalogue snapshot after SKU lookup failed for ${sku}:\n${body}`);
        await test.info().attach('catalogue-snapshot', { body, contentType: 'application/json' });
      } finally {
        throw error;
      }
    }
  }
  if (cash === 'external') {
    await startTender(page, 'external', 'e2e-offline-terminal');
    if (await tenderPane(page)) await completeSale(page);
    else {
      await page.getByLabel('Terminal reference', { exact: true }).fill('e2e-offline-terminal');
      await page.getByRole('button', { name: 'Payment approved on terminal', exact: true }).click();
    }
  } else {
    await startTender(page, 'cash');
    await tenderCash(page, cash);
    await completeSale(page);
  }
  const newSale = page.getByRole('button', { name: 'New sale', exact: true });
  await expect(newSale).toBeVisible();
  const receiptText = (await page.getByLabel(/^Total: /).getAttribute('aria-label')) ?? '';
  const total = Number(receiptText.replace(/[^\d.,]/g, '').replace(',', '.'));
  await newSale.click();
  return total;
}

// Opens the tender as the loaded build offers it. The current build's cart foot (TallyUI 3.18.0) has one Checkout that
// opens the pane on Cash, where the Card terminal tile then takes the whole balance; the released build's cart has Cash
// and Card terminal buttons. Read from the screen, as tenderPane() is.
// TallyUI 5.0.0 (tender-pane.tsx:154): a taken card leg shows no reference box, so the pane's is filled before Take.
export async function startTender(page: Page, method: 'cash' | 'external', reference?: string) {
  const checkout = page.getByTestId('cart-checkout');
  const released = page.getByRole('button', { name: method === 'cash' ? 'Cash' : 'Card terminal', exact: true });
  await expect(checkout.or(released).first()).toBeVisible();
  if (!await checkout.isVisible()) return released.click();
  await checkout.click();
  if (method === 'external') {
    await page.getByTestId('tender-method-external').click();
    if (reference !== undefined) await page.getByLabel('Terminal reference', { exact: true }).fill(reference);
    await page.getByTestId('tender-take').click();
    await confirmOfflineTake(page);
  }
}

// Every helper take pays the balance. Confirm the offline question if it appears, or accept
// the paid screen or an enabled completion button for an online take.
export async function confirmOfflineTake(page: Page) {
  const confirm = page.getByTestId('tender-offline-confirm-confirm');
  const taken = page.getByTestId('tender-complete').and(page.locator(':enabled'))
    .or(page.getByRole('button', { name: 'New sale', exact: true }));
  await expect(confirm.or(taken).first()).toBeVisible();
  if (await confirm.isVisible()) await confirm.click();
}

// Which tender is on screen once the tender is opened (startTender): true for TallyUI 3.14.0's tender pane (the current
// build), false for the released build's TallyUI 3.8.0 tender (Cash Tendered, or Payment approved on terminal), which
// carryover step A drives through these same helpers. Read from what is visible, never a build flag: the helpers
// serve both builds in one run, and only the screen says which one is loaded.
export async function tenderPane(page: Page): Promise<boolean> {
  // An external take in startTender may already have reached the paid screen.
  const pane = page.getByTestId('tender-pane').or(page.getByRole('button', { name: 'New sale', exact: true }));
  const released = page.getByText('Cash Tendered', { exact: true })
    .or(page.getByRole('button', { name: 'Payment approved on terminal', exact: true }));
  await expect(pane.or(released).first()).toBeVisible();
  return pane.isVisible();
}

// Enters cash on the open cash tender. A full take can go straight to the paid screen. Numeric cash is in EUR major units.
// The pane takes it as a leg: its Exact chip, or the amount keyed in (no decimal key: digits shift in from the right),
// then Take. The released tender's path is the one sellBySku has always taken.
export async function tenderCash(page: Page, cash: 'exact' | number) {
  if (await tenderPane(page)) {
    if (cash === 'exact') await page.getByTestId('tender-quick-exact').click();
    else {
      const keypad = page.getByTestId('tender-keypad');
      await keypad.getByRole('button', { name: 'Clear', exact: true }).click();
      for (const digit of cash.toFixed(2).replace(/\D/g, '')) await keypad.getByRole('button', { name: digit, exact: true }).click();
    }
    await page.getByTestId('tender-take').click();
    await confirmOfflineTake(page);
    await expect(page.getByTestId('tender-complete').and(page.locator(':enabled'))
      .or(page.getByRole('button', { name: 'New sale', exact: true }))).toBeVisible();
    return;
  }
  const tender = page.getByText('Cash Tendered', { exact: true }).locator('..');
  const amount = tender.locator('input');
  if (cash === 'exact') {
    // The first quick amount is the exact total, followed by rounded amounts.
    await tender.locator('[tabindex="0"]').first().click();
    await amount.fill(await amount.inputValue());
  } else {
    await amount.fill(cash.toFixed(2));
  }
}

// The cart's totals row named `label` (Subtotal, Discount, Total, …), in its footer: TallyUI 3.14.0's cart also heads
// its columns Qty, Item, Price and Total.
export function cartTotalRow(page: Page, label: string) {
  return page.getByTestId('cart-footer').getByText(label, { exact: true }).locator('..');
}

// The cart's tax row `index` (label, its Including/Excluding tax tag, amount) by its testID: TallyUI 4.0.0 sets the
// label and its tag in a row of their own, so cartTotalRow's parent of the label holds no amount.
export function cartTaxRow(page: Page, index = 0) {
  return page.getByTestId('cart-footer').getByTestId(`cart-total-tax-${index}`);
}

// The cart's item for the line named `name`: its CartLine row and discount chips. Found from the line's own quantity
// popover trigger (item > CartLine row > quantity cell > trigger): TallyUI 3.19.0's popover editor draws no Remove
// button under the line, and a product tile of the same name never matches.
export function cartLine(page: Page, name: string) {
  return page.getByRole('button', { name: `Edit quantity of ${name}`, exact: true }).locator('../../..');
}

// The line's CartLine row, its cells in column order: quantity, name, unit price (hidden on a phone), total.
export function cartLineRow(page: Page, name: string) {
  return cartLine(page, name).locator(':scope > div').first();
}

// The line's quantity cell, the row's first.
export function cartLineQuantity(page: Page, name: string) {
  return cartLineRow(page, name).locator(':scope > div').first();
}

type SalePayload = {
  clientOrderId: string; totalMinor: number; taxMinor: number;
  lines: { variantId: string; quantity: number; unitPriceMinor: number }[];
  payments: { method: string }[];
};

export type PostedCommand<P> = { id: string; type: string; version: number; payload: P; status?: string; code?: string };
const isCommandPost = (request: Request) => request.method() === 'POST' && request.url() === `${backend}/tally/v1/commands`;

// The response applying the sale itself, not a register command's that may come first or share its batch.
export const appliedResponse = (page: Page) => page.waitForResponse(async (response) => {
  const request = response.request();
  if (request.method() !== 'POST' || response.url() !== `${backend}/tally/v1/commands`) return false;
  const sales = request.postDataJSON().commands.filter((command: { type: string }) => command.type === 'order.create');
  return ((await response.json()).results ?? []).some((result: { id: string; status: string }) =>
    result.status === 'applied' && sales.some((sale: { id: string }) => sale.id === result.id));
});
// That batch held exactly one sale; its results, by the sale's command id.
export async function saleResults(response: Response) {
  const sales = response.request().postDataJSON().commands.filter((command: { type: string }) => command.type === 'order.create');
  expect(sales).toHaveLength(1);
  return (await response.json()).results.filter((result: { id: string }) => result.id === sales[0].id);
}

// Every `type` command the till POSTs to /tally/v1/commands, once per attempt, each with the status the store last
// answered for its id (and its refusal's `code`). The till sends its register facts there too (register >= 1), so sale tests take order.create.
export function captureCommands<P>(page: Page, type = 'order.create'): PostedCommand<P>[] {
  const commands: PostedCommand<P>[] = [];
  page.on('request', request => {
    if (isCommandPost(request)) commands.push(...(request.postDataJSON().commands as PostedCommand<P>[]).filter(command => command.type === type));
  });
  page.on('response', async response => {
    if (!isCommandPost(response.request())) return;
    const { results = [] } = await response.json().catch(() => ({})) as { results?: { id: string; status: string; error?: { code: string } }[] };
    for (const { id, status, error } of results) for (const command of commands) if (command.id === id) Object.assign(command, { status, code: error?.code });
  });
  return commands;
}

// The sales POSTed to /tally/v1/commands (order.create only), one per clientOrderId however often it was sent.
export function captureSales(page: Page) {
  const sales = new Map<string, SalePayload>();
  page.on('request', request => {
    if (!isCommandPost(request)) return;
    for (const { type, payload } of request.postDataJSON().commands as PostedCommand<SalePayload>[]) {
      if (type === 'order.create') sales.set(payload.clientOrderId, payload);
    }
  });
  return sales;
}

export async function adminToken(): Promise<string> {
  const response = await fetch(`${backend}/auth/user/emailpass`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credentials),
  });
  expect(response.ok, await response.clone().text()).toBeTruthy();
  return (await response.json()).token;
}

// One register command POSTed to the store as another till would (device `e2e`); returns the store's result for it.
async function postStoreRegisterCommand(type: string, version: number, payload: Record<string, unknown>) {
  const at = new Date().toISOString();
  const response = await fetch(`${backend}/tally/v1/commands`, { method: 'POST', headers: { Authorization: `Bearer ${await adminToken()}`,
    'Content-Type': 'application/json', 'X-Tally-Protocol': '1' }, body: JSON.stringify({ commands: [{
    id: crypto.randomUUID(), type, version, createdAt: at, deviceId: 'e2e', attempt: 1,
    payload: { ...payload, ...(type === 'register.session.open' ? { openedAt: at } : type === 'register.closure.submit' ? {} : { at }) },
  }] }) });
  const { results } = await response.json();
  expect(results).toHaveLength(1);
  return results[0] as { status: string; error?: { code: string; data?: Record<string, unknown> } };
}

// As postStoreRegisterCommand, for a command the store must apply.
async function storeRegisterCommand(type: string, version: number, payload: Record<string, unknown>) {
  expect(await postStoreRegisterCommand(type, version, payload)).toMatchObject({ status: 'applied' });
}

export type StoreRegisterSession = { id: string; status: string; expected?: { cash: number }; salesCount?: number };

export type StoreRegisterCounters = { lastClosureNumber: number; perpetualSalesTotalMinor: number; perpetualRefundsTotalMinor: number };

// The store's read of `registerId` (its live session, else the latest opened, and the register's counters), or {} when it has none.
export async function storeRegister(registerId = 'register-1'): Promise<{ session?: StoreRegisterSession; counters?: StoreRegisterCounters }> {
  const state = await fetch(`${backend}/tally/v1/registers/${registerId}`, { headers: { Authorization: `Bearer ${await adminToken()}` } });
  return state.status === 404 ? {} : await state.json();
}

// The number the store takes for `registerId`'s next closure, as its closure sheet names it ("Closure #n"): a till
// adopts the store's counters from its applied register commands (TallyUI #651), so a fresh till's first closure
// follows every earlier till's, not #1. Read once this till's open is applied and before it closes.
export async function nextStoreClosure(registerId = 'register-1') {
  const { counters } = await storeRegister(registerId);
  return `Closure #${(counters?.lastClosureNumber ?? 0) + 1}`;
}

// The store keeps one open session per register (spec-42); this closes the store's open session, as a till would.
export async function closeStoreRegister(registerId = 'register-1') {
  const { session } = await storeRegister(registerId);
  if (!session || session.status === 'closed') return;
  await storeRegisterCommand('register.session.transition', 1, { sessionId: session.id, status: 'closed' });
}

// Another till (`deviceName`) opens `registerId` at the store with a register v2 open (ADR-078); it must be closed first,
// unless the open takes over (`supersedes`) its live session. Returns the new session's id.
export async function openStoreRegister(deviceName: string, registerId = 'register-1', supersedes?: string) {
  const sessionId = crypto.randomUUID();
  await storeRegisterCommand('register.session.open', 2, { sessionId, registerId, countedFloatMinor: 10000, deviceName, ...(supersedes ? { supersedes } : {}) });
  return sessionId;
}

// apps/expo/lib/reports.ts localDay: the till's Today is local; the store files by business_day, else the UTC date of openedAt.
function localDay(at: Date): string {
  return `${String(at.getFullYear()).padStart(4, '0')}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`;
}

// Another till's closure counted at openStoreRegister's €100.00 float, filed on the till's local day: v1 by default, v3 for a store-judged close.
export async function submitStoreClosure(sessionId: string, number: number, registerId = 'register-1', judged?: { tillExpectedMinor: number }) {
  const { counters } = await storeRegister(registerId);
  const now = new Date();
  const at = now.toISOString();
  const closureId = crypto.randomUUID();
  await storeRegisterCommand('register.closure.submit', judged ? 3 : 1, { closureId, sessionId, registerId, number,
    businessDay: localDay(now),
    openedAt: at, closedAt: at, tillExpected: { cash: judged?.tillExpectedMinor ?? 10000 }, counted: { cash: 10000 }, periodSalesTotalMinor: 0, periodRefundsTotalMinor: 0,
    perpetualSalesTotalMinor: counters?.perpetualSalesTotalMinor ?? 0, perpetualRefundsTotalMinor: counters?.perpetualRefundsTotalMinor ?? 0,
    unsyncedCount: 0, unsyncedTotalMinor: 0, softwareVersion: 'e2e', orderIds: [], movementIds: [] });
  return closureId;
}

// Another till's plain v2 open of `registerId`, expected to be refused because a session is live there; the refusal's
// data names the live session's till (`deviceName`, ADR 0022 point 4).
export async function refusedStoreOpen(registerId = 'register-1') {
  const result = await postStoreRegisterCommand('register.session.open', 2,
    { sessionId: crypto.randomUUID(), registerId, countedFloatMinor: 10000, deviceName: 'Probe till' });
  expect(result).toMatchObject({ status: 'rejected', error: { code: 'register_session_already_open' } });
  return result.error?.data ?? {};
}

export async function createAdminCustomer(token: string, email: string, firstName: string, lastName: string): Promise<string> {
  const response = await fetch(`${backend}/admin/customers`, { method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ email, first_name: firstName, last_name: lastName }) });
  expect(response.ok, await response.clone().text()).toBeTruthy();
  return (await response.json()).customer.id;
}

export type AdminOrder = {
  id: string; display_id: number; metadata: { tally_client_id?: string; tally_note?: string; tally_order_meta?: { key: string; value: string }[] }; total: number;
  status: string; payment_status: string; customer_id: string | null;
  payment_collections: { amount: number; status: string }[];
  items: { quantity: number; variant_id: string }[];
};

export async function ordersByClientId(token: string): Promise<AdminOrder[]> {
  const fields = 'id,display_id,metadata,total,status,payment_status,customer_id,payment_collections.amount,payment_collections.status,items.quantity,items.variant_id';
  const all: AdminOrder[] = [];
  let count: number;
  do {
    const response = await fetch(`${backend}/admin/orders?limit=100&offset=${all.length}&fields=${fields}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(response.ok, await response.clone().text()).toBeTruthy();
    const body = await response.json();
    all.push(...body.orders);
    count = body.count;
  } while (all.length < count);
  return all.filter(order => order.metadata?.tally_client_id);
}

export async function stockBySku(token: string): Promise<Record<string, number>> {
  const skus = ['E2E-1', 'E2E-2', 'E2E-3', 'E2E-4', 'E2E-5'].map(sku => `sku[]=${sku}`).join('&');
  const response = await fetch(`${backend}/admin/inventory-items?limit=100&fields=sku,location_levels.stocked_quantity&${skus}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(response.ok, await response.clone().text()).toBeTruthy();
  const { inventory_items } = await response.json();
  return Object.fromEntries(inventory_items.map((item: { sku: string; location_levels: { stocked_quantity: number }[] }) =>
    [item.sku, item.location_levels.reduce((total, level) => total + Number(level.stocked_quantity), 0)]));
}

// A single SKU's inventory level at its (single) e2e stock location, for tests that flip one
// variant's stock status server-side and need to restore it afterwards.
export async function inventoryLevel(token: string, sku: string): Promise<{ inventoryItemId: string; locationId: string; stockedQuantity: number }> {
  const response = await fetch(`${backend}/admin/inventory-items?limit=1&sku[]=${sku}&fields=id,sku,location_levels.location_id,location_levels.stocked_quantity`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(response.ok, await response.clone().text()).toBeTruthy();
  const { inventory_items } = await response.json();
  const [item] = inventory_items as { id: string; location_levels: { location_id: string; stocked_quantity: number }[] }[];
  const [level] = item.location_levels;
  return { inventoryItemId: item.id, locationId: level.location_id, stockedQuantity: Number(level.stocked_quantity) };
}

export async function setInventoryLevel(token: string, inventoryItemId: string, locationId: string, stockedQuantity: number): Promise<void> {
  const response = await fetch(`${backend}/admin/inventory-items/${inventoryItemId}/location-levels/${locationId}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ stocked_quantity: stockedQuantity }),
  });
  expect(response.ok, await response.clone().text()).toBeTruthy();
}

// Seed levels from seed-e2e.ts at the e2e store's single stock location.
const seedStock = { 'E2E-1': 50, 'E2E-2': 50, 'E2E-3': 50, 'E2E-4': 50, 'E2E-4B': 50, 'E2E-5': 2, 'E2E-U': 50 };

export async function resetSeedStock(token: string): Promise<void> {
  // E2E_APP_URL requires E2E_BACKEND_URL, so this also skips hosted app runs.
  if (process.env.E2E_BACKEND_URL !== undefined) return;
  for (const [sku, quantity] of Object.entries(seedStock)) {
    const { inventoryItemId, locationId } = await inventoryLevel(token, sku);
    await setInventoryLevel(token, inventoryItemId, locationId, quantity);
  }
}

export async function variantIdBySku(token: string, sku: string): Promise<string> {
  const response = await fetch(`${backend}/admin/product-variants?limit=1&sku[]=${sku}&fields=id,sku`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(response.ok, await response.clone().text()).toBeTruthy();
  const { variants } = await response.json();
  const [variant] = variants as { id: string }[];
  return variant.id;
}

// An order the store has that no till rang up, like a web-shop order: a converted admin draft order, with the given
// billing address (Medusa's own field names) when there is one.
export async function createStoreOnlyOrder(token: string, sku: string, email: string,
  billingAddress?: Record<string, string>): Promise<{ id: string; displayId: number }> {
  const get = async (path: string) => {
    const response = await fetch(`${backend}${path}`, { headers: { Authorization: `Bearer ${token}` } });
    expect(response.ok, await response.clone().text()).toBeTruthy();
    return response.json();
  };
  const post = async (path: string, body?: unknown) => {
    const response = await fetch(`${backend}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.ok, await response.clone().text()).toBeTruthy();
    return response.json();
  };
  const { regions } = await get('/admin/regions?limit=100&fields=id,name');
  const regionId: string = regions.find((entry: { name: string }) => entry.name === 'Europe').id;
  const { stores } = await get('/admin/stores?fields=id,default_sales_channel_id');
  const { draft_order } = await post('/admin/draft-orders', {
    region_id: regionId, sales_channel_id: stores[0].default_sales_channel_id, email,
    items: [{ variant_id: await variantIdBySku(token, sku), quantity: 1 }],
    ...(billingAddress ? { billing_address: billingAddress } : {}),
  });
  const { order } = await post(`/admin/draft-orders/${draft_order.id}/convert-to-order?fields=id,display_id`);
  return { id: order.id, displayId: order.display_id };
}

// A store-front order through Medusa's store API (the publishable key, Europe, in-store pickup, the system payment
// provider): a web order no till rang, of `quantity` units of `sku`. Returns its id and gross in minor units.
export async function placeWebOrder(token: string, sku: string, quantity = 1): Promise<{ id: string; totalMinor: number }> {
  const admin = { headers: { Authorization: `Bearer ${token}` } };
  const { regions } = await (await fetch(`${backend}/admin/regions?limit=100&fields=id,name`, admin)).json();
  const regionId = regions.find((entry: { name: string }) => entry.name === 'Europe').id;
  const { api_keys } = await (await fetch(`${backend}/admin/api-keys?type=publishable&fields=token,revoked_at`, admin)).json();
  const key = api_keys.find((entry: { revoked_at: string | null }) => !entry.revoked_at).token;
  const store = async (path: string, body?: unknown) => {
    const response = await fetch(`${backend}/store${path}`, { method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', 'x-publishable-api-key': key }, body: body === undefined ? undefined : JSON.stringify(body) });
    expect(response.ok, await response.clone().text()).toBeTruthy();
    return response.json();
  };
  const { cart } = await store('/carts', { region_id: regionId, email: `web-${crypto.randomUUID()}@example.com`, shipping_address:
    { first_name: 'Web', last_name: 'Order', address_1: 'Nyhavn 1', city: 'Copenhagen', postal_code: '1051', country_code: 'dk' } });
  await store(`/carts/${cart.id}/line-items`, { variant_id: await variantIdBySku(token, sku), quantity });
  const { shipping_options } = await store(`/shipping-options?cart_id=${cart.id}`);
  await store(`/carts/${cart.id}/shipping-methods`, { option_id: shipping_options[0].id });
  const { payment_collection } = await store('/payment-collections', { cart_id: cart.id });
  await store(`/payment-collections/${payment_collection.id}/payment-sessions`, { provider_id: 'pp_system_default' });
  const completed = await store(`/carts/${cart.id}/complete`, {});
  expect(completed.type, JSON.stringify(completed)).toBe('order');
  return { id: completed.order.id, totalMinor: Math.round(completed.order.total * 100) };
}

// Fulfils every item of a web order at the store's stock location (Medusa's admin fulfilment route), as collecting or
// shipping it would; Medusa returns only fulfilled units.
export async function fulfilWebOrder(token: string, orderId: string): Promise<void> {
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
  const { order } = await (await fetch(`${backend}/admin/orders/${orderId}`, { headers })).json();
  const { stock_locations } = await (await fetch(`${backend}/admin/stock-locations?limit=1&fields=id`, { headers })).json();
  const response = await fetch(`${backend}/admin/orders/${orderId}/fulfillments`, { method: 'POST', headers, body: JSON.stringify({
    location_id: stock_locations[0].id, items: order.items.map((item: { id: string; quantity: number }) => ({ id: item.id, quantity: item.quantity })) }) });
  expect(response.ok, await response.clone().text()).toBeTruthy();
}

// Adds one E2E-1 by scanning its SKU into the search box.
export async function addE2E1(page: Page) {
  const search = page.getByPlaceholder(productSearchPlaceholder);
  await search.fill('E2E-1');
  await search.press('Enter');
  await expect(search).toHaveValue('');
}

// Opens the discount form of the cart's one line, as the loaded build offers it. The current build (TallyUI 3.19.0's
// popover editor) has Discount in the line's price popover, or in its quantity popover where the cart shows no price
// column (a phone); the released build has a Discount action under the line.
async function openLineDiscount(page: Page) {
  const quantity = page.getByTestId('quantity-popover-trigger');
  const released = page.getByText('Discount', { exact: true });
  await expect(quantity.or(released).first()).toBeVisible();
  if (!await quantity.count()) return released.click();
  const price = page.getByTestId('price-popover-trigger');
  await (await price.isVisible() ? price : quantity).click();
  await page.getByTestId(/^(price|quantity)-popover-action-discount$/).click();
  // TallyUI 4.0.0's popover stays mounted (its own Apply too) while it animates out.
  await expect(page.getByRole('dialog')).toHaveCount(0);
}

// Applies a discount from the cart's one line (its Discount action) or the cart's + menu.
export async function discount(page: Page, opener: 'line' | 'order', type: 'Percent' | 'Amount', value: string) {
  if (opener === 'line') await openLineDiscount(page);
  else {
    await page.getByTestId('cart-add-menu').click();
    await page.getByRole('menuitem', { name: 'Add Discount', exact: true }).click();
  }
  await page.getByRole('button', { name: type, exact: true }).click();
  await page.getByLabel('Discount value', { exact: true }).fill(value);
  // The line keeps the inline form's Apply; the + menu's left sheet has v2's "Add discount" footer.
  if (opener === 'line') await page.getByRole('button', { name: 'Apply', exact: true }).click();
  else await page.getByTestId('add-discount-submit').click();
}

/** Presses Confirm in the refund's own dialog, over the refund modal (6.52.0). TallyUI ignores a press in its first 500 ms. */
export async function confirmRefund(modal: Locator) {
  const confirm = modal.page().getByTestId('refund-confirm');
  await expect(confirm).toBeVisible();
  await modal.page().waitForTimeout(600);
  await confirm.click();
}

/** Types a line's quantity in the refund form: `box` is its `refund-qty-…` element, which opens a keypad. */
export async function chooseRefundQuantity(box: Locator, units: number): Promise<void> {
  const page = box.page();
  await box.getByRole('button').click();
  for (const digit of String(units)) await page.getByTestId(`count-popover-keypad-key-${digit}`).click();
  await page.getByTestId('count-popover-done').click();
  await expect(page.getByTestId('count-popover-overlay')).toHaveCount(0);
  await expect(box).toHaveText(String(units));
}

/**
 * Refunds in the Orders sheet's refund form (#569): the first line's `units` (0 leaves the quantities as chosen), or every line's whole remaining quantity,
 * then the reason, Process Refund and its confirmation. Polled as text, so a refusal fails with the form's own message.
 * Returns the form's Refund Total in minor units (the e2e store's currency has two decimals), read before submitting.
 */
export async function refundInModal(page: Page, { units, reason, adjustment }: { units?: number; reason: string; adjustment?: string }): Promise<number> {
  const modal = page.getByTestId('refund-modal');
  await expect(modal).toBeVisible();
  const steppers = modal.locator('[data-testid^="refund-qty-"]');
  const lines = units === undefined ? await steppers.count() : units === 0 ? 0 : 1;
  for (let index = 0; index < lines; index++) {
    const stepper = steppers.nth(index);
    const lineId = ((await stepper.getAttribute('data-testid')) ?? '').slice('refund-qty-'.length);
    const target = units ?? Number(await modal.getByTestId(`refund-remaining-${lineId}`).textContent());
    await chooseRefundQuantity(stepper, target);
  }
  if (adjustment !== undefined) await modal.getByTestId('refund-adjustment').fill(adjustment);
  await modal.getByTestId('refund-reason').fill(reason);
  await expect(modal.getByTestId('refund-estimate-label')).toHaveCount(0, { timeout: 15_000 });
  const messages = async () => [...await modal.getByTestId('refund-error').allTextContents(),
    ...await modal.getByTestId('refund-invalid').allTextContents()].join(' | ');
  await expect.poll(messages).toBe('');
  const totalMinor = Number(((await modal.getByTestId('refund-total').textContent()) ?? '').replace(/\D/g, ''));
  await modal.getByTestId('refund-submit').click();
  await confirmRefund(modal);
  await expect.poll(async () => await modal.count() === 0 ? 'closed' : await messages() || 'open', { timeout: 15_000 }).toBe('closed');
  return totalMinor;
}

// When a refund's store copy lands, the sheet reflows and adds the pinned Refund bar.
// That can move Close mid-click and drop the press (#925).
// Wait for pending refund cards on both the till-sale and store-order sheets.
export async function closeOrderDetail(page: Page, kind: 'order' | 'store' = 'order'): Promise<void> {
  const sheet = page.getByTestId(kind === 'store' ? 'store-order-detail-sheet' : 'order-detail-sheet');
  const refunds = sheet.getByTestId(kind === 'store' ? 'store-order-refunds' : 'order-refunds');
  await expect(refunds.getByText('Awaiting store', { exact: true })).toHaveCount(0, { timeout: 15_000 });
  await sheet.getByTestId('order-detail-close').click();
  await expect(sheet).toHaveCount(0);
}

// v2's Download PDF: the chosen template saved as a file, no printer involved. Returns the file's bytes and its page's
// picture, decoded by the browser, and its suggested file name.
export async function downloadedPdf(page: Page) {
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('paid-download-pdf').click()]);
  expect(download.suggestedFilename()).toMatch(/^receipt-[A-Za-z0-9_-]+\.pdf$/);
  const bytes = await readFile((await download.path())!);
  expect(bytes.length).toBeGreaterThan(2000);
  expect(bytes.length).toBeLessThan(300_000);
  expect(bytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  // The page is one picture filling it, a JPEG (/DCTDecode) whose stream is a whole JPEG file. Decoded, a receipt's
  // text makes at least 1% of its pixels dark (luminance < 128), where a blank white page has none; at most half,
  // since a never-drawn (transparent) canvas encodes to solid black. Size alone passed a blank page before.
  const text = bytes.toString('latin1');
  const image = text.indexOf('/DCTDecode');
  expect(image).toBeGreaterThan(-1);
  const start = text.indexOf('stream\n', image) + 'stream\n'.length;
  const jpeg = bytes.subarray(start, text.indexOf('\nendstream', start)).toString('base64');
  const picture = await page.evaluate(async (base64) => {
    const file = new Blob([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))], { type: 'image/jpeg' });
    const bitmap = await createImageBitmap(file);
    const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')!;
    context.drawImage(bitmap, 0, 0);
    const pixels = context.getImageData(0, 0, bitmap.width, bitmap.height).data;
    let dark = 0;
    for (let i = 0; i < pixels.length; i += 4) if (0.299 * pixels[i] + 0.587 * pixels[i + 1] + 0.114 * pixels[i + 2] < 128) dark += 1;
    return { width: bitmap.width, height: bitmap.height, dark: dark / (bitmap.width * bitmap.height) };
  }, jpeg);
  expect(picture.dark).toBeGreaterThanOrEqual(0.01);
  expect(picture.dark).toBeLessThanOrEqual(0.5);
  return { bytes, picture, fileName: download.suggestedFilename() };
}

// A keyboard-wedge scan as a real scanner sends it: key times come from the hardware, not from when the keys are sent.
// CDP Input.dispatchKeyEvent stamps each key exactly gapMs apart (seconds since epoch), so a slow CI runner cannot stretch
// a gap past the scan threshold (#881). The stamps end ~100 ms in the past, well inside the app's 1 s event-age window.
// sendPauseMs only slows the sends, for the helper's own proof test.
const lastWedgeStampMs = new WeakMap<Page, number>();
export async function wedgeScan(page: Page, code: string, options: { gapMs?: number; enter?: boolean; sendPauseMs?: number } = {}): Promise<void> {
  const { gapMs = 10, enter = false, sendPauseMs = 0 } = options;
  const shifted: Record<string, string> = { '!': 'Digit1', '@': 'Digit2', '#': 'Digit3', '$': 'Digit4', '%': 'Digit5' };
  const keys = [...code].map((key) => {
    const upper = key.toUpperCase();
    if (/^[A-Z]$/.test(upper)) return { key, text: key, code: `Key${upper}`, windowsVirtualKeyCode: upper.charCodeAt(0) };
    if (/^\d$/.test(key)) return { key, text: key, code: `Digit${key}`, windowsVirtualKeyCode: key.charCodeAt(0) };
    if (key === '-') return { key, text: key, code: 'Minus', windowsVirtualKeyCode: 189 };
    if (shifted[key]) return { key, text: key, code: shifted[key], windowsVirtualKeyCode: shifted[key].charCodeAt(5) };
    return { key, text: key };
  });
  if (enter) keys.push({ key: 'Enter', text: '\r', code: 'Enter', windowsVirtualKeyCode: 13 });
  const session = await page.context().newCDPSession(page);
  try {
    // Back-dating would stamp a scan sent soon after another 24-150 ms after it, a broken scan (TU WEDGE_END_OF_SCAN_MS
    // is 150 ms), or even before it. A scanner's scans follow each other, so wait until this one starts 200 ms after the last.
    const stampBase = async () => (await page.evaluate(() => Date.now())) - (keys.length - 1) * gapMs - 100;
    let base = await stampBase();
    const earliest = (lastWedgeStampMs.get(page) ?? -Infinity) + 200;
    if (base < earliest) { await page.waitForTimeout(earliest - base); base = await stampBase(); }
    lastWedgeStampMs.set(page, base + (keys.length - 1) * gapMs);
    for (const [i, key] of keys.entries()) {
      const timestamp = (base + i * gapMs) / 1000;
      for (const type of ['keyDown', 'keyUp'] as const) {
        await session.send('Input.dispatchKeyEvent', type === 'keyDown' ? { type, timestamp, ...key } : { type, timestamp, key: key.key, code: key.code, windowsVirtualKeyCode: key.windowsVirtualKeyCode });
        if (sendPauseMs > 0) await page.waitForTimeout(sendPauseMs);
      }
    }
  } finally {
    await session.detach();
  }
}
