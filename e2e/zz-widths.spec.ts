import { expect } from '@playwright/test';
import { adminToken, backend, inventoryLevel, openArea, setInventoryLevel, signIn, test } from './helpers';

const OUT = 'test-results/shots';

test('Products, Theme and the Settings menu on a tablet', async ({ page }) => {
  test.setTimeout(240_000);
  const token = await adminToken();
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const level = await inventoryLevel(token, 'E2E-1');
  const { products } = await (await fetch(`${backend}/admin/products?limit=50&fields=id,title,variants.id,variants.sku,variants.prices.*`, { headers })).json();
  const product = products.find((item: { variants: { sku: string }[] }) => item.variants.some((variant) => variant.sku === 'E2E-1'));
  const variant = product.variants.find((item: { sku: string }) => item.sku === 'E2E-1');
  const priced = await fetch(`${backend}/admin/products/${product.id}/variants/${variant.id}`, { method: 'POST', headers,
    body: JSON.stringify({ prices: variant.prices.map((price: { id: string; currency_code: string }) => ({ id: price.id, currency_code: price.currency_code, amount: 129.99 })) }) });
  console.log('PROBE priced', priced.status);
  await setInventoryLevel(token, level.inventoryItemId, level.locationId, 1234);
  await page.setViewportSize({ width: 1280, height: 1024 });
  await signIn(page);
  const sizes: [number, number][] = [[768, 1024], [820, 1180], [1024, 768]];
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(600);
    await openArea(page, 'Products');
    await page.waitForTimeout(3000);
    const cut = await page.evaluate(() => Array.from(document.querySelectorAll('input, [role="row"] *, [data-testid^="product"]'))
      .filter((node) => node.children.length === 0 && node.clientWidth > 0 && node.scrollWidth > node.clientWidth + 1)
      .map((node) => `${(node as HTMLInputElement).value ?? node.textContent} ${node.scrollWidth}>${node.clientWidth}`));
    console.log('PROBE cut', width, JSON.stringify(cut).slice(0, 900));
    await page.screenshot({ path: `${OUT}/products-${width}.png` });
    await openArea(page, 'Settings');
    await page.getByTestId('settings-nav-theme').click();
    await page.waitForTimeout(600);
    await page.screenshot({ path: `${OUT}/theme-${width}.png` });
    const box = async (id: string) => page.getByTestId(id).first().boundingBox();
    console.log('PROBE menu', width, JSON.stringify([await box('settings-nav-customer-display'), await box('settings-nav-customer-display-detail')]));
  }
  expect(priced.ok).toBe(true);
});
