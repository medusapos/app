// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { PortalHost } from '@tallyui/primitives';
import { ConnectorUnauthorizedError, type Customer } from '@tallyui/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import CustomersScreen from '../components/customers-screen';
import { CUSTOMER_GONE, CUSTOMER_LOAD_FAILED, CUSTOMER_LOADING } from '../components/customer-address-dialog';
import { useAddressStep } from '../lib/use-address-step';
import { useNetworkOnline } from '../lib/use-network-online';
import { setWindowWidth } from './window-width';

const { params, setParams, getCustomer, searchCustomersPage, updateCustomer, reportUnauthorized } = vi.hoisted(() => ({
  params: { customerId: undefined as string | string[] | undefined },
  setParams: vi.fn(), getCustomer: vi.fn(), searchCustomersPage: vi.fn(), updateCustomer: vi.fn(), reportUnauthorized: vi.fn(),
}));
vi.mock('expo-router', () => ({
  Redirect: () => null, Stack: { Screen: () => null }, usePathname: () => '/customers',
  useLocalSearchParams: () => params, router: { setParams, replace: vi.fn(), push: vi.fn(), dismissTo: vi.fn() },
}));
vi.mock('../lib/pos-connector', () => ({
  createPosConnector: () => ({ id: 'medusa', searchCustomers: vi.fn(), searchCustomersPage, getCustomer, updateCustomer, createCustomer: vi.fn() }),
  authHeaders: () => ({ Authorization: 'Bearer t' }),
}));
vi.mock('../lib/session-context', () => ({ useSession: () => ({
  session: { baseUrl: 'https://store.test', email: 'admin@store.test', token: 't' }, reportUnauthorized,
}) }));
vi.mock('../lib/use-network-online', () => ({ useNetworkOnline: vi.fn(() => true) }));
vi.mock('../lib/use-address-step', () => ({ useAddressStep: vi.fn(), useOverlayStep: vi.fn() }));
const step = { open: vi.fn(), close: vi.fn(), leave: vi.fn() };
const stepOptions = () => vi.mocked(useAddressStep).mock.lastCall![0];
const reportStep = (customerId?: string) => act(async () => {
  stepOptions().onStep(customerId ? { customerId } : null);
});

const ada = { id: 'ada', name: 'Ada Lovelace', firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com' };
const nia = { id: 'c9', name: 'Nia', firstName: 'Nia', email: 'nia@example.com' };
const context = { connectorId: 'medusa', baseUrl: 'https://store.test', headers: { Authorization: 'Bearer t' } };
const readContext = { ...context, fetch: expect.any(Function) };
beforeEach(() => {
  setWindowWidth(1024, 768);
  vi.useFakeTimers();
  vi.mocked(useNetworkOnline).mockReturnValue(true);
  vi.mocked(useAddressStep).mockReturnValue(step);
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ customer: { addresses: [] } }) })));
  setParams.mockImplementation((next) => Object.assign(params, next));
  searchCustomersPage.mockResolvedValue({ customers: [ada], total: 1 });
  getCustomer.mockResolvedValue(nia);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

function mount(customerId?: string | string[]) {
  params.customerId = customerId;
  return render(<><CustomersScreen /><PortalHost /></>);
}
const loadList = () => act(async () => { await vi.advanceTimersByTimeAsync(250); });
const close = () => fireEvent.click(screen.getByTestId('customer-editor-x'));

describe('Customers reload', () => {
  it('puts a pressed row in the address without reloading it and clears it on ✕', async () => {
    mount();
    await loadList();
    await act(async () => { fireEvent.click(screen.getByTestId('customer-row-ada')); });
    expect(setParams).toHaveBeenCalledExactlyOnceWith({ customerId: 'ada' });
    expect(step.open).toHaveBeenCalledOnce();
    expect(step.open.mock.invocationCallOrder[0]).toBeLessThan(setParams.mock.invocationCallOrder[0]);
    expect(getCustomer).not.toHaveBeenCalled();
    close();
    expect(setParams.mock.calls).toStrictEqual([[{ customerId: 'ada' }], [{ customerId: undefined }]]);
    expect(step.close).toHaveBeenCalledOnce();
    expect(step.close.mock.invocationCallOrder[0]).toBeGreaterThan(setParams.mock.invocationCallOrder[1]);
    expect(screen.queryByTestId('customer-editor')).toBeNull();
  });

  it('clears the address after saving a restored customer and updates the row and toast', async () => {
    getCustomer.mockResolvedValue(ada);
    updateCustomer.mockResolvedValue({ ...ada, phone: '+44 2' });
    mount('ada');
    await loadList();
    fireEvent.change(screen.getByPlaceholderText('Phone number'), { target: { value: '+44 2' } });
    await act(async () => { fireEvent.click(screen.getByTestId('customer-save')); });
    expect(updateCustomer).toHaveBeenCalledExactlyOnceWith(context, 'ada', { phone: '+44 2' });
    expect(step.close).toHaveBeenCalledOnce();
    expect(setParams.mock.calls).toStrictEqual([[{ customerId: undefined }]]);
    expect(screen.queryByTestId('customer-editor')).toBeNull();
    expect(screen.getByLabelText('Ada Lovelace, ada@example.com, +44 2')).toBeTruthy();
    expect(screen.getByTestId('customer-saved-toast').textContent).toContain('Ada Lovelace saved');
  });

  it('leaves the address alone when opening and closing Add Customer', () => {
    mount();
    fireEvent.click(screen.getByTestId('customers-add'));
    expect(stepOptions().open).toBe(false);
    close();
    expect(screen.queryByTestId('customer-editor')).toBeNull();
    expect(setParams).not.toHaveBeenCalled();
    expect(step.open).not.toHaveBeenCalled();
    expect(step.close).not.toHaveBeenCalled();
  });

  it.each(['saved', 'failed'])('handles a %s update while the discard question is open', async (outcome) => {
    const saved = Promise.withResolvers<Customer>();
    updateCustomer.mockReturnValueOnce(saved.promise);
    mount();
    await loadList();
    fireEvent.click(screen.getByTestId('customer-row-ada'));
    fireEvent.change(screen.getByPlaceholderText('Phone number'), { target: { value: '+44 2' } });
    await act(async () => { fireEvent.click(screen.getByTestId('customer-save')); });
    close();
    expect(screen.getByTestId('customer-discard')).toBeTruthy();
    expect(step.close).not.toHaveBeenCalled();
    if (outcome === 'saved') {
      await act(async () => { saved.resolve({ ...ada, phone: '+44 2' }); });
      expect(screen.queryByTestId('customer-discard')).toBeNull();
      expect(screen.queryByTestId('customer-editor')).toBeNull();
      expect(step.close).toHaveBeenCalledOnce();
      expect(screen.getByLabelText('Ada Lovelace, ada@example.com, +44 2')).toBeTruthy();
    } else {
      await act(async () => { saved.reject(new Error('offline')); });
      expect(screen.getByTestId('customer-discard')).toBeTruthy();
      fireEvent.click(screen.getByTestId('customer-discard-cancel'));
      expect(screen.queryByTestId('customer-discard')).toBeNull();
      expect(within(screen.getByTestId('customer-editor')).getByRole('alert').textContent).toBe("Couldn't save the customer. Try again.");
      expect(screen.getByDisplayValue('+44 2')).toBeTruthy();
      expect(step.close).not.toHaveBeenCalled();
    }
    expect(updateCustomer).toHaveBeenCalledExactlyOnceWith(context, ada.id, { phone: '+44 2' });
  });

  it.each([false, true])('Back ends a pending save’s opening (Grace opened afterwards: %s)', async (openGrace) => {
    const grace = { id: 'grace', name: 'Grace Hopper', firstName: 'Grace', lastName: 'Hopper', email: 'grace@example.com' };
    const saved = Promise.withResolvers<Customer>();
    searchCustomersPage.mockResolvedValue({ customers: [ada, grace], total: 2 });
    updateCustomer.mockReturnValueOnce(saved.promise);
    mount();
    await loadList();
    fireEvent.click(screen.getByTestId('customer-row-ada'));
    fireEvent.change(screen.getByPlaceholderText('Phone number'), { target: { value: '+44 2' } });
    await act(async () => { fireEvent.click(screen.getByTestId('customer-save')); });
    expect(updateCustomer).toHaveBeenCalledExactlyOnceWith(context, ada.id, { phone: '+44 2' });
    await reportStep();
    expect(screen.queryByTestId('customer-editor')).toBeNull();
    if (openGrace) {
      fireEvent.click(screen.getByTestId('customer-row-grace'));
      fireEvent.change(screen.getByPlaceholderText('Phone number'), { target: { value: '+44 3' } });
    }
    await act(async () => { saved.resolve({ ...ada, phone: '+44 2' }); });
    expect(screen.getByLabelText('Ada Lovelace, ada@example.com, +44 2')).toBeTruthy();
    expect(screen.getByTestId('customer-saved-toast').textContent).toContain('Ada Lovelace saved');
    expect(step.close).not.toHaveBeenCalled();
    expect(setParams).toHaveBeenCalledTimes(openGrace ? 2 : 1);
    if (openGrace) {
      const editor = within(screen.getByTestId('customer-editor'));
      expect(editor.getByDisplayValue(grace.email)).toBeTruthy();
      expect(editor.getByDisplayValue('+44 3')).toBeTruthy();
    }
  });

  it('Back drops the pending restore, even when its address was reported twice', async () => {
    const read = Promise.withResolvers<Customer>();
    getCustomer.mockReturnValue(read.promise);
    mount('ada');
    expect(stepOptions().open).toBe(true);
    await reportStep('ada');
    expect(getCustomer).toHaveBeenCalledExactlyOnceWith(readContext, ada.id);
    await reportStep();
    expect(screen.queryByTestId('customer-editor')).toBeNull();
    await act(async () => { read.resolve(ada); });
    expect(screen.queryByTestId('customer-editor')).toBeNull();
    expect(step.close).not.toHaveBeenCalled();
    expect(setParams).not.toHaveBeenCalled();
  });

  it('keeps unsaved text when the address names the customer already open', async () => {
    mount();
    await loadList();
    fireEvent.click(screen.getByTestId('customer-row-ada'));
    expect(stepOptions()).toMatchObject({ open: true, path: '/customers', active: true, keys: ['customerId'] });
    fireEvent.change(screen.getByPlaceholderText('First name'), { target: { value: 'Augusta' } });
    await reportStep('ada');
    expect(screen.getByDisplayValue('Augusta')).toBeTruthy();
    expect(getCustomer).not.toHaveBeenCalled();
  });

  it('Forward replaces Add Customer with a fresh read of Ada and keeps the loaded list', async () => {
    getCustomer.mockResolvedValue({ ...ada, phone: '+44 2' });
    mount();
    await loadList();
    fireEvent.click(screen.getByTestId('customer-row-ada'));
    await reportStep();
    fireEvent.click(screen.getByTestId('customers-add'));
    fireEvent.change(screen.getByPlaceholderText('First name'), { target: { value: 'Draft' } });
    await reportStep('ada');
    expect(getCustomer).toHaveBeenCalledExactlyOnceWith(readContext, ada.id);
    expect(screen.getByRole('heading', { name: 'Edit Ada Lovelace' })).toBeTruthy();
    expect(screen.getByDisplayValue('+44 2')).toBeTruthy();
    expect(screen.queryByDisplayValue('Draft')).toBeNull();
    await loadList();
    expect(searchCustomersPage).toHaveBeenCalledOnce();
    expect(setParams).toHaveBeenCalledExactlyOnceWith({ customerId: ada.id });
  });

  it('loads the initial customer independently of the list, then shows the editor and loads addresses', async () => {
    let resolve!: (customer: Customer) => void;
    getCustomer.mockReturnValue(new Promise<Customer>((done) => { resolve = done; }));
    mount('c9');
    const sheet = within(screen.getByTestId('customer-editor'));
    expect(sheet.getByRole('heading', { name: 'Edit Customer' })).toBeTruthy();
    expect(sheet.getByText(CUSTOMER_LOADING)).toBeTruthy();
    expect(sheet.queryByTestId('customer-editor-tab-view')).toBeNull();
    expect(sheet.queryByTestId('customer-editor-tab-json')).toBeNull();
    expect(sheet.queryByTestId('customer-save')).toBeNull();
    await loadList();
    expect(screen.getByTestId('customer-row-ada')).toBeTruthy();
    expect(getCustomer).toHaveBeenCalledExactlyOnceWith(readContext, 'c9');
    await act(async () => { resolve(nia); });
    expect(sheet.getByRole('heading', { name: 'Edit Nia' })).toBeTruthy();
    expect(sheet.getByDisplayValue(nia.email)).toBeTruthy();
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining('/admin/customers/c9?'), expect.anything());
    expect(getCustomer).toHaveBeenCalledOnce();
  });

  it('shows a missing customer until ✕ closes the sheet and clears the address', async () => {
    getCustomer.mockResolvedValue(null);
    mount('c9');
    await act(async () => {});
    expect(screen.getByText(CUSTOMER_GONE)).toBeTruthy();
    expect(screen.queryByTestId('customer-load-retry')).toBeNull();
    expect(screen.queryByTestId('customer-save')).toBeNull();
    close();
    expect(screen.queryByTestId('customer-editor')).toBeNull();
    expect(setParams.mock.calls).toStrictEqual([[{ customerId: undefined }]]);
  });

  it.each([false, true])('shows a load alert and reports only unauthorized errors (unauthorized: %s)', async (unauthorized) => {
    getCustomer.mockRejectedValue(unauthorized ? new ConnectorUnauthorizedError('expired', 401) : new Error('offline'));
    mount('c9');
    await act(async () => {});
    expect(within(screen.getByTestId('customer-editor')).getByRole('alert').textContent).toBe(CUSTOMER_LOAD_FAILED);
    expect(screen.queryByTestId('customer-save')).toBeNull();
    expect(reportUnauthorized).toHaveBeenCalledTimes(unauthorized ? 1 : 0);
    close();
    expect(screen.queryByTestId('customer-editor')).toBeNull();
    expect(setParams.mock.calls).toStrictEqual([[{ customerId: undefined }]]);
  });

  it.each(['failed', 'still failing', 'gone'])('reads a %s customer again only when it failed and the network returns', async (state) => {
    vi.mocked(useNetworkOnline).mockReturnValue(false);
    if (state === 'gone') getCustomer.mockResolvedValue(null);
    else getCustomer.mockRejectedValueOnce(new Error('offline'));
    if (state === 'still failing') getCustomer.mockRejectedValueOnce(new Error('offline'));
    const view = mount('c9');
    await loadList();
    expect(getCustomer).toHaveBeenCalledOnce();
    vi.mocked(useNetworkOnline).mockReturnValue(true);
    view.rerender(<><CustomersScreen /><PortalHost /></>);
    await loadList();
    expect(getCustomer).toHaveBeenCalledTimes(state === 'gone' ? 1 : 2);
    expect(searchCustomersPage).toHaveBeenCalledOnce();
    if (state === 'failed') expect(screen.getByDisplayValue(nia.email)).toBeTruthy();
    else expect(screen.getByText(state === 'gone' ? CUSTOMER_GONE : CUSTOMER_LOAD_FAILED)).toBeTruthy();
    expect(!!screen.queryByTestId('customer-load-retry')).toBe(state === 'still failing');
  });

  it.each([nia, null])('retries a failed customer read through a 401 and loads the store answer %j', async (answer) => {
    let resolve!: (customer: Customer | null) => void;
    getCustomer.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new ConnectorUnauthorizedError('expired', 401))
      .mockImplementationOnce(() => new Promise<Customer | null>((done) => { resolve = done; }));
    mount('c9');
    await act(async () => {});
    await act(async () => { fireEvent.click(screen.getByTestId('customer-load-retry')); });
    expect(screen.getByText(CUSTOMER_LOAD_FAILED)).toBeTruthy();
    expect(reportUnauthorized).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByTestId('customer-load-retry'));
    expect(screen.getByText(CUSTOMER_LOADING)).toBeTruthy();
    expect(screen.queryByTestId('customer-load-retry')).toBeNull();
    expect(getCustomer.mock.calls).toEqual([[readContext, 'c9'], [readContext, 'c9'], [readContext, 'c9']]);
    await act(async () => { resolve(answer); });
    if (answer) expect(screen.getByDisplayValue(answer.email)).toBeTruthy();
    else expect(screen.getByText(CUSTOMER_GONE)).toBeTruthy();
    expect(screen.queryByTestId('customer-load-retry')).toBeNull();
  });

  it.each([undefined, 'ada'])('ignores a late retry 401 after moving to %s', async (id) => {
    let reject!: (error: Error) => void;
    getCustomer.mockRejectedValueOnce(new Error('offline')).mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }))
      .mockResolvedValue(ada);
    mount('c9');
    await act(async () => {});
    fireEvent.click(screen.getByTestId('customer-load-retry'));
    if (id) await reportStep(id);
    else close();
    await act(async () => { reject(new ConnectorUnauthorizedError('expired', 401)); });
    expect(reportUnauthorized).not.toHaveBeenCalled();
    if (id) expect(screen.getByDisplayValue(ada.email)).toBeTruthy();
    else expect(screen.queryByTestId('customer-editor')).toBeNull();
  });

  it('ignores a customer returned after closing the loading sheet', async () => {
    mount('c9');
    close();
    await act(async () => {});
    expect(setParams.mock.calls).toStrictEqual([[{ customerId: undefined }]]);
    expect(screen.queryByTestId('customer-editor')).toBeNull();
  });

  it('does not replace another open customer with a late answer', async () => {
    let resolve!: (customer: Customer) => void;
    getCustomer.mockReturnValue(new Promise<Customer>((done) => { resolve = done; }));
    mount('c9');
    await loadList();
    close();
    fireEvent.click(screen.getByTestId('customer-row-ada'));
    await act(async () => { resolve(nia); });
    expect(screen.getByDisplayValue(ada.email)).toBeTruthy();
    expect(setParams).toHaveBeenLastCalledWith({ customerId: 'ada' });
  });

  it.each([{ id: '' }, { id: ['c9'] }])('ignores customerId $id', async ({ id }) => {
    mount(id);
    await act(async () => {});
    expect(getCustomer).not.toHaveBeenCalled();
    expect(screen.queryByTestId('customer-editor')).toBeNull();
  });
});
