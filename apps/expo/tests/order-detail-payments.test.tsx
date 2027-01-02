// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { of } from 'rxjs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PortalHost } from '@tallyui/primitives';
import { formatMoney, type StoreOrder } from '@tallyui/core';
import { createOrderBuilder, finalizeOrder, type PaymentLegStatus, type PosOrder, type PosRefundCollection } from '@tallyui/pos';
import { OrderDetailSheet } from '../components/order-detail-sheet';
import { SummaryPayments } from '../components/summary-payments';
import { loadOrderRowDetails } from '../lib/order-billing';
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

/** What the row read makes of an order as Medusa answers it. */
async function unsettledOf(order: object) {
  const answer = { id: 'order_1', status: 'completed', currency_code: 'eur', summary: { pending_difference: 0 }, credit_lines: [], items: [], ...order };
  const fetch = async () => ({ ok: true, status: 200, json: async () => ({ orders: [answer] }) }) as Response;
  return (await loadOrderRowDetails({ connectorId: 'medusa', baseUrl: 'https://store.test', headers: {}, fetch }, ['order_1'])).unsettled.get('order_1');
}
const owing = (pending_difference: unknown, rest: object = {}) => ({ summary: { pending_difference }, ...rest });
const inReturn = (title: string, return_requested_quantity: number) => ({ title, detail: { return_requested_quantity } });
const giveBack = (amount: string) => `${amount} to give back. Refund it in Medusa Admin.`;
const returned = (text: string) => `${text} in a return in Medusa Admin, not received yet. Receive and refund it there.`;
const said = () => screen.queryAllByTestId(/^order-detail-open-/).map((node) => [node.getAttribute('data-testid')!.replace('order-detail-open-', ''), node.textContent]);
// A refund of 10.00 made on this till, as its own records hold it.
const tillRefund = { id: 'r1', orderId: 'order_1', status: 'applied', createdAt: '2027-01-02T10:00:00.000Z',
  envelope: { payload: { lines: [], totalMinor: 1000, reason: 'Damaged' } } };
const recordsOf = (...docs: object[]) => ({ find: () => ({ $: of(docs.map((doc) => ({ toJSON: () => doc }))) }) }) as unknown as PosRefundCollection;
const CAPTURED = '2027-01-02T09:00:00.000Z';
function sheetOf(props: Partial<Parameters<typeof OrderDetailSheet>[0]>, currency = 'EUR') {
  const builder = createOrderBuilder({ currency, taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
  builder.addLine({ productId: 'shirt', variantId: 'blue', name: 'Blue shirt', unitPrice: { amount: 1200, currency } });
  builder.addPayment({ method: 'cash', amountMinor: 1200 });
  const order = finalizeOrder(builder.getSnapshot());
  const view = (next: typeof props) => <SessionProvider><OrderDetailSheet order={order} onClose={vi.fn()} formatDate={iso => iso.slice(0, 10)}
    onRetry={vi.fn(async () => 1)} onFlush={vi.fn(async () => {})} capturedAt={CAPTURED} {...next} /><PortalHost /></SessionProvider>;
  const { rerender } = render(view(props));
  return (next: typeof props) => rerender(view(next));
}

it.each<[string, object, [string, string][], { capturedAt?: null; currency?: string }?]>([
  ['nothing open', owing(0), []],
  ['4.76 to pay', owing(4.76), [['owed', '€4.76 still to pay. Take it in Medusa Admin.']]],
  ['25.00 to pay on a payment not captured', owing(25), [], { capturedAt: null }],
  ['3.00 to give back', owing(-3), [['owed', giveBack('€3.00')]]],
  ['less than a cent to give back', owing(-0.004), []],
  ['less than a cent to pay', owing(0.004), []],
  ['yen', owing(-3, { currency_code: 'jpy' }), [['owed', giveBack(formatMoney({ amount: 3, currency: 'JPY' })!)]], { currency: 'JPY' }],
  ['dinars', owing(-1.234, { currency_code: 'kwd' }), [['owed', giveBack(formatMoney({ amount: 1234, currency: 'KWD' })!)]], { currency: 'KWD' }],
  ['one item in a return', owing(0, { items: [inReturn('Shirt', 1)] }), [['return-0', returned('1 × Shirt is')]]],
  ['one item in a return on a payment not captured', owing(25, { items: [inReturn('Shirt', 1)] }), [['return-0', returned('1 × Shirt is')]], { capturedAt: null }],
  ['items of two lines in a return', owing(0, { items: [inReturn('Shirt', 2), inReturn('Cap', 1)] }), [['return-0', returned('2 × Shirt are')], ['return-1', returned('1 × Cap is')]]],
  ['an item in a return and 10.00 to give back', owing(-10, { items: [inReturn('Shirt', 1)] }), [['owed', giveBack('€10.00')], ['return-0', returned('1 × Shirt is')]]],
  ['10.00 to give back and a credit of 4.00', owing(-10, { credit_lines: [{ amount: 4 }] }), []],
  ['10.00 to give back and a credit under a cent', owing(-10, { credit_lines: [{ amount: 0.004 }] }), [['owed', giveBack('€10.00')]]],
  ['a canceled order', owing(-10, { status: 'canceled' }), []],
  ['no figures', { summary: undefined }, []],
  ['a figure that is not a number', owing('-10'), []],
])('the till sheet says what is open instead of Paid in full: %s', async (_name, answer, sentences, { capturedAt = CAPTURED, currency } = {}) => {
  sheetOf({ unsettled: await unsettledOf(answer), capturedAt }, currency);
  await screen.findByTestId('order-detail');
  expect(said()).toEqual(sentences);
  expect(!!screen.queryByTestId('order-detail-paid-in-full')).toBe(!sentences.length);
  for (const node of screen.queryAllByTestId(/^order-detail-open-/)) expect(classes(node)).toEqual(expect.arrayContaining(['text-sm', 'text-warning-text']));
});

const copy = (refunds: StoreOrder['refunds']): StoreOrder => ({
  id: 'order_1', reference: '1001', status: 'completed', placedAt: CAPTURED, currency: 'EUR', pricesIncludeTax: false, customer: null, fees: [], shipping: [],
  coupons: [], taxLines: [], discountMinor: 0, discountTaxMinor: 0, taxMinor: 0, totalMinor: 1200, lines: [], payments: [{ id: 'pay_1', method: 'cash', amountMinor: 1200 }], refunds });
const offerRefunds = () => saveSession(localStorage, { baseUrl: 'https://store.test', email: 'admin@store.test', token: 'token',
  capabilities: { orderCreate: 1, orderRefund: 1, pluginContract: 7 } });

it('the till sheet names Medusa Admin once when there is money to give back, and keeps its line otherwise', async () => {
  offerRefunds();
  const props = { refunds: recordsOf(), storeOrder: copy([{ id: 'r1', amountMinor: 200 }]) };
  const show = sheetOf(props);
  expect((await screen.findByTestId('order-refund-admin')).textContent).toBe('Refund it in Medusa Admin.');
  show({ ...props, unsettled: await unsettledOf(owing(4.76)) });
  expect(said()).toHaveLength(1);
  expect(screen.getByTestId('order-refund-admin')).toBeTruthy();
  show({ ...props, unsettled: await unsettledOf(owing(-3)) });
  expect(said()).toEqual([['owed', giveBack('€3.00')]]);
  expect(screen.queryByTestId('order-refund-admin')).toBeNull();
});

it('the till sheet says nothing while its own refund is on its way, and says it again beside the refund that landed', async () => {
  offerRefunds();
  const props = { refunds: recordsOf(tillRefund), unsettled: await unsettledOf(owing(-10, { items: [inReturn('Shirt', 1)] })) };
  const show = sheetOf({ ...props, storeOrder: copy([]) });
  await screen.findByTestId('order-detail-refunded');
  expect(said()).toEqual([]);
  show({ ...props, storeOrder: copy([{ id: 'refund_1', amountMinor: 1000, lines: [] }]) });
  expect(said()).toEqual([['owed', giveBack('€10.00')], ['return-0', returned('1 × Shirt is')]]);
  expect(screen.getByTestId('order-detail-refunded').textContent).toBe(`−${money(1000)}`);
});
