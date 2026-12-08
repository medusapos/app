// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { OpenSale } from '@tallyui/pos';
import { OpenOrdersList } from '../components/open-orders';

const sales: OpenSale[] = [
  { id: 'guest', itemCount: 1, totalMinor: 1000, paidMinor: 0, balanceDueMinor: 1000, current: false,
    parkedAt: '2026-01-01T11:55:00Z' },
  { id: 'ada', customerName: 'Ada Lovelace', itemCount: 1, totalMinor: 1500, paidMinor: 500, balanceDueMinor: 1000,
    current: false, parkedAt: '2026-01-01T10:00:00Z' },
  { id: 'current', itemCount: 1, totalMinor: 1000, paidMinor: 0, balanceDueMinor: 1000, current: true },
];
const mount = () => render(<OpenOrdersList sales={sales} currency="EUR" onSelect={vi.fn()} onClose={vi.fn()} />);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-01T12:00:00Z'));
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

it('shows initials, age and till state for each sale and updates the age after a minute', () => {
  mount();
  for (const [id, initials, age, state] of [
    ['guest', 'GU', '5 min', 'Parked'], ['ada', 'AL', '2 h', 'Partly paid'], ['current', 'GU', 'now', 'On the till'],
  ]) {
    expect(screen.getByTestId(`open-orders-row-${id}-avatar`).textContent).toBe(initials);
    expect(screen.getByTestId(`open-orders-row-${id}-age`).textContent).toBe(age);
    expect(screen.getByTestId(`open-orders-row-${id}-state`).textContent).toBe(state);
  }
  act(() => { vi.advanceTimersByTime(60_000); });
  expect(screen.getByTestId('open-orders-row-guest-age').textContent).toBe('6 min');
});

it('clears the minute interval when the list unmounts', () => {
  const { unmount } = mount();
  unmount();
  expect(vi.getTimerCount()).toBe(0);
});
