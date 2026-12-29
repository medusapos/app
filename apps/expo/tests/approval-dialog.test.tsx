// @vitest-environment jsdom
// The "Manager approval" dialog on its own (ADR 0018, #89 review): a hung approval never locks the till.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { PortalHost } from '@tallyui/primitives';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApprovalDialog, APPROVE_OFFLINE } from '../components/register-close';
import { APPROVAL_TIMEOUT_MS } from '../lib/approval';

vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));

const baseUrl = 'https://approval.test';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const me = { user: { id: 'user_mgr', first_name: 'Mia', last_name: 'Manager' } };

/** Medusa's sign-in answered by `signIn` (which ignores the request's signal, as the worst network does). */
function stubMedusa(signIn: () => Promise<Response>) {
  const fetch = vi.fn(async (url: string | URL | Request, _init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    if (path === '/auth/user/emailpass') return signIn();
    if (path === '/admin/users/me') return json(me);
    return json({}, 404);
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}
const never = () => new Promise<Response>(() => {});

let onResult: ReturnType<typeof vi.fn<(result: unknown) => void>>;
let stored: Map<string, string>;
beforeEach(() => {
  onResult = vi.fn();
  stored = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => { stored.set(key, value); },
    removeItem: (key: string) => { stored.delete(key); },
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

const field = (name: 'email' | 'password') => screen.getByTestId<HTMLInputElement>(`approval-${name}`);
const enter = (name: 'email' | 'password') => act(async () => { fireEvent.keyDown(field(name), { key: 'Enter' }); });
/** Lets react-native-web's own `setTimeout 0` blur after Enter run, if it is armed. */
const timers = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));
const mount = (online = true) => act(async () => {
  render(<><ApprovalDialog baseUrl={baseUrl} online={online} onResult={onResult} /><PortalHost /></>);
});
async function mountAndApprove(online = true) {
  await mount(online);
  fireEvent.change(screen.getByTestId('approval-email'), { target: { value: 'mia@store.test' } });
  fireEvent.change(screen.getByTestId('approval-password'), { target: { value: 'manager-secret' } });
  await act(async () => { fireEvent.click(screen.getByTestId('approval-approve')); });
}

describe('the Manager approval dialog', () => {
  it('while a request hangs, Cancel still works: it aborts the request and resolves null at once, exactly once', async () => {
    const fetch = stubMedusa(never);
    await mountAndApprove();
    expect(screen.getByTestId('approval-approve').textContent).toBe('Checking…');
    expect(screen.getByTestId('approval-cancel').getAttribute('aria-disabled')).not.toBe('true');
    await act(async () => { fireEvent.click(screen.getByTestId('approval-cancel')); });
    expect(onResult.mock.calls).toEqual([[null]]);
    const signIn = fetch.mock.calls.find(([url]) => String(url).endsWith('/auth/user/emailpass'))!;
    expect(signIn[1]?.signal?.aborted).toBe(true);
    await act(async () => { fireEvent.click(screen.getByTestId('approval-cancel')); });
    expect(onResult).toHaveBeenCalledTimes(1);
  });

  it('Escape cancels as Cancel does, aborting the request in flight', async () => {
    const fetch = stubMedusa(never);
    await mountAndApprove();
    await act(async () => { fireEvent.keyDown(document, { key: 'Escape' }); });
    expect(onResult.mock.calls).toEqual([[null]]);
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });

  it('after APPROVAL_TIMEOUT_MS of no answer it shows the offline copy with only Cancel', async () => {
    vi.useFakeTimers();
    stubMedusa(never);
    await mountAndApprove();
    await act(async () => { await vi.advanceTimersByTimeAsync(APPROVAL_TIMEOUT_MS); });
    expect(screen.getByTestId('approval-offline').textContent).toBe(APPROVE_OFFLINE);
    expect(screen.queryByTestId('approval-approve')).toBeNull();
    expect(onResult).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByTestId('approval-cancel')); });
    expect(onResult.mock.calls).toEqual([[null]]);
  });

  it('a success that arrives after Cancel is ignored: no approval, and the approver is not kept', async () => {
    let answer!: (response: Response) => void;
    stubMedusa(() => new Promise<Response>((resolve) => { answer = resolve; }));
    await mountAndApprove();
    await act(async () => { fireEvent.click(screen.getByTestId('approval-cancel')); });
    await act(async () => { answer(json({ token: 'late-token' })); await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(onResult.mock.calls).toEqual([[null]]);
    expect([...stored.keys()]).toEqual([]);
  });

  it('keeps browsers from filling in a saved password: new-password on the password, off on the email', async () => {
    await act(async () => { render(<><ApprovalDialog baseUrl={baseUrl} online onResult={onResult} /><PortalHost /></>); });
    expect(screen.getByTestId('approval-password').getAttribute('autocomplete')).toBe('new-password');
    expect(screen.getByTestId('approval-email').getAttribute('autocomplete')).toBe('off');
  });
});

// jsdom measures nothing: these say what scrolls (inside the body) and what stays put (outside it).
describe('what scrolls in the Manager approval dialog', () => {
  const refused = Array.from({ length: 12 }, (_, index) => ({ id: `sale-${index + 1}`, reference: `R${index + 1}`, amount: '€1.00', code: 'overpaid' }));
  const mountRefused = (online = true) => act(async () => {
    render(<><ApprovalDialog baseUrl={baseUrl} online={online} refused={refused} onResult={onResult} /><PortalHost /></>);
  });
  const dialog = () => within(screen.getByTestId('approval-dialog'));
  const body = () => within(screen.getByTestId('approval-body'));

  it('the context, all twelve refused sales and both fields scroll; the title, Approve and Cancel do not', async () => {
    await mountRefused();
    for (const id of ['approval-context', 'approval-refused-sale-sale-1', 'approval-refused-sale-sale-12', 'approval-email', 'approval-password']) {
      expect(body().getByTestId(id)).toBeTruthy();
    }
    expect(body().getByText('Email')).toBeTruthy();
    expect(body().getByText('Password')).toBeTruthy();
    expect(dialog().getByText('Manager approval')).toBeTruthy();
    expect(body().queryByText('Manager approval')).toBeNull();
    for (const id of ['approval-approve', 'approval-cancel']) {
      expect(dialog().getByTestId(id)).toBeTruthy();
      expect(body().queryByTestId(id)).toBeNull();
    }
  });

  it('a refusal shows its error under the body, above Approve and Cancel', async () => {
    stubMedusa(async () => json({ message: 'Invalid email or password' }, 401));
    await mountRefused();
    fireEvent.change(field('email'), { target: { value: 'mia@store.test' } });
    fireEvent.change(field('password'), { target: { value: 'wrong' } });
    await act(async () => { fireEvent.click(screen.getByTestId('approval-approve')); });
    expect(body().queryByTestId('approval-error')).toBeNull();
    expect(dialog().getAllByTestId(/^approval-(body|error|approve|cancel)$/).map((element) => element.getAttribute('data-testid')))
      .toEqual(['approval-body', 'approval-error', 'approval-approve', 'approval-cancel']);
  });

  it('offline, the sales and the offline text scroll and Cancel does not', async () => {
    await mountRefused(false);
    expect(body().getByTestId('approval-refused-sale-sale-12')).toBeTruthy();
    expect(body().getByTestId('approval-offline').textContent).toBe(APPROVE_OFFLINE);
    expect(dialog().getByTestId('approval-cancel')).toBeTruthy();
    expect(body().queryByTestId('approval-cancel')).toBeNull();
    expect(screen.queryByTestId('approval-approve')).toBeNull();
  });
});

describe('where the cursor goes in the Manager approval dialog', () => {
  const REFUSED = "That email and password didn't work.";
  const refusal = () => json({ message: 'Invalid email or password' }, 401);
  /** A sign-in whose answer the test gives with `answer`. */
  function heldSignIn() {
    let answer!: (response: Response) => void;
    const fetch = stubMedusa(() => new Promise<Response>((resolve) => { answer = resolve; }));
    return { fetch, answer: async (response: Response) => { await act(async () => { answer(response); }); await timers(); } };
  }

  it.each(['mia@store.test', ''])('Enter in Email (%j) moves to Password and sends nothing', async (email) => {
    const fetch = stubMedusa(never);
    await mount();
    // A password is there too, so an Enter that sent would send.
    fireEvent.change(field('password'), { target: { value: 'manager-secret' } });
    if (email) fireEvent.change(field('email'), { target: { value: email } });
    act(() => field('email').focus());
    await enter('email');
    expect(document.activeElement).toBe(field('password'));
    await timers();
    expect(document.activeElement).toBe(field('password'));
    expect(fetch).not.toHaveBeenCalled();
    expect(field('email').getAttribute('enterkeyhint')).toBe('next');
    expect(field('password').getAttribute('enterkeyhint')).toBe('go');
  });

  it('a refused sign-in sent with Enter leaves the cursor in the emptied Password', async () => {
    const fetch = stubMedusa(async () => refusal());
    await mount();
    fireEvent.change(field('email'), { target: { value: 'mia@store.test' } });
    fireEvent.change(field('password'), { target: { value: 'wrong' } });
    act(() => field('password').focus());
    await enter('password');
    await timers();
    expect(screen.getByTestId('approval-error').textContent).toBe(REFUSED);
    expect(field('password').value).toBe('');
    expect(document.activeElement).toBe(field('password'));
    // Enter in the emptied field sends nothing and keeps the cursor.
    await enter('password');
    await timers();
    expect(fetch).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(field('password'));
  });

  it('a refused sign-in sent with Approve puts the cursor in the emptied Password', async () => {
    const { answer } = heldSignIn();
    await mountAndApprove();
    act(() => screen.getByTestId('approval-cancel').focus());
    await answer(refusal());
    expect(screen.getByTestId('approval-error').textContent).toBe(REFUSED);
    expect(field('password').value).toBe('');
    expect(document.activeElement).toBe(field('password'));
  });

  it('a refusal leaves the cursor in Email while the address is being corrected', async () => {
    const { answer } = heldSignIn();
    await mountAndApprove();
    act(() => field('email').focus());
    await answer(refusal());
    expect(screen.getByTestId('approval-error').textContent).toBe(REFUSED);
    expect(document.activeElement).toBe(field('email'));
  });

  it('a refusal after Cancel moves no cursor', async () => {
    const { answer } = heldSignIn();
    await mountAndApprove();
    // This caller keeps the dialog mounted, so a cursor moved by the late refusal would show.
    act(() => screen.getByTestId('approval-cancel').focus());
    const focus = vi.spyOn(field('password'), 'focus');
    await act(async () => { fireEvent.click(screen.getByTestId('approval-cancel')); });
    await answer(refusal());
    expect(onResult.mock.calls).toEqual([[null]]);
    expect(focus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByTestId('approval-cancel'));
  });

  it('the offline answer shows the offline text, with no field to focus', async () => {
    stubMedusa(async () => { throw new TypeError('Failed to fetch'); });
    await mountAndApprove();
    await timers();
    expect(screen.getByTestId('approval-offline').textContent).toBe(APPROVE_OFFLINE);
    expect(screen.queryByTestId('approval-password')).toBeNull();
    expect(screen.queryByTestId('approval-error')).toBeNull();
    expect(onResult).not.toHaveBeenCalled();
  });
});
