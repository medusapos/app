import { expect } from '@playwright/test';
import { adminToken, createStoreOnlyOrder, inventoryLevel, openArea, setInventoryLevel, signIn, test } from './helpers';

// Sells only E2E-3, which no other spec counts on, and gives its stock back after.
let token: string;
let level: Awaited<ReturnType<typeof inventoryLevel>>;
test.beforeEach(async () => { token = await adminToken(); level = await inventoryLevel(token, 'E2E-3'); });
test.afterEach(() => setInventoryLevel(token, level.inventoryItemId, level.locationId, level.stockedQuantity));

test('Orders is where it was after a visit to another area, past its first page', async ({ page }) => {
  for (let i = 0; i < 9; i += 1) await createStoreOnlyOrder(token, 'E2E-3', `place-${crypto.randomUUID()}@example.com`);
  // The till asks for 25 orders a page; three a page here, so nine orders make three pages.
  const offsets: number[] = [];
  await page.route('**/admin/orders?**', async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get('limit') !== '25') return route.continue();
    offsets.push(Number(url.searchParams.get('offset')) / 25 * 3);
    url.searchParams.set('limit', '3');
    url.searchParams.set('offset', String(offsets.at(-1)));
    return route.continue({ url: url.toString() });
  });
  await signIn(page);
  await page.setViewportSize({ width: 1280, height: 360 });
  await openArea(page, 'Orders');
  const count = page.getByTestId('orders-count');
  const scroll = page.getByTestId('orders-scroll');
  await expect(count).toHaveText(/^Showing 3 of /);
  await scroll.hover();
  await page.mouse.wheel(0, 2000);
  await expect(count).toHaveText(/^Showing 6 of /);

  // The fifth order, on the second page, at the bottom edge: well below the first page, and not the end of the list.
  const fifth = await page.locator('[data-order-row]').nth(4).getAttribute('data-order-row');
  const row = page.locator(`[data-order-row="${fifth}"]`);
  const y = async () => (await row.boundingBox())?.y ?? Infinity;
  const [rowBox, list] = [(await row.boundingBox())!, (await scroll.boundingBox())!];
  await scroll.evaluate((node, by) => { node.scrollTop += by; }, rowBox.y + rowBox.height - list.y - list.height);
  await page.waitForTimeout(300); // The scroll's last report comes 100 ms after it.
  const before = await y();
  await expect(count).toHaveText(/^Showing 6 of /);
  offsets.length = 0;
  await openArea(page, 'Reports');
  await expect(scroll).toBeHidden();
  await openArea(page, 'Orders');
  await expect(count).toHaveText(/^Showing 6 of /);
  await expect.poll(async () => Math.abs(await y() - before)).toBeLessThanOrEqual(2);
  expect(offsets.filter((offset) => offset > 0)).toEqual([3]); // The second page once, and no third.
});
