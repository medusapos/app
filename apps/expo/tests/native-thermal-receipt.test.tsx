// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { NativeThermalReceipt } from '../components/native-thermal-receipt';
import { receiptTemplatePage, sampleReceipt } from '../lib/receipt-templates';

const receipt = sampleReceipt({ name: 'Test shop', address: '1 High Street', currency: 'EUR' });
afterEach(cleanup);

describe.each(['58mm', '80mm'] as const)('native thermal receipt on %s paper', (paper) => {
  it('shows the store, every item and the total', () => {
    render(<NativeThermalReceipt receipt={receipt} paper={paper} />);
    const text = screen.getByTestId('receipt-thermal-native').textContent;
    expect(text).toContain(receipt.header.storeName);
    for (const item of receipt.lineItems) expect(text).toContain(item.name);
    expect(text).toContain('17.50');
  });

  it('matches the printed page including every item and amount', () => {
    const page = new DOMParser().parseFromString(receiptTemplatePage(paper, receipt), 'text/html');
    // The HTML cut rule ends with scissors. The native rule has no text.
    const printed = page.body.textContent!.replace(/\s/g, '').replace(/✂$/, '');
    render(<NativeThermalReceipt receipt={receipt} paper={paper} />);
    expect(screen.getByTestId('receipt-thermal-native').textContent!.replace(/\s/g, '')).toBe(printed);
  });
});

it('draws 58mm paper narrower than 80mm paper', () => {
  const { rerender } = render(<NativeThermalReceipt receipt={receipt} paper="58mm" />);
  const narrow = parseFloat(screen.getByTestId('receipt-thermal-native').style.width);
  rerender(<NativeThermalReceipt receipt={receipt} paper="80mm" />);
  expect(narrow).toBeLessThan(parseFloat(screen.getByTestId('receipt-thermal-native').style.width));
});

it('leads with the awaiting store line for an offline sale', () => {
  render(<NativeThermalReceipt receipt={{ ...receipt, awaitingStore: true }} paper="58mm" />);
  expect(screen.getByTestId('receipt-thermal-native').textContent).toMatch(/^Awaiting store · not yet confirmed/);
});
