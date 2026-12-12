// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { Closure } from '@tallyui/pos';
import { PortalHost } from '@tallyui/primitives';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RegisterGate } from '../components/register';
import { useRegister, type RegisterContextValue } from '../lib/register-context';
import { openRegisterFixture, OPEN_SESSION } from './register-fixture';

vi.mock('expo-localization', () => ({ getCalendars: () => [{ uses24hourClock: null }], getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('../lib/register-context', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/register-context')>(), useRegister: vi.fn(),
}));
vi.mock('../lib/session-context', () => ({ useSession: () => ({ session: null }) }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: () => ({ orders: null }) }));

function closure(tender = 'cash'): Closure {
  return {
    id: 'closure-7', session_id: 'session-7', register_id: 'register-1', number: 7,
    opened_at: '2026-09-11T08:00:00Z', closed_at: '2026-09-11T16:00:00Z',
    till_expected: { [tender]: 14000 }, expected: { [tender]: 14000 }, counted: { [tender]: 15000 }, variance: { [tender]: 1000 },
    period_sales_total_minor: 0, period_refunds_total_minor: 0, perpetual_sales_total_minor: 0, perpetual_refunds_total_minor: 0,
    unsynced_count: 0, unsynced_total_minor: 0, software_version: 'test', breakdowns: {},
    order_ids: [], movement_ids: [], print_count: 0,
  };
}

function mount(overrides: Partial<RegisterContextValue['register']> = {}) {
  const fixture = openRegisterFixture();
  const register = {
    ...fixture.register, session: null, loading: false, lastClosure: closure(), ...overrides,
  };
  vi.mocked(useRegister).mockReturnValue({ ...fixture, register });
  const Gate = () => <>
    <RegisterGate currency="EUR" online refused={null} cartEmpty openSaleCount={0} focus={{ key: 0, handled: { current: 0 } }}>
      <span>Cart</span>
    </RegisterGate>
    <PortalHost />
  </>;
  const { rerender } = render(<Gate />);
  return (session: typeof register.session) => {
    vi.mocked(useRegister).mockReturnValue({ ...fixture, register: { ...register, session } });
    rerender(<Gate />);
  };
}

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('the last closure row on the Open register card', () => {
  it('shows the closure number and formatted counted cash', () => {
    mount();
    expect(screen.getAllByTestId('open-register-last-closure')).toHaveLength(1);
    const row = screen.getByTestId('open-register-last-closure');
    expect(within(row).getByText('Last closure')).toBeTruthy();
    expect(row.textContent).toContain('Closure 7');
    expect(row.textContent).toContain('€150.00');
  });

  it('shows just the closure number without a cash tender', () => {
    mount({ lastClosure: closure('card') });
    const text = screen.getByTestId('open-register-last-closure').textContent;
    expect(text).toContain('Closure 7');
    expect(text).not.toContain('€');
  });

  it('hides the row when there is no last closure', () => {
    const { lastClosure } = openRegisterFixture().register;
    expect(lastClosure).toBeNull();
    mount({ lastClosure });
    expect(screen.queryByTestId('open-register-last-closure')).toBeNull();
  });

  it('shows the row as plain text while the closure needs approval', () => {
    mount({ approvalNeeded: { closureId: 'closure-7', sessionId: 'session-7', variance: { cash: 1000 },
      code: 'register_approval_invalid', liveAtStore: false } });
    const row = screen.getByTestId('open-register-last-closure');
    expect(row.getAttribute('role')).not.toBe('button');
    expect(within(row).queryByRole('button')).toBeNull();
    fireEvent.click(row);
    expect(screen.queryByTestId('last-closure-counted-cash')).toBeNull();
  });

  it('opens the last closure sheet when pressed', async () => {
    mount();
    expect(screen.queryByTestId('last-closure-counted-cash')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Last closure/ }));
    expect((await screen.findByTestId('last-closure-counted-cash')).textContent).toBe('€150.00');
  });

  it('hides both the card and the row during an open session', () => {
    mount({ session: OPEN_SESSION });
    expect(screen.queryByTestId('open-register-card')).toBeNull();
    expect(screen.queryByTestId('open-register-last-closure')).toBeNull();
  });

  it('keeps the sheet closed when the row returns after an open session', async () => {
    const setSession = mount();
    fireEvent.click(screen.getByRole('button', { name: /Last closure/ }));
    expect(await screen.findByTestId('last-closure-counted-cash')).toBeTruthy();
    setSession(OPEN_SESSION);
    expect(screen.queryByTestId('open-register-last-closure')).toBeNull();
    setSession(null);
    expect(screen.getByTestId('open-register-last-closure')).toBeTruthy();
    expect(screen.queryByTestId('last-closure-counted-cash')).toBeNull();
  });
});
