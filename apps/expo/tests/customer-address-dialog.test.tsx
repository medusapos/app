// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { PortalHost } from '@tallyui/primitives';
import type { CustomerFormProps } from '@tallyui/components';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectorUnauthorizedError, CustomerServiceError, type Customer, type CustomerPatch } from '@tallyui/core';
import { CustomerAddressDialog, CUSTOMER_GONE, CUSTOMER_LOAD_FAILED, CUSTOMER_LOADING } from '../components/customer-address-dialog';
import { CUSTOMER_SAVE_UNANSWERED, NETWORK_ERROR_TEXT } from '../components/customer-editor';
import { MEDUSA_TAX_ID_TYPES } from '../lib/customer-tax-ids';
import { LIMIT_MESSAGE } from '../lib/limited-fetch';

const ada: Customer = { id: 'ada', name: 'Ada Lovelace', firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com' };
const stored = { firstName: 'Ada', address1: '1 Old St', city: 'London', postcode: 'N1 1AA', country: 'GB' };

afterEach(() => { cleanup(); });

function setup(getCustomer: (id: string) => Promise<Customer | null> = async () => ada,
  { cartSide = 'right', phone = false, taxIds }: { cartSide?: 'left' | 'right'; phone?: boolean; taxIds?: CustomerFormProps['taxIds'] } = {}) {
  const fakes = {
    taxIds,
    getCustomer: vi.fn(getCustomer),
    loadAddresses: vi.fn(async () => ({ billing: stored })),
    update: vi.fn(async (_id: string, patch: CustomerPatch): Promise<Customer> => ({ ...ada, ...patch })),
    onSaved: vi.fn(), onClose: vi.fn(), onUnauthorized: vi.fn(),
  };
  const view = render(<><CustomerAddressDialog customerId="ada" {...fakes} cartSide={cartSide} phone={phone} /><PortalHost /></>);
  const rerender = (customerId: string | null) => view.rerender(<><CustomerAddressDialog customerId={customerId} {...fakes}
    cartSide={cartSide} phone={phone} /><PortalHost /></>);
  return { ...fakes, rerender };
}
const settle = () => act(async () => {});
const input = (label: string) => screen.getByLabelText(label, { exact: true }) as HTMLInputElement;
const saveCustomer = () => act(async () => { fireEvent.click(screen.getByTestId('customer-save')); });

describe('CustomerAddressDialog', () => {
  it('shows no Tax ID section without taxIds', async () => {
    setup();
    await settle();
    expect(screen.getByTestId('customer-save')).toBeTruthy();
    expect(screen.queryByText('Tax ID')).toBeNull();
    expect(screen.queryByTestId('customer-form-tax-ids-add')).toBeNull();
  });

  it('shows the sale’s existing ID without a save-to-customer control', async () => {
    setup(undefined, { taxIds: { value: [{ type: 'eu_vat', value: 'DE123456789', country: 'DE' }],
      types: MEDUSA_TAX_ID_TYPES, onChange: vi.fn() } });
    await settle();
    expect((screen.getByTestId('customer-form-tax-ids-0-value') as HTMLInputElement).value).toBe('DE123456789');
    expect(screen.queryByTestId('customer-form-tax-ids-save')).toBeNull();
  });

  it('closes immediately after editing only a sale Tax ID', async () => {
    const onChange = vi.fn(() => true);
    const { onClose, update } = setup(undefined, { taxIds: {
      value: [{ type: 'eu_vat', value: 'FR40303265045' }], types: MEDUSA_TAX_ID_TYPES, onChange,
    } });
    await settle();
    const field = screen.getByTestId('customer-form-tax-ids-0-value');
    fireEvent.change(field, { target: { value: 'DE123456789' } });
    fireEvent.blur(field);
    fireEvent.click(screen.getByTestId('customer-address-close'));
    expect(onChange).toHaveBeenCalledExactlyOnceWith([{ type: 'eu_vat', value: 'DE123456789' }]);
    expect(onClose).toHaveBeenCalledOnce();
    expect(screen.queryByTestId('customer-discard')).toBeNull();
    expect(update).not.toHaveBeenCalled();
  });

  it('treats the loaded billing address as the starting address', async () => {
    const { onClose } = setup();
    await settle();
    expect(input('City').value).toBe('London');
    fireEvent.click(screen.getByTestId('customer-address-close'));
    expect(onClose).toHaveBeenCalledOnce();
    expect(screen.queryByTestId('customer-discard')).toBeNull();
  });

  it('asks after switching off Same as billing and drops the question when the customer leaves the cart', async () => {
    const { rerender, onClose } = setup();
    await settle();
    fireEvent.click(screen.getByTestId('customer-shipping-different'));
    fireEvent.click(screen.getByTestId('customer-address-close'));
    expect(screen.getByTestId('customer-discard')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    rerender(null);
    expect(screen.queryByTestId('customer-discard')).toBeNull();
    expect(screen.queryByTestId('customer-address-dialog')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it.each([true, false])('commits a picked EU VAT ID on blur (accepted: %s)', async (accepted) => {
    const onChange = vi.fn(() => accepted);
    setup(undefined, { taxIds: { value: [], types: MEDUSA_TAX_ID_TYPES, onChange } });
    await settle();
    fireEvent.click(screen.getByTestId('customer-form-tax-ids-add'));
    fireEvent.click(screen.getByTestId('customer-form-tax-ids-0-type'));
    fireEvent.click(await screen.findByTestId('customer-form-tax-ids-0-type-eu_vat'));
    const field = screen.getByTestId('customer-form-tax-ids-0-value');
    fireEvent.change(field, { target: { value: 'FR40303265045' } });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.blur(field);
    expect(onChange).toHaveBeenCalledExactlyOnceWith([{ type: 'eu_vat', value: 'FR40303265045' }]);
    if (accepted) expect(screen.queryByTestId('customer-form-tax-ids-error')).toBeNull();
    else expect(screen.getByTestId('customer-form-tax-ids-error')).toBeTruthy();
  });

  it('shows the loading text, then the editor with the fetched customer and their stored billing address', async () => {
    let resolveCustomer!: (customer: Customer | null) => void;
    const { getCustomer, loadAddresses } = setup(() => new Promise((resolve) => { resolveCustomer = resolve; }));
    const dialog = screen.getByTestId('customer-address-dialog');
    expect(within(dialog).getByText('Edit customer address')).toBeTruthy();
    expect(within(dialog).getByText(CUSTOMER_LOADING)).toBeTruthy();
    await act(async () => { resolveCustomer(ada); });
    expect(getCustomer).toHaveBeenCalledExactlyOnceWith('ada');
    expect(loadAddresses).toHaveBeenCalledExactlyOnceWith('ada');
    expect((screen.getByPlaceholderText('First name') as HTMLInputElement).value).toBe('Ada');
    expect(input('City').value).toBe('London');
    expect(screen.queryByText(CUSTOMER_LOADING)).toBeNull();
  });

  it('saves a changed billing city through update alone, then reports the customer and closes', async () => {
    const { update, onSaved, onClose } = setup();
    await settle();
    fireEvent.change(input('City'), { target: { value: 'Leeds' } });
    await saveCustomer();
    expect(update).toHaveBeenCalledExactlyOnceWith('ada', { billing: { ...stored, city: 'Leeds' } });
    expect(onSaved).toHaveBeenCalledExactlyOnceWith({ ...ada, billing: { ...stored, city: 'Leeds' } });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes without updating or reporting when nothing changed', async () => {
    const { update, onSaved, onClose } = setup();
    await settle();
    await saveCustomer();
    expect(update).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('says the customer is gone when the store has no such customer', async () => {
    setup(async () => null);
    await settle();
    expect(screen.getByText(CUSTOMER_GONE)).toBeTruthy();
    expect(screen.queryByTestId('customer-address-retry')).toBeNull();
    expect(screen.queryByTestId('customer-save')).toBeNull();
  });

  it('shows the load failure and reports unauthorized credentials', async () => {
    const { onUnauthorized } = setup(async () => { throw new ConnectorUnauthorizedError('HTTP 401', 401); });
    await settle();
    expect(screen.getByText(CUSTOMER_LOAD_FAILED)).toBeTruthy();
    expect(onUnauthorized).toHaveBeenCalledExactlyOnceWith();
    expect(screen.queryByTestId('customer-save')).toBeNull();
  });

  it.each([ada, null])('retries a failed read through a 401 and loads the store answer %j', async (answer) => {
    let resolve!: (customer: Customer | null) => void;
    const { getCustomer, onUnauthorized } = setup(async () => { throw new Error('offline'); });
    await settle();
    getCustomer.mockRejectedValueOnce(new ConnectorUnauthorizedError('expired', 401))
      .mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    await act(async () => { fireEvent.click(screen.getByTestId('customer-address-retry')); });
    expect(screen.getByText(CUSTOMER_LOAD_FAILED)).toBeTruthy();
    expect(onUnauthorized).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByTestId('customer-address-retry'));
    expect(screen.getByText(CUSTOMER_LOADING)).toBeTruthy();
    expect(screen.getByTestId('customer-address-close')).toBeTruthy();
    expect(screen.queryByTestId('customer-address-retry')).toBeNull();
    expect(getCustomer.mock.calls).toEqual([['ada'], ['ada'], ['ada']]);
    await act(async () => { resolve(answer); });
    if (answer) expect(input('City').value).toBe('London');
    else expect(screen.getByText(CUSTOMER_GONE)).toBeTruthy();
    expect(screen.queryByTestId('customer-address-retry')).toBeNull();
  });

  it.each([null, 'nia'])('ignores a late retry 401 after moving to %s', async (id) => {
    let reject!: (error: Error) => void;
    const { getCustomer, onUnauthorized, rerender } = setup(async () => { throw new Error('offline'); });
    await settle();
    getCustomer.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }))
      .mockResolvedValue({ id: 'nia', name: 'Nia', email: 'nia@example.com' });
    fireEvent.click(screen.getByTestId('customer-address-retry'));
    rerender(id);
    await act(async () => { reject(new ConnectorUnauthorizedError('expired', 401)); });
    expect(onUnauthorized).not.toHaveBeenCalled();
    if (id) expect(screen.getByDisplayValue('nia@example.com')).toBeTruthy();
    else expect(screen.queryByTestId('customer-address-dialog')).toBeNull();
  });

  it.each([['down', NETWORK_ERROR_TEXT], [LIMIT_MESSAGE, CUSTOMER_SAVE_UNANSWERED]])('stays open with its message when the update fails: %s', async (cause, text) => {
    const { update, onSaved, onClose } = setup();
    update.mockRejectedValue(new CustomerServiceError('network', cause));
    await settle();
    fireEvent.change(input('City'), { target: { value: 'Leeds' } });
    await saveCustomer();
    expect(update).toHaveBeenCalledTimes(1);
    expect(within(screen.getByTestId('customer-address-dialog')).getByRole('alert').textContent).toBe(text);
    expect(onSaved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    // Typed, sent and not answered, then put back: both go out again.
    const typePhone = (value: string) => fireEvent.change(screen.getByPlaceholderText('Phone number'), { target: { value } });
    typePhone('2');
    await saveCustomer();
    typePhone('');
    fireEvent.change(input('City'), { target: { value: 'London' } });
    await saveCustomer();
    expect(update).toHaveBeenLastCalledWith('ada', { phone: '', billing: stored });
  });

  it('a save that settles after the dialog closed reports nothing', async () => {
    const { update, onSaved, onClose, rerender } = setup();
    await settle();
    fireEvent.change(input('City'), { target: { value: 'Leeds' } });
    let resolveUpdate!: (customer: Customer) => void;
    update.mockReturnValue(new Promise((resolve) => { resolveUpdate = resolve; }));
    await saveCustomer();
    expect(update).toHaveBeenCalledTimes(1);
    rerender(null);
    await act(async () => { resolveUpdate({ ...ada, billing: { ...stored, city: 'Leeds' } }); });
    expect(onSaved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  const refusal = 'Address with id: a1 was not found';
  async function saveRefused(status = 404) {
    const view = setup();
    view.update.mockRejectedValue(new CustomerServiceError('invalid', refusal, { status }));
    await settle();
    fireEvent.change(input('City'), { target: { value: 'Leeds' } });
    view.getCustomer.mockClear();
    return view;
  }

  it.each<[string, number, () => Promise<Customer | null>, string | undefined, number]>([
    ['gone', 404, async () => null, CUSTOMER_GONE, 0], ['still there', 404, async () => ada, refusal, 0],
    ['not readable', 404, async () => { throw new Error('offline'); }, refusal, 0],
    ['behind a 401', 404, async () => { throw new ConnectorUnauthorizedError('expired', 401); }, undefined, 1],
    ['not asked for after a 400', 400, async () => null, refusal, 0],
  ])('a refused save while the customer is %s', async (_case, status, read, text, signedOut) => {
    const { getCustomer, onSaved, onClose, onUnauthorized } = await saveRefused(status);
    getCustomer.mockImplementation(read);
    await saveCustomer();
    expect(getCustomer.mock.calls).toEqual(status === 404 ? [['ada']] : []);
    expect(within(screen.getByTestId('customer-address-dialog')).queryByRole('alert')?.textContent).toBe(text);
    expect(input('City').value).toBe('Leeds');
    expect(onUnauthorized).toHaveBeenCalledTimes(signedOut);
    expect(onSaved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it.each([null, 'nia'])('says nothing when it moved to %s before the store said the customer is gone', async (id) => {
    const { getCustomer, onSaved, onClose, rerender } = await saveRefused();
    const read = Promise.withResolvers<null>();
    getCustomer.mockReturnValueOnce(read.promise).mockResolvedValue({ id: 'nia', name: 'Nia', email: 'nia@example.com' });
    await saveCustomer();
    rerender(id);
    await act(async () => { read.resolve(null); });
    if (id) expect(screen.getByDisplayValue('nia@example.com')).toBeTruthy();
    expect(screen.queryByText(CUSTOMER_GONE)).toBeNull();
    expect(onSaved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  const side = () => screen.getByTestId('customer-address-dialog').getAttribute('data-side');

  it('opens from the left, over the products, when the cart is on the right', async () => {
    setup();
    expect(side()).toBe('left');
    await settle();
    const footer = screen.getByTestId('customer-address-footer');
    expect(within(footer).getByTestId('customer-save')).toBeTruthy();
    expect(within(footer).getByTestId('customer-address-close')).toBeTruthy();
    expect(screen.getByTestId('customer-address-x')).toBeTruthy();
  });

  it('opens from the right when the cart is on the left', () => {
    setup(undefined, { cartSide: 'left' });
    expect(side()).toBe('right');
  });

  it('keeps the right edge on a phone', () => {
    setup(undefined, { cartSide: 'right', phone: true });
    expect(side()).toBe('right');
  });

  for (const [name, testID] of [['✕', 'customer-address-x'], ['Close', 'customer-address-close']]) {
    it(`${name} closes without saving`, async () => {
      const { update, onSaved, onClose } = setup();
      await settle();
      fireEvent.change(input('City'), { target: { value: 'Leeds' } });
      await act(async () => { fireEvent.click(screen.getByTestId(testID)); });
      fireEvent.click(screen.getByTestId('customer-discard-confirm'));
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(update).not.toHaveBeenCalled();
      expect(onSaved).not.toHaveBeenCalled();
    });
  }

  it('offers Close while the customer loads', () => {
    const { onClose } = setup(() => new Promise(() => {}));
    const footer = screen.getByTestId('customer-address-footer');
    expect(within(footer).getByTestId('customer-address-close')).toBeTruthy();
    expect(screen.queryByTestId('customer-save')).toBeNull();
    fireEvent.click(screen.getByTestId('customer-address-close'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  describe('when the network returns', () => {
    const network = (state: 'online' | 'offline') => act(async () => { window.dispatchEvent(new Event(state)); });
    /** Opens the sheet online and drops the connection before the read answers with `error`. */
    async function failOffline(error: Error) {
      const read = Promise.withResolvers<Customer>();
      const fakes = setup(() => read.promise);
      await network('offline');
      await act(async () => { read.reject(error); });
      expect(screen.getByText(CUSTOMER_LOAD_FAILED)).toBeTruthy();
      return fakes;
    }

    it('reads a failed customer again once per return, and keeps the failure when that fails too', async () => {
      const { getCustomer } = await failOffline(new Error('offline'));
      await network('online');
      expect(getCustomer).toHaveBeenCalledTimes(2);
      expect(screen.getByText(CUSTOMER_LOAD_FAILED)).toBeTruthy();
      expect(screen.getByTestId('customer-address-retry')).toBeTruthy();
      getCustomer.mockResolvedValue(ada);
      await network('offline');
      expect(getCustomer).toHaveBeenCalledTimes(2);
      await network('online');
      expect(getCustomer.mock.calls).toEqual([['ada'], ['ada'], ['ada']]);
      expect(input('City').value).toBe('London');
    });

    it('does not repeat a read refused because of the sign-in', async () => {
      const { getCustomer } = await failOffline(new ConnectorUnauthorizedError('expired', 401));
      await network('online');
      expect(getCustomer).toHaveBeenCalledOnce();
    });

    it.each(['loaded', 'loading', 'closed'])('reads nothing for a customer that is %s', async (state) => {
      const { getCustomer, rerender } = state === 'closed' ? await failOffline(new Error('offline'))
        : setup(state === 'loading' ? () => new Promise(() => {}) : undefined);
      if (state === 'closed') rerender(null);
      await network('offline');
      await network('online');
      expect(getCustomer).toHaveBeenCalledOnce();
    });
  });
});
