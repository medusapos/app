import { useEffect, useState } from 'react';
import type { RxCollection } from 'rxdb';
import { createRequestMetrics, meteredFetch, persistRequestMetrics, type RequestMetrics, type RequestMetricsBucket } from '@tallyui/database';
import type { PosOrder } from '@tallyui/pos';
import { requestMetricsOf } from './order-store';

// One counter per store base URL (no trailing slash), made on first ask; its keys are the URLs metering counts.
const metricsByBase = new Map<string, RequestMetrics>();
// Marks a fetch target already wrapped, so a second install leaves it alone.
const INSTALLED = Symbol('request-metering');
// useRequestMetrics' answer without a store: one array, so a render without one never sees a new value.
const NO_BUCKETS: RequestMetricsBucket[] = [];

// Bases whose live counter already took its stored counts: TU hydrate sums, and the live counter outlives a persistence start.
const hydratedBases = new Set<string>();

const normalise = (baseUrl: string) => baseUrl.replace(/\/+$/, '');

/** This store's request counter (TallyUI hourly buckets). Asking also registers the store for metering. */
export function requestMetricsFor(baseUrl: string): RequestMetrics {
  const base = normalise(baseUrl);
  let metrics = metricsByBase.get(base);
  if (!metrics) metricsByBase.set(base, metrics = createRequestMetrics());
  return metrics;
}

const urlOf = (input: unknown): string | undefined => {
  if (typeof input === 'string') return input;
  const request = input as { url?: unknown; href?: unknown } | null | undefined;
  if (typeof request?.url === 'string') return request.url;
  return typeof request?.href === 'string' ? request.href : undefined;
};

/** The longest registered base URL the request is under (followed by `/`, `?` or nothing), or undefined. */
function registeredBaseOf(url: string): string | undefined {
  let best: string | undefined;
  for (const base of metricsByBase.keys()) {
    const next = url.charAt(base.length);
    if (url.startsWith(base) && (next === '' || next === '/' || next === '?') && base.length > (best?.length ?? -1)) best = base;
  }
  return best;
}

/** Wraps `target.fetch` once: requests to a registered store are counted; every other request passes straight through. */
export function installRequestMetering(target: { fetch: typeof fetch } = globalThis): void {
  const marked = target as { fetch: typeof fetch; [INSTALLED]?: true };
  if (marked[INSTALLED]) return;
  marked[INSTALLED] = true;
  const original = target.fetch;
  const metered = new Map<string, typeof fetch>();
  target.fetch = function (this: unknown, ...args: Parameters<typeof fetch>) {
    const url = urlOf(args[0]);
    const base = url === undefined ? undefined : registeredBaseOf(url);
    if (base === undefined) return original.apply(this, args);
    let fetcher = metered.get(base);
    if (!fetcher) metered.set(base, fetcher = meteredFetch(original, requestMetricsFor(base)));
    return fetcher(...args);
  } as typeof fetch;
}

/** Keeps this store's counts in its order database (`request_metrics`) while mounted: hydrates, saves every 5 minutes, saves on stop. */
export function useRequestMetricsPersistence(baseUrl: string | undefined, orders: RxCollection<PosOrder> | null): void {
  useEffect(() => {
    const collection = baseUrl && orders ? requestMetricsOf(orders) : undefined;
    if (!baseUrl || !collection) return;
    const base = normalise(baseUrl);
    const metrics = requestMetricsFor(base);
    const first = !hydratedBases.has(base);
    hydratedBases.add(base); // before persistRequestMetrics reads storage
    const persistence = persistRequestMetrics(first ? metrics : { ...metrics, hydrate: () => {} }, collection);
    return () => { persistence.stop().catch((error) => console.warn('Request metrics were not saved on close:', error)); };
  }, [baseUrl, orders]);
}

/** This store's hourly request buckets, live; [] without a store. */
export function useRequestMetrics(baseUrl: string | undefined): RequestMetricsBucket[] {
  const [seen, setSeen] = useState<{ baseUrl: string; buckets: RequestMetricsBucket[] } | null>(null);
  useEffect(() => {
    if (!baseUrl) return;
    const subscription = requestMetricsFor(baseUrl).buckets$.subscribe((buckets) => setSeen({ baseUrl, buckets }));
    return () => subscription.unsubscribe();
  }, [baseUrl]);
  return baseUrl && seen?.baseUrl === baseUrl ? seen.buckets : NO_BUCKETS;
}
