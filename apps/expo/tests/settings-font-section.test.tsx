// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useFontType } from '@tallyui/components';
import { AppFontProvider } from '../components/font-choice';
import { saveSession } from '../lib/session';
import { SessionProvider } from '../lib/session-context';
import * as fontChoice from '../lib/font-choice';
import { chooseFont, FONT_CHOICES, FONT_LABELS, subscribeFontChoice } from '../lib/font-choice';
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

function FontProbe() {
  const { setId, status, type } = useFontType();
  return <span>{setId} / {status} / {type.body ?? 'no body'}</span>;
}

describe('SettingsScreen Font section', () => {
  it('shows the five font radios after the theme tiles with System checked by default', async () => {
    await mount();
    expect(screen.getByText('Fonts')).toBeTruthy();
    expect(screen.getByText("The typeface this till's text uses. Saved on this till only.")).toBeTruthy();
    expect(screen.getByText('Current fonts: System')).toBeTruthy();
    expect(within(screen.getByTestId('settings-font')).getAllByRole('radio')).toHaveLength(5);
    for (const id of FONT_CHOICES) {
      expect(screen.getByRole('radio', { name: FONT_LABELS[id] })).toBeTruthy();
      expect(screen.getByTestId(`font-choice-${id}`).getAttribute('aria-checked')).toBe(String(id === 'system'));
    }
    expect(screen.getByTestId('settings-theme-choice').compareDocumentPosition(screen.getByTestId('settings-font')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows a stored Space Grotesk choice checked on open', async () => {
    localStorage.setItem('medusapos.font', 'grotesk');
    await mount();
    expect(screen.getByTestId('font-choice-grotesk').getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText('Current fonts: Space Grotesk')).toBeTruthy();
  });

  it('pressing Manrope saves and notifies once; pressing it again changes nothing', async () => {
    const listener = vi.fn(), unsubscribe = subscribeFontChoice(listener);
    try {
      await mount();
      const save = vi.spyOn(localStorage, 'setItem');
      fireEvent.click(screen.getByRole('radio', { name: 'Manrope' }));
      expect(save).toHaveBeenCalledExactlyOnceWith('medusapos.font', 'manrope');
      expect(localStorage.getItem('medusapos.font')).toBe('manrope');
      expect(listener).toHaveBeenCalledExactlyOnceWith('manrope');
      expect(screen.getByTestId('font-choice-manrope').getAttribute('aria-checked')).toBe('true');
      expect(screen.getByTestId('font-choice-system').getAttribute('aria-checked')).toBe('false');
      expect(screen.getByText('Current fonts: Manrope')).toBeTruthy();
      save.mockClear();
      listener.mockClear();
      fireEvent.click(screen.getByRole('radio', { name: 'Manrope' }));
      expect(save).not.toHaveBeenCalled();
      expect(listener).not.toHaveBeenCalled();
    } finally { unsubscribe(); }
  });

  it.each(['radio', 'words'])('marks a choice by its %s Saved or Not saved, each for 1200 ms from the latest', async (by) => {
    vi.useFakeTimers();
    const { unmount } = await mount();
    const press = (id: 'manrope' | 'grotesk' | 'fraunces', label: string) =>
      fireEvent.click(by === 'radio' ? screen.getByTestId(`font-choice-${id}`) : screen.getByText(label));
    const marks = () => screen.queryAllByTestId(/^(saved|failed)-/).map((mark) => [mark.dataset.testid, mark.getAttribute('role'), mark.textContent]);
    const saved = [['saved-fonts', 'status', 'Saved']], failed = [['failed-fonts', 'alert', 'Not saved']];
    const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
    press('manrope', 'Manrope');
    expect(marks()).toEqual(saved);
    wait(1000);
    const { setItem } = localStorage;
    const refuse = vi.fn(() => { throw new Error('denied'); });
    localStorage.setItem = refuse;
    press('grotesk', 'Space Grotesk');
    expect(marks()).toEqual(failed);
    expect(screen.getByText('Current fonts: Space Grotesk').parentElement).toBe(screen.getByTestId('failed-fonts').parentElement);
    expect(localStorage.getItem('medusapos.font')).toBe('manrope');
    wait(1199);
    expect(marks()).toEqual(failed);
    wait(1);
    expect(marks()).toEqual([]);
    press('grotesk', 'Space Grotesk');
    expect(marks()).toEqual([]);
    expect(refuse).toHaveBeenCalledOnce();
    localStorage.setItem = setItem;
    const start = vi.spyOn(globalThis, 'setTimeout'), stop = vi.spyOn(globalThis, 'clearTimeout');
    press('fraunces', 'DM Sans · Fraunces');
    expect(marks()).toEqual(saved);
    const hold = start.mock.results[start.mock.calls.findIndex(([, ms]) => ms === 1200)].value;
    stop.mockClear();
    unmount();
    expect(stop.mock.calls.map(([timer]) => timer)).toContain(hold);
  });

  it('shows no mark without storage', async () => {
    await mount();
    vi.stubGlobal('localStorage', undefined);
    fireEvent.click(screen.getByTestId('font-choice-grotesk'));
    expect(screen.getByText('Current fonts: Space Grotesk')).toBeTruthy();
    expect(screen.queryAllByTestId(/^(saved|failed)-/)).toEqual([]);
  });

  it('loads all preview families once in a single call when opened', async () => {
    const load = vi.spyOn(fontChoice, 'loadFontFaces');
    await mount();
    expect(load).toHaveBeenCalledTimes(1);
    expect([...load.mock.calls[0][0]].sort()).toEqual([
      'DM Sans', 'Fraunces', 'Instrument Serif', 'JetBrains Mono', 'Manrope', 'Space Grotesk',
    ]);
  });

  it('previews the body, number and total faces, including italic display faces', async () => {
    await mount();
    for (const [id, body, num, display, italic] of [
      ['instrument', 'DM Sans', 'JetBrains Mono', 'Instrument Serif', true],
      ['manrope', 'Manrope', 'Manrope', 'Manrope', false],
    ] as const) {
      const row = screen.getByTestId(`font-samples-${id}`);
      expect(row.getAttribute('aria-hidden')).toBe('true');
      const sample = within(row).getByTestId(`font-preview-${id}`);
      const number = within(row).getByTestId(`font-preview-${id}-number`);
      const total = within(row).getByTestId(`font-preview-${id}-total`);
      expect(sample.textContent).toBe('Aa');
      expect(sample.style.fontFamily).toContain(body);
      expect(number.textContent).toBe('12.50');
      expect(number.style.fontFamily).toContain(num);
      expect(total.textContent).toBe('Total');
      expect(total.style.fontFamily).toContain(display);
      // React Native Web leaves the utility classes off the DOM.
      type Fiber = { memoizedProps?: { className?: string }; return: Fiber | null };
      const key = Object.keys(total).find((name) => name.startsWith('__reactFiber$'))!;
      let fiber = (total as unknown as Record<string, Fiber>)[key].return;
      while (fiber && !fiber.memoizedProps?.className) fiber = fiber.return;
      const classes = fiber?.memoizedProps?.className?.split(/\s+/);
      expect(classes).toContain('font-semibold');
      expect(classes?.includes('italic')).toBe(italic);
    }
  });

  it('previews Manrope in its own face and System without a family even with a font applied', async () => {
    localStorage.setItem('medusapos.font', 'grotesk');
    await mount(<AppFontProvider><SettingsScreen /><FontProbe /></AppFontProvider>);
    await screen.findByText('grotesk / loaded / Space Grotesk');
    expect(screen.getByTestId('font-preview-manrope').textContent).toBe('Aa');
    expect(screen.getByTestId('font-preview-manrope').style.fontFamily).toContain('Manrope');
    expect(screen.getByTestId('font-preview-system').textContent).toBe('Aa');
    expect(screen.getByTestId('font-preview-system').style.fontFamily).toBe('');
    expect(screen.getByTestId('font-preview-system-number').style.fontFamily).toBe('');
    expect(screen.getByTestId('font-preview-system-total').style.fontFamily).toBe('');
  });
});

describe('AppFontProvider', () => {
  it('loads the stored set app-wide and applies a later choice to mounted readers', async () => {
    localStorage.setItem('medusapos.font', 'grotesk');
    await mount(<AppFontProvider><FontProbe /></AppFontProvider>);
    expect(await screen.findByText('grotesk / loaded / Space Grotesk')).toBeTruthy();
    act(() => chooseFont(localStorage, 'fraunces'));
    await waitFor(() => expect(screen.getByText('fraunces / loaded / DM Sans')).toBeTruthy());
  });

  it('keeps system typography when FontFace is unavailable', async () => {
    vi.stubGlobal('FontFace', undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    localStorage.setItem('medusapos.font', 'grotesk');
    await mount(<AppFontProvider><FontProbe /></AppFontProvider>);
    expect(await screen.findByText('grotesk / failed / no body')).toBeTruthy();
  });
});
