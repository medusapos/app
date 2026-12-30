import { expect } from '@playwright/test';
import { adminToken, backend, productTiles, signIn, test, variantIdBySku } from './helpers';

test('a saved Sale drinks button restores its filters and toggles off after reload', async ({ page }) => {
  const token = await adminToken();
  const variants = await Promise.all(['E2E-2', 'E2E-3'].map((sku) => variantIdBySku(token, sku)));
  const created = await fetch(`${backend}/admin/price-lists`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'E2E saved filters', description: 'Sale drinks', type: 'sale', status: 'active',
      prices: variants.map((variant_id) => ({ variant_id, currency_code: 'eur', amount: 3 })) }),
  });
  expect(created.ok, await created.clone().text()).toBeTruthy();
  const priceListId: string = (await created.json()).price_list.id;
  try {
    await signIn(page);
    const categories = page.getByRole('radiogroup', { name: 'Categories' });
    const onSale = page.getByTestId('filter-chip-onSale');
    const product2 = page.getByTestId('product-tile-E2E product 2');
    await onSale.click();
    await categories.getByRole('radio', { name: 'Drinks', exact: true }).click();
    await expect(productTiles(page)).toHaveCount(1);
    await expect(product2).toBeVisible();
    await page.getByTestId('save-as-button').click();
    await expect(page.getByTestId('save-as-row-category')).toBeVisible();
    await expect(page.getByTestId('save-as-row-onSale')).toBeVisible();
    await expect(page.getByTestId('save-as-matches')).toHaveText('1 product match on this device');
    await page.getByTestId('save-as-name').fill('Sale drinks');
    await page.getByTestId('save-as-add').click();
    await onSale.click();
    await categories.getByRole('radio', { name: 'All products', exact: true }).click();
    await expect(productTiles(page)).toHaveCount(5);
    const saved = page.getByTestId('saved-filter-0');
    await saved.click();
    await expect(saved).toHaveAttribute('aria-pressed', 'true');
    await expect(onSale).toHaveAttribute('aria-pressed', 'true');
    await expect(productTiles(page)).toHaveCount(1);
    await expect(product2).toBeVisible();
    await page.reload();
    await expect(saved).toHaveAttribute('aria-pressed', 'true');
    await saved.click();
    await expect(productTiles(page)).toHaveCount(5);
    await expect(saved).toHaveAttribute('aria-pressed', 'false');
    await saved.click({ button: 'right' });
    await page.getByTestId('saved-filter-remove').click();
    const dialog = page.getByTestId('delete-quick-filter');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText('Delete quick filter?', { exact: true })).toBeVisible();
    await page.getByTestId('delete-quick-filter-cancel').click();
    await expect(saved).toBeVisible();
    await saved.click({ button: 'right' });
    await page.getByTestId('saved-filter-remove').click();
    await page.getByTestId('delete-quick-filter-confirm').click();
    await expect(saved).toHaveCount(0);

    // Clear all resets only the filters, as it does in v2.
    await onSale.click();
    await categories.getByRole('radio', { name: 'Drinks', exact: true }).click();
    await expect(productTiles(page)).toHaveCount(1);
    const search = page.getByPlaceholder('Search products', { exact: true });
    await search.fill('E2E');
    await page.getByTestId('sale-filter-clear-all').click();
    await expect(search).toHaveValue('E2E');
    await expect(onSale).toHaveAttribute('aria-pressed', 'false');
    await expect(productTiles(page)).toHaveCount(5);
    await search.fill('');
  } finally {
    const removed = await fetch(`${backend}/admin/price-lists/${priceListId}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
    expect(removed.ok, await removed.clone().text()).toBeTruthy();
  }
});

test('a search-only button restores the catalogue search and clears it on a second tap', async ({ page }) => {
  await signIn(page);
  const search = page.getByPlaceholder('Search products', { exact: true });
  await search.fill('E2E-2');
  await expect(productTiles(page)).toHaveCount(1);
  await page.getByTestId('save-as-button').click();
  await page.getByTestId('save-as-row-search').click();
  await page.getByTestId('save-as-name').fill('Product two');
  await page.getByTestId('save-as-add').click();
  const saved = page.getByTestId('saved-filter-0');
  await search.fill('');
  await expect(saved).toHaveAttribute('aria-pressed', 'false');
  await saved.click();
  await expect(search).toHaveValue('E2E-2');
  await expect(productTiles(page)).toHaveCount(1);
  await expect(saved).toHaveAttribute('aria-pressed', 'true');
  await saved.click();
  await expect(search).toHaveValue('');
  await saved.click({ button: 'right' });
  await page.getByTestId('saved-filter-remove').click();
  await page.getByTestId('delete-quick-filter-confirm').click();
  await expect(saved).toHaveCount(0);
});

test('Product settings adds category and Low stock quick filters to the Sale bar', async ({ page }) => {
  await signIn(page);
  await page.getByTestId('product-settings-button').click();
  await page.getByTestId('product-settings-customise-filter-bar').click();
  await page.getByTestId('product-settings-add-quick-filter').click();
  await page.getByTestId('quick-filter-starter-category').click();
  await page.getByTestId('add-quick-filter-category').click();
  await page.getByRole('option', { name: 'Drinks', exact: true }).click();
  await page.getByTestId('add-quick-filter-name').fill('Just drinks');
  await page.getByTestId('add-quick-filter-add').click();
  await page.getByTestId('filter-bar-close').click();
  const drinks = page.getByTestId('saved-filter-0');
  await drinks.click();
  await expect(drinks).toHaveAttribute('aria-pressed', 'true');
  await expect(productTiles(page)).toHaveCount(2);
  await expect(page.getByTestId('product-tile-E2E product 1')).toBeVisible();
  await expect(page.getByTestId('product-tile-E2E product 2')).toBeVisible();

  await page.getByTestId('product-settings-button').click();
  await page.getByTestId('product-settings-customise-filter-bar').click();
  await page.getByTestId('product-settings-add-quick-filter').click();
  await page.getByTestId('quick-filter-starter-low-stock').click();
  await page.getByTestId('add-quick-filter-add').click();
  await page.getByTestId('filter-bar-close').click();
  const low = page.getByTestId('saved-filter-1');
  await low.click();
  await expect(low).toHaveAttribute('aria-pressed', 'true');
  await expect(drinks).toHaveAttribute('aria-pressed', 'false');

  // The Filter bar sheet lists both; Edit opens over it, and the question over Edit.
  await page.getByTestId('product-settings-button').click();
  await page.getByTestId('product-settings-customise-filter-bar').click();
  const row = page.getByRole('button', { name: 'Just drinks, Drinks', exact: true });
  await expect(page.getByTestId('filter-bar-quick-1')).toBeVisible();
  await row.click();
  await page.getByTestId('edit-quick-filter-name').fill('Cold drinks');
  await page.getByTestId('edit-quick-filter-remove').click();
  await expect(page.getByTestId('delete-quick-filter-confirm')).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('delete-quick-filter-confirm')).toHaveCount(0);
  await expect(page.getByTestId('edit-quick-filter-name')).toHaveValue('Cold drinks');
  await page.getByTestId('edit-quick-filter-done').click();
  await expect(page.getByTestId('edit-quick-filter-sheet')).toHaveCount(0);
  await expect(page.getByTestId('filter-bar-quick-0')).toHaveAccessibleName('Cold drinks, Drinks');
  await page.getByTestId('filter-bar-quick-0').click();
  await page.getByTestId('edit-quick-filter-remove').click();
  await page.getByTestId('delete-quick-filter-confirm').click();
  await expect(page.getByTestId('edit-quick-filter-sheet')).toHaveCount(0);
  await expect(page.getByTestId('filter-bar-quick-1')).toHaveCount(0);
  await expect(page.getByTestId('filter-bar-quick-0')).toHaveAccessibleName(/^Low stock/);
  await page.getByTestId('filter-bar-close').click();
  await expect(page.getByTestId('saved-filter-1')).toHaveCount(0);

  await drinks.click({ button: 'right' });
  await page.getByTestId('saved-filter-remove').click();
  await page.getByTestId('delete-quick-filter-confirm').click();
  await expect(drinks).toHaveCount(0);
});

test('on a short window Save as button and Edit quick filter keep their foot in view while the body scrolls', async ({ page }) => {
  await signIn(page);
  await page.setViewportSize({ width: 360, height: 480 });
  // The narrow layout has its own search box, so the typing waits for it.
  await expect(page.getByRole('button', { name: 'Menu', exact: true })).toBeVisible();
  // "E2E" matches all five seeded products, so the matches line has its five names under it.
  await page.getByPlaceholder('Search products', { exact: true }).fill('E2E');
  const expectFootStays = async (foot: string, matches: string) => {
    await expect(page.getByTestId(foot)).toBeInViewport({ ratio: 1 });
    await page.getByTestId(matches).scrollIntoViewIfNeeded();
    await expect(page.getByTestId(matches)).toBeInViewport({ ratio: 1 });
    await expect(page.getByTestId(foot)).toBeInViewport({ ratio: 1 });
  };
  await page.getByTestId('save-as-button').click();
  await page.getByTestId('save-as-row-search').click();
  await page.getByTestId('save-as-name').fill('All E2E');
  await expect(page.getByTestId('save-as-matches')).toHaveText('5 products match on this device');
  await expectFootStays('save-as-add', 'save-as-matches');
  await page.getByTestId('save-as-add').click();
  const saved = page.getByTestId('saved-filter-0');
  await saved.click({ button: 'right' });
  await page.getByTestId('saved-filter-edit').click();
  await expectFootStays('edit-quick-filter-done', 'edit-quick-filter-matches');
  await page.getByTestId('edit-quick-filter-done').click();
  await saved.click({ button: 'right' });
  await page.getByTestId('saved-filter-remove').click();
  await page.getByTestId('delete-quick-filter-confirm').click();
  await expect(saved).toHaveCount(0);
});
