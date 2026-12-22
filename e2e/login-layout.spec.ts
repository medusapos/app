import { expect } from '@playwright/test';
import { test } from './helpers';

test('the sign-in card is vertically centred when it fits', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.goto('/login');
  await page.waitForLoadState('networkidle');

  const scroll = page.getByTestId('login-scroll');
  const box = (await scroll.boundingBox())!;
  const label = (await scroll.getByText("Your store's address", { exact: true }).boundingBox())!;
  const feedback = (await scroll.getByRole('link', { name: 'Send feedback' }).boundingBox())!;
  const cardCentre = (label.y + feedback.y + feedback.height) / 2;
  expect(Math.abs(cardCentre - (box.y + box.height / 2))).toBeLessThanOrEqual(2);
});

test('a short screen can scroll to Send feedback and back to the store address', async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await page.goto('/login');
  await page.waitForLoadState('networkidle');

  const feedback = page.getByRole('link', { name: 'Send feedback' });
  await feedback.scrollIntoViewIfNeeded();
  await expect(feedback).toBeInViewport({ ratio: 1 });
  const backend = page.getByLabel("Your store's address", { exact: true });
  await backend.scrollIntoViewIfNeeded();
  await expect(backend).toBeInViewport({ ratio: 1 });
});
