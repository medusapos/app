import { REQUEST_METRICS_HOUR_MS as HOUR, type RequestMetricsBucket } from '@tallyui/database';
import { expect, it } from 'vitest';
import { hourStart, performanceStatus, summarizeLast24h, summaryText, uptimeCells } from '../lib/performance-summary';

const start = Date.UTC(2026, 11, 2, 9);
const now = start + HOUR / 2;
const bucket = (hoursAgo: number, values: Partial<RequestMetricsBucket> = {}): RequestMetricsBucket => ({
  hourStartMs: start - hoursAgo * HOUR, requests: 1, bytes: 0, durationTotalMs: 0, durationCount: 0, errors: 0, ...values,
});

it('uptimeCells gives 24 cells oldest first ending at this hour', () => {
  expect(hourStart(now)).toBe(start);
  const cells = uptimeCells([], now);
  expect(cells).toHaveLength(24);
  cells.forEach((cell, index) => expect(cell.hourStartMs).toBe(start - (23 - index) * HOUR));
});

it('uptimeCells marks running, errors and closed hours', () => {
  const cells = uptimeCells([bucket(1, { requests: 0 }), bucket(2, { requests: 4, errors: 2 }), bucket(3)], now, 4);
  expect(cells.map(({ state }) => state)).toEqual(['running', 'errors', 'closed', 'closed']);
  expect(cells[1]).toMatchObject({ requests: 4, errors: 2 });
  expect(cells[3]).toMatchObject({ requests: 0, errors: 0 });
});

it('uptimeCells ignores buckets older than the strip', () => {
  expect(uptimeCells([bucket(30)], now)).toEqual(uptimeCells([], now));
});

it('summarizeLast24h sums the last 24 hours only and averages durations', () => {
  const buckets = [bucket(25), bucket(24), bucket(23, { requests: 3, bytes: 150, durationTotalMs: 500, durationCount: 3 }),
    bucket(0, { requests: 2, bytes: 200, durationTotalMs: 207, durationCount: 1 })];
  expect(summarizeLast24h(buckets, now)).toEqual({ requests: 5, bytes: 350, typicalMs: 177 });
});

it('summarizeLast24h has no typical response without durations', () => {
  const summary = summarizeLast24h([bucket(0)], now);
  expect(summary.typicalMs).toBeNull();
  expect(summaryText(summary)).toBe('— last 24 h: 1 requests · 0.0 MB');
});

it('summaryText says no history yet with no requests', () => {
  expect(summaryText({ requests: 0, bytes: 0, typicalMs: null })).toBe('— no history yet. These numbers fill in as this till runs.');
});

it('summaryText formats requests, MB and typical response', () => {
  expect(summaryText({ requests: 1234, bytes: 314572, typicalMs: 212 })).toBe('— last 24 h: 1,234 requests · 0.3 MB · typical response 212 ms');
});

it('performanceStatus is attention when readiness warns or this hour has errors', () => {
  const historicalErrors = uptimeCells([bucket(1, { errors: 1 })], now);
  expect(performanceStatus(historicalErrors, false)).toBe('normal');
  expect(performanceStatus(historicalErrors, true)).toBe('attention');
  expect(performanceStatus(uptimeCells([bucket(0, { errors: 1 })], now), false)).toBe('attention');
});
