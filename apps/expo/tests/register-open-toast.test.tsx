// @vitest-environment jsdom
// v2's "✓ Register open · float €x" (row 09b, as5): after the gate's Open register card opens the session, a toast
// names the float the cashier opened with, for REGISTER_OPEN_TOAST_MS. Never on a failed open, never for a session
// that was already open when the gate mounted.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RegisterGate } from '../components/register';
import { REGISTER_OPEN_TOAST_MS, RegisterOpenToast, useRegisterOpenToast } from '../components/register-open-toast';
import { useRegister, type RegisterContextValue } from '../lib/register-context';
import type { Session } from '../lib/session';
import { useSession } from '../lib/session-context';
import { openRegisterFixture, OPEN_SESSION } from './register-fixture';

vi.mock('expo-localization', () => ({ getCalendars: () => [{ uses24hourClock: null }], getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('../lib/register-context', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/register-context')>(), useRegister: vi.fn(),
}));
vi.mock('../lib/session-context', () => ({ useSession: vi.fn() }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: vi.fn(() => ({ orders: null })) }));

let context: RegisterContextValue;
/** The fixture bound to Register 1 with the given session; `openSession` resolves by opening it, or rejects. */
function gate(session: typeof OPEN_SESSION | null, refusal?: Error, { lag = false } = {}) {
  const fixture = openRegisterFixture();
  const openSession = vi.fn(async () => {
    if (refusal) throw refusal;
    if (lag) return;
    context = { ...context, register: { ...context.register, session: OPEN_SESSION } } as RegisterContextValue;
  });
  context = { ...fixture, register: { ...fixture.register, session, loading: false, liveAtStore: false,
    actions: { ...fixture.register.actions, openSession } } } as unknown as RegisterContextValue;
  vi.mocked(useRegister).mockImplementation(() => context);
  vi.mocked(useSession).mockReturnValue({ session: { baseUrl: 'https://open-toast.test', email: 'admin@store.test', token: 'token',
    capabilities: {} as Session['capabilities'] } } as ReturnType<typeof useSession>);
  return openSession;
}
function Harness({ withGate = true }: { withGate?: boolean }) {
  const ctl = useRegisterOpenToast(context.register.session?.status);
  return <>
    {withGate && <RegisterGate currency="EUR" online refused={null} cartEmpty openSaleCount={0} focus={{ key: 0, handled: { current: 0 } }} openToast={ctl}>
      <span data-testid="cart-child">Cart</span>
    </RegisterGate>}
    {ctl.float !== null && <RegisterOpenToast float={ctl.float} />}
  </>;
}
async function mount() {
  let view: ReturnType<typeof render>;
  await act(async () => { view = render(<Harness />); });
  return async (session: typeof OPEN_SESSION | null) => {
    context = { ...context, register: { ...context.register, session } } as RegisterContextValue;
    await act(async () => { view.rerender(<Harness />); });
  };
}
async function openWith(amount: string) {
  fireEvent.change(screen.getByTestId('open-register-amount'), { target: { value: amount } });
  await act(async () => { fireEvent.click(screen.getByTestId('open-register-button')); });
}
const toast = () => screen.queryByTestId('register-open-toast');

afterEach(() => { cleanup(); vi.useRealTimers(); vi.clearAllMocks(); });

describe("the register open toast (v2's Register open · float)", () => {
  it('1. a successful open shows the float it opened with', async () => {
    const openSession = gate(null);
    await mount();
    expect(toast()).toBeNull();
    await openWith('100.00');
    expect(openSession).toHaveBeenCalledWith(expect.objectContaining({ countedFloatMinor: 10000 }));
    expect(screen.queryByTestId('open-register-card')).toBeNull();
    expect(toast()?.textContent).toBe('Register open · float €100.00');
  });

  it('2. the toast goes after REGISTER_OPEN_TOAST_MS', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    gate(null);
    await mount();
    await openWith('100.00');
    expect(toast()).not.toBeNull();
    act(() => { vi.advanceTimersByTime(REGISTER_OPEN_TOAST_MS - 1); });
    expect(toast()).not.toBeNull();
    act(() => { vi.advanceTimersByTime(1); });
    expect(toast()).toBeNull();
  });

  it("3. a refused open shows no toast, and the card's own error still shows", async () => {
    const openSession = gate(null, new Error('Store refused the open'));
    await mount();
    await openWith('100.00');
    expect(openSession).toHaveBeenCalledTimes(1);
    expect(toast()).toBeNull();
    expect(screen.getByTestId('open-register-card').textContent).toContain('Store refused the open');
  });

  it('4. a gate that mounts with a session already open shows no toast', async () => {
    gate(OPEN_SESSION);
    await mount();
    expect(screen.queryByTestId('open-register-card')).toBeNull();
    expect(screen.getByTestId('cart-child')).toBeTruthy();
    expect(toast()).toBeNull();
  });

  it.each([
    ['5. closes', { ...OPEN_SESSION, status: 'closed' }],
    ['6. disappears', null],
  ] as const)('%s: a lagging session clears the toast only after it was open', async (_label, ended) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    gate(null, undefined, { lag: true });
    const setSession = await mount();
    await openWith('100.00');
    expect(context.register.session).toBeNull();
    expect(toast()).not.toBeNull();
    await setSession(OPEN_SESSION);
    expect(toast()).not.toBeNull();
    await setSession(ended);
    expect(toast()).toBeNull();
    act(() => { vi.advanceTimersByTime(REGISTER_OPEN_TOAST_MS + 1); });
    expect(toast()).toBeNull();
  });

  it('7. closing clears the toast when the live session opens without lag', async () => {
    gate(null);
    const setSession = await mount();
    await openWith('100.00');
    expect(toast()).not.toBeNull();
    await setSession({ ...OPEN_SESSION, status: 'closed' });
    expect(toast()).toBeNull();
  });

  it('8. the toast keeps showing after the gate unmounts', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    gate(null);
    const view = render(<Harness />);
    await openWith('100.00');
    view.rerender(<Harness withGate={false} />);
    expect(screen.queryByTestId('cart-child')).toBeNull();
    expect(toast()?.textContent).toBe('Register open · float €100.00');
    act(() => { vi.advanceTimersByTime(REGISTER_OPEN_TOAST_MS); });
    expect(toast()).toBeNull();
  });

  it('9. RegisterOpenToast has no positioning wrapper of its own', () => {
    // react-native-web drops className under jsdom, so the check is structural: the Toast is the component's root, and
    // the till's toast host positions it (the browser proof of #1186 checks the stacking).
    const { container } = render(<RegisterOpenToast float="€1.00" />);
    expect(screen.getByTestId('register-open-toast').parentElement).toBe(container);
  });

  it('10. a gate without openToast opens without a toast', async () => {
    const openSession = gate(null);
    render(<RegisterGate currency="EUR" online refused={null} cartEmpty openSaleCount={0} focus={{ key: 0, handled: { current: 0 } }}>
      <span data-testid="cart-child">Cart</span>
    </RegisterGate>);
    await openWith('100.00');
    expect(openSession).toHaveBeenCalledWith(expect.objectContaining({ countedFloatMinor: 10000 }));
    expect(toast()).toBeNull();
  });
});
