// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { Platform } from 'react-native';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { PortalHost } from '@tallyui/primitives';
import { router } from 'expo-router';
import { DEFAULT_SCANNER_SETTINGS, loadScannerSettings, useScannerSettings } from '../lib/scanner-settings';
import { saveSession } from '../lib/session';
import { SessionProvider } from '../lib/session-context';
import { loadTillName, useTillName } from '../lib/till-name';
import { loadDefaultCustomer, saveDefaultCustomer } from '../lib/default-customer';
import { loadDefaultCustomerIsCashier } from '../lib/cashier-customer';
import SettingsScreen from '../app/settings';
import { AppFrame } from '../components/app-frame';
import { setWindowWidth } from './window-width';

const { searchCustomers } = vi.hoisted(() => ({ searchCustomers: vi.fn().mockResolvedValue([]) }));
vi.mock('../lib/pos-connector', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/pos-connector')>(),
  createPosConnector: () => ({ id: 'medusa', searchCustomers }),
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
// Settings' Danger zone imports the approval dialog, which reads the locale.
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));

const baseUrl = 'https://store.test';

beforeEach(() => {
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  saveSession(localStorage, {
    baseUrl, email: 'admin@store.test',
    token: `header.${btoa(JSON.stringify({ exp: Date.now() / 1000 + 86400 }))}.signature`,
  });
});

afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); delete params.section; });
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
  const { settings } = useScannerSettings(localStorage, baseUrl);
  return <span aria-label={label}>{settings.avgKeyMs}</span>;
}

describe('SettingsScreen', () => {
  it('saves a picked default customer and clears it back to Guest', async () => {
    params.section = 'store';
    const ada = { id: 'ada', name: 'Ada Lovelace', email: 'ada@example.com' };
    searchCustomers.mockResolvedValueOnce([ada]);
    vi.useFakeTimers();
    await mount(<><SettingsScreen /><PortalHost /></>);
    expect(screen.getByTestId('settings-default-customer-current').textContent).toBe('Guest');
    expect(screen.getByText('Pre-selected on every new cart.')).toBeTruthy();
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
    fireEvent.click(screen.getByTestId('settings-default-customer-guest'));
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
    expect(screen.getByTestId('settings-default-customer-guest').getAttribute('aria-selected')).toBe('false');
    expect(screen.queryByTestId('settings-default-customer-guest-check')).toBeNull();
  });

  it('with no saved default the dialog\'s Guest shows the check, and its accessible name stays Guest', async () => {
    params.section = 'store';
    await mount(<><SettingsScreen /><PortalHost /></>);
    fireEvent.click(screen.getByTestId('settings-default-customer-field'));
    expect(screen.getByTestId('settings-default-customer-guest-check')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Guest' })).toBe(screen.getByTestId('settings-default-customer-guest'));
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

  it('says when no Medusa customer has the cashier\'s email', async () => {
    params.section = 'store';
    searchCustomers.mockResolvedValueOnce([{ id: 'cus_x', name: 'X Admin', email: 'xadmin@store.test' }]);
    localStorage.setItem('medusapos.default-customer-is-cashier.' + baseUrl, 'true');
    await mount();
    expect(screen.getByRole('switch', { name: 'Default customer is cashier' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('settings-default-customer-cashier-status').textContent)
      .toBe('No customer in Medusa has your email, admin@store.test. New sales start on the default customer above.');
  });

  it('on a wide window shows section navigation and only the chosen section', async () => {
    setWindowWidth(1024);
    try {
      await mount();
      expect(within(screen.getByTestId('settings-nav')).getAllByRole('button').map((item) => item.textContent))
        .toEqual(['General', 'Tax', 'Printing', 'Card readers', 'Barcode Scanning', 'Theme', 'Register', 'Health', 'Danger zone']);
      expect(within(screen.getByTestId('settings-nav')).getAllByRole('button').map((item) => item.dataset.testid))
        .toEqual(['settings-nav-store', 'settings-nav-tax', 'settings-nav-printing', 'settings-nav-card-readers', 'settings-nav-scanner',
          'settings-nav-theme', 'settings-nav-register', 'settings-nav-health', 'settings-nav-danger']);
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

  it('on a wide window draws the chosen section in a card titled with its nav label', async () => {
    setWindowWidth(1024);
    try {
      await mount();
      const card = screen.getByTestId('settings-section-card');
      expect(within(card).getByTestId('settings-store')).toBeTruthy();
      expect(screen.getByTestId('settings-section-title').textContent).toBe('General');
      fireEvent.click(screen.getByTestId('settings-nav-tax'));
      expect(screen.getByTestId('settings-section-title').textContent).toBe('Tax');
      expect(within(screen.getByTestId('settings-section-card')).getByTestId('settings-tax')).toBeTruthy();
      fireEvent.click(screen.getByTestId('settings-nav-danger'));
      expect(screen.getByTestId('settings-section-title').textContent).toBe('Danger zone');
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
    expect(loadScannerSettings(localStorage, baseUrl)).toMatchObject({ avgKeyMs: 100, playSound: true });
    fireEvent.change(threshold, { target: { value: '120' } });
    expect(screen.queryByTestId('settings-scanner-error')).toBeNull();
    expect(loadScannerSettings(localStorage, baseUrl).avgKeyMs).toBe(120);
  });

  it('B5 a refused threshold keeps its message when another field saves, until the threshold itself saves', async () => {
    params.section = 'scanner';
    await mount();
    const threshold = screen.getByLabelText('Barcode Average Time Input Threshold (ms)');
    fireEvent.change(threshold, { target: { value: '5' } });
    expect(screen.getByTestId('settings-scanner-error').textContent).toMatch(/whole number/);
    fireEvent.change(screen.getByLabelText('Barcode Minimum Length'), { target: { value: '6' } });
    expect(screen.getByTestId('settings-scanner-error').textContent).toMatch(/whole number/);
    expect(loadScannerSettings(localStorage, baseUrl)).toMatchObject({ minChars: 6, avgKeyMs: 100 });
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
    expect(loadScannerSettings(localStorage, baseUrl)).toMatchObject({ camera: true, avgKeyMs: 100 });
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

  it('B9 resetting clears a refused draft and restores scanning defaults without changing sound', async () => {
    params.section = 'scanner';
    await mount();
    const thresholdLabel = 'Barcode Average Time Input Threshold (ms)';
    fireEvent.change(screen.getByLabelText(thresholdLabel), { target: { value: '42' } });
    fireEvent.change(screen.getByLabelText('Barcode Scanner Prefix'), { target: { value: '#' } });
    fireEvent.click(screen.getByRole('switch', { name: 'Play a sound on scan' }));
    expect(loadScannerSettings(localStorage, baseUrl)).toMatchObject({ avgKeyMs: 42, prefix: '#', playSound: true });
    fireEvent.change(screen.getByLabelText(thresholdLabel), { target: { value: '5' } });
    expect(screen.getByTestId('settings-scanner-error').textContent).toMatch(/whole number/);
    fireEvent.click(screen.getByRole('button', { name: 'Reset to defaults' }));
    expect((screen.getByLabelText(thresholdLabel) as HTMLInputElement).value).toBe(String(DEFAULT_SCANNER_SETTINGS.avgKeyMs));
    expect((screen.getByLabelText('Barcode Scanner Prefix') as HTMLInputElement).value).toBe('');
    expect(loadScannerSettings(localStorage, baseUrl)).toEqual({ ...DEFAULT_SCANNER_SETTINGS, playSound: true });
    expect(screen.queryByTestId('settings-scanner-error')).toBeNull();
  });

  it('B10 resetting clears a refused threshold draft when the stored threshold is already the default', async () => {
    params.section = 'scanner';
    await mount();
    const thresholdLabel = 'Barcode Average Time Input Threshold (ms)';
    fireEvent.change(screen.getByLabelText(thresholdLabel), { target: { value: '5' } });
    expect(screen.getByTestId('settings-scanner-error').textContent).toMatch(/whole number/);
    expect((screen.getByLabelText(thresholdLabel) as HTMLInputElement).value).toBe('5');
    fireEvent.click(screen.getByRole('button', { name: 'Reset to defaults' }));
    expect((screen.getByLabelText(thresholdLabel) as HTMLInputElement).value).toBe(String(DEFAULT_SCANNER_SETTINGS.avgKeyMs));
    expect(screen.queryByTestId('settings-scanner-error')).toBeNull();
  });

  it('a minimum length change saves at once, and sound saves beside it', async () => {
    params.section = 'scanner';
    await mount();
    fireEvent.change(screen.getByLabelText('Barcode Minimum Length'), { target: { value: '6' } });
    fireEvent.click(screen.getByRole('switch', { name: 'Play a sound on scan' }));
    expect(loadScannerSettings(localStorage, baseUrl)).toEqual({ ...DEFAULT_SCANNER_SETTINGS, minChars: 6, playSound: true });
    expect(screen.getByTestId('settings-scanner-sound').getAttribute('aria-checked')).toBe('true');
    expect((screen.getByLabelText('Barcode Minimum Length') as HTMLInputElement).value).toBe('6');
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
      expect(screen.getByTestId('settings-scanner-sound')).toBeTruthy();
      expect(screen.getByTestId('settings-scanner-camera')).toBeTruthy();
      expect(screen.getByText("Shows a camera button beside the Sale's search box. The device asks for the camera the first time.")).toBeTruthy();
    } finally { Platform.OS = original; }
  });

  it('on the web without BarcodeDetector the Use camera switch is not drawn', async () => {
    params.section = 'scanner';
    supportedBrowser({ detector: false });
    await mount();
    expect(screen.getByTestId('settings-scanner-sound')).toBeTruthy();
    expect(screen.queryByTestId('settings-scanner-camera')).toBeNull();
  });

  it('reports the stripped test scan with timing from the raw buffer', async () => {
    params.section = 'scanner';
    await mount();
    fireEvent.change(screen.getByLabelText('Barcode Scanner Prefix'), { target: { value: '#' } });
    fireEvent.change(screen.getByLabelText('Barcode Scanner Suffix'), { target: { value: '!' } });
    const field = screen.getByLabelText('Test scan here');
    vi.useFakeTimers();
    for (const [index, key] of ['#', 'A', 'B', 'C', '!'].entries()) {
      vi.setSystemTime(1_000 + index * 80); fireEvent.keyDown(field, { key });
    }
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(screen.getByText(/^Last scan: ABC · 3 characters · average 80 ms per key/)).toBeTruthy();
    expect(screen.getByText('Counts as a scan')).toBeTruthy();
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
    expect(screen.getByText('Register')).toBeTruthy();
    expect(screen.getByText('Shown to another till that finds this register open or takes it over. Leave empty to use \u201cWeb till\u201d.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Till name'), { target: { value: ' Front counter ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save till name' }));
    expect(loadTillName(localStorage, baseUrl)).toBe('Front counter');
    expect(screen.getByLabelText('till name reader').textContent).toBe('Front counter');
  });

  it('a 65-character till name shows the error and saves nothing', async () => {
    params.section = 'register';
    await mount();
    fireEvent.change(screen.getByLabelText('Till name'), { target: { value: 'x'.repeat(65) } });
    fireEvent.click(screen.getByRole('button', { name: 'Save till name' }));
    expect(screen.getByText('A till name can be at most 64 characters.')).toBeTruthy();
    expect(loadTillName(localStorage, baseUrl)).toBeNull();
  });

  it('the test field reports the average and verdict for a fast input', async () => {
    params.section = 'scanner';
    await mount();
    const field = screen.getByLabelText('Test scan here');
    vi.useFakeTimers();
    const start = 1_000;
    for (const [index, key] of ['E', '2', 'E'].entries()) { vi.setSystemTime(start + index * 20); fireEvent.keyDown(field, { key }); }
    vi.setSystemTime(start + 3 * 20);
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(screen.getByText(/Last scan: E2E · 3 characters · average 20 ms per key/)).toBeTruthy();
    expect(screen.getByText('Counts as a scan')).toBeTruthy();
  });

  it('the test field reports the verdict for a slow input', async () => {
    params.section = 'scanner';
    await mount();
    const field = screen.getByLabelText('Test scan here');
    vi.useFakeTimers();
    const start = 1_000;
    for (const [index, key] of ['A', 'B', 'C', 'D'].entries()) { vi.setSystemTime(start + index * 150); fireEvent.keyDown(field, { key }); }
    vi.setSystemTime(start + 4 * 150);
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(screen.getByText('Too slow / too short')).toBeTruthy();
  });

  it('shows help text for the test field', async () => {
    params.section = 'scanner';
    await mount();
    expect(screen.getByText('Scan a barcode into this field to check it counts as a scan')).toBeTruthy();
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
