import { expect, type Page } from '@playwright/test';
import { adminToken, backend, openArea, signIn, test } from './helpers';

const OUT = 'test-results/shots';

test('an empty sales channel on the Sale and in Products', async ({ page }) => {
  test.setTimeout(240_000);
  const headers = { Authorization: `Bearer ${await adminToken()}`, 'Content-Type': 'application/json' };
  const { products } = await (await fetch(`${backend}/admin/products?limit=200&fields=id,title,status,sales_channels.id`, { headers })).json();
  const byChannel = new Map<string, string[]>();
  for (const product of products) for (const channel of product.sales_channels ?? []) byChannel.set(channel.id, [...byChannel.get(channel.id) ?? [], product.id]);
  console.log('PROBE products', products.length, 'channels', JSON.stringify([...byChannel].map(([id, ids]) => [id, ids.length])));
  for (const [id, remove] of byChannel) {
    const response = await fetch(`${backend}/admin/sales-channels/${id}/products`, { method: 'POST', headers, body: JSON.stringify({ remove }) });
    console.log('PROBE emptied', response.status);
  }
  const shot = async (name: string, target: Page = page) => target.screenshot({ path: `${OUT}/${name}.png` });
  await page.setViewportSize({ width: 1280, height: 800 });
  // The helper ends by waiting for the seed's five products; this store shows none.
  await signIn(page).catch((error) => console.log('PROBE sign-in', String(error).slice(0, 120)));
  const empty = page.getByTestId('catalogue-empty');
  await expect(empty).toBeVisible({ timeout: 60_000 });
  await expect(empty).toContainText('No products in this sales channel', { timeout: 60_000 }).catch((error) => console.log('PROBE sale', String(error).slice(0, 300)));
  console.log('PROBE sale text', await empty.innerText(), '|', await page.getByTestId('catalogue-status-row').innerText());
  await shot('sale-1280');
  await openArea(page, 'Products');
  await expect(page.getByTestId('products-empty')).toBeVisible({ timeout: 30_000 });
  console.log('PROBE products text', await page.getByTestId('products-empty').innerText());
  await shot('products-1280');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(800);
  await shot('products-390');
  await openArea(page, 'POS');
  await expect(empty).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(800);
  console.log('PROBE phone', await empty.innerText(), '|', await page.getByTestId('catalogue-status-row').innerText());
  await shot('sale-390');
});
