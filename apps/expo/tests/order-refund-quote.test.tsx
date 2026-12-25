// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createRxDatabase, randomToken, type RxDatabase } from 'rxdb';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateAjvStorage } from 'rxdb/plugins/validate-ajv';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RefundForm } from '@tallyui/components';
import { formatMoney, type OrderRefundEnvelope, type StoreOrder } from '@tallyui/core';
import {
  addPosRefundCollection, createOrderBuilder, finalizeOrder, refundTaxOf, type PosOrder, type PosRefundCollection,
  type RefundSelection, type TransportOutcome,
} from '@tallyui/pos';
import { PortalHost } from '@tallyui/primitives';
import { OrderDetailSheet } from '../components/order-detail-sheet';
import { REFUND_FIGURE_CHANGED } from '../components/order-refund-modal';
import { quoteTaxOf, refundFormInput, refundQuoteOffered, refundRequest } from '../lib/refund';
import { REFUND_QUOTE_DEBOUNCE_MS, REFUND_QUOTE_DENIED } from '../lib/refund-quote';
import { useRegister } from '../lib/register-context';
import type { Session } from '../lib/session';
import { passConfirmGuard } from './refund-confirm-guard';
import { openRegisterFixture } from './register-fixture';

const { sessionState } = vi.hoisted(() => ({ sessionState: { session: null as Session | null } }));
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('../lib/session-context', () => ({ useSession: () => sessionState }));
vi.mock('../lib/use-network-online', () => ({ useNetworkOnline: () => true }));
vi.mock('../lib/register-context', async (original) => ({
  ...await original<typeof import('../lib/register-context')>(), useRegister: vi.fn(),
}));
vi.mock('@tallyui/components', async (original) => {
  const components = await original<typeof import('@tallyui/components')>();
  return { ...components, RefundForm: vi.fn(components.RefundForm) };
});

const capabilities = (pluginContract: number) => ({ orderCreate: 1, orderRefund: 2, pluginContract });
const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 190000 } });
builder.addLine({ productId: 'shirt', variantId: 'blue', name: 'Blue shirt', unitPrice: { amount: 1000, currency: 'EUR' } });
builder.addPayment({ method: 'cash', amountMinor: 1190 });
const order: PosOrder = { ...finalizeOrder(builder.getSnapshot()), syncStatus: 'applied' };
const store: StoreOrder = {
  id: 'order_1', reference: '1001', clientOrderId: order.id, status: 'completed', placedAt: order.createdAt, currency: 'EUR',
  pricesIncludeTax: false, customer: null, fees: [], shipping: [], coupons: [], discountMinor: 0, discountTaxMinor: 0,
  taxLines: [{ label: 'VAT', code: 'vat', ratePpm: 190000, amountMinor: 190 }],
  lines: [{ id: 'line_1', clientLineId: order.lines[0].id, name: 'Blue shirt', quantity: 1, subtotalMinor: 1000, subtotalTaxMinor: 190,
    totalMinor: 1000, taxMinor: 190, soldTotalMinor: 1000, soldTaxMinor: 190 }],
  taxMinor: 190, totalMinor: 1190, payments: [{ id: 'pay_1', method: 'pp_system_default', amountMinor: 1190 }], refunds: [],
};
const withRemainder = { ...store, totalMinor: 1189, payments: [{ ...store.payments[0], amountMinor: 1189 }] };
const selection: RefundSelection = { selectionKey: 'A', lines: [{ orderLineId: 'line_1', quantity: 1, restock: true }],
  shippingMinor: 0, adjustmentMinor: 0, cashRoundingMinor: 0, destination: 'cash' };
const quotedLine = { orderLineId: 'line_1', quantity: 1, netMinor: 999, taxMinor: 190, stockOnly: false };
const options = { refundVersion: 2, quote: refundQuoteOffered(capabilities(28)) } as const;

describe('Till refund quotes', () => {
  const post = vi.fn<typeof fetch>();
  const send = vi.fn<(batch: OrderRefundEnvelope[]) => Promise<TransportOutcome>>();
  let db: RxDatabase;
  let refunds: PosRefundCollection;
  const ready = (totalMinor = 1189) => Response.json({ ok: true, totalMinor, roundingMinor: 0,
    lines: [{ ...quotedLine, restock: true, netMinor: totalMinor - 190 }] });
  const mismatch = async ([command]: OrderRefundEnvelope[]): Promise<TransportOutcome> => ({ kind: 'results',
    results: [{ id: command.id, status: 'rejected', error: { code: 'amount_mismatch', message: 'Amount rejected', data: { serverMinor: 1188 } } }] });
  const sent = (index = 0) => send.mock.calls[index][0][0];
  const body = (index: number) => JSON.parse(String(post.mock.calls[index][1]?.body));
  const money = (amount: number) => formatMoney({ amount, currency: 'EUR' });

  beforeEach(async () => {
    vi.stubGlobal('fetch', post.mockReset());
    vi.mocked(useRegister).mockReturnValue({ ...openRegisterFixture(), commandTransport: () => ({ send }) });
    send.mockReset().mockImplementation(async ([command]) => {
      const { totalMinor } = command.payload;
      return { kind: 'results', results: [{ id: command.id, status: 'applied',
        refund: { totalMinor, byMethod: { cash: totalMinor }, refunds: [{ id: 'tref_1:0', paymentId: 'pay_1', totalMinor, state: 'succeeded' }] } }] };
    });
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

  async function select(pluginContract = 28, sale = store) {
    sessionState.session = { baseUrl: 'https://store.test', email: 'admin@store.test', token: 't', capabilities: capabilities(pluginContract) };
    render(<><OrderDetailSheet order={order} onClose={vi.fn()} formatDate={(iso) => iso.slice(0, 10)}
      onRetry={vi.fn()} onFlush={vi.fn()} storeOrder={sale} refunds={refunds} /><PortalHost /></>);
    const open = await screen.findByTestId('order-detail-refund');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    fireEvent.click(open);
    const form = within(screen.getByTestId('refund-modal'));
    fireEvent.click(within(form.getByTestId('refund-qty-line_1')).getByRole('button'));
    fireEvent.click(screen.getByTestId('count-popover-step-up'));
    fireEvent.click(screen.getByTestId('count-popover-done'));
    fireEvent.change(form.getByTestId('refund-reason'), { target: { value: 'Damaged' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(REFUND_QUOTE_DEBOUNCE_MS); });
    vi.useRealTimers();
    return form;
  }

  type Form = Awaited<ReturnType<typeof select>>;
  async function confirm(form: Form) {
    expect(form.getByTestId('refund-submit').getAttribute('aria-disabled')).not.toBe('true');
    fireEvent.click(form.getByTestId('refund-submit'));
    const confirm = await screen.findByTestId('refund-confirm');
    passConfirmGuard();
    fireEvent.click(confirm);
  }

  it('U1 contract 27 sends the local remainder and omits tax without quote props or requests', async () => {
    const form = await select(27, withRemainder);
    const props = vi.mocked(RefundForm).mock.lastCall![0];
    for (const prop of ['quote', 'onSelectionChange', 'onRetry']) expect(props).not.toHaveProperty(prop);
    expect(form.getByTestId('refund-rounding').textContent).toBe(money(-1));
    expect(form.getByTestId('refund-total').textContent).toBe(money(1189));
    await confirm(form);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(sent()).toMatchObject({ version: 2, payload: { totalMinor: 1189, adjustmentMinor: 0 } });
    expect(sent().payload).not.toHaveProperty('cashRoundingMinor');
    expect((await refunds.findOne(sent().payload.clientRefundId).exec())!.toJSON().tax).toBeUndefined();
    expect(post).not.toHaveBeenCalled();
  });

  it('U2 marks the loading total Estimate and prevents confirmation', async () => {
    post.mockReturnValue(new Promise(() => {}));
    const form = await select();
    expect(post).toHaveBeenCalledTimes(1);
    expect(form.getByTestId('refund-estimate-label').textContent).toBe('Estimate');
    expect(form.getByTestId('refund-total').textContent).toBe(money(1190));
    expect(form.getByTestId('refund-submit').getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(form.getByTestId('refund-submit'));
    expect(screen.queryByTestId('refund-confirm')).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it('U3 shows and sends the quoted 1189 instead of the estimated 1190 and omits tax for the changed net', async () => {
    post.mockResolvedValueOnce(ready());
    const form = await select();
    expect(post.mock.calls[0][0]).toBe('https://store.test/tally/v1/orders/order_1/refund-quote');
    expect(form.queryByTestId('refund-estimate-label')).toBeNull();
    expect(form.getByTestId('refund-total').textContent).toBe(money(1189));
    await confirm(form);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(sent()).toMatchObject({ version: 2, payload: { totalMinor: 1189, lines: selection.lines } });
    expect(body(0)).toMatchObject({ clientRefundId: sent().payload.clientRefundId, clientOrderId: order.id, orderId: store.id,
      sessionId: 'session-1', registerId: 'register-1', lines: selection.lines });
    expect((await refunds.findOne(sent().payload.clientRefundId).exec())!.toJSON().tax).toBeUndefined();
  });

  it('U5 shows the store refusal and prevents confirmation', async () => {
    post.mockResolvedValueOnce(Response.json({ ok: false, message: 'No units left.' }, { status: 400 }));
    const form = await select();
    expect(form.getByTestId('refund-quote-refused').textContent).toBe('No units left.');
    expect(form.getByTestId('refund-submit').getAttribute('aria-disabled')).toBe('true');
    expect(send).not.toHaveBeenCalled();
  });

  it('U5 shows the refund permission message for HTTP 403 and prevents confirmation', async () => {
    post.mockResolvedValueOnce(new Response(null, { status: 403 }));
    const form = await select();
    expect(form.getByTestId('refund-quote-refused').textContent).toBe(REFUND_QUOTE_DENIED);
    expect(form.getByTestId('refund-submit').getAttribute('aria-disabled')).toBe('true');
    expect(send).not.toHaveBeenCalled();
  });

  it('U6 retries a failed quote and enables confirmation with the ready figure', async () => {
    post.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(ready());
    const form = await select();
    expect(form.getByTestId('refund-quote-failed')).toBeTruthy();
    expect(form.getByTestId('refund-submit').getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(form.getByTestId('refund-quote-retry'));
    await waitFor(() => expect(form.getByTestId('refund-total').textContent).toBe(money(1189)));
    expect(post).toHaveBeenCalledTimes(2);
    expect(form.queryByTestId('refund-quote-failed')).toBeNull();
    expect(form.getByTestId('refund-submit').getAttribute('aria-disabled')).not.toBe('true');
  });

  it('U7 requotes the same selection after amount_mismatch and waits for another confirmation', async () => {
    post.mockResolvedValueOnce(ready()).mockResolvedValueOnce(ready(1188));
    send.mockImplementationOnce(mismatch);
    const form = await select();
    await confirm(form);
    await waitFor(() => expect(form.getByTestId('refund-total').textContent).toBe(money(1188)));
    expect(form.getByTestId('refund-error').textContent).toBe(REFUND_FIGURE_CHANGED);
    expect(post).toHaveBeenCalledTimes(2);
    expect(body(1)).toEqual({ ...body(0), createdAt: expect.any(String) });
    expect(send).toHaveBeenCalledTimes(1);
    expect(sent().payload.totalMinor).toBe(1189);
    await confirm(form);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(sent(1).payload.totalMinor).toBe(1188);
    expect(sent(1).payload.clientRefundId).toBe(sent().payload.clientRefundId);
    expect(sent(1).id).not.toBe(sent().id);
  });

  it('U8 shows the rejection after the same total is rejected twice without another quote', async () => {
    post.mockResolvedValueOnce(ready()).mockResolvedValueOnce(ready());
    send.mockImplementation(mismatch);
    const form = await select();
    await confirm(form);
    expect((await form.findByTestId('refund-error')).textContent).toBe(REFUND_FIGURE_CHANGED);
    await waitFor(() => expect(form.getByTestId('refund-submit').getAttribute('aria-disabled')).not.toBe('true'));
    expect(form.getByTestId('refund-total').textContent).toBe(money(1189));
    expect(send).toHaveBeenCalledTimes(1);
    await confirm(form);
    await waitFor(() => expect(form.getByTestId('refund-error').textContent).toBe('Amount rejected'));
    expect(send).toHaveBeenCalledTimes(2);
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('U13 requotes a different selection rejected at the same stale total', async () => {
    post.mockResolvedValueOnce(ready()).mockResolvedValueOnce(ready(1188))
      .mockResolvedValueOnce(ready()).mockResolvedValueOnce(ready(1188));
    send.mockImplementation(mismatch);
    const form = await select();
    await confirm(form);
    await waitFor(() => expect(form.getByTestId('refund-total').textContent).toBe(money(1188)));
    expect(form.getByTestId('refund-error').textContent).toBe(REFUND_FIGURE_CHANGED);
    expect(post).toHaveBeenCalledTimes(2);
    expect(sent().payload).toMatchObject({ totalMinor: 1189, lines: selection.lines });

    fireEvent.click(form.getByTestId('refund-restock-line_1'));
    await waitFor(() => expect(form.getByTestId('refund-total').textContent).toBe(money(1189)));
    expect(post).toHaveBeenCalledTimes(3);
    await confirm(form);
    await waitFor(() => expect(form.getByTestId('refund-total').textContent).toBe(money(1188)));
    expect(post).toHaveBeenCalledTimes(4);
    expect(sent(1).payload).toMatchObject({ totalMinor: 1189, lines: [{ ...selection.lines[0], restock: false }] });
    expect(body(3)).toEqual({ ...body(2), createdAt: expect.any(String) });
    expect(form.getByTestId('refund-error').textContent).toBe(REFUND_FIGURE_CHANGED);
  });

  it('U14 records tax by rate when the quoted net and tax match the till', async () => {
    post.mockResolvedValueOnce(ready(1190));
    const form = await select();
    await confirm(form);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(sent().payload.totalMinor).toBe(1190);
    expect((await refunds.findOne(sent().payload.clientRefundId).exec())!.toJSON().tax).toStrictEqual({
      taxMinor: 190,
      rates: [{ code: 'vat', ratePpm: 190000, netMinor: 1000, taxMinor: 190 }],
    });
  });
});

it('U4 returns tax by rate including shipping only when the quoted line net and tax match', () => {
  const shipped = { ...store, shipping: [{ name: 'Delivery', totalMinor: 100, taxMinor: 19 }],
    payments: [{ ...store.payments[0], amountMinor: 1309 }], totalMinor: 1309 };
  const input = refundFormInput(shipped, order.payments, options);
  if (!input.offered) throw new Error(input.reason);
  const taxOf = quoteTaxOf(input, shipped);
  const selected = { ...selection, shippingMinor: 119 };
  const expected = refundTaxOf({ lines: input.lines, refunds: input.refunds, request: selected.lines,
    orderTaxLines: shipped.taxLines, shipping: { lines: shipped.shipping, refundableMinor: 119, amountMinor: 119 } });
  expect(expected?.rates).toBeDefined();
  const matching = { ...quotedLine, netMinor: 1000 };
  expect(taxOf([matching], selected)).toStrictEqual(expected);
  expect(taxOf([{ ...matching, taxMinor: 191 }], selected)).toBeUndefined();
  expect(taxOf([quotedLine], selected)).toBeUndefined();
  const extra = { ...quotedLine, orderLineId: 'line_2', netMinor: 0, taxMinor: 0 };
  expect(taxOf([matching, extra], selected)).toBeUndefined();
  expect(taxOf([], selected)).toBeUndefined();
  expect(taxOf([{ ...extra, stockOnly: true }, matching], selected)).toStrictEqual(expected);
});

it('U9 offers units left after a full money refund only from contract 28, until all units are returned', () => {
  const refund = { id: 'r1', amountMinor: 1190, lines: [] };
  const paidBack = { ...store, refunds: [refund] };
  expect(refundFormInput(paidBack, order.payments, options)).toMatchObject({ offered: true, quote: true, refundedMinor: 1190 });
  expect(refundFormInput(paidBack, order.payments, { ...options, quote: refundQuoteOffered(capabilities(27)) }))
    .toEqual({ offered: false, reason: 'refunded' });
  const returned = { ...store, refunds: [{ ...refund, lines: [quotedLine] }] };
  expect(refundFormInput(returned, order.payments, options)).toEqual({ offered: false, reason: 'refunded' });
});

describe('U10 web order refunds to the original payment only', () => {
  const web = { ...withRemainder, clientOrderId: undefined, lines: [{ ...store.lines[0], clientLineId: undefined }] };
  const card: PosOrder['payments'] = [{ id: 'p1', method: 'external', amountMinor: 1189 }];

  it('keeps the priceRefund remainder at contract 27', () => {
    const input = refundFormInput(web, card, { refundVersion: 2, ownPayment: true, quote: refundQuoteOffered(capabilities(27)) });
    expect(input).toStrictEqual(refundFormInput(web, card, { refundVersion: 2, ownPayment: true }));
    expect(input).toMatchObject({ offered: true, ownPayment: true, quote: false, remainderShareMinor: -1, originalMethod: { only: true } });
  });

  it('uses the store quote without a local remainder at contract 28', () => {
    const input = refundFormInput(web, card, { ...options, ownPayment: true });
    expect(input).toMatchObject({ offered: true, ownPayment: true, quote: true, remainderShareMinor: 0, originalMethod: { only: true } });
  });

  it('offers units left after a full money refund from contract 28 only, until all units are returned', () => {
    const refund = { id: 'r1', amountMinor: 1189, lines: [] };
    const paidBack = { ...web, refunds: [refund] };
    expect(refundFormInput(paidBack, card, { ...options, ownPayment: true }))
      .toMatchObject({ offered: true, ownPayment: true, quote: true, refundedMinor: 1189, originalMethod: { only: true } });
    expect(refundFormInput(paidBack, card, { refundVersion: 2, ownPayment: true, quote: refundQuoteOffered(capabilities(27)) }))
      .toEqual({ offered: false, reason: 'refunded' });
    const returned = { ...web, refunds: [{ ...refund, lines: [quotedLine] }] };
    expect(refundFormInput(returned, card, { ...options, ownPayment: true })).toEqual({ offered: false, reason: 'refunded' });
  });
});

it('U11 leaves the store remainder out of the emptying selection and passes through the sale rounding', () => {
  const sale = { ...withRemainder, cashRoundingMinor: 1 };
  const input = refundFormInput(sale, order.payments, options);
  if (!input.offered) throw new Error(input.reason);
  expect(input).toMatchObject({ quote: true, remainderShareMinor: 0, saleRoundingMinor: 1 });
  const value = { ...selection, cashRoundingMinor: input.saleRoundingMinor, totalMinor: 1190, reason: 'Damaged' };
  expect(refundRequest(value, input)).toBe(value);
  const drift = { ...sale, payments: [{ ...sale.payments[0], amountMinor: 1185 }] };
  expect(refundFormInput(drift, order.payments, options)).toMatchObject({ offered: true, remainderShareMinor: 0 });
  expect(refundFormInput(drift, order.payments, { refundVersion: 2 })).toEqual({ offered: false, reason: 'money_drift' });
});

it('U12 offers money left after every unit is returned on the quote path', () => {
  const returned = { ...store, refunds: [{ id: 'r1', amountMinor: 1000, lines: [quotedLine] }] };
  expect(refundFormInput(returned, order.payments, options)).toMatchObject({ offered: true, quote: true, refundedMinor: 1000 });
});
