import { expect, type Page } from '@playwright/test';
import {
  adminToken, backend, cartTab, chooseRegion, expectSalesSynced, openArea, openRegister, ordersByClientId, startTender, submitSignIn, tenderCash, test,
} from './helpers';

// ab7: a till sale taken offline names a variant the store deletes before the sale arrives, so the store refuses it with
// unknown_variant. Needs attention's Reopen parks it as a new sale with that line marked no longer sold; the cashier removes
// it, the tender returns the difference in cash, and the store gets one order for the kept line only.
// Two throwaway products, never the seeded ones: other specs depend on E2E-1..E2E-5 stock and prices.
const eur = (minor: number) => `€${(minor / 100).toFixed(2)}`;
const minorOf = (text: string) => Math.round(Number(text.replace(/[^\d.,]/g, '').replace(',', '.')) * 100);
type Product = { id: string; variantId: string; title: string; sku: string };

async function admin(token: string, path: string, method = 'GET', body?: unknown) {
  return fetch(`${backend}${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body) });
}
async function adminJson(token: string, path: string, method = 'GET', body?: unknown) {
  const response = await admin(token, path, method, body);
  expect(response.ok, await response.clone().text()).toBeTruthy();
  return response.json();
}

// In the seed's shape (seed-e2e.ts:145-160): published, the default shipping profile and e2e-1's sales channel, one EUR price.
async function createProduct(token: string, title: string, sku: string, amount: number): Promise<Product> {
  const { shipping_profiles: [profile] } = await adminJson(token, '/admin/shipping-profiles?type=default&order=created_at&limit=1');
  const { products: [seeded] } = await adminJson(token, '/admin/products?handle=e2e-1&fields=sales_channels.id');
  const { product } = await adminJson(token, '/admin/products', 'POST', {
    title, status: 'published', shipping_profile_id: profile.id, sales_channels: [{ id: seeded.sales_channels[0].id }],
    options: [{ title: 'Variant', values: ['Default'] }],
    variants: [{ title: 'Default', sku, manage_inventory: false, options: { Variant: 'Default' }, prices: [{ currency_code: 'eur', amount }] }],
  });
  return { id: product.id, variantId: product.variants[0].id, title, sku };
}

// signIn() expects the seeded 5 products; this till also pulls the two throwaway ones. Returns the catalogue's count.
async function signInWithExtraProducts(page: Page): Promise<number> {
  await submitSignIn(page);
  const setUp = page.getByRole('heading', { name: 'Set up this till', exact: true });
  await expect(setUp.or(page.getByText(/Up to date · /))).toBeVisible();
  if (await setUp.isVisible()) await chooseRegion(page, 'Europe');
  const count = await catalogueCount(page);
  await openRegister(page);
  return count;
}
async function catalogueCount(page: Page): Promise<number> {
  const upToDate = page.getByText(/Up to date · \d+ products/);
  await expect(upToDate).toBeVisible();
  return Number(/Up to date · (\d+) products/.exec((await upToDate.textContent()) ?? '')![1]);
}
async function addBySku(page: Page, sku: string) {
  const search = page.getByPlaceholder('Search products', { exact: true });
  await search.fill(sku);
  await search.press('Enter');
  await expect(search).toHaveValue('');
}
// The paid screen's receipt total, as sellBySku reads it.
async function paidTotalMinor(page: Page): Promise<number> {
  await expect(page.getByRole('button', { name: 'New sale', exact: true })).toBeVisible();
  return minorOf((await page.getByLabel(/^Total: /).getAttribute('aria-label')) ?? '');
}

async function reopenUntilOpen(page: Page, row: string) {
  // The first Reopen finds the till still sells the deleted item, so it starts the store-catalogue check and asks to try again.
  const reopen = page.getByTestId(`${row}-reopen`);
  const reopenError = page.getByTestId(`${row}-reopen-error`);
  const marker = page.getByTestId(/^cart-line-.+-unavailable$/);
  const checking = "The till is checking the store's catalogue for the item it refused. Try again in a moment.";
  const loading = 'The till is still loading its catalogue. Try again in a moment.';
  await reopen.click();
  await expect(reopenError).toHaveText(checking);
  await expect(reopen).toBeVisible();

  // Reopen again until the sale opens; checking and loading are the only interim answers, any other ends the poll and fails.
  let outcome = '';
  await expect.poll(async () => {
    if (!await marker.count() && await reopen.isVisible() && await reopen.isEnabled({ timeout: 1_000 }).catch(() => false)) {
      await reopen.click();
      // #1455 The marker and the earlier error can both show while the reopen lands.
      await expect(marker.or(reopenError).first()).toBeVisible();
    }
    // Between the Orders and Sale screens neither shows; that is still pending.
    // The error unmounts when the reopen lands, so read its text without waiting.
    outcome = await marker.count() ? 'reopened' : await reopenError.isVisible() ? (await reopenError.allTextContents())[0] ?? 'pending' : 'pending';
    return [checking, loading, 'pending'].includes(outcome);
  }, { timeout: 60_000 }).toBe(false);
  expect(outcome).toBe('reopened');
}

async function shot(page: Page, name: string) {
  const path = test.info().outputPath(name);
  await page.screenshot({ path });
  await test.info().attach(name, { path, contentType: 'image/png' });
}

test('a sale refused for a deleted variant reopens, drops that line, returns its cash, and the store gets the rest', async ({ page, context }) => {
  test.setTimeout(6 * 60_000);
  const token = await adminToken();
  const run = Date.now();
  const created: Product[] = [];
  let deletedA = false;
  try {
    const a = await createProduct(token, `E2E reopen A ${run}`, `E2E-RO-A-${run}`, 10);
    created.push(a);
    const b = await createProduct(token, `E2E reopen B ${run}`, `E2E-RO-B-${run}`, 15);
    created.push(b);

    // Sold offline with cash: the till keeps the sale for the store.
    const products = await signInWithExtraProducts(page);
    await addBySku(page, a.sku);
    await addBySku(page, b.sku);
    await context.setOffline(true);
    await startTender(page, 'cash');
    await tenderCash(page, 'exact');
    await page.getByTestId('tender-complete').click();
    await expect(page.getByTestId('paid-awaiting-status')).toHaveText('Awaiting store · Cash');
    const soldMinor = await paidTotalMinor(page);
    await page.getByRole('button', { name: 'New sale', exact: true }).click();

    // The store deletes A while the till is offline (the runner's fetch is not the browser's).
    expect((await admin(token, `/admin/products/${a.id}`, 'DELETE')).status).toBe(200);
    deletedA = true;
    await context.setOffline(false);
    // No reload: the till still lists A, since it drops a deleted product only at its catalogue's id check.
    await expect.poll(() => catalogueCount(page), { timeout: 60_000 }).toBe(products);

    // Needs attention: the store's unknown_variant refusal, with Reopen and no Retry.
    await openArea(page, 'Orders');
    const notices = page.getByTestId(/^orders-attention-row-.+-notices$/)
      .filter({ hasText: 'an item on it no longer exists in the store' });
    await expect(notices).toHaveCount(1, { timeout: 3 * 60_000 });
    const row = (await notices.getAttribute('data-testid'))!.replace(/-notices$/, '');
    const originalId = row.replace(/^orders-attention-row-/, '');
    await expect(page.getByTestId(`${row}-reopen`)).toBeVisible();
    await expect(page.getByTestId(`${row}-retry`)).toHaveCount(0);

    await reopenUntilOpen(page, row);
    const marker = page.getByTestId(/^cart-line-.+-unavailable$/);

    // Reopen: the Sale screen with the sale's two lines, A's marked no longer sold and B's not.
    await expect(marker).toHaveCount(1);
    await expect(marker).toHaveText("No longer sold. Remove this item to finish the sale. If it can't be removed, ask a manager.");
    const lineA = page.getByTestId('cart-line-row').filter({ has: page.getByRole('button', { name: `Edit quantity of ${a.title}`, exact: true }) });
    const lineB = page.getByTestId('cart-line-row').filter({ has: page.getByRole('button', { name: `Edit quantity of ${b.title}`, exact: true }) });
    await expect(lineA).toHaveCount(1);
    await expect(lineB).toHaveCount(1);
    // The marker follows A's line, never B's.
    await expect(marker.locator('xpath=preceding-sibling::*[1]')).toContainText(a.title);
    await expect(marker.locator('xpath=preceding-sibling::*[1]')).not.toContainText(b.title);

    // Remove A through the line's strip, then the tender returns the difference in cash, with no change and nothing due.
    await lineA.getByTestId('cart-line-total').click();
    await lineA.getByTestId('cart-line-remove').click();
    await expect(lineA).toHaveCount(0);
    await expect(marker).toHaveCount(0);
    await expect(lineB).toHaveCount(1);
    await page.getByTestId('cart-checkout').click();
    const payBack = page.getByTestId('tender-pay-back-0');
    await expect(payBack).toHaveText(/^Return €\d+\.\d\d in cash$/);
    const returnedMinor = minorOf((await payBack.textContent())!);
    await expect(page.getByTestId('tender-pay-back-1')).toHaveCount(0);
    await expect(page.getByTestId('tender-change')).toHaveCount(0);
    await expect(page.getByTestId('tender-refund-due')).toHaveCount(0);
    await expect(page.getByTestId('tender-complete')).toBeEnabled();
    await page.getByTestId('tender-complete').click();

    // The paid screen: B's total, the cash returned is what was paid less it, and no change.
    const keptMinor = await paidTotalMinor(page);
    expect(keptMinor).toBeGreaterThan(0);
    expect(keptMinor).toBeLessThan(soldMinor);
    expect(returnedMinor).toBe(soldMinor - keptMinor);
    await expect(page.getByTestId('paid-pay-back-0')).toHaveText(`Cash returned ${eur(returnedMinor)}`);
    await expect(page.getByText(`Change ${eur(returnedMinor)}`, { exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'New sale', exact: true }).click();

    // The store: one order with B only, its total the till's and captured in full; the refused original placed none.
    await expectSalesSynced(page, { timeout: 60_000 });
    const orders = await ordersByClientId(token);
    expect(orders.filter(({ items }) => items.some(({ variant_id }) => variant_id === a.variantId))).toHaveLength(0);
    const withB = orders.filter(({ items }) => items.some(({ variant_id }) => variant_id === b.variantId));
    expect(withB).toHaveLength(1);
    expect(withB[0].items.map(({ variant_id, quantity }) => [variant_id, quantity])).toEqual([[b.variantId, 1]]);
    expect(Math.round(withB[0].total * 100)).toBe(keptMinor);
    const { order: detail } = await adminJson(token, `/admin/orders/${withB[0].id}?fields=payment_collections.amount,payment_collections.captured_amount`);
    const captured = (detail.payment_collections as { captured_amount: number }[]).reduce((sum, { captured_amount }) => sum + Number(captured_amount), 0);
    expect(Math.round(captured * 100)).toBe(keptMinor);
    expect(withB[0].metadata.tally_client_id).not.toBe(originalId);
    expect(orders.filter(({ metadata }) => metadata.tally_client_id === originalId)).toHaveLength(0);

    // Needs attention no longer offers the original: its row says it was reopened, or it is gone.
    await openArea(page, 'Orders');
    await expect(page.getByTestId('orders-table')).toBeVisible();
    await expect(page.getByTestId(`${row}-reopen`)).toHaveCount(0);
    await expect(page.getByTestId(`${row}-retry`)).toHaveCount(0);
    await expect.poll(async () => await page.getByTestId(row).count() === 0
      || (await page.getByTestId(`${row}-reopened`).allTextContents())[0] === 'Reopened as a parked sale.').toBe(true);
  } finally {
    for (const product of created) {
      if (product === created[0] && deletedA) continue;
      expect((await admin(token, `/admin/products/${product.id}`, 'DELETE')).status).toBe(200);
    }
    // No throwaway product is left behind, from this run or an earlier one.
    const { products } = await adminJson(token, '/admin/products?limit=200&fields=id,title');
    expect((products as { title: string }[]).filter(({ title }) => title.startsWith('E2E reopen '))).toEqual([]);
  }
});

// ae3 (TallyUI#1895): when every item of a paid refused sale was deleted, the reopened draft can't be finished; the cashier
// discards it and pays the customer back. TallyUI writes the pay-back to the refused original; the store gets no order.
test('a paid sale whose every item was deleted is discarded and the cash paid back', async ({ page, context }) => {
  test.setTimeout(6 * 60_000);
  const token = await adminToken();
  const run = Date.now();
  let created: Product | undefined;
  let deleted = false;
  try {
    const a = await createProduct(token, `E2E reopen gone ${run}`, `E2E-RO-G-${run}`, 10);
    created = a;

    const products = await signInWithExtraProducts(page);
    await addBySku(page, a.sku);
    await context.setOffline(true);
    await startTender(page, 'cash');
    await tenderCash(page, 'exact');
    await page.getByTestId('tender-complete').click();
    await expect(page.getByTestId('paid-awaiting-status')).toHaveText('Awaiting store · Cash');
    const sold = eur(await paidTotalMinor(page));
    await page.getByRole('button', { name: 'New sale', exact: true }).click();

    expect((await admin(token, `/admin/products/${a.id}`, 'DELETE')).status).toBe(200);
    deleted = true;
    await context.setOffline(false);
    await expect.poll(() => catalogueCount(page), { timeout: 60_000 }).toBe(products);

    await openArea(page, 'Orders');
    const notices = page.getByTestId(/^orders-attention-row-.+-notices$/)
      .filter({ hasText: 'an item on it no longer exists in the store' });
    await expect(notices).toHaveCount(1, { timeout: 3 * 60_000 });
    const row = (await notices.getAttribute('data-testid'))!.replace(/-notices$/, '');
    const originalId = row.replace(/^orders-attention-row-/, '');
    await reopenUntilOpen(page, row);

    // The one line is no longer sold, so the way out is Discard and pay back, for everything paid.
    await expect(page.getByTestId(/^cart-line-.+-unavailable$/)).toHaveCount(1);
    const button = page.getByTestId('cart-discard-pay-back');
    const dialog = page.getByTestId('cart-discard-pay-back-dialog');
    await expect(button).toHaveText(`Discard and pay back ${sold}`);
    await button.click();
    await expect(dialog).toContainText(`Cash from the drawer: ${sold}`);
    await shot(page, 'discard-pay-back-desktop.png');
    await page.getByTestId('cart-discard-pay-back-dialog-cancel').click();
    await expect(dialog).toHaveCount(0);
    await expect(button).toBeVisible();

    await page.setViewportSize({ width: 390, height: 844 });
    // The phone's Cart tab is a role tab ("Cart, 1 item"), not phone-tab-cart; at 390 px it always shows, once the layout switches.
    await cartTab(page).click();
    await expect(cartTab(page)).toHaveAttribute('aria-selected', 'true');
    await button.click();
    await expect(dialog).toContainText(`Cash from the drawer: ${sold}`);
    await shot(page, 'discard-pay-back-phone.png');
    await page.getByTestId('cart-discard-pay-back-dialog-confirm').click();
    await expect(page.getByTestId('paid-back-toast')).toContainText(`Paid back ${sold}.`);
    await shot(page, 'paid-back-toast-phone.png');
    await page.setViewportSize({ width: 1280, height: 800 });

    // The store got nothing: no order with the item, none from the refused original; Needs attention offers no Reopen.
    const orders = await ordersByClientId(token);
    expect(orders.filter(({ items }) => items.some(({ variant_id }) => variant_id === a.variantId))).toHaveLength(0);
    expect(orders.filter(({ metadata }) => metadata.tally_client_id === originalId)).toHaveLength(0);
    await openArea(page, 'Orders');
    await expect(page.getByTestId('orders-table')).toBeVisible();
    await expect(page.getByTestId(`${row}-reopen`)).toHaveCount(0);
  } finally {
    if (created && !deleted) expect((await admin(token, `/admin/products/${created.id}`, 'DELETE')).status).toBe(200);
    const { products } = await adminJson(token, '/admin/products?limit=200&fields=id,title');
    expect((products as { title: string }[]).filter(({ title }) => title.startsWith('E2E reopen '))).toEqual([]);
  }
});
