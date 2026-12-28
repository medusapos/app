// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { formatMoney } from '@tallyui/core';
import { RefundChecksBlock, REFUND_CHECK_KIND_TEXT, REFUND_CHECK_MANAGER_TEXT } from '../components/refund-checks-block';
import { authHeaders } from '../lib/pos-connector';
import { parseRefundChecks, REFUND_CHECKS_POLL_MS, useRefundChecks } from '../lib/refund-checks';

const check = { orderId: 'order_12', reference: '12', paymentId: 'pay_12', kind: 'stripe_more' as const,
  stripeMinor: 400, medusaMinor: 0, currency: 'eur', checkedAt: '2026-12-01T10:00:00Z' };
const session = (pluginContract: number) => ({ baseUrl: 'https://store.test', token: 'jwt', email: 'admin@store.test', capabilities: { orderCreate: 1, pluginContract } });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it('keeps only well-formed refund checks', () => {
  const { checkedAt, ...missingDate } = check;
  expect(parseRefundChecks({ checks: [check, { ...check, kind: 'other' }, { ...check, stripeMinor: '400' }, missingDate, null] })).toEqual([check]);
  expect(parseRefundChecks({ checks: {} })).toEqual([]);
});
it('does not read checks on contract 25', () => {
  vi.stubGlobal('fetch', vi.fn());
  expect(renderHook(() => useRefundChecks(session(25))).result.current).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
});
it('reads on contract 26 and keeps the checks when the next poll fails', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ checks: [check] })).mockRejectedValueOnce(new Error('offline')));
  const { result } = renderHook(() => useRefundChecks(session(26)));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(fetch).toHaveBeenCalledExactlyOnceWith('https://store.test/tally/v1/refund-checks', expect.objectContaining({ headers: authHeaders('jwt') }));
  expect(result.current).toEqual([check]);
  await act(async () => { await vi.advanceTimersByTimeAsync(REFUND_CHECKS_POLL_MS); });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(result.current).toEqual([check]);
});

it('shows only outstanding checks and opens the pressed check', () => {
  const props = { onOpen: vi.fn(), formatDate: () => 'today' };
  const { container, rerender } = render(<RefundChecksBlock checks={[]} {...props} />);
  expect(container.firstChild).toBeNull();
  rerender(<RefundChecksBlock checks={[check]} {...props} />);
  const row = screen.getByTestId('refund-check-row');
  expect(screen.queryByTestId('refund-check-loader')).toBeNull();
  expect(screen.queryByTestId('refund-check-error')).toBeNull();
  expect(REFUND_CHECK_KIND_TEXT).toEqual({
    stripe_more: 'Stripe refunded more than the store recorded',
    stripe_less: 'Stripe refunded less than the store recorded',
  });
  expect(row.textContent).toContain('Stripe refunded more than the store recorded');
  expect(row.textContent).toContain(
    `Stripe ${formatMoney({ amount: 400, currency: 'EUR' })} · Store ${formatMoney({ amount: 0, currency: 'EUR' })} · Checked today`);
  expect(row.textContent).not.toContain('Medusa');
  for (const text of ['Order #12', REFUND_CHECK_KIND_TEXT.stripe_more, 'Checked today', REFUND_CHECK_MANAGER_TEXT,
    formatMoney({ amount: 400, currency: 'EUR' }), formatMoney({ amount: 0, currency: 'EUR' })]) expect(row.textContent).toContain(text);
  fireEvent.click(row);
  expect(props.onOpen).toHaveBeenCalledExactlyOnceWith(check);
});
