import { expect, type Page } from '@playwright/test';
import { addE2E1, adminToken, backend, completeSale, openArea, signIn, test } from './helpers';

const OUT = 'test-results/shots';
const LONG = 'Harbour Street Store for Tea, Coffee and Fine Chocolates, Hamburg Altona';

async function bar(page: Page, label: string) {
  for (const [width, height] of [[768, 1024], [820, 1180], [1280, 800]] as const) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(700);
    const user = await page.getByTestId('user-menu').first().boundingBox();
    const right = await page.getByText('Register', { exact: true }).evaluateAll((nodes) => nodes.map((node) => {
      const box = node.getBoundingClientRect();
      return [Math.round(box.left), Math.round(box.right), Math.round(box.top)];
    }));
    const title = await page.getByRole('heading').evaluateAll((nodes) => nodes.map((node) => {
      const box = node.getBoundingClientRect();
      return [(node.textContent ?? '').slice(0, 30), Math.round(box.left), Math.round(box.right), node.scrollWidth, node.clientWidth];
    }));
    console.log('PROBE bar', label, width, JSON.stringify({ user, right, title }).slice(0, 700));
    await page.screenshot({ path: `${OUT}/bar-${label}-${width}.png` });
  }
}

async function theme(page: Page, name: 'dark' | 'light') {
  await openArea(page, 'Settings');
  await page.getByTestId('settings-nav-theme').click();
  await page.getByTestId(`theme-tile-${name}`).scrollIntoViewIfNeeded();
  await page.getByTestId(`theme-tile-${name}`).click();
  await page.waitForTimeout(500);
  await openArea(page, 'POS');
}

async function values(page: Page, label: string, ids: string[]) {
  for (const id of ids) {
    const colours = await page.getByTestId(id).first().evaluate((node) => {
      const text = Array.from(node.querySelectorAll('*')).find((child) => child.children.length === 0 && child.textContent?.trim());
      return [text?.textContent, text ? getComputedStyle(text).color : null, getComputedStyle(node).backgroundColor];
    });
    console.log('PROBE value', label, id, JSON.stringify(colours));
  }
}

async function screens(page: Page, name: 'dark' | 'light') {
  await theme(page, name);
  const line = await page.getByTestId('user-menu').first().evaluate((node) => {
    for (let at: Element | null = node; at; at = at.parentElement) {
      for (const child of [at, ...Array.from(at.children)]) {
        const style = getComputedStyle(child);
        if (parseFloat(style.borderBottomWidth) > 0 && child.getBoundingClientRect().width > innerWidth * 0.8) return [style.borderBottomColor, style.borderBottomWidth];
      }
    }
    return null;
  });
  console.log('PROBE line', name, JSON.stringify(line));
  await page.getByTestId('cart-settings-button').click();
  await page.getByTestId('cart-settings-sort-items').scrollIntoViewIfNeeded();
  await values(page, name, ['cart-settings-sort-items']);
  await page.screenshot({ path: `${OUT}/cart-settings-${name}.png` });
  await page.getByTestId('cart-settings-close').click();
  await addE2E1(page);
  await page.getByTestId('cart-checkout').click();
  await page.getByTestId('tender-quick-exact').click();
  await page.getByTestId('tender-take').click();
  await completeSale(page);
  await expect(page.getByTestId('receipt-template-select')).toBeVisible();
  await values(page, name, ['receipt-template-select', 'receipt-printer-select']);
  await page.screenshot({ path: `${OUT}/paid-${name}.png` });
  await page.getByRole('button', { name: 'New sale', exact: true }).first().click();
  await page.waitForTimeout(500);
}

async function rename(name: string) {
  const headers = { Authorization: `Bearer ${await adminToken()}`, 'Content-Type': 'application/json' };
  const { stores } = await (await fetch(`${backend}/admin/stores?fields=id,name`, { headers })).json();
  const done = await fetch(`${backend}/admin/stores/${stores[0].id}`, { method: 'POST', headers, body: JSON.stringify({ name }) });
  console.log('PROBE renamed', stores[0].name, '->', name, done.status);
  return stores[0].name as string;
}

test('a long store name in the title bar', async ({ page }) => {
  test.setTimeout(200_000);
  const before = await rename(LONG);
  try {
    await page.setViewportSize({ width: 1280, height: 800 });
    await signIn(page);
    await bar(page, 'long');
  } finally {
    await rename(before);
  }
});

test('the pickers and the line in both themes, and a short name', async ({ page }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page);
  await bar(page, 'short');
  await page.setViewportSize({ width: 1280, height: 800 });
  await screens(page, 'dark');
  await screens(page, 'light');
});
