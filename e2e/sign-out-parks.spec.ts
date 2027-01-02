import { expect, type Page, type TestInfo } from '@playwright/test';
import { addE2E1, adminToken, captureCommands, credentials, expectSalesSynced, ordersByClientId, sellBySku, signIn, submitSignIn, test } from './helpers';

type Sale = { clientOrderId: string; totalMinor: number };
const second = { email: 'cashier@demo.medusapos.com', password: 'demo1234' };
const saleTabs = (page: Page) => page.getByTestId(/^open-sale-tab-.*-who$/);
const shot = (page: Page, testInfo: TestInfo, name: string) => page.screenshot({ path: testInfo.outputPath(`${name}.png`) });
async function signInAs(page: Page, as: typeof second) {
  await submitSignIn(page, as);
  await expect(page.getByText(/Up to date · 5 products/)).toBeVisible();
}

test('signing out with lines in the cart keeps the sale for its cashier; the next cashier starts empty', async ({ page }, testInfo) => {
  const commands = captureCommands<Sale>(page);
  await signIn(page);
  await addE2E1(page);
  await addE2E1(page);
  await expect(page.getByTestId('cart-checkout')).toContainText('5.00');
  await page.getByTestId('user-menu').click();
  await page.getByTestId('cashier-sheet-sign-out').click();
  // The sale on screen counts as an open cart in the question.
  await expect(page.getByTestId('switch-confirm-warnings')).toContainText('1 parked sale');
  await shot(page, testInfo, 'a-question');
  await page.getByTestId('switch-confirm-confirm').click();
  await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();

  await signInAs(page, second);
  await expect(page.getByTestId('cart-empty')).toBeVisible();
  await expect(saleTabs(page)).toHaveCount(0);
  await shot(page, testInfo, 'b-next-cashier');
  await page.getByTestId('user-menu').click();
  await expect(page.getByTestId(`cashier-sheet-open-carts-${credentials.email}`)).toHaveText('1 open cart');
  await shot(page, testInfo, 'c-open-cart-of-the-first');
  await page.getByTestId('cashier-sheet-close').click();
  expect(await sellBySku(page, ['E2E-1'], 'exact')).toBe(2.5);
  await expectSalesSynced(page);

  // A hand-over back: nothing is on screen, so nothing of this cashier's is named.
  await page.getByTestId('user-menu').click();
  await page.getByTestId('cashier-sheet-another-account').click();
  await expect(page.getByTestId('switch-confirm')).not.toContainText('parked sale');
  await page.getByTestId('switch-confirm-confirm').click();
  await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
  await signInAs(page, credentials);
  await expect(saleTabs(page)).toHaveCount(1);
  await shot(page, testInfo, 'd-first-cashier-again');
  await saleTabs(page).click();
  await expect(page.getByTestId('cart-checkout')).toContainText('5.00');
  expect(await sellBySku(page, [], 'exact')).toBe(5);
  await expectSalesSynced(page);
  expect(commands.map(({ payload }) => payload.totalMinor)).toEqual([250, 500]);
  const orders = await ordersByClientId(await adminToken());
  for (const { payload } of commands) expect(orders.filter(order => order.metadata.tally_client_id === payload.clientOrderId)).toHaveLength(1);
});
