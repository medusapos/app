import { expect, type Page, type Request } from '@playwright/test';
import { downloadedPdf, openArea, sellBySku, signIn, test } from './helpers';

// The Orders sheet's Receipt (DEMO-PARITY row 10.3): v2's reprint of a stored sale, through TallyUI's Receipt and its
// Print receipt, printing only the receipt. The sale's command is aborted, so it stays on the till and store stock is
// untouched.
test.use({ viewport: { width: 1280, height: 800 } });

test('JSON shows the sale under the same reference without RxDB internals', async ({ page }) => {
  await signIn(page);
  await page.route('**/tally/v1/commands', route => route.abort());
  await sellBySku(page, ['E2E-2'], 'exact');
  await openArea(page, 'Orders');
  await page.getByRole('button', { name: /^Open order / }).first().click();
  const sheet = page.getByTestId('order-detail-sheet');
  const header = sheet.getByText(/^Order /);
  await expect(header).toBeVisible();
  const reference = await header.innerText();
  await sheet.getByTestId('order-detail-tab-json').click();
  const json = sheet.getByTestId('order-detail-json');
  await expect(json).toBeVisible();
  await json.getByTestId('order-detail-json-toggle-root.lines').click();
  await expect(json.getByTestId('order-detail-json-copy-root.lines')).toBeVisible();
  await json.getByTestId('order-detail-json-toggle-root.lines.0').click();
  await expect(json).toContainText('E2E product 2');
  await expect(json).not.toContainText('_rev');
  // The order number stays above the tabs while JSON shows (v2).
  await expect(sheet.getByText(reference, { exact: true })).toBeVisible();
  await sheet.getByTestId('order-detail-json-mode').click();
  const raw = sheet.getByTestId('order-detail-json-raw');
  await expect(raw).toContainText('E2E product 2');
  await expect(raw).not.toContainText('"_rev"');
});

test('Receipt reprints the sale from its order detail, and a print shows only the receipt', async ({ page }) => {
  await page.addInitScript(() => {
    const counted = window as Window & { __prints?: number };
    counted.__prints = 0;
    window.print = () => { counted.__prints! += 1; };
  });
  await signIn(page);
  await page.route('**/tally/v1/commands', route => route.abort());
  await sellBySku(page, ['E2E-2'], 'exact');
  await openArea(page, 'Orders');
  await page.getByRole('button', { name: /^Open order / }).first().click();
  const sheet = page.getByTestId('order-detail-sheet');
  await sheet.getByTestId('order-detail-receipt').click();

  const receipt = page.getByTestId('order-detail-receipt-view');
  await expect(receipt.getByTestId('receipt-order')).toHaveText(/^Order /);
  const total = receipt.getByLabel(/^Total: /);
  await expect(total).toBeVisible();
  await receipt.getByRole('button', { name: 'Print receipt', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as Window & { __prints?: number }).__prints)).toBe(1);
  const again = receipt.getByRole('button', { name: 'Print again', exact: true });
  await expect(again).toBeVisible();

  // The open dialog hides the screen behind it from label queries, so the search is found by its placeholder.
  const search = page.getByPlaceholder('Search Orders', { exact: true });
  await expect(search).toBeVisible();
  await page.emulateMedia({ media: 'print' });
  await expect(total).toBeVisible();
  await expect(search).toBeHidden();
  // No layout box: the screen behind the reprint collapses on the printed page, not just turns invisible.
  expect(await search.boundingBox()).toBeNull();
  // The printed element is the reprint's scrolling body; its footer sits outside it and collapses.
  expect(await page.getByTestId('order-detail-receipt-view-scroll').boundingBox()).toMatchObject({ x: 0, y: 0 });
  await expect(receipt.getByTestId('paid-print')).toHaveCount(1);
  await expect(receipt.getByTestId('paid-print')).toBeHidden();

  await page.emulateMedia({ media: 'screen' });
  await receipt.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(sheet.getByTestId('order-detail')).toBeVisible();
  await expect(receipt).toHaveCount(0);
});

// The paid screen's Download PDF on the reprint (web), for Standard and thermal. Same sale as above, its command aborted.
async function openReprint(page: Page) {
  await signIn(page);
  await page.route('**/tally/v1/commands', route => route.abort());
  await sellBySku(page, ['E2E-2'], 'exact');
  await openArea(page, 'Orders');
  await page.getByRole('button', { name: /^Open order / }).first().click();
  const sheet = page.getByTestId('order-detail-sheet');
  await sheet.getByTestId('order-detail-receipt').click();
  const receipt = page.getByTestId('order-detail-receipt-view');
  await expect(receipt.getByTestId('receipt-order')).toHaveText(/^Order /);
  return { sheet, receipt };
}

for (const offline of [false, true]) {
  test(offline ? 'an offline reprint queues its receipt until reconnect' : 'a synced reprint emails its receipt', async ({ page, context }) => {
    test.setTimeout(5 * 60_000);
    const requests: Request[] = [];
    const email = 'reprint@example.com';
    await page.route('**/receipt-email', route => {
      requests.push(route.request());
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}', headers: {
        'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST, OPTIONS',
      } });
    });
    await signIn(page);
    await sellBySku(page, ['E2E-2'], 'exact');
    await openArea(page, 'Orders');
    await page.getByRole('button', { name: /^Open order / }).first().click();
    const sheet = page.getByTestId('order-detail-sheet');
    await expect(sheet.getByText('Completed', { exact: true })).toBeVisible();
    if (offline) await context.setOffline(true);
    await sheet.getByTestId('order-detail-receipt').click();
    const footer = sheet.getByTestId('paid-footer');
    await expect(footer.getByTestId('paid-download-pdf')).toBeVisible();
    await expect(footer.getByTestId('paid-print')).toBeVisible();
    await footer.getByTestId('receipt-email-open').click();
    await page.getByTestId('receipt-email-field').fill(email);
    const send = page.getByTestId('receipt-email-send');
    await expect(send).toHaveText(offline ? 'Send when online' : 'Send');
    await send.click();
    if (offline) {
      await expect(footer.getByTestId('receipt-email-queued')).toContainText(email);
      expect(requests).toHaveLength(0);
      await context.setOffline(false);
    }
    await expect(footer.getByTestId('receipt-email-sent')).toHaveText(`Receipt sent to ${email}.`, { timeout: 3 * 60_000 });
    expect(requests).toHaveLength(1);
    expect(new URL(requests[0]!.url()).pathname).toMatch(/\/tally\/v1\/orders\/order_[^/]+\/receipt-email$/);
    expect(requests[0]!.postDataJSON()).toMatchObject({ email });
  });
}

test('the reprint zooms like the paid screen, screen only', async ({ page }) => {
  const { receipt } = await openReprint(page);
  const percent = receipt.getByTestId('receipt-zoom-percent');
  await expect(percent).toHaveText('100%');
  const column = receipt.getByTestId('receipt-order').locator('..');
  const unzoomed = (await column.boundingBox())!.width;
  await receipt.getByRole('button', { name: 'Zoom in', exact: true }).click();
  await expect(percent).toHaveText('110%');
  const { picture } = await downloadedPdf(page);
  expect(Math.abs(picture.width / 2 - unzoomed)).toBeLessThanOrEqual(2);
  await page.emulateMedia({ media: 'print' });
  await expect(receipt.getByTestId('receipt-zoom-control')).toBeHidden();
});

test('a Standard reprint downloads its receipt as a PDF', async ({ page }) => {
  const { sheet, receipt } = await openReprint(page);
  const reference = (await receipt.getByTestId('receipt-order').innerText()).replace(/^Order /, '').trim();
  const { picture, fileName } = await downloadedPdf(page);
  expect(fileName).toBe(`receipt-${reference.replace(/[^A-Za-z0-9_-]/g, '-')}.pdf`);
  // The receipt's own card column (max-w-md, 448 px), not the sheet-wide wrapper around it (about 511 px): drawn at
  // scale 2, half the picture is the column's width, within a pixel's rounding.
  const column = (await receipt.getByTestId('receipt-order').locator('..').boundingBox())!;
  expect(Math.abs(picture.width / 2 - column.width)).toBeLessThanOrEqual(2);
  await expect(page.getByTestId('paid-pdf-status')).toHaveCount(0);
  await receipt.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(sheet.getByTestId('order-detail')).toBeVisible();
});

test('a thermal 80mm reprint downloads its page as a PDF', async ({ page }) => {
  const { receipt } = await openReprint(page);
  await receipt.getByTestId('receipt-template-select').click();
  await page.getByTestId('receipt-template-option-thermal-80mm').click();
  await expect(receipt.getByTestId('receipt-thermal-frame')).toBeVisible();
  const { bytes } = await downloadedPdf(page);
  // The thermal page's own width (about 600 here), which the 80mm template's CSS fixes; the Standard card column's
  // picture is 896 wide. Not width against height: a one-item page is nearly square, and its height follows the fonts.
  const media = /\/MediaBox \[\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\]/.exec(bytes.toString('latin1'));
  expect(media).not.toBeNull();
  const [x0, , x1] = media!.slice(1).map(Number);
  expect(x1 - x0).toBeGreaterThan(400);
  expect(x1 - x0).toBeLessThan(750);
  await expect(page.getByTestId('paid-pdf-status')).toHaveCount(0);
});
