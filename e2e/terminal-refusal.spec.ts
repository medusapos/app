import path from 'node:path';
import { expect } from '@playwright/test';
import { openArea, sellBySku, signIn, test, type PostedCommand } from './helpers';

// medusapos#528: the store refuses a sale with tender_mismatch or overpaid from its payload alone, so a resend is refused
// again. Until TallyUI#1925 adds both codes to TallyUI's NOT_REQUEUEABLE, the app offers neither Retry in Needs attention
// nor Sync in the order sheet for them, and the sheet adds a plain reason line. The refusal is routed: the sale never
// reaches Medusa, so no stock moves and nothing needs giving back.
// order-detail.ts's TERMINAL_REFUSAL_TEXT, as the sheet shows it.
const REASON = "The store refused the payments on this sale, so it can't be sent again. Take it again as a new sale.";

test('a sale refused tender_mismatch offers no Retry or Sync, and the sheet says why', async ({ page }) => {
  await signIn(page);
  const sold: string[] = [];
  await page.route('**/tally/v1/commands', async (route) => {
    const { commands } = route.request().postDataJSON() as { commands: PostedCommand<{ clientOrderId: string }>[] };
    for (const command of commands) if (command.type === 'order.create') sold.push(command.payload.clientOrderId);
    await route.fulfill({ json: { results: commands.map((command) => ({
      id: command.id, status: 'rejected',
      error: { code: 'tender_mismatch', message: 'forced tender_mismatch for e2e' },
    })) } });
  });
  await sellBySku(page, ['E2E-3'], 'exact');
  await expect.poll(() => sold.length).toBeGreaterThan(0);
  await page.unroute('**/tally/v1/commands');
  const clientId = sold[0]!;

  await openArea(page, 'Orders');
  const row = page.getByTestId(`orders-attention-row-${clientId}`);
  const notices = page.getByTestId(`orders-attention-row-${clientId}-notices`);
  // TallyUI's own sentence for a code it doesn't know: the refusal has landed before Retry is looked for.
  await expect(notices.getByText("The online store refused this sale. Ask the store owner to look at the till's sync log.",
    { exact: true })).toBeVisible();
  await expect(row.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(0);
  await expect(notices.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(0);

  await row.getByRole('button', { name: /^Open order / }).click();
  const sheet = page.getByTestId('order-detail-sheet');
  await expect(sheet.getByTestId('order-detail-terminal-refusal')).toHaveText(REASON);
  await expect(sheet.getByTestId('order-detail-close')).toBeVisible();
  await expect(sheet.getByTestId('order-detail-sync')).not.toBeVisible();
  await sheet.screenshot({ path: path.resolve(__dirname, '.tmp/capture/terminal-refusal-sheet.png') });
});
