import { describe, expect, it, vi } from 'vitest';
import {
  CASH_ROUNDING_REFUND_PLUGIN_CONTRACT, CLOSURE_FLOAT_PLUGIN_CONTRACT,
  CARD_READERS_PLUGIN_CONTRACT, COUPON_LIST_PLUGIN_CONTRACT, CURRENT_PLUGIN_CONTRACT, DEVICE_CLEAR_PLUGIN_CONTRACT,
  MIN_PLUGIN_CONTRACT, PARTIAL_REFUND_PLUGIN_CONTRACT, REFUND_LINES_PLUGIN_CONTRACT, REFUND_PLUGIN_CONTRACT,
  PRODUCT_EDIT_PLUGIN_CONTRACT, CLOSURE_RECOUNT_PLUGIN_CONTRACT, COUPON_STATUS_PLUGIN_CONTRACT,
  CLOSURE_STORED_FIGURES_PLUGIN_CONTRACT, FIND_PLUGIN_CONTRACT,
  REFUND_CHECKS_PLUGIN_CONTRACT, REFUND_QUOTE_PLUGIN_CONTRACT,
  ORDER_EDIT_PLUGIN_CONTRACT,
  pluginContractStatus, readPluginContract, readPluginContractVersion, readPluginInfoSummary,
} from '../lib/plugin-contract';
import { authHeaders } from '../lib/pos-connector';

const session = { baseUrl: 'https://store.test', token: 'jwt' };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const fetchReturning = (response: Response) => vi.fn<typeof fetch>().mockResolvedValue(response);

it('CURRENT_PLUGIN_CONTRACT is the newest contract a feature uses', () => {
  expect(CURRENT_PLUGIN_CONTRACT).toBe(37);
  for (const contract of [DEVICE_CLEAR_PLUGIN_CONTRACT, REFUND_PLUGIN_CONTRACT, CARD_READERS_PLUGIN_CONTRACT,
    REFUND_LINES_PLUGIN_CONTRACT, PARTIAL_REFUND_PLUGIN_CONTRACT, COUPON_LIST_PLUGIN_CONTRACT, CLOSURE_FLOAT_PLUGIN_CONTRACT,
    CASH_ROUNDING_REFUND_PLUGIN_CONTRACT, PRODUCT_EDIT_PLUGIN_CONTRACT, CLOSURE_RECOUNT_PLUGIN_CONTRACT, COUPON_STATUS_PLUGIN_CONTRACT,
    CLOSURE_STORED_FIGURES_PLUGIN_CONTRACT, FIND_PLUGIN_CONTRACT, REFUND_CHECKS_PLUGIN_CONTRACT, REFUND_QUOTE_PLUGIN_CONTRACT,
    ORDER_EDIT_PLUGIN_CONTRACT]) {
    expect(CURRENT_PLUGIN_CONTRACT).toBeGreaterThanOrEqual(contract);
  }
});

describe('pluginContractStatus', () => {
  it.each([
    [null, 'unknown'], ['x', 'unknown'], [{}, 'unknown'], [{ contracts: null }, 'unknown'],
    // An info body from a plugin before pluginContract, or with a value that is not a supported integer, is too old.
    [{ contracts: {} }, 'too_old'], [{ contracts: {}, pluginContract: 0 }, 'too_old'], [{ contracts: {}, pluginContract: '1' }, 'too_old'],
    [{ contracts: {}, pluginContract: 1.5 }, 'too_old'], [{ contracts: {}, pluginContract: MIN_PLUGIN_CONTRACT - 1 }, 'too_old'],
    [{ contracts: {}, pluginContract: MIN_PLUGIN_CONTRACT }, 'ok'], [{ contracts: {}, pluginContract: MIN_PLUGIN_CONTRACT + 1 }, 'ok'],
    // A newer plugin (contract 3 adds GET /tally/v1/orders) must not latch "Update required".
    [{ contracts: {}, pluginContract: 3 }, 'ok'],
  ])('%j is %s', (body, expected) => {
    expect(pluginContractStatus(body)).toBe(expected);
  });
});

describe('readPluginContract', () => {
  it('reads GET /tally/v1/info with the session token and passes a current plugin', async () => {
    const fetchImpl = fetchReturning(json({ contracts: { 'order.create': [7] }, pluginContract: MIN_PLUGIN_CONTRACT }));
    expect(await readPluginContract(session, fetchImpl)).toBe('ok');
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith('https://store.test/tally/v1/info',
      expect.objectContaining({ method: 'GET', headers: expect.objectContaining({ Authorization: authHeaders('jwt').Authorization }) }));
  });

  it('reports a plugin without pluginContract as too old', async () => {
    expect(await readPluginContract(session, fetchReturning(json({ contracts: { 'order.create': [7] } })))).toBe('too_old');
  });

  it.each([
    ['a rejected fetch', () => vi.fn<typeof fetch>().mockRejectedValue(new TypeError('Failed to fetch'))],
    ['a 500', () => fetchReturning(json({ contracts: {} }, 500))],
    ['a 403', () => fetchReturning(json({ contracts: {} }, 403))],
    ['a non-JSON 200', () => fetchReturning(new Response('<html>', { status: 200 }))],
  ])('is unknown on %s', async (_label, makeFetch) => {
    expect(await readPluginContract(session, makeFetch())).toBe('unknown');
  });

  it('is unknown when no response arrives within the timeout', async () => {
    const never = vi.fn<typeof fetch>().mockReturnValue(new Promise<Response>(() => {}));
    expect(await readPluginContract(session, never, 20)).toBe('unknown');
  });
});

describe('readPluginContractVersion', () => {
  it.each(['headers', 'body'])('aborts at five seconds while waiting for the %s', async (part) => {
    vi.useFakeTimers();
    try {
      const response = new Response();
      response.json = () => new Promise<never>(() => {});
      const fetchImpl = vi.fn<typeof fetch>(() => new Promise<Response>((resolve) => {
        if (part === 'body') setTimeout(() => resolve(response), 1000);
      }));
      const result = readPluginContractVersion(session, fetchImpl);
      const signal = fetchImpl.mock.calls[0][1]?.signal;
      await vi.advanceTimersByTimeAsync(4999);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signal?.aborted).toBe(true);
      await expect(result).resolves.toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it('does not abort a successful info read after five seconds', async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = fetchReturning(json({ contracts: {}, pluginContract: 2 }));
      await expect(readPluginContractVersion(session, fetchImpl)).resolves.toBe(2);
      await vi.advanceTimersByTimeAsync(5001);
      expect(fetchImpl.mock.calls[0][1]?.signal?.aborted).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it('does not abort after an HTTP error or a rejected fetch', async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = fetchReturning(json({}, 500)).mockRejectedValueOnce(new TypeError('offline'));
      await expect(readPluginContractVersion(session, fetchImpl)).resolves.toBeNull();
      await expect(readPluginContractVersion(session, fetchImpl)).resolves.toBeNull();
      await vi.advanceTimersByTimeAsync(5001);
      expect(fetchImpl.mock.calls.map(([, options]) => options?.signal?.aborted)).toEqual([false, false]);
    } finally { vi.useRealTimers(); }
  });

  it.each(['never ends', 'fails later'])('returns null after five seconds in all when the answer %s', async (when) => {
    vi.useFakeTimers();
    try {
      let fail!: (error: Error) => void;
      const body = new Promise<never>((_, reject) => { fail = reject; });
      const response = new Response();
      response.json = () => body;
      const fetchImpl = vi.fn<typeof fetch>(() => new Promise((resolve) => setTimeout(() => resolve(response), 1000)));
      const answer = vi.fn();
      void readPluginContractVersion(session, fetchImpl).then(answer);
      await vi.advanceTimersByTimeAsync(4999);
      expect(answer).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(answer).toHaveBeenCalledExactlyOnceWith(null);
      if (when === 'fails later') {
        fail(new Error('offline'));
        await vi.advanceTimersByTimeAsync(0);
        expect(answer).toHaveBeenCalledOnce();
      }
    } finally { vi.useRealTimers(); }
  });

  it.each([
    ['a current plugin', () => fetchReturning(json({ contracts: {}, pluginContract: 2 })), 2],
    ['a plugin before pluginContract', () => fetchReturning(json({ contracts: {} })), 0],
    ['a 500', () => fetchReturning(json({ contracts: {}, pluginContract: 2 }, 500)), null],
    ['a rejected fetch', () => vi.fn<typeof fetch>().mockRejectedValue(new TypeError('Failed to fetch')), null],
    ['a body without contracts', () => fetchReturning(json({ pluginContract: 2 })), null],
  ])('reads %s', async (_label, makeFetch, expected) => {
    expect(await readPluginContractVersion(session, makeFetch())).toBe(expected);
  });
});

it('readPluginInfoSummary returns the contract and the trimmed version from one /info read', async () => {
  const fetchImpl = fetchReturning(json({ contracts: {}, pluginContract: 8, pluginVersion: ' 0.3.0 ', medusaVersion: ' 2.21.0 ' }));
  expect(await readPluginInfoSummary(session, fetchImpl)).toEqual({ contract: 8, version: '0.3.0', medusaVersion: '2.21.0' });
  expect(fetchImpl).toHaveBeenCalledExactlyOnceWith('https://store.test/tally/v1/info', expect.anything());
});

it.each([
  { contracts: {}, pluginContract: 8 },
  { contracts: {}, pluginContract: 8, pluginVersion: null, medusaVersion: null },
  { contracts: {}, pluginContract: 8, pluginVersion: 3, medusaVersion: 2 },
  { contracts: {}, pluginContract: 8, pluginVersion: '', medusaVersion: '' },
  { contracts: {}, pluginContract: 8, pluginVersion: ' ', medusaVersion: ' ' },
])('readPluginInfoSummary: a missing, null, numeric or empty pluginVersion or medusaVersion is null', async (body) => {
  expect(await readPluginInfoSummary(session, fetchReturning(json(body)))).toEqual({ contract: 8, version: null, medusaVersion: null });
});

it.each([
  json({ contracts: {}, pluginContract: 8, pluginVersion: '0.3.0', medusaVersion: '2.21.0' }, 500), json({}),
])('readPluginInfoSummary: a failed read or a non-info body gives all null', async (response) => {
  expect(await readPluginInfoSummary(session, fetchReturning(response))).toEqual({ contract: null, version: null, medusaVersion: null });
});
