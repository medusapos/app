import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import { resolve } from 'node:path';
import { expect, type Page } from '@playwright/test';
import { addE2E1, adminToken, appliedResponse, createAdminCustomer, cspViolations, discount, completeSale, expectSalesSynced, openArea, ordersByClientId, refundInModal, sellBySku, signIn, test } from '../helpers';
import { finishClose } from '../capture/rows';
import { E2E_RUN } from '../ports';

const root = resolve(__dirname, '../..');
const backendUrl = `http://localhost:${E2E_RUN.backendPort}`;
const appUrl = `http://localhost:${E2E_RUN.appPort}`;
const released = resolve(root, 'e2e/.tmp/carryover/released');
const current = resolve(root, 'e2e/.tmp/carryover/current');
const SHOTS = resolve(root, 'test-results/shots');
type Dump = { stored: { name: string; version: number }[]; docs: Record<string, Record<string, any>[]>; register: unknown };
const say = (name: string, value: unknown) => console.log(`MEAS ${name} ${JSON.stringify(value)}`);

function serve(dir: string) {
  const child = spawn(process.execPath, ['e2e/serve.mjs'], {
    cwd: root, stdio: 'inherit', env: { ...process.env, E2E_APP_PORT: String(E2E_RUN.appPort), E2E_APP_ROOT: dir },
  });
  return {
    ready: () => expect.poll(() => fetch(appUrl).then(response => response.status, () => 0)).toBe(200),
    stop: async () => {
      child.kill();
      await expect.poll(() => new Promise<string>((done) => {
        const socket = createConnection({ host: 'localhost', port: E2E_RUN.appPort });
        socket.once('connect', () => { socket.destroy(); done('connected'); });
        socket.once('error', (error: NodeJS.ErrnoException) => done(error.code ?? 'unknown'));
      })).toBe('ECONNREFUSED');
    },
  };
}

async function dump(page: Page): Promise<Dump> {
  await page.addInitScript(() => localStorage.removeItem('medusapos.session'));
  await page.goto('/login');
  await page.waitForLoadState('networkidle');
  return page.evaluate((base) => (window as unknown as { __medusaposDumpAppStore: (url: string) => Promise<Dump> }).__medusaposDumpAppStore(base), backendUrl);
}

// What the cashier sees: Reports' figures, the closing reports and the money on each Orders row.
async function figures(page: Page, build: string) {
  await openArea(page, 'Reports');
  await expect(page.getByTestId('hero-total')).toBeVisible();
  await expect(page.getByTestId('reports-refunds-reading')).toHaveCount(0);
  await expect(page.getByTestId('card-refunds')).toBeVisible();
  await page.waitForTimeout(3000);
  await page.screenshot({ path: `${SHOTS}/${build}-reports.png`, fullPage: true });
  const hero = await page.getByTestId('hero-total').innerText();
  const orders = await page.getByTestId('card-orders-figure').innerText();
  const refunds = (await page.getByTestId('card-refunds').innerText()).replace(/\s+/g, ' ');
  await page.getByTestId('register-strip-open-closures').click();
  await expect(page.getByTestId(/^closure-row-.+-title$/).first()).toBeVisible();
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${SHOTS}/${build}-closures.png` });
  const closures = await page.getByTestId(/^closure-row-.+-title$/).allInnerTexts();
  await openArea(page, 'Orders');
  const open = page.getByRole('button', { name: /^Open order / });
  await expect(open.first()).toBeVisible();
  await page.waitForTimeout(3000);
  await page.screenshot({ path: `${SHOTS}/${build}-orders.png` });
  const rows = page.getByRole('row').filter({ has: open });
  const money = (await rows.allInnerTexts()).map(text => (text.match(/-?€[\d.,]+|[\d.,]+\s*€/g) ?? []).join(' ')).sort();
  await openArea(page, 'POS');
  return { hero, orders, refunds, closures, money };
}

const tabs = (page: Page) => page.getByTestId(/^open-sale-tab-.*-who$/);

test('a 6.64.0 till opens with 6.65.0: sales, refunds, closing report, pending and parked sales are all there', async ({ context }) => {
  test.setTimeout(20 * 60_000);
  const token = await adminToken();
  const email = `rehearse-${crypto.randomUUID()}@example.com`;
  await createAdminCustomer(token, email, 'Ada', 'Lovelace');
  let server: ReturnType<typeof serve> | undefined;
  try {
    server = serve(released);
    await server.ready();
    const before = await test.step('A: 6.64.0 is used for a day', async () => {
      const page = await context.newPage();
      await signIn(page, 'Europe');
      await sellBySku(page, ['E2E-1'], 'exact');
      await expectSalesSynced(page);
      await sellBySku(page, ['E2E-2'], 'exact');
      await expectSalesSynced(page);
      await openArea(page, 'Orders');
      await page.getByRole('button', { name: /^Open order / }).first().click();
      const sheet = page.getByTestId('order-detail-sheet');
      await expect(sheet.getByTestId('order-detail-refund')).toBeVisible({ timeout: 15_000 });
      await sheet.getByTestId('order-detail-refund').click();
      say('refunded', await refundInModal(page, { units: 1, reason: 'Rehearsal' }));
      await expect(sheet.getByTestId('order-detail-refunded')).toBeVisible({ timeout: 15_000 });
      await page.keyboard.press('Escape');
      await expect(sheet).toHaveCount(0);
      await openArea(page, 'POS');

      // 2.00 of 5.00 in cash, set aside; the register closes and opens again; the rest is paid in the next session.
      await addE2E1(page);
      await addE2E1(page);
      await page.getByTestId('cart-checkout').click();
      await page.getByTestId('tender-method-cash').click();
      const keypad = page.getByTestId('tender-keypad');
      await keypad.getByRole('button', { name: 'Clear', exact: true }).click();
      for (const digit of '200') await keypad.getByRole('button', { name: digit, exact: true }).click();
      await page.getByTestId('tender-take').click();
      await expect(page.getByTestId('tender-headline')).toHaveText(/^Remaining/);
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('tender-pane')).toHaveCount(0);
      await page.getByTestId('new-sale-tab').click();
      await expect(page.getByTestId('cart-empty')).toBeVisible();
      await expect(tabs(page)).toHaveCount(1);
      await finishClose(page);
      await page.getByTestId('open-register-amount').fill('50.00');
      await page.getByTestId('open-register-button').click();
      await expect(page.getByTestId('open-register-card')).toHaveCount(0);
      await tabs(page).click();
      await page.getByTestId('cart-checkout').click();
      await expect(page.getByTestId('tender-entry-amount')).toHaveText('€3.00');
      await page.getByTestId('tender-method-cash').click();
      await page.getByTestId('tender-quick-exact').click();
      const applied = appliedResponse(page);
      await page.getByTestId('tender-take').click();
      await completeSale(page);
      await applied;
      await page.getByRole('button', { name: 'New sale', exact: true }).click();
      await expectSalesSynced(page);

      // Not sent yet: one discounted sale. Parked: one sale with a customer.
      await page.route('**/tally/v1/commands', route => route.abort());
      await addE2E1(page);
      await discount(page, 'line', 'Percent', '10');
      await sellBySku(page, [], 'exact');
      await page.getByRole('button', { name: 'Customer: Guest', exact: true }).click();
      await page.getByLabel('Search customers', { exact: true }).fill(email);
      await page.getByLabel(`Ada Lovelace, ${email}`, { exact: true }).click();
      await expect(page.getByRole('button', { name: 'Customer: Ada Lovelace', exact: true })).toBeVisible();
      await addE2E1(page);
      await page.getByTestId('new-sale-tab').click();
      await expect(tabs(page)).toHaveCount(1);
      await expect(page.getByTestId('cart-empty')).toBeVisible();
      const seen = await figures(page, '6.64');
      say('figures 6.64', seen);
      await page.close();
      return seen;
    });
    const OLD = await test.step('B: what 6.64.0 stored', async () => {
      const page = await context.newPage();
      const old = await dump(page);
      await page.close();
      say('stored 6.64', old.stored);
      say('counts 6.64', Object.fromEntries(Object.entries(old.docs).map(([name, docs]) => [name, docs.length])));
      expect(old.stored.find(({ name }) => name === 'pos_orders')?.version).toBe(39);
      expect(old.docs.pos_orders).toHaveLength(4);
      expect(old.docs.closures).toHaveLength(1);
      expect(old.docs.pos_orders.filter(({ syncStatus }) => syncStatus === 'pending')).toHaveLength(1);
      return old;
    });
    // The sale paid in two sessions: the only row 6.65.0 marks.
    const marked = OLD.docs.pos_orders.filter(order => order.payments.length === 2);
    expect(marked).toHaveLength(1);
    const other = marked[0].payments.filter((payment: { sessionId?: string }) => payment.sessionId !== marked[0].sessionId);
    say('payments of an earlier session', other.length);
    expect(other).toHaveLength(1);

    await server.stop();
    server = serve(current);
    await server.ready();
    await test.step('C: 6.65.0 holds the same documents', async () => {
      const page = await context.newPage();
      const now = await dump(page);
      expect(await cspViolations(page.context())).toEqual([]);
      await page.close();
      say('stored 6.65', now.stored);
      expect(now.stored).toStrictEqual(OLD.stored.map(entry => entry.name === 'pos_orders' ? { ...entry, version: 40 } : entry));
      expect(now.docs).toStrictEqual({ ...OLD.docs, pos_orders: OLD.docs.pos_orders.map(order =>
        order.id === marked[0].id ? { ...order, otherSessionTakenAt: other[0].takenAt } : order) });
      expect(now.register).toStrictEqual(OLD.register);
    });
    await test.step('D: 6.65.0 shows the same figures, sends the waiting sale once, and sells and closes on', async () => {
      const page = await context.newPage();
      await signIn(page, 'Europe', false);
      await expect(page.getByTestId('open-register-card')).toHaveCount(0);
      await expectSalesSynced(page);
      const sent = await ordersByClientId(token);
      expect(OLD.docs.pos_orders.map(order => sent.filter(({ metadata }) => metadata.tally_client_id === order.id).length)).toStrictEqual([1, 1, 1, 1]);
      const after = await figures(page, '6.65');
      say('figures 6.65', after);
      expect(after).toStrictEqual(before);
      await tabs(page).click();
      await expect(page.getByRole('button', { name: 'Customer: Ada Lovelace', exact: true })).toBeVisible();
      expect(await sellBySku(page, [], 'exact')).toBe(2.5);
      await expectSalesSynced(page);
      await finishClose(page, false);
      await page.screenshot({ path: `${SHOTS}/6.65-closing.png` });
      say('closing 6.65', (await page.getByTestId('closure-sheet').innerText()).replace(/\s+/g, ' ').slice(0, 900));
      expect(await cspViolations(page.context())).toEqual([]);
      await page.close();
    });
  } finally {
    await server?.stop();
  }
});
