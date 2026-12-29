// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import LoginScreen from '../app/login';
import { storeConfig } from '../lib/config';
import { saveSession, SESSION_EXPIRED_MESSAGE } from '../lib/session';
import { SessionProvider, useSession } from '../lib/session-context';

vi.mock('expo-router', () => ({ Redirect: () => null, Stack: { Screen: () => null }, router: { replace: vi.fn(), push: vi.fn() } }));
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('expo-linking', () => ({ openURL: vi.fn() }));
vi.mock('../lib/product-cache', () => ({ clearProductCache: vi.fn().mockResolvedValue(undefined) }));

const SESSION_KEY = 'medusapos.session';
const jwt = (subject: string) => `header.${btoa(JSON.stringify({ sub: subject, exp: Math.floor(Date.now() / 1000) + 86_400 }))}.signature`;
const ended = { baseUrl: 'https://store.test', email: 'ana@store.test', token: jwt('ana') };
let context: ReturnType<typeof useSession>;

// As the app: the sign-in page mounts once the session is gone.
function App() {
  context = useSession();
  return context.session ? <span>till</span> : <LoginScreen />;
}
const mount = () => act(async () => render(<SessionProvider><App /></SessionProvider>));
const field = (name: string) => screen.getByLabelText<HTMLInputElement>(name);
const type = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });
const form = () => ({ address: field("Your store's address").value, email: field('Email').value, password: field('Password').value,
  notice: screen.queryByRole('alert')?.textContent ?? null });
let local: Map<string, string>;
let tab: Map<string, string>;
function stubStorage(name: 'localStorage' | 'sessionStorage') {
  const data = new Map<string, string>();
  vi.stubGlobal(name, {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  return data;
}
/** Every key of both web storages, and the page's own address. */
const kept = () => ({ local: Object.fromEntries(local), session: Object.fromEntries(tab), href: location.href });
async function signIn(baseUrl: string, email: string) {
  type("Your store's address", baseUrl);
  type('Email', email);
  type('Password', 'secret-of-the-cashier');
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  await waitFor(() => expect(context.session).toMatchObject({ baseUrl, email }));
}

beforeEach(() => {
  local = stubStorage('localStorage');
  tab = stubStorage('sessionStorage');
  localStorage.setItem('medusapos.theme', 'dark');
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url) => new Response(JSON.stringify(String(url).endsWith('/auth/user/emailpass')
    ? { token: ended.token } : String(url).endsWith('/admin/users/me') ? { user: { first_name: 'Ana' } } : {}))));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

// "Sign out" and "Hand to …" both call signOut (user-sheet.test.tsx).
it.each<[string, () => void]>([
  ['S1, S2: by hand', () => act(() => context.signOut())],
  ['S3: by hand, deferred while a sale is saved', () => {
    act(() => context.setSaleHold('saving'));
    act(() => context.signOut());
    expect(context.session).not.toBeNull();
    act(() => context.setSaleHold(null));
  }],
])('%s keeps only the address, and stores nothing', async (_name, end) => {
  await mount();
  await signIn(ended.baseUrl, ended.email);
  const before = kept();
  expect(before.local[SESSION_KEY]).toContain(ended.token);
  end();
  expect(form()).toEqual({ address: ended.baseUrl, email: '', password: '', notice: null });
  expect(document.activeElement).toBe(field('Email'));
  // Only the session went; no key was added or changed, the cashier names from the sign-in included.
  const { [SESSION_KEY]: _session, ...rest } = before.local;
  expect(kept()).toEqual({ ...before, local: rest });
  expect(document.documentElement.outerHTML).not.toMatch(/ana@store\.test|secret-of-the-cashier/);

  fireEvent.click(screen.getByTestId('login-url-clear'));
  expect(field("Your store's address").value).toBe('');
});

it('S1 from a stored session writes no address, email or token', async () => {
  saveSession(localStorage, ended);
  await mount();
  const { href } = location;
  act(() => context.signOut());
  expect(form()).toEqual({ address: ended.baseUrl, email: '', password: '', notice: null });
  expect(kept()).toEqual({ local: { 'medusapos.theme': 'dark' }, session: {}, href });
  expect(JSON.stringify(kept())).not.toMatch(/store\.test|header\./);
});

it('S4: an expired session keeps the address and the email under its notice', async () => {
  saveSession(localStorage, ended);
  await mount();
  act(() => context.reportUnauthorized());
  expect(form()).toEqual({ address: ended.baseUrl, email: ended.email, password: '', notice: SESSION_EXPIRED_MESSAGE });
  expect(localStorage.getItem(SESSION_KEY)).toBeNull();
});

it('S5: a sign-out by hand right after the expiry keeps only the address', async () => {
  saveSession(localStorage, ended);
  await mount();
  act(() => { context.reportUnauthorized(); context.signOut(); });
  expect(form()).toEqual({ address: ended.baseUrl, email: '', password: '', notice: null });
});

it('S6: a reload after a sign-out by hand shows the default address', async () => {
  saveSession(localStorage, ended);
  await mount();
  act(() => context.signOut());
  cleanup();
  await mount();
  expect(context.signedOutAs).toBeNull();
  expect(ended.baseUrl).not.toBe(storeConfig.defaultBaseUrl);
  expect(form()).toEqual({ address: storeConfig.defaultBaseUrl, email: '', password: '', notice: null });
});

it('S7: another store signed in to after a sign-out by hand is the only session', async () => {
  saveSession(localStorage, ended);
  await mount();
  act(() => context.signOut());
  await signIn('https://other.test', 'ben@other.test');
  expect(context.signOutNotice).toBeNull();
  expect(context.signedOutAs).toBeNull();
  expect(JSON.parse(localStorage.getItem(SESSION_KEY)!)).toMatchObject({ baseUrl: 'https://other.test', email: 'ben@other.test' });
  expect(JSON.stringify(kept())).not.toContain('store.test');
});
