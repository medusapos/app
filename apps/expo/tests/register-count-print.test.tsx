// @vitest-environment jsdom
// The count's "Close & print" (v2's count footer): on the web, with the Z report's store header, the count's Close
// prints the closure that close resolved with, after the close and through the same printClosure as the closure
// sheet. A failed close never prints; a failed print is logged and never undoes or repeats the close.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { Closure } from '@tallyui/pos';
import { PortalHost } from '@tallyui/primitives';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RegisterGate } from '../components/register';
import { printClosure } from '../components/register-close';
import { useRegister, type RegisterContextValue } from '../lib/register-context';
import type { Session } from '../lib/session';
import { useSession } from '../lib/session-context';
import { openRegisterFixture, OPEN_SESSION } from './register-fixture';

vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('../lib/register-context', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/register-context')>(), useRegister: vi.fn(),
}));
vi.mock('../lib/session-context', () => ({ useSession: vi.fn() }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: vi.fn(() => ({ orders: null })) }));
vi.mock('../components/register-close', async (importOriginal) => ({
  ...await importOriginal<typeof import('../components/register-close')>(), printClosure: vi.fn(),
}));

const STORE = { name: 'Test shop', address: '1 Main St' };
const CLOSURE = { id: 'closure-7', number: 7 } as unknown as Closure;
// The close resolves with an RxDocument, which reads no fields directly: only toJSON() gives the plain row.
const CLOSED_DOC = { id: CLOSURE.id, toJSON: () => CLOSURE };

let context: RegisterContextValue;
let run: ReturnType<typeof vi.fn>;
/** The fixture's register, counting, with no approval needed (no threshold, no register capabilities). */
function counting(closeRun: ReturnType<typeof vi.fn>) {
  const fixture = openRegisterFixture();
  run = closeRun;
  const register = { ...fixture.register, session: { ...OPEN_SESSION, status: 'counting' }, liveAtStore: false } as unknown as RegisterContextValue['register'];
  context = { ...fixture, register, close: { ...fixture.close, run } } as unknown as RegisterContextValue;
  vi.mocked(useRegister).mockReturnValue(context);
  vi.mocked(useSession).mockReturnValue({ session: { baseUrl: 'https://count-print.test', email: 'admin@store.test', token: 'token',
    capabilities: {} as Session['capabilities'] } } as ReturnType<typeof useSession>);
}
async function mount(printStore?: { name: string; address?: string }) {
  await act(async () => {
    render(<><RegisterGate currency="EUR" online refused={null} cartEmpty openSaleCount={0} focus={{ key: 0, handled: { current: 0 } }}
      printStore={printStore}>{null}</RegisterGate><PortalHost /></>);
  });
  return within(screen.getByTestId('register-count'));
}
async function closeCount(count: ReturnType<typeof within>) {
  fireEvent.change(count.getByTestId('count-amount'), { target: { value: '100.00' } });
  await act(async () => { fireEvent.click(count.getByTestId('count-close')); });
}

beforeEach(() => { vi.mocked(printClosure).mockResolvedValue(undefined); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe("the count's Close & print", () => {
  it('prints the closure the close resolved with, after the close', async () => {
    counting(vi.fn(async () => CLOSED_DOC));
    const count = await mount(STORE);
    expect(count.getByTestId('count-close').textContent).toBe('Close & print');
    await closeCount(count);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][1]).toBe(true);
    expect(printClosure).toHaveBeenCalledTimes(1);
    const [closure, currency, store] = vi.mocked(printClosure).mock.calls[0];
    expect(closure).toEqual(CLOSURE);
    expect(currency).toBe('EUR');
    expect(store).toBe(STORE);
    expect(vi.mocked(printClosure).mock.invocationCallOrder[0]).toBeGreaterThan(run.mock.invocationCallOrder[0]);
  });

  it('without a store header, the count closes without printing', async () => {
    counting(vi.fn(async () => CLOSED_DOC));
    const count = await mount();
    expect(count.getByTestId('count-close').textContent).not.toBe('Close & print');
    await closeCount(count);
    expect(run).toHaveBeenCalledTimes(1);
    expect(printClosure).not.toHaveBeenCalled();
  });

  it('a close that fails never prints, and the count shows why', async () => {
    counting(vi.fn(async () => { throw new Error('Store unreachable'); }));
    const count = await mount(STORE);
    await closeCount(count);
    expect(printClosure).not.toHaveBeenCalled();
    expect(count.getByTestId('count-error').textContent).toBe('Store unreachable');
  });

  it('a print that fails is logged; the close stands and the count shows no print error', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failure = new Error('Printing blocked');
    vi.mocked(printClosure).mockRejectedValue(failure);
    counting(vi.fn(async () => CLOSED_DOC));
    const count = await mount(STORE);
    await closeCount(count);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
    expect(printClosure).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('Could not print the Z report after the close:', failure);
    expect(run).toHaveBeenCalledTimes(1);
    expect(context.register.actions.backToSelling).not.toHaveBeenCalled();
    expect(count.queryByTestId('count-error')).toBeNull();
    warn.mockRestore();
  });

  it('a close that fails prints nothing', async () => {
    const closeRun = vi.fn().mockResolvedValueOnce(CLOSED_DOC).mockRejectedValueOnce(new Error('Store unreachable'));
    counting(closeRun);
    // The mocked register stays counting after the first close, so the same count drives both closes.
    const count = await mount(STORE);
    await closeCount(count);
    await closeCount(count);
    expect(run).toHaveBeenCalledTimes(2);
    expect(printClosure).toHaveBeenCalledTimes(1);
    expect(vi.mocked(printClosure).mock.calls[0][0]).toEqual(CLOSURE);
  });

  it('an approved close over the threshold prints the closure it resolved with, after the close', async () => {
    const data = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); }, removeItem: (k: string) => { data.delete(k); } });
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request) => {
      const path = new URL(String(url)).pathname;
      const body = path === '/auth/user/emailpass' ? { token: 'approver-token' } : path === '/admin/users/me' ? { user: { id: 'user_mgr', first_name: 'Mia', last_name: 'Manager' } } : {};
      return new Response(JSON.stringify(body), { status: path in { '/auth/user/emailpass': 1, '/admin/users/me': 1 } ? 200 : 404, headers: { 'Content-Type': 'application/json' } });
    }));
    counting(vi.fn(async () => CLOSED_DOC));
    vi.mocked(useRegister).mockReturnValue({ ...context, register: { ...context.register, varianceThreshold: 500 } } as RegisterContextValue);
    const count = await mount(STORE);
    fireEvent.change(count.getByTestId('count-amount'), { target: { value: '90.00' } });
    await act(async () => { fireEvent.click(count.getByTestId('count-close')); });
    expect(run).not.toHaveBeenCalled();
    const dialog = within(await screen.findByTestId('approval-dialog'));
    fireEvent.change(dialog.getByTestId('approval-email'), { target: { value: 'mia@store.test' } });
    fireEvent.change(dialog.getByTestId('approval-password'), { target: { value: 'manager-secret' } });
    await act(async () => { fireEvent.click(dialog.getByTestId('approval-approve')); });
    expect(run).toHaveBeenCalledTimes(1);
    expect(printClosure).toHaveBeenCalledTimes(1);
    expect(vi.mocked(printClosure).mock.calls[0][0]).toEqual(CLOSURE);
    expect(vi.mocked(printClosure).mock.invocationCallOrder[0]).toBeGreaterThan(run.mock.invocationCallOrder[0]);
  });
});
