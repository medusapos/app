// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createRxDatabase, randomToken, type RxDatabase } from 'rxdb';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateAjvStorage } from 'rxdb/plugins/validate-ajv';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { formatMoney, type OrderRefundEnvelope, type StoreOrder } from '@tallyui/core';
import { addPosRefundCollection, type PosRefundCollection, type TransportOutcome } from '@tallyui/pos';
import { PortalHost } from '@tallyui/primitives';
import { StoreOrderDetailSheet } from '../components/store-order-detail-sheet';
import { REFUND_QUOTE_DEBOUNCE_MS } from '../lib/refund-quote';
import { useRegister } from '../lib/register-context';
import { cases } from './fixtures/own-payment-quote-replay.json';
import { passConfirmGuard } from './refund-confirm-guard';
import { openRegisterFixture } from './register-fixture';

vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('../lib/session-context', () => ({ useSession: () => ({ session: {
  baseUrl: 'https://store.test', email: 'admin@store.test', token: 't',
  capabilities: { orderCreate: 1, orderRefund: 2, pluginContract: 28 },
} }) }));
vi.mock('../lib/use-network-online', () => ({ useNetworkOnline: () => true }));
vi.mock('../lib/register-context', async (original) => ({
  ...await original<typeof import('../lib/register-context')>(), useRegister: vi.fn(),
}));

const post = vi.fn<typeof fetch>();
const send = vi.fn<(batch: OrderRefundEnvelope[]) => Promise<TransportOutcome>>();
let db: RxDatabase;
let refunds: PosRefundCollection;

beforeEach(async () => {
  vi.stubGlobal('fetch', post.mockReset());
  vi.mocked(useRegister).mockReturnValue({ ...openRegisterFixture(), commandTransport: () => ({ send }) });
  db = await createRxDatabase({ name: `quotes${randomToken(8)}`, multiInstance: false, storage: wrappedValidateAjvStorage({ storage: getRxStorageMemory() }) });
  refunds = await addPosRefundCollection(db);
});
afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await db.remove();
  vi.clearAllMocks();
});

it('includes a difference between the till and store for each order', () => {
  for (const units of [cases.C3, cases.C28]) {
    expect(units.some(({ tillMinor, serverMinor }) => tillMinor !== serverMinor)).toBe(true);
  }
});

for (const [reference, units] of Object.entries(cases)) {
  for (const { unit, serverMinor, order: parts } of units) {
    it(`${reference} unit ${unit}`, async () => {
      const line = parts.lines[0];
      const taxMinor = line.taxMinor + parts.shipping[0].taxMinor;
      const order: StoreOrder = {
        id: `order_${reference}`, reference, status: 'completed', placedAt: '2026-12-19T12:00:00.000Z', currency: 'EUR',
        pricesIncludeTax: false, customer: null, coupons: [], discountMinor: 0, discountTaxMinor: 0,
        taxLines: [{ label: 'VAT', code: 'DE19', ratePpm: 190000, amountMinor: taxMinor }], taxMinor, ...parts,
      };
      // The next snapshot includes this unit's refund. The final unit takes the remaining line tax.
      const unitTax = units[unit]?.order.refunds[unit - 1].lines[0].taxMinor ?? line.taxMinor;
      const selection = { orderLineId: line.id, quantity: 1, restock: true };
      post.mockResolvedValueOnce(Response.json({ ok: true, totalMinor: serverMinor, roundingMinor: 0,
        lines: [{ ...selection, netMinor: serverMinor - unitTax, taxMinor: unitTax, stockOnly: false }] }));
      send.mockImplementation(async ([command]) => {
        const { totalMinor } = command.payload;
        return { kind: 'results', results: [{ id: command.id, status: 'applied', refund: { totalMinor, byMethod: {}, ownPaymentMinor: totalMinor,
          refunds: [{ id: `ref_${unit}`, paymentId: order.payments[0].id!, totalMinor, state: 'succeeded' }] } }] };
      });

      render(<><StoreOrderDetailSheet order={order} refundOrder={order} refunds={refunds} onClose={vi.fn()}
        formatDate={(iso) => iso.slice(0, 10)} /><PortalHost /></>);
      const sheet = within(await screen.findByTestId('store-order-detail-sheet'));
      const open = await sheet.findByTestId('order-detail-refund');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      fireEvent.click(open);
      const form = within(screen.getByTestId('refund-modal'));
      fireEvent.click(within(form.getByTestId(`refund-qty-${line.id}`)).getByRole('button'));
      fireEvent.click(screen.getByTestId('count-popover-step-up'));
      fireEvent.click(screen.getByTestId('count-popover-done'));
      fireEvent.change(form.getByTestId('refund-reason'), { target: { value: 'Damaged' } });
      await act(async () => { await vi.advanceTimersByTimeAsync(REFUND_QUOTE_DEBOUNCE_MS); });
      vi.useRealTimers();

      expect(post).toHaveBeenCalledWith(`https://store.test/tally/v1/orders/${order.id}/refund-quote`, expect.objectContaining({ method: 'POST' }));
      expect(JSON.parse(String(post.mock.calls[0][1]?.body))).toMatchObject({ orderId: order.id, lines: [selection] });
      expect(form.queryByTestId('refund-estimate-label')).toBeNull();
      expect(form.queryByTestId('refund-remainder')).toBeNull();
      expect(form.getByTestId('refund-total').textContent).toBe(formatMoney({ amount: serverMinor, currency: order.currency }));
      expect(form.getByTestId('refund-submit').getAttribute('aria-disabled')).not.toBe('true');
      fireEvent.click(form.getByTestId('refund-submit'));
      const confirm = await screen.findByTestId('refund-confirm');
      passConfirmGuard();
      fireEvent.click(confirm);
      await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      const { payload } = send.mock.calls[0][0][0];
      expect(payload).toMatchObject({ orderId: order.id, lines: [selection], destination: 'original_method', totalMinor: serverMinor, adjustmentMinor: 0 });
      expect(payload).not.toHaveProperty('cashRoundingMinor');
    });
  }
}
