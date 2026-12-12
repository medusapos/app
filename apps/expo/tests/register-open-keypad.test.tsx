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

function mount() {
  const fixture = openRegisterFixture();
  const lastClosure = {
    id: 'closure-1', session_id: 'session-1', register_id: 'register-1', number: 1,
    opened_at: '2026-09-11T08:00:00Z', closed_at: '2026-09-11T16:00:00Z',
    till_expected: { cash: 10000 }, expected: { cash: 10000 }, counted: { cash: 10000 }, variance: { cash: 0 },
    period_sales_total_minor: 0, period_refunds_total_minor: 0, perpetual_sales_total_minor: 0, perpetual_refunds_total_minor: 0,
    unsynced_count: 0, unsynced_total_minor: 0, software_version: 'test', breakdowns: {},
    order_ids: [], movement_ids: [], print_count: 0,
  };
  vi.mocked(useRegister).mockReturnValue({ ...fixture, register: { ...fixture.register, session: null, loading: false, lastClosure } });
  render(<RegisterGate currency="EUR" online refused={null} cartEmpty openSaleCount={0} focus={{ key: 0, handled: { current: 0 } }}>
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
  it('shows the keypad and opens with the untouched suggestion', async () => {
    const openSession = mount();
    expect(screen.getByTestId('open-register-keypad')).toBeTruthy();
    await open();
    expect(openSession).toHaveBeenCalledWith({ expectedFloatMinor: 10000, countedFloatMinor: 10000 });
  });

  it('replaces the suggestion with the first key and records the typed float', async () => {
    const openSession = mount();
    expect(amount()).toBe('100.00');
    pressKey('5');
    expect(amount()).toBe('5');
    pressKey('0');
    expect(amount()).toBe('50');
    await open();
    expect(openSession).toHaveBeenCalledWith({ expectedFloatMinor: 10000, countedFloatMinor: 5000 });
  });

  it('deletes the last digit with ⌫ and records the edited float', async () => {
    const openSession = mount();
    pressKey('5');
    pressKey('0');
    pressKey('backspace');
    expect(amount()).toBe('5');
    await open();
    expect(openSession).toHaveBeenCalledWith({ expectedFloatMinor: 10000, countedFloatMinor: 500 });
  });
});
