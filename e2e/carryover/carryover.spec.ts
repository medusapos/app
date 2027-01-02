import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { resolve } from 'node:path';
import { expect, type Page } from '@playwright/test';
import {
  addE2E1, adminToken, captureCommands, completeSale, createAdminCustomer, cspViolations, discount, expectSalesSynced, ordersByClientId, sellBySku, signIn, storeRegister, test,
  type StoreRegisterSession,
} from '../helpers';
import { E2E_RUN } from '../ports';

const root = resolve(__dirname, '../..');
const backendUrl = `http://localhost:${E2E_RUN.backendPort}`;
const appUrl = `http://localhost:${E2E_RUN.appPort}`;
const released = resolve(root, 'e2e/.tmp/carryover/released');
const current = resolve(root, 'e2e/.tmp/carryover/current');
type Stored = { name: string; version: number }[];
type Migration = {
  kind: 'migration'; stored: Stored;
  orderVersion: number; sentVersion: number; discountedSentVersion: number;
  taxRounding: { granularity: string; mode: string };
};
// v0.1.0: @tallyui/pos 2.0.0 wrote these versions; 3.3.0 migrates orders to v8 with these outputs.
// v0.2.0: @tallyui/pos 3.8.0's schemas (src/pos-order/schema.ts, src/register/schemas.ts, src/register/register-commands.ts,
// src/order/order-drafts.ts) as the app's order-store.ts adds them; the current build stores the same, except pos_orders,
// which moves to v40 (TallyUI 3.13.0 to v11, 3.19.0 to v12, 4.0.0 to v19, 4.2.0 to v20, 5.0.0 to v21, 5.1.0 to v22, 5.2.0 to v23, 5.5.0 to v24, 5.9.0 to v25, 6.8.0 to v26, 6.12.0 to v27, 6.14.0 to v28, 6.15.0 to v29, 6.18.0 to v30, 6.33.0 to v31, 6.34.0 to v32, 6.57.0 to v34, 6.58.0 to v35, 6.60.0 to v36, 6.62.0 to v37, 6.63.0 to v39, 6.65.0 to v40), and register_sessions, which TallyUI 4.0.0 moves to v2, 6.52.0 to v3 and 6.63.0 to v4.
const RELEASE_EXPECTATIONS: Record<string, Migration | { kind: 'identity'; stored: Stored }> = {
  'v0.1.0': {
    kind: 'migration',
    stored: [
      { name: 'cash_movements', version: 0 }, { name: 'closures', version: 0 },
      { name: 'pos_orders', version: 2 }, { name: 'register_sessions', version: 0 },
    ],
    orderVersion: 8, sentVersion: 1, discountedSentVersion: 2,
    taxRounding: { granularity: 'per_order', mode: 'half_away_from_zero' },
  },
  'v0.2.0': {
    kind: 'identity',
    stored: [
      { name: 'cash_movements', version: 0 }, { name: 'closures', version: 0 }, { name: 'drafts', version: 0 },
      { name: 'pos_orders', version: 8 }, { name: 'register_commands', version: 0 }, { name: 'register_sessions', version: 1 },
    ],
  },
};
// These 3.2.x bases wrote pos_orders v7 and use the v8 identity-migration proof.
const TALLYUI_32X_BASES = ['c2db7b2b0107505865c51bf6798b296c2c661c25'];
type Dump = {
  rxdbVersion: string; stored: { name: string; version: number }[];
  docs: Record<'pos_orders' | 'register_sessions' | 'cash_movements' | 'closures' | 'drafts' | 'register_commands', Record<string, any>[]>;
  register: { stores: Record<string, { register_id: string; register_name: string }> } | null;
};

function serve(dir: string) {
  const child = spawn(process.execPath, ['e2e/serve.mjs'], {
    cwd: root, stdio: 'inherit',
    env: { ...process.env, E2E_APP_PORT: String(E2E_RUN.appPort), E2E_APP_ROOT: dir },
  });
  return {
    ready: () => expect.poll(async () => {
      if (child.exitCode !== null) throw new Error(`App server exited with ${child.exitCode}`);
      return fetch(appUrl).then(response => response.status, () => 0);
    }).toBe(200),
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

// The CSP gate reads page events only from pages still open at the test's end, so a current-build page is gated as it closes.
async function closeGated(page: Page) {
  expect(await cspViolations(page.context()), 'Content-Security-Policy violations').toEqual([]);
  await page.close();
}

async function dump(page: Page): Promise<Dump> {
  await page.addInitScript(() => localStorage.removeItem('medusapos.session'));
  await page.goto('/login');
  await page.waitForLoadState('networkidle');
  return page.evaluate((base) => (window as unknown as {
    __medusaposDumpAppStore: (url: string) => Promise<Dump>;
  }).__medusaposDumpAppStore(base), backendUrl);
}

// Closes the register with an exact tile count of `counted` (minor units), then opens the next session with a 50.00 float.
async function closeExactAndReopen(page: Page, counted: number) {
  await page.getByRole('button', { name: 'Open register panel', exact: true }).click();
  await page.getByTestId('register-panel').getByTestId('register-panel-close').click();
  const count = page.getByTestId('register-count');
  await expect(count).toBeVisible();
  let remaining = counted;
  for (const face of [50000, 20000, 10000, 5000, 2000, 1000, 500, 200, 100, 50, 20, 10, 5, 2, 1]) {
    for (; remaining >= face; remaining -= face) await count.getByTestId(`den-tile-${face}`).click();
  }
  await expect(count.getByTestId('count-amount')).toHaveValue((counted / 100).toFixed(2));
  await expect(count.getByTestId('count-variance')).toContainText('Exact');
  await count.getByTestId('count-close').click();
  const closure = page.getByTestId('closure-sheet');
  await expect(closure).toContainText('Closure #1');
  await closure.getByTestId('closure-done').click();
  await expect(closure).toHaveCount(0);
  await page.getByTestId('open-register-amount').fill('50.00');
  await page.getByTestId('open-register-button').click();
  await expect(page.getByTestId('open-register-card')).toHaveCount(0);
}

test('released till documents survive the web storage upgrade intact', async ({ context }) => {
  test.setTimeout(15 * 60_000);
  const releasedRef = JSON.parse(readFileSync(resolve(released, 'BUILD_REF.json'), 'utf8'));
  test.skip(TALLYUI_32X_BASES.includes(releasedRef.commit), '3.2.x bases use the pos_orders v7 to v8 carry-over test.');
  const currentRef = JSON.parse(readFileSync(resolve(current, 'BUILD_REF.json'), 'utf8'));
  expect(Object.keys(RELEASE_EXPECTATIONS),
    `Update RELEASE_EXPECTATIONS for ${releasedRef.tag} after checking the new release's schema versions and migration outputs.`,
  ).toContain(releasedRef.tag);
  const expected = RELEASE_EXPECTATIONS[releasedRef.tag];
  test.skip(expected.kind !== 'migration', `${releasedRef.tag} uses the identity carry-over test.`);
  const migration = expected as Migration;
  let server: ReturnType<typeof serve> | undefined;
  try {
    server = serve(released);
    await server.ready();
    const totals = await test.step('A: released build writes four sales and register history', async () => {
      const page = await context.newPage();
      await signIn(page, 'Europe', 'unsynced');
      const sale1 = await sellBySku(page, ['E2E-1'], 'exact');
      await expect(page.getByLabel('Sync status', { exact: true })).toHaveText('All sales synced');

      await page.getByRole('button', { name: 'Open register panel', exact: true }).click();
      const panel = page.getByTestId('register-panel');
      await panel.getByTestId('register-panel-paid-in').click();
      const sheet = page.getByTestId('movement-sheet');
      await sheet.getByTestId('movement-amount').fill('5.00');
      await sheet.getByTestId('movement-reason').fill('Change for the float');
      await sheet.getByTestId('movement-confirm').click();
      await expect(sheet).toHaveCount(0);
      await panel.getByTestId('register-panel-movements').click();
      const paidIn = panel.getByText(/^Paid in · .*5[.,]00.* · Change for the float$/);
      await expect(paidIn).toBeVisible();
      await panel.getByRole('button', { name: 'Undo', exact: true }).click();
      await expect(paidIn).toHaveCount(0);
      // TallyUI 2.0.0's dialog has no Escape or overlay dismissal, so a reload closes the released panel.
      await page.reload();
      await expect(page.getByRole('button', { name: 'Open register panel', exact: true })).toBeVisible();
      await expect(panel).toHaveCount(0);

      await page.route('**/tally/v1/commands', route => route.abort());
      await addE2E1(page);
      await discount(page, 'line', 'Percent', '10');
      const sale2 = await sellBySku(page, [], 'exact');
      const sale3 = await sellBySku(page, ['E2E-2'], 'external');
      await closeExactAndReopen(page, 10000 + Math.round(sale1 * 100) + Math.round(sale2 * 100));
      const sale4 = await sellBySku(page, ['E2E-3'], 10);
      const receiptTotals = [sale1, sale2, sale3, sale4].map(total => Math.round(total * 100));
      expect(new Set(receiptTotals).size).toStrictEqual(4);
      await page.close();
      return receiptTotals;
    });

    const OLD = await test.step('B: released store contains exactly the activity performed', async () => {
      const page = await context.newPage();
      const old = await dump(page);
      await page.close();
      expect(old.rxdbVersion).toStrictEqual(releasedRef.rxdb);
      expect(old.stored).toStrictEqual(migration.stored);
      expect(old.docs.drafts).toStrictEqual([]);
      expect(old.docs.pos_orders).toHaveLength(4);
      expect(old.docs.pos_orders.map(order => order.totalMinor).sort((a, b) => a - b))
        .toStrictEqual([...totals].sort((a, b) => a - b));
      for (const [index, total] of totals.entries()) {
        const order = old.docs.pos_orders.find(order => order.totalMinor === total)!;
        expect(order.syncStatus).toStrictEqual(index === 0 ? 'applied' : 'pending');
        expect(Object.hasOwn(order, 'sentVersion')).toStrictEqual(false);
        expect(Object.hasOwn(order, 'taxRounding')).toStrictEqual(false);
      }
      expect(old.docs.register_sessions).toHaveLength(2);
      const closed = old.docs.register_sessions.filter(session => session.status === 'closed');
      const open = old.docs.register_sessions.filter(session => session.status === 'open');
      expect(closed).toHaveLength(1);
      expect(open).toHaveLength(1);
      expect(typeof closed[0].closure_id).toStrictEqual('string');
      expect(open[0].counted_float_minor).toStrictEqual(5000);
      expect(old.docs.cash_movements).toHaveLength(2);
      expect(old.docs.cash_movements.map(movement => movement.type).sort()).toStrictEqual(['paid_in', 'void']);
      const paidIn = old.docs.cash_movements.find(movement => movement.type === 'paid_in')!;
      const reversal = old.docs.cash_movements.find(movement => movement.type === 'void')!;
      expect(paidIn.amountMinor).toStrictEqual(500);
      expect(reversal.voids).toStrictEqual(paidIn.id);
      expect(old.docs.closures).toHaveLength(1);
      expect(old.docs.closures[0].number).toStrictEqual(1);
      expect(old.docs.closures[0].session_id).toStrictEqual(closed[0].id);
      expect(closed[0].closure_id).toStrictEqual(old.docs.closures[0].id);
      expect(old.register === null).toStrictEqual(false);
      expect(old.register!.stores[backendUrl].register_id).toStrictEqual('register-1');
      expect(old.register!.stores[backendUrl].register_name).toStrictEqual('Register 1');
      return old;
    });

    await server.stop();
    server = serve(current);
    await server.ready();
    await test.step('C: whole documents equal released documents plus known migrations', async () => {
      const page = await context.newPage();
      const NEW = await dump(page);
      await closeGated(page);
      expect(NEW.rxdbVersion).toStrictEqual(currentRef.rxdb);
      expect(NEW.stored).toStrictEqual([...migration.stored.map(entry => entry.name === 'pos_orders'
        ? { name: 'pos_orders', version: migration.orderVersion } : entry.name === 'register_sessions'
          ? { ...entry, version: 1 } : entry), { name: 'register_commands', version: 0 }, { name: 'drafts', version: 0 }]
        .sort((a, b) => a.name.localeCompare(b.name) || a.version - b.version));
      expect(NEW.docs.pos_orders).toStrictEqual(OLD.docs.pos_orders.map(order => ({
        ...order,
        taxRounding: migration.taxRounding,
        sentVersion: order.totalMinor === totals[1] ? migration.discountedSentVersion : migration.sentVersion,
      })));
      expect(NEW.docs.register_sessions).toStrictEqual(OLD.docs.register_sessions.map(session => ({
        ...session, server_session_id: session.server_session_id ?? null,
      })));
      expect(NEW.docs.cash_movements).toStrictEqual(OLD.docs.cash_movements);
      expect(NEW.docs.closures).toStrictEqual(OLD.docs.closures);
      expect(NEW.docs.drafts).toStrictEqual([]); // The released build predates parked sales.
      expect(NEW.register).toStrictEqual(OLD.register);
    });

    await test.step('D: migrated till syncs pending orders once and retains its open register', async () => {
      const page = await context.newPage();
      await signIn(page, 'Europe', false);
      const token = await adminToken();
      const pending = OLD.docs.pos_orders.filter(order => order.syncStatus === 'pending');
      expect(pending).toHaveLength(3);
      await expect.poll(async () => {
        const orders = await ordersByClientId(token);
        return pending.map(order => orders.filter(sent => sent.metadata.tally_client_id === order.id).length);
      }).toStrictEqual([1, 1, 1]);
      await expect(page.getByText('Choose a register', { exact: true })).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Open register panel', exact: true })).toBeVisible();
      await expect(page.getByTestId('open-register-card')).toHaveCount(0);
      // RegisterPanelSheet shows LastClosureSheet only when there is no open session.
      // The poll proves "once" only when it first matches: settle the till, then count every sale again.
      await page.reload();
      await expectSalesSynced(page);
      await page.getByRole('button', { name: /^Orders(?: \(\d+\))?$/ }).click();
      // Orders lists the whole store: each carried sale's own row, there once, reads Completed.
      for (const order of OLD.docs.pos_orders) {
        await expect(page.getByTestId('orders-table').getByTestId(`orders-row-${order.id}-status`)).toHaveText('Completed');
        await expect(page.getByTestId('orders-table').getByTestId(`orders-row-${order.id}`)).toHaveCount(1);
      }
      const settled = await ordersByClientId(token);
      expect(OLD.docs.pos_orders.map(order => settled.filter(sent => sent.metadata.tally_client_id === order.id).length))
        .toStrictEqual([1, 1, 1, 1]);
      await closeGated(page);
    });
    await test.step('E: a current-build parked draft survives reopening with its whole document intact', async () => {
      const page = await context.newPage();
      await page.goto('/login');
      await page.evaluate(() => localStorage.removeItem('medusapos.session'));
      await signIn(page, 'Europe', false);
      await addE2E1(page);
      await page.getByTestId('new-sale-tab').click();
      await expect(page.getByTestId(/^open-sale-tab-.*-who$/)).toBeVisible();
      await expect(page.getByTestId('cart-empty')).toBeVisible();
      const before = await dump(page);
      expect(before.docs.drafts).toHaveLength(1);
      expect(JSON.parse(before.docs.drafts[0].data).lineItems).toHaveLength(1);
      await closeGated(page);
      const reopened = await context.newPage();
      expect((await dump(reopened)).docs.drafts).toStrictEqual(before.docs.drafts);
      await closeGated(reopened);
    });
  } finally {
    await server?.stop();
  }
});

test('a 3.2.x till (pos_orders v7) upgrades to 3.3.0 (v8): sales, split payments, a parked draft and register history survive, and pending sales sync once', async ({ context }) => {
  test.setTimeout(15 * 60_000);
  const releasedRef = JSON.parse(readFileSync(resolve(released, 'BUILD_REF.json'), 'utf8'));
  const currentRef = JSON.parse(readFileSync(resolve(current, 'BUILD_REF.json'), 'utf8'));
  test.skip(!TALLYUI_32X_BASES.includes(releasedRef.commit), 'This carry-over test requires a 3.2.x base with pos_orders v7.');
  const token = await adminToken();
  const email = `carryover-${crypto.randomUUID()}@example.com`;
  const customerId = await createAdminCustomer(token, email, 'Ada', 'Lovelace');
  let server: ReturnType<typeof serve> | undefined;
  try {
    server = serve(released);
    await server.ready();
    const totals = await test.step('A: released 3.2.1 build writes three sales, split payments and a parked customer draft', async () => {
      const page = await context.newPage();
      await signIn(page, 'Europe', 'unsynced');
      const sale1 = await sellBySku(page, ['E2E-1'], 'exact');
      await expectSalesSynced(page);
      await page.route('**/tally/v1/commands', route => route.abort());
      await addE2E1(page);
      await addE2E1(page);
      await expect(page.getByText('Total', { exact: true }).locator('..')).toHaveText(/Total\D*5\.00$/);
      await page.getByRole('button', { name: 'Cash', exact: true }).click();
      await page.getByRole('button', { name: 'Split payment', exact: true }).click();
      await expect(page.getByText('Cash Tendered', { exact: true })).toHaveCount(0);
      await page.getByTestId('split-tender-method-card').click();
      await page.getByTestId('split-tender-amount').fill('2.00');
      await page.getByTestId('split-tender-add-button').click();
      await expect(page.getByTestId('split-tender-summary')).toContainText('Remaining: €3.00');
      await page.getByTestId('split-tender-method-cash').click();
      await page.getByTestId('split-tender-amount').fill('5.00');
      await page.getByTestId('split-tender-add-button').click();
      await expect(page.getByTestId('split-tender-summary')).toContainText('Change: €2.00');
      await completeSale(page);
      await expect(page.getByLabel(/^Total: \D*5\.00$/)).toBeVisible();
      await page.getByRole('button', { name: 'New sale', exact: true }).click();
      const sale3 = await sellBySku(page, ['E2E-2'], 'exact');
      await page.getByRole('button', { name: 'Customer: Guest', exact: true }).click();
      await page.getByLabel('Search customers', { exact: true }).fill(email);
      await page.getByLabel(`Ada Lovelace, ${email}`, { exact: true }).click();
      await expect(page.getByRole('button', { name: 'Customer: Ada Lovelace', exact: true })).toBeVisible();
      await addE2E1(page);
      await page.getByRole('button', { name: 'Parked sales', exact: true }).click();
      await page.getByTestId('parked-sales-park').click();
      await expect(page.getByTestId(/^parked-resume-/)).toHaveCount(1);
      await page.getByTestId('parked-sales-dismiss').click();
      await expect(page.getByTestId('cart-empty')).toBeVisible();
      const receiptTotals = [sale1, 5, sale3].map(t => Math.round(t * 100));
      expect(new Set(receiptTotals).size).toStrictEqual(3);
      await page.close();
      return receiptTotals;
    });

    const OLD = await test.step('B: released store contains exactly the activity performed', async () => {
      const page = await context.newPage();
      const old = await dump(page);
      await page.close();
      expect(old.rxdbVersion).toStrictEqual(releasedRef.rxdb);
      expect(old.stored).toContainEqual({ name: 'pos_orders', version: 7 });
      expect(old.stored).toContainEqual({ name: 'drafts', version: 0 });
      expect(old.docs.pos_orders).toHaveLength(3);
      expect(old.docs.pos_orders.map(order => order.totalMinor).sort((a, b) => a - b))
        .toStrictEqual([...totals].sort((a, b) => a - b));
      for (const [index, total] of totals.entries()) {
        const order = old.docs.pos_orders.find(order => order.totalMinor === total)!;
        expect(order.syncStatus).toStrictEqual(index === 0 ? 'applied' : 'pending');
        expect(order.payments).toHaveLength(total === 500 ? 2 : 1);
      }
      expect(old.docs.drafts).toHaveLength(1);
      expect(old.docs.register_sessions).toHaveLength(1);
      expect(old.docs.register_sessions[0].status).toStrictEqual('open');
      expect(old.register === null).toStrictEqual(false);
      expect(old.register!.stores[backendUrl].register_id).toStrictEqual('register-1');
      return old;
    });

    await server.stop();
    server = serve(current);
    await server.ready();
    await test.step('C: whole documents equal released documents after the v8 identity migration', async () => {
      const page = await context.newPage();
      const NEW = await dump(page);
      await closeGated(page);
      expect(NEW.rxdbVersion).toStrictEqual(currentRef.rxdb);
      expect(NEW.stored).toStrictEqual(OLD.stored.map(entry => entry.name === 'pos_orders'
        ? { ...entry, version: 8 } : entry.name === 'register_sessions'
          ? { ...entry, version: 1 } : entry));
      expect(NEW.docs.pos_orders).toStrictEqual(OLD.docs.pos_orders);
      expect(NEW.docs.drafts).toStrictEqual(OLD.docs.drafts);
      expect(NEW.docs.register_sessions).toStrictEqual(OLD.docs.register_sessions.map(session => ({
        ...session, server_session_id: session.server_session_id ?? null,
      })));
      expect(NEW.docs.cash_movements).toStrictEqual(OLD.docs.cash_movements);
      expect(NEW.docs.closures).toStrictEqual(OLD.docs.closures);
      expect(NEW.register).toStrictEqual(OLD.register);
    });

    await test.step('D: migrated till syncs pending orders once and resumes its parked customer sale', async () => {
      const page = await context.newPage();
      await signIn(page, 'Europe', false);
      await expect(page.getByTestId('open-register-card')).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Open register panel', exact: true })).toBeVisible();
      const pending = OLD.docs.pos_orders.filter(order => order.syncStatus === 'pending');
      await expect.poll(async () => {
        const orders = await ordersByClientId(token);
        return pending.map(order => orders.filter(sent => sent.metadata.tally_client_id === order.id).length);
      }).toStrictEqual([1, 1]);
      const split = OLD.docs.pos_orders.find(order => order.totalMinor === 500)!;
      const splitOrder = (await ordersByClientId(token)).find(order => order.metadata.tally_client_id === split.id)!;
      expect((splitOrder.metadata as { tally_payments: unknown[] }).tally_payments).toHaveLength(2);
      await page.getByTestId(/^open-sale-tab-.*-who$/).click();
      await expect(page.getByRole('button', { name: 'Customer: Ada Lovelace', exact: true })).toBeVisible();
      const resumed = await sellBySku(page, [], 'exact');
      expect(resumed).toStrictEqual(2.5);
      await page.reload();
      await expectSalesSynced(page);
      const settled = await ordersByClientId(token);
      expect(OLD.docs.pos_orders.map(order => settled.filter(sent => sent.metadata.tally_client_id === order.id).length))
        .toStrictEqual([1, 1, 1]);
      expect(settled.filter(sent => sent.customer_id === customerId
        && !OLD.docs.pos_orders.some(order => sent.metadata.tally_client_id === order.id))).toHaveLength(1);
      await closeGated(page);
    });
  } finally {
    await server?.stop();
  }
});

test('a v0.2.0-or-later till (TallyUI 3.8.x) upgrades to TallyUI 6.65.0 with pos_orders moving to schema v40, register_sessions to v4 and its documents unchanged but for null count_note, opening count, opening clock and closed_without fields on each session: sales, split payments, register history, a parked draft and queued register commands survive, and pending sales sync once', async ({ context }) => {
  test.setTimeout(15 * 60_000);
  const releasedRef = JSON.parse(readFileSync(resolve(released, 'BUILD_REF.json'), 'utf8'));
  test.skip(TALLYUI_32X_BASES.includes(releasedRef.commit), '3.2.x bases use the pos_orders v7 to v8 carry-over test.');
  const expected = RELEASE_EXPECTATIONS[releasedRef.tag];
  test.skip(expected?.kind !== 'identity', `${releasedRef.tag} uses the migration carry-over test, which checks RELEASE_EXPECTATIONS.`);
  const currentRef = JSON.parse(readFileSync(resolve(current, 'BUILD_REF.json'), 'utf8'));
  const token = await adminToken();
  const email = `carryover-${crypto.randomUUID()}@example.com`;
  const customerId = await createAdminCustomer(token, email, 'Ada', 'Lovelace');
  // The store's read of Register 1: its live session (else the latest opened), that session's sales, and its last closure number.
  const storeState = async () => {
    const { session, counters } = await storeRegister() as { session?: StoreRegisterSession; counters?: { lastClosureNumber: number } };
    return [session?.id, session?.status, session?.salesCount, counters?.lastClosureNumber];
  };
  let server: ReturnType<typeof serve> | undefined;
  try {
    server = serve(released);
    await server.ready();
    const totals = await test.step('A: released build writes three sales, register history, a parked customer draft and queued register commands', async () => {
      const page = await context.newPage();
      const voids = captureCommands(page, 'register.movement.void');
      await signIn(page, 'Europe');
      const sale1 = await sellBySku(page, ['E2E-1'], 'exact');
      await expectSalesSynced(page);
      await page.getByRole('button', { name: 'Open register panel', exact: true }).click();
      const panel = page.getByTestId('register-panel');
      await panel.getByTestId('register-panel-paid-in').click();
      const sheet = page.getByTestId('movement-sheet');
      await sheet.getByTestId('movement-amount').fill('5.00');
      await sheet.getByTestId('movement-reason').fill('Change for the float');
      await sheet.getByTestId('movement-confirm').click();
      await expect(sheet).toHaveCount(0);
      await panel.getByTestId('register-panel-movements').click();
      const paidIn = panel.getByText(/^Paid in · .*5[.,]00.* · Change for the float$/);
      await expect(paidIn).toBeVisible();
      await panel.getByRole('button', { name: 'Undo', exact: true }).click();
      await expect(paidIn).toHaveCount(0);
      // The paid in and its void reach the store before the till goes offline.
      await expect.poll(() => voids.map(({ status }) => status)).toStrictEqual(['applied']);
      await panel.getByTestId('register-panel-dismiss').click();
      await expect(panel).toHaveCount(0);

      await page.route('**/tally/v1/commands', route => route.abort());
      await addE2E1(page);
      await discount(page, 'line', 'Percent', '10');
      const sale2 = await sellBySku(page, [], 'exact');
      await addE2E1(page);
      await addE2E1(page);
      await expect(page.getByText('Total', { exact: true }).locator('..')).toHaveText(/Total\D*5\.00$/);
      await page.getByRole('button', { name: 'Cash', exact: true }).click();
      await page.getByRole('button', { name: 'Split payment', exact: true }).click();
      await expect(page.getByText('Cash Tendered', { exact: true })).toHaveCount(0);
      await page.getByTestId('split-tender-method-card').click();
      await page.getByTestId('split-tender-amount').fill('2.00');
      await page.getByTestId('split-tender-add-button').click();
      await expect(page.getByTestId('split-tender-summary')).toContainText('Remaining: €3.00');
      await page.getByTestId('split-tender-method-cash').click();
      await page.getByTestId('split-tender-amount').fill('5.00');
      await page.getByTestId('split-tender-add-button').click();
      await expect(page.getByTestId('split-tender-summary')).toContainText('Change: €2.00');
      await completeSale(page);
      await expect(page.getByLabel(/^Total: \D*5\.00$/)).toBeVisible();
      await page.getByRole('button', { name: 'New sale', exact: true }).click();
      // The 100.00 float, the two cash sales and the split's 3.00 of net cash.
      await closeExactAndReopen(page, 10000 + Math.round(sale1 * 100) + Math.round(sale2 * 100) + 300);
      await page.getByRole('button', { name: 'Customer: Guest', exact: true }).click();
      await page.getByLabel('Search customers', { exact: true }).fill(email);
      await page.getByLabel(`Ada Lovelace, ${email}`, { exact: true }).click();
      await expect(page.getByRole('button', { name: 'Customer: Ada Lovelace', exact: true })).toBeVisible();
      await addE2E1(page);
      await page.getByRole('button', { name: 'Parked sales', exact: true }).click();
      await page.getByTestId('parked-sales-park').click();
      await expect(page.getByTestId(/^parked-resume-/)).toHaveCount(1);
      await page.getByTestId('parked-sales-dismiss').click();
      await expect(page.getByTestId('cart-empty')).toBeVisible();
      const receiptTotals = [sale1, sale2, 5].map(total => Math.round(total * 100));
      expect(new Set(receiptTotals).size).toStrictEqual(3);
      await page.close();
      return receiptTotals;
    });

    const OLD = await test.step('B: released store contains exactly the activity performed', async () => {
      const page = await context.newPage();
      const old = await dump(page);
      await page.close();
      expect(old.rxdbVersion).toStrictEqual(releasedRef.rxdb);
      expect(old.stored).toStrictEqual(expected.stored);
      expect(old.docs.pos_orders).toHaveLength(3);
      expect(old.docs.pos_orders.map(order => order.totalMinor).sort((a, b) => a - b))
        .toStrictEqual([...totals].sort((a, b) => a - b));
      for (const [index, total] of totals.entries()) {
        const order = old.docs.pos_orders.find(order => order.totalMinor === total)!;
        expect(order.syncStatus).toStrictEqual(index === 0 ? 'applied' : 'pending');
        expect(order.payments).toHaveLength(total === 500 ? 2 : 1);
      }
      expect(old.docs.register_sessions).toHaveLength(2);
      const closed = old.docs.register_sessions.filter(session => session.status === 'closed');
      const open = old.docs.register_sessions.filter(session => session.status === 'open');
      expect(closed).toHaveLength(1);
      expect(open).toHaveLength(1);
      expect(typeof closed[0].closure_id).toStrictEqual('string');
      expect(open[0].counted_float_minor).toStrictEqual(5000);
      expect(old.docs.cash_movements).toHaveLength(2);
      expect(old.docs.cash_movements.map(movement => movement.type).sort()).toStrictEqual(['paid_in', 'void']);
      const paidIn = old.docs.cash_movements.find(movement => movement.type === 'paid_in')!;
      const reversal = old.docs.cash_movements.find(movement => movement.type === 'void')!;
      expect(paidIn.amountMinor).toStrictEqual(500);
      expect(reversal.voids).toStrictEqual(paidIn.id);
      expect(old.docs.closures).toHaveLength(1);
      expect(old.docs.closures[0].number).toStrictEqual(1);
      expect(old.docs.closures[0].session_id).toStrictEqual(closed[0].id);
      expect(closed[0].closure_id).toStrictEqual(old.docs.closures[0].id);
      expect(old.register === null).toStrictEqual(false);
      expect(old.register!.stores[backendUrl].register_id).toStrictEqual('register-1');
      expect(old.register!.stores[backendUrl].register_name).toStrictEqual('Register 1');
      expect(old.docs.drafts).toHaveLength(1);
      expect([old.docs.drafts[0].customerName, old.docs.drafts[0].itemCount, old.docs.drafts[0].total])
        .toStrictEqual(['Ada Lovelace', 1, 250]);
      // Applied before the abort: the first open and the paid in's void. Queued after it: Closure #1 and the next open.
      const keys = (status: string) => old.docs.register_commands.filter(command => command.syncStatus === status).map(command => command.key);
      expect(keys('applied')).toContain(`session.open:${closed[0].id}`);
      expect(keys('applied')).toContain(`movement.void:${reversal.id}`);
      expect(keys('pending')).toContain(`closure.submit:${closed[0].closure_id}`);
      expect(keys('pending')).toContain(`session.open:${open[0].id}`);
      expect(keys('rejected')).toStrictEqual([]);
      // The store holds only what was applied: the first session, open, with the synced sale.
      expect(await storeState()).toStrictEqual([closed[0].id, 'open', 1, 0]);
      return old;
    });

    await server.stop();
    server = serve(current);
    await server.ready();
    await test.step('C: TallyUI 6.65.0 moves pos_orders to schema v40, register_sessions to v4, and whole documents equal released documents but for six null session fields', async () => {
      const page = await context.newPage();
      const NEW = await dump(page);
      await closeGated(page);
      expect(NEW.rxdbVersion).toStrictEqual(currentRef.rxdb);
      // TallyUI 3.13.0's identity migrations 9-11, 3.19.0's 12, 4.0.0's 13-19, 4.2.0's 20, 5.0.0's 21, 5.1.0's 22, 5.2.0's 23, 5.5.0's 24, 5.9.0's 25, 6.8.0's 26, 6.12.0's 27, 6.14.0's 28, 6.15.0's 29, 6.18.0's 30, 6.33.0's 31, 6.34.0's 32, 6.57.0's 33 and 34, 6.58.0's 35, 6.60.0's 36, 6.62.0's 37, 6.63.0's 38 and 39 and 6.65.0's 40 move pos_orders to v40; 4.0.0's
      // register_sessions migration 2 moves it to v2 and sets count_note to null on every row;
      // 6.52.0's migration 3 moves it to v3 and does the same for the opening count (counted, held, held orders) and closed_without;
      // 6.63.0's migration 4 moves it to v4 and does the same for opening_clock. Nothing else changes.
      // The app's printer_profiles collection (#472, Settings › Printing) is new to the current build, stored at v1 (TallyUI 6.58.0).
      // #559's pos_refunds is new since the released build, stored at v3 (TallyUI 6.0.0's addPosRefundCollection).
      // #852's request_metrics (device-local request counts for Health › Performance) is new since the released build, stored at v0.
      expect(NEW.stored).toStrictEqual([...OLD.stored.map(entry => entry.name === 'pos_orders' ? { ...entry, version: 40 }
        : entry.name === 'register_sessions' ? { ...entry, version: 4 } : entry), { name: 'pos_refunds', version: 3 }, { name: 'printer_profiles', version: 1 }, { name: 'request_metrics', version: 0 }]
        .sort((a, b) => a.name.localeCompare(b.name)));
      expect(OLD.docs.register_sessions.filter(session => 'count_note' in session)).toStrictEqual([]);
      expect(NEW.docs).toStrictEqual({ ...OLD.docs,
        register_sessions: OLD.docs.register_sessions.map(session => ({ ...session, count_note: null,
          opening_counted_minor: null, opening_held_minor: null, opening_held_order_ids: null, closed_without: null, opening_clock: null })) });
      expect(NEW.register).toStrictEqual(OLD.register);
    });

    await test.step('D: upgraded till syncs pending sales once, applies its queued register commands and resumes its parked customer sale', async () => {
      const page = await context.newPage();
      await signIn(page, 'Europe', false);
      await expect(page.getByTestId('open-register-card')).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Open register panel', exact: true })).toBeVisible();
      const pending = OLD.docs.pos_orders.filter(order => order.syncStatus === 'pending');
      await expect.poll(async () => {
        const orders = await ordersByClientId(token);
        return pending.map(order => orders.filter(sent => sent.metadata.tally_client_id === order.id).length);
      }).toStrictEqual([1, 1]);
      const split = OLD.docs.pos_orders.find(order => order.totalMinor === 500)!;
      const splitOrder = (await ordersByClientId(token)).find(order => order.metadata.tally_client_id === split.id)!;
      expect((splitOrder.metadata as { tally_payments: unknown[] }).tally_payments).toHaveLength(2);
      await page.getByTestId(/^open-sale-tab-.*-who$/).click();
      await expect(page.getByRole('button', { name: 'Customer: Ada Lovelace', exact: true })).toBeVisible();
      const resumed = await sellBySku(page, [], 'exact');
      expect(resumed).toStrictEqual(2.5);
      await page.reload();
      await expectSalesSynced(page);
      const settled = await ordersByClientId(token);
      expect(OLD.docs.pos_orders.map(order => settled.filter(sent => sent.metadata.tally_client_id === order.id).length))
        .toStrictEqual([1, 1, 1]);
      expect(settled.filter(sent => sent.customer_id === customerId
        && !OLD.docs.pos_orders.some(order => sent.metadata.tally_client_id === order.id))).toHaveLength(1);
      // The store keeps one open session per register (spec-42): Closure #1 was submitted, the first session closed,
      // and the live session is the one reopened offline, with the resumed sale.
      const open = OLD.docs.register_sessions.find(session => session.status === 'open')!;
      await expect.poll(storeState).toStrictEqual([open.id, 'open', 1, 1]);
      await closeGated(page);
    });
  } finally {
    await server?.stop();
  }
});
