// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { orderReference } from '@tallyui/components';
import { formatMoney } from '@tallyui/core';
import { buildReceiptData, createOrderBuilder, finalizeOrder } from '@tallyui/pos';
import { PaidSummary } from '../components/paid-summary';

afterEach(cleanup);

function renderSummary() {
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
  builder.addLine({ productId: 'shirt', name: 'Shirt', quantity: 2, unitPrice: { amount: 1200, currency: 'EUR' }, regularUnitPriceMinor: 1200 });
  builder.addLine({ productId: 'hat', name: 'Hat', quantity: 3, unitPrice: { amount: 350, currency: 'EUR' }, regularUnitPriceMinor: 425 });
  builder.addPayment({ method: 'cash', amountMinor: builder.getSnapshot().totalMinor });
  const order = builder.getSnapshot();
  const posOrder = finalizeOrder(order);
  render(<PaidSummary order={order} posOrder={posOrder} storeName="Store" taxLabel={() => 'Tax'} awaiting={false} />);
  return { order, posOrder };
}

it('heads the cart columns with Qty, Item, Price and Total', () => {
  renderSummary();
  expect(screen.getAllByRole('columnheader').map((head) => head.textContent)).toEqual(['Qty', 'Item', 'Price', 'Total']);
});

it('strikes the regular price only on the sale line, alongside its unit price', () => {
  const { order } = renderSummary();
  const [shirt, hat] = order.lineItems;
  const saleLine = within(screen.getByTestId(`paid-summary-line-${hat.id}`));
  expect(saleLine.getByLabelText('Regular price €4.25').style.textDecoration).toContain('line-through');
  expect(saleLine.getByText('€3.50')).toBeTruthy();
  expect(within(screen.getByTestId(`paid-summary-line-${shirt.id}`)).queryByLabelText(/^Regular price/)).toBeNull();
});

it('titles the summary with the finalized order reference, Guest and Today', () => {
  const { posOrder } = renderSummary();
  expect(screen.getByTestId('paid-summary-title').textContent).toContain(`${orderReference(posOrder)} · Guest · Today · `);
});

it('shows each receipt line total and confirms payment in full', () => {
  const { order } = renderSummary();
  const receipt = buildReceiptData(order, { storeName: 'Store' });
  order.lineItems.forEach((line, index) => {
    const total = formatMoney({ amount: receipt.lineItems[index].displayAmountMinor, currency: order.currency })!;
    expect(within(screen.getByTestId(`paid-summary-line-${line.id}`)).getByText(total)).toBeTruthy();
  });
  expect(screen.getByText('Paid in full')).toBeTruthy();
});
