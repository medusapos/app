// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ReceiptReprintView } from '../components/receipt-reprint-view';
import { sampleReceipt, saveReceiptTemplate } from '../lib/receipt-templates';
import { saveSession } from '../lib/session';
import { SessionProvider } from '../lib/session-context';

vi.mock('../lib/outbox-context', async (original) => ({
  ...await original<typeof import('../lib/outbox-context')>(), useOutboxOrders: vi.fn(() => null),
}));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('reprints with the saved Gift Receipt in the web frame', async () => {
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  const baseUrl = 'https://store.test';
  saveSession(localStorage, { baseUrl, email: 'admin@store.test', token: 'token' });
  saveReceiptTemplate(localStorage, baseUrl, 'gift');
  const receipt = sampleReceipt({ name: 'Reprint shop', currency: 'USD' });
  render(<SessionProvider><ReceiptReprintView receipt={receipt} onBack={vi.fn()} testID="reprint" /></SessionProvider>);
  const page = (await screen.findByTestId('receipt-thermal-frame')).getAttribute('srcdoc');
  expect(page).toContain('Gift Receipt');
  expect(page).toContain('Reprint shop');
});
