import { expect } from '@playwright/test';
import { addE2E1, adminToken, backend, captureCommands, expectSalesSynced, ordersByClientId, signIn, tenderCash, test } from './helpers';
import { appliedResponse, saleResults } from './helpers';

// OrderCreatePayload v5: charges are fees/shipping; custom items are lines[].custom.
type Sale = { clientOrderId: string; totalMinor: number;
  fees?: { name: string; amountMinor: number; amountIncludesTax?: boolean }[];
  shipping?: { name: string; amountMinor: number; amountIncludesTax?: boolean }[];
  lines: { variantId?: string; custom?: { name: string }; quantity: number; unitPriceMinor: number }[] };

test('a sale with a fee, shipping and a custom item reaches Medusa once at the till\'s total, with the shipping as a shipping method', async ({ page }) => {
  const token = await adminToken();
  const commands = captureCommands<Sale>(page);
  await signIn(page);
  await addE2E1(page);
  for (const [kind, name, amount] of [
    ['Add Fee', 'Gift wrap', '2.00'], ['Add Shipping', 'Local delivery', '4.95'], ['Add Miscellaneous Product', 'Engraving', '3.00'],
  ]) {
    await page.getByTestId('cart-add-menu').click();
    await page.getByRole('menuitem', { name: kind, exact: true }).click();
    const form = page.getByTestId('charge-form');
    const nameLabels: Record<string, string> = {
      'Add Fee': 'Fee Name', 'Add Shipping': 'Shipping Method Title', 'Add Miscellaneous Product': 'Name',
    };
    await form.getByLabel(nameLabels[kind], { exact: true }).fill(name);
    await form.getByLabel('Amount', { exact: true }).fill(amount);
    await form.getByRole('button', { name: 'Add to Cart', exact: true }).click();
  }
  const tillTotal = page.getByTestId('cart-checkout');
  const totalMinor = Math.round(Number((await tillTotal.textContent())!.match(/(\d+\.\d{2})\D*$/)![1]) * 100);
  await page.getByTestId('cart-checkout').click();
  await tenderCash(page, totalMinor / 100);
  const applied = appliedResponse(page);
  await page.getByRole('button', { name: 'Complete sale', exact: true }).click();
  await expect(page.getByLabel(/^Gift wrap: \D*2\.00$/)).toBeVisible();
  await expect(page.getByLabel(/^Local delivery: \D*4\.95$/)).toBeVisible();
  const receiptTotal = page.getByLabel(/^Total: /);
  await expect(receiptTotal).toBeVisible();
  expect(Math.round(Number((await receiptTotal.getAttribute('aria-label'))!.match(/(\d+\.\d{2})\D*$/)![1]) * 100)).toBe(totalMinor);
  const results = await saleResults(await applied);
  expect(results).toHaveLength(1);
  expect(results[0].status).toBe('applied');
  expect(results[0].warnings).toBeUndefined();
  await page.getByRole('button', { name: 'New sale', exact: true }).click();
  await page.reload();
  await expectSalesSynced(page);
  expect(commands).toHaveLength(1);
  const [{ id, version, payload }] = commands;
  expect(version).toBe(5);
  expect(payload.totalMinor).toBe(totalMinor);
  expect(results.filter((result: { id: string }) => result.id === id)).toEqual([
    expect.objectContaining({ status: 'applied', serverRefs: expect.objectContaining({ totalMinor }) }),
  ]);
  expect(payload.fees).toEqual([expect.objectContaining({ name: 'Gift wrap', amountMinor: 200 })]);
  // Row 3 (#828): Add Fee has no switch, so the fee keeps the order's mode and sends no amountIncludesTax.
  expect(payload.fees![0]).not.toHaveProperty('amountIncludesTax');
  expect(payload.shipping).toEqual([expect.objectContaining({ name: 'Local delivery', amountMinor: 495 })]);
  expect(payload.lines.filter((line) => line.custom)).toEqual([
    expect.objectContaining({ custom: expect.objectContaining({ name: 'Engraving' }), quantity: 1, unitPriceMinor: 300 }),
  ]);
  const orders = (await ordersByClientId(token)).filter((order) => order.metadata.tally_client_id === payload.clientOrderId);
  expect(orders).toHaveLength(1);
  expect(Math.round(orders[0].total * 100)).toBe(totalMinor);
  const response = await fetch(`${backend}/admin/orders/${orders[0].id}?fields=id,total,items.title,items.variant_id,items.quantity,items.is_tax_inclusive,shipping_methods.name,shipping_methods.amount`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(response.ok, await response.clone().text()).toBeTruthy();
  const { order } = await response.json() as { order: { total: number;
    shipping_methods: { name: string; amount: number }[];
    items: { title: string; variant_id: string | null; quantity: number; is_tax_inclusive: boolean }[] } };
  expect(Math.round(order.total * 100)).toBe(totalMinor);
  expect(order.shipping_methods).toHaveLength(1);
  expect(order.shipping_methods[0].name).toBe('Local delivery');
  expect(Math.round(order.shipping_methods[0].amount * 100)).toBe(495);
  expect(order.items).toHaveLength(3);
  expect(order.items.filter((item) => item.variant_id === null)).toEqual(expect.arrayContaining([
    expect.objectContaining({ title: 'Gift wrap', variant_id: null, quantity: 1 }),
    expect.objectContaining({ title: 'Engraving', variant_id: null, quantity: 1 }),
  ]));
  expect(order.items.filter((item) => item.variant_id !== null)).toEqual([
    expect.objectContaining({ title: 'E2E product 1', variant_id: expect.any(String), quantity: 1 }),
  ]);
  // Row 3 (#829): the fee keeps the exclusive order's mode in Medusa too.
  expect(order.items.find((item) => item.title === 'Gift wrap')).toEqual(expect.objectContaining({ is_tax_inclusive: false }));
});

// #828, row 315 (contract 15 chargeTaxMode): in the till's tax-exclusive region (DK 25%), an existing fee and shipping line
// edited to "Amount Includes Tax" go to order.create with amountIncludesTax and reach Medusa as tax-inclusive charges,
// at the till's total: E2E-1 2.00 × 1.25 + 1.19 + 5.95 = 9.64.
test('an edited fee and shipping switched to Amount Includes Tax reach Medusa tax-inclusive at the till\'s total', async ({ page }) => {
  const token = await adminToken();
  const commands = captureCommands<Sale>(page);
  await signIn(page);
  await addE2E1(page);
  for (const [kind, name, amount] of [['Add Fee', 'Gift wrap', '1.19'], ['Add Shipping', 'Courier', '5.95']]) {
    await page.getByTestId('cart-add-menu').click();
    await page.getByRole('menuitem', { name: kind, exact: true }).click();
    const form = page.getByTestId('charge-form');
    const nameLabels: Record<string, string> = { 'Add Fee': 'Fee Name', 'Add Shipping': 'Shipping Method Title' };
    await form.getByLabel(nameLabels[kind], { exact: true }).fill(name);
    await form.getByLabel('Amount', { exact: true }).fill(amount);
    await form.getByRole('button', { name: 'Add to Cart', exact: true }).click();
    await expect(form).toBeHidden();
    await page.getByRole('button', { name: `Edit total of ${name}`, exact: true }).click();
    await page.getByRole('button', { name: `Edit ${name}`, exact: true }).click();
    const includesTax = form.getByRole('switch', { name: 'Amount Includes Tax', exact: true });
    await expect(includesTax).toHaveAttribute('aria-checked', 'false');
    await includesTax.click();
    await expect(includesTax).toHaveAttribute('aria-checked', 'true');
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(form).toBeHidden();
  }
  const tillTotal = page.getByTestId('cart-checkout');
  await expect(tillTotal).toHaveText(/(^|\D)9\.64\D*$/);
  const totalMinor = 964;
  await tillTotal.click();
  await tenderCash(page, totalMinor / 100);
  const applied = appliedResponse(page);
  await page.getByRole('button', { name: 'Complete sale', exact: true }).click();
  const receiptTotal = page.getByLabel(/^Total: /);
  await expect(receiptTotal).toBeVisible();
  expect(Math.round(Number((await receiptTotal.getAttribute('aria-label'))!.match(/(\d+\.\d{2})\D*$/)![1]) * 100)).toBe(totalMinor);
  const results = await saleResults(await applied);
  expect(results).toHaveLength(1);
  expect(results[0].status).toBe('applied');
  expect(results[0].warnings).toBeUndefined();
  await page.getByRole('button', { name: 'New sale', exact: true }).click();
  await page.reload();
  await expectSalesSynced(page);
  expect(commands).toHaveLength(1);
  const [{ id, payload }] = commands;
  expect(payload.totalMinor).toBe(totalMinor);
  expect(results.filter((result: { id: string }) => result.id === id)).toEqual([
    expect.objectContaining({ status: 'applied', serverRefs: expect.objectContaining({ totalMinor }) }),
  ]);
  expect(payload.fees).toEqual([expect.objectContaining({ name: 'Gift wrap', amountMinor: 119, amountIncludesTax: true })]);
  expect(payload.shipping).toEqual([expect.objectContaining({ name: 'Courier', amountMinor: 595, amountIncludesTax: true })]);
  const orders = (await ordersByClientId(token)).filter((order) => order.metadata.tally_client_id === payload.clientOrderId);
  expect(orders).toHaveLength(1);
  const fields = 'id,total,items.title,items.variant_id,items.is_tax_inclusive,items.unit_price,shipping_methods.name,shipping_methods.is_tax_inclusive,shipping_methods.amount';
  const response = await fetch(`${backend}/admin/orders/${orders[0].id}?fields=${fields}`, { headers: { Authorization: `Bearer ${token}` } });
  expect(response.ok, await response.clone().text()).toBeTruthy();
  const { order } = await response.json() as { order: { total: number;
    shipping_methods: { name: string; is_tax_inclusive: boolean; amount: number }[];
    items: { title: string; variant_id: string | null; is_tax_inclusive: boolean; unit_price: number }[] } };
  expect(Math.round(order.total * 100)).toBe(totalMinor);
  const fee = order.items.filter((item) => item.variant_id === null);
  expect(fee).toHaveLength(1);
  expect(fee[0]).toEqual(expect.objectContaining({ title: 'Gift wrap', is_tax_inclusive: true }));
  expect(Math.round(fee[0].unit_price * 100)).toBe(119);
  expect(order.shipping_methods).toHaveLength(1);
  expect(order.shipping_methods[0]).toEqual(expect.objectContaining({ name: 'Courier', is_tax_inclusive: true }));
  expect(Math.round(order.shipping_methods[0].amount * 100)).toBe(595);
});

// row 411 (contract 15 chargeTaxMode): a fee and shipping switched to Amount Includes Tax in the Add form itself
// reach Medusa as tax-inclusive charges at the till's total: E2E-1 2.00 × 1.25 + 1.19 + 5.95 = 9.64.
test('a fee and shipping added with Amount Includes Tax on reach Medusa tax-inclusive at the till\'s total', async ({ page }) => {
  const token = await adminToken();
  const commands = captureCommands<Sale>(page);
  await signIn(page);
  await addE2E1(page);
  for (const [kind, name, amount] of [['Add Fee', 'Gift wrap', '1.19'], ['Add Shipping', 'Courier', '5.95']]) {
    await page.getByTestId('cart-add-menu').click();
    await page.getByRole('menuitem', { name: kind, exact: true }).click();
    const form = page.getByTestId('charge-form');
    const nameLabels: Record<string, string> = { 'Add Fee': 'Fee Name', 'Add Shipping': 'Shipping Method Title' };
    await form.getByLabel(nameLabels[kind], { exact: true }).fill(name);
    await form.getByLabel('Amount', { exact: true }).fill(amount);
    const includesTax = form.getByRole('switch', { name: 'Amount Includes Tax', exact: true });
    await expect(includesTax).toHaveAttribute('aria-checked', 'false');
    await includesTax.click();
    await expect(includesTax).toHaveAttribute('aria-checked', 'true');
    await form.getByRole('button', { name: 'Add to Cart', exact: true }).click();
    await expect(form).toBeHidden();
  }
  const tillTotal = page.getByTestId('cart-checkout');
  await expect(tillTotal).toHaveText(/(^|\D)9\.64\D*$/);
  const totalMinor = 964;
  await tillTotal.click();
  await tenderCash(page, totalMinor / 100);
  const applied = appliedResponse(page);
  await page.getByRole('button', { name: 'Complete sale', exact: true }).click();
  const receiptTotal = page.getByLabel(/^Total: /);
  await expect(receiptTotal).toBeVisible();
  expect(Math.round(Number((await receiptTotal.getAttribute('aria-label'))!.match(/(\d+\.\d{2})\D*$/)![1]) * 100)).toBe(totalMinor);
  const results = await saleResults(await applied);
  expect(results).toHaveLength(1);
  expect(results[0].status).toBe('applied');
  expect(results[0].warnings).toBeUndefined();
  await page.getByRole('button', { name: 'New sale', exact: true }).click();
  await page.reload();
  await expectSalesSynced(page);
  expect(commands).toHaveLength(1);
  const [{ id, payload }] = commands;
  expect(payload.totalMinor).toBe(totalMinor);
  expect(results.filter((result: { id: string }) => result.id === id)).toEqual([
    expect.objectContaining({ status: 'applied', serverRefs: expect.objectContaining({ totalMinor }) }),
  ]);
  expect(payload.fees).toEqual([expect.objectContaining({ name: 'Gift wrap', amountMinor: 119, amountIncludesTax: true })]);
  expect(payload.shipping).toEqual([expect.objectContaining({ name: 'Courier', amountMinor: 595, amountIncludesTax: true })]);
  const orders = (await ordersByClientId(token)).filter((order) => order.metadata.tally_client_id === payload.clientOrderId);
  expect(orders).toHaveLength(1);
  const fields = 'id,total,items.title,items.variant_id,items.is_tax_inclusive,items.unit_price,shipping_methods.name,shipping_methods.is_tax_inclusive,shipping_methods.amount';
  const response = await fetch(`${backend}/admin/orders/${orders[0].id}?fields=${fields}`, { headers: { Authorization: `Bearer ${token}` } });
  expect(response.ok, await response.clone().text()).toBeTruthy();
  const { order } = await response.json() as { order: { total: number;
    shipping_methods: { name: string; is_tax_inclusive: boolean; amount: number }[];
    items: { title: string; variant_id: string | null; is_tax_inclusive: boolean; unit_price: number }[] } };
  expect(Math.round(order.total * 100)).toBe(totalMinor);
  const fee = order.items.filter((item) => item.variant_id === null);
  expect(fee).toHaveLength(1);
  expect(fee[0]).toEqual(expect.objectContaining({ title: 'Gift wrap', is_tax_inclusive: true }));
  expect(Math.round(fee[0].unit_price * 100)).toBe(119);
  expect(order.shipping_methods).toHaveLength(1);
  expect(order.shipping_methods[0]).toEqual(expect.objectContaining({ name: 'Courier', is_tax_inclusive: true }));
  expect(Math.round(order.shipping_methods[0].amount * 100)).toBe(595);
});
