import { expect, type Page } from '@playwright/test';
import { addE2E1, credentials, signIn, submitSignIn, test } from './helpers';

const OUT = 'test-results/shots';
const second = { email: 'second@tally.test', password: 'e2e-password' };
const shot = (page: Page, name: string) => page.screenshot({ path: `${OUT}/${name}.png` });
const say = (name: string, value: unknown) => console.log(`OPENORDERS ${name}`, JSON.stringify(value));
test.setTimeout(240_000);

test('zz open orders with a sale of another cashier', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page);
  await addE2E1(page); await addE2E1(page);
  await page.getByTestId('user-menu').click();
  await page.getByTestId('cashier-sheet-sign-out').click();
  await page.getByTestId('switch-confirm-confirm').click();
  await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
  await submitSignIn(page, second);
  await expect(page.getByText(/Up to date · 5 products/)).toBeVisible();
  await addE2E1(page);
  const count = page.getByTestId('open-orders-count'), list = page.getByTestId('open-orders-list');
  await expect(count).toBeVisible();
  const look = async (name: string) => {
    await expect(list).toBeVisible();
    await expect(list.getByText('Only their cashier can open them.')).toBeVisible();
    await expect(list.getByTestId(/^open-orders-row-.*-cashier$/)).toBeVisible();
    await page.waitForTimeout(300);
    await shot(page, name);
    say(name, [(await count.innerText()), (await list.innerText()).replace(/\s*\n\s*/g, ' | '),
      await list.evaluate((el) => [...el.querySelectorAll('*')].filter((n) => n.scrollWidth > n.clientWidth + 1 && getComputedStyle(n).overflow !== 'visible').map((n) => n.getAttribute('data-testid') ?? n.textContent?.slice(0, 40)))]);
  };
  await shot(page, '1280-closed');
  await count.click();
  await look('1280');
  await page.setViewportSize({ width: 1024, height: 768 });
  await look('1024');
  // A press on the other cashier's row does nothing.
  await list.getByTestId(/^open-orders-row-.*-cashier$/).click({ timeout: 5000 });
  await expect(list).toBeVisible();
  await expect(page.getByTestId(/^open-sale-tab-.*-who$/)).toHaveCount(1);
  // Checkout and back: the cart, not the list. The list hides the Checkout button, so close it, and open it again on the phone.
  await count.click();
  await expect(list).toHaveCount(0);
  await page.setViewportSize({ width: 360, height: 740 });
  await page.getByTestId('phone-tab-cart').click();
  await count.click();
  await look('360');
  await page.getByTestId('phone-tab-products').click();
  await page.getByTestId('phone-tab-cart').click();
  await expect(page.getByTestId('cart-checkout')).toBeVisible();
  await expect(list).toHaveCount(0);
  await shot(page, '360-cart-again');
  say('first cashier', credentials.email);
});
