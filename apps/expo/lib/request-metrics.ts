import { useEffect, useState } from 'react';
import type { RxCollection } from 'rxdb';
import {
  createRequestMetrics, isRequestMetricsBucket, meteredFetch, persistRequestMetrics, type RequestMetrics, type RequestMetricsBucket,
} from '@tallyui/database';
import type { PosOrder } from '@tallyui/pos';
import { requestMetricsOf } from './order-store';

// One counter per store base URL (no trailing slash), made on first ask; its keys are the URLs metering counts.
const metricsByBase = new Map<string, RequestMetrics>();
// Marks a fetch target already wrapped, so a second install leaves it alone.
const INSTALLED = Symbol('request-metering');
// useRequestMetrics' answer without a store: one array, so a render without one never sees a new value.
const NO_BUCKETS: RequestMetricsBucket[] = [];

// Bases whose live counter took its stored rows in this page. Marked only when the rows arrive, so a failed read retries in full.
const hydratedBases = new Set<string>();
// The bucket fields TU hydrate adds onto the live bucket of the same hour.
const ADDITIVE = ['requests', 'bytes', 'durationTotalMs', 'durationCount', 'errors'] as const;

// A URL's canonical form (lower-case host, default port dropped) when it parses; otherwise the string as given. Never throws.
const canonical = (url: string) => { try { return new URL(url).href; } catch { return url; } };
const normalise = (baseUrl: string) => canonical(baseUrl).replace(/\/+$/, '');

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
  if (marked[INSTALLED] || typeof target.fetch !== 'function') return;
  marked[INSTALLED] = true;
  const original = target.fetch;
  const metered = new Map<string, typeof fetch>();
  target.fetch = function (this: unknown, ...args: Parameters<typeof fetch>) {
    const url = urlOf(args[0]);
    const base = url === undefined ? undefined : registeredBaseOf(canonical(url));
    if (base === undefined) return original.apply(this, args);
    let fetcher = metered.get(base);
    if (!fetcher) metered.set(base, fetcher = meteredFetch(original, requestMetricsFor(base)));
    return fetcher(...args);
  } as typeof fetch;
}

/** Each stored hour's shortfall against live (max(0, stored − live) per additive field, load as stored); hours live covers are dropped. */
function shortfall(rows: unknown, live: RequestMetricsBucket[]): RequestMetricsBucket[] {
  const liveByHour = new Map(live.map((bucket) => [bucket.hourStartMs, bucket]));
  return (Array.isArray(rows) ? rows : []).filter(isRequestMetricsBucket).flatMap((row) => {
    const have = liveByHour.get(row.hourStartMs);
    const missing = { ...row };
    for (const key of ADDITIVE) missing[key] = Math.max(0, row[key] - (have?.[key] ?? 0));
    const raisesLoad = row.loadMax !== undefined && (have?.loadMax === undefined || row.loadMax > have.loadMax);
    return ADDITIVE.some((key) => missing[key] > 0) || raisesLoad ? [missing] : [];
  });
}

/** Keeps this store's counts in its order database (`request_metrics`) while mounted: hydrates, saves every 5 minutes, saves on stop. */
export function useRequestMetricsPersistence(baseUrl: string | undefined, orders: RxCollection<PosOrder> | null): void {
  useEffect(() => {
    const collection = baseUrl && orders ? requestMetricsOf(orders) : undefined;
    if (!baseUrl || !collection) return;
    const base = normalise(baseUrl);
    const metrics = requestMetricsFor(base);
    // Decided when the rows arrive (TU calls hydrate only after find succeeds): the page's first take adds them all, a later
    // start only what live lacks, so a save never lowers a stored hour another writer raised and a remount never doubles one.
    const hydrate = (rows: unknown) => {
      if (hydratedBases.has(base)) return metrics.hydrate(shortfall(rows, metrics.buckets()));
      metrics.hydrate(rows);
      hydratedBases.add(base);
    };
    const persistence = persistRequestMetrics({ ...metrics, hydrate }, collection);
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
