import { expect } from '@playwright/test';
import { adminToken, backend, captureCommands, createStoreOnlyOrder, inventoryLevel, openArea, ordersByClientId, sellBySku,
  setInventoryLevel, signIn, test, type PostedCommand } from './helpers';

// v2's Orders table (DEMO row 10): the Billing Address column, read from each row's Medusa order, and the day headers
// between rows. Sells only E2E-3, which no other spec counts on, and gives its stock back after.
type Sale = { clientOrderId: string };
const WEB_BILLING = { first_name: 'Web', last_name: 'Shopper', address_1: 'Vesterbrogade 12', city: 'Copenhagen',
  postal_code: '1620', country_code: 'dk' };

let token: string;
let level: Awaited<ReturnType<typeof inventoryLevel>>;
let commands: PostedCommand<Sale>[];
test.beforeEach(async ({ page }) => {
  token = await adminToken();
  level = await inventoryLevel(token, 'E2E-3');
  commands = captureCommands<Sale>(page);
});
test.afterEach(async () => {
  try {
    await expect.poll(() => commands.every(({ status }) => status === 'applied')).toBe(true);
  } finally {
    await setInventoryLevel(token, level.inventoryItemId, level.locationId, level.stockedQuantity);
  }
});

// The store order's billing address as the cell writes it: street, city, province, postcode, upper-case country.
async function medusaBillingText(orderId: string): Promise<string> {
  const fields = 'id,billing_address.address_1,billing_address.address_2,billing_address.city,billing_address.province,'
    + 'billing_address.postal_code,billing_address.country_code';
  const response = await fetch(`${backend}/admin/orders/${orderId}?fields=${fields}`, { headers: { Authorization: `Bearer ${token}` } });
  expect(response.ok, await response.clone().text()).toBeTruthy();
  const { order } = await response.json();
  const address = order.billing_address ?? {};
  return [address.address_1, address.address_2, address.city, address.province, address.postal_code,
    address.country_code?.toUpperCase()].map((part) => part?.trim() ?? '').filter((part) => part !== '').join(', ');
}

test('the Orders search stops at 640 px with room before settings on a wide window', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page);
  await openArea(page, 'Orders');
  const search = (await page.getByTestId('orders-search').locator('..').boundingBox())!;
  const settings = (await page.getByTestId('orders-settings-button').boundingBox())!;
  expect(search.width).toBeLessThanOrEqual(640);
  expect(settings.x - (search.x + search.width)).toBeGreaterThan(24);
});

test("the count stays in Orders' footer with ⟳, and the Offline mark shows before the search when the network drops", async ({ page }) => {
  await signIn(page);
  await sellBySku(page, ['E2E-3'], 'exact');
  await expect.poll(() => commands.length > 0 && commands.every(({ status }) => status === 'applied'), { timeout: 30_000 }).toBe(true);
  await openArea(page, 'Orders');
  const footer = page.getByTestId('orders-footer');
  const count = footer.getByTestId('orders-count');
  await expect(footer).toBeVisible();
  await expect(count).toHaveText(/^Showing \d[\d.,\s’]* of \d[\d.,\s’]*$/);
  await footer.getByTestId('orders-refresh').click();
  await expect(count).toBeVisible();
  const offline = page.getByTestId('orders-offline');
  try {
    await page.context().setOffline(true);
    await expect(offline).toBeVisible({ timeout: 5_000 });
    await expect(offline).toHaveText('Offline');
  } finally {
    await page.context().setOffline(false);
  }
  await expect(offline).toBeHidden();
});

test('each row shows its Medusa order\'s billing address, under one Today header', async ({ page }) => {
  const web = await createStoreOnlyOrder(token, 'E2E-3', `web-${crypto.randomUUID()}@example.com`, WEB_BILLING);
  await signIn(page);
  await sellBySku(page, ['E2E-3'], 'exact');
  await expect.poll(() => commands.length > 0 && commands.every(({ status }) => status === 'applied'), { timeout: 30_000 }).toBe(true);
  const clientId = commands[0]!.payload.clientOrderId;
  const sale = (await ordersByClientId(token)).find((order) => order.metadata.tally_client_id === clientId);
  expect(sale).toBeDefined();
  // The guest sale keeps the store's billing address in Medusa, but the table shows “—”, as v2 does.
  const saleBilling = await medusaBillingText(sale!.id);
  expect(saleBilling).not.toBe('');

  await openArea(page, 'Orders');
  const table = page.getByTestId('orders-table');
  await expect(table.getByTestId(`orders-row-${web.id}-billing`)).toHaveText('Vesterbrogade 12, Copenhagen, 1620, DK');
  await expect(table.getByTestId(`orders-row-${clientId}-billing`)).toHaveText('—');
  // The date cell reads as v2's, "Today · 04:10", even under the Today header.
  for (const id of [clientId, web.id]) await expect(table.getByTestId(`orders-row-${id}-date`)).toHaveText(/^Today · \d{1,2}[:.]\d{2}/);
  await expect(table.getByTestId(`orders-row-${clientId}-pos`)).toBeVisible();
  await expect(table.getByTestId(`orders-row-${web.id}-pos`)).toHaveCount(0);

  // One header for today, the device's own calendar day, and it is the last header above each of the two rows.
  const today = await page.evaluate(() => {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  });
  const header = table.getByTestId(`orders-row-day-${today}`);
  await expect(header).toHaveCount(1);
  await expect(header).toHaveText('Today');
  await expect(header.getByRole('heading', { name: 'Today', exact: true })).toBeVisible();
  const headersAbove = await table.evaluate((root, ids) => {
    const marks = [...root.querySelectorAll('[data-testid]')]
      .map((element) => element.getAttribute('data-testid') ?? '');
    return ids.map((id) => marks.slice(0, marks.indexOf(id)).filter((mark) => mark.startsWith('orders-row-day-')).at(-1));
  }, [`orders-row-${web.id}`, `orders-row-${clientId}`]);
  expect(headersAbove).toEqual([`orders-row-day-${today}`, `orders-row-day-${today}`]);
});

test('the tablet card reaches the footer when a search matches one order', async ({ page }) => {
  const email = `fill-${crypto.randomUUID()}@example.com`;
  const web = await createStoreOnlyOrder(token, 'E2E-3', email);
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page);
  await openArea(page, 'Orders');
  await page.getByTestId('orders-search').fill(email);
  await expect(page.getByTestId('orders-count')).toHaveText(/^Showing 1 of \d/);
  await expect(page.getByTestId(`orders-row-${web.id}`)).toBeVisible();
  const card = (await page.getByTestId('orders-table-card').boundingBox())!;
  const scroll = (await page.getByTestId('orders-scroll').boundingBox())!;
  expect(Math.abs(card.y + card.height - (scroll.y + scroll.height))).toBeLessThanOrEqual(24);
});

test('Orders keeps the headings visible and sortable at the bottom of the list', async ({ page }) => {
  await signIn(page);
  await page.setViewportSize({ width: 1280, height: 360 });
  await openArea(page, 'Orders');
  const table = page.getByTestId('orders-table');
  await expect(table.getByRole('button', { name: /^Open order / }).nth(1)).toBeVisible();
  const scroll = page.getByTestId('orders-scroll');
  await scroll.evaluate((node) => { node.scrollTop = node.scrollHeight; });
  expect(await scroll.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);

  const total = table.getByRole('columnheader').filter({ hasText: 'Total' });
  await expect(total).toBeVisible();
  await expect(total).toBeInViewport();
  const top = (await scroll.boundingBox())!.y;
  expect(Math.abs((await total.boundingBox())!.y - top)).toBeLessThanOrEqual(2);

  const status = table.getByRole('columnheader').filter({ hasText: 'Status' });
  await expect(status).toHaveAttribute('aria-sort', 'none');
  await status.getByRole('button', { name: 'Sort by Status' }).click();
  await expect(status.getByTestId('orders-sort-status-asc')).toBeVisible();
});

test('dragging the edge of Customer widens the column without sorting', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 800 });
  await createStoreOnlyOrder(token, 'E2E-3', `resize-${crypto.randomUUID()}@example.com`);
  await signIn(page);
  await openArea(page, 'Orders');
  const table = page.getByTestId('orders-table');
  const head = table.getByRole('columnheader', { name: 'Customer', exact: true });
  const cell = table.getByTestId(/^orders-row-.*-customer$/).first();
  await expect(cell).toBeVisible();
  const width = async (node: typeof head) => (await node.boundingBox())!.width;
  const sorts = () => table.getByRole('columnheader').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('aria-sort')));
  const [headBefore, cellBefore, sortsBefore] = [await width(head), await width(cell), await sorts()];
  expect(sortsBefore).toContain('descending');
  const edge = (await table.getByTestId('orders-resize-customer').boundingBox())!;
  const x = edge.x + edge.width / 2, y = edge.y + edge.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 60, y, { steps: 6 });
  await page.mouse.up();
  await expect.poll(async () => Math.abs(await width(head) - headBefore - 60)).toBeLessThanOrEqual(2);
  expect(Math.abs(await width(cell) - cellBefore - 60)).toBeLessThanOrEqual(2);
  expect(await sorts()).toEqual(sortsBefore);
});

test('scrolling to the end of Orders loads the next page without a press', async ({ page }) => {
  for (let i = 0; i < 6; i += 1) await createStoreOnlyOrder(token, 'E2E-3', `page-${crypto.randomUUID()}@example.com`);
  // The till asks for 25 orders a page; three a page here, so six orders make two pages.
  await page.route('**/admin/orders?**', async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get('limit') !== '25') return route.continue();
    url.searchParams.set('limit', '3');
    url.searchParams.set('offset', String(Number(url.searchParams.get('offset')) / 25 * 3));
    return route.continue({ url: url.toString() });
  });
  await signIn(page);
  await page.setViewportSize({ width: 1280, height: 360 });
  await openArea(page, 'Orders');
  const count = page.getByTestId('orders-count');
  await expect(count).toHaveText(/^Showing 3 of \d[\d.,\s’]*$/);
  await page.getByTestId('orders-scroll').hover();
  await page.mouse.wheel(0, 40);
  await expect(count).toHaveText(/^Showing 3 of /);
  await page.mouse.wheel(0, 2000);
  await expect(count).toHaveText(/^Showing 6 of \d[\d.,\s’]*$/);
  await expect(page.getByTestId('orders-table').getByRole('button', { name: /^Open order / })).toHaveCount(6);
});

for (const phone of [false, true]) test(`ArrowDown moves to the second displayed order and Enter opens its sheet${phone ? ' on a phone' : ''}`, async ({ page }) => {
  await page.setViewportSize(phone ? { width: 390, height: 844 } : { width: 1280, height: 800 });
  await signIn(page);
  await openArea(page, 'Orders');
  const table = page.getByTestId('orders-table');
  // The focus target: on a mouse with Actions shown the chevron, not the row, is the Open button (v2 orders/cells/actions.tsx).
  const rows = table.locator('[data-order-row]');
  await expect(rows.nth(1)).toBeVisible();
  // The wide column shows a store order's bare number (v2); the sheet title and phone rows keep the #.
  const number = (await rows.nth(1).getByTestId(/-number$/).innerText()).replace(/^(\d+)$/, '#$1');
  await table.getByTestId(/^orders-row-day-/).first().click();
  await page.keyboard.press('ArrowDown');
  await expect(rows.first()).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(rows.nth(1)).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('store-order-detail-sheet').getByText(`Order ${number}`, { exact: true })).toBeVisible();
});

test('Enter on a customer chip filters by that customer without opening a sheet', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const email = `web-${crypto.randomUUID()}@example.com`;
  const web = await createStoreOnlyOrder(token, 'E2E-3', email);
  await signIn(page);
  await openArea(page, 'Orders');
  const row = page.getByTestId(`orders-row-${web.id}`);
  const chip = row.getByRole('button', { name: `Filter orders by ${email}`, exact: true });
  await chip.focus();
  await expect(chip).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('order-filter-customer')).toContainText(email);
  await expect(page.getByTestId('order-detail-close')).not.toBeVisible();
  await expect(page.getByTestId('store-order-detail-sheet')).not.toBeVisible();
});

test('ArrowDown centres the chosen order in the scrolling list', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 360 });
  await signIn(page);
  await openArea(page, 'Orders');
  const table = page.getByTestId('orders-table');
  const rows = table.locator('[data-order-row]');
  // The paging test above leaves six orders, enough to centre the third.
  await expect(rows.nth(5)).toBeVisible();
  await table.getByTestId(/^orders-row-day-/).first().click();
  for (let i = 0; i < 3; i += 1) await page.keyboard.press('ArrowDown');
  await expect(rows.nth(2)).toBeFocused();
  const row = (await rows.nth(2).boundingBox())!;
  const scroll = (await page.getByTestId('orders-scroll').boundingBox())!;
  expect(Math.abs(row.y + row.height / 2 - (scroll.y + scroll.height / 2))).toBeLessThanOrEqual(2);
});

test('pressing a Completed badge filters out the pending web order without opening a sheet', async ({ page }) => {
  await signIn(page);
  await sellBySku(page, ['E2E-3'], 'exact');
  await expect.poll(() => commands.length > 0 && commands.every(({ status }) => status === 'applied'), { timeout: 30_000 }).toBe(true);
  const web = await createStoreOnlyOrder(token, 'E2E-3', `status-${crypto.randomUUID()}@example.com`);
  await openArea(page, 'Orders');
  const card = page.getByTestId('orders-table-card');
  const pending = card.getByTestId(`orders-row-${web.id}`);
  await expect(pending).toBeVisible();
  await card.getByTestId(/^orders-row-.*-status-chip$/).and(page.getByLabel('Filter orders by Completed', { exact: true })).first().click();
  await expect(page.getByTestId('order-filter-status')).toContainText('Completed');
  await expect(pending).toHaveCount(0);
  await expect(page.getByTestId('order-detail-close')).not.toBeVisible();
  await expect(page.getByTestId('store-order-detail-sheet')).not.toBeVisible();
  const statuses = card.getByTestId(/^orders-row-.*-status$/).filter({ visible: true });
  await expect(statuses.first()).toHaveText('Completed');
  for (const cell of await statuses.all()) await expect(cell).toHaveText('Completed');
});

test('the Cashier cell names the signed-in cashier, not their email', async ({ page }) => {
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const response = await fetch(`${backend}/admin/users/me`, { headers });
  expect(response.ok, await response.clone().text()).toBeTruthy();
  const { user: { id, first_name, last_name } } = await response.json();
  const url = `${backend}/admin/users/${id}`;
  try {
    const updated = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ first_name: 'Erin', last_name: 'Example' }) });
    expect(updated.ok, await updated.text()).toBeTruthy();
    await signIn(page);
    await sellBySku(page, ['E2E-3'], 'exact');
    await expect.poll(() => commands[0]?.status, { timeout: 30_000 }).toBe('applied');
    await openArea(page, 'Orders');
    // This sale's own row: the web order of the test above can move to the top while the list settles (#2051).
    const row = page.getByTestId(`orders-row-${commands[0]!.payload.clientOrderId}`);
    await expect(row.getByTestId(/-cashier$/)).toHaveText('Erin Example');
    await row.getByRole('button', { name: /^Open order / }).click();
    await expect(page.getByTestId('order-detail-meta')).toContainText('Erin Example');
  } finally {
    const restored = await fetch(url, { method: 'POST', headers,
      body: JSON.stringify({ first_name: first_name ?? '', last_name: last_name ?? '' }) });
    expect(restored.ok, await restored.text()).toBeTruthy();
  }
});

// Row 10.5: below 600 px the rows are two lines (number and total, then status, customer and date), not the 1160 px table.
test('Orders on a phone opens on number, customer and total without scrolling sideways', async ({ page }) => {
  await signIn(page);
  await sellBySku(page, ['E2E-3'], 'exact');
  await expect.poll(() => commands.length > 0 && commands.every(({ status }) => status === 'applied'), { timeout: 30_000 }).toBe(true);
  const clientId = commands[0]!.payload.clientOrderId;

  const viewport = { width: 390, height: 844 };
  await page.setViewportSize(viewport);
  await openArea(page, 'Orders');
  const row = page.getByTestId('orders-table').getByTestId(`orders-row-${clientId}`);
  await expect(row).toBeVisible();
  await expect(row.getByTestId(`orders-row-${clientId}-date`)).toHaveText('Today');
  for (const name of ['number', 'total', 'customer', 'date']) {
    const text = row.getByTestId(`orders-row-${clientId}-${name}`);
    await expect(text).not.toHaveText('');
    const box = (await text.boundingBox())!;
    expect(box.x, `${name} starts on screen`).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width, `${name} ends on screen`).toBeLessThanOrEqual(viewport.width);
  }
  // The proof: the list itself fits the phone (main's was the 1160 px table inside a sideways ScrollView).
  const list = (await page.getByTestId('orders-table').boundingBox())!;
  expect(list.width, 'the orders list fits the phone').toBeLessThanOrEqual(viewport.width);
  const widths = await page.evaluate(() => ({ page: document.documentElement.scrollWidth, viewport: window.innerWidth }));
  expect(widths.page).toBeLessThanOrEqual(widths.viewport);

  await row.getByRole('button', { name: /^Open order / }).click();
  await expect(page.getByTestId('order-detail-sheet')).toBeVisible();
});

test('an order made in the store shows on top of a list left open, and the rows on screen stay where they are', async ({ page }) => {
  const web = () => createStoreOnlyOrder(token, 'E2E-3', `web-${crypto.randomUUID()}@example.com`, WEB_BILLING);
  const made: { id: string }[] = [];
  for (let index = 0; index < 8; index += 1) made.unshift(await web());
  await page.setViewportSize({ width: 1280, height: 480 });
  await signIn(page);
  await openArea(page, 'Orders');
  const read = made[4]!;
  const row = page.getByTestId('orders-table').getByTestId(`orders-row-${read.id}`);
  await expect(row).toBeVisible();
  // Scrolled down by hand, with that row at the top of what shows.
  await page.getByTestId('orders-scroll').hover();
  await expect.poll(async () => {
    await page.mouse.wheel(0, 60);
    return page.getByTestId('orders-scroll').evaluate((element) => element.scrollTop);
  }).toBeGreaterThan(150);
  await page.waitForTimeout(500);
  const before = (await row.boundingBox())!.y;
  const late = await web();
  const fresh = page.getByTestId('orders-table').getByTestId(`orders-row-${late.id}`);
  await expect(fresh).toHaveCount(0);
  // The app leaves and comes back to the front, which reads the list again at once (live-stock.spec.ts does the same).
  for (const state of ['hidden', 'visible']) {
    await page.evaluate((value) => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value });
      document.dispatchEvent(new Event('visibilitychange'));
    }, state);
  }
  await expect(fresh).toHaveCount(1);
  await page.waitForTimeout(500);
  expect(Math.abs((await row.boundingBox())!.y - before), 'the row being read moved').toBeLessThan(3);
  // On top: above the newest of the earlier ones.
  const top = async (id: string) => (await page.getByTestId(`orders-row-${id}`).boundingBox())!.y;
  expect(await top(late.id)).toBeLessThan(await top(made[0]!.id));
});
