// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PortalHost } from '@tallyui/primitives';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GiftReceiptPreview } from '../components/gift-receipt-preview';
import { ReceiptReprintView } from '../components/receipt-reprint-view';
import { sampleReceipt } from '../lib/receipt-templates';
import { saveSession } from '../lib/session';
import { SessionProvider } from '../lib/session-context';

vi.mock('../lib/outbox-context', async (original) => ({
  ...await original<typeof import('../lib/outbox-context')>(), useOutboxOrders: vi.fn(() => null),
}));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const receipt = sampleReceipt({ name: 'Reprint shop', currency: 'USD' });

beforeEach(async () => {
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  const baseUrl = 'https://store.test';
  saveSession(localStorage, { baseUrl, email: 'admin@store.test', token: 'token' });
  render(<SessionProvider><ReceiptReprintView orders={null} receipt={receipt} onBack={vi.fn()} testID="reprint" /><PortalHost /></SessionProvider>);
  fireEvent.click(await screen.findByTestId('receipt-template-select'));
  fireEvent.click(await screen.findByTestId('receipt-template-option-gift'));
});

it('reprints with a picked Gift Receipt in the web frame', async () => {
  const page = (await screen.findByTestId('receipt-thermal-frame')).getAttribute('srcdoc');
  expect(page).toContain('Gift Receipt');
  expect(page).toContain('Reprint shop');
});

it('opens a fresh reprint on Standard after picking Gift', async () => {
  expect(screen.getByTestId('receipt-template-select').textContent).toBe('Gift Receipt');
  cleanup();
  render(<SessionProvider><ReceiptReprintView orders={null} receipt={receipt} onBack={vi.fn()} testID="reprint" /></SessionProvider>);
  expect((await screen.findByTestId('receipt-template-select')).textContent).toBe('Standard Receipt');
  expect(screen.queryByTestId('receipt-thermal-frame')?.getAttribute('srcdoc') ?? '').not.toContain('Gift Receipt');
});

it('ends the native preview with the order number and the day, or the number alone for an unreadable date', () => {
  const foot = (date: string) => {
    cleanup();
    render(<GiftReceiptPreview receipt={{ ...receipt, header: { ...receipt.header, orderNumber: '#1042', date } }} />);
    return screen.getByTestId('gift-receipt-foot').textContent;
  };
  expect(foot(new Date(2026, 11, 23, 0, 5).toISOString())).toBe('#1042 · 2026-12-23');
  expect(foot('not a date')).toBe('#1042');
});
