// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { Linking, Platform } from 'react-native';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { PortalHost } from '@tallyui/primitives';
import { medusaSearchCustomers, medusaSearchCustomersPage } from '@tallyui/connector-medusa';
import { useScanHub } from '@tallyui/pos';
import { router } from 'expo-router';
import { DEFAULT_SCANNER_SETTINGS, loadScannerSettings, saveScannerSettings, useScannerSettings } from '../lib/scanner-settings';
import { playScanTone } from '../lib/scan-beep';
import { READ_LIMIT_MS } from '../lib/limited-fetch';
import { saveSession } from '../lib/session';
import { SessionProvider } from '../lib/session-context';
import { loadTillName, useTillName } from '../lib/till-name';
import { loadDefaultCustomer, saveDefaultCustomer } from '../lib/default-customer';
import { loadDefaultCustomerIsCashier } from '../lib/cashier-customer';
import SettingsScreen from '../components/settings-screen';
import { AppFrame } from '../components/app-frame';
import { DeviceScannerProvider } from '../components/device-scanner';
import { setWindowWidth } from './window-width';

const { searchCustomers, searchCustomersPage, paging } = vi.hoisted(() => ({
  searchCustomers: vi.fn().mockResolvedValue([]), searchCustomersPage: vi.fn(), paging: { enabled: false },
}));
vi.mock('../lib/scan-beep', () => ({ playScanTone: vi.fn(), vibrateScanFailure: vi.fn() }));
vi.mock('../lib/pos-connector', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/pos-connector')>(),
  createPosConnector: () => ({ id: 'medusa', searchCustomers, searchCustomersPage: paging.enabled ? searchCustomersPage : undefined }),
}));

// The phone opens one section per page, named by the route's `section` param.
const { params } = vi.hoisted(() => ({ params: {} as { section?: string } }));
vi.mock('expo-router', () => ({
  Redirect: ({ href }: { href: string }) => <span>redirect:{href}</span>,
  router: { replace: vi.fn(), navigate: vi.fn(), push: vi.fn(), dismissTo: vi.fn() }, usePathname: () => '/settings',
  useLocalSearchParams: () => params,
  Stack: { Screen: ({ options }: { options: { title?: string; headerShown?: boolean; headerLeft?: () => ReactNode; headerRight?: () => ReactNode } }) => <>
    <div data-testid="header-left" data-header-shown={String(options.headerShown)} data-title={options.title}>
      {options.headerLeft?.()}</div>
    {options.headerRight?.()}
  </> },
}));
vi.mock('expo-linking', () => ({ openURL: vi.fn().mockResolvedValue(true) }));
// Settings › General's Clear All Local Data imports the approval dialog, which reads the locale.
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));

const baseUrl = 'https://store.test';
const email = 'admin@store.test';

function signInAs(cashierEmail: string) {
  saveSession(localStorage, {
    baseUrl, email: cashierEmail,
    token: `header.${btoa(JSON.stringify({ exp: Date.now() / 1000 + 86400 }))}.signature`,
  });
}

beforeEach(() => {
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  signInAs(email);
});

afterEach(() => { paging.enabled = false; cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); delete params.section; });
function mountFramed(width: number, height: number) {
  setWindowWidth(width, height);
  return mount(<AppFrame signedIn><SettingsScreen /></AppFrame>);
}

async function mount(children: ReactNode = <SettingsScreen />) {
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(<SessionProvider>{children}</SessionProvider>); });
  return view;
}

function TillNameReader() {
  const { tillName } = useTillName(localStorage, baseUrl);
  return <span aria-label="till name reader">{tillName ?? 'none'}</span>;
}

function Reader({ label }: { label: string }) {
  const { settings } = useScannerSettings(localStorage, baseUrl, email);
  return <span aria-label={label}>{settings.avgKeyMs}</span>;
}

describe('SettingsScreen', () => {
  it('S4: says Medusa could not be checked after 30 seconds without a cashier lookup answer', async () => {
    vi.useFakeTimers();
    try {
      params.section = 'store';
      localStorage.setItem('medusapos.default-customer-is-cashier.' + baseUrl, 'true');
      searchCustomers.mockImplementationOnce(medusaSearchCustomers);
      vi.stubGlobal('fetch', vi.fn<typeof fetch>(() => new Promise<Response>(() => {})));
      await mount();
      await act(async () => { await vi.advanceTimersByTimeAsync(READ_LIMIT_MS - 1); });
      expect(screen.getByTestId('settings-default-customer-cashier-status').textContent)
        .toBe('Looking for your customer in Medusa…');
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(screen.getByTestId('settings-default-customer-cashier-status').textContent)
        .toMatch(/^Couldn't check Medusa\./);
    } finally { vi.useRealTimers(); }
  });

  it('S5: aborts the default customer list request after 30 seconds without an answer', async () => {
    vi.useFakeTimers();
    try {
      params.section = 'store';
      paging.enabled = true;
      searchCustomersPage.mockImplementationOnce(medusaSearchCustomersPage);
      const fetchImpl = vi.fn<typeof fetch>(() => new Promise<Response>(() => {}));
      vi.stubGlobal('fetch', fetchImpl);
      await mount(<><SettingsScreen /><PortalHost /></>);
      fireEvent.click(screen.getByTestId('settings-default-customer-field'));
      await act(async () => { await vi.advanceTimersByTimeAsync(READ_LIMIT_MS - 1); });
      const signal = fetchImpl.mock.calls.find(([url]) => String(url).includes('/admin/customers?'))?.[1]?.signal;
      expect(signal?.aborted).toBe(false);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(signal?.aborted).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it('lists customers with initials on open and saves a browsed default customer', async () => {
    params.section = 'store';
    paging.enabled = true;
    const ada = { id: 'ada', name: 'Ada Lovelace', email: 'ada@example.com' };
    searchCustomersPage.mockResolvedValue({ customers: [ada] });
    await mount(<><SettingsScreen /><PortalHost /></>);
    fireEvent.click(screen.getByTestId('settings-default-customer-field'));
    const row = await screen.findByLabelText('Ada Lovelace, ada@example.com');
    expect(searchCustomersPage).toHaveBeenCalledWith(expect.objectContaining({ baseUrl }), '', { limit: 50, page: 1 });
    expect(within(row).getByText('AL')).toBeTruthy();
    fireEvent.click(row);
    expect(screen.getByTestId('settings-default-customer-current').textContent).toBe(ada.name);
    expect(loadDefaultCustomer(localStorage, baseUrl)).toEqual(ada);
  });

  it('lists the next page of default customers when scrolled to the end', async () => {
    params.section = 'store';
    paging.enabled = true;
    const rows = Array.from({ length: 52 }, (_, index) => ({ id: `cus_${index}`, name: `Customer ${index}`, email: `${index}@example.com` }));
    searchCustomersPage.mockResolvedValueOnce({ customers: rows.slice(0, 50) }).mockResolvedValue({ customers: rows.slice(50) });
    await mount(<><SettingsScreen /><PortalHost /></>);
    fireEvent.click(screen.getByTestId('settings-default-customer-field'));
    await screen.findByLabelText('Customer 49, 49@example.com');
    const list = screen.getByTestId('customer-select-list');
    Object.defineProperties(list, { scrollHeight: { value: 1000 }, offsetHeight: { value: 200 } });
    fireEvent.scroll(list, { target: { scrollTop: 800 } });
    for (const row of rows.slice(50)) expect(await screen.findByLabelText(`${row.name}, ${row.email}`)).toBeTruthy();
    expect(searchCustomersPage).toHaveBeenNthCalledWith(2, expect.objectContaining({ baseUrl }), '', { limit: 50, page: 2 });
  });

  it('uses paged search for a typed default customer query', async () => {
    params.section = 'store';
    paging.enabled = true;
    const ada = { id: 'ada', name: 'Ada Lovelace', email: 'ada@example.com' };
    searchCustomersPage.mockImplementation(async (_context, query) => ({ customers: query ? [ada] : [] }));
    await mount(<><SettingsScreen /><PortalHost /></>);
    fireEvent.click(screen.getByTestId('settings-default-customer-field'));
    fireEvent.change(screen.getByTestId('customer-picker-search'), { target: { value: 'ada' } });
    expect(await screen.findByLabelText('Ada Lovelace, ada@example.com')).toBeTruthy();
    expect(searchCustomersPage).toHaveBeenCalledWith(expect.objectContaining({ baseUrl }), 'ada', { limit: 50, page: 1 });
    expect(searchCustomers).not.toHaveBeenCalled();
  });

  it('saves a picked default customer and clears it back to Guest', async () => {
    params.section = 'store';
    const ada = { id: 'ada', name: 'Ada Lovelace', email: 'ada@example.com' };
    searchCustomers.mockResolvedValueOnce([ada]);
    vi.useFakeTimers();
    await mount(<><SettingsScreen /><PortalHost /></>);
    expect(screen.getByTestId('settings-default-customer-current').textContent).toBe('Guest');
    expect(screen.getByText('Pre-selected on every new cart. Saved on this till only.')).toBeTruthy();
    expect(screen.queryByTestId('customer-picker-search')).toBeNull();
    fireEvent.click(screen.getByTestId('settings-default-customer-field'));
    expect(screen.getByTestId('settings-default-customer-dialog')).toBeTruthy();
    fireEvent.change(screen.getByTestId('customer-picker-search'), { target: { value: 'ada' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    fireEvent.click(screen.getByText('Ada Lovelace'));
    expect(screen.queryByTestId('customer-picker-search')).toBeNull();
    expect(screen.getByTestId('settings-default-customer-current').textContent).toBe('Ada Lovelace');
    expect(loadDefaultCustomer(localStorage, baseUrl)).toEqual(ada);
    fireEvent.click(screen.getByTestId('settings-default-customer-field'));
    fireEvent.click(screen.getByTestId('customer-picker-option-guest'));
    expect(screen.queryByTestId('customer-picker-search')).toBeNull();
    expect(screen.getByTestId('settings-default-customer-current').textContent).toBe('Guest');
    expect(loadDefaultCustomer(localStorage, baseUrl)).toBeNull();
    expect(screen.queryByTestId('settings-default-customer-clear')).toBeNull();
  });

  it('the field\'s accessible name carries the saved default customer and the dialog\'s Guest choice is not selected then', async () => {
    params.section = 'store';
    saveDefaultCustomer(localStorage, baseUrl, { id: 'ada', name: 'Ada Lovelace', email: 'ada@example.com' });
    await mount(<><SettingsScreen /><PortalHost /></>);
    fireEvent.click(screen.getByRole('button', { name: 'Default customer: Ada Lovelace' }));
    expect(screen.getByTestId('customer-picker-option-guest').getAttribute('aria-selected')).toBe('false');
  });

  it('with no saved default the dialog\'s Guest is selected, and its accessible name stays Guest', async () => {
    params.section = 'store';
    await mount(<><SettingsScreen /><PortalHost /></>);
    fireEvent.click(screen.getByTestId('settings-default-customer-field'));
    const guest = screen.getByRole('option', { name: 'Guest' });
    expect(guest).toBe(screen.getByTestId('customer-picker-option-guest'));
    expect(guest.getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByTestId('settings-default-customer-guest-check')).toBeNull();
  });

  it('turns on Default customer is cashier and says which Medusa customer new sales start on', async () => {
    params.section = 'store';
    await mount();
    const toggle = screen.getByRole('switch', { name: 'Default customer is cashier' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByTestId('settings-default-customer-cashier-status')).toBeNull();
    searchCustomers.mockResolvedValueOnce([{ id: 'cus_x', name: 'X Admin', email: 'xadmin@store.test' },
      { id: 'cus_admin', name: 'Store Admin', email: 'admin@store.test' }]);
    await act(async () => { fireEvent.click(toggle); });
    expect(loadDefaultCustomerIsCashier(localStorage, baseUrl)).toBe(true);
    expect(searchCustomers).toHaveBeenCalledWith(expect.anything(), 'admin@store.test');
    expect(screen.getByTestId('settings-default-customer-cashier-status').textContent)
      .toBe('New sales start on Store Admin, the customer in Medusa with your email.');
    expect(screen.getByTestId('settings-default-customer-current').textContent).toBe('Guest');
  });

  it('greys out the Default customer field while Default customer is cashier is on', async () => {
    params.section = 'store';
    await mount(<><SettingsScreen /><PortalHost /></>);
    const field = screen.getByTestId('settings-default-customer-field');
    const toggle = screen.getByRole('switch', { name: 'Default customer is cashier' });
    expect(field.getAttribute('aria-disabled')).not.toBe('true');
    searchCustomers.mockResolvedValueOnce([{ id: 'cus_admin', name: 'Store Admin', email: 'admin@store.test' }]);
    await act(async () => { fireEvent.click(toggle); });
    expect(field.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(field);
    expect(screen.queryByTestId('settings-default-customer-dialog')).toBeNull();
    fireEvent.click(toggle);
    expect(field.getAttribute('aria-disabled')).not.toBe('true');
    fireEvent.click(field);
    expect(screen.getByTestId('settings-default-customer-dialog')).toBeTruthy();
  });

  it('says when no Medusa customer has the cashier\'s email', async () => {
    params.section = 'store';
    searchCustomers.mockResolvedValueOnce([{ id: 'cus_x', name: 'X Admin', email: 'xadmin@store.test' }]);
    localStorage.setItem('medusapos.default-customer-is-cashier.' + baseUrl, 'true');
    await mount();
    expect(screen.getByRole('switch', { name: 'Default customer is cashier' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('settings-default-customer-cashier-status').textContent)
      .toBe('No customer in Medusa has your email, admin@store.test. New sales start on the default customer above.');
  });

  it.each([[null, 'the default customer above'], [{ id: 'cus_admin', name: 'Store Admin' }, 'Store Admin']])(
    'says Medusa could not be checked when the cashier\'s look-up fails (found earlier: %o)', async (held, start) => {
      params.section = 'store';
      searchCustomers.mockRejectedValueOnce(new Error('offline'));
      localStorage.setItem('medusapos.default-customer-is-cashier.' + baseUrl, 'true');
      if (held) localStorage.setItem(`medusapos.cashier-customer.${baseUrl}.${email}`, JSON.stringify(held));
      await mount();
      expect(screen.getByTestId('settings-default-customer-cashier-status').textContent)
        .toBe(`Couldn't check Medusa. New sales start on ${start}.`);
    });

  describe('the mark beside the default customer', () => {
    const ada = { id: 'ada', name: 'Ada Lovelace', email: 'ada@example.com' };
    const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const mark = () => screen.queryByTestId('saved-default-customer');
    const failed = () => screen.queryByTestId('failed-default-customer');
    const openPicker = async () => { fireEvent.click(screen.getByTestId('settings-default-customer-field')); await wait(250); };
    const chooseAda = async () => { await openPicker(); fireEvent.click(screen.getByLabelText('Ada Lovelace, ada@example.com')); };
    const chooseGuest = async () => { await openPicker(); fireEvent.click(screen.getByTestId('customer-picker-option-guest')); };
    const toggle = () => act(async () => { fireEvent.click(screen.getByRole('switch', { name: 'Default customer is cashier' })); });
    const expectMarkFor1200 = async () => {
      expect(mark()?.textContent).toBe('Saved');
      expect(mark()?.getAttribute('role')).toBe('status');
      await wait(1199);
      expect(mark()).toBeTruthy();
      await wait(1);
      expect(mark()).toBeNull();
    };
    // React reports an error thrown in an event handler on the window.
    const catchErrors = () => {
      const errors: unknown[] = [];
      const listener = (event: ErrorEvent) => { event.preventDefault(); errors.push(event.error); };
      window.addEventListener('error', listener);
      onTestFinished(() => window.removeEventListener('error', listener));
      return errors;
    };
    let view: ReturnType<typeof render>;
    beforeEach(async () => {
      params.section = 'store';
      paging.enabled = true;
      searchCustomersPage.mockResolvedValue({ customers: [ada] });
      vi.useFakeTimers();
      view = await mount(<><SettingsScreen /><PortalHost /></>);
      expect(mark()).toBeNull();
    });

    it('says Saved for 1200 ms after a customer and after Guest', async () => {
      await chooseAda();
      await expectMarkFor1200();
      await chooseGuest();
      expect(loadDefaultCustomer(localStorage, baseUrl)).toBeNull();
      await expectMarkFor1200();
    });

    it('says Saved for 1200 ms after the cashier switch goes on and off', async () => {
      await toggle();
      expect(loadDefaultCustomerIsCashier(localStorage, baseUrl)).toBe(true);
      await expectMarkFor1200();
      await toggle();
      expect(loadDefaultCustomerIsCashier(localStorage, baseUrl)).toBe(false);
      await expectMarkFor1200();
    });

    it('starts its time again on a second choice', async () => {
      await chooseAda();
      await wait(900);
      await toggle();
      await expectMarkFor1200();
    });

    it('shows no mark when the picker closes without a choice', async () => {
      await openPicker();
      fireEvent.keyDown(document, { key: 'Escape' });
      await wait(0);
      expect(screen.queryByTestId('settings-default-customer-dialog')).toBeNull();
      expect(mark()).toBeNull();
    });

    it('shows no mark without storage', async () => {
      vi.stubGlobal('localStorage', undefined);
      await chooseAda();
      expect(screen.queryByTestId('settings-default-customer-dialog')).toBeNull();
      expect(mark()).toBeNull();
      await toggle();
      expect(mark()).toBeNull();
      expect(failed()).toBeNull();
    });

    it.each([['a customer', chooseAda], ['the cashier switch', toggle]])('a refused write of %s says Not saved for 1200 ms, then a stored one Saved', async (_name, choose) => {
      const errors = catchErrors();
      await chooseGuest();
      expect(mark()).toBeTruthy();
      const write = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
      await choose();
      expect(errors).toEqual([]);
      expect(mark()).toBeNull();
      expect(failed()?.textContent).toBe('Not saved');
      expect(failed()?.getAttribute('role')).toBe('alert');
      expect(screen.getByTestId('settings-default-customer-is-cashier').getAttribute('aria-checked')).toBe('false');
      expect(screen.getByTestId('settings-default-customer-current').textContent).toBe('Guest');
      // A refused customer leaves the picker open, as before the mark.
      const dialog = screen.queryByTestId('settings-default-customer-dialog');
      expect(!!dialog).toBe(choose === chooseAda);
      if (dialog) expect(within(dialog).getByText('Default customer').nextElementSibling).toBe(failed());
      await wait(1199);
      expect(failed()).toBeTruthy();
      await wait(1);
      expect(failed()).toBeNull();
      expect(mark()).toBeNull();
      await choose();
      expect(failed()).toBeTruthy();
      write.mockRestore();
      await choose();
      expect(failed()).toBeNull();
      await expectMarkFor1200();
    });

    it('moves Not saved beside the field when the dialog closes', async () => {
      vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
      await chooseAda();
      fireEvent.keyDown(document, { key: 'Escape' });
      await wait(0);
      expect(failed()?.textContent).toBe('Not saved');
      expect(screen.getByTestId('settings-default-customer-field').nextElementSibling).toBe(failed());
    });

    it.each(['Saved', 'Not saved'])('leaves no timer behind when Settings closes while %s shows', async (text) => {
      const logged = [vi.spyOn(console, 'error'), vi.spyOn(console, 'warn')];
      const clear = vi.spyOn(globalThis, 'clearTimeout');
      const set = vi.spyOn(globalThis, 'setTimeout');
      if (text === 'Not saved') vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
      await chooseAda();
      expect((mark() ?? failed())?.textContent).toBe(text);
      const hold = set.mock.results[set.mock.calls.findIndex(([, ms]) => ms === 1200)].value;
      logged.forEach((spy) => spy.mockClear());
      view.unmount();
      expect(clear).toHaveBeenCalledWith(hold);
      await wait(1200);
      for (const spy of logged) { expect(spy).not.toHaveBeenCalled(); spy.mockRestore(); }
      clear.mockRestore();
      set.mockRestore();
    });
  });

  it('on a wide window shows section navigation and only the chosen section', async () => {
    setWindowWidth(1024);
    try {
      await mount();
      expect(within(screen.getByTestId('settings-nav')).getAllByRole('button').map((item) => item.textContent))
        .toEqual(['General', 'Tax', 'Printing', 'Card readers', 'Barcode Scanning', 'Theme', 'Register']);
      expect(within(screen.getByTestId('settings-nav')).getAllByRole('button').map((item) => item.dataset.testid))
        .toEqual(['settings-nav-store', 'settings-nav-tax', 'settings-nav-printing', 'settings-nav-card-readers', 'settings-nav-scanner',
          'settings-nav-theme', 'settings-nav-register']);
      expect(screen.queryByTestId('settings-nav-health')).toBeNull();
      expect(screen.getByTestId('settings-store')).toBeTruthy();
      expect(screen.queryByLabelText('Barcode Minimum Length')).toBeNull();
      fireEvent.click(screen.getByTestId('settings-nav-scanner'));
      expect(screen.getByLabelText('Barcode Minimum Length')).toBeTruthy();
      expect(screen.getByTestId('settings-nav-scanner').getAttribute('aria-selected')).toBe('true');
      expect(screen.queryByTestId('settings-store')).toBeNull();
    } finally {
      act(() => setWindowWidth(0));
    }
  });

  it('has no Danger zone entry in the wide navigation', async () => {
    setWindowWidth(1024);
    try {
      await mount();
      expect(within(screen.getByTestId('settings-nav')).queryByRole('button', { name: 'Danger zone' })).toBeNull();
    } finally { act(() => setWindowWidth(0)); }
  });

  it('on a wide window draws the chosen section in a card titled with its nav label', async () => {
    setWindowWidth(1024);
    try {
      await mount();
      const card = screen.getByTestId('settings-section-card');
      expect(within(card).getByTestId('settings-store')).toBeTruthy();
      expect(screen.getByTestId('settings-section-title').textContent).toBe('General');
      const feedback = within(card).getByTestId('settings-feedback');
      const clear = within(card).getByTestId('settings-clear-local-data');
      expect(feedback.compareDocumentPosition(clear) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(feedback.parentElement?.lastElementChild).toBe(clear);
      fireEvent.click(screen.getByTestId('settings-nav-tax'));
      expect(screen.getByTestId('settings-section-title').textContent).toBe('Tax');
      expect(within(screen.getByTestId('settings-section-card')).getByTestId('settings-tax')).toBeTruthy();
    } finally {
      act(() => setWindowWidth(0));
    }
  });

  it('on a wide window General holds the default customer between Store and Currency & numbers, and no Customer section is left', async () => {
    setWindowWidth(1024);
    try {
      await mount();
      const card = screen.getByTestId('settings-section-card');
      const store = within(card).getByTestId('settings-store');
      const defaultCustomer = within(card).getByTestId('settings-default-customer');
      const currency = within(card).getByTestId('settings-currency');
      expect(store.compareDocumentPosition(defaultCustomer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(defaultCustomer.compareDocumentPosition(currency) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(screen.getByTestId('settings-section-title').textContent).toBe('General');
      expect(within(card).getByRole('switch', { name: 'Default customer is cashier' })).toBeTruthy();
      expect(within(card).getByTestId('settings-default-customer-field')).toBeTruthy();
      expect(screen.queryByTestId('settings-nav-customer')).toBeNull();
      fireEvent.click(screen.getByTestId('settings-nav-tax'));
      expect(screen.queryByTestId('settings-default-customer')).toBeNull();
    } finally {
      act(() => setWindowWidth(0));
    }
  });

  it('on a phone Settings lists the sections with no section card or title', async () => {
    await mount();
    expect(screen.queryByTestId('settings-section-card')).toBeNull();
    expect(screen.queryByTestId('settings-section-title')).toBeNull();
    expect(screen.getByTestId('settings-list-store').textContent).toBe('General');
    expect(screen.getByTestId('settings-list-tax').textContent).toBe('Tax');
    expect(screen.queryByTestId('settings-store')).toBeNull();
    expect(screen.queryByTestId('settings-tax')).toBeNull();
  });

  it('redirects to login when signed out', async () => {
    localStorage.removeItem('medusapos.session');
    await mount();
    expect(screen.getByText('redirect:/login')).toBeTruthy();
  });

  it('shows the saved values on open', async () => {
    params.section = 'scanner';
    await mount();
    expect((screen.getByLabelText('Barcode Average Time Input Threshold (ms)') as HTMLInputElement).value).toBe(String(DEFAULT_SCANNER_SETTINGS.avgKeyMs));
    expect((screen.getByLabelText('Barcode Minimum Length') as HTMLInputElement).value).toBe(String(DEFAULT_SCANNER_SETTINGS.minChars));
  });

  it('B1 an out-of-range value shows the range message and is not saved', async () => {
    params.section = 'scanner';
    await mount();
    fireEvent.change(screen.getByLabelText('Barcode Average Time Input Threshold (ms)'), { target: { value: '60' } });
    fireEvent.change(screen.getByLabelText('Barcode Minimum Length'), { target: { value: '0' } });
    expect(screen.getByTestId('settings-scanner-error').textContent).toMatch(/whole number/);
    expect(loadScannerSettings(localStorage, baseUrl)).toEqual({ ...DEFAULT_SCANNER_SETTINGS, avgKeyMs: 60, minChars: 3 });

    fireEvent.change(screen.getByLabelText('Barcode Minimum Length'), { target: { value: '5' } });
    expect(screen.queryByTestId('settings-scanner-error')).toBeNull();
    expect(loadScannerSettings(localStorage, baseUrl)).toEqual({ ...DEFAULT_SCANNER_SETTINGS, avgKeyMs: 60, minChars: 5 });
  });

  describe('the mark beside a changed scanner field', () => {
    const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
    const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
    const marks = () => screen.queryAllByTestId(/^settings-barcode-.*-(saved|failed)$/).map((mark) => mark.getAttribute('data-testid'));
    const THRESHOLD = 'Barcode Average Time Input Threshold (ms)', MIN_CHARS = 'Barcode Minimum Length';
    beforeEach(async () => {
      params.section = 'scanner';
      await mount();
      vi.useFakeTimers();
    });
    afterEach(() => { vi.useRealTimers(); });

    it('says Saved for 1200 ms, and a second change moves it for its own full 1200 ms', () => {
      type(THRESHOLD, '60');
      expect(marks()).toEqual(['settings-barcode-threshold-saved']);
      wait(1199);
      expect(marks()).toEqual(['settings-barcode-threshold-saved']);
      wait(1);
      expect(marks()).toEqual([]);
      type(THRESHOLD, '70');
      wait(1000);
      type(MIN_CHARS, '5');
      expect(marks()).toEqual(['settings-barcode-min-chars-saved']);
      wait(1199);
      expect(marks()).toEqual(['settings-barcode-min-chars-saved']);
      wait(1);
      expect(marks()).toEqual([]);
    });

    it('keeps Not saved until the next stored change, on any field', () => {
      type(MIN_CHARS, '0');
      wait(5000);
      expect(marks()).toEqual(['settings-barcode-min-chars-failed']);
      type(THRESHOLD, '60');
      expect(marks()).toEqual(['settings-barcode-threshold-saved']);
    });

    it('gives no mark for the value already stored, and leaves a showing one alone', () => {
      const retype = () => { type(MIN_CHARS, ''); type(MIN_CHARS, String(DEFAULT_SCANNER_SETTINGS.minChars)); };
      retype();
      expect(marks()).toEqual([]);
      type(THRESHOLD, '60');
      wait(1000);
      retype();
      type(THRESHOLD, '');
      type(THRESHOLD, '60');
      expect(marks()).toEqual(['settings-barcode-threshold-saved']);
      wait(200);
      expect(marks()).toEqual([]);
    });

    it('drops Not saved when the refused field gets its stored value back, not when another field does', () => {
      type(THRESHOLD, '60');
      type(MIN_CHARS, '0');
      type(THRESHOLD, '');
      type(THRESHOLD, '60');
      expect(marks()).toEqual(['settings-barcode-min-chars-failed']);
      type(MIN_CHARS, String(DEFAULT_SCANNER_SETTINGS.minChars));
      expect(marks()).toEqual([]);
    });

    it('marks a refused prefix Not saved, and Reset to defaults removes it', () => {
      type('Barcode Scanner Prefix', '##');
      expect(marks()).toEqual(['settings-barcode-prefix-failed']);
      fireEvent.click(screen.getByTestId('settings-scanner-reset'));
      expect(marks()).toEqual([]);
    });

    it('keeps the refused draft, mark and stored settings when Reset to defaults cannot write', () => {
      type(THRESHOLD, '60');
      type(MIN_CHARS, '0');
      const field = screen.getByLabelText<HTMLInputElement>(MIN_CHARS);
      const reset = screen.getByTestId('settings-scanner-reset');
      const stored = loadScannerSettings(localStorage, baseUrl);
      expect(stored.avgKeyMs).toBe(60);
      const write = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('Storage full'); });
      try {
        fireEvent.click(reset);
        expect(screen.getByTestId('settings-scanner-error').textContent).toBe('Storage full');
        expect(field.value).toBe('0');
        expect(marks()).toEqual(['settings-barcode-min-chars-failed']);
        expect(loadScannerSettings(localStorage, baseUrl)).toEqual(stored);
      } finally { write.mockRestore(); }
      fireEvent.click(reset);
      expect(screen.queryByTestId('settings-scanner-error')).toBeNull();
      expect(screen.getByLabelText<HTMLInputElement>(MIN_CHARS).value).toBe(String(DEFAULT_SCANNER_SETTINGS.minChars));
      expect(marks()).toEqual([]);
      expect(loadScannerSettings(localStorage, baseUrl)).toEqual(DEFAULT_SCANNER_SETTINGS);
    });
  });

  it('C3 the scanner test counts a scan whose key times come in steps of 17 ms', async () => {
    params.section = 'scanner';
    await mount();
    vi.useFakeTimers();
    const code = '2000000000011';
    vi.advanceTimersByTime(27 - performance.now() % 17); // starts inside a step, so one gap reads 34 ms
    act(() => {
      for (const key of code) {
        const event = new KeyboardEvent('keydown', { key, bubbles: true });
        Object.defineProperty(event, 'timeStamp', { value: Math.floor(performance.now() / 17) * 17 });
        document.body.dispatchEvent(event);
        vi.advanceTimersByTime(18);
      }
      vi.advanceTimersByTime(400);
    });
    expect(screen.getByTestId<HTMLInputElement>('settings-scanner-test-code').value).toBe(code);
  });

  it('B2 a two-character prefix is refused and not saved', async () => {
    params.section = 'scanner';
    await mount();
    fireEvent.change(screen.getByLabelText('Barcode Scanner Prefix'), { target: { value: '##' } });
    expect(screen.getByTestId('settings-scanner-error').textContent).toMatch(/at most one character/);
    expect(loadScannerSettings(localStorage, baseUrl).prefix).toBe('');
  });

  it('saves scanner prefix and suffix', async () => {
    params.section = 'scanner';
    await mount();
    fireEvent.change(screen.getByLabelText('Barcode Scanner Prefix'), { target: { value: '#' } });
    fireEvent.change(screen.getByLabelText('Barcode Scanner Suffix'), { target: { value: '!' } });
    expect(loadScannerSettings(localStorage, baseUrl)).toEqual({ ...DEFAULT_SCANNER_SETTINGS, prefix: '#', suffix: '!' });
  });

  it('B4 a refused threshold keeps its message when a switch is toggled, and nothing is saved', async () => {
    params.section = 'scanner';
    await mount();
    const threshold = screen.getByLabelText('Barcode Average Time Input Threshold (ms)');
    fireEvent.change(threshold, { target: { value: '5' } });
    expect(screen.getByTestId('settings-scanner-error').textContent).toMatch(/whole number/);
    fireEvent.click(screen.getByRole('switch', { name: 'Play a sound on scan' }));
    expect(screen.getByTestId('settings-scanner-error').textContent).toMatch(/whole number/);
    expect(loadScannerSettings(localStorage, baseUrl, email)).toMatchObject({ avgKeyMs: 24, playSound: true });
    fireEvent.change(threshold, { target: { value: '120' } });
    expect(screen.queryByTestId('settings-scanner-error')).toBeNull();
    expect(loadScannerSettings(localStorage, baseUrl, email).avgKeyMs).toBe(120);
  });

  it('B5 a refused threshold keeps its message when another field saves, until the threshold itself saves', async () => {
    params.section = 'scanner';
    await mount();
    const threshold = screen.getByLabelText('Barcode Average Time Input Threshold (ms)');
    fireEvent.change(threshold, { target: { value: '5' } });
    expect(screen.getByTestId('settings-scanner-error').textContent).toMatch(/whole number/);
    fireEvent.change(screen.getByLabelText('Barcode Minimum Length'), { target: { value: '6' } });
    expect(screen.getByTestId('settings-scanner-error').textContent).toMatch(/whole number/);
    expect(loadScannerSettings(localStorage, baseUrl)).toMatchObject({ minChars: 6, avgKeyMs: 24 });
    fireEvent.change(threshold, { target: { value: '120' } });
    expect(screen.queryByTestId('settings-scanner-error')).toBeNull();
    expect(loadScannerSettings(localStorage, baseUrl)).toMatchObject({ avgKeyMs: 120, minChars: 6 });
  });

  it('B6 a refused threshold keeps its message when the camera switch is toggled', async () => {
    params.section = 'scanner';
    supportedBrowser();
    await mount();
    fireEvent.change(screen.getByLabelText('Barcode Average Time Input Threshold (ms)'), { target: { value: '5' } });
    expect(screen.getByTestId('settings-scanner-error').textContent).toMatch(/whole number/);
    fireEvent.click(screen.getByRole('switch', { name: 'Use camera to scan barcodes' }));
    expect(screen.getByTestId('settings-scanner-error').textContent).toMatch(/whole number/);
    expect(loadScannerSettings(localStorage, baseUrl)).toMatchObject({ camera: false, avgKeyMs: 24 });
  });

  it('B7 the message stays until both refused count fields save', async () => {
    params.section = 'scanner';
    await mount();
    const threshold = screen.getByLabelText('Barcode Average Time Input Threshold (ms)');
    const minimumLength = screen.getByLabelText('Barcode Minimum Length');
    fireEvent.change(threshold, { target: { value: '5' } });
    expect(screen.getByTestId('settings-scanner-error').textContent).toMatch(/whole number/);
    fireEvent.change(minimumLength, { target: { value: '0' } });
    fireEvent.change(threshold, { target: { value: '120' } });
    expect(screen.getByTestId('settings-scanner-error').textContent).toMatch(/whole number/);
    expect(loadScannerSettings(localStorage, baseUrl)).toMatchObject({ avgKeyMs: 120, minChars: 3 });
    fireEvent.change(minimumLength, { target: { value: '5' } });
    expect(screen.queryByTestId('settings-scanner-error')).toBeNull();
    expect(loadScannerSettings(localStorage, baseUrl).minChars).toBe(5);
  });

  it('B8 saving minimum length clears a refused prefix message', async () => {
    params.section = 'scanner';
    await mount();
    fireEvent.change(screen.getByLabelText('Barcode Scanner Prefix'), { target: { value: '##' } });
    expect(screen.getByTestId('settings-scanner-error').textContent).toMatch(/at most one character/);
    expect(loadScannerSettings(localStorage, baseUrl).prefix).toBe('');
    fireEvent.change(screen.getByLabelText('Barcode Minimum Length'), { target: { value: '6' } });
    expect(screen.queryByTestId('settings-scanner-error')).toBeNull();
    expect(loadScannerSettings(localStorage, baseUrl)).toMatchObject({ minChars: 6, prefix: '' });
  });

  it('B9 reset clears a refused threshold and restores scanning defaults without changing sound or camera settings', async () => {
    params.section = 'scanner';
    const expected = { ...DEFAULT_SCANNER_SETTINGS, playSound: true, camera: false, cameraHeight: 240 };
    saveScannerSettings(localStorage, baseUrl, { ...expected, prefix: '#', minChars: 6, suffix: '!' });
    await mount();
    const thresholdLabel = 'Barcode Average Time Input Threshold (ms)';
    fireEvent.change(screen.getByLabelText(thresholdLabel), { target: { value: '5' } });
    expect(screen.getByTestId('settings-scanner-error').textContent).toMatch(/whole number/);
    expect((screen.getByLabelText(thresholdLabel) as HTMLInputElement).value).toBe('5');
    fireEvent.click(screen.getByRole('button', { name: 'Reset to defaults' }));
    expect((screen.getByLabelText(thresholdLabel) as HTMLInputElement).value).toBe(String(DEFAULT_SCANNER_SETTINGS.avgKeyMs));
    expect((screen.getByLabelText('Barcode Scanner Prefix') as HTMLInputElement).value).toBe('');
    expect(screen.queryByTestId('settings-scanner-error')).toBeNull();
    expect(loadScannerSettings(localStorage, baseUrl)).toEqual(expected);

    const minLength = screen.getByLabelText('Barcode Minimum Length');
    fireEvent.change(minLength, { target: { value: '0' } });
    expect(screen.getByTestId('settings-scanner-error').textContent).toMatch(/whole number/);
    fireEvent.change(minLength, { target: { value: '4' } });
    expect(screen.queryByTestId('settings-scanner-error')).toBeNull();
  });

  it('a minimum length change saves at once, and sound saves beside it', async () => {
    params.section = 'scanner';
    await mount();
    fireEvent.change(screen.getByLabelText('Barcode Minimum Length'), { target: { value: '6' } });
    expect(screen.getByTestId('barcode-sound')).toBeTruthy();
    expect(screen.queryByTestId('settings-scanner-sound')).toBeNull();
    fireEvent.click(screen.getByTestId('barcode-sound-enabled'));
    expect(loadScannerSettings(localStorage, baseUrl, email)).toEqual({ ...DEFAULT_SCANNER_SETTINGS, minChars: 6, playSound: true });
    expect(screen.getByTestId('barcode-sound-enabled').getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('barcode-sound-options')).toBeTruthy();
    expect(screen.queryByTestId('barcode-sound-haptic')).toBeNull();
    fireEvent.click(screen.getByTestId('barcode-sound-theme-soft'));
    expect(loadScannerSettings(localStorage, baseUrl, email).soundTheme).toBe('soft');
    expect((screen.getByLabelText('Barcode Minimum Length') as HTMLInputElement).value).toBe('6');
  });

  it('shows the next cashier their own sound switch and the threshold saved by the first cashier', async () => {
    params.section = 'scanner';
    const first = await mount();
    const sound = () => screen.getByRole('switch', { name: 'Play a sound on scan' });
    const threshold = () => screen.getByLabelText('Barcode Average Time Input Threshold (ms)') as HTMLInputElement;
    fireEvent.click(sound());
    fireEvent.change(threshold(), { target: { value: '60' } });
    expect(sound().getAttribute('aria-checked')).toBe('true');
    first.unmount();
    signInAs('other@store.test');
    await mount();
    expect(sound().getAttribute('aria-checked')).toBe('false');
    expect(threshold().value).toBe('60');
  });

  it('previews the requested theme and outcome at the stored volume even with failure sound off', async () => {
    params.section = 'scanner';
    saveScannerSettings(localStorage, baseUrl, { ...DEFAULT_SCANNER_SETTINGS, playSound: true, soundVolume: 0.3, soundFailure: false });
    await mount();
    fireEvent.click(screen.getByTestId('barcode-sound-preview-failure-checkout'));
    expect(playScanTone).toHaveBeenCalledWith('checkout', 'failure', 0.3);
  });

  it('the Volume slider saves the next 0.05 step', async () => {
    params.section = 'scanner';
    saveScannerSettings(localStorage, baseUrl, { ...DEFAULT_SCANNER_SETTINGS, playSound: true, soundVolume: 0.3 });
    await mount();
    fireEvent.keyDown(within(screen.getByTestId('barcode-sound-volume')).getByRole('slider'), { key: 'ArrowRight' });
    expect(loadScannerSettings(localStorage, baseUrl, email).soundVolume).toBe(0.35);
  });

  it('on iOS the Failure vibration switch saves soundHaptic', async () => {
    params.section = 'scanner';
    saveScannerSettings(localStorage, baseUrl, { ...DEFAULT_SCANNER_SETTINGS, playSound: true });
    const original = Platform.OS;
    Platform.OS = 'ios';
    try {
      await mount();
      fireEvent.click(screen.getByTestId('barcode-sound-haptic'));
      expect(loadScannerSettings(localStorage, baseUrl, email)).toEqual({ ...DEFAULT_SCANNER_SETTINGS, playSound: true, soundHaptic: false });
    } finally { Platform.OS = original; }
  });

  // jsdom has no camera API or BarcodeDetector: the camera tests stub a supported browser.
  function supportedBrowser({ detector = true } = {}) {
    if (detector) vi.stubGlobal('BarcodeDetector', class { async detect() { return []; } });
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => ({}) } });
    onTestFinished(() => { Reflect.deleteProperty(navigator, 'mediaDevices'); });
  }

  it('the Use camera switch saves camera on, and a threshold saved afterwards keeps it on', async () => {
    params.section = 'scanner';
    supportedBrowser();
    saveScannerSettings(localStorage, baseUrl, { ...DEFAULT_SCANNER_SETTINGS, camera: false });
    await mount();
    fireEvent.click(screen.getByRole('switch', { name: 'Use camera to scan barcodes' }));
    expect(loadScannerSettings(localStorage, baseUrl)).toEqual({ ...DEFAULT_SCANNER_SETTINGS, camera: true });
    expect(screen.getByTestId('settings-scanner-camera').getAttribute('aria-checked')).toBe('true');
    fireEvent.change(screen.getByLabelText('Barcode Minimum Length'), { target: { value: '6' } });
    expect(loadScannerSettings(localStorage, baseUrl)).toEqual({ ...DEFAULT_SCANNER_SETTINGS, camera: true, minChars: 6 });
  });

  it('on iOS the Use camera switch is drawn with the device copy', async () => {
    params.section = 'scanner';
    supportedBrowser();
    const original = Platform.OS;
    Platform.OS = 'ios';
    try {
      await mount();
      expect(screen.getByTestId('barcode-sound-enabled')).toBeTruthy();
      expect(screen.getByTestId('settings-scanner-camera')).toBeTruthy();
      expect(screen.getByText("Shows a camera button beside the Sale's search box. The device asks for the camera the first time.")).toBeTruthy();
    } finally { Platform.OS = original; }
  });

  it('on the web without BarcodeDetector the Use camera switch is drawn', async () => {
    params.section = 'scanner';
    supportedBrowser({ detector: false });
    await mount();
    expect(screen.getByTestId('barcode-sound-enabled')).toBeTruthy();
    expect(screen.getByTestId('settings-scanner-camera')).toBeTruthy();
  });

  it('on the web without a camera API the Use camera switch is hidden', async () => {
    params.section = 'scanner';
    await mount();
    expect(screen.getByTestId('barcode-sound-enabled')).toBeTruthy();
    expect(screen.queryByTestId('settings-scanner-camera')).toBeNull();
  });

  async function mountScannerTest(settings: Partial<typeof DEFAULT_SCANNER_SETTINGS> = {}, target?: HTMLElement, children?: ReactNode) {
    params.section = 'scanner';
    saveScannerSettings(localStorage, baseUrl, { ...DEFAULT_SCANNER_SETTINGS, ...settings });
    await mount(children);
    vi.useFakeTimers();
    const field = target ?? document.body;
    return (keys: readonly string[], gap = 10, settle = true) => {
      for (const key of keys) {
        act(() => { vi.advanceTimersByTime(gap); });
        fireEvent.keyDown(field, { key });
      }
      if (settle) act(() => { vi.advanceTimersByTime(400); });
    };
  }

  it('detects a scan on the page without focusing the read-only Keypress Event field', async () => {
    const press = await mountScannerTest({ prefix: '#', suffix: '!' }, document.body);
    press([...'#ABC!', 'Enter']);
    expect(screen.getByTestId('barcode-test-headline').textContent).toBe('Detected as a scan → ABC');
    const field = screen.getByLabelText('Keypress Event') as HTMLInputElement;
    expect(field.value).toBe('#ABC!↵');
    fireEvent.keyDown(document.body, { key: 'X', repeat: true });
    expect(field.value).toBe('#ABC!↵');
    expect(field.readOnly).toBe(true);
    expect(screen.getByText('Scan a barcode with this page open.')).toBeTruthy();
  });

  it('ignores keys in the scanner prefix input but detects the same burst on the page', async () => {
    const press = await mountScannerTest();
    const prefix = screen.getByLabelText('Barcode Scanner Prefix');
    const keys = [...'E2E12345', 'Enter'];
    for (const key of keys) {
      vi.setSystemTime(Date.now() + 10);
      fireEvent.keyDown(prefix, { key });
    }
    expect(screen.queryByTestId('barcode-test-headline')).toBeNull();
    expect((screen.getByLabelText('Keypress Event') as HTMLInputElement).value).toBe('');
    press(keys);
    expect(screen.getByTestId('barcode-test-headline').textContent).toBe('Detected as a scan → E2E12345');
  });

  it('removes its page key listener when the scanner section unmounts', async () => {
    const add = vi.spyOn(window, 'addEventListener');
    const remove = vi.spyOn(window, 'removeEventListener');
    params.section = 'scanner';
    const view = await mount();
    const added = add.mock.calls.filter(([type, , options]) => type === 'keydown' && options === true).map(([, handler]) => handler);
    expect(added).toHaveLength(1);
    view.unmount();
    expect(remove.mock.calls.some(([type, handler, options]) => type === 'keydown' && handler === added[0] && options === true)).toBe(true);
    add.mockRestore();
    remove.mockRestore();
  });

  it('shows the stripped barcode and charts every captured key including Enter', async () => {
    const press = await mountScannerTest({ prefix: '#', suffix: '!' });
    press([...'#ABC!', 'Enter']);
    expect(screen.getByTestId('barcode-test-headline').textContent).toBe('Detected as a scan → ABC');
    expect((screen.getByLabelText('Detected Barcode') as HTMLInputElement).value).toBe('ABC');
    expect((screen.getByLabelText('Keypress Event') as HTMLInputElement).value).toBe('#ABC!↵');
    for (const label of ['Detected Barcode', 'Keypress Event']) {
      const field = screen.getByLabelText(label) as HTMLInputElement;
      expect(field.getAttribute('aria-disabled')).toBe('true');
      expect(field.disabled).toBe(false);
    }
    expect(screen.getAllByTestId(/^barcode-test-bar-\d+$/).map(bar => bar.dataset.testid)).toEqual(
      [0, 1, 2, 3, 4, 5].map(index => `barcode-test-bar-${index}`));
  });

  it('shows Shift and Enter glyphs only in Keypress Event for a shifted prefix', async () => {
    const press = await mountScannerTest({ prefix: '$' });
    press(['Shift', '$', 'A', 'B', 'C', 'Shift', 'Enter']);
    expect((screen.getByLabelText('Keypress Event') as HTMLInputElement).value).toBe('⇧$ABC⇧↵');
    expect((screen.getByLabelText('Detected Barcode') as HTMLInputElement).value).not.toMatch(/[⇧↵]/);
  });

  it('shows Return without ending the trace and omits ArrowLeft from Keypress Event', async () => {
    const press = await mountScannerTest();
    press(['A', 'ArrowLeft', 'Return', 'B']);
    expect((screen.getByLabelText('Keypress Event') as HTMLInputElement).value).toBe('A↵B');
  });

  it("B3 the section draws v2's Scanning, Sound and Barcode Scanning Test groups and no Save button", async () => {
    params.section = 'scanner';
    await mount();
    expect(screen.getByText('Scanning')).toBeTruthy();
    expect(screen.getByText('Sound')).toBeTruthy();
    expect(screen.getByText('Barcode Scanning Test')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Reset to defaults' })).toBeTruthy();
  });

  it('a save updates every other mounted reader live, the way the wedge listener reads it', async () => {
    params.section = 'scanner';
    await mount(<><SettingsScreen /><Reader label="reader" /></>);
    expect(screen.getByLabelText('reader').textContent).toBe(String(DEFAULT_SCANNER_SETTINGS.avgKeyMs));
    fireEvent.change(screen.getByLabelText('Barcode Average Time Input Threshold (ms)'), { target: { value: '42' } });
    expect(screen.getByLabelText('reader').textContent).toBe('42');
  });

  it('the Register section saves the till name through the hook, live for every reader', async () => {
    params.section = 'register';
    await mount(<><SettingsScreen /><TillNameReader /></>);
    expect(screen.getByRole('heading', { name: 'Register' })).toBeTruthy();
    expect(within(screen.getByTestId('settings-register')).getByText('Register')).toBeTruthy();
    expect(screen.getByText('Shown to another till that finds this register open or takes it over. Leave empty to use \u201cWeb till\u201d.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Till name'), { target: { value: ' Front counter ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save till name' }));
    expect(loadTillName(localStorage, baseUrl)).toBe('Front counter');
    expect(screen.getByLabelText('till name reader').textContent).toBe('Front counter');
  });

  it('a 65-character till name shows the error and saves nothing', async () => {
    params.section = 'register';
    await mount();
    const field = screen.getByLabelText<HTMLInputElement>('Till name');
    const save = screen.getByRole('button', { name: 'Save till name' });
    fireEvent.click(save);
    expect(screen.getByTestId('saved-till-name').textContent).toBe('Saved');
    fireEvent.change(field, { target: { value: 'x'.repeat(65) } });
    expect(screen.queryByTestId('saved-till-name')).toBeNull();
    fireEvent.click(save);
    expect(screen.getByRole('alert').textContent).toBe('A till name can be at most 64 characters.');
    expect(screen.queryByTestId('saved-till-name')).toBeNull();
    expect(field.value).toBe('x'.repeat(65));
    expect(loadTillName(localStorage, baseUrl)).toBeNull();
    fireEvent.change(field, { target: { value: 'Front' } });
    expect(screen.getByRole('alert')).toBeTruthy();
    fireEvent.click(save);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('saved-till-name')).toBeTruthy();
  });

  it('shows Saved for 1200 ms from the latest name save, including an unchanged name', async () => {
    params.section = 'register';
    await mount();
    vi.useFakeTimers();
    const save = screen.getByRole('button', { name: 'Save till name' });
    fireEvent.change(screen.getByLabelText('Till name'), { target: { value: 'Front' } });
    fireEvent.click(save);
    expect(screen.getByTestId('saved-till-name').getAttribute('role')).toBe('status');
    act(() => { vi.advanceTimersByTime(1000); });
    fireEvent.click(save);
    act(() => { vi.advanceTimersByTime(1199); });
    expect(screen.getByTestId('saved-till-name').textContent).toBe('Saved');
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.queryByTestId('saved-till-name')).toBeNull();
  });

  it('removes the till name mark when a repeat save is refused', async () => {
    params.section = 'register';
    await mount();
    const save = screen.getByRole('button', { name: 'Save till name' });
    fireEvent.click(save);
    expect(screen.getByTestId('saved-till-name')).toBeTruthy();
    const remove = vi.spyOn(localStorage, 'removeItem').mockImplementation(() => { throw 'blocked'; });
    try {
      fireEvent.click(save);
      expect(screen.queryByTestId('saved-till-name')).toBeNull();
      expect(screen.getByRole('alert').textContent).toBe('Could not save.');
    } finally { remove.mockRestore(); }
  });

  it('starts the close reminder off and resets its time each time it is enabled', async () => {
    params.section = 'register';
    const { loadCloseReminder } = await import('../lib/close-reminder');
    await mount();
    const toggle = screen.getByRole('switch', { name: 'Remind the cashier to close at' });
    expect(toggle).toBe(screen.getByTestId('settings-close-reminder'));
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByLabelText('Close at')).toBeNull();
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    const time = screen.getByLabelText('Close at') as HTMLInputElement;
    expect(time).toBe(screen.getByTestId('settings-close-reminder-time'));
    expect(time.value).toBe('17:30');
    expect(loadCloseReminder(localStorage, baseUrl)).toBe('17:30');
    fireEvent.change(time, { target: { value: '18:45' } });
    expect(loadCloseReminder(localStorage, baseUrl)).toBe('18:45');
    fireEvent.click(toggle);
    expect(loadCloseReminder(localStorage, baseUrl)).toBeNull();
    expect(screen.queryByLabelText('Close at')).toBeNull();
    fireEvent.click(toggle);
    expect((screen.getByLabelText('Close at') as HTMLInputElement).value).toBe('17:30');
    expect(loadCloseReminder(localStorage, baseUrl)).toBe('17:30');
  });

  it('shows the saved close time and only saves a valid edit', async () => {
    params.section = 'register';
    const { loadCloseReminder, saveCloseReminder } = await import('../lib/close-reminder');
    saveCloseReminder(localStorage, baseUrl, '18:45');
    await mount();
    const time = screen.getByLabelText('Close at') as HTMLInputElement;
    const message = 'Enter a time as HH:MM, for example 17:30.';
    expect(time.value).toBe('18:45');
    fireEvent.change(time, { target: { value: '18:4' } });
    expect(time.value).toBe('18:4');
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.blur(time);
    expect(time.value).toBe('18:4');
    expect(screen.getByRole('alert').textContent).toBe(message);
    expect(loadCloseReminder(localStorage, baseUrl)).toBe('18:45');
    fireEvent.change(time, { target: { value: '18:40' } });
    expect(screen.queryByText(message)).toBeNull();
    expect(loadCloseReminder(localStorage, baseUrl)).toBe('18:40');
  });

  it('complains about a half-typed close time on Enter, and again only when the field is left again', async () => {
    params.section = 'register';
    const { loadCloseReminder, saveCloseReminder } = await import('../lib/close-reminder');
    saveCloseReminder(localStorage, baseUrl, '18:45');
    await mount();
    const time = screen.getByLabelText('Close at') as HTMLInputElement;
    fireEvent.blur(time);
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.change(time, { target: { value: '' } });
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.keyDown(time, { key: 'Enter' });
    fireEvent.blur(time);
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    fireEvent.change(time, { target: { value: '19' } });
    expect(time.value).toBe('19');
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.keyDown(time, { key: 'Enter' });
    expect(screen.getByRole('alert').textContent).toBe('Enter a time as HH:MM, for example 17:30.');
    expect(loadCloseReminder(localStorage, baseUrl)).toBe('18:45');
  });

  it('shows a refused write of a valid close time at once', async () => {
    params.section = 'register';
    const { loadCloseReminder, saveCloseReminder } = await import('../lib/close-reminder');
    saveCloseReminder(localStorage, baseUrl, '18:45');
    await mount();
    const time = screen.getByLabelText('Close at') as HTMLInputElement;
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('Storage blocked'); });
    fireEvent.change(time, { target: { value: '19:00' } });
    expect(time.value).toBe('19:00');
    expect(screen.getByRole('alert').textContent).toBe('Storage blocked');
    expect(loadCloseReminder(localStorage, baseUrl)).toBe('18:45');
  });

  it('keeps the reminder switch at its stored state until a write succeeds', async () => {
    params.section = 'register';
    await mount();
    const toggle = screen.getByTestId('settings-close-reminder');
    for (const method of ['setItem', 'removeItem'] as const) {
      const wasOn = method === 'removeItem';
      const write = vi.spyOn(localStorage, method).mockImplementation(() => { throw new Error('Storage blocked'); });
      try {
        fireEvent.click(toggle);
        expect(toggle.getAttribute('aria-checked')).toBe(String(wasOn));
        expect(!!screen.queryByLabelText('Close at')).toBe(wasOn);
        expect(screen.getByRole('alert').textContent).toBe('Storage blocked');
      } finally { write.mockRestore(); }
      fireEvent.click(toggle);
      expect(toggle.getAttribute('aria-checked')).toBe(String(!wasOn));
      expect(screen.queryByRole('alert')).toBeNull();
    }
  });

  it('marks a slow trace as typing in both verdict and history', async () => {
    const press = await mountScannerTest();
    press([...'ABCD', 'Enter'], 150);
    expect(screen.getByTestId('barcode-test-headline').textContent).toMatch(/^Treated as typing/);
    expect(screen.getByTestId('barcode-test-history-0-result').textContent).toBe('typing');
  });

  it('keeps the last detected barcode after slow typing and a too-short scan', async () => {
    const press = await mountScannerTest({ minChars: 8 });
    press([...'12345678', 'Enter']);
    press([...'87654321', 'Enter'], 150);
    expect(screen.getByTestId('barcode-test-headline').textContent).toMatch(/^Treated as typing/);
    expect((screen.getByLabelText('Detected Barcode') as HTMLInputElement).value).toBe('12345678');
    press([...'ABC', 'Enter']);
    expect((screen.getByLabelText('Detected Barcode') as HTMLInputElement).value).toBe('12345678');
  });

  it('shows and beeps for a device scan without a timed attempt until a typed scan replaces it', async () => {
    const hub: { current?: ReturnType<typeof useScanHub> } = {};
    function HubProbe() { hub.current = useScanHub(); return null; }
    const press = await mountScannerTest({ playSound: true, soundTheme: 'soft', soundVolume: 0.25 }, document.body,
      <DeviceScannerProvider><HubProbe /><SettingsScreen /></DeviceScannerProvider>);
    act(() => { hub.current!.emit({ code: 'USB12345', source: { kind: 'hid-pos' }, timestamp: Date.now() }); });
    expect((screen.getByLabelText('Detected Barcode') as HTMLInputElement).value).toBe('USB12345');
    expect(playScanTone).toHaveBeenCalledWith('soft', 'success', 0.25);
    expect(playScanTone).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('barcode-test-history-0-code')).toBeNull();
    expect(screen.queryByTestId('barcode-test-headline')).toBeNull();
    press([...'87654321', 'Enter'], 150);
    expect((screen.getByLabelText('Detected Barcode') as HTMLInputElement).value).toBe('USB12345');
    press([...'12345678', 'Enter']);
    expect((screen.getByLabelText('Detected Barcode') as HTMLInputElement).value).toBe('12345678');
  });

  it('keeps eight letters typed 300 ms apart in one attempt', async () => {
    const press = await mountScannerTest();
    press([...'ABCDEFGH'], 300);
    expect(screen.getByTestId('barcode-test-history-0-result').textContent).toBe('typing');
    expect(screen.getByTestId('barcode-test-history-0-code').textContent).toBe('ABCDEFGH');
    expect(screen.queryByTestId('barcode-test-history-1-code')).toBeNull();
  });

  it.each([false, true])('finishes a trace after the quiet period (final Enter: %s)', async (enter) => {
    const press = await mountScannerTest({ playSound: true });
    press(enter ? [...'E2E12345', 'Enter'] : [...'E2E12345'], 10, false);
    act(() => { vi.advanceTimersByTime(399); });
    expect(screen.queryByTestId('barcode-test-headline')).toBeNull();
    expect(playScanTone).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.getByTestId('barcode-test-headline').textContent).toBe('Detected as a scan → E2E12345');
    expect(playScanTone).toHaveBeenCalledTimes(1);
  });

  it('saves the suggested threshold, updates the field and verdict, and beeps only for the next scan', async () => {
    const press = await mountScannerTest({ avgKeyMs: 24, playSound: true });
    press([...'12345678', 'Enter'], 30);
    expect(screen.getByTestId('barcode-test-suggestion-raise-threshold').textContent).toMatch(/Raise threshold to 38ms/);
    fireEvent.click(screen.getByTestId('barcode-test-apply-raise-threshold'));
    expect(loadScannerSettings(localStorage, baseUrl).avgKeyMs).toBe(38);
    expect(screen.getByTestId('settings-barcode-threshold-saved')).toBeTruthy();
    expect((screen.getByLabelText('Barcode Average Time Input Threshold (ms)') as HTMLInputElement).value).toBe('38');
    expect(screen.getByTestId('barcode-test-headline').textContent).toBe('Detected as a scan → 12345678');
    expect(screen.queryByTestId('barcode-test-suggestion-raise-threshold')).toBeNull();
    expect((screen.getByLabelText('Detected Barcode') as HTMLInputElement).value).toBe('12345678');
    expect(screen.getByTestId('barcode-test-history-0-result').textContent).toBe('scan');
    expect(playScanTone).not.toHaveBeenCalled();
    press([...'87654321', 'Enter'], 30);
    expect(screen.getByTestId('barcode-test-headline').textContent).toBe('Detected as a scan → 87654321');
    expect(screen.getByTestId('barcode-test-history-1-code').textContent).toBe('12345678');
    expect(playScanTone).toHaveBeenCalledTimes(1);
  });

  it('rechecks both attempts when the threshold is lowered by hand', async () => {
    const press = await mountScannerTest({ avgKeyMs: 48 });
    press(['1'], 10, false); press(['2'], 40, false); press([...'345678', 'Enter']);
    press([...'87654321', 'Enter'], 30);
    expect(screen.getByTestId('barcode-test-history-0-result').textContent).toBe('scan');
    expect(screen.getByTestId('barcode-test-history-1-result').textContent).toBe('scan');
    fireEvent.change(screen.getByLabelText('Barcode Average Time Input Threshold (ms)'), { target: { value: '24' } });
    expect(screen.getByTestId('barcode-test-history-0-result').textContent).toBe('typing');
    expect(screen.getByTestId('barcode-test-history-1-result').textContent).toBe('typing');
    expect((screen.getByLabelText('Detected Barcode') as HTMLInputElement).value).toBe('');
  });

  it('keeps the five latest attempts, newest first', async () => {
    const press = await mountScannerTest();
    press([...'111', 'Enter']);
    press([...'222', 'Enter']);
    expect(screen.getByTestId('barcode-test-history-0-code').textContent).toBe('222');
    expect(screen.getByTestId('barcode-test-history-1-code').textContent).toBe('111');
    for (const code of ['333', '444', '555', '666']) press([...code, 'Enter']);
    expect(screen.getByTestId('barcode-test-history-4-code').textContent).toBe('222');
    expect(screen.queryByTestId('barcode-test-history-5-code')).toBeNull();
  });

  it('beeps for a counting scan but not for a too-short scan', async () => {
    const press = await mountScannerTest({ playSound: true, soundTheme: 'soft', soundVolume: 0.25, minChars: 8 });
    press([...'12345678', 'Enter']);
    expect(playScanTone).toHaveBeenCalledWith('soft', 'success', 0.25);
    expect(playScanTone).toHaveBeenCalledTimes(1);
    press([...'ABC', 'Enter']);
    expect(playScanTone).toHaveBeenCalledTimes(1);
  });

  it('does not play the test scan when success sound is off', async () => {
    const press = await mountScannerTest({ playSound: true, soundSuccess: false });
    press([...'12345678', 'Enter']);
    expect(playScanTone).not.toHaveBeenCalled();
  });

  it('rejects a fast tail after a hiccup and suggests enough headroom for the broken gap', async () => {
    const press = await mountScannerTest({ playSound: true, avgKeyMs: 24 });
    press(['2'], 10, false); press(['0'], 40, false); press([...'00000000011', 'Enter']);
    expect(screen.getByTestId('barcode-test-headline').textContent).toMatch(/^Treated as typing/);
    expect(screen.getByTestId('barcode-test-suggestion-raise-threshold').textContent).toMatch(/Raise threshold to 48ms/);
    expect(playScanTone).not.toHaveBeenCalled();
  });

  it.each([[50, 30], [30, 50]])('covers gaps of %dms then %dms with one threshold raise', async (first, second) => {
    const press = await mountScannerTest({ avgKeyMs: 24 });
    press(['1'], 10, false); press(['2'], first, false); press(['3'], second, false); press([...'45678', 'Enter']);
    expect(screen.getByTestId('barcode-test-suggestion-raise-threshold').textContent).toMatch(/Raise threshold to 58ms/);
    fireEvent.click(screen.getByTestId('barcode-test-apply-raise-threshold'));
    press(['1'], 10, false); press(['2'], first, false); press(['3'], second, false); press([...'45678', 'Enter']);
    expect(screen.getByTestId('barcode-test-headline').textContent).toMatch(/^Detected as a scan/);
  });

  it('accepts fast digits when only Enter arrives late', async () => {
    const press = await mountScannerTest({ avgKeyMs: 24 });
    press([...'12345678'], 10, false); press(['Enter'], 30);
    expect(screen.getByTestId('barcode-test-headline').textContent).toBe('Detected as a scan → 12345678');
    expect(screen.queryByTestId('barcode-test-suggestion-raise-threshold')).toBeNull();
  });

  it('shows help text for the test field', async () => {
    const press = await mountScannerTest();
    press([...'ABC', 'Enter']);
    expect(screen.getByText('Scan a barcode with this page open.')).toBeTruthy();
    expect(screen.queryByText('Counts as a scan')).toBeNull();
  });

  it("the test's Troubleshooting guide opens the scanner page at \"If a scan doesn't come through\"", async () => {
    const openURL = vi.spyOn(Linking, 'openURL').mockResolvedValue(true);
    onTestFinished(() => openURL.mockRestore());
    params.section = 'scanner';
    await mount();
    fireEvent.click(screen.getByTestId('barcode-test-troubleshooting-link'));
    expect(openURL).toHaveBeenCalledWith('https://medusapos.com/docs/barcode-scanners#if-a-scan-doesnt-come-through');
  });

  it('on a phone Settings shows one control in the header, the frame\'s Menu (walkthrough item 10)', async () => {
    await mountFramed(390, 844);
    const headerLeft = screen.getByTestId('header-left');
    expect(headerLeft.dataset.headerShown).toBe('true');
    expect(headerLeft.contains(screen.getByTestId('frame-menu'))).toBe(true);
    expect(within(headerLeft).getAllByRole('button')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Products' })).toBeNull();
    expect(screen.queryByText('‹ Products')).toBeNull();
  });

  // dismissTo replaces when nothing is under Settings, as when it was opened directly by URL.
  it('on a phone the drawer\'s POS goes home by dismissTo, for when Settings was opened directly by URL', async () => {
    await mountFramed(390, 844);
    fireEvent.click(screen.getByTestId('frame-menu'));
    fireEvent.click(within(screen.getByTestId('nav-drawer')).getByTestId('nav-item-sale'));
    expect(router.dismissTo).toHaveBeenCalledExactlyOnceWith('/');
    expect(router.replace).not.toHaveBeenCalled();
  });

  // A replace would mount a second, empty Products screen over the one holding the sale.
  it('on a wide window the header has no back control and the rail\'s POS dismisses to the sale under Settings', async () => {
    await mountFramed(1440, 900);
    expect(screen.getByTestId('header-left').childElementCount).toBe(0);
    // v2's Settings has no title bar on a wide window; the screen is the named main landmark instead.
    expect(screen.getByTestId('header-left').dataset.headerShown).toBe('false');
    expect(screen.getByTestId('header-left').dataset.title).toBe('Settings');
    expect(screen.getByRole('main', { name: 'Settings' }).contains(screen.getByTestId('settings-nav'))).toBe(true);
    fireEvent.click(within(screen.getByTestId('nav-rail')).getByTestId('nav-item-sale'));
    expect(router.dismissTo).toHaveBeenCalledExactlyOnceWith('/');
    expect(router.replace).not.toHaveBeenCalled();
    expect(router.push).not.toHaveBeenCalled();
  });
});
