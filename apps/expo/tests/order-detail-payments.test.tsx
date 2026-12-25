// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PortalHost } from '@tallyui/primitives';
import { formatMoney } from '@tallyui/core';
import { createOrderBuilder, finalizeOrder, type PaymentLegStatus, type PosOrder } from '@tallyui/pos';
import { OrderDetailSheet } from '../components/order-detail-sheet';
import { SummaryPayments } from '../components/summary-payments';
import { saveSession } from '../lib/session';
import { SessionProvider } from '../lib/session-context';
import { saveCachedSettings } from '../lib/store-settings';

vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('react-native', async (original) => {
  const actual = await original<typeof import('react-native')>();
  return { ...actual, Text: (props: import('react-native').TextProps) =>
    <actual.Text {...props} {...{ dataSet: { class: props.className } }} /> };
});

beforeEach(() => {
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  saveSession(localStorage, { baseUrl: 'https://store.test', email: 'admin@store.test', token: 'token' });
  saveCachedSettings(localStorage, 'https://store.test', { storeName: 'Default Store', currency: 'EUR',
    location: { id: 'loc_1', name: 'European Warehouse', addressLine: 'Street 1, Copenhagen', countryCode: 'dk' } });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const money = (amount: number) => formatMoney({ amount, currency: 'EUR' });

function classes(node: Element): string[] {
  let fiber = Reflect.get(node, Object.keys(node).find(key => key.startsWith('__reactFiber$'))!).return;
  while (!fiber.memoizedProps?.className) fiber = fiber.return;
  return fiber.memoizedProps.className.split(/\s+/);
}

async function showSale(...payments: (PosOrder['payments'][number] & { status?: PaymentLegStatus })[]) {
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
  builder.addLine({ productId: 'shirt', variantId: 'blue', name: 'Blue shirt', unitPrice: { amount: 1200, currency: 'EUR' } });
  builder.addPayment({ method: 'cash', amountMinor: 1200 });
  const order = { ...finalizeOrder(builder.getSnapshot()), payments };
  render(<SessionProvider><OrderDetailSheet order={order} onClose={vi.fn()} formatDate={iso => iso.slice(0, 10)}
    onRetry={vi.fn(async () => 1)} onFlush={vi.fn(async () => {})} /><PortalHost /></SessionProvider>);
  await screen.findByTestId('order-detail');
}

it('cash sale with change shows Paid status, the tendered line and Paid in full', async () => {
  await showSale({ id: 'cash', method: 'cash', amountMinor: 1200, tenderedMinor: 2000, changeMinor: 800, status: 'captured' });
  expect(classes(screen.getByTestId('order-detail-payment-cash'))).toEqual(expect.arrayContaining(['border-b', 'py-2']));
  expect(classes(screen.getByText('Payment'))).toEqual(expect.arrayContaining(['text-base', 'text-foreground']));
  expect(classes(screen.getByText('Cash'))).toEqual(expect.arrayContaining(['text-base', 'font-medium']));
  expect(classes(screen.getByTestId('order-detail-payment-cash-tendered'))).toContain('text-xs');
  expect(screen.getByText('Payment')).toBeTruthy();
  expect(screen.getByText('Cash').getAttribute('data-class')).not.toContain('font-semibold');
  expect(screen.getByTestId('order-detail-payment-cash-status').textContent).toBe('Paid');
  expect(screen.getByTestId('order-detail-payment-cash-tendered').textContent).toBe(`Tendered ${money(2000)} · change ${money(800)}`);
  expect(screen.getByTestId('order-detail-paid-in-full').textContent).toBe('Paid in full');
  expect(screen.queryByTestId('order-detail-payment-change-cash')).toBeNull();
});

it('keeps the paid summary method semibold and its tendered line at the default size', () => {
  render(<SummaryPayments currency="EUR" totalMinor={1200} paidMinor={1200}
    payments={[{ id: 'cash', label: 'Cash', amountMinor: 1200, tenderedMinor: 2000, changeMinor: 800 }]} />);
  expect(classes(screen.getByText('Cash'))).toContain('font-semibold');
  expect(classes(screen.getByTestId('summary-payment-cash-tendered'))).not.toContain('text-xs');
});

it('split sale draws each leg with its status, only the cash leg has a tendered line', async () => {
  await showSale({ id: 'card', method: 'external', amountMinor: 500 },
    { id: 'cash', method: 'cash', amountMinor: 700, tenderedMinor: 1000, changeMinor: 300 });
  expect(screen.getByText('Payments')).toBeTruthy();
  expect(screen.getByTestId('order-detail-payment-card-status').textContent).toBe('Captured');
  expect(screen.getByTestId('order-detail-payment-cash-status').textContent).toBe('Paid');
  expect(screen.queryByTestId('order-detail-payment-card-tendered')).toBeNull();
  expect(screen.getByTestId('order-detail-payment-cash-tendered').textContent).toBe(`Tendered ${money(1000)} · change ${money(300)}`);
  expect(screen.getByTestId('order-detail-paid-in-full').textContent).toBe('Paid in full');
});

it('keeps the Payment heading when a pay-back cuts one of two legs to zero', async () => {
  await showSale({ id: 'card', method: 'external', amountMinor: 1200 },
    { id: 'cash', method: 'cash', amountMinor: 0, paidBackMinor: 500 });
  expect(screen.getByText('Payment')).toBeTruthy();
});

it('paid below the total draws no Paid in full', async () => {
  await showSale({ id: 'cash', method: 'cash', amountMinor: 1000 });
  expect(screen.queryByTestId('order-detail-paid-in-full')).toBeNull();
});

it('a voided leg is struck through, reads Cancelled and does not count toward Paid in full', async () => {
  const voided = { id: 'card', method: 'external', amountMinor: 1200, status: 'voided' } as const;
  await showSale(voided, { id: 'cash', method: 'cash', amountMinor: 1200, status: 'captured' });
  expect(screen.getByText('Payments')).toBeTruthy();
  expect(screen.getByTestId('order-detail-payment-card-label').style.textDecoration).toContain('line-through');
  expect(screen.getByTestId('order-detail-payment-card-amount').style.textDecoration).toContain('line-through');
  expect(screen.getByTestId('order-detail-payment-card-status').textContent).toBe('Cancelled');
  expect(screen.getByTestId('order-detail-paid-in-full').textContent).toBe('Paid in full');
  cleanup();
  await showSale(voided);
  expect(screen.queryByTestId('order-detail-paid-in-full')).toBeNull();
});

it('a leg without status draws as captured (Paid)', async () => {
  await showSale({ id: 'cash', method: 'cash', amountMinor: 1200 });
  expect(screen.getByTestId('order-detail-payment-cash-status').textContent).toBe('Paid');
});

it('a leg with change and no tendered amount keeps its Change row', async () => {
  await showSale({ id: 'cash', method: 'cash', amountMinor: 1200, changeMinor: 300 });
  expect(screen.getByTestId('order-detail-payment-change-cash').textContent).toBe(`Change${money(300)}`);
  expect(screen.queryByTestId('order-detail-payment-cash-tendered')).toBeNull();
});
