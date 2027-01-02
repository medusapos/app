import { expect, type Page } from '@playwright/test';
import { addE2E1, adminToken, backend, captureCommands, completeSale, inventoryLevel, openArea, setInventoryLevel, signIn, startTender, tenderCash, test } from './helpers';

const OUT = 'test-results/shots';
const shot = (page: Page, name: string) => page.screenshot({ path: `${OUT}/${name}.png` });
const say = (name: string, value: unknown) => console.log(`CARRY ${name}`, JSON.stringify(value));
const body = async (page: Page) => (await page.locator('body').innerText()).replace(/\s*\n\s*/g, ' | ').slice(-900);
const ids = (page: Page, pattern: string) => page.evaluate((source) => [...document.querySelectorAll('[data-testid]')]
  .filter((node) => (node as HTMLElement).offsetParent !== null).map((node) => node.getAttribute('data-testid')!)
  .filter((id) => new RegExp(source).test(id)).slice(0, 40), pattern);
const see = async (page: Page, name: string, pattern = '^(tender|terminal|cart-checkout|cart-re|cart-err|sale-|pay-)') => {
  await shot(page, name); say(name, [await body(page), await ids(page, pattern)]);
};
// One step failing doesn't hide the rest.
const step = async (name: string, run: () => Promise<void>) => {
  try { await run(); say(`${name} ok`, true); } catch (error) { say(`${name} FAILED`, String(error).slice(0, 400)); }
};
const SENTENCE = 'The sale changed after the store refused its coupon';

test.use({ viewport: { width: 1280, height: 800 } });
test.setTimeout(240_000);

async function reader(page: Page) {
  const seen: string[] = [];
  let cancelled = false;
  await page.route((url) => url.pathname.endsWith('/tally/v1/info'), async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), terminal: { provider: 'stripe', currency: ['eur'] } } });
  });
  await page.route((url) => url.pathname.includes('/tally/v1/terminal/'), async (route) => {
    const path = new URL(route.request().url()).pathname.split('/tally/v1/terminal/')[1];
    seen.push(path);
    const intent = { ok: true, paymentIntentId: 'pi_e2e_1' };
    if (path === 'readers') return route.fulfill({ json: { readers: [{ id: 'tmr_front', label: 'Front counter', status: 'online', default: true }], defaultReader: 'tmr_front', lockToDefault: false } });
    if (path === 'collect') { cancelled = false; return route.fulfill({ json: { ...intent, state: 'pending' } }); }
    if (path === 'cancel') { cancelled = true; return route.fulfill({ json: { ...intent, state: 'cancelled' } }); }
    return route.fulfill({ json: { ...intent, state: cancelled ? 'cancelled' : 'pending' } });
  });
  return seen;
}

test('zz carried coupon, stale, with a card payment in progress', async ({ page }) => {
  const token = await adminToken(), level = await inventoryLevel(token, 'E2E-1');
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const code = `ZZ-STALE-${Date.now()}`;
  const abort = (route: { abort: () => Promise<void> }) => route.abort();
  try {
    const made = await fetch(`${backend}/admin/promotions`, { method: 'POST', headers, body: JSON.stringify({ code, type: 'standard', status: 'active', is_automatic: false, is_tax_inclusive: false,
      application_method: { type: 'fixed', target_type: 'items', allocation: 'across', value: 1, currency_code: 'eur' } }) });
    const { promotion } = await made.json();
    const sales = captureCommands<{ totalMinor: number; payments: unknown[] }>(page, 'order.create');
    const seen = await reader(page);
    await signIn(page);
    await addE2E1(page); await addE2E1(page);
    await page.getByTestId('cart-add-menu').click();
    await page.getByRole('menuitem', { name: 'Add Discount' }).click();
    await page.getByTestId('add-discount-kind-coupon').click();
    await page.getByTestId('add-coupon-combobox').click();
    await page.getByTestId('add-coupon-search-input').fill(code);
    await page.getByTestId('add-coupon-combobox').click();
    await page.getByTestId('add-coupon-submit').click();
    await expect(page.getByTestId(`coupon-row-${code.toLowerCase()}`)).toBeVisible();
    await page.route('**/tally/v1/commands', abort);
    await startTender(page, 'cash'); await tenderCash(page, 'exact'); await completeSale(page);
    await page.getByRole('button', { name: 'New sale', exact: true }).click();
    // The store works the coupon out at another amount now, so it refuses the total: the plain Reopen carries the coupon.
    say('coupon now 2.00', (await fetch(`${backend}/admin/promotions/${promotion.id}`, { method: 'POST', headers, body: JSON.stringify({ application_method: { value: 2 } }) })).status);
    await page.unroute('**/tally/v1/commands', abort);
    await page.route('**/tally/v1/commands', async (route) => {
      const response = await route.fetch(); const json = await response.json();
      for (const result of json.results ?? []) if (result.status === 'rejected') {
        say('the store answered', [result.error?.code, result.error?.data ?? null]);
        if (result.error?.code !== 'total_mismatch') { say('REWRITTEN to total_mismatch', true); result.error = { ...result.error, code: 'total_mismatch' }; }
      }
      await route.fulfill({ response, json });
    });
    await openArea(page, 'Orders');
    await expect(async () => {
      const sync = page.getByRole('button', { name: /sync|retry/i }).first(); if (await sync.isVisible()) await sync.click();
      await expect(page.getByRole('button', { name: /^Reopen/ }).first()).toBeVisible({ timeout: 4000 });
    }).toPass({ timeout: 60_000 });
    await see(page, '01-refused', 'reopen');

    await page.getByRole('button', { name: 'Reopen', exact: true }).first().click(); await page.waitForTimeout(3000);
    await see(page, '02-reopen-pressed', '(reopen|-resume)|^(tender|cart-)');
    await step('to the sale', async () => {
      const resume = page.getByRole('button', { name: 'Resume', exact: true }).first(); if (await resume.isVisible()) await resume.click();
      else await openArea(page, 'POS');
      await page.waitForTimeout(1500);
    });
    await see(page, '03-carried', '^(tender|cart-|coupon|terminal)');

    await step('checkout with the coupon carried', async () => {
      await page.getByTestId('cart-checkout').click({ timeout: 5000 }); await page.waitForTimeout(1500);
      say('method tiles', await ids(page, '^tender-(method|take|complete)|-void$'));
    });
    await see(page, '04-checkout', '^(tender-(method|take|complete|leg))');
    await step('back to the sale', async () => { await page.getByRole('button', { name: 'Back', exact: true }).first().click({ timeout: 5000 }); await page.waitForTimeout(1500); });
    await see(page, '05-back', '^(tender|cart-|quantity)');
    await step('add one more', async () => { await addE2E1(page); await page.waitForTimeout(2000); say('sentence in the cart', await page.getByText(SENTENCE).count()); });
    await see(page, '06-changed', '^(tender|cart-|quantity)');
    await step('pay', async () => {
      await page.getByTestId('cart-checkout').click({ timeout: 5000 }); await page.waitForTimeout(1500);
      say('sentence shown', await page.getByText(SENTENCE).count()); say('checkout open', await page.getByTestId('tender-pane').isVisible());
    });
    await see(page, '07-pay-refused', '^(tender|cart-|quantity)');
    await step('reload', async () => { await page.reload(); await page.waitForTimeout(8000); });
    await see(page, '08-reloaded', '^(tender|cart-|quantity)');
    await step('quantity back to 2', async () => {
      if (await page.getByTestId('tender-pane').isVisible()) await page.getByRole('button', { name: 'Back', exact: true }).first().click({ timeout: 5000 });
      await page.getByTestId('quantity-popover-trigger').first().click({ timeout: 5000 }); await page.waitForTimeout(700);
      await see(page, '09-quantity', 'quantity|keypad|popover|stepper');
      const minus = page.getByRole('button', { name: /decrease|minus|less|fewer|−/i }).first();
      if (await minus.isVisible()) await minus.click();
      else { await page.keyboard.type('2'); await page.keyboard.press('Enter'); }
      await page.waitForTimeout(600); await page.keyboard.press('Escape'); await page.waitForTimeout(1200);
      say('sentence left', await page.getByText(SENTENCE).count());
    });
    await see(page, '10-quantity-back', '^(tender|cart-|quantity)');
    await step('pay again', async () => {
      await page.getByTestId('cart-checkout').click({ timeout: 5000 }); await page.waitForTimeout(1500);
      say('checkout open', await page.getByTestId('tender-pane').isVisible()); await see(page, '11-checkout-again');
      await page.getByTestId('tender-complete').click({ timeout: 5000 }); await page.waitForTimeout(5000);
    });
    await see(page, '12-done');
    await step('orders after', async () => { await openArea(page, 'Orders'); await page.waitForTimeout(3000); });
    await see(page, '13-orders', 'reopen|attention');
    say('sent', sales.map(({ status, code: why, payload }) => [status, why, payload.totalMinor, payload.payments]));
  } finally { await setInventoryLevel(token, level.inventoryItemId, level.locationId, level.stockedQuantity); }
});
