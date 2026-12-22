import { expect } from '@playwright/test';
import { adminToken, createStoreOnlyOrder, openArea, signIn, test } from './helpers';

test('dragging Date Created above Status reorders Orders until Restore Default Settings', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await createStoreOnlyOrder(await adminToken(), 'E2E-3', `drag-${crypto.randomUUID()}@example.com`);
  await signIn(page);
  await openArea(page, 'Orders');
  const first = page.getByTestId('orders-table').getByRole('columnheader').first();
  await expect(first).toHaveText('Status');
  const settings = page.getByTestId('orders-settings-button');
  await settings.click();
  const date = page.getByTestId('orders-settings-drag-date');
  await expect(date).toHaveCSS('touch-action', 'none');
  await date.scrollIntoViewIfNeeded();
  const from = await date.boundingBox();
  const to = await page.getByTestId('orders-settings-drag-status').boundingBox();
  if (!from || !to) throw new Error('drag handles not laid out');
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 4, { steps: 10 });
  await page.mouse.up();
  const grips = page.getByTestId(/^orders-settings-drag-/);
  await expect.poll(() => grips.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-testid')?.replace('orders-settings-drag-', ''))))
    .toEqual(['date', 'status', 'number', 'customer', 'billing', 'shipping', 'note', 'dateModified', 'datePaid', 'createdVia', 'cashier', 'register', 'payment', 'total', 'receipt', 'actions']);
  const close = page.getByTestId('orders-settings-close');
  await close.click();
  await expect(first).toHaveText('Date Created');
  await expect(first.getByTestId('orders-sort-date-desc')).toBeVisible();
  await page.reload();
  await expect(first).toHaveText('Date Created');
  await expect(first.getByTestId('orders-sort-date-desc')).toBeVisible();
  await settings.click();
  await page.getByTestId('orders-settings-restore').click();
  await close.click();
  await expect(first).toHaveText('Status');
});
