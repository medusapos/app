// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PortalHost } from '@tallyui/primitives';
import { ConnectorUnauthorizedError, CustomerServiceError, type CustomerAddress } from '@tallyui/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import CustomersScreen from '../components/customers-screen';
import { BILLING_COUNTRY_HINT, BILLING_LOAD_FAILED, BILLING_NOT_SAVED, BillingNotSavedError, SHIPPING_COUNTRY_HINT } from '../lib/customer-billing';
import { LIMIT_MESSAGE } from '../lib/limited-fetch';
import { CUSTOMER_SAVE_FAILED, CUSTOMER_SAVE_UNANSWERED, CustomerEditor, NETWORK_ERROR_TEXT } from './customer-editor';

const { createCustomer, updateCustomer, reportUnauthorized } = vi.hoisted(() => ({
  createCustomer: vi.fn(), updateCustomer: vi.fn(), reportUnauthorized: vi.fn() }));
vi.mock('expo-router', () => ({ Redirect: () => null, Stack: { Screen: () => null },
  useLocalSearchParams: () => ({}), usePathname: () => '/customers', router: { setParams: vi.fn() } }));
vi.mock('./app-frame', () => ({ AreaAccountButton: () => null, FrameMenuButton: () => null, useFrameMenu: () => undefined }));
vi.mock('../lib/pos-connector', () => ({ authHeaders: () => ({ Authorization: 'Bearer t' }),
  createPosConnector: () => ({ id: 'medusa', searchCustomers: vi.fn(), createCustomer, updateCustomer }) }));
vi.mock('../lib/session-context', () => ({ useSession: () => ({
  session: { baseUrl: 'https://store.test', token: 't' }, reportUnauthorized,
}) }));

const forbidden = () => new ConnectorUnauthorizedError('refused', 403);
const SAVE_FORBIDDEN = "Your account isn't allowed to do this on this store. Ask the store owner.";
const ADDRESS_FORBIDDEN = "The customer was saved, but not the address. Your account isn't allowed to change addresses on this store. Ask the store owner.";
const ADDRESSES_UNREADABLE = "Your account isn't allowed to read the stored addresses on this store. The other details can still be saved.";
const ada = { id: 'ada', name: 'Ada Lovelace', email: 'ada@example.com' };
const stored = { firstName: 'Ada', address1: '1 Old St', city: 'London', postcode: 'N1 1AA', country: 'GB' };
// RN-web re-enables a Pressable in a passive effect, so a press right after waitFor can hit a still-disabled control.
const deferredLoad = (addresses: { billing?: CustomerAddress; shipping?: CustomerAddress }) => {
  let done!: (value: typeof addresses) => void;
  const load = vi.fn(() => new Promise<typeof addresses>((resolve) => { done = resolve; }));
  return { load, settle: () => act(async () => { done(addresses); }) };
};
const input = (label: string) => screen.getByLabelText(label, { exact: true }) as HTMLInputElement;
const change = (label: string, value: string) => fireEvent.change(input(label), { target: { value } });
const changeForm = (placeholder: string, value: string) => fireEvent.change(screen.getByPlaceholderText(placeholder), { target: { value } });
// TallyUI's Company field has a visible "Company" label but no accessible name or placeholder: find it from that label.
const companyField = () => screen.getByText('Company', { exact: true }).parentElement!.querySelector('input') as HTMLInputElement;
const submit = () => act(async () => { fireEvent.click(screen.getByTestId('customer-save')); });
const countryTrigger = () => screen.getByRole('button', { name: 'Country' });
const pickCountry = (query: string, code: string) => {
  fireEvent.click(countryTrigger());
  change('Country search', query);
  fireEvent.click(screen.getByTestId(`customer-billing-country-${code}`));
};
const matchNames = (query: string) => { change('Country search', query);
  return Array.from(screen.getByTestId('customer-billing-country-matches').querySelectorAll('[role=option]'), (row) => row.textContent); };
afterEach(() => { cleanup(); vi.resetAllMocks(); });

it('reports when typing changes the unsaved state and clears it on unmount', () => {
  const report = vi.fn<(rows: readonly string[]) => void>();
  const { unmount } = render(<CustomerEditor customer={ada} save={vi.fn()} onUnauthorized={vi.fn()} onUnsavedChange={report} />);
  changeForm('First name', 'A');
  changeForm('First name', 'Ada');
  changeForm('First name', '');
  change('City', 'Leeds');
  unmount();
  expect(report.mock.calls.map(([rows]) => rows.length > 0)).toEqual([false, true, false, true, false]);
});

it('reports an unchanged form as unsaved while its save is pending', async () => {
  const saved = Promise.withResolvers<void>();
  const report = vi.fn<(rows: readonly string[]) => void>();
  render(<CustomerEditor customer={ada} save={() => saved.promise} onUnauthorized={vi.fn()} onUnsavedChange={report} />);
  await submit();
  expect(report.mock.lastCall![0].length).toBeGreaterThan(0);
  await act(async () => { saved.resolve(); });
  expect(report).toHaveBeenLastCalledWith([]);
});

it.each([
  ['a save the store never answered may already be saved', new CustomerServiceError('network', LIMIT_MESSAGE), CUSTOMER_SAVE_UNANSWERED],
  ['an unreadable 200 may already be saved', new CustomerServiceError('server', 'unexpected response', { status: 200 }), CUSTOMER_SAVE_UNANSWERED],
  ['an unreadable 201 may already be saved', new CustomerServiceError('server', 'unexpected response', { status: 201 }), CUSTOMER_SAVE_UNANSWERED],
  ['a 500 is a failed save', new CustomerServiceError('server', 'HTTP 500', { status: 500 }), CUSTOMER_SAVE_FAILED],
  ['a server error without a status is a failed save', new CustomerServiceError('server', 'unexpected response'), CUSTOMER_SAVE_FAILED],
  ['a lost connection keeps its own message', new CustomerServiceError('network', 'offline'), NETWORK_ERROR_TEXT],
  ['the limit’s words in another kind of error are not the limit', new CustomerServiceError('server', LIMIT_MESSAGE), CUSTOMER_SAVE_FAILED],
])('%s', async (_, error, text) => {
  const save = vi.fn().mockRejectedValue(error);
  render(<CustomerEditor customer={null} save={save} onUnauthorized={vi.fn()} />);
  changeForm('email@example.com', 'ada@example.com');
  await submit();
  expect(screen.getByRole('alert').textContent).toBe(text);
  expect(screen.queryByTestId('customer-form-email-error')).toBeNull();
  expect(screen.getByTestId('customer-save').getAttribute('aria-disabled')).not.toBe('true');
  await submit();
  expect(save).toHaveBeenCalledTimes(2);
});

it('disables Save and shows Saving… until the save finishes', async () => {
  let finish!: () => void;
  const save = () => new Promise<void>((resolve) => { finish = resolve; });
  render(<CustomerEditor customer={null} save={save} saveLabel="Add Customer" onUnauthorized={vi.fn()} />);
  changeForm('email@example.com', 'ada@example.com');
  await submit();
  const button = screen.getByTestId('customer-save');
  expect(button.textContent).toBe('Saving…');
  expect(button.getAttribute('aria-disabled')).toBe('true');
  await act(async () => { finish(); });
  expect(button.textContent).toBe('Add Customer');
});

describe('a save the account is not allowed to do', () => {
  it('says so on an edit, keeps the values and the session, and a later save closes the editor', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ customer: { id: 'ada', addresses: [] } }));
    createCustomer.mockResolvedValueOnce(ada);
    render(<><CustomersScreen /><PortalHost /></>);
    fireEvent.click(screen.getByTestId('customers-add'));
    changeForm('email@example.com', ada.email);
    await submit();
    await act(async () => { fireEvent.click(screen.getByTestId('customer-row-ada')); });
    changeForm('Phone number', '123');
    updateCustomer.mockRejectedValueOnce(forbidden());
    await submit();
    expect(screen.getByRole('alert').textContent).toBe(SAVE_FORBIDDEN);
    expect(screen.queryByText(CUSTOMER_SAVE_FAILED)).toBeNull();
    expect(screen.getByDisplayValue('123')).toBeTruthy();
    expect(reportUnauthorized).not.toHaveBeenCalled();
    const saved = Promise.withResolvers<typeof ada>();
    updateCustomer.mockReturnValueOnce(saved.promise);
    await submit();
    expect(screen.queryByText(SAVE_FORBIDDEN)).toBeNull();
    await act(async () => { saved.resolve({ ...ada }); });
    expect(updateCustomer).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('customer-editor')).toBeNull();
  });

  it('says so for a new customer', async () => {
    const onUnauthorized = vi.fn();
    render(<CustomerEditor customer={null} save={vi.fn().mockRejectedValue(forbidden())} onUnauthorized={onUnauthorized} />);
    changeForm('email@example.com', 'nia@example.com');
    await submit();
    expect(screen.getByRole('alert').textContent).toBe(SAVE_FORBIDDEN);
    expect(screen.getByDisplayValue('nia@example.com')).toBeTruthy();
    expect(onUnauthorized).not.toHaveBeenCalled();
  });
});

describe('CustomerEditor billing', () => {
  it.each([{ mode: 'Add', customer: null, email: '\u00a0' }, { mode: 'Edit', customer: ada, email: '' }])(
    'shows the email error for a blank address on $mode', async ({ customer, email }) => {
      const save = vi.fn();
      render(<CustomerEditor customer={customer} save={save} onUnauthorized={vi.fn()} />);
      changeForm('email@example.com', email);
      await submit();
      expect(screen.getByTestId('customer-form-email-error').textContent).toBe('Enter an email address');
      expect(save).not.toHaveBeenCalled();
      changeForm('email@example.com', 'fixed@example.com');
      expect(screen.queryByTestId('customer-form-email-error')).toBeNull();
    });

  it.each([false, true])('retries the addresses and keeps the typed name (optionalDetails: %s)', async (optionalDetails) => {
    const { load, settle } = deferredLoad({ billing: stored });
    load.mockRejectedValueOnce(new Error('offline'));
    const save = vi.fn();
    render(<CustomerEditor customer={ada} optionalDetails={optionalDetails} loadAddresses={load} save={save} onUnauthorized={vi.fn()} />);
    await screen.findByText(BILLING_LOAD_FAILED);
    changeForm('First name', 'Augusta');
    fireEvent.click(screen.getByTestId('customer-addresses-retry'));
    expect(screen.queryByTestId('customer-addresses-retry')).toBeNull();
    expect(screen.queryByText(BILLING_LOAD_FAILED)).toBeNull();
    if (optionalDetails) expect(screen.getByTestId('customer-add-billing').getAttribute('aria-disabled')).toBe('true');
    else expect(input('City').readOnly).toBe(true);
    await settle();
    expect(load).toHaveBeenCalledTimes(2);
    expect(input('City').value).toBe('London');
    expect(screen.getByDisplayValue('Augusta')).toBeTruthy();
    change('City', 'Leeds');
    await submit();
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ firstName: 'Augusta' }), { ...stored, city: 'Leeds' }, undefined);
  });

  it.each([false, true])('reports a retry 401 only while the editor is open (closed: %s)', async (closed) => {
    let reject!: (error: Error) => void;
    const load = vi.fn(() => new Promise<{}>((_, fail) => { reject = fail; })).mockRejectedValueOnce(new Error('offline'));
    const onUnauthorized = vi.fn();
    const view = render(<CustomerEditor customer={ada} loadAddresses={load} save={vi.fn()} onUnauthorized={onUnauthorized} />);
    fireEvent.click(await screen.findByTestId('customer-addresses-retry'));
    if (closed) view.unmount();
    await act(async () => { reject(new ConnectorUnauthorizedError('expired', 401)); });
    expect(onUnauthorized).toHaveBeenCalledTimes(closed ? 0 : 1);
    if (!closed) {
      expect(screen.getByText(BILLING_LOAD_FAILED)).toBeTruthy();
      expect(screen.getByTestId('customer-addresses-retry')).toBeTruthy();
    }
  });

  describe('when the network returns', () => {
    const network = (state: 'online' | 'offline') => act(async () => { window.dispatchEvent(new Event(state)); });
    /** Opens Ada online and drops the connection before the addresses answer with `error`. */
    async function failOffline(error: Error, text = BILLING_LOAD_FAILED, onUnauthorized = vi.fn()) {
      const read = Promise.withResolvers<{ billing?: CustomerAddress }>();
      const load = vi.fn(() => read.promise);
      render(<CustomerEditor customer={ada} loadAddresses={load} save={vi.fn()} onUnauthorized={onUnauthorized} />);
      await network('offline');
      await act(async () => { read.reject(error); });
      expect(screen.getByRole('alert').textContent).toBe(text);
      return load;
    }

    it('reads failed addresses again once per return, keeping what was typed and a second failure', async () => {
      const load = await failOffline(new Error('offline'));
      changeForm('First name', 'Augusta');
      changeForm('email@example.com', 'augusta@example.com');
      changeForm('Phone number', '+44 2');
      await network('online');
      expect(load).toHaveBeenCalledTimes(2);
      expect(screen.getByText(BILLING_LOAD_FAILED)).toBeTruthy();
      expect(screen.getByTestId('customer-addresses-retry')).toBeTruthy();
      load.mockResolvedValue({ billing: stored });
      await network('offline');
      expect(load).toHaveBeenCalledTimes(2);
      await network('online');
      expect(load).toHaveBeenCalledTimes(3);
      expect(input('City').value).toBe('London');
      expect(screen.queryByText(BILLING_LOAD_FAILED)).toBeNull();
      for (const typed of ['Augusta', 'augusta@example.com', '+44 2']) expect(screen.getByDisplayValue(typed)).toBeTruthy();
    });

    it('does not repeat a read refused because of the sign-in', async () => {
      const load = await failOffline(new ConnectorUnauthorizedError('expired', 401));
      await network('online');
      expect(load).toHaveBeenCalledOnce();
    });

    it('offers no Retry and reads nothing again when the account may not read addresses', async () => {
      const onUnauthorized = vi.fn();
      const load = await failOffline(forbidden(), ADDRESSES_UNREADABLE, onUnauthorized);
      expect(screen.queryByTestId('customer-addresses-retry')).toBeNull();
      expect(input('City').readOnly).toBe(true);
      await network('online');
      expect(load).toHaveBeenCalledOnce();
      expect(screen.getByText(ADDRESSES_UNREADABLE)).toBeTruthy();
      expect(onUnauthorized).not.toHaveBeenCalled();
    });

    it('offers Retry and reads again after a server error', async () => {
      const load = await failOffline(new CustomerServiceError('server', 'HTTP 500', { status: 500 }));
      expect(screen.getByTestId('customer-addresses-retry')).toBeTruthy();
      await network('online');
      expect(load).toHaveBeenCalledTimes(2);
    });

    it.each(['loaded', 'loading'])('reads nothing for addresses that are %s', async (state) => {
      const { load, settle } = deferredLoad({ billing: stored });
      render(<CustomerEditor customer={ada} loadAddresses={load} save={vi.fn()} onUnauthorized={vi.fn()} />);
      if (state === 'loaded') await settle();
      await network('offline');
      await network('online');
      expect(load).toHaveBeenCalledOnce();
    });
  });

  it('sends the new billing address with trimmed names and an uppercase country', async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    const loadAddresses = vi.fn();
    render(<><CustomerEditor customer={null} save={save} onUnauthorized={vi.fn()} loadAddresses={loadAddresses} /><PortalHost /></>);
    changeForm('email@example.com', 'nia@example.com');
    changeForm('First name', ' Nia ');
    change('Address line 1', '1 Market St');
    change('City', 'Leeds');
    change('Postal code', 'LS1 1AA');
    pickCountry('gb', 'GB');
    await submit();
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ email: 'nia@example.com' }),
      { firstName: 'Nia', address1: '1 Market St', city: 'Leeds', postcode: 'LS1 1AA', country: 'GB' }, undefined);
    expect(loadAddresses).not.toHaveBeenCalled();
  });
  it('omits billing for a new customer without an address', async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    render(<CustomerEditor customer={null} save={save} onUnauthorized={vi.fn()} />);
    changeForm('email@example.com', 'nia@example.com');
    await submit();
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.any(Object), undefined, undefined);
  });
  it('loads once, prevents blind edits and preserves stored keys when only city changes', async () => {
    let resolve!: (addresses: { billing?: CustomerAddress }) => void;
    const loadAddresses = vi.fn(() => new Promise<{ billing?: CustomerAddress }>((done) => { resolve = done; }));
    const save = vi.fn().mockResolvedValue(undefined);
    render(<CustomerEditor customer={ada} save={save} onUnauthorized={vi.fn()} loadAddresses={loadAddresses} />);
    expect(input('Address line 1').readOnly).toBe(true);
    expect(input('Address line 1').value).toBe('');
    await submit();
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.any(Object), undefined, undefined);
    await act(async () => { resolve({ billing: stored }); });
    expect(input('Address line 1').value).toBe('1 Old St');
    expect(input('Address line 1').readOnly).toBe(false);
    change('City', 'Leeds');
    await submit();
    expect(save).toHaveBeenLastCalledWith(expect.any(Object), { firstName: 'Ada', address1: '1 Old St',
      city: 'Leeds', postcode: 'N1 1AA', country: 'GB' }, undefined);
    expect(loadAddresses).toHaveBeenCalledTimes(1);
  });
  it('omits billing when only phone changes after loading', async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    render(<CustomerEditor customer={ada} save={save} onUnauthorized={vi.fn()} loadAddresses={async () => ({ billing: stored })} />);
    await waitFor(() => expect(input('Address line 1').value).toBe('1 Old St'));
    changeForm('Phone number', '123');
    await submit();
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ phone: '123' }), undefined, undefined);
  });
  it('uses customer.billing immediately when no loader is provided', async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    render(<CustomerEditor customer={{ ...ada, billing: stored }} save={save} onUnauthorized={vi.fn()} />);
    expect(input('Address line 1').value).toBe('1 Old St');
    expect(input('Address line 1').readOnly).toBe(false);
    change('City', 'Leeds');
    await submit();
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.any(Object), { ...stored, city: 'Leeds' }, undefined);
  });
  it('ignores an address load that fails after the editor closes', async () => {
    let reject!: (error: Error) => void;
    const loadAddresses = () => new Promise<{ billing?: CustomerAddress }>((_, fail) => { reject = fail; });
    const onUnauthorized = vi.fn();
    const { unmount } = render(<CustomerEditor customer={ada} save={vi.fn()} onUnauthorized={onUnauthorized} loadAddresses={loadAddresses} />);
    unmount();
    await act(async () => { reject(new ConnectorUnauthorizedError('expired', 401)); });
    expect(onUnauthorized).not.toHaveBeenCalled();
  });
  it.each([new CustomerServiceError('network', 'offline'), new ConnectorUnauthorizedError('expired', 401)])(
    'locks billing after a failed load: %s', async (error) => {
      const save = vi.fn().mockResolvedValue(undefined);
      const onUnauthorized = vi.fn();
      render(<CustomerEditor customer={ada} save={save} onUnauthorized={onUnauthorized} loadAddresses={async () => { throw error; }} />);
      expect((await screen.findByText(BILLING_LOAD_FAILED)).getAttribute('role')).toBe('alert');
      expect(input('Address line 1').readOnly).toBe(true);
      changeForm('Phone number', '123');
      await submit();
      expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ phone: '123' }), undefined, undefined);
      expect(onUnauthorized).toHaveBeenCalledTimes(error instanceof ConnectorUnauthorizedError ? 1 : 0);
    });
  it('blocks a stored country that is not a two-letter code until a country is picked', async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    render(<><CustomerEditor customer={{ ...ada, billing: { ...stored, country: 'G1' } }} save={save} onUnauthorized={vi.fn()} /><PortalHost /></>);
    expect(screen.getByTestId('customer-save').getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByText(BILLING_COUNTRY_HINT)).toBeTruthy();
    await submit();
    expect(save).not.toHaveBeenCalled();
    pickCountry('united k', 'GB');
    expect(screen.queryByText(BILLING_COUNTRY_HINT)).toBeNull();
    await submit();
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.any(Object), { ...stored, country: 'GB' }, undefined);
  });
  it('shows the stored country by name and locks the picker until billing loads', async () => {
    let resolve!: (addresses: { billing?: CustomerAddress }) => void;
    const loadAddresses = vi.fn(() => new Promise<{ billing?: CustomerAddress }>((done) => { resolve = done; }));
    render(<><CustomerEditor customer={ada} save={vi.fn()} onUnauthorized={vi.fn()} loadAddresses={loadAddresses} /><PortalHost /></>);
    expect(countryTrigger().getAttribute('aria-disabled')).toBe('true');
    expect(countryTrigger().textContent).toBe('Select a country');
    fireEvent.click(countryTrigger());
    expect(screen.queryByTestId('customer-billing-country-matches')).toBeNull();
    await act(async () => { resolve({ billing: stored }); });
    expect(countryTrigger().getAttribute('aria-disabled')).not.toBe('true');
    expect(countryTrigger().textContent).toBe('United Kingdom');
  });
  it('saves the address without a country after clearing the country field', async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    const { load, settle } = deferredLoad({ billing: stored });
    render(<><CustomerEditor customer={ada} save={save} onUnauthorized={vi.fn()} loadAddresses={load} /><PortalHost /></>);
    await settle();
    expect(countryTrigger().textContent).toBe('United Kingdom');
    fireEvent.click(countryTrigger());
    fireEvent.click(screen.getByTestId('customer-billing-country-none'));
    expect(screen.queryByTestId('customer-billing-country-matches')).toBeNull();
    await submit();
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.any(Object), { firstName: 'Ada', address1: '1 Old St',
      city: 'London', postcode: 'N1 1AA' }, undefined);
    expect(save.mock.calls[0][1]).not.toHaveProperty('country');
  });
  it('keeps a stored code that is missing from the list', async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    render(<CustomerEditor customer={{ ...ada, billing: { ...stored, country: 'XK' } }} save={save} onUnauthorized={vi.fn()} />);
    expect(countryTrigger().textContent).toBe('XK');
    expect(countryTrigger().getAttribute('aria-disabled')).not.toBe('true');
    change('City', 'Leeds');
    await submit();
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.any(Object), { ...stored, city: 'Leeds', country: 'XK' }, undefined);
  });
  it('filters countries by code, name or word, ignoring accents and case', () => {
    render(<><CustomerEditor customer={null} save={vi.fn()} onUnauthorized={vi.fn()} /><PortalHost /></>);
    fireEvent.click(countryTrigger());
    expect(matchNames('')).toHaveLength(249);
    expect(matchNames('united')).toEqual(['United Arab Emirates', 'United Kingdom', 'United States', 'United States Minor Outlying Islands']);
    expect(matchNames('s').length).toBeGreaterThan(6);
    expect(matchNames('in')[0]).toBe('India');
    expect(matchNames('gb')[0]).toBe('United Kingdom');
    expect(matchNames('aland')).toEqual(['Åland Islands']);
    expect(matchNames('KING')).toContain('United Kingdom');
    expect(matchNames('zz')).toEqual([]);
    expect(screen.getByTestId('customer-billing-country-matches').textContent).toBe('No results found.');
  });
  it('a picked country shows its name on the trigger and closes the list', async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    render(<><CustomerEditor customer={null} save={save} onUnauthorized={vi.fn()} /><PortalHost /></>);
    changeForm('email@example.com', 'nia@example.com');
    pickCountry('fra', 'FR');
    expect(countryTrigger().textContent).toBe('France');
    expect(screen.queryByTestId('customer-billing-country-matches')).toBeNull();
    await submit();
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.any(Object), { country: 'FR' }, undefined);
  });
  it('picks the first match on Enter', async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    render(<><CustomerEditor customer={null} save={save} onUnauthorized={vi.fn()} /><PortalHost /></>);
    changeForm('email@example.com', 'nia@example.com');
    fireEvent.click(countryTrigger());
    change('Country search', 'fra');
    fireEvent.keyDown(input('Country search'), { key: 'Enter' });
    expect(countryTrigger().textContent).toBe('France');
    expect(screen.queryByTestId('customer-billing-country-matches')).toBeNull();
    await submit();
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.any(Object), { country: 'FR' }, undefined);
  });
  it('Enter with no match picks nothing', () => {
    render(<><CustomerEditor customer={null} save={vi.fn()} onUnauthorized={vi.fn()} /><PortalHost /></>);
    fireEvent.click(countryTrigger());
    change('Country search', 'zzz');
    fireEvent.keyDown(input('Country search'), { key: 'Enter' });
    expect(screen.getByTestId('customer-billing-country-matches')).toBeTruthy();
    expect(countryTrigger().textContent).toBe('Select a country');
  });
  it('No country hides while searching', () => {
    render(<><CustomerEditor customer={{ ...ada, billing: stored }} save={vi.fn()} onUnauthorized={vi.fn()} /><PortalHost /></>);
    fireEvent.click(countryTrigger());
    expect(screen.getByTestId('customer-billing-country-none')).toBeTruthy();
    change('Country search', 'fra');
    expect(screen.queryByTestId('customer-billing-country-none')).toBeNull();
  });
  it('closing the list without a pick keeps the chosen country', async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    render(<><CustomerEditor customer={{ ...ada, billing: stored }} save={save} onUnauthorized={vi.fn()} /><PortalHost /></>);
    fireEvent.click(countryTrigger());
    change('Country search', 'zzz');
    fireEvent.keyDown(input('Country search'), { key: 'Escape' });
    expect(countryTrigger().textContent).toBe('United Kingdom');
    expect(screen.queryByTestId('customer-billing-country-matches')).toBeNull();
    fireEvent.click(countryTrigger());
    expect(input('Country search').value).toBe('');
    expect(matchNames('')).toHaveLength(250);
    expect(screen.queryByText('No results found.')).toBeNull();
    fireEvent.keyDown(input('Country search'), { key: 'Escape' });
    await submit();
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.any(Object), undefined, undefined);
  });
  it.each([[new Error('offline'), BILLING_NOT_SAVED, 0], [new CustomerServiceError('network', 'offline'), BILLING_NOT_SAVED, 0],
    [new ConnectorUnauthorizedError('expired', 401), BILLING_NOT_SAVED, 1], [forbidden(), ADDRESS_FORBIDDEN, 0],
    [new CustomerServiceError('network', LIMIT_MESSAGE), CUSTOMER_SAVE_UNANSWERED, 0],
    [new CustomerServiceError('server', 'unexpected response', { status: 200 }), CUSTOMER_SAVE_UNANSWERED, 0],
  ] as const)('shows a partial save error: %s', async (cause, text, signedOut) => {
    const onUnauthorized = vi.fn();
    const error = new BillingNotSavedError(ada, cause);
    render(<CustomerEditor customer={ada} save={vi.fn().mockRejectedValue(error)} onUnauthorized={onUnauthorized} />);
    await submit();
    expect(screen.getByRole('alert').textContent).toBe(text);
    expect(error.customer).toBe(ada);
    expect(error.cause).toBe(cause);
    expect(onUnauthorized).toHaveBeenCalledTimes(signedOut);
  });
});

describe('Save again after a Save that failed', () => {
  const shipping = { address1: '2 Dock Rd', city: 'Hull', country: 'GB' };
  const limit = () => new CustomerServiceError('network', LIMIT_MESSAGE);
  const refusal = () => new CustomerServiceError('invalid', 'refused');
  const open = (error: Error, addresses: { billing?: CustomerAddress; shipping?: CustomerAddress }) => {
    const save = vi.fn().mockRejectedValue(error);
    render(<CustomerEditor customer={{ ...ada, phone: '1', ...addresses }} save={save} onUnauthorized={vi.fn()} />);
    return save;
  };
  const phones = (...sent: string[]) => sent.map((phone) => expect.objectContaining({ phone }));

  it.each([['the limit', limit()], ['a lost connection', new CustomerServiceError('network', 'offline')],
    ['the limit on an address', new BillingNotSavedError(ada, limit())]])('passes what every unanswered Save sent: %s', async (_, error) => {
    const save = open(error, {});
    for (const phone of ['2', '3', '1']) {
      changeForm('Phone number', phone);
      await submit();
    }
    expect(save.mock.calls).toEqual([[...phones('2'), undefined, undefined], [...phones('3'), undefined, undefined, phones('2')],
      [...phones('1'), undefined, undefined, phones('2', '3')]]);
  });

  it('passes the earlier phone after an unreadable 200 when the original phone is put back', async () => {
    const save = open(new CustomerServiceError('server', 'unexpected response', { status: 200 }), {});
    changeForm('Phone number', '2');
    await submit();
    changeForm('Phone number', '1');
    await submit();
    expect(save.mock.calls).toEqual([[...phones('2'), undefined, undefined], [...phones('1'), undefined, undefined, phones('2')]]);
  });

  it('keeps an unanswered Save through a refusal, and passes nothing of the refused one', async () => {
    const save = open(refusal(), { billing: stored }).mockRejectedValueOnce(limit());
    for (const [phone, city] of [['2', 'London'], ['3', 'Leeds'], ['1', 'London']]) {
      changeForm('Phone number', phone);
      change('City', city);
      await submit();
    }
    expect(save.mock.calls[2]).toEqual([...phones('1'), undefined, undefined, phones('2')]);
  });

  it.each([['an unanswered Save', limit(), true], ['a refusal', refusal(), false]])('addresses put back after %s', async (_, error, again) => {
    const save = open(error, { billing: stored, shipping });
    for (const [city, shippingCity] of [['Leeds', 'Hull'], ['London', 'Beverley'], ['London', 'Hull']]) {
      change('City', city);
      change('Shipping city', shippingCity);
      await submit();
    }
    expect(save.mock.calls.map((call) => call.slice(1, 3))).toEqual([[{ ...stored, city: 'Leeds' }, undefined],
      [again ? stored : undefined, { ...shipping, city: 'Beverley' }], again ? [stored, shipping] : [undefined, undefined]]);
  });

  it('writes the billing address for shipping when Same as billing is put back, and nothing for a cleared address', async () => {
    const save = open(limit(), {});
    fireEvent.click(screen.getByTestId('customer-shipping-different'));
    for (const [city, shippingCity] of [['Leeds', 'Hull'], ['', '']]) {
      change('City', city);
      change('Shipping city', shippingCity);
      await submit();
    }
    change('City', 'London');
    fireEvent.click(screen.getByTestId('customer-shipping-same'));
    await submit();
    expect(save.mock.calls.map((call) => call.slice(1, 3))).toEqual([[{ city: 'Leeds' }, { city: 'Hull' }], [undefined, undefined],
      [{ city: 'London' }, { city: 'London' }]]);
  });
});

describe('CustomerEditor shipping', () => {
  const shipping = { firstName: 'Ada', address1: '2 Dock Rd', city: 'Hull', postcode: 'HU1 1AA', country: 'GB' };
  const loaded = (addresses: { billing?: CustomerAddress; shipping?: CustomerAddress }) => async () => addresses;
  it('starts a new customer on Same as billing and sends only the billing address', async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    render(<CustomerEditor customer={null} save={save} onUnauthorized={vi.fn()} />);
    expect(screen.getByText('Same as billing')).toBeTruthy();
    expect(screen.queryByLabelText('Shipping address line 1')).toBeNull();
    changeForm('email@example.com', 'nia@example.com');
    changeForm('First name', 'Nia');
    change('Address line 1', '1 Market St');
    await submit();
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.any(Object), { firstName: 'Nia', address1: '1 Market St' }, undefined);
  });
  it('sends a different shipping address alone for a new customer', async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    render(<><CustomerEditor customer={null} save={save} onUnauthorized={vi.fn()} /><PortalHost /></>);
    changeForm('email@example.com', 'nia@example.com');
    changeForm('First name', ' Nia ');
    fireEvent.click(screen.getByTestId('customer-shipping-different'));
    change('Shipping address line 1', '2 Dock Rd');
    change('Shipping city', 'Hull');
    fireEvent.click(screen.getByTestId('customer-shipping-country'));
    fireEvent.change(screen.getByTestId('customer-shipping-country-search'), { target: { value: 'fra' } });
    fireEvent.click(screen.getByTestId('customer-shipping-country-FR'));
    await submit();
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.any(Object), undefined,
      { firstName: 'Nia', address1: '2 Dock Rd', city: 'Hull', country: 'FR' });
  });
  it('opens a different stored shipping address in its own grid and saves a change to it', async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    render(<CustomerEditor customer={ada} save={save} onUnauthorized={vi.fn()} loadAddresses={loaded({ billing: stored, shipping })} />);
    await waitFor(() => expect(input('Shipping city').value).toBe('Hull'));
    expect(input('City').value).toBe('London');
    expect(screen.getByTestId('customer-shipping-country').textContent).toBe('United Kingdom');
    change('Shipping city', 'Beverley');
    await submit();
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.any(Object), undefined, { ...shipping, city: 'Beverley' });
  });
  it('reports a changed shipping address as unsaved until it is as it was', async () => {
    const report = vi.fn<(rows: readonly string[]) => void>();
    render(<CustomerEditor customer={ada} save={vi.fn()} onUnauthorized={vi.fn()} onUnsavedChange={report}
      loadAddresses={loaded({ billing: stored, shipping })} />);
    await waitFor(() => expect(input('Shipping city').value).toBe('Hull'));
    expect(report).toHaveBeenLastCalledWith([]);
    change('Shipping city', 'Beverley');
    expect(report.mock.lastCall![0].length).toBeGreaterThan(0);
    change('Shipping city', 'Hull');
    expect(report).toHaveBeenLastCalledWith([]);
  });
  it('keeps a shipping address equal to billing in step with a billing change', async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    const sameShipping = { lastName: 'Lovelace', address1: '1 Old St', city: 'London', postcode: 'N1 1AA', country: 'GB' };
    render(<CustomerEditor customer={ada} save={save} onUnauthorized={vi.fn()}
      loadAddresses={loaded({ billing: stored, shipping: sameShipping })} />);
    await waitFor(() => expect(input('City').value).toBe('London'));
    expect(screen.getByText('Same as billing')).toBeTruthy();
    expect(screen.queryByLabelText('Shipping city')).toBeNull();
    change('City', 'Leeds');
    await submit();
    const newBilling = { ...stored, city: 'Leeds' };
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.any(Object), newBilling, newBilling);
  });
  it('sends the stored billing as shipping after Same as billing is pressed', async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    const { load, settle } = deferredLoad({ billing: stored, shipping });
    render(<CustomerEditor customer={ada} save={save} onUnauthorized={vi.fn()} loadAddresses={load} />);
    await settle();
    expect(input('Shipping city').value).toBe('Hull');
    fireEvent.click(screen.getByTestId('customer-shipping-same'));
    expect(screen.queryByLabelText('Shipping city')).toBeNull();
    await submit();
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.any(Object), undefined, stored);
  });
  it('leaves shipping out when none is stored and billing changes', async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    render(<CustomerEditor customer={ada} save={save} onUnauthorized={vi.fn()} loadAddresses={loaded({ billing: stored })} />);
    await waitFor(() => expect(input('City').value).toBe('London'));
    expect(screen.getByText('Same as billing')).toBeTruthy();
    change('City', 'Leeds');
    await submit();
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.any(Object), { ...stored, city: 'Leeds' }, undefined);
  });
  it('blocks a stored shipping country that is not a two-letter code', async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    render(<CustomerEditor customer={ada} save={save} onUnauthorized={vi.fn()}
      loadAddresses={loaded({ billing: stored, shipping: { ...shipping, country: 'GBR' } })} />);
    expect(await screen.findByText(SHIPPING_COUNTRY_HINT)).toBeTruthy();
    expect(screen.queryByText(BILLING_COUNTRY_HINT)).toBeNull();
    expect(screen.getByTestId('customer-save').getAttribute('aria-disabled')).toBe('true');
    await submit();
    expect(save).not.toHaveBeenCalled();
  });
  it('creates a customer and saves only a different shipping address', async () => {
    const created = { id: 'nia', name: 'Nia', firstName: 'Nia', email: 'nia@example.com' };
    createCustomer.mockResolvedValueOnce(created);
    updateCustomer.mockResolvedValueOnce({ ...created, shipping: { firstName: 'Nia', city: 'York' } });
    render(<><CustomersScreen /><PortalHost /></>);
    fireEvent.click(screen.getByTestId('customers-add'));
    changeForm('email@example.com', created.email);
    changeForm('First name', 'Nia');
    fireEvent.click(screen.getByTestId('customer-add-shipping'));
    change('Shipping city', 'York');
    await submit();
    const context = { connectorId: 'medusa', baseUrl: 'https://store.test', headers: { Authorization: 'Bearer t' }, fetch: expect.any(Function) };
    expect(updateCustomer).toHaveBeenCalledExactlyOnceWith(context, created.id, { shipping: { firstName: 'Nia', city: 'York' } });
    expect(screen.queryByTestId('customer-editor')).toBeNull();
  });
});

it('retries only billing after a partial creation, keeps one latest row, and resets for the next editor', async () => {
  const created = { id: 'nia', name: 'Nia', firstName: 'Nia', email: 'nia@example.com' };
  createCustomer.mockResolvedValueOnce(created).mockResolvedValueOnce({ id: 'next', name: 'Next', email: 'next@example.com' });
  updateCustomer.mockRejectedValueOnce(new CustomerServiceError('network', 'offline'))
    .mockResolvedValueOnce({ ...created, phone: '123', billing: { city: 'Leeds' } });
  render(<><CustomersScreen /><PortalHost /></>);
  fireEvent.click(screen.getByTestId('customers-add'));
  changeForm('email@example.com', created.email);
  changeForm('First name', 'Nia');
  fireEvent.click(screen.getByTestId('customer-add-billing'));
  change('City', 'Leeds');
  await submit();
  expect(screen.getByText(BILLING_NOT_SAVED)).toBeTruthy();
  expect(screen.getAllByTestId('customer-row-nia')).toHaveLength(1);
  await submit();
  const context = { connectorId: 'medusa', baseUrl: 'https://store.test', headers: { Authorization: 'Bearer t' }, fetch: expect.any(Function) };
  expect(createCustomer).toHaveBeenCalledExactlyOnceWith(context, { email: created.email, firstName: 'Nia' });
  expect(updateCustomer).toHaveBeenCalledTimes(2);
  expect(updateCustomer).toHaveBeenNthCalledWith(1, context, created.id, { billing: { firstName: 'Nia', city: 'Leeds' } });
  expect(updateCustomer).toHaveBeenNthCalledWith(2, context, created.id, { billing: { firstName: 'Nia', city: 'Leeds' } });
  expect(screen.queryByTestId('customer-editor')).toBeNull();
  expect(screen.getAllByTestId('customer-row-nia')).toHaveLength(1);
  expect(screen.getByLabelText('Nia, nia@example.com, 123')).toBeTruthy();
  fireEvent.click(screen.getByTestId('customers-add'));
  changeForm('email@example.com', 'next@example.com');
  await submit();
  expect(createCustomer).toHaveBeenCalledTimes(2);
  expect(screen.getByTestId('customer-row-next')).toBeTruthy();
});

it('saves corrected customer fields with billing when retrying a partial creation', async () => {
  const created = { id: 'nia', name: 'Nia', firstName: 'Nia', email: 'nia@example.com' };
  createCustomer.mockResolvedValueOnce(created);
  updateCustomer.mockRejectedValueOnce(new CustomerServiceError('network', 'offline'))
    .mockResolvedValueOnce({ ...created, name: 'Nina', firstName: 'Nina', phone: '555', billing: { firstName: 'Nina', city: 'Leeds' } });
  render(<><CustomersScreen /><PortalHost /></>);
  fireEvent.click(screen.getByTestId('customers-add'));
  changeForm('email@example.com', created.email);
  changeForm('First name', 'Nia');
  fireEvent.click(screen.getByTestId('customer-add-billing'));
  change('City', 'Leeds');
  await submit();
  expect(screen.getByText(BILLING_NOT_SAVED)).toBeTruthy();
  changeForm('First name', 'Nina');
  changeForm('Phone number', '555');
  await submit();
  const context = { connectorId: 'medusa', baseUrl: 'https://store.test', headers: { Authorization: 'Bearer t' }, fetch: expect.any(Function) };
  expect(createCustomer).toHaveBeenCalledExactlyOnceWith(context, { email: created.email, firstName: 'Nia' });
  expect(updateCustomer).toHaveBeenCalledTimes(2);
  expect(updateCustomer).toHaveBeenNthCalledWith(2, context, 'nia', {
    firstName: 'Nina', phone: '555', billing: { firstName: 'Nina', city: 'Leeds' },
  });
});

describe('CustomerEditor optional details', () => {
  const OPTIONAL = 'Addresses and other optional details';
  const disabled = (testID: string) => screen.getByTestId(testID).getAttribute('aria-disabled') === 'true';
  it('starts a new customer with name, email and phone, and opens each address block from its add button', () => {
    render(<CustomerEditor customer={null} save={vi.fn()} onUnauthorized={vi.fn()} optionalDetails />);
    for (const placeholder of ['First name', 'Last name', 'email@example.com', 'Phone number']) {
      expect(screen.getByPlaceholderText(placeholder)).toBeTruthy();
    }
    expect(screen.getByText(OPTIONAL)).toBeTruthy();
    expect(screen.queryByLabelText('Address line 1')).toBeNull();
    expect(screen.queryByText('Same as billing')).toBeNull();
    expect(screen.getByTestId('customer-add-shipping')).toBeTruthy();
    fireEvent.click(screen.getByTestId('customer-add-billing'));
    expect(input('Address line 1')).toBeTruthy();
    expect(screen.queryByTestId('customer-add-billing')).toBeNull();
    expect(screen.getByTestId('customer-add-shipping')).toBeTruthy();
    fireEvent.click(screen.getByTestId('customer-add-shipping'));
    expect(screen.getByText('Same as billing')).toBeTruthy();
    expect(screen.getByTestId('customer-shipping-different')).toBeTruthy();
    expect(screen.queryByTestId('customer-add-billing')).toBeNull();
    expect(screen.queryByTestId('customer-add-shipping')).toBeNull();
  });
  it('opens the shipping fields when Shipping Address is pressed with the billing block closed', () => {
    render(<CustomerEditor customer={null} save={vi.fn()} onUnauthorized={vi.fn()} optionalDetails />);
    fireEvent.click(screen.getByTestId('customer-add-shipping'));
    expect(input('Shipping address line 1')).toBeTruthy();
    expect(screen.queryByTestId('customer-shipping-different')).toBeNull();
    expect(screen.queryByLabelText('Address line 1')).toBeNull();
    expect(screen.getByTestId('customer-add-billing')).toBeTruthy();
    change('Shipping address line 1', '2 Dock Rd');
    fireEvent.click(screen.getByTestId('customer-add-billing'));
    expect(input('Address line 1')).toBeTruthy();
    expect(input('Shipping address line 1').value).toBe('2 Dock Rd');
  });
  it('saves a shipping address typed with no billing block as shipping alone', async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    render(<CustomerEditor customer={null} save={save} onUnauthorized={vi.fn()} optionalDetails />);
    fireEvent.click(screen.getByTestId('customer-add-shipping'));
    change('Shipping address line 1', '2 Dock Rd');
    change('Shipping city', 'Hull');
    changeForm('email@example.com', 'nia@example.com');
    await submit();
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.any(Object), undefined, { address1: '2 Dock Rd', city: 'Hull' });
  });
  it('still opens shipping as Same as billing when billing was opened first', () => {
    render(<CustomerEditor customer={null} save={vi.fn()} onUnauthorized={vi.fn()} optionalDetails />);
    fireEvent.click(screen.getByTestId('customer-add-billing'));
    fireEvent.click(screen.getByTestId('customer-add-shipping'));
    expect(screen.getByText('Same as billing')).toBeTruthy();
    expect(screen.getByTestId('customer-shipping-different')).toBeTruthy();
    expect(screen.queryByLabelText('Shipping address line 1')).toBeNull();
  });
  it('opens both blocks for an edit with a stored billing address', async () => {
    render(<CustomerEditor customer={ada} save={vi.fn()} onUnauthorized={vi.fn()} optionalDetails
      loadAddresses={async () => ({ billing: stored })} />);
    await waitFor(() => expect(input('Address line 1').value).toBe('1 Old St'));
    expect(screen.getByText('Same as billing')).toBeTruthy();
    expect(screen.queryByTestId('customer-add-billing')).toBeNull();
    expect(screen.queryByTestId('customer-add-shipping')).toBeNull();
    expect(screen.getByTestId('customer-add-company')).toBeTruthy();
  });
  it('keeps both blocks closed for an edit with no stored address', async () => {
    render(<CustomerEditor customer={ada} save={vi.fn()} onUnauthorized={vi.fn()} optionalDetails loadAddresses={async () => ({})} />);
    await waitFor(() => expect(disabled('customer-add-billing')).toBe(false));
    expect(disabled('customer-add-shipping')).toBe(false);
    expect(screen.queryByLabelText('Address line 1')).toBeNull();
    expect(screen.queryByText('Same as billing')).toBeNull();
    expect(screen.queryByLabelText('Shipping address line 1')).toBeNull();
  });
  it('opens only the shipping block for an edit with only a stored shipping address', async () => {
    render(<CustomerEditor customer={ada} save={vi.fn()} onUnauthorized={vi.fn()} optionalDetails
      loadAddresses={async () => ({ shipping: { address1: '2 Dock Rd', city: 'Hull' } })} />);
    await waitFor(() => expect(input('Shipping address line 1').value).toBe('2 Dock Rd'));
    expect(screen.queryByLabelText('Address line 1')).toBeNull();
    expect(screen.getByTestId('customer-add-billing')).toBeTruthy();
    expect(screen.queryByTestId('customer-add-shipping')).toBeNull();
  });
  it('shows the load failure and disables the add buttons when the addresses do not load', async () => {
    render(<CustomerEditor customer={ada} save={vi.fn()} onUnauthorized={vi.fn()} optionalDetails
      loadAddresses={async () => { throw new CustomerServiceError('network', 'offline'); }} />);
    expect(await screen.findByText(BILLING_LOAD_FAILED)).toBeTruthy();
    expect(disabled('customer-add-billing')).toBe(true);
    expect(disabled('customer-add-shipping')).toBe(true);
  });
  /** The label of the address field with the focus, if any. */
  const focusedAddress = () => {
    const label = document.activeElement?.getAttribute('aria-label') ?? '';
    return /address|city|state|postal|country/i.test(label) ? label : null;
  };
  const press = (testID: string) => {
    screen.getByTestId(testID).focus();
    fireEvent.click(screen.getByTestId(testID));
  };
  const addCustomer = () => render(<CustomerEditor customer={null} save={vi.fn().mockRejectedValue(new Error('failed'))}
    onUnauthorized={vi.fn()} optionalDetails />);
  it('puts the cursor in Address line 1 of the block just added, once', async () => {
    addCustomer();
    press('customer-add-billing');
    expect(focusedAddress()).toBe('Address line 1');
    input('City').focus();
    change('City', 'Hull');
    changeForm('email@example.com', 'nia@example.com');
    await submit();
    expect(screen.getByText(CUSTOMER_SAVE_FAILED)).toBeTruthy();
    expect(focusedAddress()).toBe('City');
  });
  it('leaves the cursor out of both blocks when shipping is added as Same as billing', () => {
    addCustomer();
    press('customer-add-billing');
    press('customer-add-shipping');
    expect(screen.getByText('Same as billing')).toBeTruthy();
    expect(focusedAddress()).toBeNull();
    press('customer-shipping-different');
    expect(input('Shipping address line 1')).toBeTruthy();
    expect(focusedAddress()).toBeNull();
  });
  it('puts the cursor in shipping when it is added alone, and not again after Same as billing and back', () => {
    addCustomer();
    press('customer-add-shipping');
    expect(focusedAddress()).toBe('Shipping address line 1');
    press('customer-shipping-same');
    press('customer-shipping-different');
    expect(input('Shipping address line 1')).toBeTruthy();
    expect(focusedAddress()).toBeNull();
    press('customer-add-billing');
    expect(focusedAddress()).toBe('Address line 1');
  });
  it.each([true, false])('does not move the cursor for stored addresses (optionalDetails: %s)', async (optionalDetails) => {
    const addresses = { billing: stored, shipping: { address1: '2 Dock Rd', city: 'Hull' } };
    const props = { save: vi.fn(), onUnauthorized: vi.fn(), optionalDetails };
    const { unmount } = render(<CustomerEditor {...props} customer={{ ...ada, ...addresses }} />);
    expect(input('Shipping address line 1').value).toBe('2 Dock Rd');
    expect(focusedAddress()).toBeNull();
    unmount();
    const { load, settle } = deferredLoad(addresses);
    load.mockRejectedValueOnce(new Error('offline'));
    render(<CustomerEditor {...props} customer={ada} loadAddresses={load} />);
    press((await screen.findByTestId('customer-addresses-retry')).dataset.testid!);
    await settle();
    expect(input('Shipping address line 1').value).toBe('2 Dock Rd');
    expect(focusedAddress()).toBeNull();
  });
  it('opens both blocks at once without optionalDetails (the cart dialogs)', () => {
    render(<CustomerEditor customer={null} save={vi.fn()} onUnauthorized={vi.fn()} />);
    expect(input('Address line 1')).toBeTruthy();
    expect(screen.getByText('Same as billing')).toBeTruthy();
    expect(screen.queryByText(OPTIONAL)).toBeNull();
  });
});

describe('CustomerEditor company', () => {
  it('shows TallyUI\'s Company field, empty, on a new customer', () => {
    render(<CustomerEditor customer={null} save={vi.fn()} onUnauthorized={vi.fn()} optionalDetails />);
    const company = screen.getByTestId('customer-add-company');
    expect(screen.getAllByTestId(/^customer-add-/)).toEqual([
      company, screen.getByTestId('customer-add-billing'), screen.getByTestId('customer-add-shipping'),
    ]);
    expect(company.textContent).toBe('Company');
    expect(companyField()).toBeNull();
    fireEvent.click(company);
    expect(screen.queryByTestId('customer-add-company')).toBeNull();
    expect(companyField().value).toBe('');
  });
  it('always shows the field without optionalDetails', () => {
    render(<CustomerEditor customer={null} save={vi.fn()} onUnauthorized={vi.fn()} />);
    expect(screen.queryByTestId('customer-add-company')).toBeNull();
    expect(companyField().value).toBe('');
  });
  it('lets the cashier add a blank company while addresses load and keeps the field open', async () => {
    const { load, settle } = deferredLoad({ billing: stored });
    render(<CustomerEditor customer={{ ...ada, company: '  ' }} save={vi.fn()} onUnauthorized={vi.fn()}
      optionalDetails loadAddresses={load} />);
    fireEvent.click(screen.getByTestId('customer-add-company'));
    expect(companyField().value).toBe('  ');
    await settle();
    expect(companyField().value).toBe('  ');
  });
  it('shows a stored company and keeps the field open when cleared', async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    render(<CustomerEditor customer={{ ...ada, company: 'Acme' }} save={save} onUnauthorized={vi.fn()} optionalDetails />);
    expect(screen.queryByTestId('customer-add-company')).toBeNull();
    expect(companyField().value).toBe('Acme');
    fireEvent.change(companyField(), { target: { value: '' } });
    expect(companyField().value).toBe('');
    await submit();
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ company: '' }), undefined, undefined);
  });
  it('prefills the stored company when editing', () => {
    render(<CustomerEditor customer={{ ...ada, company: 'Acme' }} save={vi.fn()} onUnauthorized={vi.fn()} />);
    expect(companyField().value).toBe('Acme');
  });
  it('saves a new customer with an empty company when the button was never pressed', async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    render(<CustomerEditor customer={null} save={save} onUnauthorized={vi.fn()} optionalDetails />);
    changeForm('email@example.com', 'nia@example.com');
    await submit();
    expect(save).toHaveBeenCalledExactlyOnceWith({
      firstName: '', lastName: '', email: 'nia@example.com', phone: '', company: '', address: '',
    }, undefined, undefined);
  });
  it('saves the typed company', async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    render(<CustomerEditor customer={null} save={save} onUnauthorized={vi.fn()} optionalDetails />);
    changeForm('email@example.com', 'nia@example.com');
    fireEvent.click(screen.getByTestId('customer-add-company'));
    fireEvent.change(companyField(), { target: { value: 'Acme Ltd' } });
    await submit();
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ company: 'Acme Ltd' }), undefined, undefined);
  });
});
