import { expect, type Page } from '@playwright/test';
import { addE2E1, adminToken, backend, captureCommands, completeSale, inventoryLevel, openArea, openRegisterPanel, openStoreRegister, setInventoryLevel, signIn, startTender, storeRegister, tenderCash, test } from './helpers';

const OUT = 'test-results/shots';
const shot = (page: Page, name: string) => page.screenshot({ path: `${OUT}/${name}.png` });
const say = (name: string, value: unknown) => console.log(`PIN ${name}`, JSON.stringify(value));
const body = async (page: Page) => (await page.locator('body').innerText()).replace(/\s*\n\s*/g, ' | ').slice(-1600);
const drafts = (page: Page) => page.evaluate(async (base) => {
  const { docs } = await (window as never as { __medusaposDumpAppStore: (u: string) => Promise<{ docs: { drafts: { data: string }[] } }> }).__medusaposDumpAppStore(base);
  return docs.drafts.map(({ data }) => { const d = JSON.parse(data); return { live: !!d.live, lines: d.lineItems?.length, payments: d.payments }; });
}, backend);
const partCash = async (page: Page) => {
  const keypad = page.getByTestId('tender-keypad');
  await keypad.getByRole('button', { name: 'Clear', exact: true }).click();
  for (const digit of '100') await keypad.getByRole('button', { name: digit, exact: true }).click();
  await page.getByTestId('tender-take').click(); await page.waitForTimeout(1200);
  const confirm = page.getByTestId('tender-offline-confirm-confirm'); if (await confirm.isVisible()) await confirm.click();
  await page.waitForTimeout(1000);
};
test.use({ viewport: { width: 1280, height: 800 } });
test.setTimeout(150_000);

test('zz closing after a takeover', async ({ page }) => {
  const token = await adminToken(), level = await inventoryLevel(token, 'E2E-1');
  try {
    const opens = captureCommands<{ sessionId: string }>(page, 'register.session.open');
    const sales = captureCommands<{ totalMinor: number; payments: unknown[]; sessionId?: string }>(page, 'order.create');
    await signIn(page);
    await addE2E1(page);
    let release = () => {}; const held = new Promise<void>((r) => { release = r; });
    await openStoreRegister('Counter till', 'register-1', opens[0].payload.sessionId);
    await page.route('**/tally/v1/commands', async (route) => { const response = await route.fetch(); await held; await route.fulfill({ response }); });
    await openRegisterPanel(page);
    await page.getByTestId('register-panel').getByTestId('register-panel-paid-in').click();
    const sheet = page.getByTestId('movement-sheet');
    await sheet.getByTestId('movement-amount').fill('5.00'); await sheet.getByTestId('movement-reason').fill('Float'); await sheet.getByTestId('movement-confirm').click();
    await page.waitForTimeout(700); await page.keyboard.press('Escape'); await page.waitForTimeout(700);
    await page.getByTestId('cart-checkout').click();
    await page.getByTestId('tender-method-cash').click();
    await partCash(page);
    release(); await page.waitForTimeout(3500);
    await partCash(page);
    say('two paid', [opens[0].payload.sessionId, await drafts(page)]);
    await page.unroute('**/tally/v1/commands');
    await page.reload(); await page.waitForTimeout(7000);
    await page.getByTestId('open-register-amount').fill('100.00'); await page.getByTestId('open-register-button').click(); await page.waitForTimeout(6000);
    say('opened', await body(page));
    say('conflict', opens.map(({ status, code, payload }) => [status, code, payload.sessionId]));
    await page.getByTestId('register-conflict-take-over').click(); await page.waitForTimeout(6000);
    say('taken over', [opens.map(({ status, code, payload }) => [status, code, payload.sessionId]), (await storeRegister()).session, await body(page)]);
    await page.getByTestId(/^open-sale-tab-.*-who$/).first().click();
    await page.waitForTimeout(1500); await shot(page, 'close-1-resumed'); say('resumed', await body(page));
    await startTender(page, 'cash'); await tenderCash(page, 'exact'); await completeSale(page); await page.waitForTimeout(3000);
    say('sent', sales.map(({ status, code, payload }) => [status, code, payload.totalMinor, payload.sessionId, payload.payments]));
    const done = page.getByRole('button', { name: 'New sale', exact: true }); if (await done.isVisible()) await done.click();
    say('store session', (await storeRegister()).session);
    await openRegisterPanel(page); await page.waitForTimeout(700); await shot(page, 'close-2-panel'); say('panel', await body(page));
    await page.getByTestId('register-panel').getByTestId('register-panel-close').click();
    await page.getByTestId('register-count').getByTestId('count-amount').fill('100.50');
    await shot(page, 'close-3-count'); say('count', await body(page));
    await page.getByTestId('register-count').getByTestId('count-close').click();
    await page.waitForTimeout(3500); await shot(page, 'close-4-report'); say('report', await body(page));
  } finally { await setInventoryLevel(token, level.inventoryItemId, level.locationId, level.stockedQuantity); }
});

