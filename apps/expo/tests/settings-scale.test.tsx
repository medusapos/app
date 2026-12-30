// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { ToggleGroupProps } from '@tallyui/components';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SCALE_VARIABLE_NAMES } from '@tallyui/theme';
import { AppScale } from '../components/app-scale';
import { saveSession } from '../lib/session';
import { SessionProvider } from '../lib/session-context';
import { subscribeScaleChoice } from '../lib/scale-choice';
import SettingsScreen from '../components/settings-screen';
import { setWindowWidth } from './window-width';

const toggleGroups = vi.hoisted(() => [] as ToggleGroupProps[]);
vi.mock('@tallyui/components', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tallyui/components')>();
  return { ...actual, ToggleGroup: (props: ToggleGroupProps) => {
    toggleGroups.push(props);
    return <actual.ToggleGroup {...props} />;
  } };
});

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

beforeEach(() => {
  toggleGroups.length = 0;
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: vi.fn((key: string, value: string) => { data.set(key, value); }),
    removeItem: (key: string) => { data.delete(key); },
  });
  saveSession(localStorage, {
    baseUrl: 'https://store.test', email: 'admin@store.test',
    token: `header.${btoa(JSON.stringify({ exp: Date.now() / 1000 + 86400 }))}.signature`,
  });
  params.section = 'theme';
});

afterEach(() => {
  cleanup();
  setWindowWidth(0, 0);
  vi.clearAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers();
  delete params.section;
});

// The className the nearest component above a DOM node was given (react-native-web leaves it off the DOM).
type Fiber = { type: unknown; memoizedProps?: { className?: string }; return: Fiber | null };
function classes(node: Element): string[] {
  let fiber = (node as unknown as Record<string, Fiber>)[Object.keys(node).find((name) => name.startsWith('__reactFiber$'))!].return;
  while (fiber && typeof fiber.type !== 'string' && !fiber.memoizedProps?.className) fiber = fiber.return;
  return fiber && typeof fiber.type !== 'string' ? fiber.memoizedProps!.className!.split(/\s+/) : [];
}

async function mount() {
  await act(async () => { render(<SessionProvider><AppScale><SettingsScreen /></AppScale></SessionProvider>); });
}

describe('SettingsScreen Scale choice', () => {
  it('moves Saved from theme to scale for 1200 ms after the latest successful write', async () => {
    vi.useFakeTimers();
    await mount();
    expect(screen.queryByTestId('saved-scale')).toBeNull();
    fireEvent.click(screen.getByTestId('theme-tile-dark'));
    expect(screen.getByTestId('saved-theme')).toBeTruthy();
    for (const id of ['compact', 'regular']) {
      fireEvent.click(screen.getByTestId(`scale-choice-${id}`));
      expect(screen.queryByTestId('saved-theme')).toBeNull();
      expect(screen.getByTestId('saved-scale').textContent).toBe('Saved');
      act(() => { vi.advanceTimersByTime(1199); });
      expect(screen.getByTestId('saved-scale').getAttribute('role')).toBe('status');
    }
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.queryByTestId('saved-scale')).toBeNull();
    vi.mocked(localStorage.setItem).mockImplementation(() => { throw new Error('denied'); });
    fireEvent.click(screen.getByTestId('scale-choice-spacious'));
    expect(screen.queryByTestId('saved-scale')).toBeNull();
    expect(screen.getByTestId('failed-scale').textContent).toBe('Not saved');
    expect(screen.getByTestId('failed-scale').getAttribute('role')).toBe('alert');
    expect(screen.getByTestId('settings-scale-current').textContent).toBe('Current scale: Spacious');
    expect(document.documentElement.style.getPropertyValue('--text-base')).toBe('16px');
    act(() => { vi.advanceTimersByTime(1199); });
    expect(screen.getByTestId('failed-scale')).toBeTruthy();
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.queryByTestId('failed-scale')).toBeNull();
  });

  it('renders Scale as an attached toggle group', async () => {
    await mount();
    expect(toggleGroups).toContainEqual(expect.objectContaining({ 'aria-label': 'Scale', attached: true }));
  });

  it('shows four choices inside Theme, with Auto pressed by default at phone width', async () => {
    await mount();
    const block = screen.getByTestId('settings-scale');
    expect(screen.getByTestId('settings-theme').contains(block)).toBe(true);
    expect(within(block).getByText('Scale')).toBeTruthy();
    expect(within(block).getByText('Auto follows the window size. Saved on this till only.')).toBeTruthy();
    const group = within(block).getByRole('group', { name: 'Scale' });
    expect(within(group).getAllByRole('button').map((button) => button.textContent)).toEqual(['Auto', 'Compact', 'Regular', 'Spacious']);
    for (const label of ['Auto', 'Compact', 'Regular', 'Spacious']) {
      expect(within(group).getByRole('button', { name: label }).getAttribute('aria-pressed')).toBe(String(label === 'Auto'));
    }
    expect(document.documentElement.style.getPropertyValue('--text-base')).toBe('13px');
    expect(document.documentElement.style.getPropertyValue('--spacing')).toBe('3.5px');
    expect(within(block).getByTestId('settings-scale-current').textContent).toBe('Current scale: Auto');
    fireEvent.click(within(group).getByRole('button', { name: 'Compact' }));
    expect(within(block).getByTestId('settings-scale-current').textContent).toBe('Current scale: Compact');
  });

  it('applies and stores Compact, Auto and Spacious app-wide', async () => {
    await mount();
    fireEvent.click(screen.getByRole('button', { name: 'Compact' }));
    expect(localStorage.getItem('medusapos.scale')).toBe('compact');
    expect(screen.getByTestId('scale-choice-compact').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('scale-choice-regular').getAttribute('aria-pressed')).toBe('false');
    expect(document.documentElement.style.getPropertyValue('--text-base')).toBe('13px');
    expect(document.documentElement.style.getPropertyValue('--spacing')).toBe('3.5px');
    fireEvent.click(screen.getByRole('button', { name: 'Auto' }));
    expect(localStorage.getItem('medusapos.scale')).toBe('auto');
    expect(document.documentElement.style.getPropertyValue('--text-base')).toBe('13px');
    fireEvent.click(screen.getByRole('button', { name: 'Spacious' }));
    expect(document.documentElement.style.getPropertyValue('--text-base')).toBe('16px');
    expect(document.documentElement.style.getPropertyValue('--spacing')).toBe('5px');
  });

  it('Auto resolves to regular in the wide split layout', async () => {
    setWindowWidth(1024, 768);
    localStorage.setItem('medusapos.scale', 'auto');
    await mount();
    fireEvent.click(screen.getByTestId('settings-nav-theme'));
    expect(screen.getByTestId('scale-choice-auto').getAttribute('aria-pressed')).toBe('true');
    expect(document.documentElement.style.getPropertyValue('--text-base')).toBe('14px');
  });

  it('tints only the chosen segment, with TallyUI\'s attached bg-selected (6.20.0)', async () => {
    localStorage.setItem('medusapos.scale', 'compact');
    await mount();
    expect(classes(screen.getByTestId('scale-choice-compact'))).toContain('bg-selected');
    for (const other of ['auto', 'regular', 'spacious']) expect(classes(screen.getByTestId(`scale-choice-${other}`))).not.toContain('bg-selected');
  });

  it('a stored Spacious choice is pressed on open', async () => {
    localStorage.setItem('medusapos.scale', 'spacious');
    await mount();
    expect(screen.getByTestId('scale-choice-spacious').getAttribute('aria-pressed')).toBe('true');
    expect(document.documentElement.style.getPropertyValue('--text-base')).toBe('16px');
    expect(screen.getByTestId('settings-scale-current').textContent).toBe('Current scale: Spacious');
  });

  it('pressing the pressed Auto writes nothing and notifies nobody', async () => {
    const listener = vi.fn(), unsubscribe = subscribeScaleChoice(listener);
    try {
      await mount();
      vi.mocked(localStorage.setItem).mockClear();
      fireEvent.click(screen.getByRole('button', { name: 'Auto' }));
      expect(localStorage.setItem).not.toHaveBeenCalled();
      expect(screen.queryByTestId('saved-scale')).toBeNull();
      expect(localStorage.getItem('medusapos.scale')).toBeNull();
      expect(listener).not.toHaveBeenCalled();
      expect(screen.getByTestId('scale-choice-auto').getAttribute('aria-pressed')).toBe('true');
    } finally { unsubscribe(); }
  });

  it('removes all root scale variables on cleanup', async () => {
    await mount();
    cleanup();
    for (const name of SCALE_VARIABLE_NAMES) expect(document.documentElement.style.getPropertyValue(name)).toBe('');
  });
});
