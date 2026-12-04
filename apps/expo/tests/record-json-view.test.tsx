// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { RecordJsonView } from '../components/record-json-view';

const record = { id: 'sale-1', password: 'hunter2', _rev: '3-abc', customer: { name: 'Ada', accessToken: 'tok-123' },
  lines: [{ name: 'Blue shirt', clientSecret: 'cs-9' }] };

afterEach(cleanup);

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
