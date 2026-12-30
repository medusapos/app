import { expect, type Page } from '@playwright/test';
import { addE2E1, adminToken, appliedResponse, classic, completeSale, downloadedPdf, inventoryLevel, openArea, setInventoryLevel, signIn, startTender, tenderCash, test } from './helpers';

// v2's paid screen: one footer bar along the bottom of the left pane (Email receipt, Download PDF, Print receipt,
// New sale) and a ✕ at the pane's top right that starts the next sale.

// The suite shares E2E-1 stock: read its level before each test sells, give it back after (also when the test fails).
// A test skipped or failed before the read leaves nothing to give back.
let token: string;
let level: Awaited<ReturnType<typeof inventoryLevel>> | undefined;
test.beforeEach(async () => {
  level = undefined;
  token = await adminToken();
  level = await inventoryLevel(token, 'E2E-1');
});
test.afterEach(async () => {
  if (!level) return;
  await setInventoryLevel(token, level.inventoryItemId, level.locationId, level.stockedQuantity);
});

// One E2E-1 paid with 5.00 in cash, so the paid screen leads with the change; waits until the store has applied it.
async function paidWithChange(page: Page) {
  await signIn(page);
  await addE2E1(page);
  await startTender(page, 'cash');
  const applied = appliedResponse(page);
  await tenderCash(page, 5);
  await completeSale(page);
  await expect(page.getByTestId('paid-change-due')).toBeVisible();
  await applied;
}

const box = async (page: Page, testId: string) => (await page.getByTestId(testId).boundingBox())!;
const centreY = (b: { y: number; height: number }) => b.y + b.height / 2;

test('the paid footer is one bar along the bottom of the left pane, and the ✕ starts a new sale', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await paidWithChange(page);
  const footer = page.getByTestId('paid-footer');
  await expect(footer.getByRole('button', { name: 'Print receipt', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Print receipt', exact: true })).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'New sale', exact: true })).toHaveCount(1);

  // Tablet: the bar sits on the viewport's bottom, left of the summary column, its three buttons in one row.
  const bar = await box(page, 'paid-footer');
  expect(Math.abs(bar.y + bar.height - 768)).toBeLessThanOrEqual(2);
  const summary = await box(page, 'paid-summary');
  expect(bar.x + bar.width).toBeLessThanOrEqual(summary.x);
  const [email, print, next] = await Promise.all(['receipt-email-open', 'paid-print', 'paid-new-sale'].map((id) => box(page, id)));
  expect(Math.abs(centreY(email) - centreY(print))).toBeLessThanOrEqual(4);
  expect(Math.abs(centreY(print) - centreY(next))).toBeLessThanOrEqual(4);
  expect(email.x + email.width).toBeLessThanOrEqual(print.x);
  expect(print.x + print.width).toBeLessThanOrEqual(next.x);
  // v2 leaves 12 px between the Printer select and the receipt preview (the preview's frame adds its 1 px border).
  const select = await box(page, 'receipt-printer-select');
  const preview = await box(page, 'paid-scroll');
  expect(Math.abs(preview.y - (select.y + select.height) - 13)).toBeLessThanOrEqual(2);
  // The ✕ is a 44 px target at the left pane's top right; the avatar sits in the summary column's header.
  const close = await box(page, 'paid-close');
  const pane = await box(page, 'paid-pane');
  await expect(page.getByTestId('user-menu')).toBeVisible();
  const avatar = await box(page, 'user-menu');
  const header = await box(page, 'paid-column-header');
  expect(avatar.x).toBeGreaterThanOrEqual(summary.x);
  expect(avatar.y).toBeGreaterThanOrEqual(header.y);
  expect(avatar.y + avatar.height).toBeLessThanOrEqual(header.y + header.height);
  expect(header.y + header.height).toBeLessThanOrEqual(summary.y + 1);
  expect(Math.abs(close.y - pane.y)).toBeLessThanOrEqual(16);
  expect(pane.x + pane.width - (close.x + close.width)).toBeLessThanOrEqual(24);
  expect(close.x + close.width).toBeLessThanOrEqual(summary.x);
  expect(Math.min(close.width, close.height)).toBeGreaterThanOrEqual(44);

  const strip = await box(page, 'open-sale-tabs');
  expect(Math.abs(strip.y + strip.height - 768)).toBeLessThanOrEqual(2);
  expect(strip.x).toBeGreaterThanOrEqual(summary.x);
  await page.emulateMedia({ media: 'print' });
  await expect(page.getByTestId('user-menu')).toBeHidden();
  await expect(page.getByTestId('paid-summary')).toBeHidden();
  await expect(page.getByTestId('paid-receipt')).toBeVisible();
  // The split keeps the summary's share on screen only: on paper the receipt's pane fills the page.
  expect((await box(page, 'paid-pane')).width).toBeGreaterThanOrEqual(1020);
  await page.emulateMedia({ media: 'screen' });

  // Phone: the bar may wrap, but it is in view without scrolling and nothing overflows sideways.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByTestId('paid-summary')).toHaveCount(0);
  const phoneBar = await box(page, 'paid-footer');
  expect(phoneBar.y).toBeGreaterThanOrEqual(0);
  expect(phoneBar.x).toBeGreaterThanOrEqual(0);
  expect(phoneBar.y + phoneBar.height).toBeLessThanOrEqual(844);
  expect(phoneBar.x + phoneBar.width).toBeLessThanOrEqual(390);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await expect(page.getByTestId('paid-close')).toBeInViewport();

  await page.getByTestId('paid-close').click();
  await expect(page.getByTestId('paid-footer')).toHaveCount(0);
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect(page.getByTestId('cart-empty')).toBeVisible();
});

test('the open-sale strip starts a new sale from the paid screen', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await paidWithChange(page);
  await page.getByTestId('new-sale-tab').click();
  await expect(page.getByTestId('paid-footer')).toHaveCount(0);
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect(page.getByTestId('cart-empty')).toBeVisible();
});

test('the thermal template keeps one Print receipt and one New sale in the footer bar', async ({ page }) => {
  await paidWithChange(page);
  await page.getByTestId('receipt-template-select').click();
  await page.getByTestId('receipt-template-option-thermal-80mm').click();
  await expect(page.getByTestId('receipt-thermal-frame')).toBeVisible();
  const footer = page.getByTestId('paid-footer');
  await expect(page.getByRole('button', { name: 'Print receipt', exact: true })).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'New sale', exact: true })).toHaveCount(1);
  await expect(footer.getByRole('button', { name: 'Print receipt', exact: true })).toBeVisible();
  await expect(footer.getByRole('button', { name: 'New sale', exact: true })).toBeVisible();
  await footer.getByRole('button', { name: 'New sale', exact: true }).click();
  await expect(page.getByTestId('cart-empty')).toBeVisible();
});

test('the receipt preview zooms on screen only, and print and Download PDF stay unzoomed', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await paidWithChange(page);
  const column = page.getByTestId('receipt-order').locator('..');
  const unzoomed = (await column.boundingBox())!.width;
  const percent = page.getByTestId('receipt-zoom-percent');
  const zoomIn = page.getByRole('button', { name: 'Zoom in', exact: true });
  await expect(percent).toHaveText('100%');
  await zoomIn.click();
  await zoomIn.click();
  await expect(percent).toHaveText('120%');
  const zoomed = (await column.boundingBox())!;
  expect(Math.abs(zoomed.width - unzoomed * 1.2)).toBeLessThanOrEqual(2);
  const pane = await box(page, 'paid-scroll');
  expect(zoomed.x).toBeGreaterThanOrEqual(pane.x);
  expect(zoomed.x + zoomed.width).toBeLessThanOrEqual(pane.x + pane.width);
  const scroller = page.getByTestId('paid-scroll').locator('[data-print="zoom-box"]').first();
  expect(await scroller.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);

  while (await zoomIn.isEnabled()) await zoomIn.click();
  await expect(percent).toHaveText('200%');
  const { picture } = await downloadedPdf(page);
  expect(Math.abs(picture.width / 2 - unzoomed)).toBeLessThanOrEqual(2);
  await page.emulateMedia({ media: 'print' });
  await expect(page.getByTestId('receipt-zoom-control')).toBeHidden();
  expect(Math.abs((await column.boundingBox())!.width - unzoomed)).toBeLessThanOrEqual(2);
  await page.emulateMedia({ media: 'screen' });
  const zoomOut = page.getByRole('button', { name: 'Zoom out', exact: true });
  while (await zoomOut.isEnabled()) await zoomOut.click();
  await expect(percent).toHaveText('10%');
});

test('paid screen downloads the Standard receipt as a PDF', async ({ page }) => {
  await paidWithChange(page);
  await expect(page.getByTestId('paid-receipt')).toBeVisible();
  const { picture } = await downloadedPdf(page);
  // The receipt's own column (the card holding receipt-order), not the pane-wide wrapper with white margins either
  // side: the picture is drawn at scale 2, so half its width is the column's on screen, give or take.
  const column = (await page.getByTestId('receipt-order').locator('..').boundingBox())!;
  expect(picture.width / 2).toBeLessThanOrEqual(column.width * 1.3);
  await expect(page.getByTestId('paid-pdf-status')).toHaveCount(0);
});

// The Standard receipt is the light one on a dark theme too (ocean's card is dark with light text), and the screen
// keeps its theme: only html2canvas's copy of the page turns light.
test('paid screen downloads the Standard receipt light on a dark theme', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('medusapos.theme', 'ocean'));
  await paidWithChange(page);
  const html = page.locator('html');
  await expect(html).toHaveClass(/(^|\s)ocean(\s|$)/);
  await downloadedPdf(page);
  await expect(page.getByTestId('paid-pdf-status')).toHaveCount(0);
  await expect(html).toHaveClass(/(^|\s)ocean(\s|$)/);
  await expect(html).not.toHaveClass(/(^|\s)light(\s|$)/);
});

// What Print hides (TU's dataSet print: 'hide', such as the unsent-note line) stays out of the PDF too: a 600px black
// screen-only block appended to the receipt's column must not reach the picture.
test('paid screen\'s PDF leaves out what the screen alone shows', async ({ page }) => {
  await paidWithChange(page);
  await expect(page.getByTestId('paid-receipt')).toBeVisible();
  const columnHeight = await page.getByTestId('paid-receipt').evaluate((receipt) => {
    const column = receipt.lastElementChild as HTMLElement;
    const height = column.getBoundingClientRect().height;
    const block = column.appendChild(document.createElement('div'));
    block.setAttribute('data-print', 'hide');
    block.style.cssText = 'background: #000; width: 100%; height: 600px;';
    return height;
  });
  const { picture } = await downloadedPdf(page);
  // At scale 2, half the picture's height is the column's on screen. Drawn, the block would add 600px to it, so the
  // picture would reach the column's height plus 600 (well over 1.5x a receipt column a few hundred px tall).
  expect(columnHeight).toBeLessThan(1200);
  expect(picture.height / 2).toBeLessThan(columnHeight * 1.5);
});

// Theme System on a dark OS: Uniwind's theme is dark (its adaptive path), and the Standard receipt is still the light one.
test('paid screen downloads the Standard receipt light on System with a dark OS', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.addInitScript(() => localStorage.setItem('medusapos.theme', 'system'));
  await paidWithChange(page);
  const html = page.locator('html');
  await expect(html).toHaveClass(/(^|\s)dark(\s|$)/);
  await downloadedPdf(page);
  await expect(page.getByTestId('paid-pdf-status')).toHaveCount(0);
  await expect(html).toHaveClass(/(^|\s)dark(\s|$)/);
  await expect(html).not.toHaveClass(/(^|\s)light(\s|$)/);
});

test('paid screen downloads the thermal 80mm receipt as a PDF', async ({ page }) => {
  await paidWithChange(page);
  await page.getByTestId('receipt-template-select').click();
  await page.getByTestId('receipt-template-option-thermal-80mm').click();
  await expect(page.getByTestId('receipt-thermal-frame')).toBeVisible();
  const { bytes } = await downloadedPdf(page);
  // The thermal page's own column, not the paid screen: the page is narrower than it is tall.
  const media = /\/MediaBox \[\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\]/.exec(bytes.toString('latin1'));
  expect(media).not.toBeNull();
  const [x0, y0, x1, y1] = media!.slice(1).map(Number);
  expect(x1 - x0).toBeLessThan(y1 - y0);
  await expect(page.getByTestId('paid-pdf-status')).toHaveCount(0);
});

test('a paid sale waiting on the Sale screen leaves Orders printing its own page', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await paidWithChange(page);
  await openArea(page, 'Orders');
  const search = page.getByPlaceholder('Search Orders', { exact: true });
  await expect(search).toBeVisible();
  await page.emulateMedia({ media: 'print' });
  await expect(search).toBeVisible();
  expect(await search.boundingBox()).not.toBeNull();
  await page.emulateMedia({ media: 'screen' });
  await openArea(page, 'POS');
  await expect(page.getByTestId('paid-receipt')).toBeVisible();
  await page.emulateMedia({ media: 'print' });
  await expect(page.getByTestId('user-menu')).toBeHidden();
  await expect(page.getByTestId('paid-receipt')).toBeVisible();
  await page.emulateMedia({ media: 'screen' });
});

test('the paid receipt prints whole on a short window', async ({ page }) => {
  await paidWithChange(page);
  await page.setViewportSize({ width: 1024, height: 420 });
  await page.emulateMedia({ media: 'print' });
  // On screen the receipt scrolls above the bar; a print unclips it, so the tender and change rows reach the page.
  const scroll = page.getByTestId('paid-scroll');
  const metrics = await scroll.evaluate((el) => ({
    overflowY: getComputedStyle(el).overflowY, height: el.getBoundingClientRect().height, scrollHeight: el.scrollHeight,
  }));
  expect(metrics.overflowY).toBe('visible');
  expect(metrics.height).toBeGreaterThanOrEqual(metrics.scrollHeight - 1);
  await expect(page.getByTestId('paid-pane').getByText('Change', { exact: true })).toBeVisible();
});

test('the paid receipt prints at the full width of 58 mm paper', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await paidWithChange(page);
  // 58 mm paper with 3 mm margins; the screen's padding around the preview stays off the page.
  await page.setViewportSize({ width: 197, height: 800 });
  await page.emulateMedia({ media: 'print' });
  const card = page.getByTestId('receipt-order').locator('..');
  await expect.poll(async () => Math.abs(((await card.boundingBox())?.width ?? 0) - 197)).toBeLessThanOrEqual(1);
  await page.emulateMedia({ media: 'screen' });
  await page.setViewportSize({ width: 1280, height: 800 });
  // The scroller's frame, then the pane's wrapper around the preview.
  await expect(page.getByTestId('paid-scroll').locator('../..')).toHaveCSS('padding-left', '12px');
});

test('a receipt sent to a long address stays inside the phone', async ({ page }) => {
  // The store's send, stubbed: a 200 that the app's cross-origin fetch accepts.
  await page.route('**/receipt-email', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{}',
    headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST, OPTIONS' } }));
  // The sale at the desktop size (the cart's Checkout), then the paid screen on a phone.
  await paidWithChange(page);
  await page.setViewportSize({ width: 390, height: 844 });
  const address = 'accounts.payable.department@very-long-company-name.example.com';
  await page.getByTestId('receipt-email-open').click();
  await page.getByTestId('receipt-email-field').fill(address);
  await expect(page.getByTestId('receipt-email-send')).toHaveText('Send');
  await page.getByTestId('receipt-email-send').click();
  const footer = page.getByTestId('paid-footer');
  const sent = page.getByTestId('email-sent-toast');
  await expect(sent).toBeVisible();
  await expect(sent).toHaveText('Email sent');
  const toast = await box(page, 'email-sent-toast');
  expect(toast.x).toBeGreaterThanOrEqual(0);
  expect(toast.x + toast.width).toBeLessThanOrEqual(390);
  expect(toast.y).toBeGreaterThanOrEqual(0);
  expect(toast.y + toast.height).toBeLessThanOrEqual(844);
  await expect(page.getByTestId('receipt-email-sent')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const email = await box(page, 'receipt-email-open');
  expect(email.x + email.width).toBeLessThanOrEqual(390);
  // With Download PDF the four buttons wrap on a phone (as v2's do); each stays inside.
  const buttons = await Promise.all(['paid-download-pdf', 'paid-print', 'paid-new-sale'].map((id) => box(page, id)));
  for (const b of buttons) expect(b.x + b.width).toBeLessThanOrEqual(390);
  await page.getByTestId('paid-new-sale').click();
  await expect(page.getByTestId('paid-footer')).toHaveCount(0);
  await page.setViewportSize({ width: 1024, height: 768 });
  await expect(page.getByTestId('cart-empty')).toBeVisible();
  await addE2E1(page);
  await startTender(page, 'cash');
  const applied = appliedResponse(page);
  await tenderCash(page, 5);
  await completeSale(page);
  await expect(page.getByTestId('paid-change-due')).toBeVisible();
  await expect(footer.getByText(/Receipt sent to/)).toHaveCount(0);
  await applied;
});

// #658: the paid screen's thermal frame at a viewport size, once its page has loaded and the frame has fitted it.
async function thermalFrame(page: Page, templateId: string, size: { width: number; height: number }, sell = paidWithChange) {
  await sell(page);
  await page.setViewportSize(size);
  await page.getByTestId('receipt-template-select').click();
  await page.getByTestId(`receipt-template-option-${templateId}`).click();
  const frame = page.getByTestId('receipt-thermal-frame');
  await expect(frame).toBeVisible();
  const inside = (await (await frame.elementHandle())!.contentFrame())!;
  await inside.waitForLoadState('load');
  await expect(inside.locator('body > div').first()).toBeVisible();
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  // The frame's drawn box, its applied scale (drawn width over layout width) and the bordered box that clips it;
  // height is the drawn height the clip shows, 520 whatever the scale.
  const outer = await frame.evaluate((el) => {
    const drawn = el.getBoundingClientRect();
    const clip = el.parentElement!;
    // A grown preview scales the clip too, so its layout width is turned into its drawn width.
    const zoom = clip.getBoundingClientRect().width / clip.offsetWidth;
    return { left: drawn.left, right: drawn.right, scale: drawn.width / el.offsetWidth,
      paneRight: el.closest('[data-print="scroll"]')!.getBoundingClientRect().right,
      visible: Math.min(drawn.width, clip.clientWidth * zoom), height: Math.min(drawn.height, clip.clientHeight) };
  });
  // Also the page's height, the frame's own vertical scrollbar now (0 when it does not scroll, or the scrollbar
  // overlays), and the width a classic scrollbar takes in this frame, read off a scrolling probe added and removed.
  const doc = await inside.evaluate(() => {
    const probe = document.body.appendChild(document.createElement('div'));
    probe.style.cssText = 'position: absolute; width: 100px; height: 50px; overflow-y: scroll';
    const classicBar = probe.offsetWidth - probe.clientWidth;
    probe.remove();
    return {
      pageRight: Math.max(...Array.from(document.body.children, (el) => el.getBoundingClientRect().right)),
      scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth,
      pageHeight: document.documentElement.getBoundingClientRect().height, bar: innerWidth - document.documentElement.clientWidth, classicBar,
    };
  });
  return { ...outer, ...doc };
}

test('the 80mm thermal page fits a phone frame whole, scaled down', async ({ page }) => {
  const fit = await thermalFrame(page, 'thermal-80mm', { width: 390, height: 844 });
  await expect(page.getByTestId('receipt-zoom-percent')).toHaveText('100%');
  expect(Math.abs(fit.height - 520)).toBeLessThanOrEqual(1);
  expect(fit.pageRight * fit.scale).toBeLessThanOrEqual(fit.visible + 0.5);
  expect(fit.scrollWidth).toBeLessThanOrEqual(fit.clientWidth);
  expect(fit.left).toBeGreaterThanOrEqual(0);
  expect(fit.right).toBeLessThanOrEqual(390);
  expect(fit.scale).toBeLessThan(1);
});

test('the 80mm thermal page grows to fill its pane on a desktop', async ({ page }) => {
  const fit = await thermalFrame(page, 'thermal-80mm', { width: 1280, height: 720 });
  expect(Math.abs(fit.height - 520)).toBeLessThanOrEqual(1);
  expect(fit.scale).toBeGreaterThan(1.2);
  // Grown, but never past the pane.
  expect(fit.pageRight * fit.scale).toBeLessThanOrEqual(fit.visible + 0.5);
  expect(fit.right).toBeLessThanOrEqual(fit.paneRight);
});

test('the 58mm thermal page fits a phone frame unscaled', async ({ page }) => {
  const fit = await thermalFrame(page, 'thermal-58mm', { width: 390, height: 844 });
  expect(Math.abs(fit.height - 520)).toBeLessThanOrEqual(1);
  expect(fit.scale).toBeCloseTo(1, 3);
  expect(fit.pageRight).toBeLessThanOrEqual(fit.visible + 0.5);
  expect(fit.scrollWidth).toBeLessThanOrEqual(fit.clientWidth);
});

// #667 items 2-3: with a classic scrollbar (Windows, desktop Linux) the frame counts the scrollbar's width only while
// the frame, at its final size, still scrolls. Headless Chromium hides scrollbars, so a test without one proves nothing:
// these take the `classic` context from helpers.ts.
classic.describe('with a classic scrollbar', () => {
  // These sales sell E2E-2 and E2E-3 too: give them back as well.
  let levels: typeof level[] | undefined;
  classic.beforeEach(async () => {
    levels = undefined;
    levels = await Promise.all(['E2E-2', 'E2E-3'].map((sku) => inventoryLevel(token, sku)));
  });
  // A level that failed to read leaves nothing to give back; the read's own error is the one to see.
  classic.afterEach(async () => {
    for (const l of levels ?? []) {
      await setInventoryLevel(token, l.inventoryItemId, l.locationId, l.stockedQuantity);
    }
  });

  // Two items, paid exactly: an 80mm page about 548px tall (an item is three lines, about 54px, with its
  // SKU). That is taller than the unscaled 520px frame, so the frame scrolls when its page loads, but no taller than the frame once scaled to the page's own 399px at 390 wide
  // (520 x 399 / 356, about 583px): at its final size the frame does not scroll.
  async function paidFor(page: Page, skus: string[]) {
    await signIn(page);
    const search = page.getByPlaceholder('Search products', { exact: true });
    for (const sku of skus) {
      await search.fill(sku);
      await search.press('Enter');
      await expect(search).toHaveValue('');
    }
    await startTender(page, 'cash');
    const applied = appliedResponse(page);
    await tenderCash(page, 'exact');
    await completeSale(page);
    await expect(page.getByRole('button', { name: 'New sale', exact: true })).toBeVisible();
    await applied;
  }

  classic('scrollbar: an 80mm page the scaled frame no longer scrolls fills the frame, with no strip for a stale scrollbar', async ({ page }) => {
    const fit = await thermalFrame(page, 'thermal-80mm', { width: 390, height: 844 }, (p) => paidFor(p, ['E2E-1', 'E2E-2']));
    expect(fit.classicBar).toBeGreaterThan(0);
    expect(fit.pageHeight).toBeGreaterThan(520);
    expect(fit.bar).toBe(0);
    expect(fit.scale).toBeLessThan(1);
    expect(fit.pageRight * fit.scale).toBeLessThanOrEqual(fit.visible + 0.5);
    expect(fit.visible - fit.pageRight * fit.scale).toBeLessThanOrEqual(1);
    expect(fit.scrollWidth).toBeLessThanOrEqual(fit.clientWidth);
  });

  // #677: three items, an 80mm page about 603px tall. That is in the band between the frame's height at the page's own
  // 399px (520 x 399 / 356, about 583px) and at 399px plus the 15px scrollbar (520 x 414 / 356, about 605px): the
  // frame is widened just enough to stop scrolling, and Chromium's whole-pixel viewport must not leave it scrolling.
  classic('scrollbar: an 80mm page in the band between the two widths widens the frame until it no longer scrolls', async ({ page }) => {
    const fit = await thermalFrame(page, 'thermal-80mm', { width: 390, height: 844 }, (p) => paidFor(p, ['E2E-1', 'E2E-2', 'E2E-3']));
    expect(fit.classicBar).toBeGreaterThan(0);
    expect(fit.pageHeight).toBeGreaterThan(520 * Math.ceil(fit.pageRight) / 356);
    expect(fit.pageHeight).toBeLessThan(520 * (Math.ceil(fit.pageRight) + fit.classicBar) / 356);
    expect(fit.bar).toBe(0);
    expect(fit.scrollWidth).toBeLessThanOrEqual(fit.clientWidth);
    expect(fit.pageRight * fit.scale).toBeLessThanOrEqual(fit.visible + 0.5);
    // The strip right of the page is the band's widening and no more: about 3.3px expected (#678); counting the scrollbar
    // here as well leaves about 13px.
    expect(fit.visible - fit.pageRight * fit.scale).toBeLessThanOrEqual(4);
  });
});
