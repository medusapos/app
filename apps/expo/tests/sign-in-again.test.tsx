// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { COMMANDS_PATH } from '@tallyui/core';
import { createOrderBuilder, finalizeOrder, type PosOrder } from '@tallyui/pos';
import { OutboxProvider, useOutboxContext } from '../lib/outbox-context';
import { saveSession, type Session } from '../lib/session';
import { SessionProvider } from '../lib/session-context';
import { SignInAgain } from '../components/sign-in-again';

vi.mock('expo-linking', () => ({ openURL: vi.fn() }));

let outbox: ReturnType<typeof useOutboxContext>;
let session: Session;
let sequence = 0;
let header: Parameters<typeof SignInAgain>[0]['header'];
const fetchStub = vi.fn<typeof fetch>();
const newToken = 'signed-in-again';
function Harness() {
  outbox = useOutboxContext();
  return <button onClick={() => { void outbox.record(sale()); }}>Sell another</button>;
}
function sale(): PosOrder {
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
  builder.addLine({ productId: 'shirt', variantId: 'blue', name: 'Blue shirt', unitPrice: { amount: 1200, currency: 'EUR' } });
  builder.addPayment({ method: 'cash', amountMinor: 1200 });
  return finalizeOrder(builder.getSnapshot(), { registerId: 'register-1' });
}
const sends = () => fetchStub.mock.calls.filter(([url]) => String(url).endsWith(COMMANDS_PATH));
async function mount(signedIn = true) {
  if (signedIn) saveSession(localStorage, session);
  render(<SessionProvider><OutboxProvider><SignInAgain header={header} /><Harness /></OutboxProvider></SessionProvider>);
  if (signedIn) await waitFor(() => expect(outbox.orders).not.toBeNull());
}
async function pause() {
  await mount();
  await act(async () => { await outbox.record(sale()); });
  await waitFor(() => expect(outbox.state.authRequired).toBe(true), { timeout: 5000 });
  expect(sends()).toHaveLength(3);
  expect(outbox.state.nextAttemptAt).toBeUndefined();
}
beforeEach(() => {
  header = undefined;
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  session = { baseUrl: `https://sign-in-again-${++sequence}.test`, email: 'cashier@test.com',
    token: `header.${btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 }))}.signature` };
  fetchStub.mockReset();
  fetchStub.mockImplementation(async (url, init) => {
    if (String(url).endsWith(COMMANDS_PATH)) {
      if (new Headers(init?.headers).get('Authorization') !== `Bearer ${newToken}`) return new Response(null, { status: 401 });
      const { commands } = JSON.parse(init!.body as string) as { commands: { id: string }[] };
      return new Response(JSON.stringify({ results: commands.map(({ id }) => ({ id, status: 'applied',
        serverRefs: { orderId: `server-${id}`, displayId: '42', totalMinor: 1200 } })) }));
    }
    if (String(url).endsWith('/auth/user/emailpass')) {
      const { password } = JSON.parse(init!.body as string);
      return password === 'correct' ? new Response(JSON.stringify({ token: newToken })) : new Response(null, { status: 401 });
    }
    if (String(url).endsWith('/admin/users/me')) return new Response(JSON.stringify({ user: {} }));
    throw new Error(`Unexpected request: ${url}`);
  });
  vi.stubGlobal('fetch', fetchStub);
});
afterEach(async () => {
  const db = outbox.orders?.database;
  cleanup();
  if (db) await waitFor(() => expect(db.closed).toBe(true));
  vi.unstubAllGlobals();
});

describe('Sign in again with the real session and outbox', () => {
  it('floats at the safe-area top in both states when the receipt hides the header', async () => {
    await pause();
    const banner = screen.getByText('1 sale saved, waiting to send ·').parentElement!.parentElement!;
    expect(getComputedStyle(banner).position).toBe('absolute');
    expect(getComputedStyle(banner).top).toBe('0px');
    expect(banner.getAttribute('data-print')).toBe('hide');
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(screen.getByLabelText('Password')).toBeTruthy();
    expect(getComputedStyle(banner).position).toBe('absolute');
  }, 10000);

  it('leaves the header alone when sign-in is not required', async () => {
    header = { setOptions: vi.fn() };
    await mount();
    expect(header.setOptions).not.toHaveBeenCalled();
  });

  it('changes only the header title while collapsed and restores it for the form and after sending', async () => {
    const setOptions = vi.fn<NonNullable<typeof header>['setOptions']>();
    header = { setOptions };
    await pause();
    expect(screen.queryByText('1 sale saved, waiting to send ·')).toBeNull();
    const title = () => setOptions.mock.lastCall![0].headerTitle?.() ?? 'Products';
    const slot = render(<header>{title()}</header>);
    const strip = screen.getByText('1 sale saved, waiting to send ·').parentElement!;
    expect(getComputedStyle(strip).position).not.toBe('absolute');
    expect(strip.getAttribute('data-print')).toBe('hide');
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    slot.rerender(<header>{title()}</header>);
    expect(screen.getByText('Products')).toBeTruthy();
    expect(getComputedStyle(screen.getByLabelText('Password').parentElement!).position).toBe('absolute');
    fireEvent.click(screen.getByRole('button', { name: 'Later' }));
    slot.rerender(<header>{title()}</header>);
    expect(screen.queryByText('Products')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    slot.rerender(<header>{title()}</header>);
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'correct' } });
    fireEvent.keyDown(screen.getByLabelText('Password'), { key: 'Enter' });
    await waitFor(() => expect(outbox.state.authRequired).not.toBe(true));
    expect(setOptions.mock.lastCall![0].headerTitle).toBeUndefined();
    expect(screen.queryByLabelText('Password')).toBeNull();
    expect(setOptions.mock.calls.every(([options]) => Object.keys(options).join() === 'headerTitle')).toBe(true);
  }, 10000);

  it('collapses with Later without signing in or sending anything', async () => {
    await pause();
    const flush = vi.spyOn(outbox, 'flush');
    const requests = fetchStub.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'correct' } });
    fireEvent.click(screen.getByRole('button', { name: 'Later' }));
    expect(screen.queryByLabelText('Password')).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Sign in again' })).toBeNull();
    expect(screen.getByText('1 sale saved, waiting to send ·')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy();
    expect(fetchStub).toHaveBeenCalledTimes(requests);
    expect(flush).not.toHaveBeenCalled();
    expect(sends()).toHaveLength(3);
    expect(outbox.state.authRequired).toBe(true);
  }, 10000);

  it('prompts after three 401s, allows selling, then flushes with the new token', async () => {
    await pause();
    const collection = outbox.orders;
    const strip = screen.getByText('1 sale saved, waiting to send ·');
    expect(strip.parentElement?.parentElement?.getAttribute('data-print')).toBe('hide');
    expect(screen.queryByLabelText('Password')).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Sign in again' })).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Sell another' }));
    await waitFor(() => expect(outbox.state).toMatchObject({ pending: 2, sending: false, authRequired: true }));
    expect(screen.getByText('2 sales saved, waiting to send ·')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(screen.getByRole('heading', { name: 'Sign in again' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sign in' }).getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByLabelText('Password').getAttribute('type')).toBe('password');
    expect(document.activeElement).toBe(screen.getByLabelText('Password'));
    expect(screen.getByText(`Your sign-in has expired, so 2 sales are waiting to be sent. Enter the password for ${session.email} to send them.`)).toBeTruthy();
    let respond!: (response: Response) => void;
    fetchStub.mockImplementationOnce(() => new Promise((resolve) => { respond = resolve; }));
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'correct' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    const busyButton = screen.getByRole('button', { name: 'Signing in…' });
    expect(busyButton.getAttribute('aria-disabled')).toBe('true');
    expect(busyButton.getAttribute('aria-busy')).toBe('true');
    await act(async () => { respond(new Response(JSON.stringify({ token: newToken }))); });
    await waitFor(() => expect(outbox.recent.map((order) => order.syncStatus)).toEqual(['applied', 'applied']));
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
    expect(outbox.orders).toBe(collection);
    expect(screen.queryByRole('heading', { name: 'Sign in again' })).toBeNull();
    const login = fetchStub.mock.calls.find(([url]) => String(url).endsWith('/auth/user/emailpass'))!;
    expect(login[0]).toBe(`${session.baseUrl}/auth/user/emailpass`);
    expect(JSON.parse(login[1]!.body as string)).toEqual({ email: session.email, password: 'correct' });
    expect(sends().at(-1)?.[1]?.headers).toMatchObject({ Authorization: `Bearer ${newToken}` });
    expect(JSON.parse(localStorage.getItem('medusapos.session')!).token).toBe(newToken);
  }, 10000);

  it('shows a wrong-password error, clears the password and stays paused without flushing', async () => {
    await pause();
    const flush = vi.spyOn(outbox, 'flush');
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'wrong' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Incorrect email or password.'));
    expect((screen.getByLabelText('Password') as HTMLInputElement).value).toBe('');
    expect(screen.getByRole('button', { name: 'Sign in' }).getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByRole('heading', { name: 'Sign in again' })).toBeTruthy();
    expect(flush).not.toHaveBeenCalled();
    expect(sends()).toHaveLength(3);
    expect(outbox.state.authRequired).toBe(true);
    expect(outbox.recent[0].syncStatus).toBe('pending');
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'correct' } });
    expect(screen.queryByRole('alert')).toBeNull();
    fetchStub.mockResolvedValueOnce(new Response(null, { status: 500 }));
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect((await screen.findByRole('alert')).textContent).toBe('The store could not sign you in. Please try again.');
  }, 10000);

  it.each([
    ['a server error', async () => new Response(null, { status: 500 }), 'The store could not sign you in. Please try again.'],
    ['a failed connection', async () => { throw new TypeError('Failed to fetch'); }, 'Could not reach the store. Check its address and your connection.'],
  ])('keeps the password after %s, and a second press sends it again', async (_name, answer, message) => {
    await pause();
    const logins = () => fetchStub.mock.calls.filter(([url]) => String(url).endsWith('/auth/user/emailpass'));
    const field = () => screen.getByLabelText('Password') as HTMLInputElement;
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    fireEvent.change(field(), { target: { value: 'correct' } });
    fetchStub.mockImplementationOnce(answer);
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect((await screen.findByRole('alert')).textContent).toBe(message);
    expect([field().value, field().type]).toEqual(['correct', 'password']);
    // The new token is refused too, so the strip opens again after the sign-in succeeded.
    const accept = fetchStub.getMockImplementation()!;
    fetchStub.mockImplementation(async (url, init) => String(url).endsWith(COMMANDS_PATH) ? new Response(null, { status: 401 }) : accept(url, init));
    // React Native Web hands a button its new `disabled` in an effect after the paint: a press before that is dropped.
    const again = screen.getByRole('button', { name: 'Sign in' });
    await waitFor(() => { fireEvent.click(again); expect(again.getAttribute('aria-busy')).toBe('true'); });
    await waitFor(() => expect(JSON.parse(localStorage.getItem('medusapos.session')!).token).toBe(newToken), { timeout: 5000 });
    expect(logins().map(([, init]) => JSON.parse(init!.body as string).password)).toEqual(['correct', 'correct']);
    await waitFor(() => { expect(sends().length).toBeGreaterThan(3); expect(field().value).toBe(''); }, { timeout: 5000 });
  }, 15000);

  it.each([
    ['moves the cursor back into Password after a wrong password', async () => new Response(null, { status: 401 }), 'Incorrect email or password.', true],
    ['leaves the cursor alone after a failed connection', async () => { throw new TypeError('Failed to fetch'); },
      'Could not reach the store. Check its address and your connection.', false],
  ])('%s', async (_name, answer, message, moves) => {
    await pause();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    const password = screen.getByLabelText<HTMLInputElement>('Password');
    fireEvent.change(password, { target: { value: 'wrong' } });
    fetchStub.mockImplementationOnce(answer);
    const submit = screen.getByRole('button', { name: 'Sign in' });
    act(() => submit.focus());
    expect(document.activeElement).toBe(submit);
    fireEvent.click(submit);
    expect((await screen.findByRole('alert')).textContent).toBe(message);
    expect(document.activeElement === password).toBe(moves);
    if (!moves) return;
    fireEvent.change(document.activeElement!, { target: { value: 'correct' } });
    expect(password.value).toBe('correct');
  }, 10000);

  it('links a failed connection to the help page until the password is edited, and a wrong password to none', async () => {
    await pause();
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    const password = screen.getByLabelText<HTMLInputElement>('Password');
    fireEvent.change(password, { target: { value: 'correct' } });
    fetchStub.mockImplementationOnce(async () => { throw new TypeError('Failed to fetch'); });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    const link = await screen.findByRole('link', { name: 'Learn more' });
    expect(screen.getByRole('alert').contains(link)).toBe(false);
    fireEvent.click(link);
    await waitFor(() => expect(open.mock.calls).toEqual([
      ['https://medusapos.com/docs/troubleshooting#setup-problems', '_blank', 'noopener,noreferrer']]));
    open.mockRestore();
    expect(password.value).toBe('correct');
    fireEvent.change(password, { target: { value: 'wrong' } });
    expect([screen.queryByTestId('login-error-help'), screen.queryByRole('alert')]).toEqual([null, null]);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign in' }).getAttribute('aria-disabled')).not.toBe('true'));
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Incorrect email or password.');
    expect(screen.queryByTestId('login-error-help')).toBeNull();
  }, 10000);

  it('submits with Enter, but not with an empty password or while signing in', async () => {
    await pause();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    const password = screen.getByLabelText('Password');
    const logins = () => fetchStub.mock.calls.filter(([url]) => String(url).endsWith('/auth/user/emailpass'));
    fireEvent.keyDown(password, { key: 'Enter' });
    expect(logins()).toHaveLength(0);
    let respond!: (response: Response) => void;
    fetchStub.mockImplementationOnce(() => new Promise((resolve) => { respond = resolve; }));
    fireEvent.change(password, { target: { value: 'correct' } });
    fireEvent.keyDown(password, { key: 'Enter' });
    await waitFor(() => expect(logins()).toHaveLength(1));
    fireEvent.change(password, { target: { value: 'correct' } });
    fireEvent.keyDown(password, { key: 'Enter' });
    expect(logins()).toHaveLength(1);
    await act(async () => { respond(new Response(JSON.stringify({ token: newToken }))); });
    await waitFor(() => expect(outbox.recent[0].syncStatus).toBe('applied'));
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
  }, 10000);

  it('does not show while authRequired is false, including a pending 401 retry', async () => {
    await mount();
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
    await act(async () => { await outbox.record(sale()); });
    await waitFor(() => expect(outbox.state.lastRetryReason).toBe('unauthorized'));
    expect(outbox.state.authRequired).not.toBe(true);
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
  });

  it('does not show without a session and flush is a no-op', async () => {
    await mount(false);
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
    await act(async () => { await outbox.flush(); });
    expect(fetchStub).not.toHaveBeenCalled();
  });
});
