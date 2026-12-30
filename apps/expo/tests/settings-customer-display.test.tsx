// @vitest-environment jsdom
import { webcrypto } from 'node:crypto';
import { act, cleanup, fireEvent, isInaccessible, render, screen, within } from '@testing-library/react';
import { DisplaySignallingError } from '@tallyui/core';
import { createMemoryDisplaySignalling } from '@tallyui/core/server';
import { PortalHost } from '@tallyui/primitives';
import { Platform } from 'react-native';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import SettingsScreen from '../components/settings-screen';
import { CustomerDisplayProvider } from '../lib/customer-display-context';
import { saveSession } from '../lib/session';
import { SessionProvider, useSession } from '../lib/session-context';
import { advancePastExpiry } from './pairing-clock';
import { setWindowWidth } from './window-width';

let memory: ReturnType<typeof createMemoryDisplaySignalling>;
let headers: Record<string, string>;
let section: string | undefined;
vi.mock('../lib/pos-connector', async (original) => ({ ...await original<typeof import('../lib/pos-connector')>(), authHeaders: () => headers,
  createPosConnector: () => ({ id: 'medusa', displaySignalling: memory.signalling, searchCustomers: vi.fn().mockResolvedValue([]) }) }));
vi.mock('expo-router', () => ({ Redirect: () => null, router: { push: vi.fn() }, usePathname: () => '/settings',
  useLocalSearchParams: () => ({ section }), Stack: { Screen: () => null } }));
vi.mock('expo-linking', () => ({ openURL: vi.fn().mockResolvedValue(true) }));
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));

const platform = Platform.OS;
beforeEach(async () => {
  section = undefined;
  vi.stubGlobal('crypto', webcrypto);
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 404 })));
  sessionStorage.clear(); vi.stubGlobal('localStorage', sessionStorage);
  memory = createMemoryDisplaySignalling();
  headers = (await memory.harness.till({ cashierId: 'staff', canPair: true })).headers;
  setWindowWidth(1280, 800);
});
afterEach(() => { cleanup(); Platform.OS = platform; vi.useRealTimers(); vi.unstubAllGlobals(); setWindowWidth(0); });

async function mount(advertised: boolean) {
  saveSession(localStorage, { baseUrl: 'https://store.test', email: 'staff@example.test', token: 'jwt', tokenExpiresAt: Date.now() + 86400000,
    capabilities: { orderCreate: 7, ...(advertised ? { customerDisplay: { iceServers: [], snapshot: true } } : {}) } });
  await act(async () => { render(<SessionProvider><CustomerDisplayProvider><SettingsScreen /></CustomerDisplayProvider></SessionProvider>); });
}

it('SC-1: Customer display follows Card readers and one press shows a pairing code', async () => {
  await mount(true);
  const nav = screen.getByTestId('settings-nav-customer-display');
  expect(within(nav).getByText('Customer Display')).toBeTruthy();
  expect(within(nav).getByTestId('settings-nav-customer-display-detail').textContent).toBe('Not paired');
  expect(screen.getByTestId('settings-nav-card-readers').nextElementSibling).toBe(nav);
  fireEvent.click(nav);
  fireEvent.click(screen.getByTestId('pairing-start'));
  expect((await screen.findByTestId('pairing-code')).textContent).toMatch(/\S/);
});

const expectedDisplayUrl = `${window.location.origin}/display?store=https%3A%2F%2Fstore.test`;

it.each([[1280, 'items-end'], [390, 'items-start']] as const)('aligns the display page address at %i px with %s', async (width, alignment) => {
  section = 'customer-display';
  setWindowWidth(width);
  await mount(true);
  const label = screen.getByText('Display page URL');
  const url = screen.getByTestId('display-page-url');
  const copy = screen.getByTestId('display-page-url-copy');
  const open = screen.getByTestId('display-page-url-open');
  expect(label.compareDocumentPosition(url.parentElement!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

  // React Native Web leaves className off the DOM, so read the nearest component's props.
  type Fiber = { type: unknown; memoizedProps?: { className?: string }; return: Fiber | null };
  const [address, block, copyButton, openButton] = [url, url.parentElement!, copy, open].map(node => {
    const key = Object.keys(node).find(name => name.startsWith('__reactFiber$'))!;
    const host = (node as unknown as Record<string, Fiber>)[key];
    for (let fiber = host.return; fiber && typeof fiber.type !== 'string'; fiber = fiber.return) {
      if (fiber.memoizedProps?.className) return fiber.memoizedProps.className.split(/\s+/);
    }
    throw new Error('Missing className');
  });
  expect(block).toContain(alignment);
  expect(address).toEqual(expect.arrayContaining(['font-mono', 'text-xs']));
  expect(copyButton).not.toContain('min-h-11');
  expect(openButton).not.toContain('min-h-11');
});

it('SC-URL-1: the display page address prefills this store', async () => {
  await mount(true);
  fireEvent.click(screen.getByTestId('settings-nav-customer-display'));
  expect(screen.getByTestId('display-page-url').textContent).toBe(expectedDisplayUrl);
});

it('SC-URL-2: Copy URL writes the display page address and confirms it', async () => {
  await mount(true);
  fireEvent.click(screen.getByTestId('settings-nav-customer-display'));
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
  fireEvent.click(screen.getByTestId('display-page-url-copy'));
  expect((await screen.findByTestId('display-page-url-copy-status')).textContent).toBe('Copied.');
  expect(writeText).toHaveBeenCalledWith(expectedDisplayUrl);
});

it('SC-URL-3: Copy URL offers manual copying when there is no clipboard', async () => {
  await mount(true);
  fireEvent.click(screen.getByTestId('settings-nav-customer-display'));
  vi.stubGlobal('navigator', { ...navigator, clipboard: undefined });
  fireEvent.click(screen.getByTestId('display-page-url-copy'));
  expect((await screen.findByTestId('display-page-url-copy-status')).textContent).toBe('Could not copy. Select the address and copy it.');
});

it('SC-URL-4: Open in browser opens the display page in a separate tab', async () => {
  await mount(true);
  fireEvent.click(screen.getByTestId('settings-nav-customer-display'));
  const open = vi.fn();
  vi.stubGlobal('open', open);
  fireEvent.click(screen.getByTestId('display-page-url-open'));
  expect(open).toHaveBeenCalledWith(expectedDisplayUrl, '_blank', 'noopener,noreferrer');
});

it('SC-URL-5: the display page slot shows the address and title before pairing starts', async () => {
  await mount(true);
  fireEvent.click(screen.getByTestId('settings-nav-customer-display'));
  const page = screen.getByTestId('customer-display-page');
  expect(within(page).getByTestId('display-page-url')).toBeTruthy();
  expect(isInaccessible(within(page).getByText('Display page'))).toBe(false);
  expect(page.compareDocumentPosition(screen.getByTestId('pairing-start')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it.each([['SC-2', 'web', false], ['SC-3b', 'ios', false]] as const)('%s: no Customer display section', async (_, os, advertised) => {
  Platform.OS = os;
  await mount(advertised);
  expect(screen.getByTestId('settings-nav-card-readers')).toBeTruthy();
  expect(screen.queryByText('Customer Display')).toBeNull();
});

it('SC-3: a native till shows the row after Card readers with a note to pair from a web browser', async () => {
  Platform.OS = 'ios';
  await mount(true);
  const nav = screen.getByTestId('settings-nav-customer-display');
  expect(screen.getByTestId('settings-nav-card-readers').nextElementSibling).toBe(nav);
  expect(screen.queryByTestId('settings-nav-customer-display-detail')).toBeNull();
  fireEvent.click(nav);
  expect(screen.getByTestId('customer-display-native-note').textContent).toMatch(/web browser/);
  expect(screen.queryByTestId('pairing-start')).toBeNull();
  expect(screen.queryByTestId('display-page-url')).toBeNull();
});

it('SC-4: the wide row shows the saved pairing state before the display list returns', async () => {
  localStorage.setItem('medusapos.display-paired.https://store.test', '1');
  vi.spyOn(memory.signalling, 'list').mockReturnValueOnce(new Promise(() => {}));
  await mount(true);
  expect(screen.getByTestId('settings-nav-customer-display-detail').textContent).toBe('Paired');
});

it('SC-5: the phone row shows Not paired beside its chevron', async () => {
  setWindowWidth(390, 844);
  await mount(true);
  const row = within(screen.getByTestId('settings-list-customer-display'));
  expect(row.getByTestId('settings-list-customer-display-detail').textContent).toBe('Not paired');
  expect(row.getByTestId('settings-list-chevron')).toBeTruthy();
  expect(screen.queryByTestId('settings-list-store-detail')).toBeNull();
  expect(screen.getAllByTestId(/^settings-list-.*-detail$/)).toHaveLength(1);
});

it('SC-8: opening Customer Display refreshes the paired displays once', async () => {
  vi.useFakeTimers();
  localStorage.setItem('medusapos.display-paired.https://store.test', '1');
  const list = vi.spyOn(memory.signalling, 'list').mockReturnValue(new Promise(() => {}));
  await mount(true);
  await vi.waitFor(() => expect(list).toHaveBeenCalledOnce());
  await act(async () => { fireEvent.click(screen.getByTestId('settings-nav-customer-display')); });
  expect(list).toHaveBeenCalledTimes(2);
  await act(async () => { setWindowWidth(1200); });
  expect(list).toHaveBeenCalledTimes(2);
});

it('SC-6: the wide row updates after confirming and forgetting a display', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('RTCPeerConnection', class {
    createDataChannel() { return { readyState: 'connecting', close() {} }; }
    createOffer() { return new Promise<never>(() => {}); }
    close() {}
  });
  await mount(true);
  render(<PortalHost />);
  const detail = screen.getByTestId('settings-nav-customer-display-detail');
  expect(detail.textContent).toBe('Not paired');
  fireEvent.click(screen.getByTestId('settings-nav-customer-display'));
  fireEvent.click(screen.getByTestId('pairing-start'));
  await vi.waitFor(() => expect(screen.getByTestId('pairing-code')).toBeTruthy());
  const code = screen.getByTestId('pairing-code').textContent!;
  const { checkCode } = await memory.signalling.claim(memory.harness.display('counter'), { code, displayName: 'Counter' });
  await act(() => vi.advanceTimersByTimeAsync(2000));
  await vi.waitFor(() => expect(screen.getByText('Confirm')).toBeTruthy());
  fireEvent.change(screen.getByTestId(/^check-input-/), { target: { value: checkCode } });
  fireEvent.click(screen.getByText('Confirm'));
  await vi.waitFor(() => expect(detail.textContent).toBe('Paired'));
  await vi.waitFor(() => expect(screen.getByTestId(/^display-menu-/)).toBeTruthy());
  fireEvent.click(screen.getByTestId(/^display-menu-/));
  fireEvent.click(screen.getByText('Forget'));
  fireEvent.click(screen.getByTestId(/^forget-confirm-/));
  await vi.waitFor(() => expect(detail.textContent).toBe('Not paired'));
});

it('SC-7: a wrong check code declines the claim and does not pair', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('RTCPeerConnection', class {
    createDataChannel() { return { readyState: 'connecting', close() {} }; }
    createOffer() { return new Promise<never>(() => {}); }
    close() {}
  });
  const confirm = vi.spyOn(memory.signalling, 'confirm');
  const decline = vi.spyOn(memory.signalling, 'decline');
  await mount(true);
  const detail = screen.getByTestId('settings-nav-customer-display-detail');
  fireEvent.click(screen.getByTestId('settings-nav-customer-display'));
  fireEvent.click(screen.getByTestId('pairing-start'));
  await vi.waitFor(() => expect(screen.getByTestId('pairing-code')).toBeTruthy());
  const code = screen.getByTestId('pairing-code').textContent!;
  const { checkCode } = await memory.signalling.claim(memory.harness.display('counter'), { code, displayName: 'Counter' });
  await act(() => vi.advanceTimersByTimeAsync(2000));
  await vi.waitFor(() => expect(screen.getByText('Confirm')).toBeTruthy());
  const input = screen.getByTestId<HTMLInputElement>(/^check-input-/);
  const claimId = input.getAttribute('data-testid')!.slice('check-input-'.length);
  fireEvent.change(input, { target: { value: checkCode === '0000' ? '1111' : '0000' } });
  fireEvent.click(screen.getByText('Confirm'));
  await act(() => vi.advanceTimersByTimeAsync(2000));
  expect(confirm).not.toHaveBeenCalled();
  expect(decline).toHaveBeenCalledOnce();
  expect(decline.mock.calls[0][2]).toBe(claimId);
  await vi.waitFor(() => expect(screen.queryByTestId(/^check-input-/)).toBeNull());
  expect(detail.textContent).toBe('Not paired');
});

it.each(['SX-1: live code', 'SX-2: expired code'])('%s stops polling after leaving the section and receiving an empty list', async (scenario) => {
  vi.useFakeTimers();
  const mint = vi.spyOn(memory.signalling, 'mint');
  const pending = vi.spyOn(memory.signalling, 'pending');
  let finishList!: (empty: []) => void;
  const list = vi.spyOn(memory.signalling, 'list').mockReturnValueOnce(new Promise((resolve) => { finishList = resolve; }));
  await mount(true);
  fireEvent.click(screen.getByTestId('settings-nav-customer-display'));
  fireEvent.click(screen.getByTestId('pairing-start'));
  await act(async () => {
    await vi.waitFor(() => expect(mint).toHaveBeenCalledOnce());
    await mint.mock.results[0].value;
  });
  const { code, expiresAt } = await mint.mock.results[0].value;
  expect(screen.getByTestId('pairing-code').textContent).toBe(code);
  if (scenario.startsWith('SX-2')) {
    await advancePastExpiry(expiresAt, pending);
    await vi.waitFor(() => expect(screen.getByTestId('pairing-error').textContent).toMatch(/expired/i));
  }
  fireEvent.click(screen.getByTestId('settings-nav-store'));
  expect(list).toHaveBeenCalledOnce();
  await act(async () => finishList([]));
  list.mockClear();
  await act(() => vi.advanceTimersByTimeAsync(30000));
  expect(list).not.toHaveBeenCalled();
});

it('SX-3: leaving while confirming preserves the paired hint and polling', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('RTCPeerConnection', class {
    createDataChannel() { return { readyState: 'connecting', close() {} }; }
    createOffer() { return new Promise<never>(() => {}); }
    close() {}
  });
  const list = vi.spyOn(memory.signalling, 'list');
  const pending = vi.spyOn(memory.signalling, 'pending');
  const mint = vi.spyOn(memory.signalling, 'mint');
  const realConfirm = memory.signalling.confirm;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const confirm = vi.spyOn(memory.signalling, 'confirm').mockImplementation(async (...args) => { await gate; return realConfirm(...args); });
  await mount(true);
  fireEvent.click(screen.getByTestId('settings-nav-customer-display'));
  fireEvent.click(screen.getByTestId('pairing-start'));
  await act(async () => {
    await vi.waitFor(() => expect(mint).toHaveBeenCalledOnce());
    await Promise.all([mint.mock.results[0].value, list.mock.results[0].value]);
  });
  const code = screen.getByTestId('pairing-code').textContent!;
  const { checkCode } = await memory.signalling.claim(memory.harness.display('counter'), { code, displayName: 'Counter' });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
    await pending.mock.results[0].value;
  });
  fireEvent.change(screen.getByTestId(/^check-input-/), { target: { value: checkCode } });
  fireEvent.click(screen.getByText('Confirm'));
  await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByTestId('settings-nav-store'));
  list.mockClear();
  await act(async () => {
    release();
    await confirm.mock.results[0].value;
    await vi.waitFor(() => expect(list).toHaveBeenCalled());
    await list.mock.results[0].value;
  });
  expect(localStorage.getItem('medusapos.display-paired.https://store.test')).toBe('1');
  list.mockClear();
  await act(() => vi.advanceTimersByTimeAsync(30000));
  expect(list).toHaveBeenCalled();
});

it('SX-4: leaving after a lost confirm response preserves the paired hint and polling', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('RTCPeerConnection', class {
    createDataChannel() { return { readyState: 'connecting', close() {} }; }
    createOffer() { return new Promise<never>(() => {}); }
    close() {}
  });
  const list = vi.spyOn(memory.signalling, 'list');
  const pending = vi.spyOn(memory.signalling, 'pending');
  const mint = vi.spyOn(memory.signalling, 'mint');
  const realConfirm = memory.signalling.confirm;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const confirm = vi.spyOn(memory.signalling, 'confirm').mockImplementation(async (...args) => {
    await gate;
    await realConfirm(...args);
    throw new DisplaySignallingError('network');
  });
  await mount(true);
  fireEvent.click(screen.getByTestId('settings-nav-customer-display'));
  fireEvent.click(screen.getByTestId('pairing-start'));
  await act(async () => {
    await vi.waitFor(() => expect(mint).toHaveBeenCalledOnce());
    await Promise.all([mint.mock.results[0].value, list.mock.results[0].value]);
  });
  const code = screen.getByTestId('pairing-code').textContent!;
  const { checkCode } = await memory.signalling.claim(memory.harness.display('counter'), { code, displayName: 'Counter' });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
    await pending.mock.results[0].value;
  });
  fireEvent.change(screen.getByTestId(/^check-input-/), { target: { value: checkCode } });
  fireEvent.click(screen.getByText('Confirm'));
  await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
  await act(async () => {
    release();
    await expect(confirm.mock.results[0].value).rejects.toThrow(DisplaySignallingError);
  });
  await vi.waitFor(() => expect(screen.getByTestId('pairing-error')).toBeTruthy());
  fireEvent.click(screen.getByTestId('settings-nav-store'));
  expect(localStorage.getItem('medusapos.display-paired.https://store.test')).toBe('1');
  list.mockClear();
  await act(() => vi.advanceTimersByTimeAsync(30000));
  expect(list).toHaveBeenCalled();
});

it('SX-5: an expired code stays visible without polling until the cashier starts again', async () => {
  vi.useFakeTimers();
  const mint = vi.spyOn(memory.signalling, 'mint');
  const pending = vi.spyOn(memory.signalling, 'pending');
  const list = vi.spyOn(memory.signalling, 'list');
  await mount(true);
  fireEvent.click(screen.getByTestId('settings-nav-customer-display'));
  fireEvent.click(screen.getByTestId('pairing-start'));
  await vi.waitFor(() => expect(screen.getByTestId('pairing-code')).toBeTruthy());
  const { expiresAt } = await mint.mock.results[0].value;
  await advancePastExpiry(expiresAt, pending);
  await vi.waitFor(() => expect(screen.getByTestId('pairing-error').textContent).toMatch(/expired/i));
  list.mockClear();
  await act(() => vi.advanceTimersByTimeAsync(30000));
  expect(list).not.toHaveBeenCalled();
  expect(localStorage.getItem('medusapos.display-paired.https://store.test')).toBe('0');
  fireEvent.click(screen.getByTestId('pairing-start'));
  await vi.waitFor(() => expect(screen.getByTestId('pairing-code')).toBeTruthy());
  fireEvent.click(screen.getByTestId('pairing-cancel'));
  await vi.waitFor(() => expect(screen.queryByTestId('pairing-code')).toBeNull());
  expect(screen.queryByTestId('pairing-error')).toBeNull();
});

it('SX-6: an expired code from before an advertisement change does not reappear after the last display is forgotten', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('RTCPeerConnection', class {
    createDataChannel() { return { readyState: 'connecting', close() {} }; }
    createOffer() { return new Promise<never>(() => {}); }
    close() {}
  });
  const mint = vi.spyOn(memory.signalling, 'mint');
  const pending = vi.spyOn(memory.signalling, 'pending');
  let mergeCapabilities!: ReturnType<typeof useSession>['mergeCapabilities'];
  function Probe() {
    mergeCapabilities = useSession().mergeCapabilities;
    return null;
  }
  saveSession(localStorage, { baseUrl: 'https://store.test', email: 'staff@example.test', token: 'jwt', tokenExpiresAt: Date.now() + 86400000,
    capabilities: { orderCreate: 7, customerDisplay: { iceServers: [], snapshot: true } } });
  await act(async () => { render(<SessionProvider><Probe /><CustomerDisplayProvider><SettingsScreen /></CustomerDisplayProvider><PortalHost /></SessionProvider>); });
  fireEvent.click(screen.getByTestId('settings-nav-customer-display'));
  fireEvent.click(screen.getByTestId('pairing-start'));
  await vi.waitFor(() => expect(screen.getByTestId('pairing-code')).toBeTruthy());
  const { code } = await mint.mock.results[0].value;
  const { checkCode } = await memory.signalling.claim(memory.harness.display('counter'), { code, displayName: 'Counter' });
  await act(() => vi.advanceTimersByTimeAsync(2000));
  await vi.waitFor(() => expect(screen.getByText('Confirm')).toBeTruthy());
  fireEvent.change(screen.getByTestId(/^check-input-/), { target: { value: checkCode } });
  fireEvent.click(screen.getByText('Confirm'));
  await vi.waitFor(() => expect(screen.getByText('Counter')).toBeTruthy());

  fireEvent.click(screen.getByTestId('pairing-start'));
  await vi.waitFor(() => expect(screen.getByTestId('pairing-code')).toBeTruthy());
  const { expiresAt } = await mint.mock.results[1].value;
  await advancePastExpiry(expiresAt, pending);
  await vi.waitFor(() => expect(screen.getByTestId('pairing-error').textContent).toMatch(/expired/i));

  act(() => mergeCapabilities({ orderCreate: 7, customerDisplay: { iceServers: [], snapshot: false } }));
  await vi.waitFor(() => expect(screen.queryByTestId('pairing-error')).toBeNull());
  await vi.waitFor(() => expect(screen.getByTestId(/^display-menu-/)).toBeTruthy());
  fireEvent.click(screen.getByTestId(/^display-menu-/));
  fireEvent.click(screen.getByText('Forget'));
  fireEvent.click(screen.getByTestId(/^forget-confirm-/));
  await vi.waitFor(() => expect(localStorage.getItem('medusapos.display-paired.https://store.test')).toBe('0'));
  expect(screen.queryByTestId('pairing-error')).toBeNull();
});
