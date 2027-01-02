import { expect } from '@playwright/test';
import { adminToken, backend, inventoryLevel, openArea, signIn, test } from './helpers';
import { mkdirSync } from 'node:fs';
const OUT = 'test-results/shots';
mkdirSync(OUT, { recursive: true });

test('a kit and a pack known before sign-in', async ({ page }) => {
  test.setTimeout(240_000);
  const token = await adminToken();
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const post = async (path: string, body: unknown) => {
    const r = await fetch(`${backend}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
    console.log('PROBE', path.slice(0, 40), r.status, r.ok ? '' : (await r.clone().text()).slice(0, 200));
    return r.json();
  };
  const variant = async (sku: string) => (await (await fetch(`${backend}/admin/product-variants?sku[]=${sku}&fields=id,sku,product_id`, { headers })).json()).variants[0];
  const one = await inventoryLevel(token, 'E2E-4B');
  const other = await inventoryLevel(token, 'E2E-3');
  const b = await variant('E2E-4B');
  console.log('PROBE stocked', one.stockedQuantity, 'other', other.stockedQuantity);
  const pack = await variant('E2E-4'), packItem = await inventoryLevel(token, 'E2E-4');
  await post(`/admin/products/${b.product_id}/variants/${b.id}/inventory-items`, { inventory_item_id: other.inventoryItemId, required_quantity: 1 });
  await post(`/admin/products/${pack.product_id}/variants/${pack.id}/inventory-items/${packItem.inventoryItemId}`, { required_quantity: 6 });
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page);
  await openArea(page, 'Products');
  await page.getByTestId('products-search').fill('E2E-4');
  await page.waitForTimeout(2000);
  for (const [name, id] of [['kit', b.id], ['pack', pack.id]]) {
    const text = page.getByTestId(`product-stock-${id}`);
    console.log('PROBE', name, 'boxes', await page.getByTestId(`product-edit-stockOnHand-${id}`).count(), 'text', await text.textContent({ timeout: 3000 }).catch(() => 'none'));
    await text.hover({ timeout: 3000 }).catch(() => {});
    await page.waitForTimeout(900);
    await page.screenshot({ path: `${OUT}/${name}.png` });
  }
});
