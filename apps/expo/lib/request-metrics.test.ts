// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { addRxPlugin, createRxDatabase, randomToken, type RxCollection, type RxDatabase } from 'rxdb';
import { RxDBDevModePlugin } from 'rxdb/plugins/dev-mode';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateAjvStorage } from 'rxdb/plugins/validate-ajv';
import { addRequestMetricsCollection, createRequestMetrics, persistRequestMetrics } from '@tallyui/database';
import type { PosOrder } from '@tallyui/pos';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installRequestMetering, requestMetricsFor, useRequestMetrics, useRequestMetricsPersistence } from './request-metrics';

addRxPlugin(RxDBDevModePlugin);

const opened: RxDatabase[] = [];
afterEach(async () => { await Promise.all(opened.splice(0).map((db) => db.close())); });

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
});

describe('requestMetricsFor', () => {
  it('gives a base URL with and without a trailing slash one metrics object', () => {
    const base = freshBase();
    expect(requestMetricsFor(`${base}/`)).toBe(requestMetricsFor(base));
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
