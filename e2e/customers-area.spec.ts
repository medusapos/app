import { expect } from '@playwright/test';
import { adminToken, backend, createAdminCustomer, expectSwitchThumbInTrack, openArea, signIn, test } from './helpers';

test('the Customers area finds and edits a customer', async ({ page }) => {
  const token = await adminToken();
  const email = `edited-${crypto.randomUUID()}@example.com`;
  const id = await createAdminCustomer(token, email, 'Ada', 'Lovelace');
  await signIn(page);
  await openArea(page, 'Customers');
  await page.getByTestId('customers-search').fill(email);
  await page.getByLabel(`Ada Lovelace, ${email}`, { exact: true }).getByTestId(`customer-row-${id}-open`).click();
  await page.getByPlaceholder('Phone number').fill('+44 20 7946 0000');
  await page.getByTestId('customer-save').click();
  await expect(page.getByLabel(`Ada Lovelace, ${email}, +44 20 7946 0000`, { exact: true })).toBeVisible();
  const response = await fetch(`${backend}/admin/customers/${id}`, { headers: { Authorization: `Bearer ${token}` } });
  expect(response.ok, await response.clone().text()).toBeTruthy();
  const { customer } = await response.json();
  expect(customer.phone).toBe('+44 20 7946 0000');
});

test('the Customers area says a customer deleted in Medusa is gone, and drops the row', async ({ page }) => {
  const token = await adminToken();
  const email = `gone-${crypto.randomUUID()}@example.com`;
  const id = await createAdminCustomer(token, email, 'Ada', 'Lovelace');
  await signIn(page);
  await openArea(page, 'Customers');
  await page.getByTestId('customers-search').fill(email);
  await page.getByTestId(`customer-row-${id}-open`).click();
  const editor = page.getByTestId('customer-editor'), phone = editor.getByPlaceholder('Phone number');
  await phone.fill('+44 20 7946 0000');
  const deleted = await fetch(`${backend}/admin/customers/${id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
  expect(deleted.ok, await deleted.clone().text()).toBeTruthy();
  await editor.getByTestId('customer-save').click();
  await expect(editor.getByRole('alert')).toHaveText('This customer is no longer in the store.');
  await expect(phone).toHaveValue('+44 20 7946 0000');
  await editor.getByTestId('customer-close').click();
  await page.getByTestId('customer-discard').getByRole('button', { name: 'Discard', exact: true }).click();
  await expect(editor).toHaveCount(0);
  await expect(page.getByTestId(`customer-row-${id}`)).toHaveCount(0);
  await expect(page.getByTestId('customers-count')).toHaveText('Showing 0 of 0');
});

test('the Customers area adds a customer', async ({ page }) => {
  const token = await adminToken();
  const email = `created-${crypto.randomUUID()}@example.com`;
  await signIn(page);
  await openArea(page, 'Customers');
  await page.getByTestId('customers-add').click();
  await expect(page.getByText('Addresses and other optional details', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Address line 1', { exact: true })).not.toBeVisible();
  await page.getByPlaceholder('email@example.com').fill(email);
  await page.getByPlaceholder('First name').fill('Nia');
  await page.getByTestId('customer-save').click();
  await expect(page.getByTestId('customer-saved-toast')).toHaveText('Nia saved');
  await expect(page.getByLabel(`Nia, ${email}`, { exact: true })).toBeVisible();
  const response = await fetch(`${backend}/admin/customers?q=${encodeURIComponent(email)}`, { headers: { Authorization: `Bearer ${token}` } });
  expect(response.ok, await response.clone().text()).toBeTruthy();
  const { customers } = await response.json();
  expect(customers).toHaveLength(1);
  expect(customers[0]).toMatchObject({ email, first_name: 'Nia' });
});

test('the Customers area says a duplicate email is taken (R2)', async ({ page }) => {
  const token = await adminToken();
  const email = `dup-${crypto.randomUUID()}@example.com`;
  await createAdminCustomer(token, email, 'Ada', 'Lovelace');
  await signIn(page);
  await openArea(page, 'Customers');
  await page.getByTestId('customers-add').click();
  await page.getByPlaceholder('email@example.com').fill(email);
  await page.getByPlaceholder('First name').fill('Nia');
  await page.getByTestId('customer-save').click();
  await expect(page.getByText('A customer with this email already exists. Find them with the customer search.', { exact: true })).toBeVisible();
  await expect(page.getByText("Couldn't save the customer. Try again.", { exact: true })).not.toBeVisible();
  await expect(page.getByText(/has_account/)).toHaveCount(0);
});

test('the Customers area adds a customer with a billing address', async ({ page }) => {
  const token = await adminToken();
  const email = `billing-${crypto.randomUUID()}@example.com`;
  await signIn(page);
  await openArea(page, 'Customers');
  await page.getByTestId('customers-add').click();
  await page.getByPlaceholder('email@example.com').fill(email);
  await page.getByPlaceholder('First name').fill('Nia');
  await page.getByTestId('customer-add-billing').click();
  await page.getByLabel('Address line 1', { exact: true }).fill('1 Market St');
  await page.getByLabel('City', { exact: true }).fill('Leeds');
  await page.getByLabel('Postal code', { exact: true }).fill('LS1 1AA');
  await page.getByTestId('customer-billing-country').click();
  await page.getByTestId('customer-billing-country-search').fill('gb');
  await page.getByTestId('customer-billing-country-GB').click();
  await page.getByTestId('customer-save').click();
  await expect(page.getByTestId('customer-editor')).not.toBeVisible();
  await expect(page.getByLabel(`Nia, ${email}`, { exact: true })).toBeVisible();
  const response = await fetch(`${backend}/admin/customers?q=${encodeURIComponent(email)}&fields=*addresses`, { headers: { Authorization: `Bearer ${token}` } });
  expect(response.ok, await response.clone().text()).toBeTruthy();
  const { customers } = await response.json();
  expect(customers).toHaveLength(1);
  expect(customers[0].addresses).toHaveLength(1);
  expect(customers[0].addresses[0]).toMatchObject({ is_default_billing: true, first_name: 'Nia', address_1: '1 Market St',
    city: 'Leeds', postal_code: 'LS1 1AA', country_code: 'gb' });
});

test('the Customers area edits a stored billing address in place', async ({ page }) => {
  const token = await adminToken();
  const email = `billing-edit-${crypto.randomUUID()}@example.com`;
  const id = await createAdminCustomer(token, email, 'Ada', 'Lovelace');
  const created = await fetch(`${backend}/admin/customers/${id}/addresses`, { method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ first_name: 'Ada', address_1: '1 Old St', city: 'London', postal_code: 'N1 1AA',
      country_code: 'gb', is_default_billing: true }) });
  expect(created.ok, await created.clone().text()).toBeTruthy();
  const before = await fetch(`${backend}/admin/customers/${id}?fields=*addresses`, { headers: { Authorization: `Bearer ${token}` } });
  expect(before.ok, await before.clone().text()).toBeTruthy();
  const { customer: initial } = await before.json();
  expect(initial.addresses).toHaveLength(1);
  const addressId = initial.addresses[0].id;
  await signIn(page);
  await openArea(page, 'Customers');
  await page.getByTestId('customers-search').fill(email);
  await page.getByLabel(`Ada Lovelace, ${email}`, { exact: true }).getByTestId(`customer-row-${id}-open`).click();
  await expect(page.getByLabel('Address line 1', { exact: true })).toHaveValue('1 Old St');
  await page.getByLabel('City', { exact: true }).fill('Leeds');
  await page.getByTestId('customer-save').click();
  await expect(page.getByTestId('customer-editor')).not.toBeVisible();
  const response = await fetch(`${backend}/admin/customers/${id}?fields=*addresses`, { headers: { Authorization: `Bearer ${token}` } });
  expect(response.ok, await response.clone().text()).toBeTruthy();
  const { customer } = await response.json();
  expect(customer.addresses).toHaveLength(1);
  expect(customer.addresses[0]).toMatchObject({ id: addressId, city: 'Leeds', address_1: '1 Old St', first_name: 'Ada' });
});

test('the Customers settings sheet hides the Email column, and the choice survives a reload', async ({ page }) => {
  const token = await adminToken();
  const email = `columns-${crypto.randomUUID()}@example.com`;
  const id = await createAdminCustomer(token, email, 'Ada', 'Lovelace');
  await signIn(page);
  await openArea(page, 'Customers');
  await page.getByTestId('customers-search').fill(email);
  await expect(page.getByTestId(`customer-cell-${id}-email`)).toBeVisible();
  await page.getByTestId('customers-settings-button').click();
  await page.getByTestId('customers-settings-column-email').click();
  await expect(page.getByTestId('customers-settings-column-email')).toHaveAttribute('aria-checked', 'false');
  await page.getByTestId('customers-settings-close').click();
  await expect(page.getByTestId('customers-settings-sheet')).not.toBeVisible();
  await expect(page.getByTestId(`customer-cell-${id}-first`)).toBeVisible();
  await expect(page.getByTestId(`customer-cell-${id}-email`)).toHaveCount(0);
  await page.reload();
  await openArea(page, 'Customers');
  await page.getByTestId('customers-search').fill(email);
  await expect(page.getByTestId(`customer-cell-${id}-first`)).toBeVisible();
  await expect(page.getByTestId(`customer-cell-${id}-email`)).toHaveCount(0);
});

test('the Customers table shows a billing address until hidden in settings', async ({ page }) => {
  const token = await adminToken();
  const email = `billing-column-${crypto.randomUUID()}@example.com`;
  const id = await createAdminCustomer(token, email, 'Ada', 'Lovelace');
  const response = await fetch(`${backend}/admin/customers/${id}/addresses`, { method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ first_name: 'Ada', last_name: 'Lovelace', company: 'Analytical Engines', address_1: "12 St James's Square",
      city: 'London', postal_code: 'SW1Y 4JH', country_code: 'gb', is_default_billing: true }) });
  expect(response.ok, await response.clone().text()).toBeTruthy();
  await signIn(page);
  await openArea(page, 'Customers');
  await page.getByTestId('customers-search').fill(email);
  const cell = page.getByTestId(`customer-cell-${id}-billing`);
  await expect(cell).toContainText('Analytical Engines');
  await expect(cell).toContainText('SW1Y 4JH London');
  await expect(cell).toContainText('GB');
  const settings = page.getByTestId('customers-settings-button');
  const toggle = page.getByTestId('customers-settings-column-billing');
  const close = page.getByTestId('customers-settings-close');
  await settings.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await close.click();
  await expect(cell).toHaveCount(0);
  await settings.click();
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await close.click();
});

test('the Customers settings sheet starts with a Date created column that sorts and can be hidden', async ({ page }) => {
  const token = await adminToken();
  const email = `created-${crypto.randomUUID()}@example.com`;
  const id = await createAdminCustomer(token, email, 'Ada', 'Lovelace');
  await signIn(page);
  await openArea(page, 'Customers');
  await page.getByTestId('customers-search').fill(email);
  await expect(page.getByTestId(`customer-cell-${id}-email`)).toBeVisible();
  const cell = page.getByTestId(`customer-cell-${id}-created`);
  const sort = page.getByTestId('customers-sort-createdAt');
  await expect(cell).toBeVisible();
  await expect(cell).toHaveText('Today');
  await expect(sort).toBeVisible();
  const settings = page.getByTestId('customers-settings-button');
  const toggle = page.getByTestId('customers-settings-column-createdAt');
  const close = page.getByTestId('customers-settings-close');
  await settings.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await close.click();
  await expect(cell).toHaveCount(0);
  await expect(sort).toHaveCount(0);
  await settings.click();
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await close.click();
  await expect(cell).toBeVisible();
});

test('the Customers table opens by Last name ascending, a header tap reverses and a second restores', async ({ page }) => {
  const token = await adminToken();
  const uuid = crypto.randomUUID();
  const young = await createAdminCustomer(token, `sort-a-${uuid}@example.com`, 'Ada', 'Young');
  const abbott = await createAdminCustomer(token, `sort-b-${uuid}@example.com`, 'Zoe', 'Abbott');
  await signIn(page);
  await openArea(page, 'Customers');
  await page.getByTestId('customers-search').fill(uuid);
  await expect(page.getByTestId(`customer-row-${young}`)).toBeVisible();
  await expect(page.getByTestId(`customer-row-${abbott}`)).toBeVisible();
  const rows = page.locator('[role="row"] > [data-testid^="customer-row-"]');
  const header = page.getByTestId('customers-sort-lastName');
  await expect(header.getByTestId('customers-sort-lastName-asc')).toBeVisible();
  await expect(rows).toHaveCount(2);
  await expect.poll(() => rows.evaluateAll((els) => els.map((el) => el.getAttribute('data-testid'))))
    .toEqual([`customer-row-${abbott}`, `customer-row-${young}`]);
  await header.click();
  await expect(header.getByTestId('customers-sort-lastName-desc')).toBeVisible();
  await expect.poll(() => rows.evaluateAll((els) => els.map((el) => el.getAttribute('data-testid'))))
    .toEqual([`customer-row-${young}`, `customer-row-${abbott}`]);
  await header.click();
  await expect(header.getByTestId('customers-sort-lastName-asc')).toBeVisible();
  await expect.poll(() => rows.evaluateAll((els) => els.map((el) => el.getAttribute('data-testid'))))
    .toEqual([`customer-row-${abbott}`, `customer-row-${young}`]);
});

test('the Customers settings sheet\'s switch thumbs sit inside their tracks, at the start off and the end on', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page);
  await openArea(page, 'Customers');
  await page.getByTestId('customers-settings-button').click();
  const switches = page.getByTestId(/^customers-settings-column-/);
  await expect(switches.first()).toBeVisible();
  for (const sw of await switches.all()) {
    const was = (await sw.getAttribute('aria-checked')) === 'true';
    await expectSwitchThumbInTrack(sw);
    await sw.click();
    await expect(sw).toHaveAttribute('aria-checked', String(!was));
    await expectSwitchThumbInTrack(sw);
    await sw.click();
    await expect(sw).toHaveAttribute('aria-checked', String(was));
    await expectSwitchThumbInTrack(sw);
  }
  await page.getByTestId('customers-settings-close').click();
  await expect(page.getByTestId('customers-settings-sheet')).not.toBeVisible();
});

test('on a phone the Customers area lists rows, not a wide table, and a row opens the editor', async ({ page }) => {
  const token = await adminToken();
  const email = `phone-${crypto.randomUUID()}@example.com`;
  const id = await createAdminCustomer(token, email, 'Ada', 'Lovelace');
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page);
  await openArea(page, 'Customers');
  await page.getByTestId('customers-search').fill(email);
  const row = page.getByTestId('customers-phone-list').getByTestId(`customer-row-${id}`);
  await expect(row).toBeVisible();
  await expect(row).toContainText('Ada Lovelace');
  await expect(row).toContainText(email);
  await expect(page.getByTestId('customers-table')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  const box = await row.boundingBox();
  expect(box && box.x >= 0 && box.x + box.width <= 390).toBe(true);
  await row.click();
  await expect(page.getByTestId('customer-editor')).toBeVisible();
});

test('on a 360 × 740 phone Save stays in view while both customer addresses scroll', async ({ page }) => {
  const email = `footer-${crypto.randomUUID()}@example.com`;
  const id = await createAdminCustomer(await adminToken(), email, 'Ada', 'Lovelace');
  await page.setViewportSize({ width: 360, height: 740 });
  await signIn(page);
  await openArea(page, 'Customers');
  await page.getByTestId('customers-search').fill(email);
  await page.getByTestId(`customer-row-${id}`).click();
  await page.getByTestId('customer-add-billing').click();
  await page.getByTestId('customer-add-shipping').click();
  await page.getByTestId('customer-shipping-different').click();
  const scroll = page.getByTestId('customer-form-scroll');
  const save = page.getByTestId('customer-save');
  await scroll.evaluate(el => { el.scrollTop = 0; });
  await expect(save).toBeInViewport({ ratio: 1 });
  await expect(async () => {
    await scroll.evaluate(el => { el.scrollTop = el.scrollHeight; });
    expect(await scroll.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
    expect(await scroll.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(1);
    await expect(save).toBeInViewport({ ratio: 1, timeout: 500 });
  }).toPass({ timeout: 10_000 });
});
