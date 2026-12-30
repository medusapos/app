// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { Platform } from 'react-native';
import { ExternalLinkIcon } from '@tallyui/components';
import { PortalHost } from '@tallyui/primitives';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addRxPlugin, createRxDatabase, randomToken, type RxCollection, type RxDatabase } from 'rxdb';
import { RxDBDevModePlugin } from 'rxdb/plugins/dev-mode';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateAjvStorage } from 'rxdb/plugins/validate-ajv';
import { addPrinterProfileCollection, PrintError, SYSTEM_PRINTER_ID, type PosOrder, type PrinterProfile, type PrinterProfileCollection } from '@tallyui/pos';
import { useOutboxOrders } from '../lib/outbox-context';
import { NETWORK_PRINT_FAILED } from '../lib/print-failure';
import { findPrinters, localNetworkPermission, type PrinterSearch } from '../lib/printer-discovery';
import { BUILT_IN_PRINTER, PRINTER_REFUSALS, printTestPage } from '../lib/printers';
import { openDrawerOn, printDiagnosticPage, printTestReceipt } from '../lib/thermal-printing';
import { loadReceiptPrinter, loadReceiptTemplate, printReceiptPage, saveReceiptPrinter, saveReceiptTemplate } from '../lib/receipt-templates';
import { saveSession } from '../lib/session';
import { saveCachedSettings } from '../lib/store-settings';
import { SessionProvider } from '../lib/session-context';
import SettingsScreen from '../components/settings-screen';
import { PRINTER_GUIDE_URL } from '../components/printers-group';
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
  Stack: { Screen: ({ options }: { options: { headerLeft?: () => ReactNode; headerRight?: () => ReactNode } }) => <>
    <div data-testid="header-left">{options.headerLeft?.()}</div>
    {options.headerRight?.()}
  </> },
}));
vi.mock('expo-linking', () => ({ openURL: vi.fn().mockResolvedValue(true) }));
// Settings › General's Clear All Local Data imports the approval dialog, which reads the locale.
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
// A printer's Test print, observed; the rest of the module (profiles, test page) stays real.
vi.mock('../lib/printers', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/printers')>(),
  printTestPage: vi.fn(),
}));
// No order store unless a test opens one; then the printers are this till's own, in a memory database.
vi.mock('../lib/outbox-context', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/outbox-context')>(), useOutboxOrders: vi.fn(() => null),
}));
vi.mock('../lib/printer-discovery', () => ({ findPrinters: vi.fn(), localNetworkPermission: vi.fn() }));
// Observe the printer form actions; the queue stays real.
vi.mock('../lib/thermal-printing', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/thermal-printing')>(), printDiagnosticPage: vi.fn(), printTestReceipt: vi.fn(), openDrawerOn: vi.fn(),
}));
// Metro's choice of native-print: the OS print dialog on a native till, none on the web.
const { native } = vi.hoisted(() => ({ native: { dialog: true } }));
vi.mock('../lib/native-print', () => ({ get nativePrintHtml() { return Platform.OS === 'web' || !native.dialog ? undefined : async () => {}; } }));
// Test print goes to the print dialog; the rest of the module (templates, sample, page) stays real.
vi.mock('../lib/receipt-templates', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/receipt-templates')>(),
  printReceiptPage: vi.fn(),
}));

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

afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); act(() => setWindowWidth(0)); delete params.section; });

async function mount(children: ReactNode = <SettingsScreen />) {
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(<SessionProvider>{children}</SessionProvider>); });
  return view;
}

const follows = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
// The className the nearest component above a DOM node was given (react-native-web leaves it off the DOM).
type Fiber = { type: unknown; memoizedProps?: { className?: string }; return: Fiber | null; alternate: Fiber | null };
function classes(node: Element): string[] {
  const keys = Object.keys(node);
  const host = (node as unknown as Record<string, Fiber>)[keys.find((name) => name.startsWith('__reactFiber$'))!];
  const props = (node as unknown as Record<string, unknown>)[keys.find((name) => name.startsWith('__reactProps$'))!];
  let fiber = (host.alternate && host.alternate.memoizedProps === props ? host.alternate : host).return;
  while (fiber && typeof fiber.type !== 'string' && !fiber.memoizedProps?.className) fiber = fiber.return;
  return fiber && typeof fiber.type !== 'string' ? fiber.memoizedProps!.className!.split(/\s+/) : [];
}

const marks = () => screen.queryAllByTestId(/^(saved|failed)-/).map((mark) => [mark.dataset.testid, mark.getAttribute('role'), mark.textContent]);
/** The device refuses every write from here on. */
const refuseWrites = () => { localStorage.setItem = () => { throw new Error('denied'); }; };
/** Picks an option of a select and returns what its handler threw. */
async function pick(select: string, option: string) {
  const thrown: unknown[] = [];
  const listen = (event: ErrorEvent) => { event.preventDefault(); thrown.push(event.error); };
  window.addEventListener('error', listen);
  try {
    fireEvent.click(screen.getByTestId(select));
    fireEvent.click(await screen.findByTestId(`${select}-option-${option}`));
  } finally { window.removeEventListener('error', listen); }
  return thrown;
}

describe('Settings › Printing', () => {
  it('on a wide window lists Printing between Tax and Card readers and shows its section', async () => {
    setWindowWidth(1280, 800);
    await mount();
    const printing = screen.getByTestId('settings-nav-printing');
    expect(printing.textContent).toBe('Printing');
    expect(follows(screen.getByTestId('settings-nav-tax'), printing)).toBe(true);
    expect(follows(printing, screen.getByTestId('settings-nav-card-readers'))).toBe(true);
    expect(screen.queryByTestId('settings-printers')).toBeNull();
    fireEvent.click(printing);
    expect(screen.getByTestId('settings-printers')).toBeTruthy();
  });

  it('Printing has no auto-print switch and opens on Printers', async () => {
    setWindowWidth(1280, 800);
    await mount();
    fireEvent.click(screen.getByTestId('settings-nav-printing'));
    expect(screen.queryByRole('switch', { name: 'Automatically print receipt after checkout' })).toBeNull();
    expect(screen.queryByTestId('settings-printing')).toBeNull();
    expect(screen.queryByTestId('settings-printing-method')).toBeNull();
    expect(screen.queryByText('Print method')).toBeNull();
    const printers = screen.getByTestId('settings-printers');
    const templates = screen.getByTestId('settings-receipt-templates');
    expect(follows(printers, templates)).toBe(true);
    expect(within(printers).queryByTestId('settings-group-divider')).toBeNull();
    expect(within(templates).getAllByTestId('settings-group-divider')).toHaveLength(1);
  });

  it('on a phone lists Printing between Tax and Card readers', async () => {
    setWindowWidth(390, 844);
    await mount();
    const printing = screen.getByTestId('settings-list-printing');
    expect(printing.textContent).toBe('Printing');
    expect(follows(screen.getByTestId('settings-list-tax'), printing)).toBe(true);
    expect(follows(printing, screen.getByTestId('settings-list-card-readers'))).toBe(true);
  });

});

describe('Settings › Printing › Receipt templates', () => {
  const templateIds = ['standard', 'thermal-80mm', 'thermal-58mm', 'gift'];

  async function openPreview(name: string) {
    setWindowWidth(1280, 800);
    await mount(<><SettingsScreen /><PortalHost /></>);
    fireEvent.click(screen.getByTestId('settings-nav-printing'));
    fireEvent.click(screen.getByRole('button', { name: `Preview ${name}` }));
    return screen.findByTestId('receipt-template-preview');
  }

  it('on a wide window lists the four templates under Printers, each going to the print dialog', async () => {
    setWindowWidth(1280, 800);
    await mount();
    fireEvent.click(screen.getByTestId('settings-nav-printing'));
    const group = screen.getByTestId('settings-receipt-templates');
    expect(within(group).getByText('Receipt templates')).toBeTruthy();
    const rows = templateIds.map((id) => within(group).getByTestId(`settings-receipt-template-${id}`));
    expect(rows.slice(1).every((row, index) => follows(rows[index]!, row))).toBe(true);
    const expected = [
      ['Standard Receipt', 'HTML'], ['Thermal Receipt (80mm)', 'Thermal 80mm'], ['Thermal Receipt (58mm)', 'Thermal 58mm'],
      ['Gift Receipt', 'HTML'],
    ];
    rows.forEach((row, i) => {
      const badge = within(row).getByTestId(`settings-receipt-template-${templateIds[i]}-format`);
      expect(badge.textContent).toBe(expected[i]![1]);
      const name = within(row).getByText(expected[i]![0]!);
      expect(classes(name)).toEqual(expect.arrayContaining(['text-base', 'font-medium']));
      const actions = row.lastElementChild as HTMLElement;
      expect(classes(actions)).toContain('justify-end');
      expect(actions.firstElementChild).toBe(badge);
      const printer = within(actions).getByTestId(`settings-receipt-template-${templateIds[i]}-printer`);
      expect(badge.nextElementSibling!.contains(printer)).toBe(true);
      expect(printer.textContent).toBe('Auto — Print dialog');
    });
    for (const id of templateIds) expect(screen.queryByTestId(`settings-receipt-template-${id}-actions`)).toBeNull();
    expect(screen.queryByTestId('settings-receipt-template-standard-preview')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Preview Standard Receipt' })).toBeNull();
    expect(screen.getByTestId('settings-receipt-template-thermal-80mm-preview').textContent).toBe('Preview');
    expect(screen.getByTestId('settings-receipt-template-thermal-58mm-preview').textContent).toBe('Preview');
  });

  it.each([390, 1023])('at %i px keeps each tag beside its name with the printer and Preview below', async (width) => {
    setWindowWidth(width, 844);
    params.section = 'printing';
    await mount();
    const expected = [
      ['Standard Receipt', 'HTML'], ['Thermal Receipt (80mm)', 'Thermal 80mm'], ['Thermal Receipt (58mm)', 'Thermal 58mm'],
      ['Gift Receipt', 'HTML'],
    ];
    const rows = templateIds.map((id) => screen.getByTestId(`settings-receipt-template-${id}`));
    const actions = templateIds.map((id) => screen.getByTestId(`settings-receipt-template-${id}-actions`));
    const select = screen.getByTestId('settings-receipt-default-template');
    const defaultActions = screen.getByTestId('settings-receipt-default-template-actions');
    expect(defaultActions.contains(select)).toBe(true);
    expect(classes(defaultActions)).toEqual(classes(actions[0]!));
    expect(classes(select.parentElement!)).toContain('w-56');
    const firstRule = screen.getByTestId('settings-receipt-template-standard-rule');
    expect(defaultActions.nextElementSibling).toBe(firstRule);
    expect(firstRule.nextElementSibling).toBe(rows[0]);
    templateIds.forEach((id, i) => {
      const [name, tag] = expected[i]!;
      const badge = within(rows[i]!).getByTestId(`settings-receipt-template-${id}-format`);
      expect(badge.textContent).toBe(tag);
      expect(within(rows[i]!).getByText(name!).nextElementSibling).toBe(badge);
      expect(within(rows[i]!).queryByTestId(`settings-receipt-template-${id}-printer`)).toBeNull();
      expect(follows(rows[i]!, actions[i]!)).toBe(true);
      expect(rows[i]!.contains(actions[i]!)).toBe(false);
      expect(actions[i]!.contains(badge)).toBe(false);
      if (i > 0) {
        expect(follows(actions[i - 1]!, rows[i]!)).toBe(true);
        const rule = screen.getByTestId(`settings-receipt-template-${id}-rule`);
        expect(classes(rule)).toEqual(expect.arrayContaining(['mx-4', 'border-t', 'border-border']));
        expect(follows(actions[i - 1]!, rule)).toBe(true);
        expect(rule.nextElementSibling).toBe(rows[i]);
      }
      expect(within(actions[i]!).queryByText(tag!)).toBeNull();
      expect(within(actions[i]!).getByTestId(`settings-receipt-template-${id}-printer`).textContent).toBe('Auto — Print dialog');
      const preview = within(actions[i]!).queryByTestId(`settings-receipt-template-${id}-preview`);
      if (id === 'standard') expect(preview).toBeNull();
      else expect(preview?.textContent).toBe('Preview');
    });
  });

  it('the default template row shows the saved template and saves another at once, never Gift', async () => {
    saveReceiptTemplate(localStorage, baseUrl, 'thermal-80mm');
    setWindowWidth(1280, 800);
    await mount(<><SettingsScreen /><PortalHost /></>);
    fireEvent.click(screen.getByTestId('settings-nav-printing'));
    const row = screen.getByTestId('settings-receipt-default-template-row');
    expect(follows(row, screen.getByTestId('settings-receipt-template-standard'))).toBe(true);
    expect(within(row).getByText('Each sale opens on this one. A template picked on the paid screen lasts for that sale.')).toBeTruthy();
    const select = within(row).getByLabelText('Default template');
    expect(select).toBe(screen.getByTestId('settings-receipt-default-template'));
    expect(classes(select.parentElement!)).toContain('w-64');
    expect(select.textContent).toBe('Thermal Receipt (80mm)');
    fireEvent.click(select);
    const option = await screen.findByTestId('settings-receipt-default-template-option-thermal-58mm');
    expect(screen.getAllByTestId(/^settings-receipt-default-template-option-/).map((item) => item.textContent))
      .toEqual(['Standard Receipt', 'Thermal Receipt (80mm)', 'Thermal Receipt (58mm)']);
    fireEvent.click(option);
    expect(screen.getByTestId('settings-receipt-default-template').textContent).toBe('Thermal Receipt (58mm)');
    expect(loadReceiptTemplate(localStorage, baseUrl)).toBe('thermal-58mm');
  });

  it.each([1280, 390])('at %i px another default template shows Saved after its select, and the current one writes nothing', async (width) => {
    setWindowWidth(width, 844);
    params.section = 'printing';
    await mount(<><SettingsScreen /><PortalHost /></>);
    const select = 'settings-receipt-default-template';
    const write = vi.spyOn(localStorage, 'setItem');
    await pick(select, 'standard');
    expect(write).not.toHaveBeenCalled();
    expect(marks()).toEqual([]);
    await pick(select, 'thermal-80mm');
    expect(marks()).toEqual([['saved-receipt-template', 'status', 'Saved']]);
    expect(screen.getByTestId(select).parentElement!.nextElementSibling).toBe(screen.getByTestId('saved-receipt-template'));
    expect(loadReceiptTemplate(localStorage, baseUrl)).toBe('thermal-80mm');
  });

  it('a refused default template shows Not saved and stays on the stored one', async () => {
    saveReceiptTemplate(localStorage, baseUrl, 'thermal-80mm');
    setWindowWidth(1280, 800);
    params.section = 'printing';
    await mount(<><SettingsScreen /><PortalHost /></>);
    refuseWrites();
    expect(await pick('settings-receipt-default-template', 'thermal-58mm')).toEqual([]);
    expect(marks()).toEqual([['failed-receipt-template', 'alert', 'Not saved']]);
    expect(screen.getByTestId('settings-receipt-default-template').textContent).toBe('Thermal Receipt (80mm)');
    expect(loadReceiptTemplate(localStorage, baseUrl)).toBe('thermal-80mm');
  });

  it('saving answers whether the device stored the choice, and never stores Gift', () => {
    expect(saveReceiptTemplate(localStorage, baseUrl, 'thermal-80mm')).toBe(true);
    expect(saveReceiptTemplate(localStorage, baseUrl, 'gift')).toBe(false);
    expect(loadReceiptTemplate(localStorage, baseUrl)).toBe('thermal-80mm');
    expect(saveReceiptPrinter(localStorage, baseUrl, 'gift', 'counter')).toBe(true);
    expect(saveReceiptTemplate(null, baseUrl, 'standard')).toBe(false);
    expect(saveReceiptPrinter(null, baseUrl, 'gift', 'counter')).toBe(false);
    refuseWrites();
    expect(saveReceiptTemplate(localStorage, baseUrl, 'standard')).toBe(false);
    expect(saveReceiptPrinter(localStorage, baseUrl, 'gift', null)).toBe(false);
  });

  it('a till that cannot print has no default template row', async () => {
    const original = Platform.OS;
    Platform.OS = 'ios';
    native.dialog = false;
    try {
      setWindowWidth(390, 844);
      params.section = 'printing';
      await mount();
      expect(screen.getByTestId('settings-receipt-template-standard-printer').textContent).toBe('Not available on this device');
      expect(screen.queryByTestId('settings-receipt-default-template-row')).toBeNull();
      expect(screen.queryByTestId('settings-receipt-default-template')).toBeNull();
      expect(screen.queryByTestId('settings-receipt-template-standard-rule')).toBeNull();
    } finally { Platform.OS = original; native.dialog = true; }
  });

  it('previews the Gift Receipt without prices', async () => {
    const sheet = await openPreview('Gift Receipt');
    const page = within(sheet).getByTestId('receipt-template-preview-frame').getAttribute('srcdoc');
    expect(page).toContain('Gift Receipt');
    expect(page).not.toContain('$');
  });

  it("Preview opens the template filled with a sample sale from the cached store, until Close", async () => {
    saveCachedSettings(localStorage, baseUrl, {
      storeName: 'Corner shop', currency: 'GBP', location: { id: 'loc', name: 'Main', countryCode: 'GB', addressLine: '2 Low Road' },
    });
    const sheet = await openPreview('Thermal Receipt (80mm)');
    expect(within(sheet).getByRole('heading', { name: 'Thermal Receipt (80mm)' })).toBeTruthy();
    expect(within(sheet).getByText('Sample sale')).toBeTruthy();
    const srcdoc = within(sheet).getByTestId('receipt-template-preview-frame').getAttribute('srcdoc') ?? '';
    expect(srcdoc).toContain('Corner shop');
    expect(srcdoc).toContain('2 Low Road');
    expect(srcdoc).toContain('Sample item');
    expect(srcdoc).not.toContain('<script');
    fireEvent.click(within(sheet).getByTestId('receipt-template-close'));
    await waitFor(() => expect(screen.queryByTestId('receipt-template-preview')).toBeNull());
  });

  it('Test print sends the previewed page to the print dialog and says how it went', async () => {
    vi.mocked(printReceiptPage).mockResolvedValueOnce(undefined);
    let sheet = await openPreview('Thermal Receipt (58mm)');
    const page = within(sheet).getByTestId('receipt-template-preview-frame').getAttribute('srcdoc');
    expect(page).toContain('Your store');
    expect(within(sheet).queryByTestId('receipt-template-print-status')).toBeNull();
    await act(async () => { fireEvent.click(within(sheet).getByTestId('receipt-template-test-print')); });
    expect(printReceiptPage).toHaveBeenCalledOnce();
    expect(vi.mocked(printReceiptPage).mock.calls[0]).toEqual([page]);
    expect((await within(sheet).findByTestId('receipt-template-print-status')).textContent).toBe('Sent to Print dialog');

    fireEvent.click(within(sheet).getByTestId('receipt-template-close'));
    await waitFor(() => expect(screen.queryByTestId('receipt-template-preview')).toBeNull());
    vi.mocked(printReceiptPage).mockRejectedValueOnce(new Error('jammed'));
    fireEvent.click(screen.getByRole('button', { name: 'Preview Thermal Receipt (58mm)' }));
    sheet = await screen.findByTestId('receipt-template-preview');
    expect(within(sheet).queryByTestId('receipt-template-print-status')).toBeNull();
    await act(async () => { fireEvent.click(within(sheet).getByTestId('receipt-template-test-print')); });
    const failed = await within(sheet).findByTestId('receipt-template-print-status');
    expect(failed.textContent).toBe("Couldn't print. Try again.");
    expect(failed.getAttribute('role')).toBe('alert');
  });

  it('Test print is pressed once while a print is pending, and is ready again when it settles', async () => {
    let settle!: () => void;
    const pending = new Promise<void>((resolve) => { settle = resolve; });
    vi.mocked(printReceiptPage).mockReturnValueOnce(pending);
    const sheet = await openPreview('Thermal Receipt (80mm)');
    const button = within(sheet).getByTestId('receipt-template-test-print');
    expect(button.getAttribute('aria-disabled')).not.toBe('true');
    await act(async () => { fireEvent.click(button); });
    expect(within(sheet).getByTestId('receipt-template-test-print').getAttribute('aria-disabled')).toBe('true');
    await act(async () => { fireEvent.click(within(sheet).getByTestId('receipt-template-test-print')); });
    expect(printReceiptPage).toHaveBeenCalledOnce();
    await act(async () => { settle(); });
    expect(within(sheet).getByTestId('receipt-template-test-print').getAttribute('aria-disabled')).not.toBe('true');
    expect(within(sheet).getByTestId('receipt-template-print-status').textContent).toBe('Sent to Print dialog');
  });

  it("an earlier opening's pending print never shows its outcome in a later opening", async () => {
    let settle!: () => void;
    vi.mocked(printReceiptPage).mockReturnValueOnce(new Promise<void>((resolve) => { settle = resolve; }));
    let sheet = await openPreview('Thermal Receipt (80mm)');
    await act(async () => { fireEvent.click(within(sheet).getByTestId('receipt-template-test-print')); });
    fireEvent.click(within(sheet).getByTestId('receipt-template-close'));
    await waitFor(() => expect(screen.queryByTestId('receipt-template-preview')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Preview Thermal Receipt (80mm)' }));
    sheet = await screen.findByTestId('receipt-template-preview');
    await act(async () => { settle(); });
    expect(within(sheet).queryByTestId('receipt-template-print-status')).toBeNull();
    expect(within(sheet).getByTestId('receipt-template-test-print').getAttribute('aria-disabled')).not.toBe('true');
  });

  it('sandboxes the preview frame, so a script in a receipt cannot run', async () => {
    const sheet = await openPreview('Thermal Receipt (58mm)');
    const sandbox = within(sheet).getByTestId('receipt-template-preview-frame').getAttribute('sandbox');
    expect(sandbox).not.toBeNull();
    const tokens = sandbox!.split(/\s+/).filter(Boolean);
    expect(tokens).not.toContain('allow-scripts');
    expect(tokens).toContain('allow-same-origin');
  });

  it('on a native till lists the templates with their printer and Test print, and no Preview', async () => {
    const original = Platform.OS;
    Platform.OS = 'ios';
    try {
      setWindowWidth(390, 844);
      params.section = 'printing';
      await mount();
      for (const id of templateIds) {
        expect(screen.getByTestId(`settings-receipt-template-${id}-printer`).textContent).toBe('Auto — Print dialog');
        expect(screen.queryByTestId(`settings-receipt-template-${id}-preview`)).toBeNull();
      }
      expect(screen.queryByRole('button', { name: /^Preview/ })).toBeNull();
      // The Standard receipt has no HTML yet (at2b); the thermal templates print their sample.
      expect(screen.queryByTestId('settings-receipt-template-standard-test-print')).toBeNull();
      vi.mocked(printReceiptPage).mockResolvedValueOnce(undefined);
      await act(async () => { fireEvent.click(screen.getByTestId('settings-receipt-template-thermal-80mm-test-print')); });
      expect(printReceiptPage).toHaveBeenCalledOnce();
      const status = await screen.findByTestId('settings-receipt-template-thermal-80mm-print-status');
      expect(status.textContent).toBe('Sent to Print dialog');
      expect(status.getAttribute('role')).toBeNull();
      expect(follows(status, screen.getByTestId('settings-receipt-template-thermal-58mm-rule'))).toBe(true);
      expect(screen.getByTestId('settings-receipt-template-thermal-58mm-test-print')).toBeTruthy();
    } finally { Platform.OS = original; }
  });
});

describe('Settings › Printing › Printers', () => {
  async function openPrinting() {
    setWindowWidth(1280, 800);
    await mount(<><SettingsScreen /><PortalHost /></>);
    fireEvent.click(screen.getByTestId('settings-nav-printing'));
    return screen.getByTestId('settings-printers');
  }

  it('on a wide window lists the built-in print dialog first, above Receipt templates, with no Add printer until the till\'s store opens', async () => {
    const group = await openPrinting();
    expect(follows(group, screen.getByTestId('settings-receipt-templates'))).toBe(true);
    expect(within(group).getByText('Printers')).toBeTruthy();
    expect(within(group).getByText('Devices receipts can be sent to.')).toBeTruthy();
    const row = within(group).getByTestId('settings-printer-system');
    expect(within(row).getByText('Print dialog')).toBeTruthy();
    expect(within(row).getByText('Print dialog · built-in')).toBeTruthy();
    expect(within(row).getByTestId('settings-printer-system-default').textContent).toBe('Default');
    expect(within(row).queryByText('Built-in')).toBeNull();
    expect(within(row).getByRole('button', { name: 'Test print Print dialog' }).textContent).toBe('Test print');
    expect(within(group).queryByTestId('settings-printer-system-print-status')).toBeNull();
    expect(screen.queryByTestId('settings-printers-empty')).toBeNull();
    expect(screen.queryByText(/Add printer/i)).toBeNull();
    expect(screen.queryByLabelText(/Add printer/i)).toBeNull();
    expect(screen.queryByRole('button', { name: /Add printer/i })).toBeNull();
  });

  it('shows the system icon and a single default badge with only the built-in printer', async () => {
    const group = within(await openPrinting());
    expect(group.getByTestId('settings-printer-system-icon')).toBeTruthy();
    expect(group.getByTestId('settings-printer-system-default')).toBeTruthy();
    expect(group.getAllByTestId(/-default$/)).toHaveLength(1);
  });

  it('opens the receipt printer guide in a new tab from Having trouble?', async () => {
    const link = within(await openPrinting()).getByTestId('printing-having-trouble');
    expect(link.textContent).toBe('Having trouble?');
    const icon = render(<ExternalLinkIcon />);
    expect(link.querySelector('svg')?.innerHTML).toBe(icon.container.querySelector('svg')!.innerHTML);
    expect(PRINTER_GUIDE_URL).toBe('https://medusapos.com/docs/receipt-printers');
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    try {
      fireEvent.click(link);
      expect(open).toHaveBeenCalledTimes(1);
      expect(open).toHaveBeenCalledWith(PRINTER_GUIDE_URL, '_blank', 'noopener,noreferrer');
    } finally { open.mockRestore(); }
  });

  it.each(['fine', 'coarse'])('sizes Having trouble? for a %s pointer', async (pointer) => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: pointer === 'fine' && (query === '(pointer: fine)' || query === '(hover: hover)'),
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    }));
    const link = within(await openPrinting()).getByTestId('printing-having-trouble');
    if (pointer === 'fine') {
      expect(classes(link)).toContain('h-auto');
      expect(classes(link)).not.toContain('h-11');
    } else {
      expect(classes(link)).toContain('h-11');
    }
  });

  it('shows Having trouble? on Android', async () => {
    const original = Platform.OS;
    Platform.OS = 'android';
    try {
      setWindowWidth(390, 844);
      params.section = 'printing';
      await mount();
      expect(screen.getByTestId('printing-having-trouble').textContent).toBe('Having trouble?');
    } finally { Platform.OS = original; }
  });

  it('Test print prints a test page through the built-in printer and says how it went', async () => {
    saveCachedSettings(localStorage, baseUrl, {
      storeName: 'Corner shop', currency: 'GBP', location: { id: 'loc', name: 'Main', countryCode: 'GB', addressLine: '2 Low Road' },
    });
    vi.mocked(printTestPage).mockResolvedValueOnce(undefined);
    await openPrinting();
    await act(async () => { fireEvent.click(screen.getByTestId('settings-printer-system-test-print')); });
    expect(printTestPage).toHaveBeenCalledOnce();
    const [profile, page] = vi.mocked(printTestPage).mock.calls[0]!;
    expect(profile).toEqual(BUILT_IN_PRINTER);
    expect(page).toContain('Corner shop');
    expect(page).toContain('Test print');
    expect((await screen.findByTestId('settings-test-print-toast')).textContent).toBe('Sent to Print dialog');

    vi.mocked(printTestPage).mockRejectedValueOnce(new Error('jammed'));
    await act(async () => { fireEvent.click(screen.getByTestId('settings-printer-system-test-print')); });
    await waitFor(() => expect(screen.getByTestId('settings-printer-system-print-status-title').textContent).toBe("Couldn't print. Try again."));

    let settle!: () => void;
    vi.mocked(printTestPage).mockReturnValueOnce(new Promise<void>((resolve) => { settle = resolve; }));
    await act(async () => { fireEvent.click(screen.getByTestId('settings-printer-system-test-print')); });
    expect(screen.getByTestId('settings-printer-system-test-print').getAttribute('aria-disabled')).toBe('true');
    expect(within(screen.getByTestId('settings-printer-system')).getByText('Print dialog · built-in')).toBeTruthy();
    expect(within(screen.getByRole('button', { name: 'Test print Print dialog' })).getByTestId('settings-printer-system-test-print-loading')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByTestId('settings-printer-system-test-print')); });
    expect(printTestPage).toHaveBeenCalledTimes(3);
    await act(async () => { settle(); });
    expect(screen.queryByTestId('settings-printer-system-test-print-loading')).toBeNull();
    expect(screen.getByTestId('settings-printer-system-test-print').getAttribute('aria-disabled')).not.toBe('true');
    expect(screen.getByTestId('settings-test-print-toast').textContent).toBe('Sent to Print dialog');
  });

  it('on a phone shows the Printers group and its Test print', async () => {
    setWindowWidth(390, 844);
    params.section = 'printing';
    await mount();
    expect(within(screen.getByTestId('settings-printers')).getByTestId('settings-printer-system-test-print')).toBeTruthy();
    const row = within(screen.getByTestId('settings-printer-system'));
    const line = row.getByTestId('settings-printer-system-icon').parentElement!;
    const button = row.getByTestId('settings-printer-system-test-print');
    expect(within(line).getByText('Print dialog · built-in')).toBeTruthy();
    expect(line.contains(button)).toBe(false);
    expect(follows(line, button)).toBe(true);
    vi.mocked(printTestPage).mockResolvedValueOnce(undefined);
    await act(async () => { fireEvent.click(button); });
    expect(printTestPage).toHaveBeenCalledWith(BUILT_IN_PRINTER, expect.stringContaining('Test print'));
  });

  it('on a native till gives the built-in printer its Test print', async () => {
    const original = Platform.OS;
    Platform.OS = 'ios';
    try {
      setWindowWidth(390, 844);
      params.section = 'printing';
      await mount();
      expect(screen.queryByTestId('settings-printer-system-status')).toBeNull();
      expect(screen.getByTestId('settings-printer-system-test-print').textContent).toBe('Test print');
    } finally { Platform.OS = original; }
  });
});

describe('Settings › Printing › Printers, network printers', () => {
  addRxPlugin(RxDBDevModePlugin);
  let db: RxDatabase;
  let printers: PrinterProfileCollection;
  beforeEach(async () => {
    db = await createRxDatabase({ name: `settings${randomToken(8)}`, multiInstance: false, storage: wrappedValidateAjvStorage({ storage: getRxStorageMemory() }) });
    printers = await addPrinterProfileCollection(db);
    await printers.insert(BUILT_IN_PRINTER);
    vi.mocked(useOutboxOrders).mockReturnValue({ database: db } as unknown as RxCollection<PosOrder>);
  });
  afterEach(async () => { vi.mocked(useOutboxOrders).mockReturnValue(null); await db.close(); });

  const counter: PrinterProfile = {
    id: 'counter', name: 'Counter', connectionType: 'network', vendor: 'epson', address: '10.0.0.5', port: 9100, language: 'esc-pos',
    columns: 42, autoCut: true, autoOpenDrawer: true, drawerConnector: 'pin2', isDefault: true,
  };
  async function openPrinting() {
    setWindowWidth(1280, 800);
    await mount(<><SettingsScreen /><PortalHost /></>);
    fireEvent.click(screen.getByTestId('settings-nav-printing'));
    return screen.getByTestId('settings-printers');
  }
  /** Printer Language, Paper width and Drawer connector are dropdowns (TallyUI 6.53.0); their choices open over the form. */
  const choose = (field: 'language' | 'paper' | 'drawer-connector', value: string) => {
    fireEvent.click(screen.getByTestId(`printer-form-${field}`));
    fireEvent.click(screen.getByTestId(`printer-form-${field}-${value}`));
  };
  const saved = async () => (await printers.find().exec()).map((doc) => doc.toJSON() as PrinterProfile).filter((doc) => !doc.isBuiltIn);

  it('shows first-printer guidance and a primary Add printer below the built-in print dialog', async () => {
    const group = within(await openPrinting());
    const empty = await group.findByTestId('settings-printers-empty');
    const row = group.getByTestId('settings-printer-system');
    const add = group.getByTestId('settings-add-printer');
    expect(follows(row, empty)).toBe(true);
    expect(follows(empty, add)).toBe(true);
    expect(within(empty).getByText('No printers configured')).toBeTruthy();
    expect(within(empty).getByText('Add a printer to send receipts straight to your hardware. You can always use the print dialog without one.')).toBeTruthy();
    expect(classes(add)).toContain('bg-primary');
    expect(classes(add)).toContain('h-9');
    expect(add.nextElementSibling).toBe(group.getByTestId('printing-having-trouble'));
  });

  it('never flashes first-printer guidance while a till with a network printer is still reading its list', async () => {
    await printers.insert(counter);
    const seen: boolean[] = [];
    const watch = new MutationObserver(() => { seen.push(!!screen.queryByTestId('settings-printers-empty')); });
    watch.observe(document.body, { childList: true, subtree: true });
    try {
      const group = within(await openPrinting());
      expect(group.queryByTestId('settings-printers-empty')).toBeNull();
      expect(await group.findByTestId('settings-printer-counter')).toBeTruthy();
    } finally { watch.disconnect(); }
    expect(seen.length).toBeGreaterThan(0);
    expect(seen).not.toContain(true);
  });

  it('keeps the Printers heading and help link while waiting to show the saved default and Add printer', async () => {
    await printers.insert(counter);
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const query = printers.storageInstance.query.bind(printers.storageInstance);
    const read = vi.spyOn(printers.storageInstance, 'query').mockImplementation(async (request) => {
      await pending;
      return query(request);
    });
    try {
      const group = within(await openPrinting());
      await waitFor(() => expect(read).toHaveBeenCalled());
      expect(group.getByText('Printers')).toBeTruthy();
      expect(group.getByText('Devices receipts can be sent to.')).toBeTruthy();
      expect(group.getByTestId('printing-having-trouble')).toBeTruthy();
      expect(group.queryAllByTestId(/^settings-printer-/)).toHaveLength(0);
      expect(group.queryByText('Default')).toBeNull();
      expect(group.queryByTestId('settings-printers-empty')).toBeNull();
      expect(group.queryByTestId('settings-add-printer')).toBeNull();
    } finally { release(); read.mockRestore(); }
    const row = within(await screen.findByTestId('settings-printer-counter'));
    expect(row.getByTestId('settings-printer-counter-default').textContent).toBe('Default');
    expect(screen.getByTestId('settings-add-printer')).toBeTruthy();
  });

  it('opens the receipt printer guide in a new tab from the empty state', async () => {
    const empty = await within(await openPrinting()).findByTestId('settings-printers-empty');
    const link = within(empty).getByRole('link', { name: 'Open the printer guide' });
    expect(link).toBe(within(empty).getByTestId('settings-printers-guide'));
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    try {
      fireEvent.click(link);
      expect(open).toHaveBeenCalledExactlyOnceWith(PRINTER_GUIDE_URL, '_blank', 'noopener,noreferrer');
    } finally { open.mockRestore(); }
  });

  it.each([true, false])('shows network printer details with autoOpenDrawer=%s', async (autoOpenDrawer) => {
    const { port, ...base } = { ...counter, autoOpenDrawer, isDefault: false };
    await printers.bulkInsert([
      { ...base, port: 8008 },
      { ...base, id: 'star', vendor: 'star', port },
      { ...base, id: 'generic', vendor: 'generic', port },
      { ...base, id: 'no-port' },
    ]);
    const group = within(await openPrinting());
    const hint = autoOpenDrawer ? ' · Opens cash drawer' : '';
    expect(within(await group.findByTestId('settings-printer-counter')).getByText(`10.0.0.5:8008 · Epson${hint}`)).toBeTruthy();
    expect(within(group.getByTestId('settings-printer-star')).getByText(`10.0.0.5:9100 · Star${hint}`)).toBeTruthy();
    expect(within(group.getByTestId('settings-printer-generic')).getByText(`10.0.0.5:9100${hint}`)).toBeTruthy();
    expect(within(group.getByTestId('settings-printer-no-port')).getByText(`10.0.0.5 · Epson${hint}`)).toBeTruthy();
  });

  it('on a phone keeps Default beside the address and puts the printer actions below them', async () => {
    await printers.insert(counter);
    setWindowWidth(390, 844);
    params.section = 'printing';
    await mount();
    const row = within(await screen.findByTestId('settings-printer-counter'));
    const line = row.getByTestId('settings-printer-counter-icon').parentElement!;
    expect(within(line).getByText('10.0.0.5:9100 · Epson · Opens cash drawer')).toBeTruthy();
    expect(within(line).getByTestId('settings-printer-counter-default')).toBeTruthy();
    expect(within(line).queryByTestId('settings-printer-counter-test-print')).toBeNull();
    const actions = line.nextElementSibling!;
    expect(classes(actions)).toEqual(expect.arrayContaining(['flex-row', 'justify-end', 'gap-3']));
    for (const id of ['test-print', 'edit', 'menu']) {
      const button = row.getByTestId(`settings-printer-counter-${id}`);
      expect(actions.contains(button)).toBe(true);
      expect(follows(line, button)).toBe(true);
    }
  });

  it('places the second printer’s rule after the first printer’s failure notice', async () => {
    await printers.insert(counter);
    const group = within(await openPrinting());
    const row = await group.findByTestId('settings-printer-counter');
    expect(group.queryByTestId('settings-printer-system-rule')).toBeNull();
    const rule = group.getByTestId('settings-printer-counter-rule');
    expect(classes(rule)).toEqual(expect.arrayContaining(['mx-4', 'border-t', 'border-border']));
    vi.mocked(printTestPage).mockRejectedValueOnce(new Error('jammed'));
    await act(async () => { fireEvent.click(group.getByTestId('settings-printer-system-test-print')); });
    expect(follows(await group.findByTestId('settings-printer-system-print-status-title'), rule)).toBe(true);
    expect(rule.nextElementSibling).toBe(row);
  });

  it('shows the default badge on the default network printer, beside its printer details', async () => {
    await printers.insert(counter);
    const group = within(await openPrinting());
    const row = within(await group.findByTestId('settings-printer-counter'));
    expect(row.getByTestId('settings-printer-counter-default')).toBeTruthy();
    expect(group.queryByTestId('settings-printer-system-default')).toBeNull();
    expect(row.getByText('10.0.0.5:9100 · Epson · Opens cash drawer')).toBeTruthy();
    expect(row.getByTestId('settings-printer-counter-icon')).toBeTruthy();
    const line = within(row.getByTestId('settings-printer-counter-icon').parentElement!);
    expect(line.getByText('10.0.0.5:9100 · Epson · Opens cash drawer')).toBeTruthy();
    for (const id of ['test-print', 'edit', 'menu']) {
      expect(line.getByTestId(`settings-printer-counter-${id}`)).toBeTruthy();
    }
  });

  it('keeps the default badge on the built-in printer when the network printer is not default', async () => {
    await printers.insert({ ...counter, isDefault: false });
    const group = within(await openPrinting());
    const row = within(await group.findByTestId('settings-printer-counter'));
    expect(group.getAllByTestId(/-default$/)).toEqual([group.getByTestId('settings-printer-system-default')]);
    expect(row.queryByTestId('settings-printer-counter-default')).toBeNull();
  });

  it('Set Default saves both printers and moves the default badge', async () => {
    const kitchen = { ...counter, id: 'kitchen', name: 'Kitchen', isDefault: false };
    await printers.bulkInsert([counter, kitchen]);
    const group = within(await openPrinting());
    expect(await group.findByTestId('settings-printer-counter-default')).toBeTruthy();
    expect(group.queryByTestId('settings-printer-kitchen-default')).toBeNull();
    const counterMenu = group.getByRole('button', { name: 'More actions for Counter' });
    fireEvent.click(counterMenu);
    const counterActions = within(screen.getByRole('menu'));
    expect(counterActions.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Copy setup report', 'Delete']);
    expect(counterActions.getByRole('separator').nextElementSibling).toBe(screen.getByTestId('settings-printer-counter-delete'));
    expect(screen.getByTestId('settings-printer-counter-delete')).toBeTruthy();
    expect(screen.queryByTestId('settings-printer-counter-set-default')).toBeNull();
    fireEvent.click(counterMenu);
    fireEvent.click(group.getByRole('button', { name: 'More actions for Kitchen' }));
    const kitchenActions = within(screen.getByRole('menu'));
    expect(kitchenActions.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Copy setup report', 'Set Default', 'Delete']);
    expect(kitchenActions.getByRole('separator').nextElementSibling).toBe(screen.getByTestId('settings-printer-kitchen-delete'));
    const setDefault = screen.getByTestId('settings-printer-kitchen-set-default');
    expect(setDefault.textContent).toBe('Set Default');
    fireEvent.click(setDefault);
    expect(await group.findByTestId('settings-printer-kitchen-default')).toBeTruthy();
    expect(group.queryByTestId('settings-printer-counter-default')).toBeNull();
    expect(await saved()).toEqual(expect.arrayContaining([{ ...counter, isDefault: false }, { ...kitchen, isDefault: true }]));
  });

  it('each receipt template chooses its own printer, kept per store for the paid screen', async () => {
    await printers.insert(counter);
    await openPrinting();
    const thermal = 'settings-receipt-template-thermal-80mm-printer';
    fireEvent.click(screen.getByTestId(thermal));
    await screen.findByTestId(`${thermal}-option-counter`);
    expect(screen.getAllByTestId(/^settings-receipt-template-thermal-80mm-printer-option-/).map((item) => item.textContent))
      .toEqual(['Auto — Counter', 'Print dialog', 'Counter']);
    fireEvent.click(screen.getByTestId(`${thermal}-option-counter`));
    expect(screen.getByTestId(thermal).textContent).toBe('Counter');
    expect(loadReceiptPrinter(localStorage, baseUrl, 'thermal-80mm')).toBe('counter');
    expect(loadReceiptPrinter(localStorage, baseUrl, 'thermal-58mm')).toBeNull();
    expect(loadReceiptPrinter(localStorage, baseUrl, 'standard')).toBeNull();
    expect(loadReceiptPrinter(localStorage, 'https://other.test', 'thermal-80mm')).toBeNull();
    fireEvent.click(screen.getByTestId('settings-receipt-template-standard-printer'));
    expect(screen.getAllByTestId(/^settings-receipt-template-standard-printer-option-/).map((item) => item.textContent))
      .toEqual(['Auto — Print dialog', 'Print dialog']);
  });

  it('choosing Counter for the 58mm template leaves the 80mm template on Auto', async () => {
    await printers.insert(counter);
    await openPrinting();
    const thermal = 'settings-receipt-template-thermal-58mm-printer';
    fireEvent.click(screen.getByTestId(thermal));
    fireEvent.click(await screen.findByTestId(`${thermal}-option-counter`));
    expect(loadReceiptPrinter(localStorage, baseUrl, 'thermal-58mm')).toBe('counter');
    expect(loadReceiptPrinter(localStorage, baseUrl, 'thermal-80mm')).toBeNull();
  });

  it.each([1280, 390])("at %i px a template's printer shows Saved at that template only, after its buttons, and the current one writes nothing", async (width) => {
    await printers.insert(counter);
    setWindowWidth(width, 844);
    params.section = 'printing';
    await mount(<><SettingsScreen /><PortalHost /></>);
    const thermal = 'settings-receipt-template-thermal-80mm-printer';
    await waitFor(() => expect(screen.getByTestId(thermal).textContent).toBe('Auto — Counter'));
    const write = vi.spyOn(localStorage, 'setItem');
    await pick(thermal, 'auto');
    expect(write).not.toHaveBeenCalled();
    expect(marks()).toEqual([]);
    await pick(thermal, 'counter');
    expect(marks()).toEqual([['saved-receipt-printer-thermal-80mm', 'status', 'Saved']]);
    // Last in the row, so a full row wraps the mark and no button.
    const mark = screen.getByTestId('saved-receipt-printer-thermal-80mm');
    expect(mark.previousElementSibling).toBe(screen.getByTestId('settings-receipt-template-thermal-80mm-preview'));
    expect(mark.parentElement!.contains(screen.getByTestId(thermal))).toBe(true);
    expect(loadReceiptPrinter(localStorage, baseUrl, 'thermal-80mm')).toBe('counter');
  });

  it("a refused printer shows Not saved and the template keeps the stored one", async () => {
    await printers.insert(counter);
    await openPrinting();
    const thermal = 'settings-receipt-template-thermal-80mm-printer';
    await waitFor(() => expect(screen.getByTestId(thermal).textContent).toBe('Auto — Counter'));
    refuseWrites();
    expect(await pick(thermal, 'counter')).toEqual([]);
    expect(marks()).toEqual([['failed-receipt-printer-thermal-80mm', 'alert', 'Not saved']]);
    expect(screen.getByTestId(thermal).textContent).toBe('Auto — Counter');
    expect(loadReceiptPrinter(localStorage, baseUrl, 'thermal-80mm')).toBeNull();
  });

  it('Auto over a stored printer that is no longer listed removes it and shows Saved', async () => {
    saveReceiptPrinter(localStorage, baseUrl, 'thermal-80mm', 'gone');
    await openPrinting();
    const thermal = 'settings-receipt-template-thermal-80mm-printer';
    expect(screen.getByTestId(thermal).textContent).toBe('Auto — Print dialog');
    await pick(thermal, 'auto');
    expect(marks()).toEqual([['saved-receipt-printer-thermal-80mm', 'status', 'Saved']]);
    expect(loadReceiptPrinter(localStorage, baseUrl, 'thermal-80mm')).toBeNull();
  });

  it('Auto names the printer that fits as printers are added, made default, edited and deleted', async () => {
    await openPrinting();
    const shows = (paper: string, label: string) => waitFor(() =>
      expect(screen.getByTestId(`settings-receipt-template-thermal-${paper}-printer`).textContent).toBe(label));
    await shows('80mm', 'Auto — Print dialog');
    await act(async () => { await printers.bulkInsert([{ ...counter, isDefault: false }, { ...counter, id: 'kitchen', name: 'Kitchen', isDefault: false }]); });
    await shows('80mm', 'Auto — Counter');
    fireEvent.click(await screen.findByRole('button', { name: 'More actions for Kitchen' }));
    fireEvent.click(screen.getByTestId('settings-printer-kitchen-set-default'));
    await shows('80mm', 'Auto — Kitchen');
    await act(async () => { await (await printers.findOne('kitchen').exec())!.incrementalPatch({ columns: 32 }); });
    await shows('80mm', 'Auto — Counter');
    await shows('58mm', 'Auto — Kitchen');
    await act(async () => { await (await printers.findOne('counter').exec())!.remove(); });
    await shows('80mm', 'Auto — Print dialog');
  });

  it('keeps Print dialog over a printer that fits when the page reopens, until Auto removes it', async () => {
    await printers.insert(counter);
    const thermal = 'settings-receipt-template-thermal-80mm-printer';
    await openPrinting();
    await waitFor(() => expect(screen.getByTestId(thermal).textContent).toBe('Auto — Counter'));
    fireEvent.click(screen.getByTestId(thermal));
    fireEvent.click(screen.getByTestId(`${thermal}-option-system`));
    expect(loadReceiptPrinter(localStorage, baseUrl, 'thermal-80mm')).toBe(SYSTEM_PRINTER_ID);
    cleanup();
    await openPrinting();
    await screen.findByTestId('settings-printer-counter');
    expect(screen.getByTestId(thermal).textContent).toBe('Print dialog');
    fireEvent.click(screen.getByTestId(thermal));
    fireEvent.click(screen.getByTestId(`${thermal}-option-auto`));
    expect(screen.getByTestId(thermal).textContent).toBe('Auto — Counter');
    expect(loadReceiptPrinter(localStorage, baseUrl, 'thermal-80mm')).toBeNull();
  });

  it('shows a printer the paid screen saved, and Auto once that printer is deleted', async () => {
    await printers.insert(counter);
    saveReceiptPrinter(localStorage, baseUrl, 'thermal-58mm', 'counter');
    await openPrinting();
    const thermal = 'settings-receipt-template-thermal-58mm-printer';
    await waitFor(() => expect(screen.getByTestId(thermal).textContent).toBe('Counter'));
    expect(screen.getByTestId('settings-receipt-template-thermal-80mm-printer').textContent).toBe('Auto — Counter');
    await act(async () => { await (await printers.findOne('counter').exec())!.remove(); });
    await waitFor(() => expect(screen.getByTestId(thermal).textContent).toBe('Auto — Print dialog'));
  });

  it('Add printer explains browser support before Name on the web', async () => {
    const group = await openPrinting();
    fireEvent.click(await within(group).findByRole('button', { name: 'Add printer' }));
    const dialog = within(await screen.findByTestId('printer-dialog'));
    const notice = dialog.getByTestId('printer-form-web-notice');
    expect(notice.textContent).toBe('Web browsers can print directly to Epson and Star Micronics printers over the network.');
    expect(follows(notice, dialog.getByTestId('printer-form-name'))).toBe(true);
  });

  it('Add printer offers all three makes on iOS, without the browser notice and web address', async () => {
    const original = Platform.OS;
    Platform.OS = 'ios';
    try {
      const group = await openPrinting();
      fireEvent.click(await within(group).findByRole('button', { name: 'Add printer' }));
      const dialog = within(await screen.findByTestId('printer-dialog'));
      expect(dialog.queryByTestId('printer-form-web-notice')).toBeNull();
      expect(makes()).toEqual(['Epson', 'Star', 'Generic *']);
      expect(defaultSwitch()).toBe('true');
      expect(dialog.queryByTestId('printer-form-discover')).toBeNull();
      fireEvent.click(dialog.getByTestId('printer-form-vendor-epson'));
      fireEvent.change(dialog.getByTestId('printer-form-address'), { target: { value: '10.0.0.5' } });
      expect(dialog.queryByTestId('printer-form-endpoint')).toBeNull();
    } finally { Platform.OS = original; }
  });

  async function openAddForm() {
    fireEvent.click(await screen.findByRole('button', { name: 'Add printer' }));
    return within(await screen.findByTestId('printer-dialog'));
  }
  const press = async (id: string) => { await act(async () => { fireEvent.click(screen.getByTestId(id)); }); };
  const searchSignal = () => vi.mocked(findPrinters).mock.lastCall![0].signal;

  it('Find Printers searches once pressed, and choosing a result fills the form without saving', async () => {
    await openPrinting();
    const dialog = await openAddForm();
    expect(findPrinters).not.toHaveBeenCalled();
    vi.mocked(findPrinters).mockResolvedValueOnce({ printers: [{ name: 'Star printer (192.168.1.60)', address: '192.168.1.60', vendor: 'star', port: 80 }] });
    await press('printer-form-discover');
    expect(findPrinters).toHaveBeenCalledExactlyOnceWith(
      { secure: false, fetch: globalThis.fetch, permission: localNetworkPermission, signal: expect.any(AbortSignal), onProgress: expect.any(Function) });
    fireEvent.click(await dialog.findByTestId('printer-form-found-0'));
    const value = (id: string) => (dialog.getByTestId(`printer-form-${id}`) as HTMLInputElement).value;
    expect([value('name'), value('address'), value('port')]).toEqual(['Star printer (192.168.1.60)', '192.168.1.60', '80']);
    expect(dialog.getByTestId('printer-form-endpoint').textContent).toContain('http://192.168.1.60:80/StarWebPRNT/SendMessage');
    expect(await saved()).toEqual([]);
  });

  it('Find Printers says when nothing was found and why it could not look, until a new search', async () => {
    await openPrinting();
    const dialog = await openAddForm();
    const notice = () => dialog.queryByTestId('printer-form-discover-notice');
    for (const [reason, text] of [
      ['denied', "This browser can't reach your network. Allow local network access for this site in the browser's settings, then search again."],
      ['unsupported', "This browser can't search the network from a secure page. Use Chrome or Edge, or enter the printer's IP address."],
    ] as const) {
      vi.mocked(findPrinters).mockResolvedValueOnce({ printers: [], reason });
      await press('printer-form-discover');
      expect(notice()?.textContent).toBe(text);
      expect(follows(dialog.getByTestId('printer-form'), notice()!)).toBe(true);
    }
    let settle!: (search: PrinterSearch) => void;
    vi.mocked(findPrinters).mockReturnValueOnce(new Promise((resolve) => { settle = resolve; }));
    await press('printer-form-discover');
    expect(notice()).toBeNull();
    expect(dialog.getByTestId('printer-form-discover').getAttribute('aria-busy')).toBe('true');
    await act(async () => { settle({ printers: [] }); });
    expect(dialog.getByTestId('printer-form-found-empty').textContent)
      .toBe('No network printers found. Make sure the printer is on the same network, or enter its IP address manually.');
    // A form opened after one that was denied starts without the reason.
    vi.mocked(findPrinters).mockResolvedValueOnce({ printers: [], reason: 'denied' });
    await press('printer-form-discover');
    expect(notice()).toBeTruthy();
    await press('printer-dialog-close');
    expect((await openAddForm()).queryByTestId('printer-form-discover-notice')).toBeNull();
  });

  it('closing the form or saving it aborts a running search, and its reason never shows later', async () => {
    let settle!: (search: PrinterSearch) => void;
    const pending = () => new Promise<PrinterSearch>((resolve) => { settle = resolve; });
    vi.mocked(findPrinters).mockImplementationOnce(pending).mockImplementationOnce(pending);
    await openPrinting();
    await openAddForm();
    await press('printer-form-discover');
    expect(searchSignal().aborted).toBe(false);
    await press('printer-dialog-close');
    expect(searchSignal().aborted).toBe(true);
    const dialog = await openAddForm();
    await act(async () => { settle({ printers: [], reason: 'denied' }); });
    expect(dialog.queryByTestId('printer-form-discover-notice')).toBeNull();

    fireEvent.change(dialog.getByTestId('printer-form-name'), { target: { value: 'Counter' } });
    fireEvent.change(dialog.getByTestId('printer-form-address'), { target: { value: '10.0.0.5' } });
    choose('language', 'star-prnt');
    await press('printer-form-discover');
    await press('printer-form-save');
    expect(await dialog.findByTestId('printer-form-error')).toBeTruthy();
    expect(searchSignal().aborted).toBe(false);
    choose('language', 'esc-pos');
    await press('printer-form-save');
    expect(await dialog.findByTestId('printer-saved')).toBeTruthy();
    expect(searchSignal().aborted).toBe(true);
  });

  it('a running search shows its count, and Stop keeps what it found without a notice, also after a new search', async () => {
    const star = { name: 'Star printer (192.168.1.60)', address: '192.168.1.60', vendor: 'star', port: 80 } as const;
    const settles: ((search: PrinterSearch) => void)[] = [];
    vi.mocked(findPrinters).mockImplementation(() => new Promise((resolve) => { settles.push(resolve); }));
    await openPrinting();
    const dialog = await openAddForm();
    await press('printer-form-discover');
    act(() => vi.mocked(findPrinters).mock.lastCall![0].onProgress!({ tested: 12, total: 66, addresses: ['192.168.0.1'] }));
    expect(dialog.getByText(/12.*66/)).toBeTruthy();
    await press('printer-form-discover-stop');
    expect(searchSignal().aborted).toBe(true);
    await act(async () => { settles[0]!({ printers: [star], reason: 'denied' }); });
    expect(dialog.getByTestId('printer-form-found-0').textContent).toContain('192.168.1.60');
    expect(dialog.queryByTestId('printer-form-discover-notice')).toBeNull();
    await press('printer-form-discover');
    await press('printer-form-discover-stop');
    await press('printer-form-discover');
    await act(async () => { settles[1]!({ printers: [], reason: 'denied' }); });
    expect(dialog.queryByTestId('printer-form-discover-notice')).toBeNull();
    vi.mocked(findPrinters).mockReset();
  });

  const makes = () => screen.getAllByTestId(/^printer-form-vendor-/).map((make) => `${make.textContent}${make.getAttribute('aria-pressed') === 'true' ? ' *' : ''}`);
  const defaultSwitch = () => screen.getByTestId('printer-form-default').getAttribute('aria-checked');

  it('a new printer on the web starts on Epson with Star beside it, and a saved Generic one keeps its make', async () => {
    await openPrinting();
    await openAddForm();
    expect(makes()).toEqual(['Epson *', 'Star']);
    cleanup();
    await editSaved(generic);
    expect(makes()).toEqual(['Epson', 'Star', 'Generic *']);
  });

  it('a second printer does not start as the default, and saving it leaves the first one the default', async () => {
    await printers.insert(counter);
    await openPrinting();
    const dialog = await openAddForm();
    expect(defaultSwitch()).toBe('false');
    fireEvent.change(dialog.getByTestId('printer-form-name'), { target: { value: 'Kitchen' } });
    fireEvent.change(dialog.getByTestId('printer-form-address'), { target: { value: '10.0.0.6' } });
    await press('printer-form-save');
    expect((await dialog.findByTestId('printer-saved')).textContent).not.toContain('It is your default printer.');
    expect((await saved()).map(({ name, isDefault }) => [name, isDefault])).toEqual(expect.arrayContaining([['Counter', true], ['Kitchen', false]]));
  });

  it('Add printer saves an Epson printer with Auto-open cash drawer on, and lists it', async () => {
    const group = await openPrinting();
    const add = await within(group).findByRole('button', { name: 'Add printer' });
    expect(screen.queryByTestId('settings-printers-note')).toBeNull();
    fireEvent.click(add);
    const dialog = within(await screen.findByTestId('printer-dialog'));
    expect(dialog.getByText('Add printer')).toBeTruthy();
    expect(classes(screen.getByTestId('printer-dialog'))).toContain('max-w-[800px]');
    expect(classes(screen.getByTestId('printer-dialog'))).not.toContain('max-w-xl');
    fireEvent.change(dialog.getByTestId('printer-form-name'), { target: { value: 'Counter' } });
    fireEvent.click(dialog.getByTestId('printer-form-vendor-epson'));
    expect(dialog.getByText('IP Address')).toBeTruthy();
    expect(dialog.getByText('Paper width')).toBeTruthy();
    expect(dialog.getByText('Receipt language')).toBeTruthy();
    expect(dialog.getByText('Printer Language')).toBeTruthy();
    expect(dialog.getByText('Test Print')).toBeTruthy();
    expect(dialog.getByRole('switch', { name: 'Auto-cut paper' })).toBeTruthy();
    expect(dialog.getByRole('switch', { name: 'Set as default' })).toBeTruthy();
    fireEvent.change(dialog.getByTestId('printer-form-address'), { target: { value: '10.0.0.5' } });
    fireEvent.click(dialog.getByRole('switch', { name: 'Auto-open cash drawer' }));
    expect(dialog.getByTestId('printer-form-drawer-connector').textContent).toBe('Pin 2 / Drawer 1');
    await act(async () => { fireEvent.click(dialog.getByTestId('printer-form-save')); });
    const confirmation = within(await dialog.findByTestId('printer-saved'));
    expect(confirmation.getByText('Counter is set up')).toBeTruthy();
    expect(confirmation.getByText('It is your default printer.')).toBeTruthy();
    expect(confirmation.getByText('Name, address and cash drawer are under the printer’s row in Settings.')).toBeTruthy();
    expect(dialog.queryByTestId('printer-form')).toBeNull();
    const done = confirmation.getByTestId('printer-saved-done');
    expect(document.activeElement).toBe(done);
    fireEvent.click(done);
    await waitFor(() => expect(screen.queryByTestId('printer-dialog')).toBeNull());
    const [profile] = await saved();
    expect(profile).toMatchObject({ name: 'Counter', connectionType: 'network', vendor: 'epson', address: '10.0.0.5', port: 9100,
      language: 'esc-pos', autoOpenDrawer: true, drawerConnector: 'pin2', isDefault: true });
    const row = within(await screen.findByTestId(`settings-printer-${profile!.id}`));
    expect(screen.queryByTestId('settings-printers-empty')).toBeNull();
    expect(classes(screen.getByTestId('settings-add-printer'))).not.toContain('bg-primary');
    expect(row.getByText('10.0.0.5:9100 · Epson · Opens cash drawer')).toBeTruthy();
    expect(row.getByRole('button', { name: 'More actions for Counter' })).toBeTruthy();
    expect(screen.getByTestId('settings-printers-note').textContent)
      .toBe('Pick the printer for each receipt on the paid screen. A network printer with Auto-open cash drawer on opens the cash drawer.');
  });

  it('Add printer saves a Star printer in Star Line Mode with Auto-open cash drawer on', async () => {
    const group = await openPrinting();
    fireEvent.click(await within(group).findByRole('button', { name: 'Add printer' }));
    const dialog = within(await screen.findByTestId('printer-dialog'));
    fireEvent.change(dialog.getByTestId('printer-form-name'), { target: { value: 'Counter' } });
    fireEvent.click(dialog.getByTestId('printer-form-vendor-star'));
    choose('language', 'star-line');
    fireEvent.change(dialog.getByTestId('printer-form-address'), { target: { value: '10.0.0.5' } });
    fireEvent.click(dialog.getByRole('switch', { name: 'Auto-open cash drawer' }));
    await act(async () => { fireEvent.click(dialog.getByTestId('printer-form-save')); });
    fireEvent.click(await dialog.findByTestId('printer-saved-done'));
    await waitFor(() => expect(screen.queryByTestId('printer-dialog')).toBeNull());
    const [profile] = await saved();
    expect(profile).toMatchObject({ vendor: 'star', language: 'star-line', autoOpenDrawer: true });
  });

  it('adding a default printer confirms it is the default and clears the test print message', async () => {
    const dialog = await addPrinterForm();
    expect(defaultSwitch()).toBe('true');
    vi.mocked(printDiagnosticPage).mockResolvedValueOnce(undefined);
    await act(async () => { fireEvent.click(dialog.getByTestId('printer-form-test')); });
    expect(await dialog.findByTestId('printer-form-test-status')).toBeTruthy();
    await act(async () => { fireEvent.click(dialog.getByTestId('printer-form-save')); });
    expect(await dialog.findByText('It is your default printer.')).toBeTruthy();
    expect(dialog.queryByTestId('printer-form-test-status')).toBeNull();
    fireEvent.click(dialog.getByTestId('printer-saved-done'));
    await waitFor(() => expect(screen.queryByTestId('printer-dialog')).toBeNull());
    expect((await saved())[0]?.isDefault).toBe(true);
  });

  it('closing the sheet while an add is saving keeps it closed when the printer is saved', async () => {
    const dialog = await addPrinterForm();
    fireEvent.click(dialog.getByTestId('printer-form-save'));
    expect(dialog.getByTestId('printer-form-save').getAttribute('aria-busy')).toBe('true');
    fireEvent.click(dialog.getByTestId('printer-dialog-close'));
    expect(screen.queryByTestId('printer-dialog')).toBeNull();
    expect(await within(screen.getByTestId('settings-printers')).findByText('Counter')).toBeTruthy();
    expect(screen.queryByTestId('printer-dialog')).toBeNull();
  });

  it('shows a refusal in the form and saves nothing', async () => {
    const group = await openPrinting();
    fireEvent.click(await within(group).findByRole('button', { name: 'Add printer' }));
    const dialog = within(await screen.findByTestId('printer-dialog'));
    fireEvent.change(dialog.getByTestId('printer-form-name'), { target: { value: 'Back' } });
    fireEvent.change(dialog.getByTestId('printer-form-address'), { target: { value: '10.0.0.9' } });
    choose('language', 'star-prnt');
    await act(async () => { fireEvent.click(dialog.getByTestId('printer-form-save')); });
    expect((await dialog.findByTestId('printer-form-error')).textContent).toBe(PRINTER_REFUSALS.language);
    expect(screen.getByTestId('printer-dialog')).toBeTruthy();
    expect(await saved()).toEqual([]);
  });

  it('the built-in row has no menu', async () => {
    await printers.insert(counter);
    const group = within(await openPrinting());
    const row = within(await group.findByTestId('settings-printer-counter'));
    expect(row.getByRole('button', { name: 'More actions for Counter' })).toBeTruthy();
    expect(within(group.getByTestId('settings-printer-system')).queryByRole('button', { name: /^More actions/ })).toBeNull();
  });

  async function editSaved(printer: PrinterProfile) {
    await printers.insert(printer);
    await openPrinting();
    fireEvent.click(await screen.findByRole('button', { name: `Edit ${printer.name}` }));
    return within(await screen.findByTestId('printer-dialog'));
  }
  const editCounter = () => editSaved(counter);
  const generic: PrinterProfile = { ...counter, id: 'generic', name: 'Back', vendor: 'generic', isDefault: false };

  it("the sheet's X keeps the edit already made and a name typed just before it", async () => {
    const sheet = await editCounter();
    choose('drawer-connector', 'pin5');
    await waitFor(async () => expect(await saved()).toEqual([{ ...counter, drawerConnector: 'pin5' }]));
    expect(screen.getByTestId('printer-dialog')).toBeTruthy();
    fireEvent.change(sheet.getByTestId('printer-form-name'), { target: { value: 'Front' } });
    fireEvent.click(sheet.getByRole('button', { name: 'Close panel' }));
    expect(screen.queryByTestId('printer-dialog')).toBeNull();
    await waitFor(async () => expect(await saved()).toEqual([{ ...counter, name: 'Front', drawerConnector: 'pin5' }]));
  });

  it('a refused edit says why in the open sheet and leaves the stored printer', async () => {
    const kitchen = { ...counter, id: 'kitchen', name: 'Kitchen', isDefault: false };
    await printers.insert(kitchen);
    const sheet = await editCounter();
    fireEvent.change(sheet.getByTestId('printer-form-name'), { target: { value: 'Kitchen' } });
    await act(async () => { fireEvent.click(sheet.getByTestId('printer-form-close')); });
    expect((await sheet.findByTestId('printer-form-error')).textContent).toBe(PRINTER_REFUSALS.name);
    expect(screen.getByTestId('printer-dialog')).toBeTruthy();
    expect(await saved()).toEqual([counter, kitchen]);
  });

  it('the edit sheet has Close and no Save or Cancel; the add sheet has both and no Close', async () => {
    const buttons = () => within(screen.getByTestId('printer-form-footer')).getAllByRole('button').map((button) => button.textContent);
    const sheet = await editCounter();
    expect(buttons()).toEqual(['Open drawer', 'Test Print', 'Close']);
    fireEvent.click(sheet.getByTestId('printer-form-close'));
    await waitFor(() => expect(screen.queryByTestId('printer-dialog')).toBeNull());
    expect(await saved()).toEqual([counter]);
    fireEvent.click(screen.getByTestId('settings-add-printer'));
    await screen.findByTestId('printer-dialog');
    expect(buttons()).toEqual(['Cancel', 'Open drawer', 'Test Print', 'Save']);
  });

  it('Edit saves the printer whole, and Delete asks first', async () => {
    await printers.insert(counter);
    await openPrinting();
    const row = within(await screen.findByTestId('settings-printer-counter'));
    expect(row.getByText('10.0.0.5:9100 · Epson · Opens cash drawer')).toBeTruthy();
    const edit = row.getByRole('button', { name: 'Edit Counter' });
    expect(edit).toBe(row.getByTestId('settings-printer-counter-edit'));
    expect(edit.textContent).toBe('Edit');
    fireEvent.click(edit);
    const dialog = within(await screen.findByTestId('printer-dialog'));
    expect(dialog.getByText('Edit printer')).toBeTruthy();
    choose('drawer-connector', 'pin5');
    await waitFor(async () => expect(await saved()).toEqual([{ ...counter, drawerConnector: 'pin5' }]));
    await act(async () => { fireEvent.click(dialog.getByTestId('printer-form-close')); });
    await waitFor(() => expect(screen.queryByTestId('printer-dialog')).toBeNull());

    fireEvent.click(row.getByRole('button', { name: 'More actions for Counter' }));
    const deleteItem = screen.getByTestId('settings-printer-counter-delete');
    expect(deleteItem.textContent).toBe('Delete');
    fireEvent.click(deleteItem);
    const ask = within(await screen.findByTestId('printer-delete-dialog'));
    expect(ask.getByText('Delete Counter?')).toBeTruthy();
    expect(ask.getByTestId('printer-delete-description').textContent).toBe('Receipts routed to it print with Auto instead.');
    await act(async () => { fireEvent.click(ask.getByTestId('printer-delete-cancel')); });
    expect(await saved()).toHaveLength(1);
    fireEvent.click(row.getByRole('button', { name: 'More actions for Counter' }));
    fireEvent.click(screen.getByTestId('settings-printer-counter-delete'));
    const confirm = within(await screen.findByTestId('printer-delete-dialog')).getByTestId('printer-delete-confirm');
    await act(async () => { fireEvent.click(confirm); });
    await waitFor(() => expect(screen.queryByTestId('settings-printer-counter')).toBeNull());
    expect(await saved()).toEqual([]);
    expect(screen.getByTestId('settings-printer-system')).toBeTruthy();
  });

  it('copies the saved network printer setup from its menu and clears the feedback on Test print', async () => {
    await printers.insert(counter);
    await openPrinting();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    fireEvent.click(await screen.findByTestId('settings-printer-counter-menu'));
    const copy = screen.getByTestId('settings-printer-counter-copy-report');
    expect(copy.textContent).toBe('Copy setup report');
    await act(async () => { fireEvent.click(copy); });
    expect(writeText).toHaveBeenCalledTimes(1);
    const report = JSON.parse(writeText.mock.calls[0]![0]);
    expect(report.printer.name).toBe(counter.name);
    expect(report.lastTest).toBeNull();
    expect(screen.getByTestId('settings-printer-counter-report-status').textContent).toBe('Setup report copied.');
    expect(screen.getByTestId('settings-printer-counter-report-status').getAttribute('aria-live')).toBe('polite');
    vi.mocked(printTestReceipt).mockResolvedValueOnce(undefined);
    await act(async () => { fireEvent.click(screen.getByTestId('settings-printer-counter-test-print')); });
    expect(screen.queryByTestId('settings-printer-counter-report-status')).toBeNull();
  });

  it('shows a report copy failure on the printer row when the clipboard rejects', async () => {
    await printers.insert(counter);
    await openPrinting();
    const writeText = vi.fn().mockRejectedValueOnce(new Error('denied'));
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    fireEvent.click(await screen.findByTestId('settings-printer-counter-menu'));
    await act(async () => { fireEvent.click(screen.getByTestId('settings-printer-counter-copy-report')); });
    expect(screen.getByTestId('settings-printer-counter-report-status').textContent).toBe("Couldn't copy the report.");
  });

  it('copies the failed network Test print message in the report', async () => {
    await printers.insert(counter);
    await openPrinting();
    vi.mocked(printTestReceipt).mockRejectedValueOnce(new Error('unreachable'));
    const testPrint = await screen.findByTestId('settings-printer-counter-test-print');
    await act(async () => { fireEvent.click(testPrint); });
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    fireEvent.click(screen.getByTestId('settings-printer-counter-menu'));
    await act(async () => { fireEvent.click(screen.getByTestId('settings-printer-counter-copy-report')); });
    expect(JSON.parse(writeText.mock.calls[0]![0]).lastTest).toEqual({ status: 'failed', message: NETWORK_PRINT_FAILED });
  });

  it("an open cover says so on the printer's row and in its setup report", async () => {
    await printers.insert(counter);
    await openPrinting();
    vi.mocked(printTestReceipt).mockRejectedValueOnce(new PrintError('failed', 'Epson print failed (code: EPTR_COVER_OPEN)'));
    const testPrint = await screen.findByTestId('settings-printer-counter-test-print');
    await act(async () => { fireEvent.click(testPrint); });
    const text = 'Check the paper and close the cover, then try again.';
    expect(screen.getByTestId('settings-printer-counter-print-status-title').textContent).toBe(text);
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    fireEvent.click(screen.getByTestId('settings-printer-counter-menu'));
    await act(async () => { fireEvent.click(screen.getByTestId('settings-printer-counter-copy-report')); });
    expect(JSON.parse(writeText.mock.calls[0]![0]).lastTest).toEqual({ status: 'failed', message: text });
  });

  it('each printer keeps its own Test print failure, and a good second try clears only its own', async () => {
    await printers.bulkInsert([counter, { ...counter, id: 'kitchen', name: 'Kitchen', isDefault: false }]);
    await openPrinting();
    const title = (id: string) => screen.queryByTestId(`settings-printer-${id}-print-status-title`)?.textContent;
    const testPrint = async (id: string) => {
      const button = await screen.findByTestId(`settings-printer-${id}-test-print`);
      await act(async () => { fireEvent.click(button); });
    };
    const cover = 'Check the paper and close the cover, then try again.';
    const refused = 'The printer refused the connection. Check its network settings, then try again.';
    vi.mocked(printTestReceipt).mockRejectedValueOnce(new Error('EPTR_COVER_OPEN')).mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await testPrint('counter');
    await testPrint('kitchen');
    expect([title('counter'), title('kitchen')]).toEqual([cover, refused]);
    // The built-in print dialog keeps its own sentence, whatever the error says.
    vi.mocked(printTestPage).mockRejectedValueOnce(new Error('EPTR_COVER_OPEN'));
    await testPrint('system');
    expect([title('system'), title('counter'), title('kitchen')]).toEqual(["Couldn't print. Try again.", cover, refused]);
    let finish!: () => void;
    vi.mocked(printTestReceipt).mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; }));
    await testPrint('counter');
    expect([title('counter'), title('kitchen')]).toEqual([undefined, refused]);
    await act(async () => { finish(); });
    expect([title('counter'), title('kitchen')]).toEqual([undefined, refused]);
  });

  it.each(['success', 'failure'])('shows a loader only on the tested printer until %s', async (outcome) => {
    await printers.bulkInsert([counter, { ...counter, id: 'kitchen', name: 'Kitchen', isDefault: false }]);
    const group = within(await openPrinting());
    let settle!: () => void;
    vi.mocked(printTestReceipt).mockReturnValueOnce(new Promise<void>((resolve, reject) => {
      settle = outcome === 'success' ? resolve : () => reject(new Error('unreachable'));
    }));
    const button = await group.findByRole('button', { name: 'Test print Kitchen' });
    expect(group.getByRole('button', { name: 'Test print Counter' })).toBeTruthy();
    await act(async () => { fireEvent.click(button); });
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(group.getByRole('button', { name: 'Test print Kitchen' }).textContent).toBe('Test print');
    const loader = within(button).getByTestId('settings-printer-kitchen-test-print-loading');
    expect(group.getAllByTestId(/-test-print-loading$/)).toEqual([loader]);
    await act(async () => { settle(); });
    expect(group.queryByTestId(/-test-print-loading$/)).toBeNull();
  });

  it('replaces Sent with Printed for an acknowledging Epson, restarts the three seconds and keeps the sent report', async () => {
    await printers.bulkInsert([
      { ...counter, port: 8043 },
      { ...counter, id: 'kitchen', name: 'Kitchen', vendor: 'generic', port: 8043, isDefault: false },
    ]);
    await openPrinting();
    const kitchen = await screen.findByTestId('settings-printer-kitchen-test-print');
    vi.mocked(printTestReceipt).mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await act(async () => { fireEvent.click(kitchen); });
      expect(screen.getByTestId('settings-test-print-toast').textContent).toBe('Sent to Kitchen');
      act(() => { vi.advanceTimersByTime(1_000); });
      await act(async () => { fireEvent.click(screen.getByTestId('settings-printer-counter-test-print')); });
      expect(screen.queryByTestId('settings-printer-counter-print-status')).toBeNull();
      expect(screen.getByTestId('settings-test-print-toast').textContent).toBe('Printed on Counter');
      act(() => { vi.advanceTimersByTime(2_999); });
      expect(screen.getByTestId('settings-test-print-toast').textContent).toBe('Printed on Counter');
      act(() => { vi.advanceTimersByTime(1); });
      expect(screen.queryByTestId('settings-test-print-toast')).toBeNull();
    } finally { vi.useRealTimers(); }

    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    fireEvent.click(screen.getByTestId('settings-printer-counter-menu'));
    await act(async () => { fireEvent.click(screen.getByTestId('settings-printer-counter-copy-report')); });
    expect(JSON.parse(writeText.mock.calls[0]![0]).lastTest).toEqual({ status: 'sent', message: 'Sent to Counter' });
  });

  it('Test print sends the sample receipt to the network printer and says how it went', async () => {
    await printers.insert(counter);
    await openPrinting();
    vi.mocked(printTestReceipt).mockResolvedValueOnce(undefined);
    const testPrint = await screen.findByTestId('settings-printer-counter-test-print');
    await act(async () => { fireEvent.click(testPrint); });
    expect(printTestReceipt).toHaveBeenCalledExactlyOnceWith(counter, { name: 'Your store', currency: 'USD' });
    expect((await screen.findByTestId('settings-test-print-toast')).textContent).toBe('Sent to Counter');
    expect(screen.queryByTestId('settings-printer-counter-print-status')).toBeNull();
    expect(screen.queryByTestId('settings-printer-counter-print-status-help')).toBeNull();
    vi.mocked(printTestReceipt).mockRejectedValueOnce(new Error('unreachable'));
    fireEvent.click(screen.getByTestId('settings-printer-counter-test-print'));
    expect(screen.queryByTestId('settings-test-print-toast')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('settings-printer-counter-print-status-title').textContent)
      .toBe("Couldn't print. Check the printer's address and that it is on."));
    expect(screen.queryByTestId('settings-test-print-toast')).toBeNull();
    const notice = screen.getByTestId('settings-printer-counter-print-status');
    expect(notice.getAttribute('role')).toBe('alert');
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    try {
      fireEvent.click(within(notice).getByTestId('settings-printer-counter-print-status-help'));
      expect(open).toHaveBeenCalledExactlyOnceWith(PRINTER_GUIDE_URL, '_blank', 'noopener,noreferrer');
    } finally { open.mockRestore(); }
  });

  async function addPrinterForm() {
    const group = await openPrinting();
    fireEvent.click(await within(group).findByRole('button', { name: 'Add printer' }));
    const dialog = within(await screen.findByTestId('printer-dialog'));
    fireEvent.change(dialog.getByTestId('printer-form-name'), { target: { value: 'Counter' } });
    fireEvent.click(dialog.getByTestId('printer-form-vendor-epson'));
    fireEvent.change(dialog.getByTestId('printer-form-address'), { target: { value: '10.0.0.5' } });
    return dialog;
  }

  it('shows the address the browser prints to for an Epson printer, added or edited, and none for a generic one', async () => {
    const dialog = await addPrinterForm();
    expect(dialog.getByTestId('printer-form-endpoint').textContent).toContain('http://10.0.0.5:8008/cgi-bin/epos/service.cgi');
    expect(dialog.getByTestId('printer-form-endpoint-explanation').textContent)
      .toBe('Using Epson ePOS over HTTP. Chrome or Edge may ask for permission to access your local network.');
    cleanup();
    expect((await editCounter()).getByTestId('printer-form-endpoint')).toBeTruthy();
    cleanup();
    expect((await editSaved(generic)).queryByTestId('printer-form-endpoint')).toBeNull();
  });

  it("the form's Test Print sends the draft and says how it went, saving nothing", async () => {
    const dialog = await addPrinterForm();
    vi.mocked(printDiagnosticPage).mockResolvedValueOnce(undefined);
    await act(async () => { fireEvent.click(dialog.getByTestId('printer-form-test')); });
    expect(printDiagnosticPage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: 'draft', name: 'Counter', vendor: 'epson', address: '10.0.0.5', columns: 42 }), expect.any(String));
    expect(printTestReceipt).not.toHaveBeenCalled();
    expect((await dialog.findByTestId('printer-form-test-status')).textContent).toBe('Sent to Counter');
    expect(dialog.getByTestId('printer-form-test-page').textContent).toBe('Test page 1 · 42 characters per line');
    expect(dialog.queryByTestId('printer-form-test-status-help')).toBeNull();
    vi.mocked(printDiagnosticPage).mockRejectedValueOnce(new Error('unreachable'));
    await act(async () => { fireEvent.click(dialog.getByTestId('printer-form-test')); });
    await waitFor(() => expect(dialog.getByTestId('printer-form-test-status-title').textContent)
      .toBe("Couldn't print. Check the printer's address and that it is on."));
    expect(dialog.queryByTestId('printer-form-test-page')).toBeNull();
    const notice = dialog.getByTestId('printer-form-test-status');
    expect(notice.getAttribute('role')).toBe('alert');
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    try {
      fireEvent.click(within(notice).getByTestId('printer-form-test-status-help'));
      expect(open).toHaveBeenCalledExactlyOnceWith(PRINTER_GUIDE_URL, '_blank', 'noopener,noreferrer');
    } finally { open.mockRestore(); }
    expect(screen.getByTestId('printer-dialog')).toBeTruthy();
    expect(await saved()).toEqual([]);
  });

  it('shows cover advice and help for a failed Test Print but keeps the drawer failure message', async () => {
    const dialog = await addPrinterForm();
    const error = new PrintError('failed', 'Epson print failed (code: EPTR_COVER_OPEN)');
    vi.mocked(printDiagnosticPage).mockRejectedValueOnce(error);
    await act(async () => { fireEvent.click(dialog.getByTestId('printer-form-test')); });
    expect(dialog.getByTestId('printer-form-test-status-title').textContent).toBe('Check the paper and close the cover, then try again.');
    expect(within(dialog.getByTestId('printer-form-test-status')).getByTestId('printer-form-test-status-help').textContent).toBe('Having trouble?');

    vi.mocked(openDrawerOn).mockRejectedValueOnce(error);
    await act(async () => { fireEvent.click(dialog.getByTestId('printer-form-drawer-kick')); });
    expect(dialog.getByTestId('printer-form-test-status-title').textContent).toBe("Couldn't open the drawer. Check the printer's address and that it is on.");
  });

  /** A failed Test Print in the open form, and the clipboard its report goes to. */
  async function failFormTest(dialog: Awaited<ReturnType<typeof addPrinterForm>>) {
    vi.mocked(printDiagnosticPage).mockRejectedValueOnce(new PrintError('failed', 'Epson print failed (code: EPTR_COVER_OPEN)'));
    await act(async () => { fireEvent.click(dialog.getByTestId('printer-form-test')); });
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    return writeText;
  }
  const copyFormReport = () => act(async () => { fireEvent.click(screen.getByTestId('printer-form-copy-report')); });
  const formReportStatus = () => screen.queryByTestId('printer-form-report-status')?.textContent;

  it.each([
    ['Add', () => addPrinterForm(), 'epson'],
    ['Edit', () => editSaved({ ...counter, name: 'Till', vendor: 'star', address: '10.0.0.9' }), 'star'],
  ])('%s printer copies a report of the values whose test page failed, without the address', async (_, open, vendor) => {
    const dialog = await open();
    const type = (field: string, value: string) => fireEvent.change(dialog.getByTestId(`printer-form-${field}`), { target: { value } });
    type('name', 'Tested');
    type('port', '9105');
    const writeText = await failFormTest(dialog);
    type('name', 'Later');
    type('port', '9200');
    const notice = within(dialog.getByTestId('printer-form-test-status'));
    expect(notice.getAllByRole('button').map((button) => button.textContent)).toEqual(['Having trouble?', 'Copy setup report']);
    await copyFormReport();
    const copied = writeText.mock.calls[0]![0] as string;
    expect(copied).not.toContain('10.0.0.');
    const report = JSON.parse(copied);
    expect(report.printer).toMatchObject({ name: 'Tested', vendor, port: 9105, hasAddress: true });
    expect(report.lastTest).toEqual({ status: 'failed', message: 'Check the paper and close the cover, then try again.' });
    expect(formReportStatus()).toBe('Setup report copied.');
    expect(dialog.getByTestId('printer-form-report-status').getAttribute('aria-live')).toBe('polite');
  });

  it('offers no report while printing, after success, a failed drawer opening or refused values', async () => {
    const dialog = await addPrinterForm();
    const none = () => expect(dialog.queryByTestId('printer-form-copy-report')).toBeNull();
    const press = (id: string) => act(async () => { fireEvent.click(dialog.getByTestId(id)); });
    await failFormTest(dialog);
    let settle!: () => void;
    vi.mocked(printDiagnosticPage).mockReturnValueOnce(new Promise<void>((resolve) => { settle = resolve; }));
    await press('printer-form-test');
    none();
    await act(async () => { settle(); });
    expect(dialog.getByTestId('printer-form-test-status').textContent).toBe('Sent to Counter');
    none();
    vi.mocked(openDrawerOn).mockRejectedValueOnce(new PrintError('failed', 'unreachable'));
    await press('printer-form-drawer-kick');
    expect(dialog.getByTestId('printer-form-test-status-help')).toBeTruthy();
    none();
    vi.mocked(printDiagnosticPage).mockRejectedValueOnce(new PrintError('unsupported', 'no sink'));
    await press('printer-form-test');
    expect(dialog.getByTestId('printer-form-test-status-title').textContent).toBe(PRINTER_REFUSALS.vendor);
    none();
    await failFormTest(dialog);
    expect(dialog.getByTestId('printer-form-copy-report')).toBeTruthy();
    choose('language', 'star-prnt');
    await press('printer-form-test');
    expect(dialog.getByTestId('printer-form-test-status-title').textContent).toBe(PRINTER_REFUSALS.language);
    none();
  });

  it("the report's answer goes with a new test, a drawer action and the sheet, also when it comes late", async () => {
    const dialog = await addPrinterForm();
    (await failFormTest(dialog)).mockRejectedValueOnce(new Error('denied'));
    await copyFormReport();
    expect(formReportStatus()).toBe("Couldn't copy the report.");
    let writeText = await failFormTest(dialog);
    expect(formReportStatus()).toBeUndefined();
    await copyFormReport();
    expect(formReportStatus()).toBe('Setup report copied.');
    vi.mocked(openDrawerOn).mockRejectedValueOnce(new PrintError('failed', 'unreachable'));
    await act(async () => { fireEvent.click(dialog.getByTestId('printer-form-drawer-kick')); });
    expect(formReportStatus()).toBeUndefined();

    writeText = await failFormTest(dialog);
    await copyFormReport();
    let answer!: () => void;
    writeText.mockReturnValueOnce(new Promise<void>((resolve) => { answer = resolve; }));
    await copyFormReport();
    fireEvent.click(dialog.getByTestId('printer-dialog-close'));
    await waitFor(() => expect(screen.queryByTestId('printer-dialog')).toBeNull());
    fireEvent.click(await screen.findByRole('button', { name: 'Add printer' }));
    const reopened = within(await screen.findByTestId('printer-dialog'));
    expect(formReportStatus()).toBeUndefined();
    fireEvent.change(reopened.getByTestId('printer-form-name'), { target: { value: 'Counter' } });
    fireEvent.change(reopened.getByTestId('printer-form-address'), { target: { value: '10.0.0.5' } });
    await failFormTest(reopened);
    await act(async () => { answer(); });
    expect(reopened.getByTestId('printer-form-copy-report')).toBeTruthy();
    expect(formReportStatus()).toBeUndefined();
  });

  it("drops the report's answer when it comes after a new test or drawer action in the same sheet", async () => {
    const dialog = await addPrinterForm();
    const press = (id: string) => act(async () => { fireEvent.click(dialog.getByTestId(id)); });
    /** A failed test whose report is asked for and not yet answered. */
    const askForReport = async () => {
      let answer!: () => void;
      (await failFormTest(dialog)).mockReturnValueOnce(new Promise<void>((resolve) => { answer = resolve; }));
      await copyFormReport();
      return () => act(async () => { answer(); });
    };
    for (const [send, button] of [[printDiagnosticPage, 'printer-form-test'], [openDrawerOn, 'printer-form-drawer-kick']] as const) {
      const answer = await askForReport();
      let settle!: () => void;
      vi.mocked(send).mockReturnValueOnce(new Promise<void>((resolve) => { settle = resolve; }));
      await press(button);
      await answer();
      expect(formReportStatus()).toBeUndefined();
      await act(async () => { settle(); });
      expect(formReportStatus()).toBeUndefined();
    }
    const answer = await askForReport();
    await failFormTest(dialog);
    await answer();
    expect(formReportStatus()).toBeUndefined();
    await copyFormReport();
    expect(formReportStatus()).toBe('Setup report copied.');
  });

  it('opens the draft printer drawer without printing or saving', async () => {
    const dialog = await addPrinterForm();
    vi.mocked(openDrawerOn).mockResolvedValueOnce(undefined);
    await act(async () => { fireEvent.click(dialog.getByTestId('printer-form-drawer-kick')); });
    expect(openDrawerOn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'draft', name: 'Counter', vendor: 'epson', address: '10.0.0.5' }));
    expect(dialog.getByTestId('printer-form-test-status').textContent).toBe('Cash drawer opened');
    expect(screen.getByTestId('settings-test-print-toast').textContent).toBe('Cash drawer opened');
    expect(printDiagnosticPage).not.toHaveBeenCalled();
    expect(printTestReceipt).not.toHaveBeenCalled();
    expect(await saved()).toEqual([]);
  });

  it('offers help when opening the drawer fails', async () => {
    const dialog = await addPrinterForm();
    vi.mocked(openDrawerOn).mockRejectedValueOnce(new PrintError('failed', 'unreachable'));
    await act(async () => { fireEvent.click(dialog.getByTestId('printer-form-drawer-kick')); });
    expect(dialog.getByTestId('printer-form-test-status-title').textContent).toBe("Couldn't open the drawer. Check the printer's address and that it is on.");
    expect(screen.queryByTestId('settings-test-print-toast')).toBeNull();
    expect(within(dialog.getByTestId('printer-form-test-status')).getByTestId('printer-form-test-status-help').textContent).toBe('Having trouble?');
  });

  it('refuses to open a Generic printer drawer', async () => {
    const dialog = await editSaved(generic);
    await act(async () => { fireEvent.click(dialog.getByTestId('printer-form-drawer-kick')); });
    expect(openDrawerOn).not.toHaveBeenCalled();
    expect(dialog.getByTestId('printer-form-test-status-title').textContent).toBe(PRINTER_REFUSALS.vendor);
  });

  it("kicks the pin picked in the unsaved form", async () => {
    const dialog = await addPrinterForm();
    if (!dialog.queryByTestId('printer-form-drawer-connector')) fireEvent.click(dialog.getByTestId('printer-form-open-drawer'));
    choose('drawer-connector', 'pin5');
    vi.mocked(openDrawerOn).mockResolvedValueOnce(undefined);
    await act(async () => { fireEvent.click(dialog.getByTestId('printer-form-drawer-kick')); });
    expect(openDrawerOn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'draft', drawerConnector: 'pin5' }));
  });

  it('Test Print and Open drawer are each busy until their own answer, and the answer shows under the buttons', async () => {
    const dialog = await addPrinterForm();
    let printed!: () => void;
    let opened!: () => void;
    vi.mocked(printDiagnosticPage).mockReturnValueOnce(new Promise<void>((resolve) => { printed = resolve; }));
    vi.mocked(openDrawerOn).mockReturnValueOnce(new Promise<void>((resolve) => { opened = resolve; }));
    const busy = () => ['printer-form-test', 'printer-form-drawer-kick'].map((id) => {
      const button = dialog.getByTestId(id);
      expect(button.getAttribute('aria-disabled') === 'true').toBe(button.getAttribute('aria-busy') === 'true');
      return button.getAttribute('aria-busy') === 'true';
    });
    expect(busy()).toEqual([false, false]);
    fireEvent.click(dialog.getByTestId('printer-form-test'));
    expect(busy()).toEqual([true, false]);
    fireEvent.click(dialog.getByTestId('printer-form-drawer-kick'));
    expect(busy()).toEqual([true, true]);
    await act(async () => { printed(); });
    expect(busy()).toEqual([false, true]);
    await act(async () => { opened(); });
    expect(busy()).toEqual([false, false]);
    const page = dialog.getByTestId('printer-form-page');
    expect(classes(page)).toEqual(expect.arrayContaining(['min-h-0', 'shrink', 'px-4']));
    expect(within(page).getByTestId('printer-form-body').contains(dialog.getByTestId('printer-form-name'))).toBe(true);
    expect(follows(dialog.getByTestId('printer-form-footer'), dialog.getByTestId('printer-form-test-status'))).toBe(true);
  });

  it('a second Test Print while the first is pending sends nothing, and the form says it is sending', async () => {
    const dialog = await addPrinterForm();
    let settle!: () => void;
    vi.mocked(printDiagnosticPage).mockReturnValueOnce(new Promise<void>((resolve) => { settle = resolve; })).mockResolvedValueOnce(undefined);
    const button = dialog.getByTestId('printer-form-test');
    fireEvent.click(button);
    await act(async () => { fireEvent.click(button); });
    expect(printDiagnosticPage).toHaveBeenCalledTimes(1);
    expect(dialog.getByTestId('printer-form-test-status').textContent).toBe('Sending to Counter…');
    expect(dialog.queryByTestId('printer-form-test-page')).toBeNull();
    choose('paper', '32');
    await act(async () => { settle(); });
    expect(dialog.getByTestId('printer-form-test-status').textContent).toBe('Sent to Counter');
    expect(dialog.getByTestId('printer-form-test-page').textContent).toBe('Test page 1 · 42 characters per line');
    await act(async () => { fireEvent.click(button); });
    expect(printDiagnosticPage).toHaveBeenCalledTimes(2);
    expect(dialog.getByTestId('printer-form-test-page').textContent).toBe('Test page 2 · 32 characters per line');
    vi.mocked(openDrawerOn).mockResolvedValueOnce(undefined);
    await act(async () => { fireEvent.click(dialog.getByTestId('printer-form-drawer-kick')); });
    expect(dialog.queryByTestId('printer-form-test-page')).toBeNull();
  });

  it('a second Open drawer while the first is pending kicks once', async () => {
    const dialog = await addPrinterForm();
    let settle!: () => void;
    vi.mocked(openDrawerOn).mockReturnValueOnce(new Promise<void>((resolve) => { settle = resolve; })).mockResolvedValueOnce(undefined);
    const button = dialog.getByTestId('printer-form-drawer-kick');
    fireEvent.click(button);
    await act(async () => { fireEvent.click(button); });
    expect(openDrawerOn).toHaveBeenCalledTimes(1);
    expect(dialog.getByTestId('printer-form-test-status').textContent).toBe('Opening the drawer…');
    await act(async () => { settle(); });
    expect(dialog.getByTestId('printer-form-test-status').textContent).toBe('Cash drawer opened');
    await act(async () => { fireEvent.click(button); });
    expect(openDrawerOn).toHaveBeenCalledTimes(2);
  });

  it('a drawer answer arriving after the form closes shows no toast', async () => {
    const dialog = await addPrinterForm();
    let settle!: () => void;
    vi.mocked(openDrawerOn).mockReturnValueOnce(new Promise<void>((resolve) => { settle = resolve; }));
    fireEvent.click(dialog.getByTestId('printer-form-drawer-kick'));
    expect(openDrawerOn).toHaveBeenCalledTimes(1);
    fireEvent.click(dialog.getByTestId('printer-dialog-close'));
    await waitFor(() => expect(screen.queryByTestId('printer-dialog')).toBeNull());
    await act(async () => { settle(); });
    expect(screen.queryByTestId('settings-test-print-toast')).toBeNull();
  });

  it('a drawer answer arriving after a Test Print shows no toast', async () => {
    const dialog = await addPrinterForm();
    let settle!: () => void;
    vi.mocked(openDrawerOn).mockReturnValueOnce(new Promise<void>((resolve) => { settle = resolve; }));
    fireEvent.click(dialog.getByTestId('printer-form-drawer-kick'));
    vi.mocked(printDiagnosticPage).mockResolvedValueOnce(undefined);
    await act(async () => { fireEvent.click(dialog.getByTestId('printer-form-test')); });
    await act(async () => { settle(); });
    expect(screen.queryByTestId('settings-test-print-toast')).toBeNull();
    expect(dialog.getByTestId('printer-form-test-status').textContent).toContain('Sent to Counter');
  });

  it('Test Print in the form clears the drawer toast and shows no toast on success', async () => {
    const dialog = await addPrinterForm();
    vi.mocked(openDrawerOn).mockResolvedValueOnce(undefined);
    await act(async () => { fireEvent.click(dialog.getByTestId('printer-form-drawer-kick')); });
    expect(screen.getByTestId('settings-test-print-toast').textContent).toBe('Cash drawer opened');
    vi.mocked(printDiagnosticPage).mockResolvedValueOnce(undefined);
    await act(async () => { fireEvent.click(dialog.getByTestId('printer-form-test')); });
    expect(dialog.getByTestId('printer-form-test-status').textContent).toBe('Sent to Counter');
    expect(screen.queryByTestId('settings-test-print-toast')).toBeNull();
  });

  it('a send still pending from a closed form does not hold the reopened form', async () => {
    const dialog = await addPrinterForm();
    let settle!: () => void;
    vi.mocked(printDiagnosticPage).mockResolvedValueOnce(undefined)
      .mockReturnValueOnce(new Promise<void>((resolve) => { settle = resolve; })).mockResolvedValueOnce(undefined);
    await act(async () => { fireEvent.click(dialog.getByTestId('printer-form-test')); });
    expect(dialog.getByTestId('printer-form-test-page')).toBeTruthy();
    fireEvent.click(dialog.getByTestId('printer-form-test'));
    expect(dialog.queryByTestId('printer-form-test-page')).toBeNull();
    fireEvent.click(dialog.getByTestId('printer-dialog-close'));
    await waitFor(() => expect(screen.queryByTestId('printer-dialog')).toBeNull());
    fireEvent.click(await screen.findByRole('button', { name: 'Add printer' }));
    const reopened = within(await screen.findByTestId('printer-dialog'));
    expect(reopened.getByTestId('printer-form-test').getAttribute('aria-busy')).not.toBe('true');
    expect(reopened.getByTestId('printer-form-test').getAttribute('aria-disabled')).not.toBe('true');
    fireEvent.change(reopened.getByTestId('printer-form-name'), { target: { value: 'Counter' } });
    fireEvent.click(reopened.getByTestId('printer-form-vendor-epson'));
    fireEvent.change(reopened.getByTestId('printer-form-address'), { target: { value: '10.0.0.5' } });
    await act(async () => { fireEvent.click(reopened.getByTestId('printer-form-test')); });
    expect(printDiagnosticPage).toHaveBeenCalledTimes(3);
    expect(reopened.getByTestId('printer-form-test-page').textContent).toBe('Test page 1 · 42 characters per line');
    await act(async () => { settle(); });
    vi.mocked(printDiagnosticPage).mockResolvedValueOnce(undefined);
    await act(async () => { fireEvent.click(reopened.getByTestId('printer-form-test')); });
    expect(reopened.getByTestId('printer-form-test-page').textContent).toBe('Test page 2 · 42 characters per line');
  });

  it("a slower earlier Test Print never overwrites a later Open drawer's status", async () => {
    const dialog = await addPrinterForm();
    let fail!: (error: unknown) => void;
    vi.mocked(printDiagnosticPage).mockReturnValueOnce(new Promise<void>((_, reject) => { fail = reject; }));
    vi.mocked(openDrawerOn).mockResolvedValueOnce(undefined);
    await act(async () => { fireEvent.click(dialog.getByTestId('printer-form-test')); });
    await act(async () => { fireEvent.click(dialog.getByTestId('printer-form-drawer-kick')); });
    expect(dialog.getByTestId('printer-form-test-status').textContent).toBe('Cash drawer opened');
    await act(async () => { fail(new PrintError('failed', 'unreachable')); });
    expect(dialog.getByTestId('printer-form-test-status').textContent).toBe('Cash drawer opened');
  });

  it('offers only the connection a till can save: Network', async () => {
    const dialog = await addPrinterForm();
    expect(dialog.queryAllByTestId(/^printer-form-connection-/)).toEqual([]);
    expect(dialog.getByTestId('printer-form-address')).toBeTruthy();
  });

  // The #597 review: a draft no browser can print to says why, not "is it on?"; any other failure keeps that text.
  it.each([
    ['a Generic vendor', () => editSaved(generic), PRINTER_REFUSALS.vendor],
    ['an Epson using StarPRNT', async () => { const dialog = await addPrinterForm(); choose('language', 'star-prnt'); return dialog; }, PRINTER_REFUSALS.language],
  ])("the form's Test Print to %s says what to choose without sending the draft", async (_, open, text) => {
    const dialog = await open();
    await act(async () => { fireEvent.click(dialog.getByTestId('printer-form-test')); });
    await waitFor(() => expect(dialog.getByTestId('printer-form-test-status-title').textContent).toBe(text));
    expect(printDiagnosticPage).not.toHaveBeenCalled();
    expect(printTestReceipt).not.toHaveBeenCalled();
  });

  it("the form's Test Print to an unreachable Epson ESC/POS printer reports a network failure", async () => {
    const dialog = await addPrinterForm();
    vi.mocked(printDiagnosticPage).mockRejectedValueOnce(new PrintError('failed', 'unreachable'));
    await act(async () => { fireEvent.click(dialog.getByTestId('printer-form-test')); });
    await waitFor(() => expect(dialog.getByTestId('printer-form-test-status-title').textContent)
      .toBe("Couldn't print. Check the printer's address and that it is on."));
  });

  it("an earlier opening's pending form Test Print never shows its outcome in a later opening", async () => {
    let settle!: () => void;
    vi.mocked(printDiagnosticPage).mockReturnValueOnce(new Promise<void>((resolve) => { settle = resolve; }));
    let dialog = await addPrinterForm();
    await act(async () => { fireEvent.click(dialog.getByTestId('printer-form-test')); });
    fireEvent.click(dialog.getByTestId('printer-form-cancel'));
    await waitFor(() => expect(screen.queryByTestId('printer-dialog')).toBeNull());
    fireEvent.click(await screen.findByRole('button', { name: 'Add printer' }));
    dialog = within(await screen.findByTestId('printer-dialog'));
    await act(async () => { settle(); });
    expect(dialog.queryByTestId('printer-form-test-status')).toBeNull();
  });

  it('on an Android till offers no Add printer, Edit or Delete', async () => {
    await printers.insert(counter);
    const original = Platform.OS;
    Platform.OS = 'android';
    try {
      setWindowWidth(390, 844);
      params.section = 'printing';
      await mount();
      expect((await screen.findByTestId('settings-printer-counter-status')).textContent).toBe('Not available on Android yet');
      expect(screen.queryByTestId('settings-printers-empty')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Add printer' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'More actions for Counter' })).toBeNull();
    } finally { Platform.OS = original; }
  });
});
