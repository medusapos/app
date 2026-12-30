// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { PosOrder } from '@tallyui/pos';
import { afterEach, expect, it, vi } from 'vitest';
import { TotalDiffersToast, useTotalDiffers } from '../components/total-differs-toast';

afterEach(cleanup);

const onOpen = vi.fn();
let differs: ReturnType<typeof useTotalDiffers>;
function Host({ sales }: { sales: PosOrder[] }) {
  differs = useTotalDiffers(sales);
  return differs.unread.length ? <TotalDiffersToast unread={differs.unread} onOpen={onOpen} close={differs.close} /> : null;
}
const waiting = (id: string, totalMinor = 1500, more: Partial<PosOrder> = {}) =>
  ({ id, currency: 'EUR', totalMinor, syncStatus: 'pending', ...more }) as PosOrder;
const answered = (order: PosOrder, serverMinor?: number, displayId: string | null = '7') => ({ ...order, syncStatus: 'applied',
  ...(displayId === null ? {} : { serverRefs: { orderId: `order_${order.id}`, displayId } }),
  warnings: serverMinor === undefined ? [] : [{ code: 'total_mismatch', expectedMinor: order.totalMinor, serverMinor }] }) as PosOrder;
const alert = () => screen.queryByTestId('total-differs-toast');
const text = () => alert()?.textContent;
const TITLE = "The store's total is different";
const says = (paid: string, store: string, sale = 'Order #7') => `${TITLE}${sale}: the customer paid ${paid}, the store's total is ${store}.Open order✕`;

it.each([['lower', 1320, '€13.20'], ['higher', 1560, '€15.60']])('T12 a store total %s than the sale names both, the right way round', (_which, serverMinor, store) => {
  const view = render(<Host sales={[waiting('a')]} />);
  expect(alert()).toBeNull();
  view.rerender(<Host sales={[answered(waiting('a'), serverMinor)]} />);
  expect(alert()).toBe(screen.getByRole('alert'));
  expect(text()).toBe(says('€15.00', store));
  expect(screen.getByTestId('total-differs-close').getAttribute('aria-label')).toBe('Close');
});

it('T13 names what the customer paid, cash rounding included', () => {
  const sale = waiting('a', 250, { cashRoundings: [{ paymentId: 'p', minor: 2 }] });
  const view = render(<Host sales={[sale]} />);
  view.rerender(<Host sales={[{ ...answered(sale, 220), warnings: [{ code: 'total_mismatch', expectedMinor: 248, serverMinor: 220 }] }]} />);
  expect(text()).toBe(says('€2.50', '€2.20'));
});

it('T14 says nothing for cash rounding alone, nor for another warning', () => {
  const sale = waiting('a', 250, { cashRoundings: [{ paymentId: 'p', minor: 2 }] });
  const view = render(<Host sales={[sale, waiting('b')]} />);
  view.rerender(<Host sales={[answered(sale), { ...answered(waiting('b')), warnings: [{ code: 'insufficient_stock', variantId: 'blue', quantity: 1 }] }]} />);
  expect(alert()).toBeNull();
});

it('starts the text with "A sale" when the store gave no order number', () => {
  const view = render(<Host sales={[waiting('a')]} />);
  view.rerender(<Host sales={[answered(waiting('a'), 1320, null)]} />);
  expect(text()).toBe(says('€15.00', '€13.20', 'A sale'));
});

it('T15 counts several unread sales in one message, and its button opens Orders without a sale', () => {
  const [a, b, c] = ['a', 'b', 'c'].map((id) => waiting(id));
  const view = render(<Host sales={[a, b, c]} />);
  view.rerender(<Host sales={[answered(a, 1320), b, c]} />);
  view.rerender(<Host sales={[answered(a, 1320), answered(b, 1320), c]} />);
  expect(screen.getAllByRole('alert')).toHaveLength(1);
  expect(text()).toBe(`${TITLE}2 sales have a different total in the store. Open Orders to see them.Open Orders✕`);
  fireEvent.click(screen.getByTestId('total-differs-open'));
  expect(onOpen).toHaveBeenLastCalledWith(undefined);
  expect(alert()).toBeNull();
  // A later one counts from the messages still unread: this one is alone again.
  view.rerender(<Host sales={[answered(a, 1320), answered(b, 1320), answered(c, 1320, '9')]} />);
  expect(text()).toBe(says('€15.00', '€13.20', 'Order #9'));
  fireEvent.click(screen.getByTestId('total-differs-open'));
  expect(onOpen).toHaveBeenLastCalledWith('c');
});

it('T16 never names a sale the store answered before the screen opened, also when the list loads later', () => {
  const view = render(<Host sales={[]} />);
  view.rerender(<Host sales={[answered(waiting('a'), 1320)]} />);
  // Handled in Orders and written again: still an old answer.
  view.rerender(<Host sales={[{ ...answered(waiting('a'), 1320), updatedAt: '2026-12-29T10:00:00.000Z' }]} />);
  // One answered before that waits for a later change to it.
  view.rerender(<Host sales={[{ ...answered(waiting('b'), 1320), syncStatus: 'pending' }]} />);
  view.rerender(<Host sales={[answered(waiting('b'), 1320)]} />);
  expect(alert()).toBeNull();
});

it('names a sale the store answered before the screen saw it waiting', () => {
  const view = render(<Host sales={[]} />);
  act(() => differs.watch('a'));
  view.rerender(<Host sales={[answered(waiting('a'), 1320)]} />);
  expect(text()).toBe(says('€15.00', '€13.20'));
});

it('says each sale once, and stays until it is closed', () => {
  vi.useFakeTimers();
  try {
    const view = render(<Host sales={[waiting('a')]} />);
    view.rerender(<Host sales={[answered(waiting('a'), 1320)]} />);
    act(() => { vi.advanceTimersByTime(10 * 60_000); });
    expect(text()).toBe(says('€15.00', '€13.20'));
    fireEvent.click(screen.getByTestId('total-differs-close'));
    expect(alert()).toBeNull();
    // The list is read again, and the sale is even sent again: it was announced.
    view.rerender(<Host sales={[answered(waiting('a'), 1320)]} />);
    view.rerender(<Host sales={[waiting('a')]} />);
    view.rerender(<Host sales={[answered(waiting('a'), 1320)]} />);
    expect(alert()).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});
