import { REQUEST_METRICS_HOUR_MS as HOUR, type RequestMetricsBucket } from '@tallyui/database';

export type UptimeCell = { hourStartMs: number; state: 'running' | 'errors' | 'closed'; requests: number; errors: number };

export function hourStart(atMs: number): number {
  return Math.floor(atMs / HOUR) * HOUR;
}

export function uptimeCells(buckets: RequestMetricsBucket[], now: number, count = 24): UptimeCell[] {
  const end = hourStart(now);
  const byHour = new Map(buckets.map((bucket) => [bucket.hourStartMs, bucket]));
  return Array.from({ length: count }, (_, index) => {
    const hourStartMs = end - (count - 1 - index) * HOUR;
    const { requests = 0, errors = 0 } = byHour.get(hourStartMs) ?? {};
    return { hourStartMs, requests, errors, state: requests === 0 ? 'closed' : errors > 0 ? 'errors' : 'running' };
  });
}

export function summarizeLast24h(buckets: RequestMetricsBucket[], now: number) {
  const end = hourStart(now);
  let requests = 0, bytes = 0, durationTotalMs = 0, durationCount = 0;
  for (const bucket of buckets) {
    if (bucket.hourStartMs <= end - 24 * HOUR || bucket.hourStartMs > end) continue;
    requests += bucket.requests;
    bytes += bucket.bytes;
    durationTotalMs += bucket.durationTotalMs;
    durationCount += bucket.durationCount;
  }
  return { requests, bytes, typicalMs: durationCount ? Math.round(durationTotalMs / durationCount) : null };
}

export function summaryText({ requests, bytes, typicalMs }: { requests: number; bytes: number; typicalMs: number | null }): string {
  if (requests === 0) return '— no history yet. These numbers fill in as this till runs.';
  const summary = `— last 24 h: ${requests.toLocaleString('en-US')} requests · ${(bytes / 1_048_576).toFixed(1)} MB`;
  return typicalMs === null ? summary : `${summary} · typical response ${typicalMs} ms`;
}

export function performanceStatus(cells: UptimeCell[], attention: boolean): 'normal' | 'attention' {
  return attention || cells[cells.length - 1]?.state === 'errors' ? 'attention' : 'normal';
}
