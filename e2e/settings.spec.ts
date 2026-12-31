import { expect, type Page } from '@playwright/test';
import { cameraStub } from './capture/rows';
import { addE2E1, backend, captureCommands, cartLineQuantity, cartTab, classic, closeStoreRegister, expectSwitchThumbInTrack, openArea, openRegister, productsTab, refusedStoreOpen, sellBySku, signIn, test, wedgeScan } from './helpers';

// Settings → Scanner (ADR 0016): minChars gates the phone-cart wedge listener, and the test-scan
// field judges a scan the same way, against the currently saved settings.
test.use({ viewport: { width: 360, height: 740 } });

const SECTION_LABELS = ['General', 'Tax', 'Printing', 'Card readers', 'Customer Display', 'Barcode Scanning', 'Theme', 'Register'];

// A phone's Settings lists the sections; `section` (its label) opens that section's own page from the list.
async function openSettings(page: Page, section?: string) {
  await openArea(page, 'Settings');
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
  if (!section) return;
  await page.getByTestId('settings-list').getByRole('button', { name: section, exact: true }).click();
  await expect(page.getByRole('heading', { name: section, exact: true })).toBeVisible();
}

// A section page is its own history entry: the first back returns to the list, the second leaves Settings.
async function leaveSettings(page: Page) {
  await page.goBack();
  await expect(page.getByTestId('settings-list')).toBeVisible();
  await page.goBack();
}

async function setMinChars(page: Page, value: string) {
  await page.getByLabel('Barcode Minimum Length', { exact: true }).fill(value);
}

async function openCart(page: Page) {
  await cartTab(page).click();
  await expect(cartTab(page)).toHaveAttribute('aria-selected', 'true');
}

test('phone Settings and Store health section headers keep the refused-sale strip', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page);
  await page.route('**/tally/v1/commands', (route) => route.fulfill({ status: 400, contentType: 'application/json',
    body: JSON.stringify({ code: 'unsupported_protocol', message: 'Unsupported protocol' }) }));
  await sellBySku(page, ['E2E-2'], 'exact');
  // Earlier screens stay mounted with their own hidden strip.
  const strip = page.getByText('1 sale not accepted ·', { exact: true }).filter({ visible: true });
  await expect(strip).toHaveCount(1);

  await page.setViewportSize({ width: 360, height: 740 });
  await openArea(page, 'Settings');
  await page.getByTestId('settings-list-tax').click();
  await expect(page.getByTestId('settings-section-title')).toHaveText('Tax');
  await expect(strip).toHaveCount(1);

  await page.getByTestId('settings-back').click();
  await expect(page.getByTestId('settings-list')).toBeVisible();
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.getByRole('navigation', { name: 'Main' }).getByTestId('nav-item-health').click();
  await page.getByTestId('health-list-logs').click();
  await expect(page.getByTestId('health-section-title')).toHaveText('Logs');
  await expect(strip).toHaveCount(1);
  await page.unroute('**/tally/v1/commands');
});

test('Customer display: no display polling before pairing, and Pair a display shows a code', async ({ page }) => {
  const requests: string[] = [];
  page.on('request', (request) => { if (request.url().includes('/tally/v1/display')) requests.push(request.url()); });
  await signIn(page);
  await openSettings(page, 'Customer Display');
  expect(requests).toEqual([]);
  await page.getByTestId('pairing-start').click();
  await expect(page.getByTestId('pairing-code')).toBeVisible();
  await expect(page.getByTestId('pairing-code')).toHaveText(/\S/);
  await page.getByTestId('pairing-cancel').click();
  await expect(page.getByTestId('pairing-start')).toBeVisible();
});

test('Barcode Scanning spans the phone card’s inner width', async ({ page }) => {
  await signIn(page);
  await openSettings(page);
  await page.getByTestId('settings-list-scanner').click();
  const scanner = (await page.getByTestId('settings-scanner').boundingBox())!;
  const card = (await page.getByTestId('settings-section-card').boundingBox())!;
  const threshold = (await page.getByText('Barcode Average Time Input Threshold (ms)', { exact: true }).first().boundingBox())!;
  expect(Math.abs(scanner.width - (card.width - 32))).toBeLessThanOrEqual(2);
  expect(Math.abs(threshold.x - (card.x + 16))).toBeLessThanOrEqual(2);
});

test('a saved minChars gates the wedge scan, and the test-scan field reports its verdict', async ({ page }) => {
  await signIn(page);
  await addE2E1(page);

  await openSettings(page, 'Barcode Scanning');
  await setMinChars(page, '6');
  await leaveSettings(page);

  await openCart(page);
  await wedgeScan(page, 'E2E-2', { enter: true });
  await expect(page.getByText('E2E product 2', { exact: true })).toHaveCount(0);

  await productsTab(page).click();
  await openSettings(page, 'Barcode Scanning');
  await setMinChars(page, '3');
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await wedgeScan(page, 'E2E-2', { enter: true });
  await expect(page.getByTestId('barcode-test-headline')).toHaveText('Detected as a scan → E2E-2');
  await leaveSettings(page);

  await openCart(page);
  await wedgeScan(page, 'E2E-2', { enter: true });
  await expect(cartLineQuantity(page, 'E2E product 2')).toHaveText('1');
});

test('scanner affixes are stripped in the test field and cart, with sound enabled', async ({ page }) => {
  await signIn(page);
  await addE2E1(page);
  await openSettings(page, 'Barcode Scanning');
  await page.getByLabel('Barcode Scanner Prefix', { exact: true }).fill('#');
  await page.getByLabel('Barcode Scanner Suffix', { exact: true }).fill('!');
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await wedgeScan(page, '#E2E-2!', { enter: true });
  await expect(page.getByTestId('barcode-test-headline')).toHaveText('Detected as a scan → E2E-2');
  const sound = page.getByRole('switch', { name: 'Play a sound on scan' });
  await sound.click();
  await expect(sound).toBeChecked();
  await leaveSettings(page);
  await openCart(page);
  await wedgeScan(page, '#E2E-2!', { enter: true });
  await expect(cartLineQuantity(page, 'E2E product 2')).toHaveText('1');
});

test('the test field keeps focus for a fast scan after a slow attempt', async ({ page }) => {
  await signIn(page);
  await openSettings(page, 'Barcode Scanning');
  // The list button keeps focus on a phone; a scan's Enter would press it and open the page again.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  // Slow means more than the 24 ms limit plus the 17 ms a key's time can be off: these keys are handled at once.
  await wedgeScan(page, '4006381333931', { gapMs: 60, enter: true });
  // An attempt ends 400 ms after its last key, so wait for the verdict before scanning again.
  await expect(page.getByTestId('barcode-test-history-0-result')).toHaveText('typing');
  await wedgeScan(page, '4006381333931', { enter: true });
  await expect(page.getByTestId('barcode-test-headline')).toHaveText('Detected as a scan → 4006381333931');
  await expect(page.getByTestId('barcode-test-history-0-result')).toHaveText('scan');
  await expect(page.getByTestId('barcode-test-history-1-result')).toHaveText('typing');
});

// The same minChars is the Products search's minCodeLength (TallyUI #148): below it, Enter does no code lookup.
test('a saved minChars gates Enter in the Products search: a shorter code stays a search', async ({ page }) => {
  await signIn(page);
  const search = page.getByPlaceholder('Search products', { exact: true });

  await openSettings(page, 'Barcode Scanning');
  await setMinChars(page, '6');
  await leaveSettings(page);
  await search.fill('E2E-2');
  await search.press('Enter');
  await expect(search).toHaveValue('E2E-2');
  await expect(page.getByRole('tab', { name: 'Cart, New', exact: true })).toBeVisible();

  await openSettings(page, 'Barcode Scanning');
  await setMinChars(page, '3');
  await leaveSettings(page);
  await search.fill('E2E-2');
  await search.press('Enter');
  await expect(search).toHaveValue('');
  await expect(cartTab(page)).toBeVisible();
  await expect(cartTab(page)).toHaveAccessibleName(/^Cart, 1 item$/);
});

// Settings → Register (ADR 0016): the till name is the deviceName of this till's register v2 opens (ADR-078), so another
// till that finds Register 1 open is told "Front counter", not the platform label.
test('a till named in Settings opens Register 1 under that name at the store', async ({ page }) => {
  const opens = captureCommands<{ deviceName?: string }>(page, 'register.session.open');
  await signIn(page, 'Europe', false);
  await openSettings(page, 'Register');
  const tillName = page.getByLabel('Till name', { exact: true });
  await tillName.fill('Front counter');
  await page.getByRole('button', { name: 'Save till name', exact: true }).click();
  await leaveSettings(page);
  try {
    await openRegister(page);
    expect(opens.map(({ payload }) => payload.deviceName)).toEqual(['Front counter']);
    expect(await refusedStoreOpen()).toMatchObject({ deviceName: 'Front counter' });

    // An empty name goes back to the platform label.
    await openSettings(page, 'Register');
    await expect(tillName).toHaveValue('Front counter');
    await tillName.fill('');
    await page.getByRole('button', { name: 'Save till name', exact: true }).click();
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Register', exact: true })).toBeVisible();
    await expect(tillName).toHaveValue('');
  } finally {
    await closeStoreRegister();
  }
});

// The frame's Sale goes back to the Products screen under Settings: a replace mounted a second, empty one over it,
// hiding the sale in progress (and any pending save) behind a fresh cart.
test('the frame\'s Sale from Settings returns to the same sale, with one Products screen mounted', async ({ page }) => {
  await signIn(page);
  await addE2E1(page);
  const cart = cartTab(page);
  await expect(cart).toBeVisible();
  await expect(cart).toHaveAccessibleName(/^Cart, 1 item$/);

  await openSettings(page);
  await openArea(page, 'POS');
  await expect(page.getByRole('heading', { name: / · Register 1$/ })).toBeVisible();
  await expect(cart).toBeVisible();
  await expect(cart).toHaveAccessibleName(/^Cart, 1 item$/);
  // Hidden stack screens stay in the DOM, so this counts every mounted Products screen.
  await expect(page.getByPlaceholder('Search products', { exact: true })).toHaveCount(1);
  await expect(cart).not.toHaveAccessibleName('Cart, New');
});

// v2's phone Settings: the section names in a list, each opening its own page, with browser back to the list.
test('a phone lists the sections, opens each on its own page, and back returns to the list', async ({ page }) => {
  await signIn(page);
  await openSettings(page);
  const list = page.getByTestId('settings-list');
  await expect(list.getByRole('button')).toHaveText(SECTION_LABELS.map(label => label === 'Customer Display' ? 'Customer DisplayNot paired' : label));
  await list.getByRole('button', { name: 'Tax', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Tax', exact: true })).toBeVisible();
  await expect(page.getByTestId('settings-tax')).toBeVisible();
  await expect(page).toHaveURL(/section=tax/);
  await page.getByTestId('settings-back').click();
  await expect(list).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();

  await list.getByRole('button', { name: 'Printing', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Printing', exact: true })).toBeVisible();
  await expect(page.getByTestId('settings-printers')).toBeVisible();
  await page.goBack();
  await expect(list).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
});

test('opening /settings directly by URL still lands back on the sale', async ({ page }) => {
  await signIn(page);
  await page.goto('/settings');
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
  await openArea(page, 'POS');
  await expect(page.getByRole('heading', { name: / · Register 1$/ })).toBeVisible();
});

test('Theme: Dark puts the dark class on <html> and its tokens, the first frame after a reload is dark, and System follows the browser', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await signIn(page, 'Europe', false);
  const html = page.locator('html');
  await expect(html).toHaveClass(/(^|\s)light(\s|$)/);
  await openSettings(page, 'Theme');
  await page.getByRole('button', { name: 'Dark', exact: true }).click();
  await expect(page.getByTestId('theme-tile-dark')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('theme-tile-light')).toHaveAttribute('aria-selected', 'false');
  await expect(html).toHaveClass(/(^|\s)dark(\s|$)/);
  await expect(html).not.toHaveClass(/(^|\s)light(\s|$)/);
  await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--color-background').trim())).toBe('#0d1117');
  expect(await page.evaluate(() => localStorage.getItem('medusapos.theme'))).toBe('dark');

  await page.addInitScript(() => {
    const themeFrames = (window as Window & { themeFrames: string[] }).themeFrames = [];
    let frames = 0;
    function record() {
      if (document.getElementById('splash') === null) themeFrames.push(document.documentElement.className);
      frames += 1;
      if (frames < 600) requestAnimationFrame(record);
    }
    requestAnimationFrame(record);
  });
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Theme', exact: true })).toBeVisible();
  await expect(html).toHaveClass(/(^|\s)dark(\s|$)/);
  // The next animation frame may not have run yet, so wait for the first recorded frame.
  await expect.poll(() => page.evaluate(() => (window as Window & { themeFrames: string[] }).themeFrames.length)).toBeGreaterThan(0);
  const themeFrames = await page.evaluate(() => (window as Window & { themeFrames: string[] }).themeFrames);
  expect(themeFrames.some((classes) => /(^|\s)light(\s|$)/.test(classes))).toBe(false);

  await page.getByRole('button', { name: 'System', exact: true }).click();
  await expect(html).toHaveClass(/(^|\s)light(\s|$)/);
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(html).toHaveClass(/(^|\s)dark(\s|$)/);
  await page.getByRole('button', { name: 'Light', exact: true }).click();
  await expect(html).toHaveClass(/(^|\s)light(\s|$)/);
  expect(await page.evaluate(() => localStorage.getItem('medusapos.theme'))).toBe('light');
});

test("Theme: Light draws the selected rail entry in v2's navy, and Dark keeps TallyUI's", async ({ page }) => {
  const token = () => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--color-rail-selected-foreground').trim());
  await page.emulateMedia({ colorScheme: 'light' });
  await signIn(page, 'Europe', false);
  await expect(page.locator('html')).toHaveClass(/(^|\s)light(\s|$)/);
  await expect.poll(token).toBe('#26365e');
  // The phone drawer labels its entries; the selected one (POS) draws its label in the token's colour.
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  const selected = page.getByRole('navigation', { name: 'Main' }).locator('[data-testid^="nav-item-"][aria-current="page"]');
  await expect(selected).toHaveCount(1);
  await expect(selected.getByText('POS', { exact: true })).toHaveCSS('color', 'rgb(38, 54, 94)');

  // The drawer is open, so go to Settings › Theme from it.
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByTestId('settings-list').getByRole('button', { name: 'Theme', exact: true }).click();
  await page.getByRole('button', { name: 'Dark', exact: true }).click();
  await expect(page.locator('html')).toHaveClass(/(^|\s)dark(\s|$)/);
  await expect.poll(token).toBe('#818cf8');
});

test.describe('fresh till', () => {
  test.use({ freshScale: true });

  test('Scale: a fresh till is on Auto, Regular persists after reload, and Auto restores the default size', async ({ page }) => {
    await signIn(page, 'Europe', false);
    await openSettings(page, 'Theme');
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--text-base').trim())).toBe('13px');
    await expect(page.getByTestId('scale-choice-auto')).toHaveAttribute('aria-pressed', 'true');
    expect(await page.evaluate(() => localStorage.getItem('medusapos.scale'))).toBeNull();
    await page.getByTestId('scale-choice-regular').click();
    await expect(page.getByTestId('scale-choice-regular')).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--text-base').trim())).toBe('14px');
    expect(await page.evaluate(() => localStorage.getItem('medusapos.scale'))).toBe('regular');

    await page.reload();
    await expect(page.getByRole('heading', { name: 'Theme', exact: true })).toBeVisible();
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--text-base').trim())).toBe('14px');
    await expect(page.getByTestId('scale-choice-regular')).toHaveAttribute('aria-pressed', 'true');
    await page.getByTestId('scale-choice-auto').click();
    await expect(page.getByTestId('scale-choice-auto')).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--text-base').trim())).toBe('13px');
    expect(await page.evaluate(() => localStorage.getItem('medusapos.scale'))).toBe('auto');
  });
});

test('at Spacious and 1024 px General keeps only Open and the value keeps its room', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await signIn(page);
  await openArea(page, 'Settings');
  await page.getByTestId('settings-nav-theme').click();
  await page.getByTestId('scale-choice-spacious').click();
  await page.getByTestId('settings-nav-store').click();
  await expect(page.getByTestId('settings-store-name-admin-source')).toHaveCount(0);
  await expect(page.getByTestId('settings-store-name-admin')).toBeVisible();
  const value = (await page.getByTestId('settings-store-name').boundingBox())!;
  expect(value.width).toBeGreaterThanOrEqual(80);
  await page.getByTestId('settings-nav-theme').click();
  await page.getByTestId('scale-choice-regular').click();
  expect(await page.evaluate(() => localStorage.getItem('medusapos.scale'))).toBe('regular');
});

test.describe('at 1280 × 800', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('Settings\' switch thumbs sit inside their tracks at 1280 wide, at the start off and the end on', async ({ page }) => {
    await signIn(page);
    await openArea(page, 'Settings');
    for (const [nav, id] of [['store', 'settings-default-customer-is-cashier'],
      ['scanner', 'barcode-sound-enabled']]) {
      await page.getByTestId(`settings-nav-${nav}`).click();
      const sw = page.getByTestId(id);
      await sw.scrollIntoViewIfNeeded();
      const was = (await sw.getAttribute('aria-checked')) === 'true';
      await expectSwitchThumbInTrack(sw);
      await sw.click();
      await expect(sw).toHaveAttribute('aria-checked', String(!was));
      await expectSwitchThumbInTrack(sw);
      await sw.click();
      await expect(sw).toHaveAttribute('aria-checked', String(was));
      await expectSwitchThumbInTrack(sw);
    }
  });

  // Row 15a: v2's General has flat rows in one section card, with inline values and a right-aligned cashier switch.
  test('General\'s groups are flat in the section card, with inline values within 320 px of their labels and the cashier switch at the right edge', async ({ page }) => {
    await signIn(page);
    await openArea(page, 'Settings');
    await page.getByTestId('settings-nav-store').click();
    const card = page.getByTestId('settings-section-card');
    const rows = [['Store name', 'settings-store-name'], ['Currency', 'settings-store-currency'],
      ['Stock location', 'settings-store-location'], ['Sales channel', 'settings-store-sales-channel'],
      ['Default customer', 'settings-default-customer-field'],
      ['Symbol', 'settings-currency-symbol'], ['Currency position', 'settings-currency-position'],
      ['Decimal separator', 'settings-currency-decimal'], ['Number of decimals', 'settings-currency-decimals'],
      ['Thousand separator', 'settings-currency-thousands'], ['Example', 'settings-currency-example'], ['Send feedback', 'settings-feedback-link']];
    for (const [label, value] of rows) {
      const labelBox = (await card.getByText(label, { exact: true }).boundingBox())!;
      const valueBox = (await card.getByTestId(value).boundingBox())!;
      expect(valueBox.x, `${label}: the value starts after its label`).toBeGreaterThanOrEqual(labelBox.x + labelBox.width);
      expect(valueBox.x - labelBox.x, `${label}: the value sits beside its label`).toBeLessThanOrEqual(320);
    }
    const cardBox = (await card.boundingBox())!;
    const rightEdge = cardBox.x + cardBox.width - 16;
    const cashierLabel = 'Default customer is cashier';
    const cashierLabelBox = (await card.getByText(cashierLabel, { exact: true }).boundingBox())!;
    const cashierSwitch = (await card.getByTestId('settings-default-customer-is-cashier').boundingBox())!;
    expect(Math.abs(cashierSwitch.x + cashierSwitch.width - rightEdge), `${cashierLabel}: the switch sits at the card's right edge`).toBeLessThanOrEqual(24);
    expect(cashierSwitch.x - cashierLabelBox.x, `${cashierLabel}: the switch starts more than 320 px from its label`).toBeGreaterThan(320);
    for (const row of ['name', 'currency', 'location', 'sales-channel']) {
      const open = (await card.getByTestId(`settings-store-${row}-admin`).boundingBox())!;
      const source = (await card.getByTestId(`settings-store-${row}-admin-source`).boundingBox())!;
      expect(Math.abs(open.x + open.width - rightEdge), row).toBeLessThanOrEqual(24);
      expect(source.x + source.width, row).toBeLessThanOrEqual(open.x);
      expect(Math.abs((open.y + open.height / 2) - (source.y + source.height / 2)), row).toBeLessThanOrEqual(4);
    }
    await expect(card.getByTestId('settings-group-divider')).toHaveCount(4);
    for (const [group, title] of [['settings-default-customer', 'Customer'], ['settings-currency', 'Currency & numbers'], ['settings-feedback', 'Feedback']]) {
      const section = card.getByTestId(group);
      const divider = (await section.getByTestId('settings-group-divider').boundingBox())!;
      const heading = (await section.getByText(title, { exact: true }).boundingBox())!;
      expect(Math.abs(divider.height - 1), title).toBeLessThanOrEqual(0.5);
      expect(divider.y, title).toBeLessThan(heading.y);
    }
    // No box inside the card: nothing in it but an input or button draws a border (TallyUI's box is an inner View).
    const bordered = await card.evaluate((root) => Array.from(root.querySelectorAll('*')).filter((el) => {
      if (el.closest('input, textarea, button, [role="button"], [role="switch"]')) return false;
      const style = getComputedStyle(el);
      return parseFloat(style.borderTopWidth) > 0 && style.borderTopStyle !== 'none' && style.borderTopColor !== 'rgba(0, 0, 0, 0)';
    }).map((el) => el.getAttribute('data-testid') ?? el.className));
    expect(bordered).toEqual([]);
  });

  test("G1: Barcode Scanning's Sound, Camera and test labels start on the same left line as TU's Scanning labels", async ({ page }) => {
    await page.addInitScript(cameraStub, { code: '2000000000022', denied: false });
    await signIn(page);
    await openArea(page, 'Settings');
    await page.getByTestId('settings-nav-scanner').click();
    const threshold = (await page.getByText('Barcode Average Time Input Threshold (ms)', { exact: true }).first().boundingBox())!;
    for (const label of ['Play a sound on scan', 'Use camera', 'Keypress Event']) {
      const box = (await page.getByText(label, { exact: true }).first().boundingBox())!;
      expect(Math.abs(box.x - threshold.x), label).toBeLessThanOrEqual(2);
    }
  });

  test("Barcode Scanning's Direct connection opens v2's right-hand sheet with USB and Bluetooth serial", async ({ page }) => {
    await signIn(page);
    await openArea(page, 'Settings');
    await page.getByTestId('settings-nav-scanner').click();
    await expect(page.getByTestId('barcode-input-sources')).toContainText('No setup needed for most scanners.');
    // v2's guide links open MedusaPOS's barcode scanner page; not clicked, so the test stays off the internet.
    await expect(page.getByTestId('scanner-setup-guide-link')).toBeVisible();
    await expect(page.getByTestId('scanner-setup-guide-link')).toHaveText('Scanner setup guide');
    await page.getByTestId('scanner-advanced-trigger').click();
    const sheet = page.getByTestId('scanner-advanced-content');
    await expect(sheet).toBeVisible();
    await expect(sheet.getByTestId('bluetooth-service-class-id-docs-link')).toBeVisible();
    await expect(sheet.getByTestId('hid-connect-button')).toBeVisible();
    await expect(sheet.getByTestId('serial-connect-button')).toBeVisible();
    await expect(async () => {
      const box = (await sheet.boundingBox())!;
      const width = page.viewportSize()!.width;
      expect(box).not.toBeNull();
      expect(Math.abs(box.x + box.width - width)).toBeLessThanOrEqual(2);
      expect(box.x).toBeGreaterThan(width / 2);
    }).toPass({ timeout: 5000 });
    await sheet.getByTestId('scanner-advanced-content-footer-close').click();
    await expect(sheet).toBeHidden();
  });
});

test('the wide Settings sub-nav has no Health section', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page);
  await openArea(page, 'Settings');
  const nav = page.getByTestId('settings-nav');
  await expect(nav).toBeVisible();
  await expect(nav.getByTestId('settings-nav-health')).toHaveCount(0);
  await expect(nav.getByRole('button', { name: 'Health', exact: true })).toHaveCount(0);
});

// Store health (AUDIT 27): what this till talks to, what it holds, and its recent warnings and errors.
test('Store health shows the store URL, plugin contract, storage used, waiting sales and the log view', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page);
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Store health', exact: true }).click();
  await expect(page.getByTestId('settings-health-ready-title')).toHaveText('Ready to sell');
  await expect(page.getByTestId('settings-health-store-url')).toHaveText(backend);
  await expect(page.getByTestId('settings-health-plugin-contract')).toHaveText(/^\d+$/);
  await expect(page.getByTestId('settings-health-plugin-version')).toHaveText(/^\d+\.\d+\.\d+/);
  // Chromium has navigator.storage.estimate.
  await expect(page.getByTestId('settings-health-storage')).toHaveText(/^\d+(\.\d)? (B|KB|MB|GB)$/);
  const productsDevice = page.getByTestId('health-collection-products-device');
  const productsServer = page.getByTestId('health-collection-products-server');
  const count = /^\d{1,3}(,\d{3})*$/;
  await expect(productsDevice).toHaveText(count);
  await expect(productsServer).toHaveText(count);
  await expect(productsDevice).toHaveText((await productsServer.textContent())!);
  await expect(page.getByTestId('health-collection-products-coverage')).toHaveAttribute('aria-label', '100% on this device');
  await expect(page.getByTestId('health-collection-orders-server')).toHaveText('—');
  await expect(page.getByTestId('health-collection-customers-device')).toHaveText('—');
  await expect(page.getByTestId('health-collection-customers-server')).toHaveText(count);
  await expect(page.getByTestId('settings-health-waiting')).toHaveText('0');
  await expect(page.getByTestId('health-collection-products-size')).toHaveText(/^≈ \d+(\.\d)? (B|KB|MB)$/);
  await expect(page.getByTestId('health-collection-variants-size')).toHaveText('—');
  await expect(page.getByTestId('health-collection-customers-size')).toHaveText('—');
  await expect(page.getByTestId('health-collection-orders-menu')).toHaveCount(0);
  await page.getByTestId('health-nav-performance').click();
  await expect(page.getByTestId('performance-status')).toHaveText('✓ Normal');
  await expect(page.getByTestId('performance-summary')).toHaveText(/^— last 24 h: [\d,]+ requests · \d+\.\d MB/);
  await expect(page.getByTestId('uptime-cell-23')).toHaveAttribute('aria-label', / — \d+ requests, all ok$/);
  await page.getByTestId('health-nav-logs').click();
  await expect(page.getByTestId('settings-health-logs-empty').or(page.getByTestId('settings-health-log-line').first())).toBeVisible();
  await expect(page.getByTestId('settings-health-copy')).toBeVisible();
  await page.getByTestId('health-nav-database').click();
  await page.getByTestId('health-collection-products-menu').click();
  await page.getByTestId('health-collection-products-clear').click();
  await expect(page.getByText('Clear Products from this device?', { exact: true })).toBeVisible();
  await page.getByTestId('health-collection-products-clear-confirm').click();
  await expect(page.getByTestId('health-collection-products-coverage')).toHaveAttribute('aria-label', '100% on this device', { timeout: 60_000 });
});

// Settings › Card readers (ready item 24): the till's region's terminal providers, each Not paired. The e2e store's only
// provider is Manual payment, so the second half adds a Stripe terminal row to the real answer.
test('Card readers: reads the till\'s region\'s providers; a terminal provider reads Not paired', async ({ page }) => {
  await signIn(page);
  const read = page.waitForRequest((request) => new URL(request.url()).pathname.endsWith('/tally/v1/payment-providers'));
  await openSettings(page, 'Card readers');
  expect((await read).url()).toContain('region_id=');
  await expect(page.getByTestId('settings-payment-providers')).toContainText('Manual payment');
  await expect(page.getByTestId('settings-card-readers-how')).toContainText('No card readers');
  await expect(page.getByTestId(/^settings-card-reader-pp_/)).toHaveCount(0);

  const providers = (url: URL) => url.pathname.endsWith('/tally/v1/payment-providers');
  await page.route(providers, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({ response, json: { ...body, providers: [...body.providers,
      { id: 'pp_stripe_stripe', name: 'Stripe', tillCanTake: false, terminal: true }] } });
  });
  try {
    await page.goBack();
    await expect(page.getByTestId('settings-list')).toBeVisible();
    await page.getByTestId('settings-list').getByRole('button', { name: 'Card readers', exact: true }).click();
    await expect(page.getByTestId('settings-card-reader-pp_stripe_stripe')).toContainText('Stripe');
    await expect(page.getByTestId('settings-card-reader-pp_stripe_stripe-state')).toHaveText('Not paired');
    await expect(page.getByTestId('settings-payment-provider-pp_stripe_stripe')).toHaveCount(0);
  } finally {
    // unroute would auto-continue the providers request during route.fetch(), so the later route.fulfill() would throw (#1229).
    await page.unrouteAll({ behavior: 'wait' });
  }
});

// #660 item 5: each receipt template's printer select and Preview stay inside their row and the card, clear of the template
// name, with no horizontal scroll. From 1024 px up the name, format, 256 px select and Preview share one line, as in v2;
// below that the format sits beside the name and the 224 px select and Preview go on a line of their own.
test('Printing: each receipt template\'s printer select and Preview fit their row from 600 to 1440 wide', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 900 });
  await signIn(page);
  await openArea(page, 'Settings');
  const card = page.getByTestId('settings-receipt-templates');
  const inside = (box: { x: number; y: number; width: number; height: number }, outer: typeof box) =>
    box.x >= outer.x - 1 && box.y >= outer.y - 1 && box.x + box.width <= outer.x + outer.width + 1 && box.y + box.height <= outer.y + outer.height + 1;
  const overlaps = (a: { x: number; y: number; width: number; height: number }, b: typeof a) =>
    a.x < b.x + b.width - 1 && b.x < a.x + a.width - 1 && a.y < b.y + b.height - 1 && b.y < a.y + a.height - 1;
  for (const width of [1440, 1024, 900, 800, 768, 700, 600]) {
    await page.setViewportSize({ width, height: 900 });
    if (width >= 768) await page.getByTestId('settings-nav-printing').click();
    else {
      // Below 768 the split gives way to the phone's list, or to the Printing page it opened.
      await expect(page.getByTestId('settings-nav')).toHaveCount(0);
      const list = page.getByTestId('settings-list');
      await expect(list.or(card).filter({ visible: true }).first()).toBeVisible();
      if (!(await card.isVisible())) await list.getByRole('button', { name: 'Printing', exact: true }).click();
    }
    await expect(card).toBeVisible();
    for (const [id, name, tag] of [['standard', 'Standard Receipt', 'HTML'], ['thermal-80mm', 'Thermal Receipt (80mm)', 'Thermal 80mm'],
      ['thermal-58mm', 'Thermal Receipt (58mm)', 'Thermal 58mm'], ['gift', 'Gift Receipt', 'HTML']]) {
      const row = page.getByTestId(`settings-receipt-template-${id}`);
      await row.scrollIntoViewIfNeeded();
      const stacked = width < 1024;
      const line = stacked ? page.getByTestId(`settings-receipt-template-${id}-actions`) : row;
      const [rowBox, cardBox, nameBox] = [(await line.boundingBox())!, (await card.boundingBox())!, (await row.getByText(name, { exact: true }).boundingBox())!];
      // Squeezed out by the actions, the name wraps letter by letter in a column 0 px wide.
      expect.soft(nameBox.height, `${width} px: ${id}'s name keeps to two lines`).toBeLessThanOrEqual(40);
      const badge = row.getByTestId(`settings-receipt-template-${id}-format`);
      await expect(badge).toHaveText(tag);
      const [badgeBox, selectBox] = [(await badge.boundingBox())!,
        (await page.getByTestId(`settings-receipt-template-${id}-printer`).boundingBox())!];
      expect.soft(badgeBox.x, `${width} px: ${id}'s badge starts after its name`).toBeGreaterThan(nameBox.x + nameBox.width);
      if (stacked) expect.soft(badgeBox.x - nameBox.x, `${width} px: ${id}'s badge stays beside its name`).toBeLessThanOrEqual(320);
      expect.soft(Math.abs((badgeBox.y + badgeBox.height / 2) - (nameBox.y + nameBox.height / 2)),
        `${width} px: ${id}'s badge is on the same line as its name`).toBeLessThanOrEqual(4);
      expect.soft(Math.abs(selectBox.width - (stacked ? 224 : 256)), `${width} px: ${id}'s select keeps its width`).toBeLessThanOrEqual(1);
      for (const part of id === 'standard' ? ['printer'] : ['printer', 'preview']) {
        const box = (await page.getByTestId(`settings-receipt-template-${id}-${part}`).boundingBox())!;
        expect.soft(inside(box, rowBox), `${width} px: ${id} ${part} lies inside its row`).toBe(true);
        if (!stacked) expect.soft(Math.abs((box.y + box.height / 2) - (nameBox.y + nameBox.height / 2)),
          `${width} px: ${id} ${part} is on the same line as its name`).toBeLessThanOrEqual(4);
        expect.soft(inside(box, cardBox), `${width} px: ${id} ${part} lies inside the card`).toBe(true);
        expect.soft(overlaps(box, nameBox), `${width} px: ${id} ${part} clears the template name`).toBe(false);
      }
    }
    expect.soft(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width} px: no horizontal scroll`).toBe(true);
    // A box inside the page that clips or scrolls sideways leaves the document's width alone: check every element that
    // clips (overflow-x not visible) in the card and on its way up to body. Lists the ones that overflow.
    expect.soft(await card.evaluate((el) => {
      const ancestors: Element[] = [];
      for (let up = el.parentElement; up && up !== document.documentElement; up = up.parentElement) ancestors.push(up);
      return [el, ...el.querySelectorAll('*'), ...ancestors].filter((e) => getComputedStyle(e).overflowX !== 'visible'
        && e.scrollWidth > e.clientWidth + 1).map((e) => `${e.tagName} ${e.scrollWidth}/${e.clientWidth}`);
    }), `${width} px: nothing in or around the card clips or scrolls sideways`).toEqual([]);
  }
});

// #667 item 1: Settings' receipt preview at a viewport size, once its page has loaded and the frame has fitted it. The
// same quantities as paid-footer.spec.ts's thermalFrame; `area` is the sheet's preview area the frame fills.
async function previewFrame(page: Page, templateId: string, size: { width: number; height: number }) {
  await page.setViewportSize(size);
  await signIn(page);
  if (size.width >= 768) {
    await openArea(page, 'Settings');
    await page.getByTestId('settings-nav-printing').click();
  } else await openSettings(page, 'Printing');
  await page.getByTestId(`settings-receipt-template-${templateId}-preview`).click();
  const frame = page.getByTestId('receipt-template-preview-frame');
  await expect(frame).toBeVisible();
  const inside = (await (await frame.elementHandle())!.contentFrame())!;
  await inside.waitForLoadState('load');
  await expect(inside.locator('body > div').first()).toBeVisible();
  // The sheet slides in from the right, and the frame rides it: measure once two reads a frame apart agree, the frame
  // is on screen and the next poll reads it in the same place, so a run never catches the slide (or the fit) still
  // moving or not yet begun. Whether it fits inside the viewport is each test's own assertion, so a real overflow
  // fails there, not here.
  let previous = '';
  await expect.poll(() => frame.evaluate((el) => new Promise<string>((done) => {
    const a = el.getBoundingClientRect();
    requestAnimationFrame(() => {
      const b = el.getBoundingClientRect();
      const still = a.left === b.left && a.right === b.right && a.width === b.width && a.height === b.height && b.left < innerWidth;
      done(still ? `${b.left} ${b.right} ${b.width} ${b.height}` : '');
    });
  })).then((rect) => {
    const rest = rect !== '' && rect === previous;
    previous = rect;
    return rest;
  }), { message: 'the preview sheet comes to rest on screen' }).toBe(true);
  const outer = await frame.evaluate((el) => {
    const drawn = el.getBoundingClientRect();
    const clip = el.parentElement!;
    return { left: drawn.left, right: drawn.right, scale: drawn.width / el.offsetWidth, visible: Math.min(drawn.width, clip.clientWidth),
      height: drawn.height, area: clip.parentElement!.getBoundingClientRect().height };
  });
  // Also as paid-footer.spec.ts reads them: the page's height, the frame's own vertical scrollbar now and the width a
  // classic scrollbar takes in this frame.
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

test('Printing: the 80mm preview fits a phone whole, scaled down', async ({ page }) => {
  const fit = await previewFrame(page, 'thermal-80mm', { width: 390, height: 844 });
  expect(fit.scale).toBeLessThan(1);
  expect(fit.pageRight * fit.scale).toBeLessThanOrEqual(fit.visible + 0.5);
  expect(fit.scrollWidth).toBeLessThanOrEqual(fit.clientWidth);
  expect(fit.left).toBeGreaterThanOrEqual(0);
  expect(fit.right).toBeLessThanOrEqual(390);
  // Neither short of the Test print bar nor spilling over it, and the bar itself on the phone.
  expect(Math.abs(fit.height - fit.area)).toBeLessThanOrEqual(1);
  const print = (await page.getByTestId('receipt-template-test-print').boundingBox())!;
  expect(print.y + print.height).toBeLessThanOrEqual(844);
});

test('Printing: the 80mm preview shows unscaled on a desktop', async ({ page }) => {
  const fit = await previewFrame(page, 'thermal-80mm', { width: 1280, height: 800 });
  expect(fit.scale).toBeCloseTo(1, 3);
  expect(fit.pageRight).toBeLessThanOrEqual(fit.visible + 0.5);
});

test('Printing: the 58mm preview fits a phone unscaled', async ({ page }) => {
  const fit = await previewFrame(page, 'thermal-58mm', { width: 390, height: 844 });
  expect(fit.scale).toBeCloseTo(1, 3);
  expect(fit.pageRight).toBeLessThanOrEqual(fit.visible + 0.5);
  expect(fit.scrollWidth).toBeLessThanOrEqual(fit.clientWidth);
});

// #667 item 2: with a classic scrollbar (see paid-footer.spec.ts) a page that still scrolls at the frame's final size
// gets the scrollbar's width on top of its own, so nothing of the amount column lies under the scrollbar.
// These take the `classic` context from helpers.ts.
classic.describe('with a classic scrollbar', () => {
  classic('Printing: scrollbar: an 80mm preview that scrolls on a short phone shows its whole width beside the scrollbar', async ({ page }) => {
    // At 390 x 520 the preview area is about 345px tall: the sample receipt (about 420px) scrolls even in the frame
    // scaled to the page plus its scrollbar (345 x 414 / 389, about 367px).
    const fit = await previewFrame(page, 'thermal-80mm', { width: 390, height: 520 });
    expect(fit.classicBar).toBeGreaterThan(0);
    expect(fit.bar).toBeGreaterThan(0);
    expect(fit.scale).toBeLessThan(1);
    expect(fit.pageRight).toBeLessThanOrEqual(fit.clientWidth + 0.5);
    expect(fit.pageRight * fit.scale).toBeLessThanOrEqual(fit.visible + 0.5);
    expect(fit.scrollWidth).toBeLessThanOrEqual(fit.clientWidth);
    expect(fit.left).toBeGreaterThanOrEqual(0);
    expect(fit.right).toBeLessThanOrEqual(390);
  });
});

test.describe('at 390 × 844', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("a phone's section page is v2's titled card: the label sits above its value", async ({ page }) => {
    await signIn(page);
    await openSettings(page, 'General');
    await expect(page.getByTestId('settings-section-card')).toBeVisible();
    await expect(page.getByTestId('settings-section-title')).toHaveText('General');
    await expect(page.getByTestId('settings-back')).toHaveText('Settings');
    const label = (await page.getByText('Store name', { exact: true }).first().boundingBox())!;
    const value = (await page.getByTestId('settings-store-name').boundingBox())!;
    expect(label.y + label.height).toBeLessThanOrEqual(value.y + 2);
    expect(Math.abs(label.x - value.x)).toBeLessThanOrEqual(2);
  });

  test('a phone\'s General page shows "Set in Medusa Admin" under each read-only value', async ({ page }) => {
    await signIn(page);
    await openSettings(page, 'General');
    for (const row of ['name', 'currency', 'location', 'sales-channel']) {
      const id = `settings-store-${row}`;
      const source = page.getByTestId(`${id}-admin-source`);
      await expect(source).toBeVisible();
      await expect(source).toHaveText('Set in Medusa Admin');
      const valueBox = (await page.getByTestId(id).boundingBox())!;
      const sourceBox = (await source.boundingBox())!;
      const linkBox = (await page.getByTestId(`${id}-admin`).boundingBox())!;
      expect(sourceBox.y).toBeGreaterThanOrEqual(valueBox.y + valueBox.height - 2);
      expect(sourceBox.x + sourceBox.width).toBeLessThanOrEqual(linkBox.x);
    }
  });

  test("G2: Barcode Scanning's Sound label starts on the same left line as TU's Scanning labels", async ({ page }) => {
    await signIn(page);
    await openSettings(page);
    await page.getByTestId('settings-list-scanner').click();
    await expect(page.getByTestId('settings-section-card')).toBeVisible();
    await expect(page.getByTestId('settings-section-title')).toHaveText('Barcode Scanning');
    const threshold = (await page.getByText('Barcode Average Time Input Threshold (ms)', { exact: true }).first().boundingBox())!;
    const sound = (await page.getByText('Play a sound on scan', { exact: true }).first().boundingBox())!;
    expect(Math.abs(sound.x - threshold.x)).toBeLessThanOrEqual(2);
  });
});

test.describe('at 1024 × 768', () => {
  test.use({ viewport: { width: 1024, height: 768 } });

  test("a tablet's wide card keeps each value beside its label", async ({ page }) => {
    await signIn(page);
    await openArea(page, 'Settings');
    await page.getByTestId('settings-nav-store').click();
    const card = page.getByTestId('settings-section-card');
    const label = (await card.getByText('Store name', { exact: true }).boundingBox())!;
    const value = (await card.getByTestId('settings-store-name').boundingBox())!;
    expect(label.y).toBeLessThan(value.y + value.height);
    expect(value.y).toBeLessThan(label.y + label.height);
    expect(value.x - label.x).toBeGreaterThanOrEqual(150);
  });
});
