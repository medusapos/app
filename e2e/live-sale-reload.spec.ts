import { expect, type Page } from '@playwright/test';
import { addE2E1, adminToken, appliedResponse, backend, captureCommands, cartLineQuantity, completeSale, inventoryLevel, ordersByClientId, setInventoryLevel, signIn, test } from './helpers';

type Sale = { clientOrderId: string; totalMinor: number; payments: { method: string; amountMinor: number }[] };

async function hasStoredPartialPayment(page: Page): Promise<boolean> {
  return page.evaluate(async (base) => {
    const { docs } = await (window as unknown as {
      __medusaposDumpAppStore: (url: string) => Promise<{ docs: { drafts: { data: string }[] } }>;
    }).__medusaposDumpAppStore(base);
    return docs.drafts.some(({ data }) => {
      const { live, payments } = JSON.parse(data) as { live?: object; payments: { amountMinor: number }[] };
      return !!live && payments.some(leg => leg.amountMinor === 200);
    });
  }, backend);
}

test('a partly paid cash sale comes back after a reload with "Sale brought back", and completes once at the till\'s total', async ({ page }, testInfo) => {
  const token = await adminToken();
  const level = await inventoryLevel(token, 'E2E-1');
  const commands = captureCommands<Sale>(page);
  try {
    await signIn(page);
    await addE2E1(page);
    await addE2E1(page);
    const checkout = page.getByTestId('cart-checkout');
    await expect(checkout).toHaveText(/Checkout\D*5\.00$/);
    await checkout.click();
    const cash = page.getByTestId('tender-method-cash');
    await cash.click();
    const keypad = page.getByTestId('tender-keypad');
    const key = async (amount: string) => {
      await keypad.getByRole('button', { name: 'Clear', exact: true }).click();
      for (const digit of amount.replace(/\D/g, '')) await keypad.getByRole('button', { name: digit, exact: true }).click();
    };
    await key('2.00');
    const take = page.getByTestId('tender-take');
    await take.click();
    const expectRemaining = async () => {
      await expect(page.getByTestId('tender-headline')).toHaveText(/^Remaining/);
      await expect(page.getByTestId('tender-entry-amount')).toHaveText('€3.00');
    };
    await expectRemaining();
    await expect.poll(() => hasStoredPartialPayment(page), { timeout: 10_000 }).toBe(true);
    await page.reload();

    const restored = page.getByTestId('cart-restored');
    await expect(restored).toBeVisible();
    await expect(restored).toContainText('Sale brought back');
    await expect(cartLineQuantity(page, 'E2E product 1')).toHaveText('2');
    const screenshot = testInfo.outputPath('sale-brought-back.png');
    await restored.locator('..').screenshot({ path: screenshot });
    await testInfo.attach('sale-brought-back.png', { path: screenshot, contentType: 'image/png' });
    await page.getByTestId('cart-restored-dismiss').click();
    await expect(restored).toHaveCount(0);

    await checkout.click();
    await expectRemaining();
    await cash.click();
    await page.getByTestId('tender-quick-exact').click();
    const applied = appliedResponse(page);
    await take.click();
    await completeSale(page);
    // (a) The final take now shows the full total on the paid screen.
    await expect(page.getByLabel(/^Total: \D*5\.00$/)).toBeVisible();
    await applied;

    expect(commands).toHaveLength(1);
    const [{ payload }] = commands;
    expect(payload.totalMinor).toBe(500);
    expect(payload.payments).toEqual([
      expect.objectContaining({ method: 'cash', amountMinor: 200 }),
      expect.objectContaining({ method: 'cash', amountMinor: 300 }),
    ]);
    const orders = (await ordersByClientId(token)).filter(order => order.metadata.tally_client_id === payload.clientOrderId);
    expect(orders).toHaveLength(1);
    expect(orders[0].total).toBe(5);
  } finally {
    await setInventoryLevel(token, level.inventoryItemId, level.locationId, level.stockedQuantity);
  }
});

test('an unpaid sale comes back after a reload and completes once for exact cash', async ({ page }, testInfo) => {
  const token = await adminToken();
  const level = await inventoryLevel(token, 'E2E-1');
  const commands = captureCommands<Sale>(page);
  try {
    await signIn(page);
    await addE2E1(page);
    await addE2E1(page);
    await expect.poll(() => page.evaluate(async (base) => {
      const { docs } = await (window as unknown as {
        __medusaposDumpAppStore: (url: string) => Promise<{ docs: { drafts: { data: string }[] } }>;
      }).__medusaposDumpAppStore(base);
      return docs.drafts.some(draft => {
        const { live, payments, lineItems } = JSON.parse(draft.data) as {
          live?: object; payments: unknown[]; lineItems: { sku: string; quantity: number }[];
        };
        return !!live && payments.length === 0 && lineItems.some(line => line.sku === 'E2E-1' && line.quantity === 2);
      });
    }, backend), { timeout: 10_000 }).toBe(true);
    await page.reload();

    const quantity = cartLineQuantity(page, 'E2E product 1');
    await expect(quantity).toHaveText('2');
    // TallyUI shows "Sale brought back" only for a sale that already had a payment.
    await expect(page.getByTestId('cart-restored')).toHaveCount(0);
    const screenshot = testInfo.outputPath('unpaid-sale-after-reload.png');
    await page.screenshot({ path: screenshot });
    await testInfo.attach('unpaid-sale-after-reload.png', { path: screenshot, contentType: 'image/png' });

    await page.getByTestId('cart-checkout').click();
    await page.getByTestId('tender-method-cash').click();
    await page.getByTestId('tender-quick-exact').click();
    const applied = appliedResponse(page);
    await page.getByTestId('tender-take').click();
    await completeSale(page);
    // (a) The final take now shows the full total on the paid screen.
    await expect(page.getByLabel(/^Total: \D*5\.00$/)).toBeVisible();
    await applied;

    expect(commands).toHaveLength(1);
    const [{ payload }] = commands;
    expect(payload.totalMinor).toBe(500);
    expect(payload.payments).toEqual([expect.objectContaining({ method: 'cash', amountMinor: 500 })]);
    const orders = (await ordersByClientId(token)).filter(order => order.metadata.tally_client_id === payload.clientOrderId);
    expect(orders).toHaveLength(1);
    expect(orders[0].total).toBe(5);
  } finally {
    await setInventoryLevel(token, level.inventoryItemId, level.locationId, level.stockedQuantity);
  }
});
