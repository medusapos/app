import { expect, type Locator, type Page } from '@playwright/test';
import { openArea, signIn, test } from './helpers';

// The app frame: the rail beside every signed-in area at 1440 x 900, the drawer behind the header's Menu at 390 x 844.
for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test.describe(`at ${viewport.width} × ${viewport.height}`, () => {
    test.use({ viewport });
    const wide = viewport.width >= 768;

    test('the frame reaches Products, Orders, Customers, Reports, Settings and back to the sale', async ({ page }) => {
      await signIn(page);
      await expect(page.getByTestId('app-frame')).toBeVisible();
      await expect(page.getByTestId('nav-rail')).toHaveCount(wide ? 1 : 0);
      await expect(page.getByRole('button', { name: 'Menu', exact: true })).toHaveCount(wide ? 0 : 1);
      if (!wide) {
        await page.getByRole('button', { name: 'Menu', exact: true }).click();
        await expect(page.getByTestId('nav-drawer-panel')).toBeVisible();
        // The backdrop spans the window under the 200 px panel, so click it to the panel's right, not at its centre.
        await page.getByTestId('nav-drawer-backdrop').click({ position: { x: viewport.width - 20, y: viewport.height / 2 } });
        await expect(page.getByTestId('nav-drawer')).toHaveCount(0);
      }
      for (const [area, path] of [['Products', /\/products$/], ['Orders', /\/orders$/], ['Customers', /\/customers$/],
        ['Reports', /\/reports$/], ['Settings', /\/settings$/]] as const) {
        await openArea(page, area);
        await expect(page).toHaveURL(path);
        if (wide) {
          // v2's areas start at their own first row on a wide window: no title bar, a main landmark carries the name.
          await expect(page.getByRole('main', { name: area })).toBeVisible();
          await expect(page.getByRole('heading', { name: area, exact: true })).toHaveCount(0);
        } else {
          await expect(page.getByRole('heading', { name: area, exact: true })).toBeVisible();
        }
        await expect(page.getByTestId('nav-drawer')).toHaveCount(0);
      }
      await openArea(page, 'POS');
      await expect(page.getByRole('heading', { name: / · Register 1$/ })).toBeVisible();
      // Back to the sale dismisses to it: one sale screen is mounted (hidden stack screens stay in the DOM).
      await expect(page.getByPlaceholder('Search or scan barcode / SKU', { exact: true })).toHaveCount(1);
    });

    test('every area has the account avatar at the top right, Settings on a phone only, opening the user sheet (row 14a)', async ({ page }) => {
      await signIn(page);
      const expectTopRight = async (avatar: Locator) => {
        await expect(avatar).toBeVisible();
        const box = (await avatar.boundingBox())!;
        expect(box.y).toBeGreaterThanOrEqual(0);
        expect(box.y + box.height).toBeLessThanOrEqual(80);
        expect(box.x).toBeGreaterThanOrEqual(viewport.width - 120);
        expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
      };
      for (const area of ['Products', 'Orders', 'Customers', 'Reports'] as const) {
        await openArea(page, area);
        const avatar = page.getByTestId('area-user-menu');
        await expectTopRight(avatar);
        if (area === 'Orders') {
          await avatar.click();
          await expect(page.getByTestId('cashier-sheet')).toBeVisible();
          await expect(page.getByTestId('cashier-sheet').getByRole('heading')).toBeVisible();
          await page.getByTestId('cashier-sheet-x').click();
          await expect(page.getByTestId('cashier-sheet')).toHaveCount(0);
        }
      }
      await openArea(page, 'Settings');
      await expect(page).toHaveURL(/\/settings$/);
      if (wide) {
        await expect(page.getByTestId('area-user-menu')).toHaveCount(0);
        return;
      }
      await expectTopRight(page.getByTestId('area-user-menu'));
      await page.getByTestId('settings-list').getByRole('button', { name: 'Tax', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Tax', exact: true })).toBeVisible();
      // The list stays mounted under the section page (hidden stack screens stay in the DOM), so take the visible avatar.
      const sectionAvatar = page.getByTestId('area-user-menu').filter({ visible: true });
      await expectTopRight(sectionAvatar);
      await sectionAvatar.click();
      await expect(page.getByTestId('cashier-sheet')).toBeVisible();
      await expect(page.getByTestId('cashier-sheet').getByRole('heading')).toBeVisible();
      await page.getByTestId('cashier-sheet-x').click();
      await expect(page.getByTestId('cashier-sheet')).toHaveCount(0);
    });
  });
}

// v2's Health rail entry (row 82, AUDIT 27): the heartbeat above Settings, its own /health area, and an amber dot while
// the till is not Ready to sell.
test.describe('Health in the rail at 1280 × 800', () => {
  test.use({ viewport: { width: 1280, height: 800 } });
  const rail = (page: Page) => page.getByRole('navigation', { name: 'Main' });

  test('sits before Settings, opens /health with the readiness banner, and Back returns to the sale', async ({ page }) => {
    await signIn(page);
    const ids = await rail(page).locator('[data-testid^="nav-item-"]').evaluateAll((nodes) =>
      nodes.map((node) => node.getAttribute('data-testid')).filter((id) => !/-(badge|warning)$/.test(id!)));
    expect(ids.slice(-2)).toEqual(['nav-item-health', 'nav-item-settings']);
    await rail(page).getByRole('button', { name: 'Store health', exact: true }).click();
    await expect(page).toHaveURL(/\/health$/);
    await expect(page.getByRole('main', { name: 'Store health' })).toBeVisible();
    await expect(page.getByTestId('health-area')).toBeVisible();
    await expect(page.getByTestId('settings-health-ready-title')).toHaveText(/^(Ready to sell|Preparing…)$/);
    await expect(page.getByTestId('nav-item-health')).toHaveAttribute('aria-current', 'page');
    await page.goBack();
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole('heading', { name: / · Register 1$/ })).toBeVisible();
    await expect(page.getByPlaceholder('Search or scan barcode / SKU', { exact: true })).toHaveCount(1);
  });

  test('switches the Health card from Database to Logs', async ({ page }) => {
    await signIn(page);
    await rail(page).getByRole('button', { name: 'Store health', exact: true }).click();
    await expect(page.getByTestId('health-nav-database')).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('health-section-title')).toHaveText('Database');
    await page.getByTestId('health-nav-logs').click();
    await expect(page.getByTestId('health-section-title')).toHaveText('Logs');
    await expect(page.getByTestId('settings-health-logs-header')).toBeVisible();
    await expect(page.getByTestId('health-collection-products')).toHaveCount(0);
  });

  test('a red count of new errors on Health, cleared by Logs', async ({ page }) => {
    await signIn(page);
    await page.evaluate(() => {
      const entries = JSON.parse(localStorage.getItem('medusapos.logs') ?? '[]');
      for (const level of ['error', 'error', 'warn']) entries.push({ level, scope: 'sale', message: `New ${level}`, timestamp: Date.now() });
      localStorage.setItem('medusapos.logs', JSON.stringify(entries));
    });
    await page.reload();
    const badge = page.getByTestId('nav-item-health-badge');
    await expect(badge).toHaveText('2');
    await page.getByTestId('nav-item-health').click();
    await page.getByTestId('health-nav-database').click();
    await expect(badge).toHaveText('2');
    await page.getByTestId('health-nav-logs').click();
    await expect(badge).toHaveCount(0);
    await page.reload();
    await expect(page.getByTestId('nav-item-health')).toBeVisible();
    await expect(badge).toHaveCount(0);
  });

  test('no dot while the store answers; a dot and the reason when /info fails, still Ready to sell', async ({ page }) => {
    await signIn(page);
    await rail(page).getByRole('button', { name: 'Store health', exact: true }).click();
    await expect(page.getByTestId('settings-health-ready-title')).toHaveText('Ready to sell');
    await expect(page.getByTestId('nav-item-health-badge')).toHaveCount(0);

    await page.route('**/tally/v1/info', (route) => route.fulfill({ status: 503 }));
    await page.reload();
    await expect(page.getByTestId('settings-health-ready-title')).toHaveText('Ready to sell');
    await expect(page.getByTestId('settings-health-ready-reason').first())
      .toHaveText('The store did not answer. Sales are kept on this device and send when it does.');
    const dot = page.getByTestId('nav-item-health-badge');
    await expect(dot).toBeVisible();
    await expect(rail(page).getByTestId('nav-item-health')).toHaveAccessibleName('Store health, Needs a look');
    // The app's amber, not TallyUI's red count pill.
    const colours = await page.evaluate(() => {
      const probe = (cls: string) => {
        const node = Object.assign(document.createElement('div'), { className: cls });
        document.body.append(node);
        const colour = getComputedStyle(node).backgroundColor;
        node.remove();
        return colour;
      };
      return { dot: getComputedStyle(document.querySelector('[data-testid="nav-item-health-badge"]')!).backgroundColor,
        destructive: probe('bg-destructive') };
    });
    expect(colours.dot).not.toBe(colours.destructive);
    expect(colours.dot).not.toBe('rgba(0, 0, 0, 0)');
    await openArea(page, 'Orders');
    await expect(dot).toBeVisible();
  });

  test("offline: v2's offline notice under the strip, still Ready to sell", async ({ page }) => {
    await signIn(page);
    await rail(page).getByRole('button', { name: 'Store health', exact: true }).click();
    const title = page.getByTestId('settings-health-ready-title');
    const notice = page.getByTestId('settings-health-offline');
    await expect(title).toHaveText('Ready to sell');
    await page.context().setOffline(true);
    await expect(notice).toHaveText("You're offline. Sales keep working — anything you make is stored here and delivered when your store is back.");
    await expect(title).toHaveText('Ready to sell');
    await page.context().setOffline(false);
    await expect(notice).toHaveCount(0);
  });
});

test.describe('Health in the drawer at 390 × 844', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('opens the Logs page and returns to the Health list', async ({ page }) => {
    await signIn(page);
    await page.getByRole('button', { name: 'Menu', exact: true }).click();
    await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Store health', exact: true }).click();
    await expect(page.getByTestId('health-list-logs')).toBeVisible();
    await page.getByTestId('health-list-logs').click();
    await expect(page).toHaveURL(/\/health\?section=logs$/);
    await expect(page.getByTestId('health-section-title')).toHaveText('Logs');
    await expect(page.getByTestId('health-back')).toBeVisible();
    await page.getByTestId('health-back').click();
    await expect(page.getByTestId('health-list-database')).toBeVisible();
  });
});
