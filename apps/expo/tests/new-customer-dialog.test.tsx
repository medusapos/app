// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { PortalHost } from '@tallyui/primitives';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CustomerServiceError, type Customer, type CustomerInput, type CustomerPatch } from '@tallyui/core';
import { NewCustomerDialog } from '../components/new-customer-dialog';
import { CUSTOMER_SAVE_FAILED } from '../components/customer-editor';
import { setWindowWidth } from './window-width';

const ada: Customer = { id: 'ada', name: 'Ada', firstName: 'Ada', email: 'ada@example.com' };
const nia: Customer = { id: 'nia', name: 'Nia', firstName: 'Nia', email: 'nia@example.com' };

afterEach(() => { cleanup(); });

function setup(defaultCountry?: string) {
  const fakes = {
    defaultCountry,
    create: vi.fn(async (_input: CustomerInput): Promise<Customer> => nia),
    update: vi.fn(async (id: string, patch: CustomerPatch): Promise<Customer> => ({ ...ada, id, ...patch })),
    onSaved: vi.fn(), onAdded: vi.fn(), onOpenChange: vi.fn(), onUnauthorized: vi.fn(),
  };
  const view = render(<><NewCustomerDialog open {...fakes} /><PortalHost /></>);
  const rerender = (open: boolean) => view.rerender(<><NewCustomerDialog open={open} {...fakes} /><PortalHost /></>);
  return { ...fakes, rerender };
}
function fill(email: string, firstName: string) {
  fireEvent.change(screen.getByPlaceholderText('email@example.com'), { target: { value: email } });
  fireEvent.change(screen.getByPlaceholderText('First name'), { target: { value: firstName } });
}
const saveCustomer = () => act(async () => { fireEvent.click(screen.getByTestId('customer-save')); });

describe('NewCustomerDialog', () => {
  it.each([767, 768])('keeps the Add actions and save error outside the scrolling fields at %i px', async (width) => {
    setWindowWidth(width);
    const { create } = setup();
    create.mockRejectedValue(new Error('failed'));
    fill(ada.email!, 'Ada');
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

  it('cancels without saving', () => {
    const { create, onOpenChange } = setup();
    fill(ada.email!, 'Ada');
    fireEvent.click(screen.getByTestId('customer-cancel'));
    fireEvent.click(screen.getByTestId('customer-discard-confirm'));
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
    expect(create).not.toHaveBeenCalled();
  });

  it.each(['billing', 'shipping'])('cancels immediately after opening the empty company and %s blocks', (block) => {
    const { onOpenChange } = setup('dk');
    fireEvent.click(screen.getByTestId('customer-add-company'));
    fireEvent.click(screen.getByTestId(`customer-add-${block}`));
    expect(screen.getByTestId(`customer-${block}-country`).textContent).toBe('Denmark');
    fireEvent.click(screen.getByTestId('customer-cancel'));
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
    expect(screen.queryByTestId('customer-discard')).toBeNull();
  });

  it('shows an email error without creating a customer for a malformed address', async () => {
    const { create } = setup();
    fill('ada@example', 'Ada');
    await saveCustomer();
    expect(screen.getByTestId('customer-form-email-error').textContent).toBe('Invalid email address');
    expect(create).not.toHaveBeenCalled();
  });

  it('a save that settles after the dialog closed reports nothing', async () => {
    const { create, onSaved, onAdded, onOpenChange, rerender } = setup();
    fill(ada.email!, 'Ada');
    let resolveCreate!: (customer: Customer) => void;
    create.mockReturnValue(new Promise((resolve) => { resolveCreate = resolve; }));
    await saveCustomer();
    expect(create).toHaveBeenCalledTimes(1);
    rerender(false);
    await act(async () => { resolveCreate(ada); });
    expect(onSaved).not.toHaveBeenCalled();
    expect(onAdded).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it('a late save does not leak its customer into the next opening', async () => {
    const { create, update, onSaved, onOpenChange, rerender } = setup();
    fill(ada.email!, 'Ada');
    let resolveCreate!: (customer: Customer) => void;
    create.mockReturnValueOnce(new Promise((resolve) => { resolveCreate = resolve; }));
    await saveCustomer();
    rerender(false);
    rerender(true);
    await act(async () => { resolveCreate(ada); });
    fill(nia.email!, 'Nia');
    await saveCustomer();
    expect(create).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenLastCalledWith({ email: nia.email, firstName: 'Nia' });
    expect(update).not.toHaveBeenCalled();
    expect(onSaved).toHaveBeenCalledExactlyOnceWith(nia);
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('reads v2\'s "Add Customer" in its title and on its save button', () => {
    setup();
    const dialog = screen.getByTestId('new-customer-dialog');
    expect(within(dialog).getByRole('heading', { name: 'Add Customer' })).toBeTruthy();
    expect(screen.getByTestId('customer-save').textContent).toBe('Add Customer');
    expect(screen.queryByText('Save customer')).toBeNull();
  });

  it('starts with name, email and phone, the addresses behind their add buttons', () => {
    setup();
    expect(screen.getByText('Addresses and other optional details')).toBeTruthy();
    expect(screen.getByTestId('customer-add-billing').textContent).toContain('Billing Address');
    expect(screen.getByTestId('customer-add-shipping').textContent).toContain('Shipping Address');
    expect(screen.queryByLabelText('Address line 1')).toBeNull();
    fireEvent.click(screen.getByTestId('customer-add-billing'));
    expect(screen.getByLabelText('Address line 1')).toBeTruthy();
  });

  it('shows and saves the store country when only billing is added', async () => {
    const { update } = setup('dk');
    fireEvent.change(screen.getByPlaceholderText('email@example.com'), { target: { value: nia.email } });
    fireEvent.click(screen.getByTestId('customer-add-billing'));
    expect(screen.getByTestId('customer-billing-country').textContent).toBe('Denmark');
    await saveCustomer();
    expect(update).toHaveBeenCalledExactlyOnceWith(nia.id, { billing: { country: 'DK' } });
  });

  it('shows the store country when shipping is added first', () => {
    setup('dk');
    fireEvent.click(screen.getByTestId('customer-add-shipping'));
    expect(screen.getByTestId('customer-shipping-country').textContent).toBe('Denmark');
  });

  it('leaves the billing country empty without a store country', () => {
    setup();
    fireEvent.click(screen.getByTestId('customer-add-billing'));
    expect(screen.getByTestId('customer-billing-country').textContent).toBe('Select a country');
  });

  it('sends a phone taken away again after an unanswered address', async () => {
    const { create, update } = setup();
    update.mockRejectedValue(new CustomerServiceError('network', 'offline'));
    fill(nia.email!, 'Nia');
    fireEvent.click(screen.getByTestId('customer-add-billing'));
    fireEvent.change(screen.getByLabelText('City'), { target: { value: 'Leeds' } });
    for (const value of ['', '2', '']) {
      fireEvent.change(screen.getByPlaceholderText('Phone number'), { target: { value } });
      await saveCustomer();
    }
    expect(create).toHaveBeenCalledOnce();
    expect(update.mock.calls.map((call) => call[1].phone)).toEqual([undefined, '2', '']);
  });

  it('reports the final customer to onAdded once, after its billing address is saved', async () => {
    const { create, update, onSaved, onAdded, onOpenChange } = setup();
    const billed: Customer = { ...nia, billing: { city: 'Leeds' } };
    update.mockResolvedValueOnce(billed);
    fill(nia.email!, 'Nia');
    fireEvent.click(screen.getByTestId('customer-add-billing'));
    const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label, { exact: true }), { target: { value } });
    change('Address line 1', '1 Market St');
    change('City', 'Leeds');
    change('Postal code', 'LS1 1AA');
    fireEvent.click(screen.getByTestId('customer-billing-country'));
    change('Country search', 'gb');
    fireEvent.click(screen.getByTestId('customer-billing-country-GB'));
    await saveCustomer();
    expect(create).toHaveBeenCalledOnce();
    expect(update).toHaveBeenCalledExactlyOnceWith(nia.id,
      { billing: { firstName: 'Nia', address1: '1 Market St', city: 'Leeds', postcode: 'LS1 1AA', country: 'GB' } });
    expect(onSaved).toHaveBeenCalledTimes(2);
    expect(onSaved).toHaveBeenLastCalledWith(billed);
    expect(onAdded).toHaveBeenCalledExactlyOnceWith(billed);
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
  });
});
