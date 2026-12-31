// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RegisterGate } from '../components/register';
import { useRegister } from '../lib/register-context';
import { openRegisterFixture } from './register-fixture';

vi.mock('expo-localization', () => ({ getCalendars: () => [{ uses24hourClock: null }], getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('../lib/register-context', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/register-context')>(), useRegister: vi.fn(),
}));
vi.mock('../lib/session-context', () => ({ useSession: () => ({ session: null }) }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: () => ({ orders: null }) }));

function mount(openSession = false) {
  const fixture = openRegisterFixture();
  const lastClosure = {
    id: 'closure-1', session_id: 'session-1', register_id: 'register-1', number: 1,
    opened_at: '2026-09-11T08:00:00Z', closed_at: '2026-09-11T16:00:00Z',
    till_expected: { cash: 10000 }, expected: { cash: 10000 }, counted: { cash: 10000 }, variance: { cash: 0 },
    period_sales_total_minor: 0, period_refunds_total_minor: 0, perpetual_sales_total_minor: 0, perpetual_refunds_total_minor: 0,
    unsynced_count: 0, unsynced_total_minor: 0, software_version: 'test', breakdowns: {},
    order_ids: [], movement_ids: [], print_count: 0,
  };
  vi.mocked(useRegister).mockReturnValue({ ...fixture, register: { ...fixture.register, session: openSession ? fixture.register.session : null, loading: false, lastClosure } });
  render(<RegisterGate currency="EUR" online refused={null} cartEmpty openSaleCount={0} focus={{ key: 0, handled: { current: 0 } }}
    pinnedBottom={<span>Tabs</span>}>
    <span>Cart</span>
  </RegisterGate>);
  return fixture.register.actions.openSession;
}

const pressKey = (name: string) => fireEvent.click(screen.getByTestId(`open-register-keypad-key-${name}`));
const amount = () => (screen.getByTestId('open-register-amount') as HTMLInputElement).value;
async function open() {
  await act(async () => { fireEvent.click(screen.getByTestId('open-register-button')); });
}

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe("v2's opening keypad (row 09b)", () => {
  it('lets the amount field shrink and scrolls the closed cart without the tabs', () => {
    mount();
    const root = screen.getByTestId('open-register-card');
    type Fiber = { memoizedProps?: { testID?: string; className?: string }; return: Fiber | null };
    const key = Object.keys(root).find((name) => name.startsWith('__reactFiber$'))!;
    let fiber: Fiber | null = (root as unknown as Record<string, Fiber>)[key];
    while (fiber && fiber.memoizedProps?.testID !== 'open-register-card') fiber = fiber.return;
    expect(fiber?.memoizedProps?.className).toContain('[&_input]:min-w-0');
    const region = screen.getByTestId('register-closed-cart');
    expect(region.contains(screen.getByText('Cart'))).toBe(true);
    expect(region.nextElementSibling).toBe(screen.getByText('Tabs'));
  });

  it('scrolls the card in its own view, no higher than the card, without the closed cart', () => {
    mount();
    const scroll = screen.getByTestId('open-register-scroll');
    expect(scroll.contains(screen.getByTestId('open-register-button'))).toBe(true);
    expect(scroll.contains(screen.getByTestId('register-closed-cart'))).toBe(false);
    expect([scroll.style.flexGrow, scroll.style.flexShrink]).toEqual(['0', '1']);
  });

  it('keeps the tabs directly after the cart with an open session', () => {
    mount(true);
    expect(screen.queryByTestId('register-closed-cart')).toBeNull();
    expect(screen.getByText('Cart').nextElementSibling).toBe(screen.getByText('Tabs'));
  });

  it('shows the keypad and opens with the untouched suggestion', async () => {
    const openSession = mount();
    expect(screen.getByTestId('open-register-keypad')).toBeTruthy();
    await open();
    expect(openSession).toHaveBeenCalledWith({ expectedFloatMinor: 10000, countedFloatMinor: 10000, heldCashMinor: 0, lastCountHeldCashMinor: 0 });
  });

  it('replaces the suggestion with the first key and records the typed float', async () => {
    const openSession = mount();
    expect(amount()).toBe('100.00');
    pressKey('5');
    expect(amount()).toBe('5');
    pressKey('0');
    expect(amount()).toBe('50');
    await open();
    expect(openSession).toHaveBeenCalledWith({ expectedFloatMinor: 10000, countedFloatMinor: 5000, heldCashMinor: 0, lastCountHeldCashMinor: 0 });
  });

  it('deletes the last digit with ⌫ and records the edited float', async () => {
    const openSession = mount();
    pressKey('5');
    pressKey('0');
    pressKey('backspace');
    expect(amount()).toBe('5');
    await open();
    expect(openSession).toHaveBeenCalledWith({ expectedFloatMinor: 10000, countedFloatMinor: 500, heldCashMinor: 0, lastCountHeldCashMinor: 0 });
  });
});
