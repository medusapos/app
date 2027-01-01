import { describe, expect, it, vi } from 'vitest';
import { APPROVAL_TIMEOUT_MS, ApprovalError, loadApprovers, rememberApprover, requestApproval, requestDeviceClearApproval, requestReleaseApproval, requestStoreApproval } from './approval';
import type { SessionStorage } from './session';

const baseUrl = 'https://store.test';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** Medusa's emailpass sign-in, the plugin's info (404: an old plugin) and /admin/users/me. */
function medusa(me: unknown, signIn: () => Response | Promise<Response> = () => json({ token: 'approver-token' })) {
  return vi.fn(async (url: string | URL | Request, _init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    if (path === '/auth/user/emailpass') return signIn();
    if (path === '/admin/users/me') return typeof me === 'function' ? (me as () => Response)() : json(me);
    return json({}, 404);
  });
}

function memoryStorage(): SessionStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (key) => data.get(key) ?? null, setItem: (key, value) => { data.set(key, value); }, removeItem: (key) => { data.delete(key); } };
}

const request = (email: string, password: string, fetch: ReturnType<typeof medusa>, options: { signal?: AbortSignal; timeoutMs?: number } = {}) =>
  requestApproval(baseUrl, email, password, { fetchImpl: fetch as unknown as typeof globalThis.fetch, ...options });
/** A sign-in that never answers and ignores its signal (the worst network): only the timeout or Cancel ends it. */
const hung = () => medusa({}, () => new Promise<Response>(() => {}));

describe('requestApproval', () => {
  it('signs in as the approver and resolves their Medusa user id and name, reading /me with that token', async () => {
    const fetch = medusa({ user: { id: 'user_mgr', first_name: 'Mia', last_name: 'Manager', email: 'mia@store.test' } });
    await expect(request('mia@store.test', 'pw', fetch)).resolves.toEqual({ approvedBy: 'user_mgr', approvedByName: 'Mia Manager' });
    const me = fetch.mock.calls.filter(([url]) => String(url) === `${baseUrl}/admin/users/me`);
    expect(me.length).toBeGreaterThan(0);
    for (const [, init] of me) expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer approver-token');
    // Every request carries the approval's abort signal.
    for (const [, init] of fetch.mock.calls) expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it.each([
    [{ id: 'user_mgr', first_name: null, last_name: null, email: 'mia@store.test' }, 'mia@store.test'],
    [{ id: 'user_mgr' }, 'typed@store.test'],
  ])('names an approver without a first or last name by their email (%j)', async (user, name) => {
    await expect(request('typed@store.test', 'pw', medusa({ user }))).resolves.toEqual({ approvedBy: 'user_mgr', approvedByName: name });
  });

  it('refuses a wrong password as invalid', async () => {
    const fetch = medusa({}, () => json({ message: 'Invalid email or password' }, 401));
    await expect(request('mia@store.test', 'wrong', fetch)).rejects.toEqual(new ApprovalError('invalid', "That email and password didn't work."));
  });

  it("gives the approval's sentence, not the sign-in's, when the sign-in fails for another reason", async () => {
    await expect(request('mia@store.test', 'pw', medusa({}, () => json({}, 500))))
      .rejects.toEqual(new ApprovalError('failed', "Couldn't check the approval. Try again."));
  });

  it.each([
    ['sign-in', medusa({}, () => { throw new TypeError('Failed to fetch'); })],
    ['/me', medusa(() => { throw new TypeError('Failed to fetch'); })],
  ])('is offline when the %s request cannot reach the backend', async (_step, fetch) => {
    await expect(request('mia@store.test', 'pw', fetch)).rejects.toMatchObject({ code: 'offline' });
  });

  it.each([[{ user: {} }], [{}]])('fails without a user id from /me (%j)', async (me) => {
    await expect(request('mia@store.test', 'pw', medusa(me))).rejects.toMatchObject({ code: 'failed' });
  });

  it('gives up as offline after APPROVAL_TIMEOUT_MS when the network never answers, aborting the request', async () => {
    vi.useFakeTimers();
    try {
      const fetch = hung();
      const result = request('mia@store.test', 'pw', fetch).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(APPROVAL_TIMEOUT_MS - 1);
      expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await result).toMatchObject({ code: 'offline' });
      expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it('a Cancel (the caller\'s signal) aborts the request and rejects as cancelled at once', async () => {
    const fetch = hung();
    const controller = new AbortController();
    const result = request('mia@store.test', 'pw', fetch, { signal: controller.signal }).catch((error: unknown) => error);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    controller.abort();
    expect(await result).toMatchObject({ code: 'cancelled' });
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });

  // The sign-in's two short reads, each with its own 3-second signal. The connector's own read of /info comes first.
  const reads = [["whether this login may use the POS", '/tally/v1/info', 2], ["the cashier's name", '/admin/users/me', 1]] as const;
  /** The store, where the nth request to `path` never answers: only its signal ends it. */
  const hungRead = (path: string, nth: number) => {
    const store = medusa({ user: { id: 'user_mgr', first_name: 'Mia' } });
    const signals: AbortSignal[] = [];
    let seen = 0;
    const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (new URL(String(url)).pathname !== path || ++seen !== nth) return store(url, init);
      const signal = init!.signal!;
      signals.push(signal);
      return new Promise<Response>((_resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); });
    });
    return { fetch, signals };
  };

  it.each(reads)('ends the read of %s at its own 3 seconds and goes on', async (_read, path, nth) => {
    vi.useFakeTimers();
    try {
      const { fetch, signals } = hungRead(path, nth);
      const result = request('mia@store.test', 'pw', fetch);
      await vi.advanceTimersByTimeAsync(2999);
      expect(signals.map((signal) => signal.aborted)).toEqual([false]);
      await vi.advanceTimersByTimeAsync(1);
      expect(signals[0].aborted).toBe(true);
      await expect(result).resolves.toEqual({ approvedBy: 'user_mgr', approvedByName: 'Mia' });
    } finally { vi.useRealTimers(); }
  });

  it.each(reads)('a Cancel during the read of %s ends it and rejects as cancelled', async (_read, path, nth) => {
    const { fetch, signals } = hungRead(path, nth);
    const controller = new AbortController();
    const result = request('mia@store.test', 'pw', fetch, { signal: controller.signal }).catch((error: unknown) => error);
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    expect(signals[0].aborted).toBe(false);
    controller.abort();
    expect(signals[0].aborted).toBe(true);
    expect(await result).toMatchObject({ code: 'cancelled' });
  });

  it('a request that starts after its own signal or the approval has ended is aborted at once', async () => {
    const cancelled = medusa({});
    await expect(request('mia@store.test', 'pw', cancelled, { signal: AbortSignal.abort() })).rejects.toMatchObject({ code: 'cancelled' });
    expect(cancelled.mock.calls[0][1]?.signal?.aborted).toBe(true);
    vi.useFakeTimers();
    try {
      // The sign-in gives up after 15 seconds; its answer at 16 still makes the connector read /info with the ended signal.
      const late = medusa({}, () => new Promise((resolve) => { setTimeout(() => resolve(json({ token: 'late' })), 16_000); }));
      const result = request('mia@store.test', 'pw', late, { timeoutMs: 20_000 }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(16_000);
      expect(await result).toMatchObject({ code: 'failed' });
      expect(late.mock.calls.map(([url, init]) => [new URL(String(url)).pathname, init?.signal?.aborted]))
        .toEqual([['/auth/user/emailpass', true], ['/tally/v1/info', true]]);
    } finally { vi.useRealTimers(); }
  });
});

describe('requestStoreApproval', () => {
  const ask = { sessionId: 'sess_1', variance: { cash: -1200 }, email: 'mia@store.test', password: 'secret-pw' };
  const route = (answer: () => Response | Promise<Response>) => vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => answer());
  const proof = { approval: 'proof-abc', approvedBy: 'user_mgr', approvedByName: 'Mia Manager', expiresAt: '2026-11-10T19:00:00.000Z' };
  const storeRequest = (fetch: ReturnType<typeof route>, options: { signal?: AbortSignal; timeoutMs?: number } = {}) =>
    requestStoreApproval(`${baseUrl}/`, 'cashier-token', ask, { fetchImpl: fetch as unknown as typeof globalThis.fetch, ...options });

  it("posts the session, variance and credentials to the approval route with the cashier's token", async () => {
    const fetch = route(() => json(proof));
    await expect(storeRequest(fetch)).resolves.toEqual(proof);
    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0];
    expect(String(url)).toBe(`${baseUrl}/tally/v1/register-approvals`);
    expect(String(url)).not.toContain('secret-pw');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toStrictEqual(ask);
    const headers = new Headers(init?.headers);
    expect(headers.get('Authorization')).toBe('Bearer cashier-token');
    expect(headers.get('Content-Type')).toBe('application/json');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  const failed = "Couldn't check the approval. Try again.";
  it.each([
    [401, { code: 'approval_invalid_credentials', message: "The manager's email or password is not correct." }, 'invalid', "That email and password didn't work."],
    [401, { code: 'approval_mfa_unsupported', message: 'Needs a second step.' }, 'failed', 'Needs a second step.'],
    [403, { code: 'approval_forbidden', message: "This user can't approve register variances." }, 'failed', "This user can't approve register variances."],
    [409, { code: 'approval_session_unknown', message: 'This register session is not known to the store.' }, 'failed', 'This register session is not known to the store.'],
    [409, { code: 'approval_session_closed', message: 'This register session is already closed.' }, 'failed', 'This register session is already closed.'],
    [429, { code: 'approval_rate_limited', message: 'Too many failed approvals.' }, 'failed', 'Too many failed approvals.'],
    [403, { code: 'approval_forbidden' }, 'failed', failed],
    [429, { code: 'approval_rate_limited', message: 42 }, 'failed', failed],
    [400, { code: 'invalid_payload', message: 'sessionId: expected a string' }, 'failed', failed],
    [401, { message: 'Unauthorized' }, 'failed', failed],
    [500, { code: 'unknown_error', message: 'An unknown error occurred.' }, 'failed', failed],
  ])("maps each refusal code to the dialog's message (%i %j)", async (status, body, code, message) => {
    await expect(storeRequest(route(() => json(body, status)))).rejects.toEqual(new ApprovalError(code as ApprovalError['code'], message));
  });

  it('maps a network failure to offline', async () => {
    await expect(storeRequest(route(() => { throw new TypeError('Failed to fetch'); }))).rejects.toMatchObject({ code: 'offline' });
  });

  it.each([
    [{ approvedBy: 'user_mgr', approvedByName: 'Mia' }], [{ approval: 'proof-abc', approvedByName: 'Mia' }],
    [{ approval: '', approvedBy: 'user_mgr' }], [{ approval: 'proof-abc', approvedBy: 7 }], [null], ['not an object'],
  ])('a malformed approval answer fails (%j)', async (body) => {
    await expect(storeRequest(route(() => json(body)))).rejects.toEqual(new ApprovalError('failed', failed));
  });

  it('cancel aborts the request', async () => {
    const fetch = route(() => new Promise<Response>(() => {}));
    const controller = new AbortController();
    const result = storeRequest(fetch, { signal: controller.signal }).catch((error: unknown) => error);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    controller.abort();
    expect(await result).toMatchObject({ code: 'cancelled' });
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });

  it('a request that never answers fails as offline', async () => {
    vi.useFakeTimers();
    try {
      const fetch = route(() => new Promise<Response>(() => {}));
      const result = storeRequest(fetch).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(APPROVAL_TIMEOUT_MS - 1);
      expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await result).toMatchObject({ code: 'offline' });
      expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
    } finally { vi.useRealTimers(); }
  });
});

describe('requestDeviceClearApproval', () => {
  const credentials = { email: 'mia@store.test', password: 'secret-pw' };
  const route = (answer: () => Response | Promise<Response>) => vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => answer());
  const approved = { approvedBy: 'user_mgr', approvedByName: 'Mia Manager', expiresAt: '2026-11-19T10:00:00.000Z' };
  const clearRequest = (fetch: ReturnType<typeof route>) =>
    requestDeviceClearApproval(`${baseUrl}/`, 'cashier-token', credentials, { fetchImpl: fetch as unknown as typeof globalThis.fetch });

  it("posts the manager's credentials to the device-clear route with the cashier's token", async () => {
    const fetch = route(() => json(approved));
    await expect(clearRequest(fetch)).resolves.toEqual(approved);
    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0];
    expect(String(url)).toBe(`${baseUrl}/tally/v1/device-clear-approvals`);
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toStrictEqual(credentials);
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer cashier-token');
    expect(new Headers(init?.headers).get('Content-Type')).toBe('application/json');
  });

  it.each([
    [400, { code: 'invalid_payload', message: 'email: expected a string' }, 'failed', 'email: expected a string'],
    [401, { code: 'approval_mfa_unsupported', message: 'Needs a second step.' }, 'failed', 'Needs a second step.'],
    [403, { code: 'approval_forbidden', message: "This user can't approve clearing a device." }, 'failed', "This user can't approve clearing a device."],
    [429, { code: 'approval_rate_limited', message: 'Too many failed approvals.' }, 'failed', 'Too many failed approvals.'],
    [401, { code: 'approval_invalid_credentials', message: 'Not correct.' }, 'invalid', "That email and password didn't work."],
    [404, { message: 'Cannot POST /tally/v1/device-clear-approvals' }, 'unsupported', "This store's MedusaPOS plugin can't approve clearing a device yet. Update the plugin on the store."],
    [500, { code: 'unknown_error', message: 'An unknown error occurred.' }, 'failed', "Couldn't check the approval. Try again."],
  ])('maps each refusal (%i %j)', async (status, body, code, message) => {
    await expect(clearRequest(route(() => json(body, status)))).rejects.toEqual(new ApprovalError(code as ApprovalError['code'], message));
  });

  it('maps a network failure to offline', async () => {
    await expect(clearRequest(route(() => { throw new TypeError('Failed to fetch'); }))).rejects.toMatchObject({ code: 'offline' });
  });
});

describe('requestReleaseApproval', () => {
  const credentials = { email: 'manager@store.test', password: 'secret' };
  const request = (fetchImpl: typeof fetch) => requestReleaseApproval(baseUrl + '/', 'cashier-token', credentials, { fetchImpl });

  it('posts the credentials with the cashier token and returns only the approver', async () => {
    const manager = { approvedBy: 'mgr', approvedByName: 'Manager' };
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(json({ ...manager, expiresAt: 'tomorrow' }));
    await expect(request(fetchImpl)).resolves.toStrictEqual(manager);
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(baseUrl + '/tally/v1/release-approvals', expect.objectContaining({
      method: 'POST', headers: expect.objectContaining({ Authorization: 'Bearer cashier-token', 'Content-Type': 'application/json' }),
      body: JSON.stringify(credentials),
    }));
  });

  it.each([
    [400, 'invalid_payload', 'failed', 'Store refusal'],
    [401, 'approval_invalid_credentials', 'invalid', "That email and password didn't work."],
    [401, 'approval_mfa_unsupported', 'failed', 'Store refusal'],
    [403, 'approval_forbidden', 'failed', 'Store refusal'],
    [429, 'approval_rate_limited', 'failed', 'Store refusal'],
    [404, '', 'unsupported', "This store's MedusaPOS plugin can't approve a release yet. Update the plugin on the store."],
    [500, 'unknown', 'failed', "Couldn't check the approval. Try again."],
  ] as const)('maps %i %s', async (status, code, error, message) => {
    await expect(request(async () => json({ code, message: 'Store refusal' }, status))).rejects.toMatchObject({ code: error, message });
  });
});

describe('the approver names', () => {
  it('keeps ids and names per backend, replacing a repeat', () => {
    const storage = memoryStorage();
    rememberApprover(storage, baseUrl, 'user_mgr', 'Mia');
    rememberApprover(storage, baseUrl, 'user_owner', 'Olly Owner');
    rememberApprover(storage, baseUrl, 'user_mgr', 'Mia Manager');
    expect(loadApprovers(storage, baseUrl)).toEqual({ user_owner: 'Olly Owner', user_mgr: 'Mia Manager' });
    expect(loadApprovers(storage, 'https://other.test')).toEqual({});
    expect([...storage.data.keys()]).toEqual([`medusapos.approvers.${baseUrl}`]);
  });

  it.each(['not json', '[1]', '{"user_mgr": 5}'])('reads a corrupt entry (%j) as no names', (value) => {
    const storage = memoryStorage();
    storage.setItem(`medusapos.approvers.${baseUrl}`, value);
    expect(loadApprovers(storage, baseUrl)).toEqual({});
  });
});
