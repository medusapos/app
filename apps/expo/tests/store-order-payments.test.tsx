// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import { of } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatMoney, type StoreOrder } from '@tallyui/core';
import type { PosRefundCollection } from '@tallyui/pos';
import { PortalHost } from '@tallyui/primitives';
import { StoreOrderDetailSheet } from '../components/store-order-detail-sheet';
import { loadOrderRowDetails, type StoreOrderTenderedChange } from '../lib/order-billing';
import { saveSession } from '../lib/session';
import { SessionProvider } from '../lib/session-context';

vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));

const cash = { id: 'pay_cash', method: 'cash', kind: 'cash', amountMinor: 1200 } as const;
const sale: StoreOrder = {
  id: 'order_1', reference: '1001', status: 'completed', placedAt: '2026-11-30T09:00:00.000Z', currency: 'EUR',
  pricesIncludeTax: false, customer: null, fees: [], taxLines: [], taxMinor: 0, refunds: [],
  lines: [{ id: 'shirt', name: 'Blue shirt', quantity: 1, subtotalMinor: 1200, subtotalTaxMinor: 0, totalMinor: 1200, taxMinor: 0 }],
  discountMinor: 0, discountTaxMinor: 0, coupons: [], shipping: [], totalMinor: 1200,
  payments: [cash], clientOrderId: 'pos_sale_1',
};

async function openSheet(overrides: Partial<StoreOrder> = {}, tendered?: StoreOrderTenderedChange, capturedAt?: string | null,
  more: Pick<Parameters<typeof StoreOrderDetailSheet>[0], 'unsettled' | 'refunds'> = {}) {
  const order = { ...sale, ...overrides };
  render(<SessionProvider><StoreOrderDetailSheet order={order} refundOrder={order} tendered={tendered} capturedAt={capturedAt} {...more} onClose={vi.fn()} formatDate={iso => iso.slice(0, 10)} />
    <PortalHost /></SessionProvider>);
  return within(await screen.findByTestId('store-order-detail-sheet'));
}

afterEach(cleanup);

type Fiber = { type: unknown; memoizedProps?: { className?: string }; return: Fiber | null };
/** react-native-web drops className in jsdom, so read it off the nearest component above the host node. */
function classes(node: Element) {
  const key = Object.keys(node).find((name) => name.startsWith('__reactFiber$'))!;
  for (let fiber = (node as unknown as Record<string, Fiber>)[key].return; fiber && typeof fiber.type !== 'string'; fiber = fiber.return) {
    if (fiber.memoizedProps?.className) return fiber.memoizedProps.className.split(/\s+/);
  }
  return [];
}

it('the store order sheet is as wide as the refund panel (v2 w-160)', async () => {
  await openSheet();
  expect(classes(screen.getByTestId('store-order-detail-sheet'))).toEqual(expect.arrayContaining(['right-0', 'w-full', 'max-w-[640px]']));
});

describe('store order detail payments', () => {
  it('marks an exactly covered till order paid in full and shows its captured cash payment', async () => {
    const sheet = await openSheet({}, { tenderedMinor: 2000, changeMinor: 800 });
    expect(sheet.getByText('Payment')).toBeTruthy();
    const row = sheet.getByTestId('store-order-detail-payment-pay_cash');
    expect(row.textContent).toContain('Cash');
    expect(row.textContent).toContain(formatMoney({ amount: cash.amountMinor, currency: sale.currency }));
    expect(within(row).getByText('Paid')).toBeTruthy();
    expect(within(row).getByTestId('store-order-detail-payment-tendered')).toBeTruthy();
    expect(sheet.getByTestId('store-order-detail-paid-in-full').textContent).toBe('Paid in full');
  });

  it('keeps the Payment heading when there are no payments', async () => {
    const sheet = await openSheet({ payments: [] }, undefined, null);
    expect(sheet.getByText('Payment')).toBeTruthy();
    expect(sheet.queryByText('No payments yet')).toBeNull();
  });

  it.each([
    ['pending till', { status: 'pending' }],
    ['pending web', { status: 'pending', clientOrderId: undefined }],
    ['requires_action', { status: 'requires_action' }],
  ] as const)('shows No payments yet for a %s order without payments', async (_, overrides) => {
    const sheet = await openSheet({ payments: [], ...overrides }, undefined, null);
    expect(sheet.getByText('Payment')).toBeTruthy();
    expect(sheet.getByTestId('store-order-detail-no-payments').textContent).toBe('No payments yet');
  });

  it.each<[string, Partial<StoreOrder>]>([
    ['canceled', { status: 'canceled' }],
    ['a zero total', { totalMinor: 0 }],
    ['no payment needed', { needsPayment: false }],
    ['an unreadable payment record', { paymentRecordUnreadable: true }],
    ['one refund', { refunds: [{ id: 'refund_1', amountMinor: 300 }] }],
    ['one payment', { payments: [cash] }],
  ])('omits No payments yet for %s', async (_, overrides) => {
    const sheet = await openSheet({ status: 'pending', payments: [], ...overrides }, undefined, null);
    expect(sheet.queryByText('No payments yet')).toBeNull();
  });

  it('says nothing about an unpaid order until its payments are read', async () => {
    const sheet = await openSheet({ status: 'pending', payments: [] });
    expect(sheet.getByText('Payment')).toBeTruthy();
    expect(sheet.queryByTestId('store-order-detail-no-payments')).toBeNull();
  });

  it('does not mark a till order paid in full while the store says it still needs payment', async () => {
    const sheet = await openSheet({ needsPayment: true });
    expect(sheet.queryByTestId('store-order-detail-paid-in-full')).toBeNull();
  });

  it('does not mark a till order paid in full while a returned line awaits its refund', async () => {
    const returned = await openSheet({ lines: [{ ...sale.lines[0], returnedQuantity: 1 }], totalMinor: 0 });
    expect(returned.queryByTestId('store-order-detail-paid-in-full')).toBeNull();
    expect(returned.getByTestId('store-order-detail-payment-pay_cash')).toBeTruthy();

    cleanup();
    const unreturned = await openSheet({ lines: [{ ...sale.lines[0], returnedQuantity: 0 }] });
    expect(unreturned.getByTestId('store-order-detail-paid-in-full').textContent).toBe('Paid in full');
  });

  it('marks the payment paid but not the order when the till took less than the total', async () => {
    const sheet = await openSheet({ payments: [{ ...cash, amountMinor: 1199 }] });
    expect(within(sheet.getByTestId('store-order-detail-payment-pay_cash')).getByText('Paid')).toBeTruthy();
    expect(sheet.queryByTestId('store-order-detail-paid-in-full')).toBeNull();
  });

  it('keeps a fully covered web payment as a plain label and amount', async () => {
    const sheet = await openSheet({ clientOrderId: undefined });
    const row = sheet.getByText('Cash').parentElement!;
    let fiber = Reflect.get(row, Object.keys(row).find(key => key.startsWith('__reactFiber$'))!).return;
    while (!fiber.memoizedProps?.className) fiber = fiber.return;
    expect(fiber.memoizedProps.className.split(/\s+/)).toContain('border-b');
    expect(sheet.queryByTestId('store-order-detail-payment-pay_cash-status')).toBeNull();
    expect(row.textContent).toBe(`Cash${formatMoney({ amount: cash.amountMinor, currency: sale.currency })}`);
    expect(sheet.queryByTestId('store-order-detail-payment-pay_cash')).toBeNull();
    expect(sheet.queryByTestId('store-order-detail-paid-in-full')).toBeNull();
  });

  it.each([['till', sale.clientOrderId], ['web', undefined]])('dates the one captured payment of a %s order, and none of two', async (_, clientOrderId) => {
    const at = '2026-12-01T10:00:00.000Z';
    const sheet = await openSheet({ clientOrderId }, { tenderedMinor: 2000, changeMinor: 800 }, at);
    const row = within(sheet.getByTestId('store-order-detail-payment-pay_cash'));
    expect(row.getByTestId('store-order-detail-payment-pay_cash-time').textContent).toBe('Captured 2026-12-01');
    expect(row.getByText('Paid')).toBeTruthy();
    expect(row.queryAllByTestId('store-order-detail-payment-tendered')).toHaveLength(clientOrderId ? 1 : 0);
    cleanup();
    const split = await openSheet({ clientOrderId, payments: [{ ...cash, amountMinor: 500 }, { ...cash, id: 'pay_2', amountMinor: 700 }] }, undefined, at);
    expect(split.queryByText(/^Captured/)).toBeNull();
    expect(split.queryAllByText('Paid')).toHaveLength(clientOrderId ? 2 : 0);
  });

  it('does not mark a refunded till order paid in full', async () => {
    const sheet = await openSheet({ refunds: [{ id: 'refund_1', amountMinor: 300 }] });
    expect(sheet.getByTestId('store-order-detail-refunded')).toBeTruthy();
    expect(sheet.queryByTestId('store-order-detail-paid-in-full')).toBeNull();
  });

  it('shows each tender with its own label and counts both toward the total', async () => {
    const sheet = await openSheet({ payments: [{ ...cash, amountMinor: 500 }, { method: 'card', kind: 'external', amountMinor: 700 }] });
    expect(sheet.getByText('Payments')).toBeTruthy();
    const cashRow = within(sheet.getByTestId('store-order-detail-payment-pay_cash'));
    const cardRow = within(sheet.getByTestId('store-order-detail-payment-1'));
    expect(cashRow.getByText('Cash')).toBeTruthy();
    expect(cashRow.getByText('Paid')).toBeTruthy();
    expect(cardRow.getByText('Card terminal')).toBeTruthy();
    expect(cardRow.getByText('Paid')).toBeTruthy();
    expect(sheet.getByTestId('store-order-detail-paid-in-full').textContent).toBe('Paid in full');
  });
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
const said = () => screen.queryAllByTestId(/^store-order-detail-open-/).map((node) => [node.getAttribute('data-testid')!.replace('store-order-detail-open-', ''), node.textContent]);
// A refund of 10.00 made on this till, as its own records hold it.
const tillRefund = { id: 'r1', orderId: 'order_1', status: 'applied', createdAt: '2027-01-02T10:00:00.000Z',
  envelope: { payload: { lines: [], totalMinor: 1000, reason: 'Damaged' } } };
const recordsOf = (...docs: object[]) => ({ find: () => ({ $: of(docs.map((doc) => ({ toJSON: () => doc }))) }) }) as unknown as PosRefundCollection;
const CAPTURED = '2027-01-02T09:00:00.000Z';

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
])('the store sheet says what is open instead of Paid in full: %s', async (_name, answer, sentences, { capturedAt = CAPTURED, currency = 'EUR' } = {}) => {
  await openSheet({ currency }, undefined, capturedAt, { unsettled: await unsettledOf(answer) });
  expect(said()).toEqual(sentences);
  expect(!!screen.queryByTestId('store-order-detail-paid-in-full')).toBe(!sentences.length);
  for (const node of screen.queryAllByTestId(/^store-order-detail-open-/)) expect(classes(node)).toEqual(expect.arrayContaining(['text-sm', 'text-warning-text']));
});

describe('the store sheet where the till refunds', () => {
  beforeEach(() => {
    const data = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value); },
      removeItem: (key: string) => { data.delete(key); } });
    saveSession(localStorage, { baseUrl: 'https://store.test', email: 'admin@store.test', token: 'token', capabilities: { orderCreate: 1, orderRefund: 1, pluginContract: 7 } });
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('a web order names Medusa Admin once when there is money to give back, and keeps its line otherwise', async () => {
    for (const [answer, sentence, line] of [[owing(0), undefined, true], [owing(4.76), '€4.76 still to pay. Take it in Medusa Admin.', true],
      [owing(-11.9), giveBack('€11.90'), false]] as const) {
      const sheet = await openSheet({ clientOrderId: undefined }, undefined, CAPTURED, { unsettled: await unsettledOf(answer) });
      expect(said().map(([, text]) => text)).toEqual(sentence ? [sentence] : []);
      expect(sheet.queryByTestId('store-order-refund-admin')?.textContent).toBe(line ? 'Refund it in Medusa Admin.' : undefined);
      cleanup();
    }
  });

  it('says nothing while this till\'s refund is on its way, and says it again beside the refund that landed', async () => {
    const more = { refunds: recordsOf(tillRefund), unsettled: await unsettledOf(owing(-10, { items: [inReturn('Shirt', 1)] })) };
    for (const refunds of [[], [{ id: 'refund_1', amountMinor: 1000, lines: [] }]]) {
      const sheet = await openSheet({ refunds }, undefined, CAPTURED, more);
      expect((await sheet.findByTestId('store-order-detail-refunded')).textContent).toContain('10.00');
      expect(said()).toEqual(refunds.length ? [['owed', giveBack('€10.00')], ['return-0', returned('1 × Shirt is')]] : []);
      cleanup();
    }
  });
});
