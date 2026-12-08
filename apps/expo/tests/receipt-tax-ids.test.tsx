// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { Receipt } from '@tallyui/components';
import type { CustomerTaxId } from '@tallyui/core';
import { buildReceiptDataFromPosOrder, createOrderBuilder, finalizeOrder, type PosOrder } from '@tallyui/pos';
import { afterEach, describe, expect, it } from 'vitest';
import { receiptTemplatePage } from '../lib/receipt-templates';

// TallyUI 6.19.0 prints the sale's own Tax IDs (receipt-customer-tax-id under the Customer line); the app's
// footerSlot stopgap (receipt-tax-ids) is gone, so each ID prints once and only when the order holds it.
const TWO_IDS: CustomerTaxId[] = [{ type: 'eu_vat', value: 'DE123456789' }, { type: 'gb_vat', label: 'Registration', value: 'GB987654321' }];

function sale(taxIds?: CustomerTaxId[]) {
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
  builder.addLine({ productId: 'shirt', variantId: 'blue', name: 'Blue shirt', unitPrice: { amount: 1200, currency: 'EUR' } });
  builder.setCustomer({ id: 'cus_1', name: 'Ada Buyer', email: 'ada@example.com', ...(taxIds ? { taxIds } : {}) });
  builder.addPayment({ method: 'cash', amountMinor: 1200 });
  const order = builder.getSnapshot();
  const posOrder: PosOrder = { ...finalizeOrder(order), syncStatus: 'applied' };
  return { order, posOrder };
}
const store = { name: 'Test store' };
const paidReceipt = ({ order, posOrder }: ReturnType<typeof sale>) =>
  <Receipt order={order} posOrder={posOrder} store={store} cashier="Ada" registerId="reg_1" actions={false} />;
const reprintReceipt = ({ posOrder }: ReturnType<typeof sale>) =>
  <Receipt receipt={buildReceiptDataFromPosOrder(posOrder, { storeName: store.name })} posOrder={posOrder} actions={false} />;
const count = (text: string, part: string) => text.split(part).length - 1;
afterEach(cleanup);

describe.each([['paid screen / Print', paidReceipt], ['reprint', reprintReceipt]])('Standard receipt (%s)', (_, receipt) => {
  it('prints each of the sale’s two Tax IDs once, from TallyUI', () => {
    render(receipt(sale(TWO_IDS)));
    expect(screen.getAllByTestId('receipt-customer-tax-id').map((line) => line.textContent))
      .toEqual(['VAT ID: DE123456789', 'Registration: GB987654321']);
    expect(screen.getAllByText('VAT ID: DE123456789')).toHaveLength(1);
    expect(screen.getAllByText('Registration: GB987654321')).toHaveLength(1);
    expect(screen.queryByTestId('receipt-tax-ids')).toBeNull();
  });

  it.each([['absent', undefined], ['empty', []]])('prints no Tax ID line when the customer’s taxIds are %s', (_, taxIds) => {
    render(receipt(sale(taxIds)));
    expect(screen.getByText('Customer: Ada Buyer', { exact: false })).toBeTruthy();
    expect(screen.queryAllByTestId('receipt-customer-tax-id')).toHaveLength(0);
    expect(screen.queryByText(/VAT ID/)).toBeNull();
  });
});

it('prints nothing for a sent order whose stored sale holds no Tax IDs, though the cart’s customer had them', () => {
  const cart = sale(TWO_IDS).order;
  const { posOrder } = sale();
  // useSale's receipt stage gives Receipt the cart order in its stored form, without the IDs the stored sale lacks.
  const { taxIds: _dropped, ...storedCustomer } = cart.customer!;
  render(<Receipt order={{ ...cart, customer: storedCustomer }} posOrder={posOrder} store={store} cashier="Ada" registerId="reg_1" actions={false} />);
  expect(screen.queryAllByTestId('receipt-customer-tax-id')).toHaveLength(0);
  expect(screen.queryByText(/DE123456789/)).toBeNull();
});

describe.each(['80mm', '58mm'] as const)('thermal %s preview', (paper) => {
  it('prints each Tax ID value once with its label', () => {
    const page = receiptTemplatePage(paper, buildReceiptDataFromPosOrder(sale(TWO_IDS).posOrder, { storeName: store.name }));
    expect(count(page, 'DE123456789')).toBe(1);
    expect(count(page, 'GB987654321')).toBe(1);
    expect(page).toContain('VAT ID');
    expect(page).toContain('Registration');
  });

  it('prints no Tax ID for a sale that holds none', () => {
    const page = receiptTemplatePage(paper, buildReceiptDataFromPosOrder(sale().posOrder, { storeName: store.name }));
    expect(page).not.toContain('DE123456789');
    expect(page).not.toContain('VAT ID');
  });
});
