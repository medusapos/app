import { describe, expect, it, vi } from 'vitest';
import { loginErrorMessage } from './login-errors';
import {
  clearSession, defaultStorage, isPrivateHost, loadSession, login, LoginError, NO_POS_ACCESS_MESSAGE, normalizeBaseUrl,
  REFRESH_WINDOW_MS, refreshSession, saveSession, shouldRefresh, tokenExpiresAt,
  type SessionStorage,
} from './session';

const session = { baseUrl: 'http://localhost:9000', email: 'admin@tally.test', token: 'jwt' };
const response = (body: unknown, status = 200) => vi.fn<() => Promise<Response>>().mockImplementation(async () =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }),
);
// The connector's sign-in reads GET /tally/v1/info after the token (TallyUI ADR-062); 404 means an old plugin.
const infoNotFound = () => new Response('{}', { status: 404 });
// A 404 (or a body without the contract) is an old plugin: order.create 1.
const signedIn = { ...session, capabilities: { orderCreate: 1 } };
const jwt = (payload: unknown) => `eyJhbGciOiJIUzI1NiJ9.${btoa(JSON.stringify(payload))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}.signature`;
function memoryStorage(): SessionStorage {
  const data = new Map<string, string>();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
    removeItem: (key) => { data.delete(key); },
  };
}

describe('normalizeBaseUrl', () => {
  it('trims whitespace and trailing slashes', () => {
    expect(normalizeBaseUrl('  https://store.test///  ')).toBe('https://store.test');
    expect(normalizeBaseUrl(session.baseUrl)).toBe(session.baseUrl);
  });
  it.each([
    ['store.test', 'https://store.test'],
    ['store.test:8443/shop/', 'https://store.test:8443/shop'],
    ['localhost:9000', 'https://localhost:9000'],
    ['  store.test  ', 'https://store.test'],
  ])('adds HTTPS to %j', (address, expected) => {
    expect(normalizeBaseUrl(address)).toBe(expected);
  });
  it.each(['ftp://store.test', 'my store', '', 'https://'])('rejects %j', (url) => {
    expect(() => normalizeBaseUrl(url)).toThrow(LoginError);
    expect(() => normalizeBaseUrl(url)).toThrow(expect.objectContaining({ code: 'invalid_url' }));
  });
  it.each([
    'https://shop.example.com', 'http://localhost:9000', 'http://store.localhost',
    'http://127.0.0.1', 'http://127.255.255.255', 'http://10.20.30.40',
    'http://172.16.0.1', 'http://172.31.255.254', 'http://192.168.1.2', 'http://[::1]:9000',
  ])('allows %s', (url) => {
    expect(normalizeBaseUrl(url)).toBe(url);
  });
  it.each(['http://172.32.0.1', 'http://172.15.255.255', 'http://shop.example.com', 'http://8.8.8.8'])(
    'requires HTTPS for %s', (url) => {
      expect(() => normalizeBaseUrl(url)).toThrow(expect.objectContaining({ code: 'insecure_url' }));
    },
  );
});

describe('isPrivateHost', () => {
  it.each(['localhost', 'store.localhost', '127.0.0.1', '127.2.3.4', '10.0.0.1',
    '172.16.0.1', '172.31.255.255', '192.168.0.1', '[::1]'])('recognizes %s', (hostname) => {
    expect(isPrivateHost(hostname)).toBe(true);
  });
  it.each(['172.32.0.1', '172.15.0.1', '192.169.0.1', '8.8.8.8', '10.0.0.256',
    'shop.example.com', 'localhost.example.com', 'notlocalhost', '[::2]', 'garbage'])(
    'rejects %s', (hostname) => { expect(isPrivateHost(hostname)).toBe(false); },
  );
});

describe('login', () => {
  const timeoutMessage = 'The store took too long to respond. Check that it is running and try again.';
  const password = 'hunter2-secret';
  it('aborts a pending sign-in at 15 seconds', async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn<typeof fetch>((_input, init) => new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      }));
      const result = login(session.baseUrl, session.email, password, fetchImpl);
      const settled = vi.fn();
      void result.then(settled, settled);
      const signal = fetchImpl.mock.calls[0][1]?.signal;
      await vi.advanceTimersByTimeAsync(14_999);
      expect(settled).not.toHaveBeenCalled();
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(result).rejects.toMatchObject({ code: 'timeout', message: timeoutMessage });
      expect(signal?.aborted).toBe(true);
    } finally { vi.useRealTimers(); }
  });
  it('times out without leaking the password when fetch ignores the signal', async () => {
    vi.useFakeTimers();
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const)
      .map((method) => vi.spyOn(console, method).mockImplementation(() => {}));
    try {
      const result = login(session.baseUrl, session.email, password, () => new Promise<Response>(() => {}));
      const rejection = result.catch((error) => error);
      await vi.advanceTimersByTimeAsync(15_000);
      const error = await rejection;
      expect(error).toBeInstanceOf(LoginError);
      expect(error).toMatchObject({ code: 'timeout' });
      expect(error.message).not.toContain(password);
      expect(JSON.stringify(error)).not.toContain(password);
      for (const spy of spies) {
        for (const args of spy.mock.calls) for (const arg of args) expect(String(arg)).not.toContain(password);
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
      vi.useRealTimers();
    }
  });
  it('keeps the fast 401 mapping and clears the sign-in timer', async () => {
    vi.useFakeTimers();
    try {
      const onStage = vi.fn();
      await expect(login(session.baseUrl, session.email, password, response({}, 401), onStage))
        .rejects.toMatchObject({ code: 'invalid_credentials' });
      expect(onStage).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
  it('clears the sign-in timer on success', async () => {
    vi.useFakeTimers();
    try {
      await expect(login(session.baseUrl, session.email, password, response({ token: 'jwt' }))).resolves.toEqual(signedIn);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
  it('shows the timeout message on the login screen', () => {
    expect(loginErrorMessage(new LoginError('timeout', 'x'))).toBe(timeoutMessage);
  });
  it('rejects an info 403 with no_pos_access and never reads the profile', async () => {
    const onStage = vi.fn();
    const fetchImpl = response({}, 403)
      .mockResolvedValueOnce(new Response(JSON.stringify({ token: 'jwt' })));
    const result = login(session.baseUrl, session.email, 'secret', fetchImpl, onStage);
    await expect(result).rejects.toBeInstanceOf(LoginError);
    await expect(result).rejects.toMatchObject({ code: 'no_pos_access', message: NO_POS_ACCESS_MESSAGE });
    expect(onStage.mock.calls).toEqual([['checking-access'], [null]]);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(fetchImpl).toHaveBeenNthCalledWith(3, `${session.baseUrl}/tally/v1/info`, expect.objectContaining({
      method: 'GET', headers: { Authorization: 'Bearer jwt' },
    }));
    expect(fetchImpl.mock.calls.flat()).not.toContain(`${session.baseUrl}/admin/users/me`);
  });
  it('keeps the session and profile after an info 200', async () => {
    const onStage = vi.fn();
    const fetchImpl = response({ user: { first_name: 'Alex' } })
      .mockResolvedValueOnce(new Response(JSON.stringify({ token: 'jwt' })))
      .mockResolvedValueOnce(infoNotFound())
      .mockResolvedValueOnce(new Response('{}'));
    await expect(login(session.baseUrl, session.email, 'secret', fetchImpl, onStage)).resolves.toEqual({ ...signedIn, name: 'Alex' });
    expect(onStage.mock.calls).toEqual([['checking-access'], [null]]);
    const [, discovery, probe, profile] = fetchImpl.mock.invocationCallOrder;
    const [start, end] = onStage.mock.invocationCallOrder;
    expect(start).toBeGreaterThan(discovery);
    expect(start).toBeLessThan(probe);
    expect(end).toBeGreaterThan(probe);
    expect(end).toBeLessThan(profile);
  });
  it('still signs in after the info probe rejects with a network error', async () => {
    const fetchImpl = response({ user: { first_name: 'Alex' } })
      .mockResolvedValueOnce(new Response(JSON.stringify({ token: 'jwt' })))
      .mockResolvedValueOnce(infoNotFound())
      .mockRejectedValueOnce(new TypeError('offline'));
    await expect(login(session.baseUrl, session.email, 'secret', fetchImpl)).resolves.toEqual({ ...signedIn, name: 'Alex' });
  });
  it.each([
    [new Response('{"cashRounding":true}'), 'not json', { orderCreate: 1, cashRounding: true }],
    [new Response('{"cashRounding":"yes"}'), '{}', { orderCreate: 1 }],
    [infoNotFound(), '{"cashRounding":true}', { orderCreate: 1 }],
  ] as const)('takes cashRounding only from signIn and ignores the probe body: %j, %s', async (info, body, capabilities) => {
    const probe = new Response(body);
    const fetchImpl = response({ user: { first_name: 'Alex' } })
      .mockResolvedValueOnce(new Response(JSON.stringify({ token: 'jwt' })))
      .mockResolvedValueOnce(info).mockResolvedValueOnce(probe);
    await expect(login(session.baseUrl, session.email, 'secret', fetchImpl)).resolves.toEqual({ ...session, name: 'Alex', capabilities });
    expect(probe.bodyUsed).toBe(false);
  });
  it('finishes login after three seconds when the info probe never responds', async () => {
    vi.useFakeTimers();
    try {
      const onStage = vi.fn();
      const fetchImpl = response({ user: { first_name: 'Alex' } })
        .mockResolvedValueOnce(new Response(JSON.stringify({ token: 'jwt' })))
        .mockResolvedValueOnce(infoNotFound()).mockReturnValueOnce(new Promise<Response>(() => {}));
      const result = login(session.baseUrl, session.email, 'secret', fetchImpl, onStage);
      await vi.advanceTimersByTimeAsync(2999);
      expect(onStage.mock.calls).toEqual([['checking-access']]);
      expect(fetchImpl).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(onStage.mock.calls).toEqual([['checking-access'], [null]]);
      await expect(result).resolves.toEqual({ ...signedIn, name: 'Alex' });
    } finally { vi.useRealTimers(); }
  });
  it('still reads the profile after the info probe times out at three seconds', async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = response({ user: { first_name: 'Alex' } })
        .mockResolvedValueOnce(new Response(JSON.stringify({ token: 'jwt' })))
        .mockResolvedValueOnce(infoNotFound())
        .mockImplementationOnce(() => new Promise<Response>(() => {}));
      const result = login(session.baseUrl, session.email, 'secret', fetchImpl);
      await vi.advanceTimersByTimeAsync(2999);
      expect(fetchImpl).toHaveBeenCalledTimes(3);
      expect(fetchImpl.mock.calls[2]).toHaveProperty('1.signal.aborted', false);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchImpl.mock.calls[2]).toHaveProperty('1.signal.aborted', true);
      await expect(result).resolves.toEqual({ ...signedIn, name: 'Alex' });
      expect(fetchImpl).toHaveBeenCalledTimes(4);
    } finally { vi.useRealTimers(); }
  });
  it('signs in without a name after a user request hangs for three seconds', async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = response({ token: 'jwt' })
        .mockResolvedValueOnce(new Response(JSON.stringify({ token: 'jwt' })))
        .mockResolvedValueOnce(infoNotFound())
        .mockResolvedValueOnce(infoNotFound())
        .mockImplementationOnce(() => new Promise<Response>(() => {}));
      const resolved = vi.fn();
      const result = login(session.baseUrl, session.email, 'secret', fetchImpl).then(resolved);
      await vi.advanceTimersByTimeAsync(2999);
      expect(fetchImpl).toHaveBeenCalledTimes(4);
      expect(resolved).not.toHaveBeenCalled();
      expect(fetchImpl.mock.calls[3]).toHaveProperty('1.signal.aborted', false);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchImpl.mock.calls[3]).toHaveProperty('1.signal.aborted', true);
      expect(resolved).toHaveBeenCalledWith(signedIn);
      await result;
    } finally { vi.useRealTimers(); }
  });
  it('does not abort the info probe or profile when both answer in time', async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = response({ user: { first_name: 'Alex' } })
        .mockResolvedValueOnce(new Response(JSON.stringify({ token: 'jwt' })))
        .mockResolvedValueOnce(infoNotFound())
        .mockResolvedValueOnce(new Response('{}'));
      await expect(login(session.baseUrl, session.email, 'secret', fetchImpl)).resolves.toEqual({ ...signedIn, name: 'Alex' });
      await vi.advanceTimersByTimeAsync(3001);
      expect(fetchImpl.mock.calls[2]).toHaveProperty('1.signal.aborted', false);
      expect(fetchImpl.mock.calls[3]).toHaveProperty('1.signal.aborted', false);
    } finally { vi.useRealTimers(); }
  });
  it('reads the signed-in user name and preserves it in session storage', async () => {
    const fetchImpl = response({ user: { first_name: ' Alex', last_name: 'Shopkeeper ' } })
      .mockResolvedValueOnce(new Response(JSON.stringify({ token: 'jwt' })))
      .mockResolvedValueOnce(infoNotFound())
      .mockResolvedValueOnce(infoNotFound());
    const result = await login(session.baseUrl, session.email, 'secret', fetchImpl);
    expect(result).toEqual({ ...signedIn, name: 'Alex Shopkeeper' });
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(fetchImpl).toHaveBeenNthCalledWith(4, `${session.baseUrl}/admin/users/me`, expect.objectContaining({
      method: 'GET', headers: { Authorization: 'Bearer jwt' },
    }));
    const storage = memoryStorage();
    saveSession(storage, result);
    expect(loadSession(storage)).toEqual(result);
  });
  it.each([
    new TypeError('offline'), new Response('{}', { status: 500 }),
    new Response('not json'), new Response('{}'), new Response('{"user":{}}'),
    new Response('{"user":{"first_name":" ","last_name":null}}'),
  ])('still signs in without a name when the user read fails or has no name: %s', async (result) => {
    const fetchImpl = response({ token: 'jwt' });
    fetchImpl.mockResolvedValueOnce(new Response(JSON.stringify({ token: 'jwt' }))).mockResolvedValueOnce(infoNotFound());
    fetchImpl.mockResolvedValueOnce(infoNotFound());
    if (result instanceof Error) fetchImpl.mockRejectedValueOnce(result);
    else fetchImpl.mockResolvedValueOnce(result);
    await expect(login(session.baseUrl, session.email, 'secret', fetchImpl)).resolves.toEqual(signedIn);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });
  it('still signs in and reads the name when the info endpoint returns 404', async () => {
    const fetchImpl = vi.fn<() => Promise<Response>>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ token: 'jwt' })))
      .mockResolvedValueOnce(infoNotFound())
      .mockResolvedValueOnce(infoNotFound())
      .mockResolvedValueOnce(new Response(JSON.stringify({ user: { first_name: 'Alex' } })));
    await expect(login(session.baseUrl, session.email, 'secret', fetchImpl)).resolves.toEqual({ ...signedIn, name: 'Alex' });
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(fetchImpl).toHaveBeenNthCalledWith(2, `${session.baseUrl}/tally/v1/info`, {
      signal: expect.any(AbortSignal),
      method: 'GET', headers: { Authorization: 'Bearer jwt' },
    });
  });
  it.each([
    [new Response('{"contracts":{"order.create":[1,2]}}'), { orderCreate: 2 }],
    [new Response('{"contracts":{"order.create":[3]},"taxRounding":"bogus"}'), undefined],
    [new Response('{}', { status: 500 }), undefined],
  ])('stores the capabilities the sign-in read: %s', async (info, capabilities) => {
    const fetchImpl = vi.fn<() => Promise<Response>>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ token: 'jwt' }))).mockResolvedValueOnce(info)
      .mockResolvedValueOnce(new Response('{}'))
      .mockResolvedValueOnce(new Response('{}'));
    const result = await login(session.baseUrl, session.email, 'secret', fetchImpl);
    expect(result.capabilities).toEqual(capabilities);
    const storage = memoryStorage();
    saveSession(storage, result);
    expect(loadSession(storage)).toEqual(result);
  });
  it('rejects public HTTP before sending the password', async () => {
    const fetchImpl = response({ token: 'jwt' });
    await expect(login('http://shop.example.com', session.email, 'secret', fetchImpl))
      .rejects.toMatchObject({ code: 'insecure_url' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it('posts credentials and returns a session with a normalized URL', async () => {
    const fetchImpl = response({ token: 'jwt' });
    await expect(login(` ${session.baseUrl}/ `, session.email, 'secret', fetchImpl)).resolves.toEqual(signedIn);
    expect(fetchImpl).toHaveBeenCalledWith(`${session.baseUrl}/auth/user/emailpass`, {
      signal: expect.any(AbortSignal),
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: session.email, password: 'secret' }),
    });
  });
  it.each([
    [401, {}, 'invalid_credentials', 'Incorrect email or password.'],
    [200, { mfa_required: true, token: 'unusable' }, 'unsupported_account', 'This account requires an unsupported sign-in flow.'],
    [200, { verification_required: true, token: 'unusable' }, 'unsupported_account', 'This account requires an unsupported sign-in flow.'],
    [200, { location: '/verify', token: 'unusable' }, 'unsupported_account', 'This account requires an unsupported sign-in flow.'],
    [500, {}, 'server_error', 'The backend could not sign you in (HTTP 500).'],
    [200, {}, 'server_error', 'The backend returned no token.'],
    [200, { token: 123 }, 'server_error', 'The backend returned no token.'],
    [200, null, 'server_error', 'The backend returned no token.'],
  ])('maps status %s and body %j to %s', async (status, body, code, message) => {
    const expectation: Record<string, unknown> = { code };
    if (message !== undefined) expectation.message = message;
    await expect(login(session.baseUrl, session.email, 'secret', response(body, status)))
      .rejects.toMatchObject(expectation);
  });
  it('maps a thrown fetch to unreachable', async () => {
    const fetchImpl = vi.fn<() => Promise<Response>>().mockRejectedValue(new TypeError('offline'));
    await expect(login(session.baseUrl, session.email, 'secret', fetchImpl))
      .rejects.toMatchObject({ code: 'unreachable', message: 'Could not reach the backend.' });
  });
  it('maps malformed JSON to server_error', async () => {
    const fetchImpl = vi.fn<() => Promise<Response>>().mockImplementation(async () => new Response('not json'));
    await expect(login(session.baseUrl, session.email, 'secret', fetchImpl))
      .rejects.toMatchObject({ code: 'server_error' });
  });
  it('stores tokenExpiresAt from the JWT exp the connector returns', async () => {
    const expiry = 1_800_000_000_000;
    const token = jwt({ exp: expiry / 1000 });
    const fetchImpl = vi.fn<() => Promise<Response>>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ token })))
      .mockResolvedValueOnce(infoNotFound())
      .mockResolvedValueOnce(new Response('not json'));
    await expect(login(session.baseUrl, session.email, 'secret', fetchImpl))
      .resolves.toEqual({ ...signedIn, token, tokenExpiresAt: expiry });
  });
});

describe('refreshSession', () => {
  it('posts the bearer token and replaces only the token', async () => {
    const fetchImpl = response({ token: 'new-jwt' });
    await expect(refreshSession(session, fetchImpl)).resolves.toEqual({ ...session, token: 'new-jwt' });
    expect(fetchImpl).toHaveBeenCalledWith(`${session.baseUrl}/auth/token/refresh`, {
      method: 'POST', headers: { Authorization: 'Bearer jwt' },
    });
    expect(session.token).toBe('jwt');
  });
  it.each([
    [401, {}, 'invalid_credentials'], [500, {}, 'server_error'],
    [200, {}, 'server_error'], [200, { token: 123 }, 'server_error'],
  ])('maps status %s and body %j to %s', async (status, body, code) => {
    await expect(refreshSession(session, response(body, status))).rejects.toMatchObject({ code });
  });
  it('maps a thrown fetch to unreachable', async () => {
    const fetchImpl = vi.fn<() => Promise<Response>>().mockRejectedValue(new TypeError('offline'));
    await expect(refreshSession(session, fetchImpl)).rejects.toMatchObject({ code: 'unreachable' });
  });
  it('clears tokenExpiresAt, since the refresh response carries no new expiry', async () => {
    const withExpiry = { ...session, tokenExpiresAt: 1_800_000_000_000 };
    const result = await refreshSession(withExpiry, response({ token: 'new-jwt' }));
    expect(result.tokenExpiresAt).toBeUndefined();
    expect(result.token).toBe('new-jwt');
  });
});

describe('token expiry', () => {
  const now = 1_800_000_000_000;
  it('decodes a JWT expiry in epoch milliseconds', () => {
    expect(tokenExpiresAt(jwt({ sub: 'user_123', exp: now / 1000, note: '??>>' }))).toBe(now);
  });
  it.each(['garbage', 'a.!.c', 'a.e30.c', jwt({ exp: '123' }), jwt({ exp: null })])(
    'returns null for absent or malformed expiry: %s', (token) => {
      expect(tokenExpiresAt(token)).toBeNull();
    },
  );
  it('refreshes expired, unreadable, and near-expiry tokens only', () => {
    expect(REFRESH_WINDOW_MS).toBe(6 * 60 * 60 * 1000);
    expect(shouldRefresh(jwt({ exp: (now + REFRESH_WINDOW_MS + 1000) / 1000 }), now)).toBe(false);
    expect(shouldRefresh(jwt({ exp: (now + REFRESH_WINDOW_MS) / 1000 }), now)).toBe(true);
    expect(shouldRefresh(jwt({ exp: (now + 1000) / 1000 }), now)).toBe(true);
    expect(shouldRefresh(jwt({ exp: (now - 1000) / 1000 }), now)).toBe(true);
    expect(shouldRefresh('garbage', now)).toBe(true);
  });
  it('prefers an explicit expiresAt over the token, falling back to the token when absent', () => {
    const farToken = jwt({ exp: (now + REFRESH_WINDOW_MS + 100_000) / 1000 });
    expect(shouldRefresh(farToken, now, now - 1000)).toBe(true);
    expect(shouldRefresh(farToken, now)).toBe(false);
  });
});

describe('session storage', () => {
  it.each([true, false])('S-D1: round-trips customerDisplay with snapshot %s', (snapshot) => {
    const storage = memoryStorage();
    const customerDisplay = { iceServers: [{ urls: 'stun:stun.example.test:3478' },
      { urls: ['turn:turn.example.test'], username: 'u', credential: 'c' }], snapshot };
    const saved = { ...session, capabilities: { orderCreate: 3, customerDisplay } };
    saveSession(storage, saved);
    expect(loadSession(storage)).toEqual(saved);
  });
  it.each([[null], ['x'], [[1]], [42]])('S-D2: drops malformed customerDisplay %j', (customerDisplay) => {
    const storage = memoryStorage();
    const kept = { orderCreate: 3, register: 3, coupons: true };
    storage.setItem('medusapos.session', JSON.stringify({ ...session, capabilities: { ...kept, customerDisplay } }));
    expect(loadSession(storage)?.capabilities).toStrictEqual(kept);
  });
  it('S-D3: restores core’s default STUN servers when iceServers is missing', () => {
    const storage = memoryStorage();
    storage.setItem('medusapos.session', JSON.stringify({ ...session, capabilities: { orderCreate: 3, customerDisplay: {} } }));
    expect(loadSession(storage)?.capabilities?.customerDisplay).toEqual({ iceServers: [
      { urls: 'stun:stun.cloudflare.com:3478' }, { urls: 'stun:stun.l.google.com:19302' }], snapshot: false });
  });
  it('S-D4: stores the customerDisplay the sign-in read', async () => {
    const info = new Response('{"contracts":{"order.create":[3]},"customerDisplay":{"v":1,"iceServers":[],"snapshot":1}}');
    const fetchImpl = vi.fn<() => Promise<Response>>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ token: 'jwt' }))).mockResolvedValueOnce(info)
      .mockResolvedValueOnce(new Response('{}')).mockResolvedValueOnce(new Response('{}'));
    const result = await login(session.baseUrl, session.email, 'secret', fetchImpl);
    expect(result.capabilities?.customerDisplay).toEqual({ iceServers: [], snapshot: true });
    const storage = memoryStorage();
    saveSession(storage, result);
    expect(loadSession(storage)).toEqual(result);
  });
  it('round-trips and clears the session without saving a password', () => {
    const storage = memoryStorage();
    expect(loadSession(storage)).toBeNull();
    saveSession(storage, { ...session, password: 'never stored' } as typeof session);
    expect(JSON.parse(storage.getItem('medusapos.session')!)).toEqual(session);
    expect(JSON.parse(storage.getItem('medusapos.session')!)).not.toHaveProperty('password');
    expect(loadSession(storage)).toEqual(session);
    clearSession(storage);
    expect(storage.getItem('medusapos.session')).toBeNull();
    expect(loadSession(storage)).toBeNull();
  });
  it('round-trips tokenExpiresAt when present, and stored sessions without it keep working', () => {
    const storage = memoryStorage();
    const withExpiry = { ...session, tokenExpiresAt: 1_800_000_000_000 };
    saveSession(storage, withExpiry);
    expect(loadSession(storage)).toEqual(withExpiry);
    saveSession(storage, session);
    expect(loadSession(storage)).toEqual(session);
  });
  it('round-trips register and taxRounding capabilities', () => {
    const storage = memoryStorage();
    const saved = { ...session, capabilities: { orderCreate: 3, register: 1,
      taxRounding: { granularity: 'per_order', mode: 'half_away_from_zero' } as const } };
    saveSession(storage, saved);
    expect(loadSession(storage)).toEqual(saved);
  });
  it.each([0, 'x', 1.5, Number.MAX_SAFE_INTEGER + 1])('drops malformed register capability %j', (register) => {
    const storage = memoryStorage();
    storage.setItem('medusapos.session', JSON.stringify({ ...session, capabilities: { orderCreate: 3, register } }));
    expect(loadSession(storage)?.capabilities).toEqual({ orderCreate: 3 });
  });
  it('a saved session keeps paymentOutcomes across a reload, and drops a malformed one', () => {
    const storage = memoryStorage();
    const saved = { ...session, capabilities: { orderCreate: 3, paymentOutcomes: 1 } };
    saveSession(storage, saved);
    expect(loadSession(storage)).toEqual(saved);
    for (const paymentOutcomes of [0, '1', 1.5]) {
      storage.setItem('medusapos.session', JSON.stringify({ ...session, capabilities: { orderCreate: 3, paymentOutcomes } }));
      expect(loadSession(storage)?.capabilities).toEqual({ orderCreate: 3 });
    }
  });
  it('a saved session keeps registerApproval across a reload', () => {
    const storage = memoryStorage();
    for (const thresholdMinor of [0, 500]) {
      const saved = { ...session, capabilities: { orderCreate: 3, register: 3, registerApproval: { thresholdMinor } } };
      saveSession(storage, saved);
      expect(loadSession(storage)).toEqual(saved);
    }
  });
  it.each([{ thresholdMinor: -1 }, { thresholdMinor: 1.5 }, { thresholdMinor: '500' }, { thresholdMinor: Number.MAX_SAFE_INTEGER + 1 },
    {}, [500], null, 500])('a malformed registerApproval is dropped (%j)', (registerApproval) => {
    const storage = memoryStorage();
    storage.setItem('medusapos.session', JSON.stringify({ ...session, capabilities: { orderCreate: 3, register: 3, registerApproval } }));
    expect(loadSession(storage)?.capabilities).toEqual({ orderCreate: 3, register: 3 });
  });
  it.each([true, false])('a saved session keeps chargeTaxMode %s across a reload', (chargeTaxMode) => {
    const storage = memoryStorage();
    const saved = { ...session, capabilities: { orderCreate: 5, chargeTaxMode } };
    saveSession(storage, saved);
    expect(loadSession(storage)).toEqual(saved);
  });
  it('a saved session keeps every restorable capability across a reload', () => {
    const storage = memoryStorage();
    const saved = { ...session, capabilities: { orderCreate: 6, register: 3, coupons: true, multiplePayments: false, cashRounding: true,
      lineTax: { none: true, classes: false }, orderRefund: 1, orderReopen: 1, orderUpdate: 1, receiptEmail: 1, pluginContract: 5 } };
    saveSession(storage, saved);
    expect(loadSession(storage)).toEqual(saved);
  });
  it.each([
    { coupons: 'true' }, { coupons: 1 }, { multiplePayments: null }, { cashRounding: 'true' },
    { chargeTaxMode: 'true' }, { chargeTaxMode: 1 }, { chargeTaxMode: null },
    { orderRefund: 0 }, { orderRefund: 1.5 }, { orderRefund: '1' }, { pluginContract: Number.MAX_SAFE_INTEGER + 1 },
    { lineTax: { none: true } }, { lineTax: { none: 'yes', classes: false } }, { lineTax: [true, false] }, { lineTax: null },
  ])('a malformed capability is dropped (%j)', (malformed) => {
    const storage = memoryStorage();
    storage.setItem('medusapos.session', JSON.stringify({ ...session, capabilities: { orderCreate: 6, ...malformed } }));
    expect(loadSession(storage)?.capabilities).toEqual({ orderCreate: 6 });
  });
  it('a stored lineTax comes back without extra keys', () => {
    const storage = memoryStorage();
    storage.setItem('medusapos.session', JSON.stringify({ ...session,
      capabilities: { orderCreate: 6, lineTax: { none: true, classes: true, extra: 1 } } }));
    expect(loadSession(storage)?.capabilities).toEqual({ orderCreate: 6, lineTax: { none: true, classes: true } });
  });
  it('drops malformed stored taxRounding', () => {
    const storage = memoryStorage();
    storage.setItem('medusapos.session', JSON.stringify({ ...session, capabilities: { orderCreate: 3, taxRounding: { mode: 'x' } } }));
    expect(loadSession(storage)?.capabilities).toEqual({ orderCreate: 3 });
  });
  it('ignores malformed stored capabilities and keeps the session', () => {
    const storage = memoryStorage();
    storage.setItem('medusapos.session', JSON.stringify({ ...session, capabilities: { orderCreate: '2' } }));
    expect(loadSession(storage)).toEqual(session);
    expect(loadSession(storage)?.capabilities).toBeUndefined();
  });
  it.each(['not json', 'null', '{}', '[]', '{"baseUrl":1,"email":"a","token":"b"}'])(
    'ignores malformed stored data: %s', (data) => {
      const storage = memoryStorage();
      storage.setItem('medusapos.session', data);
      expect(loadSession(storage)).toBeNull();
    },
  );
  it('accepts null storage', () => {
    expect(loadSession(null)).toBeNull();
    expect(() => saveSession(null, session)).not.toThrow();
    expect(() => clearSession(null)).not.toThrow();
  });
  it('tolerates storage access failures', () => {
    const fail = () => { throw new Error('storage unavailable'); };
    const storage = { getItem: fail, setItem: fail, removeItem: fail };
    expect(loadSession(storage)).toBeNull();
    expect(() => saveSession(storage, session)).not.toThrow();
    expect(() => clearSession(storage)).not.toThrow();
  });
  it('uses web storage when available and returns null when unavailable', () => {
    const storage = memoryStorage();
    try {
      vi.stubGlobal('localStorage', storage);
      expect(defaultStorage()).toBe(storage);
      vi.stubGlobal('localStorage', undefined);
      expect(defaultStorage()).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
