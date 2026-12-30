// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { REQUEST_METRICS_HOUR_MS as HOUR, type RequestMetricsBucket } from '@tallyui/database';
import { PortalHost } from '@tallyui/primitives';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HealthPerformance } from '../components/health-performance';
import { useRequestMetrics } from '../lib/request-metrics';

vi.mock('../lib/request-metrics', () => ({ useRequestMetrics: vi.fn() }));

const start = Date.UTC(2026, 11, 2, 9);
const baseUrl = 'https://store.test';
const bucket = (hoursAgo: number, requests: number, errors = 0): RequestMetricsBucket => ({
  hourStartMs: start - hoursAgo * HOUR, requests, errors, bytes: requests * 1_048_576, durationTotalMs: requests * 25, durationCount: requests,
});
const hour = (hoursAgo: number) => new Date(start - hoursAgo * HOUR).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const cellLabel = (index: number) => screen.getByTestId(`uptime-cell-${index}`).getAttribute('aria-label');

type Fiber = { type: unknown; memoizedProps?: { className?: string }; return: Fiber | null };
function classes(node: Element) {
  const key = Object.keys(node).find((name) => name.startsWith('__reactFiber$'))!;
  const host = (node as unknown as Record<string, Fiber>)[key];
  for (let fiber = host.return; fiber && typeof fiber.type !== 'string'; fiber = fiber.return) {
    if (fiber.memoizedProps?.className) return fiber.memoizedProps.className.split(/\s+/);
  }
  return [];
}

beforeEach(() => { vi.clearAllMocks(); vi.useFakeTimers({ now: start + HOUR / 2 }); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

async function mount(buckets: RequestMetricsBucket[], attention = false) {
  vi.mocked(useRequestMetrics).mockReturnValue(buckets);
  const view = render(<HealthPerformance baseUrl={baseUrl} attention={attention} />, { wrapper: ({ children }) => <>{children}<PortalHost /></> });
  await act(async () => {});
  return view;
}

it("shows Normal and the 24 h summary from the store's buckets", async () => {
  await mount([bucket(0, 3), bucket(1, 2)]);
  expect(useRequestMetrics).toHaveBeenCalledWith(baseUrl);
  expect(screen.getByTestId('performance-status').textContent).toBe('✓ Normal');
  expect(screen.getByTestId('performance-summary').textContent).toBe('— last 24 h: 5 requests · 5.0 MB · typical response 25 ms');
});

it('shows Needs attention when this hour had failed requests', async () => {
  await mount([bucket(0, 3, 1)]);
  expect(screen.getByTestId('performance-status').textContent).toBe('⚠ Needs attention');
});

it('shows Needs attention when readiness warns', async () => {
  await mount([bucket(0, 3)], true);
  const line = screen.getByTestId('performance-status-line');
  expect(line.textContent).toBe('⚠ Needs attention');
  expect(line.querySelector('svg')).toBeNull();
});

it('the status mark and word share one non-shrinking group that the summary wraps below', async () => {
  for (const sample of [bucket(0, 3), bucket(0, 3, 1)]) {
    const view = await mount([sample]);
    const group = screen.getByTestId('performance-status-line');
    expect(group.contains(screen.getByTestId('performance-status'))).toBe(true);
    expect(screen.getByTestId('performance-summary').parentElement).toBe(group.parentElement);
    expect(classes(group)).toEqual(expect.arrayContaining(['shrink-0', 'flex-row']));
    expect(classes(group.parentElement!)).toContain('flex-wrap');
    view.unmount();
  }
});

it('the uptime strip labels each hour running, failed or closed', async () => {
  await mount([bucket(1, 3, 1), bucket(0, 4)]);
  expect(cellLabel(21)).toBe(`${hour(2)} — app closed`);
  expect(cellLabel(22)).toBe(`${hour(1)} — 3 requests · 1 failed`);
  expect(cellLabel(23)).toBe(`${hour(0)} — 4 requests, all ok`);
});

it('the trend says not enough data with one busy hour', async () => {
  await mount([bucket(2, 0), bucket(1, 2)]);
  expect(screen.getByTestId('pos-requests-not-enough').textContent).toBe('Not enough data yet — this trend fills in as the till runs.');
  expect(screen.queryByTestId('pos-requests-peak')).toBeNull();
});

it('the trend draws one bar per hour and names the busiest hour', async () => {
  await mount([bucket(2, 6), bucket(0, 3)]);
  const bars = screen.getAllByTestId(/^pos-requests-bar-/);
  expect(bars).toHaveLength(24);
  expect(bars[21].getAttribute('aria-label')).toBe(`${hour(2)} — 6 requests`);
  expect(bars[21].style.height).toBe('100%');
  expect(bars[22].style.height).toBe('0%');
  expect(bars[23].style.height).toBe('50%');
  expect(screen.getByTestId('pos-requests-peak').textContent).toBe('Busiest hour: 6 requests');
});

it('with no buckets the summary says no history yet and every cell is closed', async () => {
  await mount([]);
  expect(screen.getByTestId('performance-summary').textContent).toBe('— no history yet. These numbers fill in as this till runs.');
  expect(screen.getAllByTestId(/^uptime-cell-/)).toHaveLength(24);
  for (let index = 0; index < 24; index++) expect(cellLabel(index)).toBe(`${hour(23 - index)} — app closed`);
});

it('the strip rolls over to the next hour while open', async () => {
  await mount([bucket(0, 5)]);
  expect(cellLabel(23)).toBe(`${hour(0)} — 5 requests, all ok`);
  act(() => { vi.advanceTimersByTime(HOUR + 60_000); });
  expect(cellLabel(22)).toBe(`${hour(0)} — 5 requests, all ok`);
  expect(cellLabel(23)).toBe(`${hour(-1)} — app closed`);
});
