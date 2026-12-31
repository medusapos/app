// @vitest-environment jsdom
// @ts-expect-error no @types/react-dom in this Expo/React Native app
import { createPortal } from 'react-dom';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { PortalHost } from '@tallyui/primitives';
import { router } from 'expo-router';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useNetworkOnline } from '../lib/use-network-online';
import { ConnectorUnauthorizedError, CustomerServiceError, type Customer, type CustomerPage, type SyncContext } from '@tallyui/core';
import { defaultStorage, type Session } from '../lib/session';
import { BILLING_LOAD_FAILED } from '../lib/customer-billing';
import { saveCachedSettings } from '../lib/store-settings';
import CustomersScreen, { CUSTOMERS_PAGE_SIZE, LOAD_ERROR_TEXT, LOADING_CUSTOMERS_TEXT, NETWORK_ERROR_TEXT, NO_CUSTOMERS_TEXT, NO_MATCH_TEXT, SEARCH_ERROR_TEXT, SEARCH_HINT, SEARCHING_TEXT } from '../components/customers-screen';
import { AppFrame, useFrameAccountPublisher } from '../components/app-frame';
import { CUSTOMER_GONE } from '../components/customer-address-dialog';
import { CUSTOMER_EMAIL_TAKEN, CUSTOMER_SAVE_FAILED, CUSTOMER_SAVE_UNANSWERED } from '../components/customer-editor';
import { CUSTOMER_SAVED_TOAST_MS } from '../components/customer-saved-toast';
import { setWindowWidth } from './window-width';

const { params, searchCustomers, searchCustomersPage, paging, getCustomer, reading, updateCustomer, createCustomer, sessionState } = vi.hoisted(() => ({
  params: {} as { customerId?: string },
  searchCustomersPage: vi.fn(), paging: { enabled: false }, getCustomer: vi.fn(), reading: { enabled: false },
  searchCustomers: vi.fn(), updateCustomer: vi.fn(), createCustomer: vi.fn(),
  sessionState: { session: null as Session | null, reportUnauthorized: vi.fn() },
}));
vi.mock('expo-router', () => ({
  Redirect: ({ href }: { href: string }) => <span>redirect:{href}</span>,
  router: { replace: vi.fn(), push: vi.fn(), dismissTo: vi.fn(), setParams: vi.fn() }, usePathname: () => '/customers',
  useLocalSearchParams: () => params,
  Stack: { Screen: ({ options }: { options: { title?: string; headerShown?: boolean; headerLeft?: () => ReactNode; headerRight?: () => ReactNode } }) =>
    <><div data-testid="header-left" data-header-shown={String(options.headerShown)} data-title={options.title}>
      {options.headerLeft?.()}</div>
      {/* The stack draws headerRight only when the header shows, outside the screen's main landmark. */}
      {createPortal(<div data-testid="header-right">{options.headerShown && options.headerRight?.()}</div>, document.body)}</> },
}));

function AccountPublisher({ open }: { open: () => void }) {
  useFrameAccountPublisher({ displayName: 'Dana Cole', initials: 'DC', open });
  return null;
}
vi.mock('../lib/pos-connector', () => ({
  createPosConnector: () => ({ id: 'medusa', searchCustomers, updateCustomer, createCustomer,
    ...(paging.enabled ? { searchCustomersPage } : {}), ...(reading.enabled ? { getCustomer } : {}) }),
  authHeaders: () => ({ Authorization: 'Bearer t' }),
}));
vi.mock('../lib/session-context', () => ({ useSession: () => sessionState }));
vi.mock('../lib/use-network-online', () => ({ useNetworkOnline: vi.fn(() => true) }));

const ada = { id: 'ada', name: 'Ada Lovelace', firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com', phone: '+44 1' };
const context = { connectorId: 'medusa', baseUrl: 'https://store.test', headers: { Authorization: 'Bearer t' }, fetch: expect.any(Function) };
beforeEach(() => {
  vi.mocked(useNetworkOnline).mockReturnValue(true);
  // The table, not the phone rows, unless a test narrows the window.
  setWindowWidth(1024, 768);
  vi.useFakeTimers();
  searchCustomers.mockReset().mockResolvedValue([]);
  updateCustomer.mockReset().mockImplementation(async (_context, _id, patch) => ({ ...ada, ...patch }));
  createCustomer.mockReset().mockResolvedValue({ id: 'nia', name: 'Nia', firstName: 'Nia', email: 'new@example.com' });
  sessionState.session = { baseUrl: 'https://store.test', email: 'admin@store.test', token: 't' };
  // The editor reads the addresses; a failed read would add an alert of its own.
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ customer: { addresses: [] } }) })));
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

const typeQuery = (value: string) => fireEvent.change(screen.getByTestId('customers-search'), { target: { value } });
const debounce = () => act(async () => { await vi.advanceTimersByTimeAsync(250); });
const changeField = (placeholder: string, value: string) => fireEvent.change(screen.getByPlaceholderText(placeholder), { target: { value } });
const saveCustomer = () => act(async () => { fireEvent.click(screen.getByTestId('customer-save')); });
async function editAda() {
  searchCustomers.mockResolvedValue([ada]);
  render(<><CustomersScreen /><PortalHost /></>);
  typeQuery('ada');
  await debounce();
  fireEvent.click(screen.getByTestId('customer-row-ada'));
}

type Fiber = { type: unknown; memoizedProps?: { className?: string }; return: Fiber | null; alternate: Fiber | null };
function classes(node: Element): string[] {
  const keys = Object.keys(node);
  const host = (node as unknown as Record<string, Fiber>)[keys.find((name) => name.startsWith('__reactFiber$'))!];
  const props = (node as unknown as Record<string, unknown>)[keys.find((name) => name.startsWith('__reactProps$'))!];
  let fiber = (host.alternate && host.alternate.memoizedProps === props ? host.alternate : host).return;
  while (fiber && typeof fiber.type !== 'string' && !fiber.memoizedProps?.className) fiber = fiber.return;
  return fiber && typeof fiber.type !== 'string' ? fiber.memoizedProps!.className!.split(/\s+/) : [];
}

describe('CustomersScreen', () => {
  it.each([360, 1024])('leaves the search box unfocused at width %i', (width) => {
    setWindowWidth(width, 740);
    render(<CustomersScreen />);
    expect(document.activeElement).not.toBe(screen.getByTestId('customers-search'));
  });

  it('shows the Offline mark before the search while offline', () => {
    vi.mocked(useNetworkOnline).mockReturnValue(false);
    render(<CustomersScreen />);
    const mark = screen.getByTestId('customers-offline');
    expect(mark.textContent).toBe('Offline');
    expect(mark.compareDocumentPosition(screen.getByTestId('customers-search')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('hides the Offline mark while online', () => {
    render(<CustomersScreen />);
    expect(screen.queryByTestId('customers-offline')).toBeNull();
  });

  it('shows Add new customer on hover and opens the editor on press', async () => {
    render(<><CustomersScreen /><PortalHost /></>);
    const button = screen.getByTestId('customers-add');
    fireEvent.pointerEnter(button, { pointerType: 'mouse' });
    await act(async () => { await vi.advanceTimersByTimeAsync(700); });
    expect(screen.getByRole('tooltip').textContent).toBe('Add new customer');
    fireEvent.click(button);
    expect(screen.getByTestId('customer-editor')).toBeTruthy();
  });

  it('opens Add Customer in the right sheet and starts fresh after Close', () => {
    render(<><CustomersScreen /><PortalHost /></>);
    fireEvent.click(screen.getByTestId('customers-add'));
    const sheetClasses = classes(screen.getByTestId('customer-editor'));
    expect(sheetClasses).toContain('right-0');
    expect(sheetClasses).toContain('max-w-[40rem]');
    expect(sheetClasses).not.toContain('max-h-[90%]');
    changeField('First name', 'Nia');
    fireEvent.click(screen.getByTestId('customer-editor-x'));
    fireEvent.click(screen.getByTestId('customer-discard-confirm'));
    expect(screen.queryByTestId('customer-editor')).toBeNull();
    fireEvent.click(screen.getByTestId('customers-add'));
    expect((screen.getByPlaceholderText('First name') as HTMLInputElement).value).toBe('');
  });

  it('opens Edit in the right sheet and closes without saving changes', async () => {
    await editAda();
    const editor = screen.getByTestId('customer-editor');
    expect(screen.queryByTestId('customer-cancel')).toBeNull();
    const sheetClasses = classes(editor);
    expect(sheetClasses).toContain('right-0');
    expect(sheetClasses).toContain('max-w-[40rem]');
    expect(sheetClasses).not.toContain('max-h-[90%]');
    expect(within(editor).getByRole('heading', { name: 'Edit Ada Lovelace' })).toBeTruthy();
    changeField('First name', 'Augusta');
    const scroll = screen.getByTestId('customer-form-scroll');
    expect(scroll.contains(screen.getByPlaceholderText('First name'))).toBe(true);
    expect(scroll.contains(screen.getByTestId('customer-save'))).toBe(false);
    expect(scroll.contains(screen.getByTestId('customer-close'))).toBe(false);
    fireEvent.click(screen.getByTestId('customer-close'));
    fireEvent.click(screen.getByTestId('customer-discard-confirm'));
    expect(screen.queryByTestId('customer-editor')).toBeNull();
    expect(updateCustomer).not.toHaveBeenCalled();
  });

  it('keeps the typed name on Keep editing and Escape, then reopens with the stored name after Discard', async () => {
    await editAda();
    changeField('First name', 'Augusta');
    const escape = () => fireEvent.keyDown(document.body, { key: 'Escape' });
    for (const dismiss of [() => fireEvent.click(screen.getByTestId('customer-editor-x')),
      () => fireEvent.click(screen.getByTestId('customer-close')), escape]) {
      dismiss();
      expect(screen.getByTestId('customer-discard').textContent).toBe("Discard changes?What you typed isn't saved.Keep editingDiscard");
      fireEvent.click(screen.getByTestId('customer-discard-cancel'));
      expect(screen.queryByTestId('customer-discard')).toBeNull();
      expect(screen.getByDisplayValue('Augusta')).toBeTruthy();
    }
    escape();
    expect(screen.getByTestId('customer-discard')).toBeTruthy();
    escape();
    expect(screen.queryByTestId('customer-discard')).toBeNull();
    expect(screen.getByDisplayValue('Augusta')).toBeTruthy();
    fireEvent.click(screen.getByTestId('customer-close'));
    fireEvent.click(screen.getByTestId('customer-discard-confirm'));
    expect(screen.queryByTestId('customer-editor')).toBeNull();
    fireEvent.click(screen.getByTestId('customer-row-ada'));
    expect(screen.getByDisplayValue('Ada')).toBeTruthy();
    expect(updateCustomer).not.toHaveBeenCalled();
  });

  it('closes immediately after the original name is restored', async () => {
    await editAda();
    changeField('First name', 'Augusta');
    changeField('First name', 'Ada');
    fireEvent.click(screen.getByTestId('customer-close'));
    expect(screen.queryByTestId('customer-discard')).toBeNull();
    expect(screen.queryByTestId('customer-editor')).toBeNull();
  });

  it('shows the opened customer record on JSON instead of the editor fields', async () => {
    await editAda();
    const editor = within(screen.getByTestId('customer-editor'));
    expect(editor.getByTestId('customer-editor-tab-view').textContent).toBe('View');
    const jsonTab = editor.getByTestId('customer-editor-tab-json');
    expect(jsonTab.textContent).toBe('JSON');
    fireEvent.click(jsonTab);
    expect(editor.getByTestId('customer-editor-json')).toBeTruthy();
    expect(editor.queryAllByRole('textbox')).toHaveLength(0);
    fireEvent.click(editor.getByTestId('customer-editor-json-mode'));
    expect(JSON.parse(editor.getByTestId('customer-editor-json-raw').textContent!).id).toBe(ada.id);
  });

  it('keeps unsaved typing when switching from JSON back to View', async () => {
    await editAda();
    changeField('First name', 'Augusta');
    changeField('Phone number', '+44 2');
    fireEvent.click(screen.getByTestId('customer-editor-tab-json'));
    expect(screen.queryByTestId('customer-discard')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save customer' })).toBeNull();
    fireEvent.click(screen.getByTestId('customer-editor-tab-view'));
    expect(screen.getByDisplayValue('+44 2')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Save customer' })).toBeTruthy();
    expect((screen.getByPlaceholderText('First name') as HTMLInputElement).value).toBe('Augusta');
  });

  it('reopens the same customer on View after closing on JSON', async () => {
    await editAda();
    fireEvent.click(screen.getByTestId('customer-editor-tab-json'));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('customer-editor')).toBeNull();
    fireEvent.click(screen.getByTestId('customer-row-ada'));
    expect(screen.getByTestId('customer-editor-tab-view').getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByTestId('customer-editor-json')).toBeNull();
  });

  it('opens Ada, saves only the changed phone and replaces the row', async () => {
    await editAda();
    expect(within(screen.getByTestId('customer-editor')).getByRole('heading', { name: 'Edit Ada Lovelace' })).toBeTruthy();
    for (const [placeholder, value] of [['First name', 'Ada'], ['Last name', 'Lovelace'],
      ['email@example.com', 'ada@example.com'], ['Phone number', '+44 1']]) {
      expect((screen.getByPlaceholderText(placeholder) as HTMLInputElement).value).toBe(value);
    }
    expect(screen.queryByPlaceholderText('Street address')).toBeNull();
    changeField('Phone number', '+44 2');
    await saveCustomer();
    expect(updateCustomer).toHaveBeenCalledExactlyOnceWith(context, 'ada', { phone: '+44 2' });
    expect(screen.queryByTestId('customer-editor')).toBeNull();
    expect(screen.getByLabelText('Ada Lovelace, ada@example.com, +44 2')).toBeTruthy();
  });

  // As the connector does: the request goes over the context's fetch, and a rejected one keeps only its message.
  const unanswered = (context: SyncContext) => (context.fetch ?? fetch)('https://store.test/admin/customers', { method: 'POST' })
    .catch((error: Error) => { throw new CustomerServiceError('network', error.message); });
  async function saveUntilTheLimit() {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
    await saveCustomer();
    await act(async () => { await vi.advanceTimersByTimeAsync(29_000); });
    expect(screen.getByTestId('customer-save').textContent).toBe('Saving…');
    expect(screen.queryByRole('alert')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(within(screen.getByTestId('customer-editor')).getByRole('alert').textContent).toBe(CUSTOMER_SAVE_UNANSWERED);
  }

  it('says after 30 seconds that an unanswered new customer may be saved, and Save again finds the email taken', async () => {
    createCustomer.mockImplementationOnce(unanswered).mockRejectedValueOnce(new CustomerServiceError('invalid',
      'Customer with email: new@example.com, has_account: false, already exists.', { status: 400 }));
    render(<><CustomersScreen /><PortalHost /></>);
    fireEvent.click(screen.getByTestId('customers-add'));
    changeField('email@example.com', 'new@example.com');
    await saveUntilTheLimit();
    expect(createCustomer).toHaveBeenCalledTimes(1);
    await saveCustomer();
    expect(screen.getByTestId('customer-form-email-error').textContent).toBe(CUSTOMER_EMAIL_TAKEN);
    expect(screen.queryByText(CUSTOMER_SAVE_UNANSWERED)).toBeNull();
    expect(createCustomer).toHaveBeenCalledTimes(2);
  });

  it('says after 30 seconds that an unanswered edit may be saved, and Save again saves it', async () => {
    updateCustomer.mockImplementationOnce(unanswered);
    await editAda();
    changeField('Phone number', '+44 2');
    await saveUntilTheLimit();
    await saveCustomer();
    expect(updateCustomer).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('customer-editor')).toBeNull();
    expect(screen.getByTestId('customer-saved-toast').textContent).toContain('Ada Lovelace saved');
    expect(screen.getByLabelText('Ada Lovelace, ada@example.com, +44 2')).toBeTruthy();
  });

  it('sends the opened phone when it is put back after an unanswered edit', async () => {
    updateCustomer.mockImplementationOnce(unanswered);
    await editAda();
    changeField('Phone number', '+44 2');
    await saveUntilTheLimit();
    changeField('Phone number', '+44 1');
    await saveCustomer();
    expect(updateCustomer).toHaveBeenCalledTimes(2);
    expect(updateCustomer).toHaveBeenLastCalledWith(context, 'ada', { phone: '+44 1' });
    expect(screen.queryByTestId('customer-editor')).toBeNull();
    expect(screen.getByTestId('customer-saved-toast').textContent).toContain('Ada Lovelace saved');
  });

  it('says after 30 seconds that unanswered addresses could not be loaded, and Retry reads them again', async () => {
    const answer = fetch;
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
    await editAda();
    await act(async () => { await vi.advanceTimersByTimeAsync(29_000); });
    expect(screen.queryByText(BILLING_LOAD_FAILED)).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(screen.getByText(BILLING_LOAD_FAILED)).toBeTruthy();
    vi.stubGlobal('fetch', answer);
    await act(async () => { fireEvent.click(screen.getByTestId('customer-addresses-retry')); });
    expect(screen.queryByText(BILLING_LOAD_FAILED)).toBeNull();
  });

  it('closes without updating or showing a toast when nothing changed', async () => {
    await editAda();
    await saveCustomer();
    expect(updateCustomer).not.toHaveBeenCalled();
    expect(screen.queryByTestId('customer-editor')).toBeNull();
    expect(screen.queryByTestId('customer-saved-toast')).toBeNull();
  });

  it('sends an empty phone to clear it', async () => {
    await editAda();
    changeField('Phone number', '');
    await saveCustomer();
    expect(updateCustomer).toHaveBeenCalledExactlyOnceWith(context, 'ada', { phone: '' });
  });

  it('refuses a malformed email when editing a customer', async () => {
    await editAda();
    changeField('email@example.com', 'nope');
    await saveCustomer();
    expect(screen.getByTestId('customer-form-email-error').textContent).toBe('Invalid email address');
    expect(updateCustomer).not.toHaveBeenCalled();
  });

  it('keeps the editor and typed values on an invalid update', async () => {
    updateCustomer.mockRejectedValue(new CustomerServiceError('invalid', 'Email already in use'));
    await editAda();
    changeField('email@example.com', 'taken@example.com');
    await saveCustomer();
    expect(within(screen.getByTestId('customer-editor')).getByRole('alert').textContent).toBe('Email already in use');
    expect((screen.getByPlaceholderText('email@example.com') as HTMLInputElement).value).toBe('taken@example.com');
  });

  it('shows a duplicate email under Email and keeps the changed value on Edit', async () => {
    const message = 'Customer with email: taken@example.com, has_account: false, already exists.';
    updateCustomer.mockRejectedValue(new CustomerServiceError('invalid', message, { status: 400 }));
    await editAda();
    changeField('email@example.com', 'taken@example.com');
    await saveCustomer();
    expect(screen.getByTestId('customer-form-email-error').textContent).toBe(CUSTOMER_EMAIL_TAKEN);
    expect((screen.getByPlaceholderText('email@example.com') as HTMLInputElement).value).toBe('taken@example.com');
    expect(screen.queryByText(CUSTOMER_SAVE_FAILED)).toBeNull();
    expect(screen.queryByText(message)).toBeNull();
  });

  it('shows a general save error, not an Email error, on a 500 update', async () => {
    updateCustomer.mockRejectedValue(new CustomerServiceError('server', 'HTTP 500', { status: 500 }));
    await editAda();
    changeField('email@example.com', 'changed@example.com');
    await saveCustomer();
    expect(within(screen.getByTestId('customer-editor')).getByRole('alert').textContent).toBe(CUSTOMER_SAVE_FAILED);
    expect(screen.getByTestId('customer-form-scroll').contains(screen.getByText(CUSTOMER_SAVE_FAILED))).toBe(false);
    expect(screen.queryByTestId('customer-form-email-error')).toBeNull();
  });

  it('reports unauthorized updates to the session', async () => {
    updateCustomer.mockRejectedValue(new ConnectorUnauthorizedError('expired', 401));
    await editAda();
    changeField('Phone number', '+44 2');
    await saveCustomer();
    expect(sessionState.reportUnauthorized).toHaveBeenCalledExactlyOnceWith();
  });

  it('starts an added billing address with the country cached for this store', () => {
    const data = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => { data.set(key, value); },
      removeItem: (key: string) => { data.delete(key); },
    });
    const baseUrl = 'https://uk-store.test';
    sessionState.session = { ...sessionState.session!, baseUrl };
    saveCachedSettings(defaultStorage(), baseUrl, { storeName: 'UK store', currency: 'GBP',
      location: { id: 'london', name: 'London', countryCode: 'gb' } });
    render(<><CustomersScreen /><PortalHost /></>);
    fireEvent.click(screen.getByTestId('customers-add'));
    fireEvent.click(screen.getByTestId('customer-add-billing'));
    expect(screen.getByTestId('customer-billing-country').textContent).toBe('United Kingdom');
    vi.unstubAllGlobals();
  });

  it('refuses a malformed email on Add and saves once the cashier corrects it', async () => {
    render(<><CustomersScreen /><PortalHost /></>);
    fireEvent.click(screen.getByTestId('customers-add'));
    changeField('email@example.com', 'ada@example');
    await saveCustomer();
    expect(screen.getByTestId('customer-form-email-error').textContent).toBe('Invalid email address');
    expect(createCustomer).not.toHaveBeenCalled();
    changeField('email@example.com', 'ada@example.com');
    expect(screen.queryByTestId('customer-form-email-error')).toBeNull();
    await saveCustomer();
    expect(createCustomer).toHaveBeenCalledExactlyOnceWith(context, { email: 'ada@example.com' });
  });

  it('shows a duplicate email under Email and keeps the typed value on Add', async () => {
    const message = 'Customer with email: taken@example.com, has_account: false, already exists.';
    createCustomer.mockRejectedValue(new CustomerServiceError('invalid', message, { status: 400 }));
    render(<><CustomersScreen /><PortalHost /></>);
    fireEvent.click(screen.getByTestId('customers-add'));
    changeField('email@example.com', 'taken@example.com');
    await saveCustomer();
    expect(screen.getByTestId('customer-form-email-error').textContent).toBe(CUSTOMER_EMAIL_TAKEN);
    expect((screen.getByPlaceholderText('email@example.com') as HTMLInputElement).value).toBe('taken@example.com');
    expect(screen.queryByText(CUSTOMER_SAVE_FAILED)).toBeNull();
    expect(screen.queryByText(message)).toBeNull();
  });

  it.each([767, 768])('keeps the Add actions and save error outside the scrolling fields at %i px', async (width) => {
    setWindowWidth(width);
    createCustomer.mockRejectedValue(new Error('failed'));
    render(<><CustomersScreen /><PortalHost /></>);
    fireEvent.click(screen.getByTestId('customers-add'));
    changeField('email@example.com', 'new@example.com');
    await saveCustomer();
    const save = screen.getByTestId('customer-save');
    const cancel = screen.getByTestId('customer-cancel');
    expect(cancel.textContent).toBe('Cancel');
    expect(Boolean(save.compareDocumentPosition(cancel) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(width < 768);
    const scrolls = [];
    for (let el = screen.getByPlaceholderText('email@example.com').parentElement; el; el = el.parentElement) {
      if (getComputedStyle(el).overflowY === 'auto') scrolls.push(el);
    }
    expect(scrolls).toHaveLength(1);
    expect(scrolls[0].contains(save)).toBe(false);
    expect(scrolls[0].contains(cancel)).toBe(false);
    expect(scrolls[0].contains(screen.getByText(CUSTOMER_SAVE_FAILED))).toBe(false);
  });

  it('cancels Add without saving', () => {
    render(<><CustomersScreen /><PortalHost /></>);
    fireEvent.click(screen.getByTestId('customers-add'));
    changeField('email@example.com', 'new@example.com');
    fireEvent.click(screen.getByTestId('customer-cancel'));
    fireEvent.click(screen.getByTestId('customer-discard-confirm'));
    expect(screen.queryByTestId('customer-editor')).toBeNull();
    expect(createCustomer).not.toHaveBeenCalled();
  });

  it('adds a customer with only the supplied fields and shows the new row', async () => {
    render(<><CustomersScreen /><PortalHost /></>);
    fireEvent.click(screen.getByTestId('customers-add'));
    expect(within(screen.getByTestId('customer-editor')).getByRole('heading', { name: 'Add Customer' })).toBeTruthy();
    expect(screen.queryByTestId('customer-editor-tab-view')).toBeNull();
    expect(screen.queryByTestId('customer-editor-tab-json')).toBeNull();
    expect(within(screen.getByTestId('customer-save')).getByText('Add Customer')).toBeTruthy();
    await saveCustomer();
    expect(screen.getByTestId('customer-form-email-error').textContent).toBe('Enter an email address');
    expect(createCustomer).not.toHaveBeenCalled();
    changeField('email@example.com', 'new@example.com');
    expect(screen.queryByTestId('customer-form-email-error')).toBeNull();
    changeField('First name', 'Nia');
    await saveCustomer();
    expect(createCustomer).toHaveBeenCalledExactlyOnceWith(context, { email: 'new@example.com', firstName: 'Nia' });
    expect(screen.queryByTestId('customer-editor')).toBeNull();
    expect(screen.getByLabelText('Nia, new@example.com')).toBeTruthy();
    expect(screen.getByTestId('customer-saved-toast').textContent).toContain('Nia saved');
  });

  it('the added-customer message names the customer and goes after CUSTOMER_SAVED_TOAST_MS', async () => {
    render(<><CustomersScreen /><PortalHost /></>);
    fireEvent.click(screen.getByTestId('customers-add'));
    changeField('email@example.com', 'new@example.com');
    changeField('First name', 'Nia');
    await saveCustomer();
    expect(screen.getByTestId('customer-saved-toast').textContent).toContain('Nia saved');
    await act(async () => { await vi.advanceTimersByTimeAsync(CUSTOMER_SAVED_TOAST_MS - 1); });
    expect(screen.getByTestId('customer-saved-toast')).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(screen.queryByTestId('customer-saved-toast')).toBeNull();
  });

  it('an edit shows "Edit Ada Lovelace" and "Save customer", then "Ada Lovelace saved"', async () => {
    await editAda();
    expect(within(screen.getByTestId('customer-editor')).getByText('Edit Ada Lovelace')).toBeTruthy();
    expect(within(screen.getByTestId('customer-save')).getByText('Save customer')).toBeTruthy();
    changeField('Phone number', '+44 2');
    await saveCustomer();
    expect(updateCustomer).toHaveBeenCalledOnce();
    expect(screen.queryByTestId('customer-editor')).toBeNull();
    expect(screen.getByTestId('customer-saved-toast').textContent).toContain('Ada Lovelace saved');
  });

  describe('late saves', () => {
    const grace = { id: 'grace', name: 'Grace Hopper', firstName: 'Grace', lastName: 'Hopper', email: 'grace@example.com' };
    const anna = { id: 'anna', name: 'Anna', firstName: 'Anna', email: 'anna@example.com' };
    const bob = { id: 'bob', name: 'Bob', firstName: 'Bob', email: 'bob@example.com' };
    const close = () => fireEvent.click(screen.getByTestId('customer-editor-x'));
    function openAdd(customer: typeof anna) {
      fireEvent.click(screen.getByTestId('customers-add'));
      changeField('First name', customer.firstName);
      changeField('email@example.com', customer.email);
    }

    it.each([
      ['L1', grace],
      ['L2', ada],
    ] as const)('%s keeps the next edit of %o open when Ada’s save lands', async (_case, next) => {
      const saved = Promise.withResolvers<Customer>();
      updateCustomer.mockReturnValueOnce(saved.promise);
      searchCustomers.mockResolvedValue([ada, grace]);
      render(<><CustomersScreen /><PortalHost /></>);
      typeQuery('a');
      await debounce();
      fireEvent.click(screen.getByTestId('customer-row-ada'));
      changeField('Phone number', '+44 2');
      await saveCustomer();
      expect(updateCustomer).toHaveBeenCalledExactlyOnceWith(context, ada.id, { phone: '+44 2' });
      close();
      fireEvent.click(screen.getByTestId('customer-discard-confirm'));
      fireEvent.click(screen.getByTestId(`customer-row-${next.id}`));
      changeField('Phone number', '+44 3');
      await act(async () => { saved.resolve({ ...ada, phone: '+44 2' }); });

      expect(screen.getByLabelText('Ada Lovelace, ada@example.com, +44 2')).toBeTruthy();
      expect(screen.getByTestId('customer-saved-toast').textContent).toContain('Ada Lovelace saved');
      expect(screen.queryByDisplayValue('+44 3')).toBeTruthy();
      expect(within(screen.getByTestId('customer-editor')).getByRole('heading', { name: `Edit ${next.name}` })).toBeTruthy();
      expect(router.setParams).toHaveBeenLastCalledWith({ customerId: next.id });
    });

    it.each(['L3 pending', 'L4 rejected'])('%s billing for Anna leaves Bob’s Add form independent', async (billingState) => {
      const created = Promise.withResolvers<Customer>();
      const address = Promise.withResolvers<Customer>();
      createCustomer.mockReturnValueOnce(created.promise).mockResolvedValueOnce(bob);
      updateCustomer.mockReturnValueOnce(address.promise);
      render(<><CustomersScreen /><PortalHost /></>);
      openAdd(anna);
      fireEvent.click(screen.getByTestId('customer-add-billing'));
      fireEvent.change(screen.getByLabelText('Address line 1'), { target: { value: '1 Market St' } });
      await saveCustomer();
      expect(createCustomer).toHaveBeenCalledExactlyOnceWith(context, { firstName: 'Anna', email: anna.email });
      close();
      fireEvent.click(screen.getByTestId('customer-discard-confirm'));
      openAdd(bob);
      await act(async () => { created.resolve(anna); });
      expect(updateCustomer).toHaveBeenCalledExactlyOnceWith(context, anna.id, {
        billing: { firstName: 'Anna', address1: '1 Market St' },
      });
      if (billingState === 'L4 rejected') {
        await act(async () => { address.reject(new ConnectorUnauthorizedError('expired', 401)); });
        expect(sessionState.reportUnauthorized).toHaveBeenCalledOnce();
      }
      const editor = within(screen.getByTestId('customer-editor'));
      expect(editor.getByDisplayValue('Bob')).toBeTruthy();
      expect(editor.getByDisplayValue(bob.email)).toBeTruthy();
      expect(editor.queryByRole('alert')).toBeNull();
      expect(screen.queryByTestId('customer-saved-toast')).toBeNull();
      await saveCustomer();
      expect(createCustomer).toHaveBeenNthCalledWith(2, context, { firstName: 'Bob', email: bob.email });
      expect(updateCustomer).toHaveBeenCalledTimes(1);
      if (billingState === 'L3 pending') await act(async () => { address.resolve(anna); });
    });

    it('L5 shows the new row and toast when the create lands after closing the editor', async () => {
      const created = Promise.withResolvers<Customer>();
      createCustomer.mockReturnValueOnce(created.promise);
      render(<><CustomersScreen /><PortalHost /></>);
      openAdd(anna);
      await saveCustomer();
      close();
      fireEvent.click(screen.getByTestId('customer-discard-confirm'));
      await act(async () => { created.resolve(anna); });
      expect(screen.getByLabelText('Anna, anna@example.com')).toBeTruthy();
      expect(screen.getByTestId('customer-saved-toast').textContent).toContain('Anna saved');
      expect(screen.queryByTestId('customer-editor')).toBeNull();
    });
  });

  describe('a save during a list read', () => {
    const grace = { id: 'grace', name: 'Grace Hopper', firstName: 'Grace', lastName: 'Hopper', email: 'grace@example.com' };
    const nia = { id: 'nia', name: 'Nia', firstName: 'Nia', email: 'nia@example.com' };
    const bob = { id: 'bob', name: 'Bob', firstName: 'Bob', email: 'bob@example.com' };
    const ada2 = { ...ada, phone: '+44 2' };
    const before = { customers: [ada, grace], total: 120 };
    const after = { customers: [nia, ada, grace], total: 121 };
    let reads: PromiseWithResolvers<CustomerPage>[];
    beforeEach(() => {
      paging.enabled = true;
      reads = [];
      searchCustomersPage.mockReset().mockImplementation(() => {
        const read = Promise.withResolvers<CustomerPage>();
        reads.push(read);
        return read.promise;
      });
    });
    afterEach(() => { paging.enabled = false; });

    const answer = (read: number, page: CustomerPage) => act(async () => { reads[read].resolve(page); });
    const fail = (read: number, error: Error) => act(async () => { reads[read].reject(error); });
    const unauthorized = () => new ConnectorUnauthorizedError('expired', 401);
    const rows = () => screen.queryAllByTestId(/^customer-row-/).map((row) => row.getAttribute('data-testid')!.slice('customer-row-'.length)).sort();
    const count = () => screen.queryByTestId('customers-count')?.textContent;
    const lastRead = (query: string, page = 1) =>
      expect(searchCustomersPage).toHaveBeenLastCalledWith(context, query, { limit: CUSTOMERS_PAGE_SIZE, page });
    const refresh = () => fireEvent.click(screen.getByTestId('customers-refresh'));
    const loadMore = () => act(async () => { fireEvent.click(screen.getByTestId('customers-load-more')); });
    const adaRow = (phone: string) => screen.queryByLabelText(`Ada Lovelace, ada@example.com, ${phone}`);

    /** Opens the screen with its first read sent, and answered with `page` when given. */
    async function open(page?: CustomerPage) {
      render(<><CustomersScreen /><PortalHost /></>);
      await debounce();
      if (page) await answer(0, page);
    }
    /** Presses Save on a new customer; the test's own promise says when the store has it. */
    async function pressAdd(customer: typeof nia, billing = false) {
      const created = Promise.withResolvers<Customer>();
      createCustomer.mockReturnValueOnce(created.promise);
      fireEvent.click(screen.getByTestId('customers-add'));
      changeField('First name', customer.firstName);
      changeField('email@example.com', customer.email);
      if (billing) {
        fireEvent.click(screen.getByTestId('customer-add-billing'));
        fireEvent.change(screen.getByLabelText('Address line 1'), { target: { value: '1 Market St' } });
      }
      await saveCustomer();
      return () => act(async () => { created.resolve(customer); });
    }
    const add = async (customer: typeof nia) => (await pressAdd(customer))();
    /** Presses Save on Ada's new phone and leaves the form, with the save still on its way. */
    async function pressEditAda() {
      const saved = Promise.withResolvers<Customer>();
      updateCustomer.mockReturnValueOnce(saved.promise);
      fireEvent.click(screen.getByTestId('customer-row-ada'));
      changeField('Phone number', ada2.phone);
      await saveCustomer();
      fireEvent.click(screen.getByTestId('customer-editor-x'));
      fireEvent.click(screen.getByTestId('customer-discard-confirm'));
      return () => act(async () => { saved.resolve(ada2); });
    }

    it('R1 keeps a customer saved during the first read and asks again', async () => {
      await open();
      await add(nia);
      expect(rows()).toEqual(['nia']);
      await answer(0, before);
      expect(rows()).toEqual(['nia']);
      expect(screen.queryByTestId('customers-loading')).toBeNull();
      expect(count()).toBeUndefined();
      await debounce();
      expect(reads).toHaveLength(2);
      lastRead('');
      expect(rows()).toEqual(['nia']);
      await answer(1, after);
      expect(rows()).toEqual(['ada', 'grace', 'nia']);
      expect(count()).toBe('Showing 3 of 121');
      await debounce();
      expect(reads).toHaveLength(2);
    });

    it('R1 drops an old answer that arrives before the save is drawn', async () => {
      await open();
      const created = Promise.withResolvers<Customer>();
      createCustomer.mockReturnValueOnce(created.promise);
      fireEvent.click(screen.getByTestId('customers-add'));
      changeField('email@example.com', nia.email);
      await saveCustomer();
      await act(async () => {
        created.resolve(nia);
        await vi.advanceTimersByTimeAsync(0);
        reads[0].resolve(before);
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(rows()).toEqual(['nia']);
      await debounce();
      expect(reads).toHaveLength(2);
    });

    it('R2 ignores the old answer after the new one', async () => {
      await open();
      await add(nia);
      await debounce();
      await answer(1, after);
      await answer(0, before);
      expect(rows()).toEqual(['ada', 'grace', 'nia']);
      expect(count()).toBe('Showing 3 of 121');
    });

    it.each([['network', new CustomerServiceError('network', 'offline')], ['401', unauthorized()]])('R3 ignores the old request failing (%s)', async (_kind, error) => {
      await open();
      await add(nia);
      await fail(0, error);
      expect(screen.queryByRole('alert')).toBeNull();
      expect(sessionState.reportUnauthorized).not.toHaveBeenCalled();
      expect(rows()).toEqual(['nia']);
      await debounce();
      await answer(1, after);
      expect(rows()).toEqual(['ada', 'grace', 'nia']);
    });

    it('treats a failure of the new read as a failed refresh', async () => {
      await open();
      await add(nia);
      await debounce();
      await fail(1, new CustomerServiceError('network', 'offline'));
      expect(screen.getByRole('alert').textContent).toBe(NETWORK_ERROR_TEXT);
      expect(screen.getByTestId('customers-retry')).toBeTruthy();
      expect(rows()).toEqual([]);
    });

    describe('forgets what was loaded once the rows are cleared', () => {
      const offline = () => new CustomerServiceError('network', 'offline');
      const search = async (text: string) => { typeQuery(text); await debounce(); };
      const expectNothingLoaded = () => {
        expect(rows()).toEqual([]);
        expect(screen.getByRole('alert').textContent).toBe(NETWORK_ERROR_TEXT);
        expect(screen.getByTestId('customers-retry')).toBeTruthy();
        expect(screen.queryByTestId('customers-refresh-failed')).toBeNull();
      };

      it('after a failed search, a save while the emptied search reads, and a failure', async () => {
        await open(before);
        await search('ni');
        await fail(1, offline());
        await search('');
        await add(nia);
        await debounce();
        expect(reads).toHaveLength(4);
        lastRead('');
        await fail(3, offline());
        expectNothingLoaded();
      });

      it('after Clear and refresh, a save during its read, and a failure', async () => {
        await open(before);
        fireEvent.contextMenu(screen.getByTestId('customers-refresh'));
        fireEvent.click(screen.getByTestId('customers-clear-refresh'));
        await debounce();
        await add(nia);
        await debounce();
        await fail(2, offline());
        expectNothingLoaded();
      });

      it.each([['failure', offline()], ['401', unauthorized()]])('after a %s of a search, then a save and Refresh with the search emptied', async (_kind, error) => {
        await open(before);
        await search('ni');
        await fail(1, error);
        await add(nia);
        expect(rows()).toEqual(['nia']);
        typeQuery('');
        refresh();
        await debounce();
        expect(reads).toHaveLength(3);
        await fail(2, offline());
        expectNothingLoaded();
      });
    });

    it('keeps a customer added to a list that loaded empty when the refresh fails', async () => {
      await open({ customers: [], total: 0 });
      refresh();
      await debounce();
      await add(nia);
      await debounce();
      expect(reads).toHaveLength(3);
      await fail(2, new CustomerServiceError('network', 'offline'));
      expect(rows()).toEqual(['nia']);
      expect(screen.getByTestId('customers-refresh-failed').textContent).toContain("Couldn't refresh.");
      expect(screen.queryByTestId('customers-retry')).toBeNull();
    });

    it('R4 keeps the new value of an edit that lands during a refresh begun after Save', async () => {
      await open(before);
      const land = await pressEditAda();
      refresh();
      await debounce();
      expect(reads).toHaveLength(2);
      await land();
      expect(adaRow('+44 2')).toBeTruthy();
      await answer(1, before);
      expect(adaRow('+44 2')).toBeTruthy();
      expect(rows()).toEqual(['ada', 'grace']);
      await debounce();
      expect(reads).toHaveLength(3);
      expect(adaRow('+44 2')).toBeTruthy();
      expect(screen.getByTestId('customers-refresh').getAttribute('aria-busy')).toBe('true');
      await answer(2, { customers: [ada2, grace], total: 120 });
      expect(adaRow('+44 2')).toBeTruthy();
      expect(screen.getByTestId('customers-refresh').getAttribute('aria-busy')).not.toBe('true');
      await debounce();
      expect(reads).toHaveLength(3);
    });

    it('leaves the skeleton when an edit lands while no row is shown', async () => {
      await open(before);
      const land = await pressEditAda();
      fireEvent.contextMenu(screen.getByTestId('customers-refresh'));
      fireEvent.click(screen.getByTestId('customers-clear-refresh'));
      await debounce();
      await land();
      await answer(1, before);
      expect(screen.getByTestId('customers-loading')).toBeTruthy();
      expect(rows()).toEqual([]);
      await debounce();
      expect(screen.getByTestId('customers-loading')).toBeTruthy();
      await answer(2, { customers: [ada2, grace], total: 120 });
      expect(adaRow('+44 2')).toBeTruthy();
    });

    it('R5 asks again for the same search text, and a 401 on it empties the list', async () => {
      await open(before);
      typeQuery('ni');
      await debounce();
      lastRead('ni');
      await add(nia);
      expect(rows()).toEqual(['ada', 'grace', 'nia']);
      expect(screen.getByTestId('customers-searching-line')).toBeTruthy();
      await debounce();
      expect(reads).toHaveLength(3);
      lastRead('ni');
      await fail(1, unauthorized());
      expect(sessionState.reportUnauthorized).not.toHaveBeenCalled();
      await fail(2, unauthorized());
      expect(sessionState.reportUnauthorized).toHaveBeenCalledOnce();
      expect(rows()).toEqual([]);
      expect(screen.getByText(SEARCHING_TEXT)).toBeTruthy();
      expect(screen.queryByTestId('customers-searching-line')).toBeNull();
    });

    it('keeps the saved row on a 401 when the replaced read was not a search over kept rows', async () => {
      await open();
      await add(nia);
      await debounce();
      await fail(1, unauthorized());
      expect(sessionState.reportUnauthorized).toHaveBeenCalledOnce();
      expect(rows()).toEqual(['nia']);
    });

    it.each(['answered', 'failed'])('R6 asks for nothing when the read has %s before the save lands', async (end) => {
      await open();
      const land = await pressAdd(nia);
      if (end === 'answered') await answer(0, before);
      else await fail(0, new Error('failed'));
      await land();
      await debounce();
      expect(reads).toHaveLength(1);
      expect(rows()).toEqual(end === 'answered' ? ['ada', 'grace', 'nia'] : ['nia']);
      if (end === 'failed') return;
      await (await pressEditAda())();
      await debounce();
      expect(reads).toHaveLength(1);
      expect(adaRow('+44 2')).toBeTruthy();
    });

    it('R7 counts a customer that lands during Load more, and takes a smaller total without one', async () => {
      await open(before);
      await loadMore();
      lastRead('', 2);
      await add(nia);
      expect(count()).toBe('Showing 3 of 121');
      await answer(1, { customers: [bob, nia], total: 120 });
      expect(rows()).toEqual(['ada', 'bob', 'grace', 'nia']);
      expect(count()).toBe('Showing 4 of 121');
      await debounce();
      expect(reads).toHaveLength(2);
      await loadMore();
      lastRead('', 3);
      await answer(2, { customers: [{ id: 'jo', name: 'Jo' }], total: 90 });
      expect(count()).toBe('Showing 5 of 90');
    });

    it('R7 takes a larger total from the answer', async () => {
      await open(before);
      await loadMore();
      await add(nia);
      await answer(1, { customers: [bob], total: 125 });
      expect(count()).toBe('Showing 4 of 125');
    });

    it('R8 shows both customers saved during one read', async () => {
      await open();
      await add(nia);
      await add(bob);
      await answer(0, before);
      await debounce();
      expect(reads).toHaveLength(2);
      expect(rows()).toEqual(['bob', 'nia']);
      await answer(1, { customers: [bob, nia, ada, grace], total: 122 });
      expect(rows()).toEqual(['ada', 'bob', 'grace', 'nia']);
      expect(count()).toBe('Showing 4 of 122');
    });

    it('R9 uses no answer from before the address save', async () => {
      const address = Promise.withResolvers<Customer>();
      updateCustomer.mockReturnValueOnce(address.promise);
      const billed = { ...nia, phone: '+44 9', billing: { address1: '1 Market St' } };
      const niaBilled = () => screen.queryByLabelText('Nia, nia@example.com, +44 9');
      await open();
      await (await pressAdd(nia, true))();
      await debounce();
      expect(reads).toHaveLength(2);
      await act(async () => { address.resolve(billed); });
      expect(niaBilled()).toBeTruthy();
      await answer(0, before);
      await answer(1, after);
      expect(niaBilled()).toBeTruthy();
      expect(rows()).toEqual(['nia']);
      await debounce();
      expect(reads).toHaveLength(3);
      await answer(2, { customers: [billed, ada, grace], total: 121 });
      expect(niaBilled()).toBeTruthy();
      expect(count()).toBe('Showing 3 of 121');
    });
  });

  it('no message when the new customer\'s address is not saved', async () => {
    updateCustomer.mockRejectedValue(new Error('x'));
    render(<><CustomersScreen /><PortalHost /></>);
    fireEvent.click(screen.getByTestId('customers-add'));
    changeField('email@example.com', 'new@example.com');
    changeField('First name', 'Nia');
    fireEvent.click(screen.getByTestId('customer-add-billing'));
    fireEvent.change(screen.getByLabelText('Address line 1'), { target: { value: '1 Market St' } });
    await saveCustomer();
    expect(createCustomer).toHaveBeenCalledOnce();
    expect(updateCustomer).toHaveBeenCalledOnce();
    expect(screen.getByTestId('customer-editor')).toBeTruthy();
    expect(screen.queryByTestId('customer-saved-toast')).toBeNull();
  });

  it('sends a phone taken away again after an unanswered address of a new customer', async () => {
    updateCustomer.mockRejectedValue(new CustomerServiceError('network', 'offline'));
    render(<><CustomersScreen /><PortalHost /></>);
    fireEvent.click(screen.getByTestId('customers-add'));
    changeField('email@example.com', 'new@example.com');
    changeField('First name', 'Nia');
    fireEvent.click(screen.getByTestId('customer-add-billing'));
    fireEvent.change(screen.getByLabelText('City'), { target: { value: 'Leeds' } });
    for (const phone of ['', '2', '']) {
      changeField('Phone number', phone);
      await saveCustomer();
    }
    expect(createCustomer).toHaveBeenCalledOnce();
    expect(updateCustomer.mock.calls.map((call) => call[2].phone)).toEqual([undefined, '2', '']);
  });

  it('redirects to /login without a session', () => {
    sessionState.session = null;
    render(<CustomersScreen />);
    expect(screen.getByText('redirect:/login')).toBeTruthy();
  });

  it('shows the hint for empty or blank queries without searching', async () => {
    render(<CustomersScreen />);
    expect(screen.getByText(SEARCH_HINT)).toBeTruthy();
    await debounce();
    typeQuery('   ');
    await debounce();
    expect(screen.getByText(SEARCH_HINT)).toBeTruthy();
    expect(searchCustomers).not.toHaveBeenCalled();
  });

  it('debounces ada, searches the store and shows the labelled row with initials', async () => {
    searchCustomers.mockResolvedValue([ada]);
    render(<CustomersScreen />);
    typeQuery('a');
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    typeQuery('ada');
    await act(async () => { await vi.advanceTimersByTimeAsync(249); });
    expect(searchCustomers).not.toHaveBeenCalled();
    expect(screen.getByText(SEARCHING_TEXT)).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(searchCustomers).toHaveBeenCalledExactlyOnceWith({ connectorId: 'medusa', baseUrl: 'https://store.test',
      headers: { Authorization: 'Bearer t' }, fetch: expect.any(Function) }, 'ada', { limit: 50 });
    const row = screen.getByLabelText('Ada Lovelace, ada@example.com, +44 1');
    expect(row).toBe(screen.getByTestId('customer-row-ada'));
    expect(within(row).getByText('AL')).toBeTruthy();
    expect(within(screen.getByTestId('customers-table')).getByTestId('customer-row-ada')).toBe(row);
    expect(screen.getByTestId('customer-cell-ada-email').textContent).toBe('ada@example.com');
    typeQuery('');
    expect(screen.queryByTestId('customer-row-ada')).toBeNull();
    expect(screen.getByText(SEARCH_HINT)).toBeTruthy();
    expect(screen.queryByTestId('customers-clear-search')).toBeNull();
  });

  it('shows the no-match text with the query', async () => {
    render(<CustomersScreen />);
    typeQuery('nobody');
    await debounce();
    expect(screen.getByText(NO_MATCH_TEXT('nobody'))).toBeTruthy();
    expect(screen.queryByTestId('customers-retry')).toBeNull();
    const clearSearch = screen.getByTestId('customers-clear-search');
    expect(clearSearch).toBeTruthy();
    fireEvent.click(clearSearch);
    expect((screen.getByTestId('customers-search') as HTMLInputElement).value).toBe('');
    expect(screen.queryByTestId('customers-no-match')).toBeNull();
    expect(screen.getByText(SEARCH_HINT)).toBeTruthy();
  });

  it('shows a network failure as an alert', async () => {
    searchCustomers.mockRejectedValue(new CustomerServiceError('network', 'offline'));
    render(<CustomersScreen />);
    typeQuery('ada');
    await debounce();
    expect(screen.getByRole('alert').textContent).toBe(NETWORK_ERROR_TEXT);
    expect(screen.queryByTestId('customers-clear-search')).toBeNull();
  });

  it('retries a failed search with the same query', async () => {
    searchCustomers.mockRejectedValueOnce(new Error('search failed')).mockResolvedValueOnce([ada]);
    render(<CustomersScreen />);
    typeQuery('ada');
    await debounce();
    expect(screen.getByRole('alert').textContent).toBe(SEARCH_ERROR_TEXT);
    fireEvent.click(screen.getByTestId('customers-retry'));
    expect(screen.getByText(SEARCHING_TEXT)).toBeTruthy();
    await debounce();
    expect(searchCustomers).toHaveBeenNthCalledWith(2, context, 'ada', { limit: CUSTOMERS_PAGE_SIZE });
    expect(screen.getByTestId('customer-row-ada')).toBeTruthy();
  });

  it('reports unauthorized credentials to the session', async () => {
    searchCustomers.mockRejectedValue(new ConnectorUnauthorizedError('expired', 401));
    render(<CustomersScreen />);
    typeQuery('ada');
    await debounce();
    expect(sessionState.reportUnauthorized).toHaveBeenCalledExactlyOnceWith();
  });

  it('ignores a slow first answer after the second query has answered', async () => {
    let resolveFirst!: (customers: Customer[]) => void;
    searchCustomers.mockReturnValueOnce(new Promise<Customer[]>((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValueOnce([{ id: 'grace', name: 'Grace Hopper' }]);
    render(<CustomersScreen />);
    typeQuery('ada');
    await debounce();
    typeQuery('grace');
    await debounce();
    expect(screen.getByTestId('customer-row-grace')).toBeTruthy();
    await act(async () => { resolveFirst([ada]); });
    expect(screen.queryByTestId('customer-row-ada')).toBeNull();
    expect(screen.getAllByTestId(/^customer-row-/)).toEqual([screen.getByTestId('customer-row-grace')]);
  });
});

describe('with searchCustomersPage', () => {
  const grace = { id: 'grace', name: 'Grace Hopper' };
  const firstPage = { customers: [ada, grace], total: 120 };
  const count = () => screen.getByTestId('customers-count').textContent;
  const loadMore = () => act(async () => { fireEvent.click(screen.getByTestId('customers-load-more')); });

  beforeEach(() => {
    paging.enabled = true;
    searchCustomersPage.mockReset().mockResolvedValue(firstPage);
  });
  afterEach(() => { paging.enabled = false; });

  it.each([768, 1024])('puts the table in a bordered card at %i px', async (width) => {
    setWindowWidth(width, 768);
    render(<CustomersScreen />);
    await debounce();
    const card = within(screen.getByTestId('customers-table-card'));
    expect(within(card.getByTestId('customers-table')).getByTestId('customer-row-ada')).toBeTruthy();
    expect(card.queryByTestId('customers-footer')).toBeNull();
  });

  it('restores and saves Last Name ascending after sorting by First Name', async () => {
    const data = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => { data.set(key, value); },
      removeItem: (key: string) => { data.delete(key); },
    });
    render(<><CustomersScreen /><PortalHost /></>);
    await debounce();
    fireEvent.click(screen.getByTestId('customers-sort-firstName'));
    expect(screen.getByTestId('customers-sort-firstName-asc')).toBeTruthy();
    fireEvent.click(screen.getByTestId('customers-settings-button'));
    fireEvent.click(screen.getByTestId('customers-settings-restore'));
    expect(screen.getByTestId('customers-sort-lastName-asc')).toBeTruthy();
    expect(JSON.parse(localStorage.getItem('medusapos.customers-sort.' + context.baseUrl) ?? 'null')).toEqual({ field: 'lastName', dir: 'asc' });
    vi.unstubAllGlobals();
  });

  it('keeps the heads in the card on a no-match, with Clear search inside', async () => {
    searchCustomersPage.mockResolvedValue({ customers: [], total: 0 });
    render(<CustomersScreen />);
    typeQuery('nobody');
    await debounce();
    const card = within(screen.getByTestId('customers-table-card'));
    expect(card.getByTestId('customers-sort-lastName')).toBeTruthy();
    expect(card.getByTestId('customers-no-match').textContent).toBe(NO_MATCH_TEXT('nobody'));
    expect(card.getByTestId('customers-clear-search')).toBeTruthy();
    expect(within(screen.getByTestId('customers-footer')).getByTestId('customers-count').textContent).toBe('Showing 0 of 0');
  });

  it('shows Retry inside the card when the first page fails', async () => {
    searchCustomersPage.mockRejectedValueOnce(new CustomerServiceError('network', 'offline'));
    render(<CustomersScreen />);
    await debounce();
    const card = within(screen.getByTestId('customers-table-card'));
    expect(card.getByRole('alert').textContent).toBe(NETWORK_ERROR_TEXT);
    expect(card.getByRole('button', { name: 'Retry loading customers' })).toBe(card.getByTestId('customers-retry'));
  });

  it.each([390, 599, 600, 767])('has no card at %i px', async (width) => {
    setWindowWidth(width, 844);
    render(<CustomersScreen />);
    await debounce();
    expect(screen.getByTestId('customers-phone-list')).toBeTruthy();
    expect(screen.queryByTestId('customers-table-card')).toBeNull();
    expect(within(screen.getByTestId('customers-footer')).getByTestId('customers-refresh')).toBeTruthy();
  });

  it('refresh re-reads the first page and keeps the rows until it answers', async () => {
    render(<CustomersScreen />);
    typeQuery(' a ');
    await debounce();
    searchCustomersPage.mockResolvedValueOnce({ customers: [{ id: 'nia', name: 'Nia' }], total: 120 });
    await loadMore();
    expect(searchCustomersPage).toHaveBeenLastCalledWith(context, 'a', { limit: CUSTOMERS_PAGE_SIZE, page: 2 });
    let resolveRefresh!: (page: CustomerPage) => void;
    searchCustomersPage.mockReturnValueOnce(new Promise<CustomerPage>((resolve) => { resolveRefresh = resolve; }));
    fireEvent.click(screen.getByTestId('customers-refresh'));
    expect(screen.getByTestId('customer-row-nia')).toBeTruthy();
    expect(count()).toBe('Showing 3 of 120');
    await debounce();
    expect(searchCustomersPage).toHaveBeenLastCalledWith(context, 'a', { limit: CUSTOMERS_PAGE_SIZE, page: 1 });
    expect(screen.getAllByTestId(/^customer-row-/)).toHaveLength(3);
    expect(screen.getByTestId('customers-refresh').getAttribute('aria-busy')).toBe('true');
    expect(screen.queryByTestId('customers-searching-line')).toBeNull();
    expect(screen.queryByTestId('customers-loading-more')).toBeNull();
    expect(classes(screen.getByTestId('customers-list'))).not.toContain('opacity-60');
    await act(async () => { resolveRefresh({ customers: [ada], total: 18 }); });
    expect(screen.getByTestId('customers-refresh').getAttribute('aria-busy')).not.toBe('true');
    expect(screen.getAllByTestId(/^customer-row-/)).toEqual([screen.getByTestId('customer-row-ada')]);
    expect(count()).toBe('Showing 1 of 18');
    await loadMore();
    expect(searchCustomersPage).toHaveBeenLastCalledWith(context, 'a', { limit: CUSTOMERS_PAGE_SIZE, page: 2 });
  });

  it('clears the busy indicator when a refresh rejects', async () => {
    render(<CustomersScreen />);
    await debounce();
    searchCustomersPage.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(screen.getByTestId('customers-refresh'));
    expect(screen.getByTestId('customers-refresh').getAttribute('aria-busy')).toBe('true');
    await debounce();
    expect(screen.getByTestId('customers-refresh-failed')).toBeTruthy();
    expect(screen.getByTestId('customers-refresh').getAttribute('aria-busy')).not.toBe('true');
  });

  it.each(['ada', ''])('Clear and Refresh replaces query "%s" with one empty first-page read', async (query) => {
    render(<><CustomersScreen /><PortalHost /></>);
    if (query) typeQuery(query);
    await debounce();
    expect(searchCustomersPage).toHaveBeenLastCalledWith(context, query, { limit: CUSTOMERS_PAGE_SIZE, page: 1 });
    expect(screen.getByTestId('customer-row-ada')).toBeTruthy();
    searchCustomersPage.mockClear();
    fireEvent.contextMenu(screen.getByTestId('customers-refresh'));
    fireEvent.click(screen.getByTestId('customers-clear-refresh'));
    expect(screen.getByTestId<HTMLInputElement>('customers-search').value).toBe('');
    expect(screen.queryByTestId('customer-row-ada')).toBeNull();
    expect(screen.getByTestId('customers-loading')).toBeTruthy();
    expect(screen.queryByTestId('customers-searching-line')).toBeNull();
    expect(classes(screen.getByTestId('customers-list'))).not.toContain('opacity-60');
    await debounce();
    expect(searchCustomersPage).toHaveBeenCalledExactlyOnceWith(context, '', { limit: CUSTOMERS_PAGE_SIZE, page: 1 });
  });

  it('keeps both pages and continues paging after a failed refresh, until a fresh answer replaces them', async () => {
    render(<CustomersScreen />);
    await debounce();
    searchCustomersPage.mockResolvedValueOnce({ customers: [{ id: 'nia', name: 'Nia' }], total: 1234 });
    await loadMore();
    const list = screen.getByTestId('customers-list');
    list.scrollTop = 500;

    searchCustomersPage.mockRejectedValueOnce(new CustomerServiceError('network', 'offline'));
    fireEvent.click(screen.getByTestId('customers-refresh'));
    await debounce();

    const toast = within(screen.getByTestId('customers-refresh-failed'));
    expect(toast.getByText("Couldn't refresh.")).toBeTruthy();
    expect(toast.getByText(NETWORK_ERROR_TEXT)).toBeTruthy();
    expect(screen.queryByTestId('customers-retry')).toBeNull();
    expect(screen.getByTestId('customers-list').scrollTop).toBe(500);
    for (const id of ['ada', 'grace', 'nia']) expect(screen.getByTestId('customer-row-' + id)).toBeTruthy();
    expect(count()).toBe(`Showing 3 of ${(1234).toLocaleString()}`);
    await loadMore();
    expect(searchCustomersPage).toHaveBeenLastCalledWith(context, '', { limit: CUSTOMERS_PAGE_SIZE, page: 3 });
    expect(screen.getByTestId('customers-refresh-failed')).toBeTruthy();
    fireEvent.click(screen.getByTestId('customers-refresh'));
    expect(screen.queryByTestId('customers-refresh-failed')).toBeNull();
    await debounce();
    expect(screen.queryByTestId('customer-row-nia')).toBeNull();
    expect(count()).toBe('Showing 2 of 120');
  });

  it.each(['new search', 'empty refresh'])('offers Retry with no rows or toast after a failed %s', async action => {
    if (action === 'empty refresh') searchCustomersPage.mockResolvedValueOnce({ customers: [], total: 0 });
    render(<CustomersScreen />);
    await debounce();
    searchCustomersPage.mockRejectedValueOnce(new Error('offline'));
    if (action === 'new search') typeQuery('new');
    else fireEvent.click(screen.getByTestId('customers-refresh'));
    await debounce();
    expect(screen.getByTestId('customers-retry')).toBeTruthy();
    expect(screen.queryAllByTestId(/^customer-row-/)).toHaveLength(0);
    expect(screen.queryByTestId('customers-refresh-failed')).toBeNull();
  });

  it('ignores a superseded refresh failure and reports a current 401 without a toast', async () => {
    render(<CustomersScreen />);
    await debounce();
    let reject!: (error: Error) => void;
    searchCustomersPage.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
    fireEvent.click(screen.getByTestId('customers-refresh'));
    await debounce();
    typeQuery('ada');
    await act(async () => { reject(new Error('offline')); });
    expect(screen.queryByTestId('customers-refresh-failed')).toBeNull();
    await debounce();
    searchCustomersPage.mockRejectedValueOnce(new ConnectorUnauthorizedError('expired', 401));
    fireEvent.click(screen.getByTestId('customers-refresh'));
    await debounce();
    expect(sessionState.reportUnauthorized).toHaveBeenCalledOnce();
    expect(screen.queryByTestId('customers-refresh-failed')).toBeNull();
  });

  it('shows the footer and refresh while a message shows', () => {
    render(<CustomersScreen />);
    expect(screen.getByLabelText(LOADING_CUSTOMERS_TEXT)).toBe(screen.getByTestId('customers-loading'));
    const footer = within(screen.getByTestId('customers-footer'));
    expect(footer.getByRole('button', { name: 'Refresh customers' })).toBe(footer.getByTestId('customers-refresh'));
    expect(footer.queryByTestId('customers-count')).toBeNull();
  });

  it('loads the first page on open with the store count', async () => {
    render(<CustomersScreen />);
    expect(screen.getByLabelText(LOADING_CUSTOMERS_TEXT)).toBe(screen.getByTestId('customers-loading'));
    expect(screen.queryByTestId('customers-empty-description')).toBeNull();
    await debounce();
    expect(searchCustomersPage).toHaveBeenCalledExactlyOnceWith(context, '', { limit: 50, page: 1 });
    expect(searchCustomers).not.toHaveBeenCalled();
    expect(screen.getAllByTestId(/^customer-row-/)).toEqual([screen.getByTestId('customer-row-ada'), screen.getByTestId('customer-row-grace')]);
    expect(count()).toBe('Showing 2 of 120');
  });

  it('retries the first page after a network failure', async () => {
    searchCustomersPage.mockRejectedValueOnce(new CustomerServiceError('network', 'offline'))
      .mockResolvedValueOnce({ customers: [ada] });
    render(<CustomersScreen />);
    await debounce();
    expect(screen.getByRole('alert').textContent).toBe(NETWORK_ERROR_TEXT);
    const retry = screen.getByRole('button', { name: 'Retry loading customers' });
    expect(retry).toBe(screen.getByTestId('customers-retry'));
    expect(retry.textContent).toBe('Retry');
    fireEvent.click(retry);
    expect(screen.queryByTestId('customers-retry')).toBeNull();
    expect(screen.getByLabelText(LOADING_CUSTOMERS_TEXT)).toBe(screen.getByTestId('customers-loading'));
    await debounce();
    expect(searchCustomersPage).toHaveBeenCalledTimes(2);
    expect(searchCustomersPage).toHaveBeenNthCalledWith(2, context, '', { limit: CUSTOMERS_PAGE_SIZE, page: 1 });
    expect(screen.getByTestId('customer-row-ada')).toBeTruthy();
    expect(screen.queryByTestId('customers-retry')).toBeNull();
  });

  it('says after 30 seconds that a store that never answers was not reached, and Retry reads again', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
    searchCustomersPage.mockImplementationOnce((context: SyncContext) => context.fetch!('https://store.test/admin/customers')
      .catch(() => { throw new CustomerServiceError('network', 'late'); })).mockResolvedValueOnce({ customers: [ada] });
    render(<CustomersScreen />);
    await debounce();
    await act(async () => { await vi.advanceTimersByTimeAsync(29_900); });
    expect(screen.getByTestId('customers-loading')).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(screen.getByRole('alert').textContent).toBe(NETWORK_ERROR_TEXT);
    fireEvent.click(screen.getByTestId('customers-retry'));
    await debounce();
    expect(screen.getByTestId('customer-row-ada')).toBeTruthy();
  });

  it.each([['', LOAD_ERROR_TEXT], ['  ', LOAD_ERROR_TEXT], ['ada', SEARCH_ERROR_TEXT]])('a refused first page and a refused refresh of “%s” say %s', async (query, text) => {
    const refused = new CustomerServiceError('server', 'HTTP 500', { status: 500 });
    searchCustomersPage.mockRejectedValueOnce(refused).mockResolvedValueOnce({ customers: [ada] }).mockRejectedValueOnce(refused);
    render(<CustomersScreen />);
    if (query) typeQuery(query);
    await debounce();
    expect(screen.getByRole('alert').textContent).toBe(text);
    fireEvent.click(screen.getByTestId('customers-retry'));
    await debounce();
    fireEvent.click(screen.getByTestId('customers-refresh'));
    await debounce();
    expect(screen.getByTestId('customer-row-ada')).toBeTruthy();
    expect(screen.getByTestId('customers-refresh-failed').textContent).toContain(text);
  });

  it('offers Retry again if the first page still fails', async () => {
    searchCustomersPage.mockRejectedValue(new Error('load failed'));
    render(<CustomersScreen />);
    await debounce();
    fireEvent.click(screen.getByTestId('customers-retry'));
    expect(screen.queryByTestId('customers-retry')).toBeNull();
    await debounce();
    expect(searchCustomersPage).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('customers-retry')).toBeTruthy();
  });

  describe('when the network returns', () => {
    async function network(view: ReturnType<typeof render>, online: boolean) {
      vi.mocked(useNetworkOnline).mockReturnValue(online);
      view.rerender(<CustomersScreen />);
      await debounce();
    }

    it.each([['opened offline', ''], ['lost its connection while open', 'ada']])('reads a failed list again once: %s', async (_, query) => {
      if (!query) vi.mocked(useNetworkOnline).mockReturnValue(false);
      searchCustomersPage.mockRejectedValueOnce(new CustomerServiceError('network', 'offline'));
      const view = render(<CustomersScreen />);
      if (query) typeQuery(query);
      await debounce();
      await network(view, false);
      expect(screen.getByTestId('customers-retry')).toBeTruthy();
      expect(searchCustomersPage).toHaveBeenCalledOnce();
      searchCustomersPage.mockRejectedValueOnce(new CustomerServiceError('network', 'offline'));
      await network(view, true);
      expect(searchCustomersPage).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('customers-retry')).toBeTruthy();
      await network(view, false);
      await network(view, true);
      expect(searchCustomersPage).toHaveBeenCalledTimes(3);
      expect(searchCustomersPage).toHaveBeenLastCalledWith(context, query, { limit: CUSTOMERS_PAGE_SIZE, page: 1 });
      expect(screen.getByTestId('customer-row-ada')).toBeTruthy();
    });

    it.each([null, 'customers-refresh'])('leaves a loaded list alone (failed after it: %s)', async (button) => {
      const view = render(<CustomersScreen />);
      await debounce();
      if (button) {
        searchCustomersPage.mockRejectedValueOnce(new Error('offline'));
        fireEvent.click(screen.getByTestId(button));
        await debounce();
      }
      await network(view, false);
      await network(view, true);
      expect(searchCustomersPage).toHaveBeenCalledTimes(button ? 2 : 1);
      expect(screen.getByTestId('customer-row-ada')).toBeTruthy();
    });

    /** Opens the list online, drops the connection and presses Load more. */
    async function nextPageOffline(answer: () => Promise<CustomerPage>) {
      const view = render(<CustomersScreen />);
      await debounce();
      await network(view, false);
      searchCustomersPage.mockImplementationOnce(answer);
      await loadMore();
      expect(searchCustomersPage).toHaveBeenCalledTimes(2);
      return view;
    }
    const offline = () => Promise.reject(new CustomerServiceError('network', 'offline'));

    it('reads a failed next page again once per return, and keeps the failure when that fails too', async () => {
      const view = await nextPageOffline(offline);
      expect(screen.getByRole('alert').textContent).toBe(NETWORK_ERROR_TEXT);
      searchCustomersPage.mockImplementationOnce(offline);
      await network(view, true);
      expect(searchCustomersPage).toHaveBeenCalledTimes(3);
      expect(screen.getByRole('alert').textContent).toBe(NETWORK_ERROR_TEXT);
      expect(screen.getByTestId('customers-load-more')).toBeTruthy();
      searchCustomersPage.mockResolvedValueOnce({ customers: [{ id: 'nia', name: 'Nia' }], total: 3 });
      await network(view, false);
      await network(view, true);
      expect(searchCustomersPage).toHaveBeenCalledTimes(4);
      expect(searchCustomersPage).toHaveBeenLastCalledWith(context, '', { limit: CUSTOMERS_PAGE_SIZE, page: 2 });
      expect(count()).toBe('Showing 3 of 3');
      expect(screen.getByTestId('customer-row-nia')).toBeTruthy();
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('does not repeat a next page refused because of the sign-in', async () => {
      const view = await nextPageOffline(() => Promise.reject(new ConnectorUnauthorizedError('expired', 401)));
      expect(sessionState.reportUnauthorized).toHaveBeenCalledOnce();
      await network(view, true);
      expect(searchCustomersPage).toHaveBeenCalledTimes(2);
    });

    it('leaves a next page alone that is still being read', async () => {
      const view = await nextPageOffline(() => new Promise(() => {}));
      await network(view, true);
      expect(searchCustomersPage).toHaveBeenCalledTimes(2);
    });

    it.each(['a search that failed after it', 'a search begun as the network returns'])('reads the first page alone: %s', async (when) => {
      const view = await nextPageOffline(offline);
      if (when.includes('failed')) {
        searchCustomersPage.mockImplementationOnce(offline);
        typeQuery('ada');
        await debounce();
        await network(view, true);
      } else {
        vi.mocked(useNetworkOnline).mockReturnValue(true); // The render of the new text sees the connection as well.
        typeQuery('ada');
        await debounce();
      }
      expect(searchCustomersPage.mock.calls.slice(2).map(([, text, { page }]) => [text, page]))
        .toStrictEqual(when.includes('failed') ? [['ada', 1], ['ada', 1]] : [['ada', 1]]);
      expect(screen.getByTestId('customer-row-ada')).toBeTruthy();
    });

    it.each([['reads', new CustomerServiceError('network', 'offline'), 2], ['does not read', new ConnectorUnauthorizedError('expired', 401), 1],
    ])('%s an opened customer again after: %s', async (_, error, reads) => {
      reading.enabled = true;
      params.customerId = 'ada';
      try {
        getCustomer.mockReset().mockRejectedValue(error);
        const view = render(<CustomersScreen />);
        await debounce();
        await network(view, false);
        expect(getCustomer).toHaveBeenCalledOnce();
        await network(view, true);
        expect(getCustomer).toHaveBeenCalledTimes(reads);
      } finally {
        reading.enabled = false;
        delete params.customerId;
      }
    });
  });

  it('does not offer Retry for an empty store', async () => {
    searchCustomersPage.mockResolvedValue({ customers: [] });
    render(<CustomersScreen />);
    await debounce();
    expect(screen.getByText(NO_CUSTOMERS_TEXT)).toBeTruthy();
    expect(screen.queryByTestId('customers-retry')).toBeNull();
  });

  it('keeps the count outside the scrolling rows and Load more inside', async () => {
    render(<CustomersScreen />);
    await debounce();
    const list = screen.getByTestId('customers-list');
    expect(list.contains(screen.getByTestId('customer-row-ada'))).toBe(true);
    expect(list.contains(screen.getByTestId('customers-load-more'))).toBe(true);
    expect(list.contains(screen.getByTestId('customers-count'))).toBe(false);
  });

  it('shows the empty store message without paging controls', async () => {
    searchCustomersPage.mockResolvedValue({ customers: [], total: 0 });
    render(<CustomersScreen />);
    await debounce();
    expect(screen.getByText(NO_CUSTOMERS_TEXT)).toBeTruthy();
    expect(screen.getByTestId('customers-empty-description').textContent).toBe('Customers you add, and anyone who buys from you, will appear here.');
    expect(count()).toBe('Showing 0 of 0');
    expect(screen.queryByTestId('customers-load-more')).toBeNull();
    typeQuery('nobody');
    await debounce();
    expect(screen.getByText(NO_MATCH_TEXT('nobody'))).toBeTruthy();
    fireEvent.click(screen.getByTestId('customers-clear-search'));
    await debounce();
    expect(screen.getByText(NO_CUSTOMERS_TEXT)).toBeTruthy();
    expect(screen.queryByTestId('customers-clear-search')).toBeNull();
  });

  describe('scrolling and searching with rows showing', () => {
    let list: HTMLElement;
    beforeEach(async () => {
      render(<><CustomersScreen /><PortalHost /></>);
      await debounce();
      list = screen.getByTestId('customers-list');
      Object.defineProperties(list, { offsetHeight: { value: 400 }, scrollHeight: { value: 1000 } });
    });

    it('requests page 2 once at 10% from the end and shows a loader until it arrives', async () => {
      let finish!: (page: CustomerPage) => void;
      searchCustomersPage.mockReturnValueOnce(new Promise<CustomerPage>((resolve) => { finish = resolve; }));
      fireEvent.scroll(list, { target: { scrollTop: 559 } });
      expect(searchCustomersPage).toHaveBeenCalledTimes(1);
      act(() => {
        vi.advanceTimersByTime(16);
        fireEvent.scroll(list, { target: { scrollTop: 560 } });
        expect(searchCustomersPage).toHaveBeenLastCalledWith(context, '', { limit: 50, page: 2 });
        vi.advanceTimersByTime(16);
        fireEvent.scroll(list, { target: { scrollTop: 561 } });
      });
      expect(within(list).getByTestId('customers-loading-more')).toBeTruthy();
      vi.advanceTimersByTime(16);
      fireEvent.scroll(list, { target: { scrollTop: 580 } });
      expect(searchCustomersPage).toHaveBeenCalledTimes(2);
      await act(async () => { finish({ customers: [{ id: 'nia', name: 'Nia' }], total: 3 }); });
      expect(screen.queryByTestId('customers-loading-more')).toBeNull();
      expect(screen.getByTestId('customer-row-nia')).toBeTruthy();
      vi.advanceTimersByTime(16);
      fireEvent.scroll(list, { target: { scrollTop: 600 } });
      expect(searchCustomersPage).toHaveBeenCalledTimes(2);
    });

    it('asks for page 2 again on a scroll after a failed refresh replaced the running page 2', async () => {
      searchCustomersPage.mockReturnValueOnce(new Promise<CustomerPage>(() => {}));
      fireEvent.scroll(list, { target: { scrollTop: 560 } });
      expect(searchCustomersPage).toHaveBeenLastCalledWith(context, '', { limit: 50, page: 2 });
      searchCustomersPage.mockRejectedValueOnce(new Error('offline'));
      fireEvent.click(screen.getByTestId('customers-refresh'));
      await debounce();
      expect(screen.getByTestId('customers-refresh-failed')).toBeTruthy();
      expect(searchCustomersPage).toHaveBeenCalledTimes(3);
      vi.advanceTimersByTime(16);
      await act(async () => { fireEvent.scroll(list, { target: { scrollTop: 580 } }); });
      expect(searchCustomersPage).toHaveBeenCalledTimes(4);
      expect(searchCustomersPage).toHaveBeenLastCalledWith(context, '', { limit: 50, page: 2 });
    });

    it('drops the rows of the old text when Refresh is pressed right after typing and fails', async () => {
      typeQuery('new');
      searchCustomersPage.mockRejectedValueOnce(new Error('offline'));
      fireEvent.click(screen.getByTestId('customers-refresh'));
      await debounce();
      expect(searchCustomersPage).toHaveBeenLastCalledWith(context, 'new', { limit: 50, page: 1 });
      expect(screen.getByTestId('customers-retry')).toBeTruthy();
      expect(screen.queryAllByTestId(/^customer-row-/)).toHaveLength(0);
      expect(screen.queryByTestId('customers-refresh-failed')).toBeNull();
    });

    it('waits for Load more after a failure, then loads page 3 only on a downward scroll', async () => {
      searchCustomersPage.mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValueOnce({ customers: [{ id: 'nia', name: 'Nia' }], total: 4 })
        .mockResolvedValueOnce({ customers: [{ id: 'jo', name: 'Jo' }], total: 4 });
      await act(async () => { fireEvent.scroll(list, { target: { scrollTop: 570 } }); });
      expect(screen.getByRole('alert').textContent).toBe(LOAD_ERROR_TEXT);
      vi.advanceTimersByTime(16);
      fireEvent.scroll(list, { target: { scrollTop: 590 } });
      expect(searchCustomersPage).toHaveBeenCalledTimes(2);
      await loadMore();
      expect(searchCustomersPage).toHaveBeenNthCalledWith(3, context, '', { limit: 50, page: 2 });
      expect(screen.getByTestId('customer-row-nia')).toBeTruthy();
      vi.advanceTimersByTime(16);
      fireEvent.scroll(list, { target: { scrollTop: 580 } });
      expect(searchCustomersPage).toHaveBeenCalledTimes(3);
      vi.advanceTimersByTime(16);
      await act(async () => { fireEvent.scroll(list, { target: { scrollTop: 600 } }); });
      expect(searchCustomersPage).toHaveBeenNthCalledWith(4, context, '', { limit: 50, page: 3 });
      expect(count()).toBe('Showing 4 of 4');
    });

    it('dims rows immediately and keeps them openable without paging until the answer', async () => {
      let finish!: (page: CustomerPage) => void;
      searchCustomersPage.mockReturnValueOnce(new Promise<CustomerPage>((resolve) => { finish = resolve; }));
      typeQuery('nia');
      expect(classes(screen.getByTestId('customers-searching-line'))).toEqual(['h-0.5', 'bg-primary']);
      expect(classes(list)).toContain('opacity-60');
      expect(screen.getByTestId('customers-load-more').getAttribute('aria-disabled')).toBe('true');
      await loadMore();
      fireEvent.scroll(list, { target: { scrollTop: 570 } });
      expect(searchCustomersPage).toHaveBeenCalledTimes(1);
      await debounce();
      fireEvent.scroll(list, { target: { scrollTop: 600 } });
      expect(searchCustomersPage).toHaveBeenCalledTimes(2);
      expect(screen.queryByTestId('customers-loading-more')).toBeNull();
      expect(screen.getByTestId('customers-searching-line')).toBeTruthy();
      fireEvent.click(screen.getByTestId('customer-row-ada'));
      expect(screen.getByText('Edit Ada Lovelace')).toBeTruthy();
      fireEvent.click(screen.getByTestId('customer-editor-x'));
      await act(async () => { finish({ customers: [{ id: 'nia', name: 'Nia' }], total: 1 }); });
      expect(screen.getAllByTestId(/^customer-row-/)).toEqual([screen.getByTestId('customer-row-nia')]);
      expect(screen.queryByTestId('customers-searching-line')).toBeNull();
      expect(classes(list)).not.toContain('opacity-60');
    });

    it.each(['no match', 'failure', 'unauthorized'])('ends the pending search on %s', async (answer) => {
      if (answer === 'no match') searchCustomersPage.mockResolvedValueOnce({ customers: [], total: 0 });
      else searchCustomersPage.mockRejectedValueOnce(answer === 'failure' ? new Error('failed') : new ConnectorUnauthorizedError('expired', 401));
      typeQuery('nobody');
      expect(screen.getByTestId('customer-row-ada')).toBeTruthy();
      expect(screen.getByTestId('customers-searching-line')).toBeTruthy();
      await debounce();
      expect(screen.queryByTestId('customers-searching-line')).toBeNull();
      expect(screen.queryByTestId('customer-row-ada')).toBeNull();
      if (answer === 'no match') expect(screen.getByTestId('customers-no-match').textContent).toBe(NO_MATCH_TEXT('nobody'));
      else if (answer === 'failure') expect(screen.getByRole('alert').textContent).toBe(SEARCH_ERROR_TEXT);
      else expect(sessionState.reportUnauthorized).toHaveBeenCalledExactlyOnceWith();
    });

    it('ignores a late first search and keeps the line until the second answers', async () => {
      let first!: (page: CustomerPage) => void;
      let second!: (page: CustomerPage) => void;
      searchCustomersPage.mockReturnValueOnce(new Promise<CustomerPage>((resolve) => { first = resolve; }))
        .mockReturnValueOnce(new Promise<CustomerPage>((resolve) => { second = resolve; }));
      typeQuery('a');
      await debounce();
      typeQuery('ada');
      await debounce();
      await act(async () => { first({ customers: [], total: 0 }); });
      expect(screen.getByTestId('customer-row-grace')).toBeTruthy();
      expect(screen.getByTestId('customers-searching-line')).toBeTruthy();
      await act(async () => { second({ customers: [ada], total: 1 }); });
      expect(screen.getAllByTestId(/^customer-row-/)).toEqual([screen.getByTestId('customer-row-ada')]);
      expect(screen.queryByTestId('customers-searching-line')).toBeNull();
    });
  });

  it('replaces rows for a trimmed query and appends only new IDs on each page', async () => {
    render(<CustomersScreen />);
    await debounce();
    const matches = ['ann', 'anna', 'anne', 'annie'].map((id) => ({ id, name: id }));
    searchCustomersPage.mockResolvedValueOnce({ customers: matches.slice(0, 2), total: 120 });
    typeQuery(' ann ');
    expect(screen.getAllByTestId(/^customer-row-/)).toEqual([screen.getByTestId('customer-row-ada'), screen.getByTestId('customer-row-grace')]);
    expect(screen.getByTestId('customers-searching-line')).toBeTruthy();
    await debounce();
    expect(searchCustomersPage).toHaveBeenLastCalledWith(context, 'ann', { limit: 50, page: 1 });
    expect(screen.queryByTestId('customer-row-ada')).toBeNull();
    expect(screen.queryByTestId('customer-row-grace')).toBeNull();
    expect(count()).toBe('Showing 2 of 120');
    let resolvePage!: (page: CustomerPage) => void;
    searchCustomersPage.mockReturnValueOnce(new Promise<CustomerPage>((resolve) => { resolvePage = resolve; }));
    await loadMore();
    expect(searchCustomersPage).toHaveBeenLastCalledWith(context, 'ann', { limit: 50, page: 2 });
    expect(screen.getByTestId('customers-load-more').getAttribute('aria-disabled')).toBe('true');
    await act(async () => { resolvePage({ customers: matches.slice(1), total: 120 }); });
    expect(screen.getAllByTestId(/^customer-row-/)).toEqual(matches.map(({ id }) => screen.getByTestId(`customer-row-${id}`)));
    expect(count()).toBe('Showing 4 of 120');
  });

  it('advances through three pages after two Load more presses', async () => {
    const customers = ['ada', 'grace', 'ann', 'nia', 'jo', 'sam'].map((id) => ({ id, name: id }));
    searchCustomersPage.mockResolvedValueOnce({ customers: customers.slice(0, 2), total: 6 })
      .mockResolvedValueOnce({ customers: customers.slice(2, 4), total: 6 })
      .mockResolvedValueOnce({ customers: customers.slice(4), total: 6 });
    render(<CustomersScreen />);
    await debounce();
    await loadMore();
    await loadMore();
    expect(searchCustomersPage.mock.calls).toEqual([1, 2, 3].map((page) => [context, '', { limit: 50, page }]));
    expect(screen.getAllByTestId(/^customer-row-/)).toEqual(customers.map(({ id }) => screen.getByTestId(`customer-row-${id}`)));
    expect(count()).toBe('Showing 6 of 6');
    expect(screen.queryByTestId('customers-load-more')).toBeNull();
  });

  it('discards an older answer after a typed query resolves', async () => {
    let resolveOpen!: (page: CustomerPage) => void;
    searchCustomersPage.mockReturnValueOnce(new Promise<CustomerPage>((resolve) => { resolveOpen = resolve; }))
      .mockResolvedValueOnce({ customers: [grace], total: 1 });
    render(<CustomersScreen />);
    await debounce();
    typeQuery('grace');
    await debounce();
    await act(async () => { resolveOpen(firstPage); });
    expect(screen.queryByTestId('customer-row-ada')).toBeNull();
    expect(screen.getByTestId('customer-row-grace')).toBeTruthy();
    expect(count()).toBe('Showing 1 of 1');
    expect(screen.queryByTestId('customers-load-more')).toBeNull();
  });

  it('discards an in-flight Load more answer when the query changes', async () => {
    render(<CustomersScreen />);
    await debounce();
    let resolveMore!: (page: CustomerPage) => void;
    searchCustomersPage.mockReturnValueOnce(new Promise<CustomerPage>((resolve) => { resolveMore = resolve; }))
      .mockResolvedValueOnce({ customers: [grace], total: 1 });
    await loadMore();
    typeQuery('grace');
    await debounce();
    await act(async () => { resolveMore({ customers: [ada], total: 120 }); });
    expect(screen.queryByTestId('customer-row-ada')).toBeNull();
    expect(count()).toBe('Showing 1 of 1');
  });

  it('keeps the rows and retries the same page after a network failure', async () => {
    searchCustomersPage.mockResolvedValueOnce({ customers: [ada], total: 2 })
      .mockRejectedValueOnce(new CustomerServiceError('network', 'offline'))
      .mockResolvedValueOnce({ customers: [grace], total: 2 });
    render(<CustomersScreen />);
    await debounce();
    await loadMore();
    expect(screen.getByRole('alert').textContent).toBe(NETWORK_ERROR_TEXT);
    expect(screen.getByTestId('customer-row-ada')).toBeTruthy();
    expect(count()).toBe('Showing 1 of 2');
    await loadMore();
    for (const call of [2, 3]) expect(searchCustomersPage).toHaveBeenNthCalledWith(call, context, '', { limit: 50, page: 2 });
    expect(screen.getByTestId('customer-row-grace')).toBeTruthy();
    expect(count()).toBe('Showing 2 of 2');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByTestId('customers-load-more')).toBeNull();
  });

  it('reports an unauthorized answer on open', async () => {
    searchCustomersPage.mockRejectedValue(new ConnectorUnauthorizedError('expired', 401));
    render(<CustomersScreen />);
    await debounce();
    expect(sessionState.reportUnauthorized).toHaveBeenCalledExactlyOnceWith();
  });

  it('shows rows without paging controls when the store omits its count', async () => {
    searchCustomersPage.mockResolvedValue({ customers: [ada] });
    render(<CustomersScreen />);
    await debounce();
    expect(screen.getByTestId('customer-row-ada')).toBeTruthy();
    expect(screen.queryByTestId('customers-count')).toBeNull();
    expect(screen.queryByTestId('customers-load-more')).toBeNull();
  });

  it('raises the total when adding a customer and skips that ID on the next page', async () => {
    render(<><CustomersScreen /><PortalHost /></>);
    await debounce();
    fireEvent.click(screen.getByTestId('customers-add'));
    changeField('email@example.com', 'new@example.com');
    changeField('First name', 'Nia');
    await saveCustomer();
    expect(count()).toBe('Showing 3 of 121');
    searchCustomersPage.mockResolvedValueOnce({ customers: [{ id: 'nia', name: 'Nia' }], total: 121 });
    await loadMore();
    expect(screen.getAllByTestId('customer-row-nia')).toHaveLength(1);
    expect(count()).toBe('Showing 3 of 121');
  });
});

describe('a save on a customer the store refuses with 404', () => {
  const grace = { id: 'grace', name: 'Grace Hopper' };
  const refusal = 'Customer with id: ada was not found';
  const refused = (status?: number, code: 'invalid' | 'server' | 'network' = 'invalid') => new CustomerServiceError(code, refusal, { status });
  const count = () => screen.getByTestId('customers-count').textContent;
  const alert = () => within(screen.getByTestId('customer-editor')).queryByRole('alert')?.textContent;
  const typed = () => (screen.getByPlaceholderText('Phone number') as HTMLInputElement).value;
  beforeEach(() => {
    paging.enabled = reading.enabled = true;
    searchCustomersPage.mockReset().mockResolvedValue({ customers: [ada, grace], total: 120 });
    updateCustomer.mockRejectedValue(refused(404));
    getCustomer.mockReset().mockResolvedValue(null);
  });
  afterEach(() => { paging.enabled = reading.enabled = false; });
  async function save(query = '') {
    render(<><CustomersScreen /><PortalHost /></>);
    if (query) typeQuery(query);
    await debounce();
    fireEvent.click(screen.getByTestId('customer-row-ada'));
    changeField('Phone number', '+44 2');
    await saveCustomer();
  }

  it.each(['invalid', 'server'] as const)('says the customer is gone and drops the row once (code %s)', async (code) => {
    updateCustomer.mockRejectedValue(refused(404, code));
    await save();
    for (const reads of [1, 2]) {
      expect(getCustomer).toHaveBeenCalledTimes(reads);
      expect(getCustomer).toHaveBeenLastCalledWith(writeContext, 'ada');
      expect([alert(), typed()]).toEqual([CUSTOMER_GONE, '+44 2']);
      expect(screen.queryByTestId('customer-row-ada')).toBeNull();
      expect(screen.getByTestId('customer-row-grace')).toBeTruthy();
      expect(count()).toBe('Showing 1 of 119');
      if (reads === 1) await saveCustomer();
    }
    expect(updateCustomer).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('customer-saved-toast')).toBeNull();
  });

  it('says there are no customers when the only row goes', async () => {
    searchCustomersPage.mockResolvedValue({ customers: [ada], total: 1 });
    await save();
    expect(screen.getByText(NO_CUSTOMERS_TEXT)).toBeTruthy();
    expect(count()).toBe('Showing 0 of 0');
  });

  it('says that no customer matches when the only match goes', async () => {
    searchCustomersPage.mockResolvedValue({ customers: [ada], total: 1 });
    await save('ada');
    expect(screen.getByTestId('customers-no-match').textContent).toBe(NO_MATCH_TEXT('ada'));
    expect(screen.queryByText(NO_CUSTOMERS_TEXT)).toBeNull();
  });

  it('asks the list again when it was being read, and does not show the row of the old answer', async () => {
    const old = Promise.withResolvers<CustomerPage>();
    render(<><CustomersScreen /><PortalHost /></>);
    await debounce();
    searchCustomersPage.mockReturnValueOnce(old.promise).mockResolvedValue({ customers: [grace], total: 119 });
    fireEvent.click(screen.getByTestId('customers-refresh'));
    await debounce();
    fireEvent.click(screen.getByTestId('customer-row-ada'));
    changeField('Phone number', '+44 2');
    await saveCustomer();
    await act(async () => { old.resolve({ customers: [ada, grace], total: 120 }); });
    expect(screen.queryByTestId('customer-row-ada')).toBeNull();
    await debounce();
    expect(count()).toBe('Showing 1 of 119');
  });

  it.each([
    ['the customer is still there', async () => ada, 0], ['the read fails', async () => { throw new Error('offline'); }, 0],
    ['the read is forbidden', async () => { throw new ConnectorUnauthorizedError('no', 403); }, 0],
    ['the read is a 401', async () => { throw new ConnectorUnauthorizedError('expired', 401); }, 1],
  ] as const)('keeps the row when %s', async (_case, read, signedOut) => {
    getCustomer.mockImplementation(read);
    await save();
    expect(alert()).toBe(signedOut ? undefined : refusal);
    expect(sessionState.reportUnauthorized).toHaveBeenCalledTimes(signedOut);
    expect(screen.getByTestId('customer-row-ada')).toBeTruthy();
    expect([count(), typed()]).toEqual(['Showing 2 of 120', '+44 2']);
  });

  it.each([[refused(400), refusal], [refused(409, 'server'), CUSTOMER_SAVE_FAILED], [refused(500, 'server'), CUSTOMER_SAVE_FAILED],
    [refused(undefined, 'network'), NETWORK_ERROR_TEXT]])('reads nothing after another refusal (%#)', async (error, text) => {
    updateCustomer.mockRejectedValue(error);
    await save();
    expect(getCustomer).not.toHaveBeenCalled();
    expect(alert()).toBe(text);
    expect(screen.getByTestId('customer-row-ada')).toBeTruthy();
  });

  it("shows the store's words when the connector cannot read one customer", async () => {
    reading.enabled = false;
    await save();
    expect([alert(), count()]).toEqual([refusal, 'Showing 2 of 120']);
  });

  it('drops the row without a message when the form was closed before the answer', async () => {
    const read = Promise.withResolvers<null>();
    getCustomer.mockReturnValue(read.promise);
    await save();
    fireEvent.click(screen.getByTestId('customer-editor-x'));
    fireEvent.click(screen.getByTestId('customer-discard-confirm'));
    expect(count()).toBe('Showing 2 of 120');
    await act(async () => { read.resolve(null); });
    expect(count()).toBe('Showing 1 of 119');
    expect([screen.queryByTestId('customer-editor'), screen.queryByText(CUSTOMER_GONE), screen.queryByRole('alert')]).toEqual([null, null, null]);
  });
});

describe('the header', () => {
  it('on a wide window there is no title bar; the main landmark is named Customers', () => {
    setWindowWidth(1440, 900);
    render(<AppFrame signedIn><CustomersScreen /></AppFrame>);
    const header = screen.getByTestId('header-left');
    expect(header.dataset.headerShown).toBe('false');
    expect(header.dataset.title).toBe('Customers');
    expect(screen.queryByTestId('frame-menu')).toBeNull();
    const main = screen.getByRole('main', { name: 'Customers' });
    for (const control of [screen.getByTestId('customers-search'), screen.getByTestId('customers-add'),
      screen.getByRole('button', { name: 'Customer settings' })]) expect(main.contains(control)).toBe(true);
  });

  it('on a phone the header stays, with the frame\'s Menu', () => {
    setWindowWidth(390, 844);
    render(<AppFrame signedIn><CustomersScreen /></AppFrame>);
    const header = screen.getByTestId('header-left');
    expect(header.dataset.headerShown).toBe('true');
    expect(header.contains(screen.getByTestId('frame-menu'))).toBe(true);
  });
  it('the account avatar ends the search row on a wide window and is the header\'s right button on a phone (row 14a)', () => {
    const open = vi.fn();
    const mountFramed = () => render(<AppFrame signedIn><AccountPublisher open={open} /><CustomersScreen /></AppFrame>);
    setWindowWidth(1440, 900);
    const { unmount } = mountFramed();
    const avatar = screen.getByTestId('area-user-menu');
    expect(screen.getByRole('main', { name: 'Customers' }).contains(avatar)).toBe(true);
    expect(avatar.parentElement!.contains(screen.getByTestId('customers-search'))).toBe(true);
    expect(avatar.parentElement!.lastElementChild).toBe(avatar);
    fireEvent.click(avatar);
    expect(open).toHaveBeenCalledOnce();
    unmount();
    setWindowWidth(390, 844);
    mountFramed();
    const phoneAvatar = screen.getByTestId('area-user-menu');
    expect(screen.getByRole('main', { name: 'Customers' }).contains(phoneAvatar)).toBe(false);
    expect(screen.getByTestId('header-right').contains(phoneAvatar)).toBe(true);
  });

});

describe("the browser's Back", () => {
  const address = () => window.location.pathname + window.location.search;
  // Longer than the browser needs, so a step too many shows as well.
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 40)); });
  const back = async () => { window.history.back(); await settle(); };
  const name = () => (screen.getByPlaceholderText('First name') as HTMLInputElement).value;
  const press = (testID: string) => fireEvent.click(screen.getByTestId(testID));
  const closed = () => [address(), screen.queryByTestId('customer-editor'), screen.queryByTestId('customer-discard')];
  beforeEach(() => {
    vi.useRealTimers(); // The browser's own moves do not wait for the fake ones.
    window.history.pushState({ id: 'sale' }, '', '/');
    window.history.pushState({ id: 'customers' }, '', '/customers');
    // The router writes the address a moment after the press.
    vi.mocked(router.setParams).mockImplementation((params) => queueMicrotask(() => {
      const id = (params as { customerId?: string }).customerId;
      window.history.replaceState({ id: 'customers' }, '', id ? `/customers?customerId=${id}` : '/customers');
    }));
    searchCustomers.mockResolvedValue([ada]);
  });
  afterEach(() => { cleanup(); vi.mocked(router.setParams).mockReset(); vi.restoreAllMocks(); window.history.replaceState(null, '', '/'); });

  async function open(form: 'existing' | 'new') {
    render(<><CustomersScreen /><PortalHost /></>);
    if (form === 'new') return press('customers-add');
    typeQuery('ada');
    fireEvent.click(await screen.findByTestId('customer-row-ada'));
    await settle();
  }

  it.each([{ row: 'B8', form: 'existing', at: '/customers?customerId=ada' }, { row: 'B10', form: 'new', at: '/customers' },
  ] as const)('$row asks over a changed $form customer and keeps the text; Discard closes for good', async ({ form, at }) => {
    await open(form);
    changeField('First name', 'Augusta');
    const asks = async () => {
      await back();
      expect(screen.getByTestId('customer-discard').textContent).toContain('Discard changes?');
      expect([address(), name()]).toStrictEqual([at, 'Augusta']);
    };
    await asks();
    await asks();
    press('customer-discard-cancel');
    await asks();
    press('customer-discard-confirm');
    await settle();
    expect(closed()).toStrictEqual(['/customers', null, null]);
    await back();
    expect(address()).toBe('/');
  });

  it('B9 a saved customer closes to the list and does not open again', async () => {
    await open('existing');
    changeField('First name', 'Augusta');
    await saveCustomer();
    await settle();
    expect(updateCustomer).toHaveBeenCalledOnce();
    expect(closed()).toStrictEqual(['/customers', null, null]);
    await back();
    expect(address()).toBe('/');
  });

  it('B11 Back closes a new customer with nothing typed, with one step whatever was typed and taken away', async () => {
    const push = vi.spyOn(window.history, 'pushState');
    await open('new');
    expect(push).toHaveBeenCalledTimes(1);
    for (const text of ['Nia', '']) {
      changeField('First name', text);
      await settle();
    }
    expect(push).toHaveBeenCalledTimes(1);
    await back();
    expect(closed()).toStrictEqual(['/customers', null, null]);
    await back();
    expect(address()).toBe('/');
  });

  it.each(['customer-cancel', 'customer-editor-x'])('B12 %s on an untouched new customer leaves no step', async (button) => {
    await open('new');
    press(button);
    await settle();
    expect(closed()).toStrictEqual(['/customers', null, null]);
    await back();
    expect(address()).toBe('/');
  });
});
