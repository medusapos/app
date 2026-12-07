// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import { Receipt } from '@tallyui/components';
import { afterEach, expect, it } from 'vitest';
import { receiptTaxIdsFooter } from '../components/receipt-tax-ids';
import { sampleReceipt } from '../lib/receipt-templates';

const receipt = sampleReceipt({ name: 'Test store', currency: 'EUR' });
afterEach(cleanup);

it('prints the sale’s tax ID inside the Standard receipt footer', () => {
  render(<Receipt receipt={receipt} actions={false} footerSlot={receiptTaxIdsFooter([{ type: 'eu_vat', value: 'DE123456789' }])} />);
  expect(within(screen.getByTestId('receipt-footer')).getByText('VAT ID: DE123456789')).toBeTruthy();
});

it('draws no receipt footer without tax IDs', () => {
  render(<Receipt receipt={receipt} actions={false} footerSlot={receiptTaxIdsFooter(undefined)} />);
  expect(screen.queryByTestId('receipt-footer')).toBeNull();
  expect(screen.queryByTestId('receipt-tax-ids')).toBeNull();
});
