// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useEffect, type ReactNode } from 'react';
import { CheckoutTitle } from '@tallyui/components';
import { Portal } from '@tallyui/primitives';
import RootLayout from '../app/_layout';

let pathname: string;
// What the display's screen and the till's app draw, and how often each mounted.
const app = vi.hoisted(() => ({ broken: false, mounts: vi.fn() }));
function App({ testID }: { testID: string }) {
  if (app.broken) throw new Error('no rate');
  useEffect(() => { app.mounts(testID); }, [testID]);
  return <div data-testid={testID}><Title /></div>;
}
/** TallyUI writes its time in the language of the provider above it. */
const Title = () => <CheckoutTitle order={{ id: 'sale-1', customer: null, createdAt: new Date().toISOString() }} />;
vi.mock('expo-router', () => ({ usePathname: () => pathname, Slot: () => <App testID="slot" />, Stack: () => null }));
vi.mock('../lib/session-context', () => ({ SessionProvider: ({ children }: { children: ReactNode }) => <div data-testid="session-provider">{children}</div>,
  useSession: () => ({ session: null }) }));
vi.mock('../components/live-tab-gate', () => ({ LiveTabGate: () => <App testID="till" /> }));
vi.mock('expo-status-bar', () => ({ StatusBar: () => null }));
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: () => null, useSafeAreaInsets: () => ({ top: 47, right: 0, bottom: 34, left: 0 }) }));
vi.mock('@tallyui/components', async (importOriginal) => ({
  ...await importOriginal<typeof import('@tallyui/components')>(),
  SheetInsetProvider: ({ bottom, children }: { bottom: number; children: ReactNode }) => <div data-testid="sheet-inset" data-bottom={bottom}>{children}</div>,
}));
vi.mock('uniwind', () => ({ Uniwind: { setTheme: vi.fn() }, useCSSVariable: () => undefined }));
vi.mock('../components/clear-local-data', async () => ({ ClearLocalDataGate: (await import('react')).Fragment }));
vi.mock('../components/font-choice', async () => ({ AppFontProvider: (await import('react')).Fragment }));
vi.mock('../components/app-frame', () => ({ AppFrame: () => null }));
vi.mock('../components/device-scanner', () => ({ DeviceScannerProvider: () => null }));
vi.mock('../components/storage-health', () => ({ StorageHealth: () => null }));
vi.mock('../components/store-refused', () => ({ OutboxStrip: () => null }));
vi.mock('../lib/outbox-context', () => ({ OutboxProvider: () => null }));
vi.mock('../lib/customer-display-context', () => ({ CustomerDisplayProvider: () => null }));

let error: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  app.broken = false;
  app.mounts.mockClear();
  error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  // Only React's own report of a caught error and the log's console line.
  const others = error.mock.calls.filter((call: unknown[]) => !String(call[2]).startsWith('The above error occurred') && !String(call[0]).startsWith('[screen] '));
  vi.restoreAllMocks();
  expect(others).toEqual([]);
});

it('RL-1: /display renders the route slot outside the till session', () => {
  pathname = '/display';
  render(<RootLayout />);
  expect(screen.getByTestId('slot')).toBeTruthy();
  expect(screen.queryByTestId('session-provider')).toBeNull();
});

it('RL-2: / still renders the session provider rather than the display slot', () => {
  pathname = '/';
  render(<RootLayout />);
  expect(screen.getByTestId('session-provider')).toBeTruthy();
  expect(screen.queryByTestId('slot')).toBeNull();
});

it('RL-3: phone sheets are told how much of the bottom edge the device keeps', () => {
  pathname = '/';
  render(<RootLayout />);
  const inset = screen.getByTestId('sheet-inset');
  expect(inset.getAttribute('data-bottom')).toBe('34');
  expect(inset.contains(screen.getByTestId('session-provider'))).toBe(true);
});

it.each([
  ['/', 'till', / · \d{2}:\d{2}$/],
  ['/display', 'slot', / · \d{2}:\d{2}\s[AP]M$/],
])('RL-4: on a German device %s writes the time in the %s and its dialogs as %s', (path, testID, time) => {
  const options = Intl.DateTimeFormat().resolvedOptions();
  vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({ ...options, locale: 'de-DE' });
  pathname = path;
  render(<><RootLayout /><Portal name="dialog"><div data-testid="dialog"><Title /></div></Portal></>);
  expect(screen.getByTestId(testID).textContent).toMatch(time);
  expect(screen.getByTestId('dialog').textContent).toMatch(time);
});

describe.each([['/', 'till', 'no rate'], ['/display', 'slot', undefined]])('something throws on %s', (path, testID, reason) => {
  const Dialog = () => { throw new Error('no rate'); };

  it('a dialog: its card covers the window, and the app stays mounted', () => {
    pathname = path;
    render(<><RootLayout /><Portal name="dialog"><Dialog /></Portal></>);
    expect(screen.getByTestId('crash-cover').contains(screen.getByTestId('crash'))).toBe(true);
    expect(screen.queryByTestId('crash-reason')?.textContent).toBe(reason);
    expect(screen.getByTestId(testID)).toBeTruthy();
    expect(app.mounts.mock.calls).toEqual([[testID]]);
  });

  it('the app itself: the last boundary shows the card', () => {
    pathname = path;
    app.broken = true;
    render(<RootLayout />);
    expect(screen.getByTestId('crash')).toBeTruthy();
    expect(screen.queryByTestId('crash-cover')).toBeNull();
    expect(screen.queryByTestId('crash-reason')?.textContent).toBe(reason);
    expect(screen.queryByTestId(testID)).toBeNull();
  });
});
