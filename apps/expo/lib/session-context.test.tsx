// @vitest-environment jsdom
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { useAreaState } from './area-state';
import { Text } from 'react-native';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POS_CONNECTOR_ID } from './pos-connector';
import { clearProductCache } from './product-cache';
import { login, NO_POS_ACCESS_MESSAGE, REFRESH_WINDOW_MS, saveSession, SESSION_EXPIRED_MESSAGE, type Session } from './session';
import { SessionProvider, useSession } from './session-context';

vi.mock('./product-cache', () => ({ clearProductCache: vi.fn().mockResolvedValue(undefined) }));

const now = 1_800_000_000_000;
const token = (expires: number) => `header.${btoa(JSON.stringify({ exp: expires / 1000 }))}.signature`;
const stored: Session = { baseUrl: 'https://store.test', email: 'admin@store.test', token: token(now + 24 * 60 * 60 * 1000) };
let context: ReturnType<typeof useSession>;
let fetchImpl: ReturnType<typeof vi.fn<typeof fetch>>;
let storage: { getItem: ReturnType<typeof vi.fn<Storage['getItem']>>; setItem: ReturnType<typeof vi.fn<Storage['setItem']>>; removeItem: ReturnType<typeof vi.fn<Storage['removeItem']>> };

function Probe() {
  context = useSession();
  return <Text>{context.session?.email ?? 'signed out'}</Text>;
}
async function mount(session: Session | null = stored) {
  if (session) saveSession(storage, session);
  await act(async () => { render(<SessionProvider><Probe /></SessionProvider>); });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  const data = new Map<string, string>();
  storage = {
    getItem: vi.fn((key) => data.get(key) ?? null),
    setItem: vi.fn((key, value) => { data.set(key, value); }),
    removeItem: vi.fn((key) => { data.delete(key); }),
  };
  fetchImpl = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', fetchImpl);
  vi.stubGlobal('localStorage', storage);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('SessionProvider', () => {
  it.each(['signOut', 'reportUnauthorized'] as const)('keeps area choices through refresh and clears them on %s', async end => {
    fetchImpl.mockResolvedValue(new Response(JSON.stringify({ token: stored.token })));
    await mount({ ...stored, token: token(now + REFRESH_WINDOW_MS + 60_000) });
    const area = () => renderHook(() => useAreaState(context.session, 'orders.search', ''));
    const first = area();
    act(() => first.result.current[1]('Smith'));
    first.unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000); });
    expect(context.session).toEqual(stored);
    const back = area();
    expect(back.result.current[0]).toBe('Smith');
    back.unmount();
    act(() => context[end]());
    expect(context.session).toBeNull();
    expect(renderHook(() => useAreaState(stored, 'orders.search', '')).result.current[0]).toBe('');
  });
  it('records expiry and the ended identity on a 401, clears both on sign-in, and keeps only the address on manual sign-out', async () => {
    await mount();
    act(() => context.reportUnauthorized());
    expect(context.session).toBeNull();
    expect(context.signOutNotice).toBe(SESSION_EXPIRED_MESSAGE);
    expect(context.signedOutAs).toEqual({ baseUrl: stored.baseUrl, email: stored.email });
    fetchImpl.mockImplementation(async () => new Response(JSON.stringify({ token: stored.token })));
    await act(async () => { await context.signIn(stored.baseUrl, stored.email, 'secret'); });
    expect(context.session?.token).toBe(stored.token);
    expect(context.signOutNotice).toBeNull();
    expect(context.signedOutAs).toBeNull();
    act(() => context.signOut());
    expect(context.session).toBeNull();
    expect(context.signOutNotice).toBeNull();
    expect(context.signedOutAs).toEqual({ baseUrl: stored.baseUrl, email: '' });
  });
  it('S5: a manual sign-out without a session clears the notice and email and keeps a known address', async () => {
    await mount();
    act(() => context.reportUnauthorized());
    act(() => context.signOut());
    expect(context.signOutNotice).toBeNull();
    expect(context.signedOutAs).toEqual({ baseUrl: stored.baseUrl, email: '' });
  });
  it('a manual sign-out without a session or a known address leaves nothing to prefill', async () => {
    await mount(null);
    act(() => context.signOut());
    expect(context.signOutNotice).toBeNull();
    expect(context.signedOutAs).toBeNull();
  });
  it('reportNoPosAccess signs out and sets signOutNotice', async () => {
    await mount();
    act(() => context.reportNoPosAccess());
    expect(context.session).toBeNull();
    expect(storage.getItem('medusapos.session')).toBeNull();
    expect(context.signOutNotice).toBe(NO_POS_ACCESS_MESSAGE);
    expect(clearProductCache).toHaveBeenCalledExactlyOnceWith(POS_CONNECTOR_ID, stored.baseUrl);
  });
  it('defers reportNoPosAccess during a saving sale hold', async () => {
    await mount();
    act(() => context.setSaleHold('saving'));
    act(() => context.reportNoPosAccess());
    expect(context.session).toEqual(stored);
    expect(context.signOutDeferred).toBe(true);
    expect(context.signOutNotice).toBe(NO_POS_ACCESS_MESSAGE);
    expect(storage.removeItem).not.toHaveBeenCalled();
    act(() => context.setSaleHold(null));
    expect(context.session).toBeNull();
    expect(context.signOutDeferred).toBe(false);
    expect(context.signOutNotice).toBe(NO_POS_ACCESS_MESSAGE);
  });
  it('defers reportUnauthorized until a switching sale hold clears', async () => {
    await mount();
    act(() => context.setSaleHold('switching'));
    act(() => context.reportUnauthorized());
    expect(context.session).toEqual(stored);
    expect(context.signOutDeferred).toBe(true);
    expect(storage.removeItem).not.toHaveBeenCalled();
    act(() => context.setSaleHold(null));
    expect(context.session).toBeNull();
    expect(context.signOutDeferred).toBe(false);
    expect(storage.removeItem).toHaveBeenCalledExactlyOnceWith('medusapos.session');
  });
  it('clears signOutNotice after a later successful signIn', async () => {
    await mount();
    act(() => context.reportNoPosAccess());
    expect(context.signOutNotice).toBe(NO_POS_ACCESS_MESSAGE);
    fetchImpl.mockImplementation(async () => new Response(JSON.stringify({ token: stored.token })));
    await act(async () => { await context.signIn(stored.baseUrl, stored.email, 'secret'); });
    expect(context.session?.token).toBe(stored.token);
    expect(context.signOutNotice).toBeNull();
  });
  it('restores a stored session without refreshing a far-expiry token', async () => {
    await mount();
    expect(screen.getByText(stored.email)).toBeTruthy();
    expect(context.session).toEqual(stored);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it('does not record a sign-in when restoring a stored session', async () => {
    await mount();
    expect(context.session).toEqual(stored);
    expect(storage.getItem('medusapos.cashier-signins.' + stored.baseUrl)).toBeNull();
  });
  it.each([
    ['a named', { first_name: 'Ann', last_name: 'Archer' }, { [stored.email]: 'Ann Archer' }],
    ['an unnamed', {}, null],
  ] as const)('records a cashier name only when available: %s user signs in', async (_label, user, expected) => {
    fetchImpl.mockImplementation(async (url) => new Response(JSON.stringify(String(url).endsWith('/admin/users/me')
      ? { user } : String(url).endsWith('/auth/user/emailpass') ? { token: stored.token } : {})));
    await mount(null);
    await act(async () => { await context.signIn(stored.baseUrl, stored.email, 'secret'); });
    expect(context.session?.email).toBe(stored.email);
    expect(storage.getItem('medusapos.cashiers.' + stored.baseUrl)).toBe(expected ? JSON.stringify(expected) : null);
    expect(JSON.parse(storage.getItem('medusapos.cashier-signins.' + stored.baseUrl) ?? 'null'))
      .toEqual([{ email: stored.email, at: new Date(now).toISOString() }]);
  });
  it('refreshes a near-expiry token on mount and saves the replacement', async () => {
    const near = { ...stored, token: token(now + 1000) };
    fetchImpl.mockResolvedValue(new Response(JSON.stringify({ token: stored.token })));
    await mount(near);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(fetchImpl).toHaveBeenCalledWith(`${stored.baseUrl}/auth/token/refresh`, {
      method: 'POST', headers: { Authorization: `Bearer ${near.token}` },
    });
    expect(context.session).toEqual(stored);
    expect(storage.getItem('medusapos.session')).toBe(JSON.stringify(stored));
    expect(storage.getItem('medusapos.cashier-signins.' + stored.baseUrl)).toBeNull();
  });
  it('signs out and clears storage and cache on a refresh 401', async () => {
    fetchImpl.mockResolvedValue(new Response('{}', { status: 401 }));
    await mount({ ...stored, token: token(now + 1000) });
    expect(screen.getByText('signed out')).toBeTruthy();
    expect(context.session).toBeNull();
    expect(storage.removeItem).toHaveBeenCalledWith('medusapos.session');
    expect(storage.getItem('medusapos.session')).toBeNull();
    expect(clearProductCache).toHaveBeenCalledWith(POS_CONNECTOR_ID, stored.baseUrl);
    expect(context.signOutNotice).toBe(SESSION_EXPIRED_MESSAGE);
    expect(context.signedOutAs).toEqual({ baseUrl: stored.baseUrl, email: stored.email });
  });
  it.each(['network', 'server'])('preserves the session and shows no Session expired notice on a refresh %s failure', async (failure) => {
    if (failure === 'network') fetchImpl.mockRejectedValue(new TypeError('offline'));
    else fetchImpl.mockResolvedValue(new Response('{}', { status: 500 }));
    const near = { ...stored, token: token(now + 1000) };
    await mount(near);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(screen.getByText(stored.email)).toBeTruthy();
    expect(context.session).toEqual(near);
    expect(storage.getItem('medusapos.session')).toBe(JSON.stringify(near));
    expect(storage.removeItem).not.toHaveBeenCalled();
    expect(clearProductCache).not.toHaveBeenCalled();
    expect(context.signOutNotice).toBeNull();
    expect(context.signedOutAs).toBeNull();
    expect(screen.queryByText(SESSION_EXPIRED_MESSAGE)).toBeNull();
  });
  it('refreshes at the next five-minute check when a token enters the window', async () => {
    fetchImpl.mockResolvedValue(new Response(JSON.stringify({ token: stored.token })));
    await mount({ ...stored, token: token(now + REFRESH_WINDOW_MS + 60_000) });
    expect(fetchImpl).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000 - 1); });
    expect(fetchImpl).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(context.session).toEqual(stored);
  });
  it.each([
    [undefined, { orderCreate: 2 }, { orderCreate: 2 }],
    [{ orderCreate: 1 }, { orderCreate: 2 }, { orderCreate: 1 }],
    [{ orderCreate: 2 }, undefined, { orderCreate: 2 }],
  ])('merges a fresh read %j over the stored %j into %j, and saves it', async (fresh, kept, merged) => {
    await mount(kept ? { ...stored, capabilities: kept } : stored);
    const before = context.session;
    act(() => context.mergeCapabilities(fresh));
    expect(context.session).toEqual({ ...stored, capabilities: merged });
    expect(JSON.parse(storage.getItem('medusapos.session')!).capabilities).toEqual(merged);
    // An unchanged value keeps the session object, so nothing keyed on it re-runs.
    if (kept?.orderCreate === merged.orderCreate) expect(context.session).toBe(before);
  });
  it.each([
    { orderCreate: 3, register: 1 },
    { orderCreate: 3, taxRounding: { granularity: 'per_order', mode: 'half_away_from_zero' } },
  ] as const)('merges newly advertised capabilities %j and preserves identity on the same value', async (fresh) => {
    await mount({ ...stored, capabilities: { orderCreate: 3 } });
    const before = context.session;
    act(() => context.mergeCapabilities(fresh));
    expect(context.session).not.toBe(before);
    expect(context.session?.capabilities).toEqual(fresh);
    expect(JSON.parse(storage.getItem('medusapos.session')!).capabilities).toEqual(fresh);
    const updated = context.session;
    act(() => context.mergeCapabilities({ ...fresh }));
    expect(context.session).toBe(updated);
  });
  it.each([
    ['added', { orderCreate: 3, register: 3 }, { orderCreate: 3, register: 3, registerApproval: { thresholdMinor: 500 } }],
    ['changed', { orderCreate: 3, register: 3, registerApproval: { thresholdMinor: 500 } },
      { orderCreate: 3, register: 3, registerApproval: { thresholdMinor: 1000 } }],
    ['removed', { orderCreate: 3, register: 3, registerApproval: { thresholdMinor: 500 } }, { orderCreate: 3, register: 3 }],
  ] as const)('a fresh registerApproval updates the session (%s)', async (_how, kept, fresh) => {
    await mount({ ...stored, capabilities: kept });
    const before = context.session;
    act(() => context.mergeCapabilities(fresh));
    expect(context.session).not.toBe(before);
    expect(context.session?.capabilities).toEqual(fresh);
    expect(JSON.parse(storage.getItem('medusapos.session')!).capabilities).toEqual(fresh);
    const updated = context.session;
    act(() => context.mergeCapabilities(structuredClone(fresh)));
    expect(context.session).toBe(updated);
  });
  it('a coupons flag turned off mid-session updates the session', async () => {
    await mount({ ...stored, capabilities: { orderCreate: 6, register: 3, coupons: true } });
    for (const fresh of [{ orderCreate: 6, register: 3, coupons: false }, { orderCreate: 6, register: 3 }]) {
      const before = context.session;
      act(() => context.mergeCapabilities(fresh));
      expect(context.session).not.toBe(before);
      expect(context.session?.capabilities).toEqual(fresh);
      expect(JSON.parse(storage.getItem('medusapos.session')!).capabilities).toEqual(fresh);
    }
  });
  it.each([
    ['lineTax', { orderCreate: 6, lineTax: { none: true, classes: false } }, { orderCreate: 6, lineTax: { none: true, classes: true } }],
    ['multiplePayments', { orderCreate: 6, multiplePayments: true }, { orderCreate: 6, multiplePayments: false }],
    ['orderRefund', { orderCreate: 6, orderRefund: 1 }, { orderCreate: 6 }],
  ] as const)('a changed %s updates the session', async (_field, kept, fresh) => {
    await mount({ ...stored, capabilities: kept });
    const before = context.session;
    act(() => context.mergeCapabilities(fresh));
    expect(context.session).not.toBe(before);
    expect(context.session?.capabilities).toEqual(fresh);
    expect(JSON.parse(storage.getItem('medusapos.session')!).capabilities).toEqual(fresh);
  });
  const pluginRead = { orderCreate: 3, register: 3, coupons: true, pluginContract: 5 };
  const customerDisplay = { iceServers: [], snapshot: true };
  it("U-D1: a launch's first equal display read keeps the restored session", async () => {
    await mount({ ...stored, capabilities: { ...pluginRead, customerDisplay: { iceServers: [], snapshot: true } } });
    const before = context.session;
    storage.setItem.mockClear();
    act(() => context.mergeCapabilities({ ...pluginRead, customerDisplay }));
    expect(context.session).toBe(before);
    expect(storage.setItem).not.toHaveBeenCalled();
  });
  it('U-D2: a fresh read adding customerDisplay updates the stored session', async () => {
    await mount({ ...stored, capabilities: pluginRead });
    const before = context.session;
    const read = { ...pluginRead, customerDisplay };
    act(() => context.mergeCapabilities(read));
    expect(context.session).not.toBe(before);
    expect(context.session?.capabilities).toEqual(read);
    expect(JSON.parse(storage.getItem('medusapos.session')!).capabilities).toEqual(read);
  });
  it('U-D3: sign-in stores customerDisplay and inconclusive or equal reads keep the session', async () => {
    const info = '{"contracts":{"order.create":[3]},"customerDisplay":{"v":1,"iceServers":[],"snapshot":1}}';
    fetchImpl.mockImplementation(async (url) => new Response(String(url).endsWith('/tally/v1/info') ? info
      : String(url).endsWith('/auth/user/emailpass') ? JSON.stringify({ token: stored.token }) : '{}'));
    // Not vacuous: the parsed read carries customerDisplay.
    const display = (await login(stored.baseUrl, stored.email, 'secret')).capabilities?.customerDisplay;
    expect(display).toBeDefined();
    await mount(null);
    await act(async () => { await context.signIn(stored.baseUrl, stored.email, 'secret'); });
    expect(context.session?.capabilities).toEqual({ orderCreate: 3, customerDisplay });
    expect(JSON.parse(storage.getItem('medusapos.session')!).capabilities).toEqual({ orderCreate: 3, customerDisplay });
    const before = context.session;
    storage.setItem.mockClear();
    act(() => context.mergeCapabilities(undefined));
    expect(context.session).toBe(before);
    act(() => context.mergeCapabilities({ orderCreate: 3, customerDisplay: display }));
    expect(context.session).toBe(before);
    expect(storage.setItem).not.toHaveBeenCalled();
  });
  it('U-D4: a fresh read without customerDisplay removes the advertisement', async () => {
    await mount({ ...stored, capabilities: { ...pluginRead, customerDisplay } });
    const before = context.session;
    expect(before?.capabilities?.customerDisplay).toEqual(customerDisplay);
    act(() => context.mergeCapabilities(pluginRead));
    expect(context.session).not.toBe(before);
    expect(context.session?.capabilities).toStrictEqual(pluginRead);
    expect(JSON.parse(storage.getItem('medusapos.session')!).capabilities).toEqual(pluginRead);
  });
  it('a fresh read in a different key order keeps the session', async () => {
    await mount({ ...stored, capabilities: { orderCreate: 6, coupons: true, lineTax: { none: true, classes: false } } });
    const before = context.session;
    act(() => context.mergeCapabilities({ lineTax: { classes: false, none: true }, coupons: true, orderCreate: 6 }));
    expect(context.session).toBe(before);
  });
  it.each(['signOut', 'reportUnauthorized'] as const)('%s clears state, storage and this backend cache', async (action) => {
    await mount();
    act(() => context[action]());
    expect(screen.getByText('signed out')).toBeTruthy();
    expect(context.session).toBeNull();
    expect(storage.removeItem).toHaveBeenCalledWith('medusapos.session');
    expect(storage.getItem('medusapos.session')).toBeNull();
    expect(clearProductCache).toHaveBeenCalledExactlyOnceWith(POS_CONNECTOR_ID, stored.baseUrl);
  });
});

// ADR 0015: the sale screen's sale hold and OutboxProvider's saves hold (TallyUI's savesInFlight) both defer a sign-out.
describe('SessionProvider sale and saves holds', () => {
  const signedOut = () => context.session === null;
  it.each(['sale hold', 'saves hold'] as const)('runs a deferred sign-out once, only after both holds clear (the %s last)', async (last) => {
    await mount();
    act(() => { context.setSaleHold('saving'); context.setSavesHold(true); });
    act(() => context.reportUnauthorized());
    expect(signedOut()).toBe(false);
    expect(context.signOutDeferred).toBe(true);
    act(() => { if (last === 'sale hold') context.setSavesHold(false); else context.setSaleHold(null); });
    expect(signedOut()).toBe(false);
    expect(context.signOutDeferred).toBe(true);
    act(() => { if (last === 'sale hold') context.setSaleHold(null); else context.setSavesHold(false); });
    expect(signedOut()).toBe(true);
    expect(context.signOutDeferred).toBe(false);
    expect(clearProductCache).toHaveBeenCalledOnce();
  });
  it.each([false, true])('the saves hold alone defers a sign-out (automatic: %s)', async (automatic) => {
    await mount();
    act(() => context.setSavesHold(true));
    act(() => (automatic ? context.reportUnauthorized() : context.signOut()));
    expect(signedOut()).toBe(false);
    expect(context.signOutNotice).toBeNull();
    expect(context.signedOutAs).toBeNull();
    act(() => context.setSavesHold(false));
    expect(signedOut()).toBe(true);
    expect(context.signOutNotice).toBe(automatic ? SESSION_EXPIRED_MESSAGE : null);
    expect(context.signedOutAs).toEqual({ baseUrl: stored.baseUrl, email: automatic ? stored.email : '' });
  });
  it('keeps it pending when the saves hold is released with run = false, and runs it on the next release', async () => {
    await mount();
    act(() => context.setSavesHold(true));
    act(() => context.reportUnauthorized());
    act(() => context.setSavesHold(false, false));
    expect(signedOut()).toBe(false);
    expect(context.signOutDeferred).toBe(true);
    expect(clearProductCache).not.toHaveBeenCalled();
    act(() => context.setSavesHold(false));
    expect(signedOut()).toBe(true);
    expect(clearProductCache).toHaveBeenCalledOnce();
  });
  it('keeps a deferred automatic sign-out pending through the saves hold release while the sale hold is the receipt, then runs it once New sale releases that hold', async () => {
    await mount();
    act(() => context.setSavesHold(true));
    act(() => context.reportUnauthorized());
    expect(context.signOutDeferred).toBe(true);
    act(() => context.setSaleHold('receipt'));
    act(() => context.setSavesHold(false));
    expect(signedOut()).toBe(false);
    expect(context.signOutDeferred).toBe(true);
    act(() => context.setSaleHold(null));
    expect(signedOut()).toBe(true);
    expect(clearProductCache).toHaveBeenCalledOnce();
  });
  it('drops a request deferred on the saves hold once the session is renewed, and never signs out', async () => {
    fetchImpl.mockResolvedValue(new Response(JSON.stringify({ token: stored.token })));
    const expiring = { ...stored, token: token(now + REFRESH_WINDOW_MS + 60_000) };
    await mount(expiring);
    act(() => context.setSavesHold(true));
    act(() => context.reportUnauthorized());
    expect(context.signOutDeferred).toBe(true);
    // The five-minute check refreshes it to another token.
    await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000); });
    expect(context.session?.token).toBe(stored.token);
    expect(context.signOutDeferred).toBe(false);
    act(() => context.setSavesHold(false));
    expect(signedOut()).toBe(false);
    expect(clearProductCache).not.toHaveBeenCalled();
    expect(context.signOutNotice).toBeNull();
    expect(context.signedOutAs).toBeNull();
    act(() => context.signOut());
    expect(signedOut()).toBe(true);
    expect(context.signOutNotice).toBeNull();
    expect(context.signedOutAs).toEqual({ baseUrl: stored.baseUrl, email: '' });
  });
  it('clears a stale no-POS-access notice on manual sign-out after the session is renewed', async () => {
    fetchImpl.mockResolvedValue(new Response(JSON.stringify({ token: stored.token })));
    const expiring = { ...stored, token: token(now + REFRESH_WINDOW_MS + 60_000) };
    await mount(expiring);
    act(() => context.setSavesHold(true));
    act(() => context.reportNoPosAccess());
    expect(context.signOutDeferred).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000); });
    expect(context.signOutDeferred).toBe(false);
    act(() => context.setSavesHold(false));
    expect(context.session?.token).toBe(stored.token);
    expect(context.signOutNotice).toBe(NO_POS_ACCESS_MESSAGE);
    act(() => context.signOut());
    expect(signedOut()).toBe(true);
    expect(context.signOutNotice).toBeNull();
    expect(context.signedOutAs).toEqual({ baseUrl: stored.baseUrl, email: '' });
  });
});
