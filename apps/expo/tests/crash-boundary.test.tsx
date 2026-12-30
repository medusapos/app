// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CrashBoundary } from '../components/crash-boundary';
import { clearRecentLogs, installLogSinks, recentLogs, screenLogger } from '../lib/logging';

let thrown: { value: unknown } | null;
function Child() {
  if (thrown) throw thrown.value;
  return <p>child</p>;
}
const tryAgain = () => fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
let error: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  thrown = { value: new TypeError('price of null') };
  installLogSinks();
  clearRecentLogs();
  error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  // Only React's own report of a caught error and the log's console line.
  const others = error.mock.calls.filter((call: unknown[]) => !String(call[2]).startsWith('The above error occurred') && !String(call[0]).startsWith('[screen] '));
  vi.restoreAllMocks();
  expect(others).toEqual([]);
});

it('adds no element and logs nothing while nothing fails', () => {
  thrown = null;
  const { container } = render(<CrashBoundary cover><Child /></CrashBoundary>);
  expect(container.innerHTML).toBe('<p>child</p>');
  expect(recentLogs()).toEqual([]);
});

it('shows the card with the reason, and Reload reloads the page', () => {
  render(<CrashBoundary><Child /></CrashBoundary>);
  expect(screen.getByTestId('crash-title').textContent).toBe('Something went wrong');
  expect(screen.getByTestId('crash-description').textContent)
    .toBe('Try again opens it again. Sales and payments already saved on this device are kept.');
  expect(screen.getByTestId('crash-reason').textContent).toBe('price of null');
  expect(screen.getByRole('button', { name: 'Try again' })).toBe(screen.getByTestId('crash-primary'));
  const original = window.location;
  const reload = vi.fn();
  // jsdom's location.reload cannot be replaced; window.location can.
  Object.defineProperty(window, 'location', { configurable: true, value: { ...original, reload } });
  try {
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(reload).toHaveBeenCalledOnce();
  } finally { Object.defineProperty(window, 'location', { configurable: true, value: original }); }
});

it('Try again shows the card while the cause is there, and the child once it is gone', () => {
  render(<CrashBoundary><Child /></CrashBoundary>);
  thrown = { value: new Error('still broken') };
  tryAgain();
  expect(screen.getByTestId('crash-reason').textContent).toBe('still broken');
  thrown = null;
  tryAgain();
  expect(screen.getByText('child')).toBeTruthy();
  expect(screen.queryByTestId('crash')).toBeNull();
});

it('leaves the reason out with reason={false}, but logs it', () => {
  render(<CrashBoundary reason={false}><Child /></CrashBoundary>);
  expect(screen.getByTestId('crash')).toBeTruthy();
  expect(document.body.textContent).not.toContain('price of null');
  expect(recentLogs()[0]?.message).toContain('price of null');
});

it('cover lays the card over the window', () => {
  render(<CrashBoundary cover><Child /></CrashBoundary>);
  const { position, top, right, bottom, left } = getComputedStyle(screen.getByTestId('crash-cover'));
  expect([position, top, right, bottom, left]).toEqual(['absolute', '0px', '0px', '0px', '0px']);
});

it.each([
  ['a string', 'plain words', 'plain words'],
  ['an object without a message', { code: 1 }, undefined],
  ['an empty message', new Error(''), undefined],
  ['null', null, undefined],
  ['undefined', undefined, undefined],
  ['a 1000-character message', new Error('x'.repeat(1000)), 'x'.repeat(300)],
])('thrown: %s', (_, value, reason) => {
  thrown = { value };
  render(<CrashBoundary><Child /></CrashBoundary>);
  expect(screen.getByTestId('crash')).toBeTruthy();
  expect(screen.queryByTestId('crash-reason')?.textContent).toBe(reason);
  expect(recentLogs().map(({ message }) => message)).toEqual([`Part of the screen could not be shown${reason ? `: ${reason}` : ''}`]);
});

it('writes one log entry, on the console too, and only the nearest boundary sees the error', () => {
  render(<CrashBoundary cover><CrashBoundary><Child /></CrashBoundary></CrashBoundary>);
  expect(screen.queryByTestId('crash-cover')).toBeNull();
  const [entry, ...others] = recentLogs();
  expect(others).toEqual([]);
  expect(entry).toMatchObject({ level: 'error', scope: 'screen', message: 'Part of the screen could not be shown: price of null', data: { error: 'TypeError' } });
  expect(entry?.count).toBeUndefined();
  expect(entry?.data?.componentStack).toMatch(/^at Child/);
  expect(error.mock.calls.filter((call: unknown[]) => String(call[0]).startsWith('[screen] '))).toHaveLength(1);
});

it('keeps at most 1000 characters of a deep component stack', () => {
  const Deep = ({ left }: { left: number }) => left ? <Deep left={left - 1} /> : <Child />;
  render(<CrashBoundary><Deep left={100} /></CrashBoundary>);
  expect(recentLogs()[0]?.data?.componentStack).toHaveLength(1000);
});

it('shows the card when the log fails', () => {
  screenLogger.addSink({ id: 'broken', levels: ['error'], write: () => { throw new Error('log broke'); } });
  try {
    render(<CrashBoundary><Child /></CrashBoundary>);
    expect(screen.getByTestId('crash-reason').textContent).toBe('price of null');
  } finally { screenLogger.removeSink('broken'); }
});
