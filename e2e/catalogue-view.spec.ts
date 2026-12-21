import { expect, type Page } from '@playwright/test';
import { expectSwitchThumbInTrack, signIn, test } from './helpers';
import { productTiles } from './helpers';

// The catalogue's category nav and grid/table toggle (V2-PARITY, Products and search). The e2e seed puts E2E products
// 1 and 2 in Drinks and 3 in Food; 4 and 5 have no category. The view is kept per store on this device.
const categories = (page: Page) => page.getByRole('radiogroup', { name: 'Categories' });
const tile = (page: Page, name: string) => page.getByTestId(`product-tile-${name}`);

// D3: the config seeds a stored chips choice; this device has none, as a new till's.
test.describe('a new device at 1280 × 800', () => {
  test.use({ viewport: { width: 1280, height: 800 }, storageState: { cookies: [], origins: [] } });

  test('a new device opens the Sale on category tiles, and a stored chips choice is kept', async ({ page }) => {
    await signIn(page, 'Europe', false);
    await expect(page.getByTestId('category-tile-all')).toBeVisible();
    await expect(productTiles(page)).toHaveCount(0);
    await page.getByTestId('product-settings-button').click();
    await page.getByTestId('product-settings-browse-chips').click();
    await expect(page.getByTestId('product-settings-browse-chips')).toHaveAttribute('aria-selected', 'true');
    await page.getByTestId('product-settings-close').click();
    await page.reload();
    await expect(page.getByText(/Up to date · 5 products/)).toBeVisible();
    await expect(categories(page).getByRole('radio', { name: 'Drinks', exact: true })).toBeVisible();
    await expect(page.getByTestId('category-tile-all')).toHaveCount(0);
  });
});

test.describe('at 1280 × 800', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('a category narrows the catalogue, All products restores it, and the table view survives a reload', async ({ page }) => {
    await signIn(page, 'Europe', false);
    for (const name of ['All products', 'Drinks', 'Food']) await expect(categories(page).getByRole('radio', { name, exact: true })).toBeVisible();
    await expect(categories(page).getByRole('radio', { name: 'All products', exact: true })).toBeChecked();
    await categories(page).getByRole('radio', { name: 'Food', exact: true }).click();
    await expect(tile(page, 'E2E product 3')).toBeVisible();
    await expect(tile(page, 'E2E product 1')).toHaveCount(0);
    await expect(productTiles(page)).toHaveCount(1);
    await categories(page).getByRole('radio', { name: 'All products', exact: true }).click();
    await expect(productTiles(page)).toHaveCount(5);

    // TallyUI 4.0.0's view toggle: one icon button, named for the view a press switches to.
    const view = page.getByTestId('view-toggle');
    await expect(view.getByTestId('view-toggle-table')).toHaveAttribute('aria-label', 'Switch to table view');
    await view.getByTestId('view-toggle-table').click();
    await expect(page.getByTestId('product-table-sort-name')).toBeVisible();
    await expect(productTiles(page)).toHaveCount(0);
    await expect(view.getByTestId('view-toggle-grid')).toHaveAttribute('aria-label', 'Switch to grid view');
    await page.reload();
    await expect(page.getByText(/Up to date · 5 products/)).toBeVisible();
    await expect(view.getByTestId('view-toggle-grid')).toHaveAttribute('aria-label', 'Switch to grid view');
    await expect(page.getByTestId('product-table-sort-name')).toBeVisible();
  });

  test(`the table view's rows end with v2's "+" or Variations, and "+" adds one line`, async ({ page }) => {
    await signIn(page, 'Europe', false);
    const view = page.getByTestId('view-toggle');
    await view.getByTestId('view-toggle-table').click();
    const rows = page.getByTestId(/^product-row-/);
    const add = rows.filter({ has: page.getByText('E2E product 3', { exact: true }) }).getByTestId(/^product-row-add-/);
    const variations = rows.filter({ has: page.getByText('E2E product 4', { exact: true }) }).getByTestId(/^product-row-add-/);
    await expect(add).toHaveAttribute('aria-label', 'Add to cart');
    await expect(variations).toHaveAttribute('aria-label', 'Variations');
    await add.click();
    const lines = page.getByRole('button', { name: /^Edit quantity of / });
    await expect(lines).toHaveCount(1);
    await expect(lines).toHaveAccessibleName(/E2E product 3/);
    await expect(lines).toHaveText('1');
    await view.getByTestId('view-toggle-grid').click();
  });

  test("v2's Columns: the SKU column turned on in Product settings shows in the table and survives a reload", async ({ page }) => {
    await signIn(page, 'Europe', false);
    await page.getByTestId('product-settings-button').click();
    await page.getByTestId('product-settings-view-table').click();
    const skuSwitch = page.getByTestId('product-settings-column-sku');
    const skuHead = page.getByTestId('product-table-sort-sku');
    await expect(skuSwitch).toHaveAttribute('aria-checked', 'false');
    await expect(skuHead).toHaveCount(0);
    await skuSwitch.click();
    await expect(skuSwitch).toHaveAttribute('aria-checked', 'true');
    await page.getByTestId('product-settings-close').click();
    const row = page.getByTestId(/^product-row-/).filter({ has: page.getByText('E2E product 3', { exact: true }) });
    await expect(skuHead).toHaveText('SKU');
    await expect(row.getByText('E2E-3', { exact: true })).toBeVisible();

    await page.reload();
    await expect(page.getByText(/Up to date · 5 products/)).toBeVisible();
    await expect(skuHead).toHaveText('SKU');
    await expect(row.getByText('E2E-3', { exact: true })).toBeVisible();
    await page.evaluate(() => {
      for (const key of Object.keys(localStorage)) if (key.startsWith('medusapos.product-settings.')) localStorage.removeItem(key);
    });
  });

  test('Browse by Categories opens the Sale on category tiles, a tile opens its category, and it survives a reload; Restore brings back the tiles default', async ({ page }) => {
    await signIn(page, 'Europe', false);
    await page.getByTestId('product-settings-button').click();
    await page.getByTestId('product-settings-browse-tiles').click();
    await expect(page.getByTestId('product-settings-browse-tiles')).toHaveAttribute('aria-selected', 'true');
    await page.getByTestId('product-settings-close').click();
    const browse = page.getByTestId('category-browse');
    const drinks = browse.getByRole('button', { name: 'Drinks', exact: true });
    await expect(page.getByTestId('category-tile-all')).toBeVisible();
    await expect(drinks).toContainText('2 products');
    await expect(browse.getByRole('button', { name: 'Food', exact: true })).toBeVisible();
    await expect(productTiles(page)).toHaveCount(0);
    await drinks.click();
    await expect(tile(page, 'E2E product 1')).toBeVisible();
    await expect(tile(page, 'E2E product 2')).toBeVisible();
    await expect(productTiles(page)).toHaveCount(2);
    await page.getByTestId('category-crumb-root').click();
    await expect(drinks).toBeVisible();

    await page.reload();
    await expect(page.getByText(/Up to date · 5 products/)).toBeVisible();
    await expect(page.getByTestId('category-tile-all')).toBeVisible();
    await page.getByTestId('product-settings-button').click();
    await page.getByTestId('product-settings-restore').click();
    await expect(page.getByTestId('product-settings-browse-tiles')).toHaveAttribute('aria-selected', 'true');
    await page.getByTestId('product-settings-browse-chips').click();
    await expect(page.getByTestId('product-settings-browse-chips')).toHaveAttribute('aria-selected', 'true');
    await page.getByTestId('product-settings-close').click();
    await expect(categories(page).getByRole('radio', { name: 'Drinks', exact: true })).toBeVisible();
    await expect(page.getByTestId('category-tile-all')).toHaveCount(0);
    await page.evaluate(() => {
      for (const key of Object.keys(localStorage)) if (key.startsWith('medusapos.product-settings.')) localStorage.removeItem(key);
    });
  });

  test('Tile Size is a slider and Browse by shows the category count', async ({ page }) => {
    await signIn(page, 'Europe', false);
    const open = page.getByTestId('product-settings-button');
    const thumb = page.getByTestId('product-settings-tile-size').getByRole('slider');
    const value = page.getByTestId('product-settings-tile-size-value');
    await open.click();
    await expect(page.getByTestId('product-settings-browse-tiles-count')).toHaveText('2 categories');
    await thumb.focus();
    for (let press = 0; press < 3; press++) await thumb.press('ArrowRight');
    await expect(thumb).toHaveAttribute('aria-valuenow', '4');
    await expect(value).toHaveText('4');
    await page.getByTestId('product-settings-close').click();
    await page.reload();
    await open.click();
    await expect(thumb).toHaveAttribute('aria-valuenow', '4');
    await expect(value).toHaveText('4');
    await page.getByTestId('product-settings-restore').click();
    await expect(thumb).toHaveAttribute('aria-valuenow', '1');
    await expect(value).toHaveText('Auto');
  });

  test("v2's Sort Direction sits beside Sort By, and wraps under it on a phone without overflowing the sheet", async ({ page }) => {
    await signIn(page, 'Europe', false);
    const field = page.getByTestId('product-settings-sort-field');
    const asc = page.getByTestId('product-settings-sort-asc');
    const desc = page.getByTestId('product-settings-sort-desc');
    const box = async (id: string) => (await page.getByTestId(id).boundingBox())!;
    await page.getByTestId('product-settings-button').click();
    await expect(field).toBeVisible();
    let [f, a] = [await box('product-settings-sort-field'), await box('product-settings-sort-asc')];
    expect(a.y).toBeLessThan(f.y + f.height);
    expect(f.y).toBeLessThan(a.y + a.height);
    expect(a.x).toBeGreaterThan(f.x + f.width);
    await page.getByTestId('product-settings-close').click();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByTestId('product-settings-button').click();
    // On a phone, View Mode now heads the sheet as in v2, so Sort sits below the fold.
    await desc.evaluate((element) => element.scrollIntoView({ block: 'center' }));
    for (const control of [field, asc, desc]) await expect(control).toBeInViewport({ ratio: 1 });
    const sheet = await box('product-settings-sheet');
    [f, a] = [await box('product-settings-sort-field'), await box('product-settings-sort-asc')];
    expect(a.y).toBeGreaterThanOrEqual(f.y + f.height);
    for (const b of [f, a, await box('product-settings-sort-desc')]) {
      expect(b.x).toBeGreaterThanOrEqual(sheet.x);
      expect(b.x + b.width).toBeLessThanOrEqual(sheet.x + sheet.width);
    }
  });

  test('the sale screen\'s Product and Cart Settings switch thumbs sit inside their tracks, at the start off and the end on', async ({ page }) => {
    await signIn(page);
    for (const [sheet, ids] of [['product', ['product-settings-out-of-stock']],
      ['cart', ['cart-settings-complete-on-paid', 'cart-settings-auto-show-receipt', 'cart-settings-auto-print-receipt', /^cart-settings-column-/]]] as const) {
      await page.getByTestId(`${sheet}-settings-button`).click();
      await expect(page.getByTestId(`${sheet}-settings-sheet`)).toBeVisible();
      for (const id of ids) {
        const matched = page.getByTestId(id);
        await expect(matched.first()).toBeVisible();
        for (const sw of await matched.all()) {
          const was = (await sw.getAttribute('aria-checked')) === 'true';
          await expectSwitchThumbInTrack(sw);
          await sw.click();
          await expect(sw).toHaveAttribute('aria-checked', String(!was));
          await expectSwitchThumbInTrack(sw);
          await sw.click();
          await expect(sw).toHaveAttribute('aria-checked', String(was));
          await expectSwitchThumbInTrack(sw);
        }
      }
      await page.getByTestId(`${sheet}-settings-close`).click();
      await expect(page.getByTestId(`${sheet}-settings-sheet`)).not.toBeVisible();
    }
  });
});

test.describe('at 360 × 780', () => {
  test.use({ viewport: { width: 360, height: 780 } });

  test("a phone shows the category nav and v2's grid/table toggle, and switches to rows", async ({ page }) => {
    await signIn(page, 'Europe', false);
    await expect(categories(page).getByRole('radio', { name: 'Food', exact: true })).toBeVisible();
    await expect(page.getByTestId('view-toggle')).toBeVisible();
    await expect(tile(page, 'E2E product 1')).toBeVisible();
    await page.getByTestId('view-toggle-table').click();
    await expect(page.getByTestId(/^product-row-/).filter({ has: page.getByText('E2E product 1', { exact: true }) })).toBeVisible();
    await page.getByTestId('view-toggle-grid').click();
  });
});
