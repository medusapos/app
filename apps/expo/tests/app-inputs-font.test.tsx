// @vitest-environment jsdom
import type { ReactElement } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FontProvider } from '@tallyui/components';
import { PortalHost } from '@tallyui/primitives';
import LoginScreen from '../app/login';
import SettingsScreen from '../components/settings-screen';
import { CustomerEditor } from '../components/customer-editor';
import { AppFontProvider } from '../components/font-choice';
import { EditableRegularPrice } from '../components/products-edit-price-cell';
import { SignInAgain } from '../components/sign-in-again';
import { saveSession } from '../lib/session';
import { SessionProvider } from '../lib/session-context';

// The Regular price is an input on a native till only.
vi.mock('@tallyui/components', async (importOriginal) => ({
  ...await importOriginal<typeof import('@tallyui/components')>(), KEYPAD_CELLS: false,
}));
vi.mock('expo-router', () => ({ Stack: { Screen: () => null }, useLocalSearchParams: () => ({ section: 'register' }) }));
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('expo-linking', () => ({ openURL: vi.fn() }));
vi.mock('../lib/outbox-context', () => ({
  useOutboxContext: () => ({ state: { pending: 1, authRequired: true }, flush: vi.fn() }), useOutboxState: () => null,
}));

beforeEach(() => {
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function signedIn() {
  saveSession(localStorage, { baseUrl: 'https://store.test', email: 'admin@store.test',
    token: `header.${btoa(JSON.stringify({ exp: Date.now() / 1000 + 86400 }))}.signature` });
}

function checkFace(component: ReactElement, getInput: () => HTMLElement, face = 'DM Sans') {
  it(`draws ${face} under instrument`, () => {
    render(<FontProvider font="instrument">{component}</FontProvider>);
    expect(getInput().style.fontFamily).toContain(face);
  });
  it('has no inline face without a font provider', () => {
    render(component);
    expect(getInput().style.fontFamily).toBe('');
  });
}

describe.each(["Your store's address", 'Email', 'Password'])('Login: %s', (label) => {
  checkFace(<SessionProvider><LoginScreen /></SessionProvider>, () => screen.getByLabelText(label));
});

describe('Settings: Till name', () => {
  beforeEach(signedIn);
  checkFace(<SessionProvider><SettingsScreen /></SessionProvider>, () => screen.getByLabelText('Till name'));
});

describe('Sign in again: Password', () => {
  beforeEach(signedIn);
  checkFace(<SessionProvider><SignInAgain /></SessionProvider>, () => {
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    return screen.getByLabelText('Password');
  });
});

describe.each(['Address line 1'])('Customer editor: %s', (label) => {
  checkFace(<CustomerEditor customer={null} save={vi.fn()} onUnauthorized={vi.fn()} />, () => screen.getByLabelText(label));
});

describe('Customer editor: Country search', () => {
  checkFace(<><CustomerEditor customer={null} save={vi.fn()} onUnauthorized={vi.fn()} /><PortalHost /></>, () => {
    fireEvent.click(screen.getByRole('button', { name: 'Country' }));
    return screen.getByLabelText('Country search');
  });
});

describe('Products: Regular price', () => {
  checkFace(<EditableRegularPrice row={{ kind: 'variant', id: 'v1', sub: false, label: 'Shirt', name: 'Shirt',
    sku: '', barcode: '', price: '€10.00', regularPrice: '€10.00', salePrice: '', onSale: false,
    createdAt: '', updatedAt: '', stockValue: undefined, priceValue: 10,
    stock: '', stockStatus: 'unknown', categories: '', categoryIds: [], tagIds: [], collectionId: null, type: '', attributes: '' }}
    edit={{ targetOf: () => ({ productId: 'p1', variantId: 'v1' }), stateOf: () => ({ phase: 'idle', snapshot: null, notice: null }),
      open: vi.fn(), commit: vi.fn(), dismiss: vi.fn() }} readOnly={null} />,
  () => screen.getByTestId('product-edit-basePrice-v1'), 'JetBrains Mono');
});

describe('AppFontProvider', () => {
  it('applies the stored font without inserting an input stylesheet', async () => {
    localStorage.setItem('medusapos.font', 'instrument');
    vi.stubGlobal('FontFace', class { async load() { return this; } });
    Object.defineProperty(document, 'fonts', { configurable: true, value: { add: vi.fn() } });
    await act(async () => { render(<AppFontProvider><SessionProvider><LoginScreen /></SessionProvider></AppFontProvider>); });
    await waitFor(() => expect(screen.getByLabelText('Email').style.fontFamily).toContain('DM Sans'));
    expect(document.querySelector('style[data-medusapos-input-font]')).toBeNull();
  });
});
