// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ICON_SETS, useIconSet } from '@tallyui/components';
import { AppIconSetProvider } from '../components/icon-choice';
import { saveSession } from '../lib/session';
import { SessionProvider } from '../lib/session-context';
import { chooseIcons, ICON_CHOICES, iconSetFor, subscribeIconChoice } from '../lib/icon-choice';
import SettingsScreen from '../app/settings';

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

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.clearAllMocks(); vi.unstubAllGlobals(); delete params.section; });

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
