import { expect, type Page } from '@playwright/test';
import { addE2E1, openArea, signIn, storeRegister, test } from './helpers';

// Wipe tests assert the exact stored keys, so the suite's Scale seed must not reappear after the wipe reloads the app.
test.use({ freshScale: true });

// Settings › General › Clear All Local Data (WCPOS v2's): the reload wipes the OPFS pool, the legacy Dexie
// databases and every medusapos. key before anything opens, and lands on sign-in.
test.use({ viewport: { width: 360, height: 740 } });

const takeOver = 'The till is open. Its session stays open on your server: after the reset, open this register again and choose Take over.';

const local = (page: Page) => page.evaluate(async () => {
  const root = await navigator.storage.getDirectory();
  return {
    pool: await root.getDirectoryHandle('.tallyui').then(() => true, () => false),
    keys: Object.keys(localStorage).filter((k) => k.startsWith('medusapos.')),
    legacy: (await indexedDB.databases()).map((db) => db.name).filter((name) => name?.startsWith('rxdb-dexie-medusapos_')),
  };
});

test('Clear all local data wipes the device and returns to sign-in', async ({ page }) => {
  await signIn(page);
  const before = await local(page);
  expect(before.pool).toBe(true);
  expect(before.keys).not.toEqual([]);
  const oldId = await page.evaluate(() => localStorage.getItem('medusapos.register_id'));

  await openArea(page, 'Settings');
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
  // A phone lists Settings' sections; General opens on its own page.
  await page.getByTestId('settings-list-store').click();
  await expect(page.getByRole('heading', { name: 'General', exact: true })).toBeVisible();
  await page.getByTestId('clear-local-data').scrollIntoViewIfNeeded();
  await page.getByTestId('clear-local-data').click();
  await expect(page.getByTestId('clear-local-data-warning')).toHaveText('Nothing is waiting to be sent, so your server already has your sales.');
  // signIn left the till open, so the dialog names it and asks for the typed word.
  await expect(page.getByTestId('clear-local-data-warning-1')).toHaveText(takeOver);
  await expect(page.getByTestId('clear-local-data-confirm')).toBeDisabled();
  await page.getByTestId('clear-local-data-word').fill('CLEAR');
  await expect(page.getByTestId('clear-local-data-confirm')).toBeEnabled();
  await page.getByTestId('clear-local-data-confirm').click();

  await expect(page.getByLabel('Email', { exact: true })).toBeVisible();
  // The OutboxProvider issues a new device id on startup, so the wiped till starts as a new device.
  expect(await local(page)).toEqual({ pool: false, keys: ['medusapos.register_id'], legacy: [] });
  const newId = await page.evaluate(() => localStorage.getItem('medusapos.register_id'));
  expect(oldId).not.toBeNull();
  expect(newId).not.toBe(oldId);

  await signIn(page);
});

test('after a wipe the open server session is taken over, not lost', async ({ page }) => {
  await signIn(page);
  await openArea(page, 'Settings');
  await page.getByTestId('settings-list-store').click();
  await expect(page.getByRole('heading', { name: 'General', exact: true })).toBeVisible();
  await page.getByTestId('clear-local-data').scrollIntoViewIfNeeded();
  await page.getByTestId('clear-local-data').click();
  await page.getByTestId('clear-local-data-word').fill('CLEAR');
  await page.getByTestId('clear-local-data-confirm').click();
  await expect(page.getByLabel('Email', { exact: true })).toBeVisible();

  const wiped = (await storeRegister()).session?.id;
  // Not openRegister: it would close the server session first. The new device id's open is refused.
  await signIn(page, 'Europe', false);
  await page.getByTestId('header-register-state').click();
  await page.getByTestId('register-picker-row-register-1').click();
  await page.getByTestId('open-register-amount').fill('100.00');
  await page.getByTestId('open-register-button').click();
  const card = page.getByTestId('register-conflict-card');
  await expect(card).toBeVisible();
  await card.getByTestId('register-conflict-take-over').click();
  await expect(page.getByTestId('header-register-state')).toHaveCount(0);
  await expect(card).toHaveCount(0);
  // The store holds the new session before the test ends; later, it would open register 1 under the next test (#1767).
  await expect.poll(async () => {
    const { session } = await storeRegister();
    return session?.status === 'open' && session.id !== wiped;
  }).toBe(true);
});

test.describe('with a parked sale', () => {
  // parked-sales.spec.ts's park steps, at its wide layout.
  test.use({ viewport: { width: 1280, height: 800 } });

  test('the dialog names the parked sale and will not clear it on the typed word alone', async ({ page }) => {
    await signIn(page);
    await addE2E1(page);
    await page.getByTestId('new-sale-tab').click();
    await expect(page.getByTestId(/^open-sale-tab-.*-who$/)).toBeVisible();
    await expect(page.getByTestId('cart-empty')).toBeVisible();

    await openArea(page, 'Settings');
    await page.getByTestId('clear-local-data').scrollIntoViewIfNeeded();
    await page.getByTestId('clear-local-data').click();
    await expect(page.getByTestId('clear-local-data-warning'))
      .toHaveText('1 parked sale on this device has never reached your server and will be permanently lost.');
    await expect(page.getByTestId('clear-local-data-warning-1')).toHaveText('Parked sales are kept only on this device.');
    await expect(page.getByTestId('clear-local-data-confirm')).toBeDisabled();
    // This store's plugin decides which: contract 1 asks for a plugin update; with #495's contract 2 a manager
    // approves. Either way the typed word alone never enables Clear (#280).
    await expect(page.getByTestId('clear-local-data-refused').or(page.getByTestId('clear-local-data-approve'))).toBeVisible();
    await expect(page.getByTestId('clear-local-data-confirm')).toBeDisabled();
  });
});
