// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createRxDatabase, randomToken } from 'rxdb';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateAjvStorage } from 'rxdb/plugins/validate-ajv';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatMoney, type StoreOrder, type StoreOrderRefund } from '@tallyui/core';
import { addPosRefundCollection, createOrderBuilder, finalizeOrder, type PaymentLegStatus, type PosOrder, type PosRefund } from '@tallyui/pos';
import { PortalHost } from '@tallyui/primitives';
import { OrderDetailSheet } from '../components/order-detail-sheet';
import { useRegister } from '../lib/register-context';
import { openRegisterFixture } from './register-fixture';
import { exactRefundMinor, unlandedRefunds } from '../components/order-refund-flow';
import { exactPaidMinor, isPartiallyRefunded, NetPaymentRow, OrderRefundsSection, RefundRow } from '../components/order-refunds-section';

vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('../lib/session-context', () => {
  const session = { baseUrl: 'https://store.test', email: 'admin@store.test', token: 't', capabilities: { orderRefund: 1, pluginContract: 7 } };
  return { useSession: () => ({ session }) };
});
vi.mock('../lib/register-context', async (original) => ({
  ...await original<typeof import('../lib/register-context')>(), useRegister: vi.fn(),
}));

// v2's Refunds section (AUDIT 19 · DEMO 10.3): the combination table's rows 2-8, rendered straight from built fixtures.
const money = (minor: number) => formatMoney({ amount: minor, currency: 'EUR' }) ?? '';
const line = (id: string, name: string, sku?: string): StoreOrder['lines'][number] => ({ id, name, ...(sku ? { sku } : {}), quantity: 2,
  subtotalMinor: 8022, subtotalTaxMinor: 978, totalMinor: 8022, taxMinor: 978, soldTotalMinor: 8022, soldTaxMinor: 978 });
const order = (refunds: StoreOrderRefund[], paidMinor = 9000): StoreOrder => ({
  id: 'order_1', reference: '1001', clientOrderId: 'sale-1', status: 'completed', placedAt: '2026-12-01T09:00:00.000Z', currency: 'EUR',
  pricesIncludeTax: false, customer: null, fees: [], shipping: [], coupons: [], taxLines: [], discountMinor: 0, discountTaxMinor: 0,
  lines: [line('line_1', 'Aim Analog Watch', '24-MG04'), line('line_2', 'Plain strap')], taxMinor: 978, totalMinor: 9000,
  payments: [{ id: 'pay_1', method: 'pp_system_default', amountMinor: paidMinor }], refunds,
});
// A refund of `units` of line_1 at 40.11 + 4.89 tax each.
const watch = (id: string, units: number, reason?: string): StoreOrderRefund => ({ id, amountMinor: 4500 * units, ...(reason ? { reason } : {}),
  lines: [{ orderLineId: 'line_1', quantity: units, netMinor: 4011 * units, taxMinor: 489 * units }] });
const pendingRefund = (totalMinor: number, lines: { orderLineId: string; quantity: number }[], reason = '', cashRoundingMinor?: number): PosRefund => {
  const createdAt = '2026-12-01T10:00:00.000Z';
  return { id: 'refund-1', commandId: 'cmd-1', orderId: 'order_1', registerId: 'register-1', sessionId: 'session-1', status: 'applied',
    createdAt, updatedAt: createdAt,
    envelope: { id: 'cmd-1', type: 'order.refund', version: 1, attempt: 1, deviceId: 'device-1', createdAt,
      payload: { clientRefundId: 'refund-1', orderId: 'order_1', registerId: 'register-1', sessionId: 'session-1', createdAt,
        lines: lines.map((entry) => ({ ...entry, restock: true })), shippingMinor: 0, adjustmentMinor: 0, totalMinor, destination: 'cash', reason,
        ...(cashRoundingMinor === undefined ? {} : { cashRoundingMinor }) } },
    result: { totalMinor, byMethod: { cash: totalMinor }, refunds: [{ id: 'tref_1:0', paymentId: 'pay_1', totalMinor, state: 'succeeded' }] },
  } as PosRefund;
};
// The sheet's two pieces: Net Payment from the payments it is given, and the section.
const show = (store: StoreOrder, { pending = [] as PosRefund[], paidMinor = store.payments[0].amountMinor, refundedMinor = 0, testID = 'order-refunds' } = {}) =>
  render(<>
    <NetPaymentRow testID="net" money={money} paidMinor={paidMinor} refundedMinor={refundedMinor} />
    <OrderRefundsSection storeOrder={store} pending={pending} money={money} testID={testID} />
  </>);
const text = (testID: string) => screen.getByTestId(testID).textContent;
// React Native Web drops className from the DOM. Read the props on the enclosing View or Text.
function classes(node: Element) {
  type Fiber = { type: unknown; memoizedProps?: { className?: string }; return: Fiber | null };
  let fiber = (node as unknown as Record<string, Fiber>)[Object.keys(node).find(key => key.startsWith('__reactFiber$'))!].return;
  while (fiber && typeof fiber.type !== 'string' && !fiber.memoizedProps?.className) fiber = fiber.return;
  return fiber?.memoizedProps?.className?.split(/\s+/);
}
// A till leg, and the till's own sale: one cash leg of 2.50 with R 2 on it (exact 2.48).
const leg = (id: string, amountMinor: number, status?: PaymentLegStatus): PosOrder['payments'][number] & { status?: PaymentLegStatus } =>
  ({ id, method: 'cash', amountMinor, ...(status ? { status } : {}) });
const roundedSale = () => ({ payments: [leg('leg_cash', 250)], cashRoundings: [{ paymentId: 'leg_cash', minor: 2 }] });
// Refunded as useOrderRefundFlow sums it: the store's refunds, then this till's unlanded records on the exact basis.
const refunded = (store: StoreOrder, pending: PosRefund[]) =>
  [...store.refunds.map((refund) => refund.amountMinor), ...pending.map(exactRefundMinor)].reduce((total, amount) => total + amount, 0);

afterEach(() => { cleanup(); vi.useRealTimers(); });

it.each([
  { refundedMinor: null, partial: false },
  { refundedMinor: 0, partial: false },
  { refundedMinor: 1, partial: true },
  { refundedMinor: 99, partial: true },
  { refundedMinor: 100, partial: false },
  { refundedMinor: 101, partial: false },
])('isPartiallyRefunded with 100 paid and $refundedMinor refunded returns $partial', ({ refundedMinor, partial }) => {
  expect(isPartiallyRefunded(100, refundedMinor)).toBe(partial);
});

describe('OrderRefundsSection', () => {
  it('shows two loading bars after the refund card', () => {
    const store = order([{ id: 'a', amountMinor: 600 }]);
    render(<OrderRefundsSection storeOrder={store} pending={[]} money={money} testID="refunds" details="loading" />);
    const bars = screen.getByTestId('refunds-loading');
    expect(bars.children).toHaveLength(2);
    expect(screen.getByTestId('refunds-card-0').nextElementSibling).toBe(bars);
  });

  it('shows a failed read above the refund card and retries once on press', () => {
    const store = order([{ id: 'a', amountMinor: 600 }]);
    const onRetry = vi.fn();
    render(<OrderRefundsSection storeOrder={store} pending={[]} money={money} testID="refunds" details="failed" onRetry={onRetry} />);
    const notice = screen.getByTestId('refunds-failed');
    expect(notice.textContent).toContain('Could not load refund details.');
    expect(notice.nextElementSibling).toBe(screen.getByTestId('refunds-card-0'));
    expect(text('refunds-retry')).toBe('Retry');
    fireEvent.click(screen.getByTestId('refunds-retry'));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it.each(['loading', 'failed'] as const)('renders nothing when %s without refunds', details => {
    render(<OrderRefundsSection storeOrder={order([])} pending={[]} money={money} testID="refunds" details={details} />);
    expect(screen.queryByTestId('refunds')).toBeNull();
    expect(screen.queryByTestId(`refunds-${details}`)).toBeNull();
  });

  it('moves each store card with its amount, reason and line when stamps arrive newest first', () => {
    const refunds = [watch('a', 1, 'Small'), watch('b', 2, 'Damaged'), watch('c', 3, 'Wrong item')];
    const props = { storeOrder: order(refunds), pending: [], money, testID: 'refunds' };
    const { rerender } = render(<OrderRefundsSection {...props} />);
    const nodes = refunds.map(({ id }, i) => {
      expect(text(`refunds-card-${i}-title`)).toBe(`Refund #${id}`);
      return screen.getByTestId(`refunds-card-${i}`);
    });
    const stamps = new Map(refunds.map(({ id }, i) => [id, { createdAt: `2026-12-20T1${i}:00:00Z` }]));
    rerender(<OrderRefundsSection {...props} stamps={stamps} />);
    [2, 1, 0].forEach((original, i) => {
      const card = `refunds-card-${i}`, units = original + 1;
      expect(text(`${card}-title`)).toBe(`Refund #${refunds[original].id}`);
      expect(screen.getByTestId(card)).toBe(nodes[original]);
      expect(text(`${card}-amount`)).toBe(`−${money(4500 * units)}`);
      expect(text(`${card}-reason`)).toBe(`“${refunds[original].reason}”`);
      expect(text(`${card}-line-0`)).toBe(`Aim Analog Watch24-MG04−${units}−${money(489 * units)}−${money(4011 * units)}`);
    });
  });

  it('keeps store order within tied stamps and then within undated refunds', () => {
    const store = order(['d', 'c', 'b', 'a'].map(id => watch(id, 1)));
    const stamp = { createdAt: '2026-12-20T09:00:00Z' };
    const stamps = new Map([['a', stamp], ['c', stamp]]);
    render(<OrderRefundsSection storeOrder={store} pending={[]} money={money} testID="refunds" stamps={stamps} />);
    expect(screen.getAllByTestId(/-title$/).map(node => node.textContent)).toEqual(['Refund #c', 'Refund #a', 'Refund #d', 'Refund #b']);
  });

  it('keeps an undated refund below a dated one whichever the store lists first', () => {
    const stamps = new Map([['a', { createdAt: '2026-12-20T09:00:00Z' }]]);
    for (const ids of [['a', 'b'], ['b', 'a']]) {
      render(<OrderRefundsSection storeOrder={order(ids.map(id => watch(id, 1)))} pending={[]} money={money} testID="refunds" stamps={stamps} />);
      expect(screen.getAllByTestId(/-title$/).map(node => node.textContent)).toEqual(['Refund #a', 'Refund #b']);
      cleanup();
    }
  });

  it('compares stamp instants across offsets', () => {
    const stamps = new Map([['a', { createdAt: '2026-12-20T10:00:00+02:00' }], ['b', { createdAt: '2026-12-20T09:00:00Z' }]]);
    render(<OrderRefundsSection storeOrder={order([watch('a', 1), watch('b', 1)])} pending={[]} money={money} testID="refunds" stamps={stamps} />);
    expect(text('refunds-card-0-title')).toBe('Refund #b');
    expect(text('refunds-card-1-title')).toBe('Refund #a');
  });

  it('puts pending refunds newest first ahead of even a later store stamp and numbers them by age', () => {
    const pending = [pendingRefund(100, []), { ...pendingRefund(200, []), id: 'refund-2', createdAt: '2026-12-01T11:00:00Z' }];
    const stamps = new Map([['a', { createdAt: '2026-12-20T09:00:00Z' }]]);
    render(<OrderRefundsSection storeOrder={order([watch('a', 1)])} pending={pending} money={money} testID="refunds" stamps={stamps} />);
    expect(text('refunds-card-0-title')).toBe('Refund 3');
    expect(text('refunds-card-0-amount')).toBe(`−${money(200)}`);
    expect(text('refunds-card-1-title')).toBe('Refund 2');
    expect(text('refunds-card-1-amount')).toBe(`−${money(100)}`);
    expect(text('refunds-card-2-title')).toBe('Refund #a');
    expect(text('refunds-summary')).toBe(`3 refunds · −${money(4800)}`);
  });

  it('tints the SKU chip and aligns narrow figure columns in the header and line', () => {
    show(order([watch('a', 1)]));
    const row = screen.getByTestId('order-refunds-card-0-line-0');
    const header = screen.getByText('PRODUCT').parentElement!;
    for (const [node, token] of [
      [screen.getByText('24-MG04').parentElement!, 'bg-primary/10'],
      [header.children[1], 'w-8'], [header.children[2], 'w-14'], [header.children[3], 'w-16'],
      [row.children[1], 'w-8'], [row.children[2], 'w-14'], [row.children[3], 'w-16'],
    ] as const) {
      expect(classes(node)).toContain(token);
    }
  });

  it('updates ages by refund id and the pending record’s own date, showing resolved authors only', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T10:01:00Z'));
    const record = pendingRefund(100, []);
    const first = '2026-12-01T09:10:00Z', second = '2026-12-01T09:20:00Z';
    const stamps = new Map([['ref_2', { createdAt: second }], ['ref_1', { createdAt: first, by: 'Ada Lane' }]]);
    render(<OrderRefundsSection storeOrder={order([watch('ref_1', 1), watch('ref_2', 1)])} pending={[record]} money={money}
      testID="refunds" stamps={stamps} formatDate={iso => `formatted ${iso}`} />);
    expect(text('refunds-card-2-date')).toBe('51 minutes ago');
    expect(text('refunds-card-2-by')).toBe('By Ada Lane');
    expect(text('refunds-card-1-date')).toBe('41 minutes ago');
    expect(screen.queryByTestId('refunds-card-1-by')).toBeNull();
    expect(text('refunds-card-0-date')).toBe('1 minute ago');
    expect(screen.queryByTestId('refunds-card-0-by')).toBeNull();
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(text('refunds-card-0-date')).toBe('2 minutes ago');
  });

  it('shows the long date with no timer for a three-day-old refund', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-04T10:00:00Z'));
    const record = pendingRefund(100, []);
    render(<OrderRefundsSection storeOrder={order([])} pending={[record]} money={money} testID="refunds" formatDate={iso => iso} />);
    expect(text('refunds-card-0-date')).toBe(new Intl.DateTimeFormat(undefined, { dateStyle: 'long' }).format(new Date(record.createdAt)));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops refreshing at 24 hours and restarts when a new refund appears', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-02T09:59:00Z'));
    const record = pendingRefund(100, []);
    const { rerender, unmount } = render(<OrderRefundsSection storeOrder={order([])} pending={[record]} money={money} testID="refunds" formatDate={iso => iso} />);
    expect(vi.getTimerCount()).toBe(1);
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(text('refunds-card-0-date')).toBe(new Intl.DateTimeFormat(undefined, { dateStyle: 'long' }).format(new Date(record.createdAt)));
    expect(vi.getTimerCount()).toBe(0);
    vi.setSystemTime(new Date('2026-12-02T10:10:00Z'));
    const recent = { ...record, id: 'refund-2', createdAt: '2026-12-02T10:09:00Z' };
    rerender(<OrderRefundsSection storeOrder={order([])} pending={[record, recent]} money={money} testID="refunds" formatDate={iso => iso} />);
    expect(text('refunds-card-0-date')).toBe('1 minute ago');
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('renders no dates or authors without the optional props', () => {
    show(order([watch('ref_1', 1)]), { pending: [pendingRefund(100, [])] });
    expect(screen.queryAllByTestId(/-(date|by)$/)).toHaveLength(0);
  });

  it('renders nothing without store or pending refunds', () => {
    const { container } = render(<OrderRefundsSection storeOrder={order([])} pending={[]} money={money} testID="order-refunds" />);
    expect(container.innerHTML).toBe('');
    expect(screen.queryByTestId('order-refunds')).toBeNull();
  });

  it('starts with a rule across the sheet', () => {
    show(order([watch('refund_01', 1)]), { refundedMinor: 4500 });
    const section = screen.getByTestId('order-refunds');
    type Fiber = { type: unknown; memoizedProps?: { className?: string }; return: Fiber | null };
    let fiber = (section as unknown as Record<string, Fiber>)[Object.keys(section).find(key => key.startsWith('__reactFiber$'))!].return;
    while (fiber && typeof fiber.type !== 'string' && !fiber.memoizedProps?.className) fiber = fiber.return;
    const classes = fiber?.memoizedProps?.className?.split(/\s+/);
    for (const token of ['border-t', 'border-border', '-mx-4', 'px-4']) expect(classes).toContain(token);
  });

  it('row 2: one partial refund with lines: Net, summary, and qty/tax/total from its lines', () => {
    const refund = watch('refund_01', 1, 'Strap too small');
    show(order([refund]), { refundedMinor: 4500 });
    expect(text('net')).toBe(money(4500));
    expect(text('order-refunds-summary')).toBe(`1 refund · −${money(4500)}`);
    expect(screen.getByTestId('order-refunds-card-0-title').textContent).toBe(`Refund #${refund.id}`);
    expect(text('order-refunds-card-0-amount')).toBe(`−${money(4500)}`);
    expect(text('order-refunds-card-0-line-0')).toBe(`Aim Analog Watch24-MG04−1−${money(489)}−${money(4011)}`);
    expect(screen.queryByTestId('order-refunds-card-0-line-1')).toBeNull();
    expect(screen.queryByTestId('order-refunds-card-1')).toBeNull();
  });

  it('shows the full Medusa refund id and the negative amount', () => {
    show(order([watch('ref_01JFZQ8M3V7Y2K9W4T6B1N5C0D', 1)]), { refundedMinor: 4500 });
    expect(text('order-refunds-card-0-title')).toBe('Refund #ref_01JFZQ8M3V7Y2K9W4T6B1N5C0D');
    expect(text('order-refunds-card-0-amount')).toBe(`−${money(4500)}`);
  });

  it('shows the store reference and numbers the pending refund by age', () => {
    const refund = watch('refund_01', 1);
    show(order([refund]), { pending: [pendingRefund(100, [])], refundedMinor: 4600 });
    expect(text('order-refunds-card-1-title')).toBe(`Refund #${refund.id}`);
    expect(text('order-refunds-card-0-title')).toBe('Refund 2');
    expect(text('order-refunds-card-0')).toContain('Awaiting store');
  });

  it('row 3: a partial refund, then the last units with a reason: both summed, the reason on its card only', () => {
    show(order([watch('refund_01', 1), watch('refund_02', 1, '  Strap too small ')]), { refundedMinor: 9000 });
    expect(text('net')).toBe(money(0));
    expect(text('order-refunds-summary')).toBe(`2 refunds · −${money(9000)}`);
    expect(screen.queryByTestId('order-refunds-card-0-reason')).toBeNull();
    expect(text('order-refunds-card-1-title')).toBe('Refund #refund_02');
    expect(classes(screen.getByTestId('order-refunds-card-1-title'))).toEqual(expect.arrayContaining(['text-xs', 'font-medium']));
    expect(text('order-refunds-card-1-reason')).toBe('“Strap too small”');
    expect(classes(screen.getByTestId('order-refunds-card-1-reason'))).toEqual(expect.arrayContaining(['text-xs', 'text-foreground/80']));
    expect(text('order-refunds-card-1-amount')).toBe(`−${money(4500)}`);
  });

  it('shows the paid amount without a Refund row when nothing was refunded', () => {
    show(order([]), { refundedMinor: 0 });
    expect(screen.queryByTestId('net-refund')).toBeNull();
    expect(text('net')).toBe(money(9000));
  });

  it('row 3b: two refunds leave Net at paid less both', () => {
    show(order([{ ...watch('refund_01', 1), amountMinor: 600 }, { ...watch('refund_02', 1), amountMinor: 1200 }], 9000), { refundedMinor: 1800 });
    expect(text('net-refund')).toBe(`−${money(1800)}`);
    expect(screen.getByTestId('net-refund').compareDocumentPosition(screen.getByTestId('net')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(text('net')).toBe(money(7200));
    expect(text('order-refunds-summary')).toBe(`2 refunds · −${money(1800)}`);
  });

  it('row 4: a refund without lines shows its amount and reason and no table', () => {
    show(order([{ id: 'refund_01', amountMinor: 200, reason: 'Goodwill' }]), { refundedMinor: 200 });
    expect(text('order-refunds-card-0-amount')).toBe(`−${money(200)}`);
    expect(text('order-refunds-card-0-reason')).toBe('“Goodwill”');
    expect(classes(screen.getByTestId('order-refunds-card-0-reason'))).not.toContain('border-b');
    expect(screen.queryByTestId('order-refunds-card-0-line-0')).toBeNull();
    expect(text('order-refunds-card-0')).not.toContain('PRODUCT');
  });

  it('row 5: a landed refund and one awaiting the store: two cards, the pending rows without money', () => {
    const pending = pendingRefund(1200, [{ orderLineId: 'line_2', quantity: 1 }, { orderLineId: 'line_9', quantity: 2 }], ' ');
    show(order([watch('refund_01', 1)]), { pending: [pending], refundedMinor: 5700 });
    expect(text('net')).toBe(money(3300));
    expect(text('order-refunds-summary')).toBe(`2 refunds · −${money(5700)}`);
    expect(text('order-refunds-card-1')).not.toContain('Awaiting store');
    expect(text('order-refunds-card-0')).toContain('Refund 2');
    expect(text('order-refunds-card-0')).toContain('Awaiting store');
    expect(text('order-refunds-card-0-amount')).toBe(`−${money(1200)}`);
    expect(screen.queryByTestId('order-refunds-card-0-reason')).toBeNull();
    expect(text('order-refunds-card-0-line-0')).toBe('Plain strap−1——');
    // No store line matches: a dash as in v2, never the store's internal line id.
    expect(text('order-refunds-card-0-line-1')).toBe('—−2——');
  });

  it('row 5b: a pending refund alone still shows the section, with its reason', () => {
    show(order([]), { pending: [pendingRefund(4500, [{ orderLineId: 'line_1', quantity: 1 }], 'Damaged')], refundedMinor: 4500 });
    expect(text('order-refunds-summary')).toBe(`1 refund · −${money(4500)}`);
    expect(text('order-refunds-card-0-reason')).toBe('“Damaged”');
  });

  it('row 6: refunded in full, Net Payment is zero', () => {
    show(order([watch('refund_01', 2)]), { refundedMinor: 9000 });
    expect(text('net')).toBe(money(0));
    expect(text('order-refunds-card-0-line-0')).toBe(`Aim Analog Watch24-MG04−2−${money(978)}−${money(8022)}`);
  });

  it('row 7: the store sheet names its testIDs under store-order-refunds', () => {
    show(order([watch('refund_01', 1)]), { refundedMinor: 4500, testID: 'store-order-refunds' });
    expect(text('store-order-refunds-summary')).toBe(`1 refund · −${money(4500)}`);
    expect(text('store-order-refunds-card-0-line-0')).toBe(`Aim Analog Watch24-MG04−1−${money(489)}−${money(4011)}`);
    expect(screen.queryByTestId('order-refunds')).toBeNull();
  });

  it('row 8: a cash-rounded sale refunded to the last unit shows both on the exact basis', () => {
    // Exact 2.48, paid 2.50 in cash (R 2); the plugin refunds 2.48 and keeps the rounding apart, the record says 2.50 with R 2.
    const store = { ...order([{ id: 'refund_01', amountMinor: 248, lines: [{ orderLineId: 'line_2', quantity: 2, netMinor: 248, taxMinor: 0 }] }]), totalMinor: 248 };
    const record = pendingRefund(250, [{ orderLineId: 'line_2', quantity: 2 }], '', 2);
    const pending = unlandedRefunds([record], store.refunds);
    expect(pending).toEqual([]);
    show(store, { paidMinor: exactPaidMinor(roundedSale()), refundedMinor: refunded(store, pending) });
    expect(text('net')).toBe(money(0));
    expect(text('order-refunds-card-0-amount')).toBe(`−${money(248)}`);
    expect(text('order-refunds-card-0-line-0')).toBe(`Plain strap−2${money(0)}−${money(248)}`);
  });

  it('row 14: a store refund whose lines were dropped lands a record with lines and R on its exact amount', () => {
    const store = order([{ id: 'refund_01', amountMinor: 248 }]);
    const pending = unlandedRefunds([pendingRefund(250, [{ orderLineId: 'line_2', quantity: 2 }], '', 2)], store.refunds);
    expect(pending).toEqual([]);
    show(store, { pending, paidMinor: exactPaidMinor(roundedSale()), refundedMinor: refunded(store, pending) });
    expect(text('order-refunds-summary')).toBe(`1 refund · −${money(248)}`);
    expect(text('order-refunds')).not.toContain('Awaiting store');
    expect(text('net')).toBe(money(0));
  });

  it('row 15: two lineless store refunds of 1.00 and one record of 1.00 with lines: it lands on one, nothing counts twice', () => {
    const store = order([{ id: 'refund_01', amountMinor: 100 }, { id: 'refund_02', amountMinor: 100, lines: [] }]);
    const pending = unlandedRefunds([pendingRefund(100, [{ orderLineId: 'line_1', quantity: 1 }])], store.refunds);
    expect(pending).toEqual([]);
    render(<><RefundRow testID="refunded" money={money} refundedMinor={refunded(store, pending)} />
      <OrderRefundsSection storeOrder={store} pending={pending} money={money} testID="order-refunds" /></>);
    expect(text('order-refunds-summary')).toBe(`2 refunds · −${money(200)}`);
    expect(text('refunded')).toBe(`−${money(200)}`);
  });

  it('row 16: a voided rounded cash leg subtracts no rounding; the captured card leg is paid', () => {
    const sale = { payments: [leg('leg_cash', 250, 'voided'), leg('leg_card', 248)], cashRoundings: [{ paymentId: 'leg_cash', minor: 2 }] };
    expect(exactPaidMinor(sale)).toBe(248);
    expect(exactPaidMinor(roundedSale())).toBe(248);
    const store = order([{ id: 'refund_01', amountMinor: 248, lines: [] }]);
    show(store, { paidMinor: exactPaidMinor(sale), refundedMinor: refunded(store, []) });
    expect(text('net')).toBe(money(0));
  });

  it('row 17: a record never lands on a store refund with other lines, whatever the amount', () => {
    const record = pendingRefund(4500, [{ orderLineId: 'line_1', quantity: 1 }]);
    const store = order([{ id: 'refund_01', amountMinor: 4500, lines: [{ orderLineId: 'line_2', quantity: 1, netMinor: 4500, taxMinor: 0 }] }]);
    expect(unlandedRefunds([record], store.refunds)).toEqual([record]);
  });

  // Rows 18-21 are the spec's combination rows 17-20 of #855 round 2 (row 17 above was taken).
  it('row 18: a record whose exact amount is 0 (R 2 only) is never unlanded and adds nothing to Refunded', () => {
    const store = order([]);
    const pending = unlandedRefunds([pendingRefund(2, [{ orderLineId: 'line_2', quantity: 1 }], '', 2)], store.refunds);
    expect(pending).toEqual([]);
    render(<><RefundRow testID="refunded" money={money} refundedMinor={refunded(store, pending)} />
      <OrderRefundsSection storeOrder={store} pending={pending} money={money} testID="order-refunds" /></>);
    expect(text('refunded')).toBe(money(0));
    expect(screen.queryByTestId('order-refunds')).toBeNull();
  });

  it('row 19: a record with lines takes the keyed store refund over an earlier lineless Admin one of the same amount', () => {
    // The Admin refund (lineless, 1.00) stays free, so a later record of 1.00 whose store refund lost its lines lands on it.
    const store = order([{ id: 'refund_admin', amountMinor: 100 },
      { id: 'refund_01', amountMinor: 100, lines: [{ orderLineId: 'line_1', quantity: 1, netMinor: 100, taxMinor: 0 }] }]);
    const later = { ...pendingRefund(100, [{ orderLineId: 'line_2', quantity: 1 }]), id: 'refund-2', createdAt: '2026-12-01T11:00:00.000Z' };
    const pending = unlandedRefunds([later, pendingRefund(100, [{ orderLineId: 'line_1', quantity: 1 }])], store.refunds);
    expect(pending).toEqual([]);
    render(<><RefundRow testID="refunded" money={money} refundedMinor={refunded(store, pending)} />
      <OrderRefundsSection storeOrder={store} pending={pending} money={money} testID="order-refunds" /></>);
    expect(text('refunded')).toBe(`−${money(200)}`);
    expect(text('order-refunds-summary')).toBe(`2 refunds · −${money(200)}`);
    expect(text('order-refunds')).not.toContain('Awaiting store');
  });

  it('row 20: with only a lineless Admin refund of its exact amount, a record with lines lands on it', () => {
    const store = order([{ id: 'refund_admin', amountMinor: 100 }]);
    const pending = unlandedRefunds([pendingRefund(100, [{ orderLineId: 'line_1', quantity: 1 }])], store.refunds);
    expect(pending).toEqual([]);
    expect(refunded(store, pending)).toBe(100);
  });

  it('row 21: a record of exact 2.48 with R 2 and no store refund yet stays pending at −2.48', () => {
    const record = pendingRefund(250, [{ orderLineId: 'line_2', quantity: 2 }], '', 2);
    const store = order([]);
    const pending = unlandedRefunds([record], store.refunds);
    expect(pending).toEqual([record]);
    render(<><RefundRow testID="refunded" money={money} refundedMinor={refunded(store, pending)} />
      <OrderRefundsSection storeOrder={store} pending={pending} money={money} testID="order-refunds" /></>);
    expect(text('refunded')).toBe(`−${money(248)}`);
    expect(text('order-refunds-card-0')).toContain('Awaiting store');
    expect(text('order-refunds-card-0-amount')).toBe(`−${money(248)}`);
  });

  it('Net Payment below zero shows a minus and the absolute amount', () => {
    show(order([watch('refund_01', 1)], 4000), { refundedMinor: 4500 });
    expect(text('net')).toBe(`−${money(500)}`);
  });
});

it('an open refund form keeps its typed quantity when the connection returns, and failed details are read once it is closed', async () => {
  const db = await createRxDatabase({ name: `refunds${randomToken(8)}`, multiInstance: false, storage: wrappedValidateAjvStorage({ storage: getRxStorageMemory() }) });
  try {
    vi.mocked(useRegister).mockReturnValue(openRegisterFixture());
    const refunds = await addPosRefundCollection(db);
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
    builder.addLine({ productId: 'watch', variantId: 'watch', name: 'Aim Analog Watch', unitPrice: { amount: 9000, currency: 'EUR' } });
    builder.addPayment({ method: 'cash', amountMinor: 9000 });
    const sale: PosOrder = { ...finalizeOrder(builder.getSnapshot()), syncStatus: 'applied' };
    const store = order([watch('refund_01', 1)]);
    store.lines = [{ ...store.lines[0], clientLineId: 'line-1' }];
    const onRetry = vi.fn();
    const sheet = (details?: 'failed') => <><OrderDetailSheet order={sale} storeOrder={store} refunds={refunds} refundDetails={details}
      onRetryRefundDetails={onRetry} onClose={vi.fn()} formatDate={iso => iso} onRetry={vi.fn()} onFlush={vi.fn()} /><PortalHost /></>;
    const network = async (event: 'offline' | 'online') => { await act(async () => { window.dispatchEvent(new Event(event)); }); };
    const quantity = () => screen.getByTestId('refund-qty-line_1').textContent;
    const { rerender } = render(sheet());
    fireEvent.click(await screen.findByTestId('order-detail-refund'));
    await screen.findByTestId('refund-modal');
    const untouched = quantity();
    fireEvent.click(screen.getByTestId('refund-qty-line_1').querySelector('button, [role="button"]')!);
    fireEvent.click(screen.getByTestId('count-popover-step-up'));
    fireEvent.click(screen.getByTestId('count-popover-done'));
    const typed = quantity();
    expect(typed).not.toBe(untouched);
    await network('offline');
    rerender(sheet('failed'));
    await network('online');
    expect(onRetry).not.toHaveBeenCalled();
    expect(quantity()).toBe(typed);
    expect(text('order-refunds-failed')).toContain('Could not load refund details.');
    expect(screen.getByTestId('order-refunds-retry')).toBeTruthy();
    fireEvent.click(screen.getByTestId('refund-cancel'));
    await waitFor(() => expect(screen.queryByTestId('refund-modal')).toBeNull());
    expect(onRetry).not.toHaveBeenCalled();
    await network('offline');
    await network('online');
    expect(onRetry).toHaveBeenCalledTimes(1);
    // A sheet that comes up online over failed details starts no read of its own.
    cleanup();
    render(sheet('failed'));
    await screen.findByTestId('order-detail-refund');
    expect(onRetry).toHaveBeenCalledTimes(1);
  } finally {
    cleanup();
    await db.remove();
  }
});
