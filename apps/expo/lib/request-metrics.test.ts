// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { addRxPlugin, createRxDatabase, randomToken, type RxCollection, type RxDatabase } from 'rxdb';
import { RxDBDevModePlugin } from 'rxdb/plugins/dev-mode';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateAjvStorage } from 'rxdb/plugins/validate-ajv';
import { addRequestMetricsCollection, createRequestMetrics, persistRequestMetrics, REQUEST_METRICS_HOUR_MS, type RequestMetricsCollection } from '@tallyui/database';
import type { PosOrder } from '@tallyui/pos';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installRequestMetering, requestMetricsFor, useRequestMetrics, useRequestMetricsPersistence } from './request-metrics';

addRxPlugin(RxDBDevModePlugin);

const opened: RxDatabase[] = [];
// Requests are stored per hour, so a run across the full hour would split them over two rows. Only the clock stands still; timers run.
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-01T12:30:00Z') }); });
afterEach(async () => {
  await Promise.all(opened.splice(0).map((db) => db.close()));
  vi.useRealTimers();
});

// The registry is module-wide, so every test meters its own store.
let stores = 0;
const freshBase = () => `https://s${++stores}.test`;

function fakeTarget(respond: () => Promise<Response>) {
  const original = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) => respond());
  const target = { fetch: original as unknown as typeof fetch };
  installRequestMetering(target);
  return { target, original };
}

describe('installRequestMetering', () => {
  it.each([
    ['string', (base: string) => `${base}/store/products`],
    ['URL', (base: string) => new URL(`${base}/store/products`)],
    ['Request', (base: string) => new Request(`${base}/store/products`)],
  ])('meters a %s request to a registered store and hands back the very response', async (_kind, inputFor) => {
    const base = freshBase();
    requestMetricsFor(base);
    const response = new Response('x', { status: 200, headers: { 'Content-Length': '42' } });
    const { target, original } = fakeTarget(async () => response);
    const input = inputFor(base);
    await expect(target.fetch(input)).resolves.toBe(response);
    expect(original).toHaveBeenCalledTimes(1);
    expect(original.mock.calls[0][0]).toBe(input);
    expect(requestMetricsFor(base).buckets()).toMatchObject([{ requests: 1, bytes: 42, errors: 0 }]);
  });

  it('passes other hosts, and a look-alike host, straight through with the same arguments and records nothing', async () => {
    const base = freshBase();
    requestMetricsFor(base);
    const response = new Response('x');
    const { target, original } = fakeTarget(async () => response);
    const init = { method: 'POST' };
    for (const url of ['https://other.test/x', `${base}.evil/x`, '/relative']) {
      await expect(target.fetch(url, init)).resolves.toBe(response);
      expect(original.mock.lastCall).toEqual([url, init]);
      expect(original.mock.contexts.at(-1)).toBe(target);
    }
    expect(requestMetricsFor(base).buckets()).toEqual([]);
  });

  it('counts a 500 as an error, a 304 as none, and rethrows the original rejection itself', async () => {
    const base = freshBase();
    requestMetricsFor(base);
    let next: () => Promise<Response> = async () => new Response('x', { status: 500 });
    const { target } = fakeTarget(() => next());
    await target.fetch(`${base}/a`);
    expect(requestMetricsFor(base).buckets()).toMatchObject([{ requests: 1, errors: 1 }]);
    next = async () => new Response(null, { status: 304 });
    await target.fetch(`${base}/a`);
    expect(requestMetricsFor(base).buckets()).toMatchObject([{ requests: 2, errors: 1 }]);
    const aborted = new DOMException('stopped', 'AbortError');
    next = () => Promise.reject(aborted);
    await expect(target.fetch(`${base}/a`)).rejects.toBe(aborted);
    expect(requestMetricsFor(base).buckets()).toMatchObject([{ requests: 3, errors: 1 }]);
    const offline = new TypeError('Failed to fetch');
    next = () => Promise.reject(offline);
    await expect(target.fetch(`${base}/a`)).rejects.toBe(offline);
    expect(requestMetricsFor(base).buckets()).toMatchObject([{ requests: 4, errors: 2 }]);
  });

  it('wraps a target once when installed twice', async () => {
    const base = freshBase();
    requestMetricsFor(base);
    const { target, original } = fakeTarget(async () => new Response('x'));
    const wrapped = target.fetch;
    installRequestMetering(target);
    expect(target.fetch).toBe(wrapped);
    await target.fetch(`${base}/x`);
    expect(original).toHaveBeenCalledTimes(1);
    expect(requestMetricsFor(base).buckets()).toMatchObject([{ requests: 1 }]);
  });

  it('passes a relative URL straight through with the same arguments and counts nothing', async () => {
    const base = freshBase();
    requestMetricsFor(base);
    const response = new Response('x');
    const { target, original } = fakeTarget(async () => response);
    const init = { method: 'GET' };
    await expect(target.fetch('/local', init)).resolves.toBe(response);
    expect(original.mock.lastCall).toEqual(['/local', init]);
    expect(requestMetricsFor(base).buckets()).toEqual([]);
  });

  it('leaves a target without fetch alone, and wraps it once a fetch is assigned', async () => {
    const base = freshBase();
    requestMetricsFor(base);
    const target = {} as { fetch: typeof fetch };
    installRequestMetering(target);
    expect('fetch' in target).toBe(false);
    const original = vi.fn(async () => new Response('x'));
    target.fetch = original as unknown as typeof fetch;
    installRequestMetering(target);
    expect(target.fetch).not.toBe(original);
    await target.fetch(`${base}/x`);
    expect(original).toHaveBeenCalledTimes(1);
    expect(requestMetricsFor(base).buckets()).toMatchObject([{ requests: 1 }]);
  });
});

describe('requestMetricsFor', () => {
  it('gives a base URL with and without a trailing slash one metrics object', () => {
    const base = freshBase();
    expect(requestMetricsFor(`${base}/`)).toBe(requestMetricsFor(base));
  });

  it('gives a typed host case and default port one canonical store, and counts its requests however they are written', async () => {
    const metrics = requestMetricsFor('https://Store.Example.com:443/');
    expect(requestMetricsFor('https://store.example.com')).toBe(metrics);
    const { target } = fakeTarget(async () => new Response('x'));
    await target.fetch(new URL('https://STORE.example.com/tally/v1/info'));
    await target.fetch('https://STORE.example.com:443/tally/v1/info');
    expect(metrics.buckets()).toMatchObject([{ requests: 2 }]);
  });
});

describe('useRequestMetricsPersistence', () => {
  it('saves the counts on unmount, and a fresh counter hydrates them back', async () => {
    const db = await createRxDatabase({ name: `metrics${randomToken(8)}`, storage: wrappedValidateAjvStorage({ storage: getRxStorageMemory() }) });
    opened.push(db);
    const collection = await addRequestMetricsCollection(db);
    const orders = { database: { collections: { request_metrics: collection } } } as unknown as RxCollection<PosOrder>;
    const base = freshBase();
    const { unmount } = renderHook(() => useRequestMetricsPersistence(base, orders));
    const { target } = fakeTarget(async () => new Response('x'));
    await target.fetch(`${base}/x`);
    unmount();
    await waitFor(async () => expect(await collection.count().exec()).toBe(1));
    const fresh = createRequestMetrics();
    const persistence = persistRequestMetrics(fresh, collection);
    await persistence.ready;
    await persistence.stop();
    expect(fresh.buckets()).toMatchObject([{ requests: 1 }]);
  });

  async function ordersWithCollection() {
    const db = await createRxDatabase({ name: `metrics${randomToken(8)}`, storage: wrappedValidateAjvStorage({ storage: getRxStorageMemory() }) });
    opened.push(db);
    const collection = await addRequestMetricsCollection(db);
    return { collection, orders: { database: { collections: { request_metrics: collection } } } as unknown as RxCollection<PosOrder> };
  }

  it('a remount on the same collection does not double the counts', async () => {
    const { collection, orders } = await ordersWithCollection();
    const base = freshBase();
    const { target } = fakeTarget(async () => new Response('x'));
    requestMetricsFor(base);
    await target.fetch(`${base}/x`);
    renderHook(() => useRequestMetricsPersistence(base, orders)).unmount();
    await waitFor(async () => expect(await collection.count().exec()).toBe(1));
    const second = renderHook(() => useRequestMetricsPersistence(base, orders));
    await new Promise((resolve) => setTimeout(resolve, 50));
    second.unmount();
    await waitFor(async () => expect((await collection.find().exec()).map((row) => row.toJSON().requests)).toEqual([1]));
    expect(requestMetricsFor(base).buckets()[0].requests).toBe(1);
  });

  it('a trailing slash is the same store', async () => {
    const { collection, orders } = await ordersWithCollection();
    const base = freshBase();
    const { target } = fakeTarget(async () => new Response('x'));
    const first = renderHook(() => useRequestMetricsPersistence(base, orders));
    await target.fetch(`${base}/x`);
    first.unmount();
    await waitFor(async () => expect(await collection.count().exec()).toBe(1));
    const second = renderHook(() => useRequestMetricsPersistence(`${base}/`, orders));
    await new Promise((resolve) => setTimeout(resolve, 50));
    second.unmount();
    await waitFor(async () => expect((await collection.find().exec()).map((row) => row.toJSON().requests)).toEqual([1]));
    expect(requestMetricsFor(base).buckets()[0].requests).toBe(1);
  });

  const storedRequests = async (collection: RequestMetricsCollection) => (await collection.find().exec()).map((row) => row.toJSON().requests);
  const liveRequests = (base: string) => requestMetricsFor(base).buckets()[0]?.requests;
  async function storeHour(collection: RequestMetricsCollection, requests: number) {
    const hourStartMs = Math.floor(Date.now() / REQUEST_METRICS_HOUR_MS) * REQUEST_METRICS_HOUR_MS;
    await collection.insert({ hour: String(hourStartMs), hourStartMs, requests, bytes: 0, durationTotalMs: 0, durationCount: requests, errors: 0 });
  }

  it('a remount takes a higher count another writer stored meanwhile, and never writes its lower one over it', async () => {
    const { collection, orders } = await ordersWithCollection();
    const base = freshBase();
    const { target } = fakeTarget(async () => new Response('x'));
    const first = renderHook(() => useRequestMetricsPersistence(base, orders));
    await target.fetch(`${base}/x`);
    await target.fetch(`${base}/x`);
    first.unmount();
    await waitFor(async () => expect(await storedRequests(collection)).toEqual([2]));
    const row = (await collection.find().exec())[0].toJSON();
    await collection.upsert({ ...row, requests: 9 }); // tab B saved the same hour
    const second = renderHook(() => useRequestMetricsPersistence(base, orders));
    await waitFor(() => expect(liveRequests(base)).toBe(9));
    second.unmount();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await storedRequests(collection)).toEqual([9]);
    expect(liveRequests(base)).toBe(9);
  });

  it('a failed first read leaves the store unhydrated, so the next start takes the stored rows in full', async () => {
    const { collection, orders } = await ordersWithCollection();
    await storeHour(collection, 5);
    const base = freshBase();
    const { target } = fakeTarget(async () => new Response('x'));
    vi.spyOn(collection, 'find').mockImplementationOnce(() => ({ exec: () => Promise.reject(new Error('closing')) }) as never);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const first = renderHook(() => useRequestMetricsPersistence(base, orders));
    await target.fetch(`${base}/x`);
    first.unmount();
    await waitFor(() => expect(warn).toHaveBeenCalled());
    warn.mockRestore();
    const second = renderHook(() => useRequestMetricsPersistence(base, orders));
    await waitFor(() => expect(liveRequests(base)).toBe(6));
    second.unmount();
    await waitFor(async () => expect(await storedRequests(collection)).toEqual([6]));
    expect(liveRequests(base)).toBe(6);
  });

  it('a remount after more requests still does not double the stored hour', async () => {
    const { collection, orders } = await ordersWithCollection();
    await storeHour(collection, 4);
    const base = freshBase();
    const { target } = fakeTarget(async () => new Response('x'));
    const first = renderHook(() => useRequestMetricsPersistence(base, orders));
    await waitFor(() => expect(liveRequests(base)).toBe(4));
    await target.fetch(`${base}/x`);
    first.unmount();
    await waitFor(async () => expect(await storedRequests(collection)).toEqual([5]));
    const second = renderHook(() => useRequestMetricsPersistence(base, orders));
    await new Promise((resolve) => setTimeout(resolve, 50));
    await target.fetch(`${base}/x`);
    second.unmount();
    await waitFor(async () => expect(await storedRequests(collection)).toEqual([6]));
    expect(liveRequests(base)).toBe(6);
  });
});

describe('useRequestMetrics', () => {
  it('re-renders with the new bucket after a request', async () => {
    const base = freshBase();
    const { result } = renderHook(() => useRequestMetrics(base));
    expect(result.current).toEqual([]);
    const { target } = fakeTarget(async () => new Response('x'));
    await act(async () => { await target.fetch(`${base}/x`); });
    await waitFor(() => expect(result.current).toMatchObject([{ requests: 1 }]));
  });

  it('is [] without a store', () => {
    expect(renderHook(() => useRequestMetrics(undefined)).result.current).toEqual([]);
  });
});
