import { expect } from '@playwright/test';
import { adminToken, createAdminCustomer, openArea, productSearchPlaceholder, signIn, test } from './helpers';

test.use({ viewport: { width: 1280, height: 800 } });
test("the browser's Back closes a customer and Forward restores them from the store", async ({ page }) => {
  const email = `ada-${crypto.randomUUID()}@example.com`;
  const id = await createAdminCustomer(await adminToken(), email, 'Ada', 'Lovelace');
  await signIn(page);
  await openArea(page, 'Customers');
  const search = page.getByTestId('customers-search');
  const query = 'ada';
  const row = page.getByLabel(`Ada Lovelace, ${email}`, { exact: true });
  const editor = page.getByTestId('customer-editor');
  const opened = async () => {
    await expect(editor.getByPlaceholder('email@example.com')).toHaveValue(email);
    await expect(page).toHaveURL(url => url.pathname === '/customers' && url.searchParams.get('customerId') === id);
  };
  const open = async () => {
    await row.getByTestId(`customer-row-${id}-open`).click();
    await opened();
  };
  const closed = async () => {
    await expect(editor).toHaveCount(0);
    await expect(page).toHaveURL(/\/customers$/);
  };
  await Promise.all([
    page.waitForResponse(response => new URL(response.url()).searchParams.get('q') === query &&
      response.request().method() === 'GET' && response.ok()),
    search.fill(query),
  ]);
  await expect(row).toBeVisible();
  let listReads = 0;
  page.on('request', request => {
    if (request.method() === 'GET' && new URL(request.url()).pathname === '/admin/customers') ++listReads;
  });
  await open();
  await page.goBack();
  await closed();
  await expect(search).toHaveValue(query);
  await expect(row).toBeVisible();
  const read = page.waitForResponse(response => response.url().endsWith(`/admin/customers/${id}`) &&
    response.request().method() === 'GET' && response.ok());
  await page.goForward();
  await read;
  await opened();

  await page.goBack();
  await closed();
  await open();
  await editor.getByTestId('customer-editor-x').click();
  await closed();
  // Both steps now read /customers. Let the app finish its own Back before pressing Back again.
  await page.waitForTimeout(500);
  expect(listReads).toBe(0);
  await page.goBack();
  await expect(page.getByPlaceholder(productSearchPlaceholder)).toBeVisible();

  await openArea(page, 'Customers');
  await search.fill(query);
  await open();
  await page.reload();
  await opened();
  await page.goBack();
  await closed();
});
