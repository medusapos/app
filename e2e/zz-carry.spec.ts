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

    await step('take the cash payment off', async () => {
      if (!await page.getByTestId(/^tender-leg-.*-void$/).first().isVisible()) await page.getByTestId('cart-checkout').click();
      await page.waitForTimeout(1000); await see(page, '04-checkout');
      await page.getByTestId(/^tender-leg-.*-void$/).first().click();
      await page.getByTestId('tender-leg-void-dialog-confirm').click(); await page.waitForTimeout(1200);
    });
    await see(page, '05-cash-off');

    await step('card on the reader', async () => {
      await page.getByTestId('tender-method-external').click(); await page.waitForTimeout(1500);
      await page.getByTestId('tender-take').click(); await page.waitForTimeout(3000);
    });
    await see(page, '06-card-pending');
    await step('leave checkout without a reload', async () => { await page.getByTestId('tender-close').click({ timeout: 5000 }); await page.waitForTimeout(1500); });
    await see(page, '07-closed');

    await page.reload(); await page.waitForTimeout(8000);
    await see(page, '08-reloaded', '^(tender|cart-|terminal)');
    await step('change the quantity', async () => { await addE2E1(page); await page.waitForTimeout(1500); });
    await see(page, '09-stale-in-cart', '^(tender|cart-|terminal|quantity)');
    await step('pay opens with the card payment in progress', async () => {
      await page.getByTestId('cart-checkout').click(); await page.waitForTimeout(2000);
      say('sentence shown', await page.getByText(SENTENCE).count());
      say('on checkout', await ids(page, '^tender-(leg|method|take|complete)'));
    });
    await see(page, '10-pay-with-card-in-progress');
    await step('cash is refused there', async () => {
      await page.getByTestId('tender-method-cash').click({ timeout: 4000 }); await page.waitForTimeout(500);
      await page.getByTestId('tender-take').click({ timeout: 4000 }); await page.waitForTimeout(1000);
    });
    await see(page, '11-cash-tried');
    await step('cancel the card payment', async () => {
      const release = page.getByTestId(/-restart-(release|check)$|^terminal-leg-cancel$/);
      say('ways out', await ids(page, 'restart|terminal'));
      const cancel = page.getByTestId('terminal-leg-cancel');
      if (await cancel.isVisible()) await cancel.click();
      else {
        const check = page.getByTestId(/-restart-check$/).first();
        if (await check.isVisible()) await check.click(); else await release.first().click();
        await page.waitForTimeout(2500); await see(page, '12a-checked', 'restart|terminal|tender-leg');
        const stop = page.getByTestId(/-restart-(cancel|release)$/).first(); if (await stop.isVisible()) await stop.click();
        const tick = page.getByTestId('restart-release-dialog-tick');
        if (await tick.isVisible()) { await tick.click(); await page.getByTestId('restart-release-dialog-confirm').click(); }
      }
      await page.waitForTimeout(2500);
    });
    say('terminal calls', seen.filter((path) => path !== 'readers'));
    await see(page, '12-card-cancelled');

    await step('back to the sale', async () => {
      const close = page.getByTestId('tender-close'); if (await close.isVisible()) await close.click(); await page.waitForTimeout(1500);
      const confirm = page.getByTestId(/^tender-close.*confirm$/).first(); if (await confirm.isVisible()) await confirm.click(); await page.waitForTimeout(1000);
    });
    await see(page, '13-cart-stale', '^(tender|cart-|quantity)');
    await step('pay refused with nothing in progress', async () => {
      await page.getByTestId('cart-checkout').click({ timeout: 5000 }); await page.waitForTimeout(1500);
      say('sentence shown', await page.getByText(SENTENCE).count()); say('checkout open', await page.getByTestId('tender-take').isVisible());
    });
    await see(page, '14-pay-refused', '^(tender|cart-|quantity)');
    await step('quantity back to 2', async () => {
      await page.getByTestId('quantity-popover-trigger').first().click(); await page.waitForTimeout(700);
      await see(page, '15a-quantity', 'quantity|keypad|popover|stepper');
      const minus = page.getByRole('button', { name: /decrease|minus|less|fewer|−/i }).first();
      if (await minus.isVisible()) await minus.click();
      else { await page.keyboard.type('2'); await page.keyboard.press('Enter'); }
      await page.waitForTimeout(600); await page.keyboard.press('Escape'); await page.waitForTimeout(1200);
      say('sentence left', await page.getByText(SENTENCE).count());
    });
    await see(page, '15-quantity-back', '^(tender|cart-|quantity)');
    await step('paid in cash', async () => {
      await startTender(page, 'cash'); await tenderCash(page, 'exact'); await shot(page, '16-paid'); await completeSale(page); await page.waitForTimeout(4000);
    });
    await see(page, '17-done');
    say('sent', sales.map(({ status, code: why, payload }) => [status, why, payload.totalMinor, payload.payments]));
  } finally { await setInventoryLevel(token, level.inventoryItemId, level.locationId, level.stockedQuantity); }
});
