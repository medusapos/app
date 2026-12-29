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

test("the browser's Back asks before text typed in a customer's form is lost", async ({ page }) => {
  const email = `ada-${crypto.randomUUID()}@example.com`;
  const id = await createAdminCustomer(await adminToken(), email, 'Ada', 'Lovelace');
  await signIn(page);
  const editor = page.getByTestId('customer-editor'), question = page.getByTestId('customer-discard');
  const phone = editor.getByPlaceholder('Phone number');
  const openCustomer = async () => {
    await openArea(page, 'Customers');
    await page.getByTestId('customers-search').fill(email);
    await page.getByTestId(`customer-row-${id}-open`).click();
  };
  const place = () => page.evaluate(() => (window as unknown as { navigation: { currentEntry: { index: number } } }).navigation.currentEntry.index);
  // Typed text adds a step of its own; a Back sent before the browser has it would leave the page instead.
  const type = async () => {
    const at = await place();
    await phone.fill('+44 20 7946 0000');
    await expect.poll(place).toBe(at + 1);
  };
  const asks = async (at: RegExp) => {
    await page.goBack();
    await page.waitForTimeout(500);
    await expect(question).toContainText('Discard changes?');
    await expect(phone).toHaveValue('+44 20 7946 0000');
    await expect(page).toHaveURL(at);
  };
  const closesForGood = async () => {
    await expect(editor).toHaveCount(0);
    await page.waitForTimeout(500); // Lets the app take its steps back, as above.
    await expect(editor).toHaveCount(0);
    await expect(page).toHaveURL(/\/customers$/);
    await page.goBack();
    await expect(page.getByPlaceholder(productSearchPlaceholder)).toBeVisible();
  };
  await openCustomer();
  await type();
  await asks(/\?customerId=/);
  await question.getByRole('button', { name: 'Keep editing', exact: true }).click();
  await asks(/\?customerId=/);
  await question.getByRole('button', { name: 'Discard', exact: true }).click();
  await closesForGood();
  await openCustomer();
  await type();
  await editor.getByTestId('customer-save').click();
  await closesForGood();
  await openArea(page, 'Customers');
  await page.getByTestId('customers-add').click();
  await type();
  await asks(/\/customers$/);
  await question.getByRole('button', { name: 'Discard', exact: true }).click();
  await closesForGood();
});
