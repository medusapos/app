// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { formatMoney } from '@tallyui/core';
import { afterEach, expect, it, vi } from 'vitest';
import { RefusedRegisterNotice } from '../components/refused-register-notice';

const payIn = { commandId: 'pay', label: { text: 'Pay in', amountMinor: 123 }, requeueable: true };
const superseded = { ...payIn, commandId: 'superseded', requeueable: false };
afterEach(cleanup);

it('counts and labels a refusal in the till currency', () => {
  render(<RefusedRegisterNotice currency="EUR" rows={[payIn]} hidden={false} onRetry={vi.fn()} />);
  expect(screen.getByText('1 update refused by the store')).toBeTruthy();
  expect(screen.getByTestId('register-refused-pay').textContent).toBe(`Pay in · ${formatMoney({ currency: 'EUR', amount: 123 })}`);
});

it('retries only eligible ids and ignores another press before the first settles', async () => {
  let finish!: (count: number) => void;
  const retry = vi.fn(() => new Promise<number>((resolve) => { finish = resolve; }));
  render(<RefusedRegisterNotice currency="USD" rows={[payIn, superseded]} hidden={false} onRetry={retry} />);
  expect(screen.getByText('2 updates refused by the store')).toBeTruthy();
  const button = screen.getByRole('button', { name: 'Retry' });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(retry.mock.calls).toEqual([[[payIn.commandId]]]);
  await act(async () => { finish(1); });
});

it('shows a final refusal without Retry', () => {
  render(<RefusedRegisterNotice currency="USD" rows={[superseded]} hidden={false} onRetry={vi.fn()} />);
  expect(screen.getByTestId('register-refused-superseded')).toBeTruthy();
  expect(screen.queryByTestId('register-refused-retry')).toBeNull();
});

it('renders nothing when hidden', () => {
  const { container } = render(<RefusedRegisterNotice currency="USD" rows={[payIn]} hidden onRetry={vi.fn()} />);
  expect(container.firstChild).toBeNull();
});

it('reports a failed retry without exposing the store error', async () => {
  const retry = vi.fn().mockRejectedValue(new Error('raw store error'));
  render(<RefusedRegisterNotice currency="USD" rows={[payIn]} hidden={false} onRetry={retry} />);
  fireEvent.click(screen.getByTestId('register-refused-retry'));
  expect(await screen.findByText("Couldn't retry. Try again.")).toBeTruthy();
  expect(screen.getByTestId('register-refused-updates').textContent).not.toContain('raw store error');
});
