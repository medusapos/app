import { expect, type Page } from '@playwright/test';
import { adminToken, backend, cartTab, inventoryLevel, openArea, setInventoryLevel, signIn, test, variantIdBySku, wedgeScan } from './helpers';

// The Sale stays mounted beneath the area with its own pill bar, so the area's pills are read inside the area.
const area = (page: Page) => page.getByRole('main', { name: 'Products' });

// v2 starts with SKU off; these tests find rows by their SKU text.
async function showSkuColumn(page: Page) {
  await page.addInitScript((key) => {
    if (localStorage.getItem(key) === null) localStorage.setItem(key, JSON.stringify({ sku: true }));
  }, `medusapos.products-area-columns.${backend.replace(/\/+$/, '')}`);
}

test('the Products area lists the catalogue read-only and finds a variant by SKU', async ({ page }) => {
  await showSkuColumn(page);
  await signIn(page);
  await openArea(page, 'Products');
  await expect(page).toHaveURL(/\/products$/);
  await expect(page.getByTestId('products-admin-note')).toBeVisible();
  await expect(page.locator('[data-testid^="product-row-"]', { hasText: 'E2E product 1' }).filter({ hasText: 'E2E-1' }).first())
    .toBeVisible();
  await page.getByTestId('products-search').fill('E2E-4B');
  const rows = page.locator('[data-testid^="product-row-"]');
  await expect(rows).toHaveCount(2);
  await expect(rows.filter({ hasText: 'E2E-4B' })).toHaveCount(1);
  await expect(rows.filter({ hasText: 'E2E product 4' })).toHaveCount(1);
  await expect(page.getByTestId('products-count')).toHaveText(/^Showing 1 of \d+$/);
});

// v2's Expanded rows: a product with several variants is one row, closed; its "2 variations" toggle shows them under it.
test('the Products area shows E2E product 4 as one row whose variations toggle opens and closes its Default and B sub-rows', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const token = await adminToken();
  const defaultId = await variantIdBySku(token, 'E2E-4');
  const bId = await variantIdBySku(token, 'E2E-4B');
  await showSkuColumn(page);
  await signIn(page);
  await openArea(page, 'Products');
  const rows = page.locator('[data-testid^="product-row-"]');
  const product = rows.filter({ hasText: 'E2E product 4' });
  await expect(product).toHaveCount(1);
  await expect(product).toContainText('2 variations');
  await expect(rows.filter({ hasText: 'E2E-4B' })).toHaveCount(0);
  const toggle = page.getByRole('button', { name: '2 variations, E2E product 4', exact: true });
  // A new device is on v2's Open in place: the toggle fills the table with the product's variants under a Products back link.
  await toggle.click();
  await expect(page.getByTestId('products-place-name')).toHaveText('E2E product 4');
  await expect(page.getByTestId(`product-row-${defaultId}`)).toContainText('Default');
  await expect(page.getByTestId(`product-row-${bId}`)).toContainText('B');
  await expect(rows).toHaveCount(2);
  await expect(page.getByTestId('products-count')).toHaveText(/^Showing 2 of 2$/);
  await page.getByTestId('products-place-back').click();
  await expect(page.getByTestId('products-place')).toHaveCount(0);
  await expect(product).toHaveCount(1);
  await expect(rows.filter({ hasText: 'E2E-4B' })).toHaveCount(0);
  // v2's Expanded rows, chosen in the settings sheet.
  await page.getByTestId('products-settings-button').click();
  await page.getByTestId('products-settings-variations-popover').click();
  await expect(page.getByTestId('products-settings-variations-popover')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('products-settings-close').click();
  await expect(page.getByTestId('products-settings-sheet')).not.toBeVisible();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByTestId(`product-row-${defaultId}`)).toContainText('Default');
  await expect(page.getByTestId(`product-row-${bId}`)).toContainText('B');
  await expect(page.getByTestId(`product-row-${bId}`)).toContainText('E2E-4B');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByTestId(`product-row-${defaultId}`)).toHaveCount(0);
  await expect(page.getByTestId(`product-row-${bId}`)).toHaveCount(0);
});

test('the Products area narrows E2E product 4 in place by its Variant option chip, and the cross takes it off', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const bId = await variantIdBySku(await adminToken(), 'E2E-4B');
  await signIn(page);
  await openArea(page, 'Products');
  await page.getByRole('button', { name: '2 variations, E2E product 4', exact: true }).click();
  const slot = page.getByTestId('products-place-options');
  const chip = slot.getByRole('button', { name: 'Variant', exact: true });
  await expect(chip).toHaveText('Variant');
  await chip.click();
  await page.getByTestId(/^products-option-.*-value-B$/).click();
  const rows = page.locator('[data-testid^="product-row-"]');
  await expect(rows).toHaveCount(1);
  await expect(page.getByTestId(`product-row-${bId}`)).toBeVisible();
  await expect(page.getByTestId('products-count')).toHaveText('Showing 1 of 2');
  await expect(slot.getByRole('button', { name: 'Variant: B', exact: true })).toHaveText('Variant: B');
  await slot.getByRole('button', { name: 'Remove Variant' }).click();
  await expect(rows).toHaveCount(2);
  await expect(chip).toHaveText('Variant');
});

test('the Products area narrows by the Category pill and shows each row\'s stock status and category', async ({ page }) => {
  await showSkuColumn(page);
  await signIn(page);
  await openArea(page, 'Products');
  const category = area(page).getByTestId('products-categories');
  const option = (name: string) => page.getByTestId('products-categories-menu').getByText(name, { exact: true });
  await expect(category).toHaveText('Category');
  const rows = page.locator('[data-testid^="product-row-"]');
  const first = rows.filter({ hasText: 'E2E product 1' }).filter({ hasText: 'E2E-1' }).first();
  await expect(first).toContainText('Drinks');
  await expect(first.locator('[data-testid^="product-stock-status-"]')).toHaveText('In stock');
  await category.click();
  for (const name of ['Drinks', 'Food']) await expect(option(name)).toBeVisible();
  await option('Food').click();
  await page.keyboard.press('Escape');
  await expect(category).toHaveText('Food');
  await expect(rows.filter({ hasText: 'E2E product 1' })).toHaveCount(0);
  await expect(rows.first()).toBeVisible();
  for (const row of await rows.all()) await expect(row).toContainText('E2E product 3');
  await area(page).getByTestId('products-categories-remove').click();
  await expect(category).toHaveText('Category');
  await expect(first).toBeVisible();
});

test('the Products area loads the catalogue itself when opened without the Sale', async ({ page }) => {
  await showSkuColumn(page);
  await signIn(page, 'Europe', false);
  // A fresh page load with the saved session: no Sale is mounted beneath the areas.
  await page.goto('/orders');
  await openArea(page, 'Products');
  await expect(page).toHaveURL(/\/products$/);
  await expect(page.locator('[data-testid^="product-row-"]', { hasText: 'E2E product 1' }).filter({ hasText: 'E2E-1' }).first())
    .toBeVisible();
  await expect(page.getByTestId('products-loading')).toHaveCount(0);
  await expect(page.getByTestId('products-error')).toHaveCount(0);
  await expect(page.getByText(/Up to date · /)).toHaveCount(0);
});

test('the Products area clears its category on page load and narrows by category and In stock together', async ({ page }) => {
  await signIn(page);
  await openArea(page, 'Products');
  const category = area(page).getByTestId('products-categories');
  const rows = page.locator('[data-testid^="product-row-"]');
  await category.click();
  await page.getByTestId('products-categories-menu').getByText('Food', { exact: true }).click();
  await expect(category).toHaveText('Food');
  await page.goto('/orders');
  await openArea(page, 'Products');
  await expect(category).toHaveText('Category');
  await expect(rows).toHaveCount(5);
  await category.click();
  await page.getByTestId('products-categories-menu').getByText('Food', { exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(category).toHaveText('Food');
  await expect(rows.filter({ hasText: 'E2E product 3' }).first()).toBeVisible();
  await expect(rows.filter({ hasText: 'E2E product 1' })).toHaveCount(0);
  const inStock = area(page).getByTestId('filter-chip-group-stock');
  await expect(inStock).toBeVisible();
  await expect(inStock).toHaveText('In Stock');
  await expect(area(page).getByTestId('filter-chip-group-stock-remove')).toHaveCount(0);
  await inStock.click();
  await page.getByTestId('filter-chip-group-stock-in_stock').click();
  await expect(inStock).toHaveText('In Stock');
  await expect(area(page).getByTestId('filter-chip-group-stock-remove')).toBeVisible();
  await expect(rows.filter({ hasText: 'E2E product 3' }).first()).toBeVisible();
  await area(page).getByTestId('products-categories-remove').click();
  await expect(category).toHaveText('Category');
});

test('the Products area narrows by the Tags chip and clears the tag on page load or with its cross', async ({ page }) => {
  await signIn(page);
  await openArea(page, 'Products');
  const rows = page.locator('[data-testid^="product-row-"]');
  const tags = page.getByTestId('products-tags');
  await expect(tags).toHaveText('Tags');
  await tags.click();
  const menu = page.getByTestId('products-tags-menu');
  for (const name of ['Organic', 'Seasonal']) await expect(menu.getByRole('radio', { name, exact: true })).toBeVisible();
  await menu.getByRole('radio', { name: 'Organic', exact: true }).click();
  await expect(menu).toHaveCount(0);
  await expect(tags).toHaveText('Organic');
  await expect(rows).toHaveCount(2);
  await expect(rows.filter({ hasText: 'E2E product 1' })).toHaveCount(1);
  await expect(rows.filter({ hasText: 'E2E product 3' })).toHaveCount(1);
  await expect(page.getByTestId('products-count')).toHaveText(/^Showing 2 of \d+$/);
  await page.goto('/orders');
  await openArea(page, 'Products');
  await expect(tags).toHaveText('Tags');
  await expect(rows).toHaveCount(5);
  await tags.click();
  await menu.getByRole('radio', { name: 'Organic', exact: true }).click();
  await expect(tags).toHaveText('Organic');
  await expect(rows).toHaveCount(2);
  await page.getByTestId('products-tags-remove').click();
  await expect(tags).toHaveText('Tags');
  await expect(rows.filter({ hasText: 'E2E product 2' }).first()).toBeVisible();
  await tags.click();
  await menu.getByTestId('products-tags-search').focus();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(tags).toHaveText('Organic');
});

test('on a phone the Tags list is a bottom sheet that takes typing at once, and a pick closes it', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page);
  await openArea(page, 'Products');
  const tags = page.getByTestId('products-tags');
  await tags.click();
  const menu = page.getByTestId('products-tags-menu');
  await expect(menu.getByRole('radio')).toHaveCount(2);
  await expect(menu.getByTestId('products-tags-search')).toBeFocused();
  // The sheet slides in: as wide as the window and on its bottom edge once it rests.
  await expect.poll(async () => {
    const box = (await menu.boundingBox())!;
    return [box.x, box.width, Math.round(box.y + box.height)];
  }).toEqual([0, 390, 844]);
  await page.keyboard.type('org');
  await expect(menu.getByRole('radio')).toHaveCount(1);
  await menu.getByRole('radio', { name: 'Organic', exact: true }).click();
  await expect(menu).toHaveCount(0);
  await expect(tags).toHaveText('Organic');
});

// The seed puts E2E product 2 alone in the Featured collection; its title comes from the store API.
test('the Products area narrows by the Collections chip, and its cross takes it off', async ({ page }) => {
  await signIn(page);
  await openArea(page, 'Products');
  const rows = page.locator('[data-testid^="product-row-"]');
  const collections = page.getByTestId('products-collections');
  await expect(collections).toHaveText('Collections');
  await collections.click();
  const menu = page.getByTestId('products-collections-menu');
  await expect(menu.getByRole('radio', { name: 'Featured', exact: true })).toBeVisible();
  await menu.getByRole('radio', { name: 'Featured', exact: true }).click();
  await expect(menu).toHaveCount(0);
  await expect(collections).toHaveText('Featured');
  await expect(rows).toHaveCount(1);
  await expect(rows.filter({ hasText: 'E2E product 2' })).toHaveCount(1);
  await expect(page.getByTestId('products-count')).toHaveText(/^Showing 1 of \d+$/);
  await page.getByTestId('products-collections-remove').click();
  await expect(collections).toHaveText('Collections');
  await expect(rows.filter({ hasText: 'E2E product 1' }).first()).toBeVisible();
});

test('the Products area\'s Tags and Collections pills open from a tap on the pill\'s edge, and the cross keeps its own target', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page);
  await openArea(page, 'Products');
  for (const [id, label, value] of [
    ['products-tags', 'Tags', 'Organic'],
    ['products-collections', 'Collections', 'Featured'],
  ]) {
    const trigger = page.getByTestId(id);
    const menu = page.getByTestId(`${id}-menu`);
    await expect(trigger).toHaveText(label);
    const box = await trigger.boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(44);
    await page.mouse.click(box!.x + 4, box!.y + 4);
    await expect(menu).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await trigger.click();
    await menu.getByRole('radio', { name: value, exact: true }).click();
    await expect(trigger).toHaveText(value);
    await page.getByTestId(`${id}-remove`).click();
    await expect(trigger).toHaveText(label);
    await expect(menu).toHaveCount(0);
  }
});

test('on a phone the Products area lists two-line rows, not the table, and finds a variant by SKU', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await signIn(page);
  await openArea(page, 'Products');
  await expect(page.getByTestId('products-list')).toBeVisible();
  await expect(page.getByTestId('products-table')).toHaveCount(0);
  await expect(page.getByTestId('products-footer')).toBeVisible();
  const rows = page.locator('[data-testid^="product-list-row-"]');
  const first = rows.filter({ hasText: 'E2E product 1' }).filter({ hasText: 'E2E-1' }).first();
  await expect(first).toBeVisible();
  await expect(first.locator('[data-testid^="product-stock-status-"]')).toContainText('In stock');
  const image = page.getByTestId('products-settings-column-image');
  const sheet = page.getByTestId('products-settings-sheet');
  const list = page.getByTestId('products-list');
  await page.getByTestId('products-settings-button').click();
  await expect(sheet).toBeVisible();
  await expect(image).toBeVisible();
  await expect(image).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('products-settings-drag-name')).toHaveCount(0);
  await image.click();
  await expect(image).toHaveAttribute('aria-checked', 'false');
  await page.getByTestId('products-settings-close').click();
  await expect(sheet).toBeHidden();
  await expect(list.locator('[data-testid^="product-image-"]')).toHaveCount(0);
  await page.getByTestId('products-settings-button').click();
  await page.getByTestId('products-settings-restore').click();
  await page.getByTestId('products-settings-close').click();
  await expect(list.locator('[data-testid^="product-image"]').first()).toBeVisible();
  await page.getByTestId('products-search').fill('E2E-4B');
  await expect(rows).toHaveCount(2);
  await expect(rows.filter({ hasText: 'E2E-4B' })).toHaveCount(1);
  await expect(rows.filter({ hasText: 'E2E product 4' })).toHaveCount(1);
});

test('the Products area\'s settings sheet shows a column, keeps it across a page load, and restores the defaults', async ({ page }) => {
  await signIn(page);
  await openArea(page, 'Products');
  const table = page.getByTestId('products-table');
  // A head's text, past the sort arrow the sorted column carries ("Product ▲").
  const head = (name: string) => table.getByRole('columnheader').filter({ hasText: new RegExp(`^${name}( [▲▼])?$`) });
  await expect(head('SKU')).toHaveCount(0);
  await page.getByTestId('products-settings-button').click();
  await expect(page.getByRole('dialog').getByText('Product Settings', { exact: true })).toBeVisible();
  await page.getByTestId('products-settings-column-sku').click();
  await expect(page.getByTestId('products-settings-column-sku')).toHaveAttribute('aria-checked', 'true');
  await page.getByTestId('products-settings-close').click();
  await expect(page.getByTestId('products-settings-sheet')).not.toBeVisible();
  await expect(head('Product')).toBeVisible();
  await expect(head('SKU')).toBeVisible();
  // A fresh page load: the choice is read back from this device's storage.
  await page.reload();
  await expect(head('Product')).toBeVisible();
  await expect(head('SKU')).toBeVisible();
  await page.getByTestId('products-settings-button').click();
  await page.getByTestId('products-settings-restore').click();
  await page.getByTestId('products-settings-close').click();
  await expect(head('SKU')).toHaveCount(0);
});

test('the Products area\'s settings sheet shows v2\'s ID and Barcode columns, off until switched on', async ({ page }) => {
  await showSkuColumn(page);
  await signIn(page);
  await openArea(page, 'Products');
  const table = page.getByTestId('products-table');
  // A head's text, past the sort arrow the sorted column carries ("Product ▲").
  const head = (name: string) => table.getByRole('columnheader').filter({ hasText: new RegExp(`^${name}( [▲▼])?$`) });
  await expect(head('Product')).toBeVisible();
  await expect(head('ID')).toHaveCount(0);
  await expect(head('Barcode')).toHaveCount(0);
  await page.getByTestId('products-settings-button').click();
  await page.getByTestId('products-settings-column-barcode').click();
  await page.getByTestId('products-settings-column-id').click();
  await expect(page.getByTestId('products-settings-column-id')).toHaveAttribute('aria-checked', 'true');
  await page.getByTestId('products-settings-close').click();
  await expect(head('Barcode')).toBeVisible();
  await expect(head('ID')).toBeVisible();
  const first = page.locator('[data-testid^="product-row-"]', { hasText: 'E2E product 1' }).filter({ hasText: 'E2E-1' }).first();
  // An input: the e2e admin may edit the variant (AUDIT 30).
  await expect(first.getByTestId('product-edit-barcode')).toHaveValue('2000000000011');
  // The ID cell shows the row's own Medusa variant id.
  const id = (await first.getAttribute('data-testid'))?.replace(/^product-row-/, '') ?? '';
  expect(id).toMatch(/^variant_/);
  await expect(first).toContainText(id);
  await page.getByTestId('products-settings-button').click();
  await page.getByTestId('products-settings-restore').click();
  await page.getByTestId('products-settings-close').click();
  await expect(head('ID')).toHaveCount(0);
  await expect(head('Barcode')).toHaveCount(0);
});

test('the Products area\'s settings sheet lists v2\'s Image switch first, on, and each row shows its image tile', async ({ page }) => {
  await showSkuColumn(page);
  await signIn(page);
  await openArea(page, 'Products');
  const table = page.getByTestId('products-table');
  const first = table.locator('[data-testid^="product-row-"]', { hasText: 'E2E product 1' }).filter({ hasText: 'E2E-1' }).first();
  await expect(first).toBeVisible();
  const id = (await first.getAttribute('data-testid'))?.replace(/^product-row-/, '') ?? '';
  // The e2e products have no thumbnail, so each row shows the plain tile.
  await expect(first.getByTestId(`product-image-placeholder-${id}`)).toBeVisible();
  await page.getByTestId('products-settings-button').click();
  const image = page.getByTestId('products-settings-column-image');
  await expect(page.locator('[data-testid^="products-settings-column-"]').first())
    .toHaveAttribute('data-testid', 'products-settings-column-image');
  await expect(image).toHaveAttribute('aria-checked', 'true');
  await image.click();
  await expect(image).toHaveAttribute('aria-checked', 'false');
  await page.getByTestId('products-settings-close').click();
  await expect(first).toBeVisible();
  await expect(table.locator('[data-testid^="product-image-"]')).toHaveCount(0);
  await page.getByTestId('products-settings-button').click();
  await page.getByTestId('products-settings-restore').click();
  await page.getByTestId('products-settings-close').click();
  await expect(table.getByTestId(`product-image-placeholder-${id}`)).toBeVisible();
});

test('the Products area\'s settings switches show whole inside the sheet at 1280 wide', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page);
  await openArea(page, 'Products');
  // The search border wraps the input and its icon.
  const search = await page.getByTestId('products-search').locator('..').boundingBox();
  const settings = await page.getByTestId('products-settings-button').boundingBox();
  if (!search || !settings) throw new Error('Products search or settings button not laid out');
  expect(search.width).toBeLessThanOrEqual(640);
  expect(settings.x - (search.x + search.width)).toBeGreaterThan(24);
  await page.getByTestId('products-settings-button').click();
  const sheet = page.getByTestId('products-settings-sheet');
  const root = (id: string) => page.getByTestId(`products-settings-column-${id}`);
  const box = async (id: string) => {
    const r = await root(id).boundingBox();
    const t = await root(id).locator('> *').first().boundingBox();
    if (!r || !t) throw new Error(`no box for ${id}`);
    return { r, t, inside: t.x >= r.x - 0.5 && t.x + t.width <= r.x + r.width + 0.5, offset: t.x + t.width / 2 - (r.x + r.width / 2) };
  };
  for (const id of ['id', 'sku', 'barcode']) {
    await root(id).click();
    await expect(root(id)).toHaveAttribute('aria-checked', 'true');
  }
  const ids = ['id', 'sku', 'barcode', 'stock', 'stockStatus', 'category', 'price'];
  await expect(async () => {
    const s = await sheet.boundingBox();
    if (!s) throw new Error('no sheet box');
    for (const id of ids) {
      const { r, t, inside, offset } = await box(id);
      console.log(`switch ${id}: root ${r.x}-${r.x + r.width}, thumb ${t.x}-${t.x + t.width}, sheet ${s.x}-${s.x + s.width}`);
      expect(inside, `${id} thumb inside its root`).toBe(true);
      expect(offset, `${id} thumb centre right of the root centre`).toBeGreaterThan(0);
      expect(r.x + r.width, `${id} root inside the sheet's padding`).toBeLessThanOrEqual(s.x + s.width - 24 + 0.5);
    }
  }).toPass();
  await root('id').click();
  await expect(root('id')).toHaveAttribute('aria-checked', 'false');
  await expect(async () => {
    const { r, t, inside, offset } = await box('id');
    console.log(`switch id off: root ${r.x}-${r.x + r.width}, thumb ${t.x}-${t.x + t.width}`);
    expect(inside, 'id thumb inside its root').toBe(true);
    expect(offset, 'id thumb centre left of the root centre').toBeLessThan(0);
  }).toPass();
  await page.getByTestId('products-settings-restore').click();
  await page.getByTestId('products-settings-close').click();
});

test('the Products area\'s Regular price and Sale price columns grey a sale variant\'s regular price beside its sale price', async ({ page }) => {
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
    await showSkuColumn(page);
    await signIn(page);
    await openArea(page, 'Products');
    const table = page.getByTestId('products-table');
    // A head's text, past the sort arrow the sorted column carries ("Product ▲").
    const head = (name: string) => table.getByRole('columnheader').filter({ hasText: new RegExp(`^${name}( [▲▼])?$`) });
    await expect(head('Product')).toBeVisible();
    await expect(head('Regular Price')).toBeVisible();
    await expect(head('Sale Price')).toBeVisible();
    // E2E product 3 is on sale at €3.00: its €4.25 regular price is greyed, as v2's demo, not struck through.
    await expect(page.getByTestId(`product-sale-price-${variantId}`)).toHaveText('€3.00');
    const saleRegular = page.getByTestId(`product-edit-basePrice-${variantId}`);
    await expect(saleRegular).toHaveText('€4.25');
    // E2E product 1 has no sale, so its sale cell shows a dash.
    const first = page.locator('[data-testid^="product-row-"]', { hasText: 'E2E product 1' }).filter({ hasText: 'E2E-1' }).first();
    const regular = first.locator('[data-testid^="product-edit-basePrice-"]');
    await expect(regular).toHaveText('€2.00');
    await expect(saleRegular).not.toHaveCSS('text-decoration-line', /line-through/);
    // The keypad's button holds the figure in a text of its own, which has the colour.
    const colour = (cell: typeof regular) => cell.evaluate((el) => getComputedStyle(el.firstElementChild!).color);
    expect(await colour(saleRegular)).not.toBe(await colour(regular));
    await expect(first.locator('[data-testid^="product-sale-price-"]')).toHaveText('–');
    await page.getByTestId('products-settings-button').click();
    await page.getByTestId('products-settings-restore').click();
    await page.getByTestId('products-settings-close').click();
    await expect(head('Regular Price')).toBeVisible();
    await expect(head('Sale Price')).toBeVisible();
  } finally {
    const removed = await fetch(`${backend}/admin/price-lists/${priceListId}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
    expect(removed.ok, await removed.clone().text()).toBeTruthy();
  }
});

test('the Products area\'s On sale chip narrows the rows to a variant on a Medusa sale price list, and back', async ({ page }) => {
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
    await showSkuColumn(page);
    await signIn(page);
    await openArea(page, 'Products');
    const rows = page.locator('[data-testid^="product-row-"]');
    const first = rows.filter({ hasText: 'E2E product 1' }).filter({ hasText: 'E2E-1' }).first();
    await expect(first).toBeVisible();
    const onSale = area(page).getByTestId('filter-chip-onSale');
    await expect(onSale).toHaveAttribute('aria-pressed', 'false');
    await onSale.click();
    await expect(onSale).toHaveAttribute('aria-pressed', 'true');
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText('E2E product 3');
    await expect(rows).toContainText('E2E-3');
    await expect(first).toHaveCount(0);
    await expect(page.getByTestId('products-count')).toHaveText(/^Showing 1 of \d+$/);
    await onSale.click();
    await expect(onSale).toHaveAttribute('aria-pressed', 'false');
    await expect(first).toBeVisible();
  } finally {
    const removed = await fetch(`${backend}/admin/price-lists/${priceListId}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
    expect(removed.ok, await removed.clone().text()).toBeTruthy();
  }
});

// Settings › Barcode Scanning: save prefix # and suffix !, turn Play a sound on scan on, then open Products.
async function openProductsWithScanAffixes(page: Page) {
  const phone = (page.viewportSize()?.width ?? 1280) < 768;
  await openArea(page, 'Settings');
  await page.getByTestId(phone ? 'settings-list-scanner' : 'settings-nav-scanner').click();
  await page.getByLabel('Barcode Scanner Prefix', { exact: true }).fill('#');
  await page.getByLabel('Barcode Scanner Suffix', { exact: true }).fill('!');
  const sound = page.getByRole('switch', { name: 'Play a sound on scan' });
  await sound.click();
  await expect(sound).toBeChecked();
  // A phone's section page has a back button, not the Menu: back to the list first.
  if (phone) {
    await page.goBack();
    await expect(page.getByTestId('settings-list')).toBeVisible();
  }
  await openArea(page, 'Products');
}

// v2: "On the Products and Orders screens, a scan goes into that screen's search box instead".
test('a barcode scan into the Products search, or with nothing focused, becomes the search without its affixes', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await showSkuColumn(page);
  await signIn(page);
  await openProductsWithScanAffixes(page);
  const search = page.getByTestId('products-search');
  const rows = page.locator('[data-testid^="product-row-"]');
  await search.click();
  await wedgeScan(page, '#2000000000011!', { enter: true });
  await expect(search).toHaveValue('2000000000011');
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('E2E product 1');
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await wedgeScan(page, '#E2E-4B!', { enter: true });
  await expect(search).toHaveValue('E2E-4B');
  await expect(rows).toHaveCount(2);
  await expect(rows.filter({ hasText: 'E2E-4B' })).toHaveCount(1);
  await expect(rows.filter({ hasText: 'E2E product 4' })).toHaveCount(1);
  // Ordinary typing still searches (each term on its own, so "2" also matches the other E2E names).
  await search.fill('E2E product 2');
  await expect(search).toHaveValue('E2E product 2');
  await expect(rows.filter({ hasText: 'E2E product 2' }).first()).toBeVisible();
});

test('on a phone a barcode scan into the Products search filters the list and adds nothing to the cart', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page);
  await openProductsWithScanAffixes(page);
  const search = page.getByTestId('products-search');
  const rows = page.locator('[data-testid^="product-list-row-"]');
  await search.click();
  await wedgeScan(page, '#2000000000011!', { enter: true });
  await expect(search).toHaveValue('2000000000011');
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('E2E product 1');
  await openArea(page, 'POS');
  await expect(cartTab(page)).toHaveAccessibleName('Cart, New');
});

test('the Products area\'s Type column and Product SKU and Attributes lines show a Medusa product type and a variant\'s options', async ({ page }) => {
  const token = await adminToken();
  const json = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const created = await fetch(`${backend}/admin/product-types`, { method: 'POST', headers: json,
    body: JSON.stringify({ value: 'E2E Apparel' }) });
  expect(created.ok, await created.clone().text()).toBeTruthy();
  const typeId: string = (await created.json()).product_type.id;
  const found = await fetch(`${backend}/admin/products?title=${encodeURIComponent('E2E product 4')}&fields=id,type_id`, { headers: json });
  expect(found.ok, await found.clone().text()).toBeTruthy();
  const [product] = (await found.json()).products as { id: string; type_id: string | null }[];
  const setType = (value: string | null) => fetch(`${backend}/admin/products/${product.id}`,
    { method: 'POST', headers: json, body: JSON.stringify({ type_id: value }) });
  const typed = await setType(typeId);
  try {
    expect(typed.ok, await typed.clone().text()).toBeTruthy();
    const bId = await variantIdBySku(token, 'E2E-4B');
    const firstId = await variantIdBySku(token, 'E2E-1');
    await showSkuColumn(page);
    await signIn(page);
    await openArea(page, 'Products');
    const table = page.getByTestId('products-table');
    // A head's text, past the sort arrow the sorted column carries ("Product ▲").
    const head = (name: string) => table.getByRole('columnheader').filter({ hasText: new RegExp(`^${name}( [▲▼])?$`) });
    await expect(head('Product')).toBeVisible();
    await expect(head('Type')).toHaveCount(0);
    await page.getByTestId('products-settings-button').click();
    await expect(page.getByTestId('products-settings-column-name')).toHaveAttribute('aria-checked', 'true');
    await page.getByTestId('products-settings-column-type').click();
    await page.getByTestId('products-settings-product-sku').click();
    await page.getByTestId('products-settings-product-attributes').click();
    await expect(page.getByTestId('products-settings-product-attributes')).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByTestId('products-settings-product-barcode')).toHaveAttribute('aria-checked', 'false');
    // The sub-rows below are v2's Expanded rows (a new device is on Open in place).
    await page.getByTestId('products-settings-variations-popover').click();
    await page.getByTestId('products-settings-close').click();
    await expect(head('Type')).toBeVisible();
    await expect(page.getByTestId(`product-type-${product.id}`)).toHaveText('E2E Apparel');
    await page.getByRole('button', { name: '2 variations, E2E product 4', exact: true }).click();
    await expect(page.getByTestId(`product-type-${bId}`)).toHaveText('E2E Apparel');
    await expect(page.getByTestId(`product-line-sku-${bId}`)).toHaveText('E2E-4B');
    await expect(page.getByTestId(`product-line-attributes-${bId}`)).toHaveText('Variant: B');
    await expect(page.getByTestId(`product-line-barcode-${bId}`)).toHaveCount(0);
    // E2E product 1 has no type: an empty Type cell, and its one variant's option on its attributes line.
    await expect(page.getByTestId(`product-type-${firstId}`)).toHaveText('');
    await expect(page.getByTestId(`product-line-attributes-${firstId}`)).toHaveText('Variant: Default');
    await page.getByTestId('products-settings-button').click();
    await page.getByTestId('products-settings-restore').click();
    await page.getByTestId('products-settings-close').click();
    await expect(head('Type')).toHaveCount(0);
    await expect(page.getByTestId(`product-line-sku-${bId}`)).toHaveCount(0);
  } finally {
    const restored = await setType(product.type_id);
    expect(restored.ok, await restored.clone().text()).toBeTruthy();
    const removed = await fetch(`${backend}/admin/product-types/${typeId}`, { method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` } });
    expect(removed.ok, await removed.clone().text()).toBeTruthy();
  }
});

// v2's Columns rows start with a drag handle: dragging Price above Stock moves its column, kept across a load until Restore.
test('the Products area\'s settings sheet drags the Price row above Stock, moving its column, and Restore puts it back', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page);
  await openArea(page, 'Products');
  const table = page.getByTestId('products-table');
  // The visible heads in table order, past the sort arrow the sorted column carries ("Product ▲").
  const heads = async () => (await table.getByRole('columnheader').allTextContents()).map((text) => text.replace(/ [▲▼]$/, ''));
  const before = (first: string, second: string) => async () => {
    const order = await heads();
    return order.includes(first) && order.includes(second) && order.indexOf(first) < order.indexOf(second);
  };
  await expect.poll(before('Stock', 'Price')).toBe(true);
  await page.getByTestId('products-settings-button').click();
  const price = page.getByTestId('products-settings-drag-price');
  const stock = page.getByTestId('products-settings-drag-stock');
  // A touch drag on a handle moves the row, not the sheet.
  await expect(price).toHaveCSS('touch-action', 'none');
  await price.scrollIntoViewIfNeeded();
  const from = await price.boundingBox();
  const to = await stock.boundingBox();
  if (!from || !to) throw new Error('drag handles not laid out');
  // Price's centre to just inside Stock's top: above Stock's centre, below Barcode's.
  const x = from.x + from.width / 2;
  await page.mouse.move(x, from.y + from.height / 2);
  await page.mouse.down();
  const targetY = to.y + to.height / 4;
  for (let step = 1; step <= 10; step += 1) await page.mouse.move(x, from.y + from.height / 2 + (targetY - from.y - from.height / 2) * step / 10);
  await page.mouse.up();
  const rows = page.getByTestId('products-settings-sheet').locator('[data-testid^="products-settings-drag-"]');
  const ids = async () => (await rows.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-testid'))))
    .map((id) => id?.replace('products-settings-drag-', ''));
  await expect.poll(ids).toEqual(['image', 'id', 'name', 'type', 'sku', 'barcode', 'price', 'stock', 'stockStatus', 'category', 'tags', 'collection', 'regularPrice',
    'salePrice', 'dateCreated', 'dateModified', 'actions']);
  await page.getByTestId('products-settings-close').click();
  await expect(page.getByTestId('products-settings-sheet')).not.toBeVisible();
  await expect.poll(before('Price', 'Stock')).toBe(true);
  // A fresh page load: the order is read back from this device's storage.
  await page.reload();
  await expect(table).toBeVisible();
  await expect.poll(before('Price', 'Stock')).toBe(true);
  await page.getByTestId('products-settings-button').click();
  await page.getByTestId('products-settings-restore').click();
  await page.getByTestId('products-settings-close').click();
  await expect.poll(before('Stock', 'Price')).toBe(true);
});

// Row 78: with RBAC off the e2e admin may edit prices; E2E-4B's Regular price is edited in place and Medusa keeps it.
test('the Products area edits E2E-4B\'s Regular price in place, Medusa stores it, and a reload shows it', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const token = await adminToken();
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const bId = await variantIdBySku(token, 'E2E-4B');
  const listed = await fetch(`${backend}/admin/product-variants?id[]=${bId}&fields=id,product_id`, { headers });
  expect(listed.ok, await listed.clone().text()).toBeTruthy();
  const productId: string = (await listed.json()).variants[0].product_id;
  type Price = { id: string; amount: number; currency_code: string; min_quantity: number | null; max_quantity: number | null; rules?: object };
  const prices = async (): Promise<Price[]> => {
    const response = await fetch(`${backend}/admin/products/${productId}`, { headers });
    expect(response.ok, await response.clone().text()).toBeTruthy();
    return (await response.json()).product.variants.find((variant: { id: string }) => variant.id === bId).prices;
  };
  const before = await prices();
  // The variant's one unruled EUR price: the base price the connector binds for the Europe till.
  const base = before.find((price) => price.currency_code === 'eur' && !Object.keys(price.rules ?? {}).length)!;
  const next = Math.round((base.amount + 1.11) * 100) / 100;
  try {
    await signIn(page);
    await openArea(page, 'Products');
    await page.getByTestId('products-settings-button').click();
    await expect(page.getByTestId('products-settings-column-regularPrice')).toHaveAttribute('aria-checked', 'true');
    await page.getByTestId('products-settings-close').click();
    await page.getByTestId('products-search').fill('E2E-4B');
    const input = page.getByTestId(`product-edit-basePrice-${bId}`);
    await expect(input).toHaveText(`€${base.amount.toFixed(2)}`);
    await input.click();
    await expect(page.getByTestId(`product-edit-busy-${bId}`)).toHaveCount(0);
    await expect(page.getByTestId(`product-edit-locked-${bId}`)).toHaveCount(0);
    await expect(input).toHaveText(base.amount.toFixed(2));
    // A hardware keyboard, at a cashier's pace: a quick burst would be a scan.
    await page.keyboard.type(next.toFixed(2), { delay: 100 });
    await page.keyboard.press('Enter');
    await expect.poll(async () => (await prices()).find(({ id }) => id === base.id)?.amount).toBe(next);
    await expect(page.getByTestId(`product-edit-busy-${bId}`)).toHaveCount(0);
    await expect(page.getByTestId(`product-edit-notice-${bId}`)).toHaveCount(0);
    await page.reload();
    await page.getByTestId('products-search').fill('E2E-4B');
    await expect(page.getByTestId(`product-edit-basePrice-${bId}`)).toHaveText(`€${next.toFixed(2)}`, { timeout: 30_000 });
  } finally {
    // Other specs price E2E-4B: put the amount back, in the shape the connector writes (every default price by id).
    const restored = await fetch(`${backend}/admin/products/${productId}/variants/${bId}`, { method: 'POST', headers,
      body: JSON.stringify({ prices: before.map(({ id, currency_code, min_quantity, max_quantity }) =>
        ({ id, currency_code, min_quantity, max_quantity, ...(id === base.id ? { amount: base.amount } : {}) })) }) });
    expect(restored.ok, await restored.clone().text()).toBeTruthy();
    expect((await prices()).find(({ id }) => id === base.id)?.amount).toBe(base.amount);
  }
});

// AUDIT 30: v2 edits a barcode in its column. With RBAC off the e2e admin may write a variant: E2E-4B's barcode is set in
// place and a scan of the new code finds it; a code another variant holds is refused in Medusa's words, nothing written.
test('the Products area sets E2E-4B\'s barcode in place, a scan finds it, and a taken barcode is refused', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const token = await adminToken();
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const bId = await variantIdBySku(token, 'E2E-4B');
  const variant = async (): Promise<{ product_id: string; barcode: string | null }> => {
    const response = await fetch(`${backend}/admin/product-variants?id[]=${bId}&fields=id,product_id,barcode`, { headers });
    expect(response.ok, await response.clone().text()).toBeTruthy();
    return (await response.json()).variants[0];
  };
  const before = await variant();
  const next = '2000000000998';
  try {
    await signIn(page);
    await openArea(page, 'Products');
    await page.getByTestId('products-settings-button').click();
    await page.getByTestId('products-settings-column-barcode').click();
    await page.getByTestId('products-settings-close').click();
    const search = page.getByTestId('products-search');
    await search.fill('E2E-4B');
    const row = page.getByTestId(`product-row-${bId}`);
    const input = row.getByTestId('product-edit-barcode');
    await expect(input).toHaveValue(before.barcode ?? '');
    // The barcode of E2E product 1.
    await input.click();
    await expect(row.getByTestId('product-edit-busy')).toHaveCount(0);
    await input.fill('2000000000011');
    await input.press('Enter');
    await expect(row.getByTestId('product-edit-notice')).toContainText('already exists');
    await expect(input).toHaveValue(before.barcode ?? '');
    expect((await variant()).barcode).toBe(before.barcode);
    await input.click();
    await expect(row.getByTestId('product-edit-busy')).toHaveCount(0);
    await input.fill(next);
    await input.press('Enter');
    await expect.poll(async () => (await variant()).barcode).toBe(next);
    await expect(row.getByTestId('product-edit-notice')).toHaveCount(0);
    // The save syncs the catalogue; a scan of the new code then finds the variant.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await search.fill('');
    await expect(async () => {
      await search.fill(next);
      await expect(row).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await wedgeScan(page, next, { enter: true });
    await expect(search).toHaveValue(next);
    await expect(input).toHaveValue(next);
  } finally {
    // Other specs find E2E-4B: put its barcode back.
    const restored = await fetch(`${backend}/admin/products/${before.product_id}/variants/${bId}`, { method: 'POST', headers,
      body: JSON.stringify({ barcode: before.barcode }) });
    expect(restored.ok, await restored.clone().text()).toBeTruthy();
    expect((await variant()).barcode).toBe(before.barcode);
  }
});

// AUDIT 30: with RBAC off the e2e admin may edit stock; E2E-4B's count is set in place with the count read on focus, and
// a count changed in Medusa meanwhile is refused with TallyUI's conflict notice and nothing written.
test('the Products area sets E2E-4B\'s stock count in place, and a count changed meanwhile is refused', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const token = await adminToken();
  const bId = await variantIdBySku(token, 'E2E-4B');
  const level = await inventoryLevel(token, 'E2E-4B');
  const stored = async () => (await inventoryLevel(token, 'E2E-4B')).stockedQuantity;
  try {
    await signIn(page);
    await openArea(page, 'Products');
    await expect(page.getByTestId('products-admin-note')).toHaveText(
      'Names, regular prices, stock counts and barcodes can be edited here. Edit sale prices in Medusa Admin.');
    await page.getByTestId('products-search').fill('E2E-4B');
    const input = page.getByTestId(`product-edit-stockOnHand-${bId}`);
    await input.click();
    await expect(page.getByTestId(`product-edit-stock-busy-${bId}`)).toHaveCount(0);
    await expect(input).toHaveText(String(level.stockedQuantity));
    // A sale elsewhere: Medusa's count moves after the till read it.
    await setInventoryLevel(token, level.inventoryItemId, level.locationId, level.stockedQuantity - 1);
    await page.keyboard.type(String(level.stockedQuantity + 3), { delay: 100 });
    await page.keyboard.press('Enter');
    await expect(page.getByTestId(`product-edit-stock-notice-${bId}`))
      .toContainText(`The store has changed this to ${level.stockedQuantity - 1}. Nothing was saved.`);
    expect(await stored()).toBe(level.stockedQuantity - 1);
    await expect(input).toHaveText(String(level.stockedQuantity - 1));
    // The fresh count is now the one the cashier saw, so the same entry saves.
    // Enter closed the keypad, so the cashier opens it again to reread the count.
    await input.click();
    await expect(page.getByTestId(`product-edit-stock-busy-${bId}`)).toHaveCount(0);
    await expect(input).toHaveText(String(level.stockedQuantity - 1));
    await page.keyboard.type(String(level.stockedQuantity + 3), { delay: 100 });
    await page.keyboard.press('Enter');
    await expect.poll(stored).toBe(level.stockedQuantity + 3);
    await expect(page.getByTestId(`product-edit-stock-busy-${bId}`)).toHaveCount(0);
    await expect(page.getByTestId(`product-edit-stock-notice-${bId}`)).toHaveCount(0);
  } finally {
    // Other specs sell E2E-4B: put the seed count back.
    await setInventoryLevel(token, level.inventoryItemId, level.locationId, level.stockedQuantity);
    expect(await stored()).toBe(level.stockedQuantity);
  }
});

// As in v2, a product's sheet edits its price and its stock on a phone too: E2E-2 is its product's one variant.
test('on a phone the product sheet edits E2E-2\'s price and stock, Medusa stores both, and the list shows them', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const token = await adminToken();
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const id = await variantIdBySku(token, 'E2E-2');
  const listed = await fetch(`${backend}/admin/product-variants?id[]=${id}&fields=id,product_id`, { headers });
  expect(listed.ok, await listed.clone().text()).toBeTruthy();
  const productId: string = (await listed.json()).variants[0].product_id;
  type Price = { id: string; amount: number; currency_code: string; min_quantity: number | null; max_quantity: number | null; rules?: object };
  const prices = async (): Promise<Price[]> => {
    const response = await fetch(`${backend}/admin/products/${productId}`, { headers });
    expect(response.ok, await response.clone().text()).toBeTruthy();
    return (await response.json()).product.variants.find((variant: { id: string }) => variant.id === id).prices;
  };
  const before = await prices();
  const base = before.find((price) => price.currency_code === 'eur' && !Object.keys(price.rules ?? {}).length)!;
  const next = Math.round((base.amount + 1.11) * 100) / 100;
  const level = await inventoryLevel(token, 'E2E-2');
  const stored = async () => (await inventoryLevel(token, 'E2E-2')).stockedQuantity;
  try {
    await signIn(page);
    await openArea(page, 'Products');
    await page.getByTestId('products-search').fill('E2E-2');
    const row = page.getByTestId(`product-list-row-${id}`), stock = row.getByTestId(`product-stock-status-${id}`);
    // The row counts what is free to sell, which a reservation keeps below the stocked count.
    const free = Number((await stock.innerText()).replace(/\D/g, ''));
    await page.getByTestId(`product-open-${id}`).click();
    const sheet = page.getByTestId('product-edit-sheet');
    const price = sheet.getByTestId('product-edit-basePrice'), count = sheet.getByTestId('product-edit-stockOnHand');
    // Both are buttons that open a keypad above the sheet, so the keypad is looked up on the page.
    await expect(price).toHaveText(`€${base.amount.toFixed(2)}`);
    await price.click();
    await expect(sheet.getByTestId('product-edit-busy')).toHaveCount(0);
    for (const key of next.toFixed(2)) await page.getByTestId(`product-edit-basePrice-keypad-key-${key === '.' ? 'decimal' : key}`).click();
    await expect(page.getByTestId('product-edit-basePrice-value')).toHaveText(next.toFixed(2));
    await page.getByTestId('product-edit-basePrice-done').click();
    await expect(page.getByTestId('product-edit-basePrice-dialog')).toHaveCount(0);
    await expect.poll(async () => (await prices()).find((each) => each.id === base.id)?.amount).toBe(next);
    await expect(sheet.getByTestId('product-edit-busy')).toHaveCount(0);
    await expect(price).toHaveText(`€${next.toFixed(2)}`);
    await count.click();
    await expect(sheet.getByTestId('product-edit-busy')).toHaveCount(0);
    const counted = page.getByTestId('product-edit-stockOnHand-value');
    await expect(counted).toHaveText(String(level.stockedQuantity));
    // A hardware keyboard, at a cashier's pace: a quick burst would be a scan.
    await page.keyboard.type(String(level.stockedQuantity + 3), { delay: 100 });
    await expect(counted).toHaveText(String(level.stockedQuantity + 3));
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('product-edit-stockOnHand-dialog')).toHaveCount(0);
    await expect.poll(stored).toBe(level.stockedQuantity + 3);
    await sheet.getByTestId('product-edit-sheet-close').click();
    await expect(row).toContainText(`€${next.toFixed(2)}`, { timeout: 30_000 });
    await expect(stock).toContainText(String(free + 3), { timeout: 30_000 });
  } finally {
    // Other specs sell E2E-2: put its count and its price back, the price as the connector writes it (every default price by id).
    await setInventoryLevel(token, level.inventoryItemId, level.locationId, level.stockedQuantity);
    const restored = await fetch(`${backend}/admin/products/${productId}/variants/${id}`, { method: 'POST', headers,
      body: JSON.stringify({ prices: before.map(({ id: priceId, currency_code, min_quantity, max_quantity }) =>
        ({ id: priceId, currency_code, min_quantity, max_quantity, ...(priceId === base.id ? { amount: base.amount } : {}) })) }) });
    expect(restored.ok, await restored.clone().text()).toBeTruthy();
    expect((await prices()).find((each) => each.id === base.id)?.amount).toBe(base.amount);
  }
});

test('the desktop Open product button shows the product and its JSON', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const token = await adminToken();
  const listed = await fetch(`${backend}/admin/product-variants?sku[]=E2E-1&fields=id,product_id`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(listed.ok, await listed.clone().text()).toBeTruthy();
  const productId: string = (await listed.json()).variants[0].product_id;
  await signIn(page);
  await openArea(page, 'Products');
  const row = area(page).locator('[data-testid^="product-row-"]').filter({ has: page.getByText('E2E product 1', { exact: true }) });
  await row.getByRole('button', { name: 'Open product', exact: true }).click();
  const sheet = page.getByTestId('product-edit-sheet');
  await expect(sheet.getByText('Edit E2E product 1', { exact: true })).toBeVisible();
  await expect(sheet.getByTestId('product-edit-sheet-input-sku')).toHaveValue('E2E-1');
  await sheet.getByTestId('product-edit-sheet-tabs-tab-json').click();
  if (productId.length > 30) await sheet.getByTestId('product-edit-sheet-tabs-json-string-root.id').click();
  await expect(sheet.getByTestId('product-edit-sheet-tabs-json').getByText(`"${productId}"`, { exact: true })).toBeVisible();
  await sheet.getByTestId('product-edit-sheet-close').click();
  await expect(sheet).toHaveCount(0);
});
