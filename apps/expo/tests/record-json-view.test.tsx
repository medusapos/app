// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Platform } from 'react-native';
import { afterEach, expect, it, vi } from 'vitest';
import { RECORD_JSON_COPY_TOAST_MS, RecordJsonView } from '../components/record-json-view';

const record = { id: 'sale-1', password: 'hunter2', _rev: '3-abc', customer: { name: 'Ada', accessToken: 'tok-123' },
  lines: [{ name: 'Blue shirt', clientSecret: 'cs-9' }] };

const platform = Platform.OS;
afterEach(() => { cleanup(); Platform.OS = platform; vi.unstubAllGlobals(); vi.useRealTimers(); });

it('opens as a tree with only the root expanded', () => {
  render(<RecordJsonView record={record} testID="rec" />);
  expect(screen.getByTestId('rec-toggle-root').getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByTestId('rec-toggle-root.customer').getAttribute('aria-expanded')).toBe('false');
  expect(screen.getByTestId('rec-toggle-root.lines').getAttribute('aria-expanded')).toBe('false');
  expect(screen.queryByTestId('rec-raw')).toBeNull();
});

it('a redacted key never reaches the tree', () => {
  render(<RecordJsonView record={record} testID="rec" />);
  for (const path of ['customer', 'lines', 'lines.0']) fireEvent.click(screen.getByTestId(`rec-toggle-root.${path}`));
  const text = screen.getByTestId('rec').textContent;
  expect(text).toContain('Ada');
  expect(text).toContain('Blue shirt');
  for (const hidden of ['password', 'hunter2', '_rev', '3-abc', 'accessToken', 'tok-123', 'clientSecret', 'cs-9']) {
    expect(text).not.toContain(hidden);
  }
  expect(screen.queryByTestId('rec-toggle-root.password')).toBeNull();
  expect(screen.queryByTestId('rec-string-root.password')).toBeNull();
});

it("Show raw JSON shows today's flat text, and Show tree goes back", () => {
  render(<RecordJsonView record={record} testID="rec" />);
  const mode = screen.getByTestId('rec-mode');
  expect(mode.textContent).toBe('Show raw JSON');
  fireEvent.click(mode);
  expect(JSON.parse(screen.getByTestId('rec-raw').textContent!)).toEqual({
    id: 'sale-1', customer: { name: 'Ada' }, lines: [{ name: 'Blue shirt' }],
  });
  expect(screen.queryByTestId('rec')).toBeNull();
  expect(mode.textContent).toBe('Show tree');
  fireEvent.click(mode);
  expect(screen.getByTestId('rec-toggle-root')).toBeTruthy();
  expect(screen.queryByTestId('rec-raw')).toBeNull();
});

it('web: a leaf copies its value and an object copies its JSON', async () => {
  const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
  render(<RecordJsonView record={record} testID="rec" />);
  fireEvent.click(screen.getByTestId('rec-copy-root.id'));
  expect(writeText).toHaveBeenLastCalledWith('sale-1');
  fireEvent.click(screen.getByTestId('rec-copy-root.customer'));
  expect(writeText).toHaveBeenLastCalledWith(JSON.stringify({ name: 'Ada' }, null, 2));
  await act(async () => { fireEvent.click(screen.getByTestId('rec-copy-root')); });
  expect(JSON.parse(writeText.mock.calls[2]![0])).toEqual({
    id: 'sale-1', customer: { name: 'Ada' }, lines: [{ name: 'Blue shirt' }],
  });
  expect(screen.queryByTestId('rec-copy-error')).toBeNull();
});

// The className the nearest component above a DOM node was given (react-native-web leaves it off the DOM).
type Fiber = { type: unknown; memoizedProps?: { className?: string }; return: Fiber | null };
function classes(node: Element): string[] {
  let fiber = (node as unknown as Record<string, Fiber>)[Object.keys(node).find((name) => name.startsWith('__reactFiber$'))!].return;
  while (fiber && typeof fiber.type !== 'string' && !fiber.memoizedProps?.className) fiber = fiber.return;
  return fiber && typeof fiber.type !== 'string' ? fiber.memoizedProps!.className!.split(/\s+/) : [];
}

it('web: a copy button hides until its line is hovered, as v2 (TallyUI copyOnHover)', () => {
  render(<RecordJsonView record={record} testID="rec" />);
  expect(classes(screen.getByTestId('rec-copy-root.id'))).toContain('web:can-hover:opacity-0');
});

it('native renders no copy button', () => {
  Platform.OS = 'ios';
  render(<RecordJsonView record={record} testID="rec" />);
  expect(screen.getByTestId('rec-toggle-root')).toBeTruthy();
  expect(screen.queryAllByTestId(/^rec-copy-/)).toHaveLength(0);
});

it('a rejected clipboard shows the quiet toast and never throws', async () => {
  vi.useFakeTimers();
  const writeText = vi.fn().mockRejectedValue(new Error('Permission denied'));
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
  render(<RecordJsonView record={record} testID="rec" />);
  await act(async () => { fireEvent.click(screen.getByTestId('rec-copy-root.id')); });
  expect(screen.getByTestId('rec-copy-error').textContent).toBe('Could not copy');
  act(() => { vi.advanceTimersByTime(RECORD_JSON_COPY_TOAST_MS); });
  expect(screen.queryByTestId('rec-copy-error')).toBeNull();
});

it('a missing clipboard shows the toast', () => {
  vi.stubGlobal('navigator', { ...navigator, clipboard: undefined });
  render(<RecordJsonView record={record} testID="rec" />);
  fireEvent.click(screen.getByTestId('rec-copy-root.id'));
  expect(screen.getByTestId('rec-copy-error').textContent).toBe('Could not copy');
});
