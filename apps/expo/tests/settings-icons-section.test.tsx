// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ICON_SETS, useIconSet } from '@tallyui/components';
import { AppIconSetProvider } from '../components/icon-choice';
import { saveSession } from '../lib/session';
import { SessionProvider } from '../lib/session-context';
import { chooseIcons, ICON_CHOICES, iconSetFor, subscribeIconChoice } from '../lib/icon-choice';
import SettingsScreen from '../components/settings-screen';

// The phone opens one section per page, named by the route's `section` param.
const { params } = vi.hoisted(() => ({ params: {} as { section?: string } }));
vi.mock('expo-router', () => ({
  Redirect: ({ href }: { href: string }) => <span>redirect:{href}</span>,
  router: { replace: vi.fn(), navigate: vi.fn(), back: vi.fn(), canGoBack: vi.fn(() => false) },
  useLocalSearchParams: () => params,
  Stack: { Screen: ({ options }: { options: { headerLeft?: () => ReactNode; headerRight?: () => ReactNode } }) => <>
    <div data-testid="header-left">{options.headerLeft?.()}</div>
    {options.headerRight?.()}
  </> },
}));
vi.mock('expo-linking', () => ({ openURL: vi.fn().mockResolvedValue(true) }));
// Settings › General's Clear All Local Data imports the approval dialog, which reads the locale.
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));

const baseUrl = 'https://store.test';

beforeEach(() => {
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  vi.stubGlobal('FontFace', class { async load() { return this; } });
  Object.defineProperty(document, 'fonts', { configurable: true, value: { add: vi.fn() } });
  saveSession(localStorage, {
    baseUrl, email: 'admin@store.test',
    token: `header.${btoa(JSON.stringify({ exp: Date.now() / 1000 + 86400 }))}.signature`,
  });
  params.section = 'theme';
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.clearAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); delete params.section; });

async function mount(children: ReactNode = <SettingsScreen />) {
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(<SessionProvider>{children}</SessionProvider>); });
  return view;
}

let seen: unknown;
function IconSetProbe() { seen = useIconSet(); return null; }

describe('SettingsScreen Icons section', () => {
  it('shows the four icon radios above Font with Match theme current', async () => {
    await mount();
    expect(screen.getByText('Icons')).toBeTruthy();
    expect(screen.getByText('The icon family the app uses on this device. Match theme follows the theme you chose. Saved on this till only.')).toBeTruthy();
    expect(screen.getByTestId('settings-icons-current').textContent).toBe('Current icons: Match theme');
    for (const id of ICON_CHOICES) {
      expect(screen.getByTestId(`icon-choice-${id}`).getAttribute('aria-checked')).toBe(String(id === 'auto'));
    }
    expect(screen.getByTestId('settings-icons').querySelectorAll('[role="radio"]')).toHaveLength(4);
    expect(screen.getByTestId('settings-icons').compareDocumentPosition(screen.getByTestId('settings-font')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('pressing Phosphor saves and notifies once; pressing it again changes nothing', async () => {
    const listener = vi.fn(), unsubscribe = subscribeIconChoice(listener);
    try {
      await mount();
      fireEvent.click(screen.getByText('Phosphor'));
      expect(screen.getByTestId('settings-icons-current').textContent).toBe('Current icons: Phosphor');
      expect(localStorage.getItem('medusapos.icons')).toBe('phosphor');
      expect(listener).toHaveBeenCalledExactlyOnceWith('phosphor');
      expect(screen.getByTestId('icon-choice-phosphor').getAttribute('aria-checked')).toBe('true');
      listener.mockClear();
      fireEvent.click(screen.getByText('Phosphor'));
      expect(listener).not.toHaveBeenCalled();
    } finally { unsubscribe(); }
  });

  it.each(['radio', 'words'])('marks a choice by its %s Saved or Not saved, each for 1200 ms from the latest', async (by) => {
    vi.useFakeTimers();
    const { unmount } = await mount();
    const press = (id: 'hugeicons' | 'phosphor' | 'tabler', label: string) =>
      fireEvent.click(by === 'radio' ? screen.getByTestId(`icon-choice-${id}`) : screen.getByText(label));
    const marks = () => screen.queryAllByTestId(/^(saved|failed)-/).map((mark) => [mark.dataset.testid, mark.getAttribute('role'), mark.textContent]);
    const saved = [['saved-icons', 'status', 'Saved']], failed = [['failed-icons', 'alert', 'Not saved']];
    const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
    press('hugeicons', 'Hugeicons');
    expect(marks()).toEqual(saved);
    wait(1000);
    const { setItem } = localStorage;
    const refuse = vi.fn(() => { throw new Error('denied'); });
    localStorage.setItem = refuse;
    press('phosphor', 'Phosphor');
    expect(marks()).toEqual(failed);
    expect(screen.getByText('Current icons: Phosphor').parentElement).toBe(screen.getByTestId('failed-icons').parentElement);
    expect(localStorage.getItem('medusapos.icons')).toBe('hugeicons');
    wait(1199);
    expect(marks()).toEqual(failed);
    wait(1);
    expect(marks()).toEqual([]);
    press('phosphor', 'Phosphor');
    expect(marks()).toEqual([]);
    expect(refuse).toHaveBeenCalledOnce();
    localStorage.setItem = setItem;
    const start = vi.spyOn(globalThis, 'setTimeout'), stop = vi.spyOn(globalThis, 'clearTimeout');
    press('tabler', 'Tabler 1.5');
    expect(marks()).toEqual(saved);
    const hold = start.mock.results[start.mock.calls.findIndex(([, ms]) => ms === 1200)].value;
    stop.mockClear();
    unmount();
    expect(stop.mock.calls.map(([timer]) => timer)).toContain(hold);
  });

  it('shows no mark without storage', async () => {
    await mount();
    vi.stubGlobal('localStorage', undefined);
    fireEvent.click(screen.getByTestId('icon-choice-phosphor'));
    expect(screen.getByText('Current icons: Phosphor')).toBeTruthy();
    expect(screen.queryAllByTestId(/^(saved|failed)-/)).toEqual([]);
  });

  it('draws each row preview from its own family', async () => {
    await mount();
    const html = (id: string) => screen.getByTestId(`icon-preview-${id}`).innerHTML;
    expect(html('hugeicons')).not.toBe(html('tabler'));
    expect(html('auto')).toBe(html('tabler'));
  });

  it('draws six glyphs per row, the third and fourth the family viewGrid and viewList, as v2', async () => {
    await mount();
    for (const id of ICON_CHOICES) {
      const glyphs = screen.getByTestId(`icon-preview-${id}`).querySelectorAll('svg');
      expect(glyphs).toHaveLength(6);
      const drawn = (name: 'viewGrid' | 'viewList') => {
        const Glyph = iconSetFor(id)[name]!;
        return render(<Glyph width={20} height={20} />).container.querySelector('svg')!.innerHTML;
      };
      expect([glyphs[2].innerHTML, glyphs[3].innerHTML]).toEqual([drawn('viewGrid'), drawn('viewList')]);
    }
  });
});

describe('AppIconSetProvider', () => {
  it('draws Tabler by default and applies a later choice to mounted readers', async () => {
    seen = undefined;
    await mount(<AppIconSetProvider><IconSetProbe /></AppIconSetProvider>);
    expect(seen).toBe(ICON_SETS.tabler);
    act(() => chooseIcons(localStorage, 'hugeicons'));
    expect(seen).toBe(ICON_SETS.hugeicons);
  });
});
