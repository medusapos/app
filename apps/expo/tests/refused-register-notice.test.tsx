// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Button } from '@tallyui/components';
import { formatMoney } from '@tallyui/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RefusedRegisterNotice } from '../components/refused-register-notice';
import { readSetAside } from '../lib/register-set-aside';

const payIn = { commandId: 'pay', label: { text: 'Pay in', amountMinor: 123 }, requeueable: true };
const superseded = { ...payIn, commandId: 'superseded', requeueable: false };
const scope = { baseUrl: 'https://store.test', registerId: 'reg' };
beforeEach(() => { sessionStorage.clear(); vi.stubGlobal('localStorage', sessionStorage); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('counts and labels a refusal in the till currency', () => {
  render(<RefusedRegisterNotice scope={scope} currency="EUR" rows={[payIn]} hidden={false} onRetry={vi.fn()} />);
  expect(screen.queryByTestId('register-refused-set-aside')).toBeNull();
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

it('shows all three final refusals without a height cap', () => {
  const rows = ['first', 'second', 'third'].map((commandId) => ({ ...superseded, commandId }));
  render(<RefusedRegisterNotice scope={scope} currency="USD" rows={rows} hidden={false} onRetry={vi.fn()} />);
  const notice = screen.getByTestId('register-refused-updates');
  type Fiber = { stateNode: unknown; memoizedProps?: { className?: string }; return: Fiber | null };
  for (const { commandId } of rows) {
    const row = within(notice).getByTestId(`register-refused-${commandId}`);
    const key = Object.keys(row).find((name) => name.startsWith('__reactFiber$'))!;
    let ancestor = (row as unknown as Record<string, Fiber>)[key].return;
    while (ancestor && ancestor.stateNode !== notice) {
      expect(ancestor.memoizedProps?.className ?? '').not.toMatch(/(?:^|\s)max-h-/);
      ancestor = ancestor.return;
    }
  }
});

it('renders nothing when hidden', () => {
  const { container } = render(<RefusedRegisterNotice scope={scope} currency="USD" rows={[payIn, superseded]} hidden onRetry={vi.fn()} />);
  expect(container.firstChild).toBeNull();
});

it('sets aside only the shown final refusal and updates the count', () => {
  render(<RefusedRegisterNotice scope={scope} currency="USD" rows={[payIn, superseded]} hidden={false} onRetry={vi.fn()} />);
  expect(screen.getByTestId('register-refused-retry')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Set aside on this device' }));
  expect(readSetAside(scope)).toEqual(new Set(['superseded']));
  expect(screen.getByText('1 update refused by the store')).toBeTruthy();
  expect(screen.getByTestId('register-refused-pay')).toBeTruthy();
  expect(screen.queryByTestId('register-refused-superseded')).toBeNull();
});

it('keeps Retry in the notice and shows Set aside below it as a secondary button', () => {
  render(<RefusedRegisterNotice scope={scope} currency="USD" rows={[payIn, superseded]} hidden={false} onRetry={vi.fn()} />);
  const notice = screen.getByTestId('register-refused-updates');
  expect(within(notice).getByTestId('register-refused-retry')).toBeTruthy();
  const aside = screen.getByTestId('register-refused-set-aside');
  expect(notice.nextElementSibling).toBe(aside);
  type Fiber = { type: unknown; memoizedProps?: { className?: string }; return: Fiber | null };
  const key = Object.keys(aside).find((name) => name.startsWith('__reactFiber$'))!;
  let fiber: Fiber | null = (aside as unknown as Record<string, Fiber>)[key];
  const classes = [];
  while (fiber && fiber.type !== Button) {
    classes.push(fiber.memoizedProps?.className);
    fiber = fiber.return;
  }
  expect(fiber?.type).toBe(Button);
  expect(classes.join(' ')).toMatch(/\bbg-secondary\b/);
});

it('renders nothing once every row is set aside', () => {
  const { container } = render(<RefusedRegisterNotice scope={scope} currency="USD" rows={[superseded]} hidden={false} onRetry={vi.fn()} />);
  fireEvent.click(screen.getByTestId('register-refused-set-aside'));
  expect(container.firstChild).toBeNull();
});

it('reports a failed retry without exposing the store error', async () => {
  const retry = vi.fn().mockRejectedValue(new Error('raw store error'));
  render(<RefusedRegisterNotice currency="USD" rows={[payIn]} hidden={false} onRetry={retry} />);
  fireEvent.click(screen.getByTestId('register-refused-retry'));
  expect(await screen.findByText("Couldn't retry. Try again.")).toBeTruthy();
  expect(screen.getByTestId('register-refused-updates').textContent).not.toContain('raw store error');
});

it('says once under the rows that the store refused updates for their time', () => {
  const timed = { ...payIn, refusedForTime: true as const };
  const notice = (rows: (typeof payIn)[]) => <RefusedRegisterNotice currency="USD" rows={rows} hidden={false} onRetry={vi.fn()} />;
  const { rerender } = render(notice([timed]));
  const line = screen.getByTestId('register-refused-time');
  expect(line.textContent).toBe("The store refused this update for its time. Check this till's date and time.");
  expect(screen.getByTestId('register-refused-pay').compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getByTestId('register-refused-retry')).toBeTruthy();
  for (const rows of [[timed, superseded], [timed, { ...timed, commandId: 'second' }]]) {
    rerender(notice(rows));
    expect(screen.getAllByTestId('register-refused-time').map((node) => node.textContent))
      .toEqual(["The store refused some of these updates for their time. Check this till's date and time."]);
  }
  rerender(notice([payIn, superseded]));
  expect(screen.queryByTestId('register-refused-time')).toBeNull();
});
