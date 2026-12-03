import { expect } from '@playwright/test';
import { adminToken, backend, cartLine, signIn, test, variantIdBySku } from './helpers';

test('sale price display and dragged cart columns return to defaults on restore', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const token = await adminToken();
  const variantId = await variantIdBySku(token, 'E2E-3');
  const created = await fetch(`${backend}/admin/price-lists`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'E2E sale', description: 'E2E sale', type: 'sale', status: 'active',
      prices: [{ variant_id: variantId, currency_code: 'eur', amount: 3 }] }),
  });
  expect(created.ok, await created.clone().text()).toBeTruthy();
  const priceListId: string = (await created.json()).price_list.id;
  try {
    await signIn(page);
    await page.getByTestId('product-tile-E2E product 3').click();
    const regular = cartLine(page, 'E2E product 3').getByLabel('Regular price €4.25');
    const heads = page.getByRole('columnheader');
    const defaults = ['Qty', 'Item', 'Price', 'Total'];
    await expect(regular).toBeVisible();
    await expect(regular).toHaveCSS('text-decoration-line', 'line-through');
    await expect(heads).toHaveText(defaults);
    const settings = page.getByTestId('cart-settings-button');
    const close = page.getByTestId('cart-settings-close');
    await settings.click();
    await page.getByTestId('cart-settings-column-price-onSale').click();
    await page.getByTestId('cart-settings-column-regularPrice').click();
    await close.click();
    await expect(regular).toHaveCount(0);
    await expect(heads).toHaveText(['Qty', 'Item', 'Price', 'Regular Price', 'Total']);
    await settings.click();
    const total = page.getByTestId('cart-settings-drag-total');
    await total.scrollIntoViewIfNeeded();
    const from = await total.boundingBox();
    const to = await page.getByTestId('cart-settings-drag-quantity').boundingBox();
    if (!from || !to) throw new Error('drag handles not laid out');
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 4, { steps: 10 });
    await page.mouse.up();
    await close.click();
    await expect(heads.first()).toHaveText('Total');
    await settings.click();
    await page.getByTestId('cart-settings-restore').click();
    await close.click();
    await expect(heads).toHaveText(defaults);
    await expect(regular).toBeVisible();
  } finally {
    const removed = await fetch(`${backend}/admin/price-lists/${priceListId}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
    expect(removed.ok, await removed.clone().text()).toBeTruthy();
  }
});
