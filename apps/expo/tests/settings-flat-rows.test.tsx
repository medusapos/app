// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import SettingsScreen from '../components/settings-screen';
import { saveSession } from '../lib/session';
import { SessionProvider } from '../lib/session-context';
import { setWindowWidth } from './window-width';

const { params } = vi.hoisted(() => ({ params: {} as { section?: string } }));
vi.mock('expo-router', () => ({
  Redirect: () => null,
  router: { replace: vi.fn(), push: vi.fn(), back: vi.fn(), canGoBack: vi.fn(() => false) },
  useLocalSearchParams: () => params,
  Stack: { Screen: () => null },
}));
vi.mock('../lib/pos-connector', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/pos-connector')>(),
  createPosConnector: () => ({ id: 'medusa', searchCustomers: vi.fn().mockResolvedValue([]) }),
}));
vi.mock('../lib/outbox-context', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/outbox-context')>(), useOutboxState: () => null,
}));
vi.mock('expo-linking', () => ({ openURL: vi.fn().mockResolvedValue(true) }));
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));

beforeEach(() => {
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

afterEach(() => { cleanup(); vi.unstubAllGlobals(); act(() => setWindowWidth(0)); delete params.section; });

async function mount(width: number, section?: string) {
  params.section = section;
  setWindowWidth(width);
  await act(async () => { render(<SessionProvider><SettingsScreen /></SessionProvider>); });
}

type Fiber = { type: unknown; memoizedProps?: { className?: string }; return: Fiber | null };
function classes(node: Element) {
  const key = Object.keys(node).find((name) => name.startsWith('__reactFiber$'))!;
  const host = (node as unknown as Record<string, Fiber>)[key];
  for (let fiber = host.return; fiber && typeof fiber.type !== 'string'; fiber = fiber.return) {
    if (fiber.memoizedProps?.className) return fiber.memoizedProps.className.split(/\s+/);
  }
  return [];
}

function expectFlatLabel(node: Element) {
  const label = classes(node);
  expect(label).toEqual(expect.arrayContaining(['text-sm', 'font-normal', 'text-muted-foreground']));
  expect(label).not.toContain('font-medium');
}

it('S1 lets the wide Default customer field shrink within its value column', async () => {
  await mount(768);
  const field = classes(screen.getByTestId('settings-default-customer-field'));
  expect(field).toEqual(expect.arrayContaining(['w-full', 'max-w-72']));
  expect(field).not.toContain('w-72');
});

it('S1 keeps the narrow Default customer field at w-44', async () => {
  await mount(390, 'store');
  expect(classes(screen.getByTestId('settings-default-customer-field'))).toContain('w-44');
});

it('S2 left-aligns Store name and Sales channel in the General section card', async () => {
  await mount(768);
  for (const id of ['settings-store-name', 'settings-store-sales-channel']) {
    const value = classes(screen.getByTestId(id));
    expect(value).toContain('text-foreground');
    expect(value).not.toContain('text-right');
  }
});

it('aligns the wide General cashier switch at the right edge', async () => {
  await mount(1024);
  expectFlatLabel(screen.getByText('Default customer is cashier'));
  const wrapper = classes(screen.getByTestId('settings-default-customer-is-cashier').parentElement!);
  expect(wrapper).toEqual(expect.arrayContaining(['shrink-0', 'items-end']));
  expect(wrapper).not.toContain('flex-1');
  expect(wrapper).not.toContain('items-start');
});

it('keeps the wide Store name value at the start of the value column', async () => {
  await mount(1024);
  expectFlatLabel(screen.getByText('Store name'));
  expect(classes(screen.getByTestId('settings-store-name').parentElement!))
    .toEqual(expect.arrayContaining(['min-w-0', 'flex-1', 'items-start']));
});

it('mutes only the unchosen wide navigation labels', async () => {
  await mount(1024);
  const tax = within(screen.getByTestId('settings-nav-tax')).getByText('Tax');
  expect(classes(tax)).toEqual(expect.arrayContaining(['text-sm', 'text-muted-foreground']));
  const general = classes(within(screen.getByTestId('settings-nav-store')).getByText('General'));
  expect(general).toContain('text-foreground');
  expect(general).not.toContain('text-muted-foreground');
  expect(general).toContain('text-sm');
});

it('keeps the phone General cashier switch on the same line as the label', async () => {
  await mount(390, 'store');
  const label = screen.getByText('Default customer is cashier');
  expectFlatLabel(label);
  const wrapper = screen.getByTestId('settings-default-customer-is-cashier').parentElement!;
  expect(classes(wrapper)).toEqual(expect.arrayContaining(['shrink-0', 'items-end']));
  expect(wrapper.parentElement).toBe(label.parentElement!.parentElement);
  expect(classes(wrapper.parentElement!)).toContain('flex-row');
});

it('pairs the muted phone list label with a right-aligned chevron', async () => {
  await mount(390);
  const tax = within(screen.getByTestId('settings-list-tax'));
  expectFlatLabel(tax.getByText('Tax'));
  expect(classes(tax.getByTestId('settings-list-chevron').parentElement!))
    .toEqual(expect.arrayContaining(['shrink-0', 'items-end']));
});
