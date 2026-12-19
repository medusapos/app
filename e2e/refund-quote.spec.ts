import { expect, type Page } from '@playwright/test';
import {
  adminToken, backend, captureCommands, expectSalesSynced, inventoryLevel, openArea, sellBySku, setInventoryLevel, signIn, test,
} from './helpers';

test.use({ viewport: { width: 1280, height: 800 } });

type RefundPayload = { totalMinor: number; clientRefundId: string };
const quoteRoute = `${backend}/tally/v1/orders/*/refund-quote`;
const minorOf = (text: string | null) => Number((text ?? '').replace(/\D/g, ''));
// REFUND_FIGURE_CHANGED in apps/expo/components/order-refund-modal.tsx
const figureChanged = "The store's figure changed. Check the new figure and confirm again.";

async function openNewestSale(page: Page) {
  await openArea(page, 'Orders');
  await page.getByRole('button', { name: /^Open order / }).first().click();
  const sheet = page.getByTestId('order-detail-sheet');
  await expect(sheet.getByTestId('order-detail')).toBeVisible();
  return sheet;
}

test("the till shows and sends the store's figure, never the estimate", async ({ page }) => {
  const token = await adminToken();
  const start = await inventoryLevel(token, 'E2E-1');
  const refunds = captureCommands<RefundPayload>(page, 'order.refund');
  try {
    await signIn(page);
    await sellBySku(page, ['E2E-1', 'E2E-1'], 'exact');
    await expectSalesSynced(page);
    const sheet = await openNewestSale(page);
    await sheet.getByTestId('order-detail-refund').click();
    const modal = page.getByTestId('refund-modal');
    const quotes: Promise<{ totalMinor: number }>[] = [];
    await page.route(quoteRoute, async route => {
      await page.waitForTimeout(1_500);
      await route.continue();
    });
    page.on('response', response => {
      if (response.request().method() === 'POST' && response.url().endsWith('/refund-quote')) quotes.push(response.json());
    });

    await modal.locator('[data-testid^="refund-qty-"]').first().getByText('+', { exact: true }).click();
    await modal.getByTestId('refund-reason').fill('e2e refund one unit');
    await expect(modal.getByTestId('refund-estimate-label')).toBeVisible();
    await expect(modal.getByTestId('refund-submit')).toHaveAttribute('aria-disabled', 'true');
    expect(refunds).toHaveLength(0);
    await page.screenshot({ path: test.info().outputPath('quote-loading.png') });

    await expect(modal.getByTestId('refund-estimate-label')).toHaveCount(0);
    expect(quotes.length).toBeGreaterThan(0);
    const { totalMinor } = await quotes[quotes.length - 1];
    expect(minorOf(await modal.getByTestId('refund-total').textContent())).toBe(totalMinor);
    await page.screenshot({ path: test.info().outputPath('quote-ready.png') });

    await modal.getByTestId('refund-submit').click();
    await modal.getByTestId('refund-confirm').click();
    await expect(modal).toHaveCount(0);
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toMatchObject({ payload: { totalMinor }, status: 'applied' });
  } finally {
    const now = await inventoryLevel(token, 'E2E-1');
    if (now.stockedQuantity !== start.stockedQuantity) await setInventoryLevel(token, start.inventoryItemId, start.locationId, start.stockedQuantity);
  }
});

test('a stale figure is requoted and confirmed again', async ({ page }) => {
  const token = await adminToken();
  const start = await inventoryLevel(token, 'E2E-1');
  const refunds = captureCommands<RefundPayload>(page, 'order.refund');
  try {
    await signIn(page);
    await sellBySku(page, ['E2E-1', 'E2E-1'], 'exact');
    await expectSalesSynced(page);
    const sheet = await openNewestSale(page);
    await sheet.getByTestId('order-detail-refund').click();
    const modal = page.getByTestId('refund-modal');
    let requests = 0;
    let staleMinor: number | undefined;
    let realMinor: number | undefined;
    await page.route(quoteRoute, async route => {
      const first = ++requests === 1;
      const response = await route.fetch();
      const quote = await response.json();
      if (first) {
        staleMinor = quote.totalMinor - 1;
        return route.fulfill({ response, json: { ...quote, totalMinor: staleMinor } });
      }
      realMinor = quote.totalMinor;
      await route.fulfill({ response });
    });

    await modal.locator('[data-testid^="refund-qty-"]').first().getByText('+', { exact: true }).click();
    await modal.getByTestId('refund-reason').fill('e2e refund one unit');
    await expect(modal.getByTestId('refund-estimate-label')).toHaveCount(0);
    await modal.getByTestId('refund-submit').click();
    await modal.getByTestId('refund-confirm').click();
    await expect(modal.getByTestId('refund-error')).toHaveText(figureChanged);
    await expect.poll(async () => minorOf(await modal.getByTestId('refund-total').textContent()) === realMinor
      && await modal.getByTestId('refund-estimate-label').count() === 0).toBe(true);
    await page.screenshot({ path: test.info().outputPath('quote-figure-changed.png') });

    await modal.getByTestId('refund-submit').click();
    await modal.getByTestId('refund-confirm').click();
    await expect(modal).toHaveCount(0);
    expect(refunds).toHaveLength(2);
    expect(refunds[0]).toMatchObject({ payload: { totalMinor: staleMinor }, code: 'amount_mismatch' });
    expect(refunds[1]).toMatchObject({ payload: { totalMinor: realMinor }, status: 'applied' });
    expect(refunds[0].payload.clientRefundId).toBeTruthy();
    expect(refunds[1].payload.clientRefundId).toBe(refunds[0].payload.clientRefundId);
    expect(refunds[1].id).not.toBe(refunds[0].id);
  } finally {
    const now = await inventoryLevel(token, 'E2E-1');
    if (now.stockedQuantity !== start.stockedQuantity) await setInventoryLevel(token, start.inventoryItemId, start.locationId, start.stockedQuantity);
  }
});

test('quote refusal, failure with Retry, and stock-only render', async ({ page }) => {
  const token = await adminToken();
  const start = await inventoryLevel(token, 'E2E-1');
  const refunds = captureCommands<RefundPayload>(page, 'order.refund');
  try {
    await signIn(page);
    await sellBySku(page, ['E2E-1'], 'exact');
    await expectSalesSynced(page);
    const sheet = await openNewestSale(page);
    const openRefund = sheet.getByTestId('order-detail-refund');
    const modal = page.getByTestId('refund-modal');
    const plus = modal.locator('[data-testid^="refund-qty-"]').first().getByText('+', { exact: true });
    const reason = modal.getByTestId('refund-reason');

    // Each opening gets a new clientRefundId and an empty selection cache.
    await openRefund.click();
    const message = 'Only 1 unit is left to refund.';
    await page.route(quoteRoute, route => route.fulfill({ status: 200, json: { ok: false, code: 'quantity_exceeds', message } }));
    await plus.click();
    await reason.fill('e2e refund one unit');
    await expect(modal.getByTestId('refund-quote-refused')).toContainText(message);
    await expect(modal.getByTestId('refund-submit')).toHaveAttribute('aria-disabled', 'true');
    await page.screenshot({ path: test.info().outputPath('quote-refused.png') });
    await page.unroute(quoteRoute);
    await modal.getByTestId('refund-cancel').click();
    await expect(modal).toHaveCount(0);

    await openRefund.click();
    await page.route(quoteRoute, route => route.fulfill({ status: 500 }));
    await plus.click();
    await reason.fill('e2e refund one unit');
    await expect(modal.getByTestId('refund-quote-failed')).toBeVisible();
    await expect(modal.getByTestId('refund-quote-retry')).toBeVisible();
    await page.screenshot({ path: test.info().outputPath('quote-failed.png') });
    await page.unroute(quoteRoute);
    await modal.getByTestId('refund-quote-retry').click();
    await expect(modal.getByTestId('refund-estimate-label')).toHaveCount(0);
    await expect(modal.getByTestId('refund-quote-failed')).toHaveCount(0);
    await modal.getByTestId('refund-cancel').click();
    await expect(modal).toHaveCount(0);

    await openRefund.click();
    await page.route(quoteRoute, async route => {
      const response = await route.fetch();
      const quote = await response.json();
      const lines = quote.lines.map((line: object) => ({ ...line, stockOnly: true, netMinor: 0, taxMinor: 0 }));
      await route.fulfill({ response, json: { ...quote, lines, totalMinor: 0 } });
    });
    await plus.click();
    await reason.fill('e2e refund one unit');
    await expect(modal.getByTestId('refund-stock-only')).toBeVisible();
    await page.screenshot({ path: test.info().outputPath('quote-stock-only.png') });
    await modal.getByTestId('refund-cancel').click();
    await expect(modal).toHaveCount(0);
    expect(refunds).toHaveLength(0);
  } finally {
    const now = await inventoryLevel(token, 'E2E-1');
    if (now.stockedQuantity !== start.stockedQuantity) await setInventoryLevel(token, start.inventoryItemId, start.locationId, start.stockedQuantity);
  }
});
