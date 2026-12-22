// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PortalHost } from '@tallyui/primitives';
import { afterEach, expect, it, vi } from 'vitest';
import { CatalogueSyncButton } from '../components/catalogue-sync-button';

const onSync = vi.fn();
const onClearAndRefresh = vi.fn();

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function mount(props: Partial<React.ComponentProps<typeof CatalogueSyncButton>> = {}) {
  render(<><CatalogueSyncButton onSync={onSync} onClearAndRefresh={onClearAndRefresh} syncing={false} {...props} /><PortalHost /></>);
  return screen.getByTestId(props.testID ?? 'catalogue-sync');
}

// A held mouse press, as react-native-web's responder sees it: down, held past the 400 ms delay, up, then the click.
async function longPress(element: HTMLElement) {
  fireEvent.mouseDown(element, { button: 0, buttons: 1 });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)); });
  fireEvent.mouseUp(element, { button: 0 });
  fireEvent.click(element);
}

it.each([true, false])('spins the glyph only while syncing (syncing=%s)', (syncing) => {
  mount({ syncing, testID: 'custom-refresh' });
  const glyph = screen.getByTestId('custom-refresh-glyph');
  // React Native Web drops className in jsdom, so read the View's props.
  type Fiber = { memoizedProps: { className?: string }; return: Fiber | null };
  const key = Object.keys(glyph).find((name) => name.startsWith('__reactFiber$'))!;
  let fiber = (glyph as unknown as Record<string, Fiber>)[key].return;
  while (fiber && !fiber.memoizedProps.className) fiber = fiber.return;
  expect(fiber?.memoizedProps.className?.split(/\s+/).includes('animate-spin')).toBe(syncing);
});

it('shows the sync tooltip on hover without opening the menu', async () => {
  const button = mount();
  vi.useFakeTimers();
  try {
    fireEvent.pointerEnter(button, { pointerType: 'mouse' });
    await act(async () => { await vi.advanceTimersByTimeAsync(700); });
    expect(screen.getByRole('tooltip').textContent).toBe('Press to sync, long press for more options');
    expect(screen.queryByRole('menuitem')).toBeNull();
  } finally { vi.useRealTimers(); }
});

it('a tap syncs once and opens no menu', () => {
  const button = mount();
  expect(button.getAttribute('aria-label')).toBe('Sync products');
  fireEvent.click(button);
  expect(onSync).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId('catalogue-sync-now')).toBeNull();
  expect(screen.queryByTestId('catalogue-clear-refresh')).toBeNull();
});

it('uses the supplied trigger id, label and menu item ids', () => {
  const button = mount({ testID: 'custom-refresh', accessibilityLabel: 'Refresh orders', menuTestIDs: { sync: 'sync', clear: 'clear' } });
  expect(screen.getByRole('button', { name: 'Refresh orders' })).toBe(button);
  fireEvent.contextMenu(button);
  expect(screen.getByRole('menuitem', { name: 'Sync' })).toBe(screen.getByTestId('sync'));
  expect(screen.getByRole('menuitem', { name: 'Clear and Refresh' })).toBe(screen.getByTestId('clear'));
});

it('ignores a tap and a right click while disabled', () => {
  const button = mount({ disabled: true });
  expect(button.getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(button);
  fireEvent.contextMenu(button);
  expect(screen.queryByRole('menuitem')).toBeNull();
  expect(onSync).not.toHaveBeenCalled();
  expect(onClearAndRefresh).not.toHaveBeenCalled();
});

it('a long press opens Sync and Clear and Refresh; each calls its handler once and closes the menu', async () => {
  const button = mount();
  await longPress(button);
  expect(onSync).not.toHaveBeenCalled();
  expect(screen.getByRole('menuitem', { name: 'Sync' })).toBeTruthy();
  expect(screen.getByRole('menuitem', { name: 'Clear and Refresh' })).toBeTruthy();
  fireEvent.click(screen.getByTestId('catalogue-sync-now'));
  expect(onSync).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId('catalogue-sync-now')).toBeNull();

  await longPress(button);
  fireEvent.click(screen.getByTestId('catalogue-clear-refresh'));
  expect(onClearAndRefresh).toHaveBeenCalledTimes(1);
  expect(onSync).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId('catalogue-clear-refresh')).toBeNull();
});

it('a right click opens the menu instead of the browser\'s', () => {
  const button = mount();
  const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
  act(() => { button.dispatchEvent(event); });
  expect(event.defaultPrevented).toBe(true);
  expect(screen.getByTestId('catalogue-clear-refresh')).toBeTruthy();
  expect(onSync).not.toHaveBeenCalled();
});
