// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Profiler, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { router } from 'expo-router';
import { useOutboxState } from '../lib/outbox-context';
import { saveSession } from '../lib/session';
import { SessionProvider } from '../lib/session-context';
import SettingsScreen from '../components/settings-screen';
import { AppFrame, useFrameAccountPublisher } from '../components/app-frame';
import { setWindowWidth } from './window-width';

const { searchCustomers } = vi.hoisted(() => ({ searchCustomers: vi.fn().mockResolvedValue([]) }));
vi.mock('../lib/pos-connector', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/pos-connector')>(),
  createPosConnector: () => ({ id: 'medusa', searchCustomers }),
}));
vi.mock('../lib/outbox-context', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/outbox-context')>(),
  useOutboxState: vi.fn(),
}));

// The phone's section page is /settings?section=<id>; each test sets the screen's own params.
const { params } = vi.hoisted(() => ({ params: {} as { section?: string } }));
vi.mock('expo-router', () => ({
  Redirect: ({ href }: { href: string }) => <span>redirect:{href}</span>,
  router: { replace: vi.fn(), navigate: vi.fn(), push: vi.fn(), dismissTo: vi.fn(), back: vi.fn(), canGoBack: vi.fn(() => false) },
  usePathname: () => '/settings',
  useLocalSearchParams: () => params,
  Stack: { Screen: ({ options }: { options: { title?: string; headerTitle?: string;
    headerShown?: boolean; headerLeft?: () => ReactNode; headerRight?: () => ReactNode } }) => <>
    <div data-testid="header-left" data-header-shown={String(options.headerShown)} data-title={options.title}
      data-header-title={options.headerTitle} data-has-header-title={String('headerTitle' in options)}>
      {options.headerLeft?.()}</div>
    <div data-testid="header-right">{options.headerRight?.()}</div>
  </> },
}));
vi.mock('expo-linking', () => ({ openURL: vi.fn().mockResolvedValue(true) }));
// Settings › General's Clear All Local Data imports the approval dialog, which reads the locale.
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));

const SECTION_TEST_IDS = ['settings-store', 'settings-tax', 'settings-printers', 'settings-card-readers', 'settings-scanner',
  'settings-theme', 'settings-register', 'settings-health'];

beforeEach(() => {
  vi.mocked(useOutboxState).mockReturnValue(null);
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  saveSession(localStorage, {
    baseUrl: 'https://store.test', email: 'admin@store.test',
    token: `header.${btoa(JSON.stringify({ exp: Date.now() / 1000 + 86400 }))}.signature`,
  });
});

afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); act(() => setWindowWidth(0)); delete params.section; });

async function mountFramed(width: number, height: number) {
  setWindowWidth(width, height);
  await act(async () => { render(<SessionProvider><AppFrame signedIn><SettingsScreen /></AppFrame></SessionProvider>); });
}

// The mocked Stack.Screen draws the header (its Menu button and avatar) in place, inside the list's ScrollView; skip it.
const listRows = () => within(screen.getByTestId('settings-list')).getAllByRole('button')
  .filter((row) => !screen.getByTestId('header-left').contains(row) && !screen.getByTestId('header-right').contains(row));

function AccountPublisher({ open }: { open: () => void }) {
  useFrameAccountPublisher({ displayName: 'Dana Cole', initials: 'DC', open });
  return null;
}

async function mountWithAccount(width: number, height: number, open: () => void) {
  setWindowWidth(width, height);
  await act(async () => {
    render(<SessionProvider><AppFrame signedIn><AccountPublisher open={open} /><SettingsScreen /></AppFrame></SessionProvider>);
  });
}

describe('Settings on a phone: a list of sections, each on its own page', () => {
  it('lists the wide nav\'s sections in its order, each with a chevron, under the frame\'s Menu and no section content', async () => {
    await mountFramed(1024, 768);
    const wideLabels = within(screen.getByTestId('settings-nav')).getAllByRole('button').map((item) => item.textContent);
    cleanup();
    await mountFramed(390, 844);
    expect(listRows().map((row) => row.textContent)).toEqual(wideLabels);
    expect(listRows().map((row) => row.getAttribute('aria-label'))).toEqual(wideLabels);
    expect(listRows().map((row) => row.dataset.testid)).toEqual(['settings-list-store', 'settings-list-tax', 'settings-list-printing',
      'settings-list-card-readers', 'settings-list-scanner', 'settings-list-theme', 'settings-list-register']);
    expect(screen.queryByTestId('settings-list-health')).toBeNull();
    for (const row of listRows()) expect(within(row).getByTestId('settings-list-chevron').querySelector('svg')).toBeTruthy();
    expect(screen.getByRole('main', { name: 'Settings' }).contains(screen.getByTestId('settings-list'))).toBe(true);
    for (const id of SECTION_TEST_IDS) expect(screen.queryByTestId(id)).toBeNull();
    const headerLeft = screen.getByTestId('header-left');
    expect(headerLeft.dataset.title).toBe('Settings');
    expect(headerLeft.dataset.headerShown).toBe('true');
    expect(headerLeft.contains(screen.getByTestId('frame-menu'))).toBe(true);
    expect(screen.queryByTestId('settings-back')).toBeNull();
  });

  it('opens General for the retired danger link', async () => {
    params.section = 'danger';
    await mountFramed(390, 844);
    expect(screen.getByTestId('header-left').dataset.title).toBe('General');
    expect(screen.getByTestId('settings-store')).toBeTruthy();
    expect(screen.getByTestId('settings-clear-local-data')).toBeTruthy();
  });

  it('redirects the retired health link to /health', async () => {
    params.section = 'health';
    await mountFramed(390, 844);
    expect(screen.getByText('redirect:/health')).toBeTruthy();
  });

  it('redirects the retired health link to /health on a wide window', async () => {
    params.section = 'health';
    await mountFramed(1024, 768);
    expect(screen.getByText('redirect:/health')).toBeTruthy();
    expect(screen.queryByTestId('settings-nav')).toBeNull();
  });

  it('shows the General note above the clear button', async () => {
    params.section = 'store';
    await mountFramed(390, 844);
    const note = screen.getByTestId('settings-clear-local-data-note');
    expect(note.compareDocumentPosition(screen.getByTestId('clear-local-data')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('tapping Tax pushes the Tax section page', async () => {
    await mountFramed(390, 844);
    fireEvent.click(screen.getByTestId('settings-list-tax'));
    expect(router.push).toHaveBeenCalledExactlyOnceWith({ pathname: '/settings', params: { section: 'tax' } });
  });

  it('a section page shows only that section, titled with its label, behind a "‹ Settings" back control', async () => {
    params.section = 'tax';
    await mountFramed(390, 844);
    const card = within(screen.getByRole('main', { name: 'Settings' })).getByTestId('settings-section-card');
    expect(within(card).getByTestId('settings-tax')).toBeTruthy();
    expect(within(card).getByTestId('settings-section-title').textContent).toBe('Tax');
    for (const id of SECTION_TEST_IDS.filter((id) => id !== 'settings-tax')) expect(screen.queryByTestId(id)).toBeNull();
    expect(screen.queryByTestId('settings-list')).toBeNull();
    const headerLeft = screen.getByTestId('header-left');
    expect(headerLeft.dataset).toMatchObject({ title: 'Tax', hasHeaderTitle: 'true', headerTitle: '' });
    expect(headerLeft.dataset.headerShown).toBe('true');
    const back = within(headerLeft).getByTestId('settings-back');
    expect(back.textContent).toBe('Settings');
    expect(back.getAttribute('aria-label')).toBe('Back to Settings');
    expect(within(headerLeft).queryByTestId('frame-menu')).toBeNull();
  });

  it.each([
    ['a refused sale', { pending: 1, sending: false, refused: { reason: 'x', status: 400 }, authRequired: false }],
    ['an expired sign-in', { pending: 1, sending: false, authRequired: true }],
  ] as const)('leaves the Tax header title to the strip for %s', async (_reason, state) => {
    vi.mocked(useOutboxState).mockReturnValue(state);
    params.section = 'tax';
    await mountFramed(390, 844);
    expect(screen.getByTestId('header-left').dataset).toMatchObject({ title: 'Tax', hasHeaderTitle: 'false' });
  });

  it('the General card holds four dividers including the Clear All Local Data row’s divider', async () => {
    params.section = 'store';
    await mountFramed(390, 844);
    const card = within(screen.getByTestId('settings-section-card'));
    expect(card.getAllByTestId('settings-group-divider')).toHaveLength(4);
  });

  it('the back control goes back when there is a page under it, and replaces with the list when there is not', async () => {
    params.section = 'tax';
    await mountFramed(390, 844);
    vi.mocked(router.canGoBack).mockReturnValue(true);
    fireEvent.click(screen.getByTestId('settings-back'));
    expect(router.back).toHaveBeenCalledOnce();
    expect(router.replace).not.toHaveBeenCalled();
    vi.mocked(router.canGoBack).mockReturnValue(false);
    fireEvent.click(screen.getByTestId('settings-back'));
    expect(router.replace).toHaveBeenCalledExactlyOnceWith('/settings');
    expect(router.back).toHaveBeenCalledOnce();
  });

  it('an unknown section shows the list', async () => {
    params.section = 'nope';
    await mountFramed(390, 844);
    expect(listRows()).toHaveLength(7);
    for (const id of SECTION_TEST_IDS) expect(screen.queryByTestId(id)).toBeNull();
    expect(screen.getByTestId('header-left').dataset.title).toBe('Settings');
  });

  it('wide: ?section=tax opens Tax in the split layout', async () => {
    params.section = 'tax';
    await mountFramed(1024, 768);
    expect(screen.getByTestId('settings-nav')).toBeTruthy();
    expect(screen.getByTestId('settings-nav-tax').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('settings-section-title').textContent).toBe('Tax');
    expect(screen.getByTestId('settings-tax')).toBeTruthy();
    expect(screen.queryByTestId('settings-list')).toBeNull();
    expect(screen.queryByTestId('settings-back')).toBeNull();
  });

  it('wide: ?section=card-readers opens Card readers', async () => {
    params.section = 'card-readers';
    setWindowWidth(1024, 768);
    const titles: (string | null)[] = [];
    await act(async () => { render(<SessionProvider><AppFrame signedIn><Profiler id="settings"
      onRender={() => titles.push(screen.getByTestId('settings-section-title').textContent)}>
      <SettingsScreen /></Profiler></AppFrame></SessionProvider>); });
    expect(titles[0]).toBe('Card readers');
    expect(screen.getByTestId('settings-nav-card-readers').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('settings-card-readers')).toBeTruthy();
  });

  it('wide: an unknown section opens General', async () => {
    params.section = 'nope';
    await mountFramed(1024, 768);
    expect(screen.getByTestId('settings-nav-store').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('settings-store')).toBeTruthy();
  });

  it('wide: a nav press after ?section= still chooses its own section', async () => {
    params.section = 'tax';
    await mountFramed(1024, 768);
    fireEvent.click(screen.getByTestId('settings-nav-register'));
    expect(screen.getByTestId('settings-nav-register').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('settings-register')).toBeTruthy();
  });

  it('wide: follows changed section params and keeps the choice for unknown or absent params', async () => {
    params.section = 'tax';
    setWindowWidth(1024, 768);
    const view = render(<SettingsScreen />, { wrapper: SessionProvider });
    for (const section of ['register', 'nope', undefined]) {
      params.section = section;
      view.rerender(<SettingsScreen />);
      expect(screen.getByTestId('settings-nav-register').getAttribute('aria-selected')).toBe('true');
    }
    params.section = 'danger';
    view.rerender(<SettingsScreen />);
    expect(screen.getByTestId('settings-nav-store').getAttribute('aria-selected')).toBe('true');
  });
});

describe('Settings on a phone carries the account avatar at the top right, as v2 (row 14a)', () => {
  it('the list header and each section page header have the avatar as their right button, opening the account', async () => {
    const open = vi.fn();
    await mountWithAccount(390, 844, open);
    const avatar = screen.getByTestId('area-user-menu');
    expect(screen.getByTestId('header-right').contains(avatar)).toBe(true);
    expect(listRows()).not.toContain(avatar);
    expect(listRows()).toHaveLength(7);
    expect(screen.getByTestId('area-user-menu-avatar').textContent).toBe('DC');
    fireEvent.click(avatar);
    expect(open).toHaveBeenCalledOnce();
    cleanup();
    params.section = 'tax';
    await mountWithAccount(390, 844, open);
    expect(screen.getByTestId('settings-tax')).toBeTruthy();
    const sectionAvatar = screen.getByTestId('area-user-menu');
    expect(screen.getByTestId('header-right').contains(sectionAvatar)).toBe(true);
    fireEvent.click(sectionAvatar);
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('a wide window has no avatar, and a phone has none until a Sale publishes the account', async () => {
    await mountWithAccount(1024, 768, vi.fn());
    expect(screen.getByTestId('settings-nav')).toBeTruthy();
    expect(screen.queryByTestId('area-user-menu')).toBeNull();
    cleanup();
    await mountFramed(390, 844);
    expect(screen.getByTestId('settings-list')).toBeTruthy();
    expect(screen.queryByTestId('area-user-menu')).toBeNull();
  });
});
