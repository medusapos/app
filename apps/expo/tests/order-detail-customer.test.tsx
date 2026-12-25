// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import * as components from '@tallyui/components';
import type { StoreOrder } from '@tallyui/core';
import { createOrderBuilder, finalizeOrder, type PosOrder } from '@tallyui/pos';
import { PortalHost } from '@tallyui/primitives';
import { OrderDetailSheet } from '../components/order-detail-sheet';
import { StoreOrderDetailSheet } from '../components/store-order-detail-sheet';
import { orderPhone } from '../lib/orders-table';
import { SessionProvider } from '../lib/session-context';

vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));

const ada = { id: 'ada', name: 'Ada Lovelace', email: 'ada@example.com' };
const address = 'Main St 5\nBerlin\nDE';
const shipping = 'Side St 7\nBerlin\nDE';
const taxIds = [{ type: 'eu_vat', value: 'DE123456789' }, { type: 'zz_unknown', value: '42' }];
const formatDate = (iso: string) => iso.slice(0, 10);
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

async function till(customer: PosOrder['customer'], billing?: string, note?: string, extra: { shipping?: string } = {}) {
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
  builder.addLine({ productId: 'shirt', variantId: 'blue', name: 'Blue shirt', unitPrice: { amount: 1200, currency: 'EUR' } });
  builder.addPayment({ method: 'cash', amountMinor: 1200 });
  const order = { ...finalizeOrder(builder.getSnapshot()), customer, note };
  render(<SessionProvider><OrderDetailSheet order={order} billing={billing} phone={orderPhone({ kind: 'local', key: order.id, order }, new Map())}
    {...extra} onClose={vi.fn()} formatDate={formatDate}
    onRetry={vi.fn()} onFlush={vi.fn()} /><PortalHost /></SessionProvider>);
  return within(await screen.findByTestId('order-detail'));
}

async function store(customer: StoreOrder['customer'], billing?: string, note?: string,
  extra: Pick<Parameters<typeof StoreOrderDetailSheet>[0], 'shipping' | 'taxIds' | 'phone'> = {}) {
  const order: StoreOrder = { id: 'order_1', reference: '1001', status: 'completed', placedAt: '2026-11-30T09:00:00.000Z',
    currency: 'EUR', pricesIncludeTax: false, customer, fees: [], taxLines: [], taxMinor: 0, refunds: [],
    lines: [{ id: 'shirt', name: 'Blue shirt', quantity: 1, subtotalMinor: 1200, subtotalTaxMinor: 0, totalMinor: 1200, taxMinor: 0 }],
    discountMinor: 0, discountTaxMinor: 0, coupons: [], shipping: [], totalMinor: 1200, payments: [{ method: 'cash', kind: 'cash', amountMinor: 1200 }] };
  render(<SessionProvider><StoreOrderDetailSheet order={order} billing={billing} note={note} {...extra} onClose={vi.fn()} formatDate={formatDate} />
    <PortalHost /></SessionProvider>);
  return within(await screen.findByTestId('store-order-detail'));
}

function expectBefore(first: HTMLElement, second: HTMLElement) {
  expect(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
}

it.each([
  { source: 'till', show: till, id: 'order-detail-customer' },
  { source: 'store', show: store, id: 'store-order-detail-customer' },
])('limits the $source customer name and email to one line each', async ({ show, id }) => {
  const name = 'A'.repeat(120), email = 'a'.repeat(108) + '@example.com';
  const block = within((await show({ ...ada, name, email })).getByTestId(id));
  for (const value of [name, email]) {
    const style = getComputedStyle(block.getByText(value));
    expect(style.whiteSpace).toBe('nowrap');
    expect(style.textOverflow).toBe('ellipsis');
  }
});

it('P1: the till billing phone follows the name and email and precedes the note', async () => {
  const sheet = await till({ ...ada, billing: { phone: '+44 20 7946 0000' } }, undefined, 'Gift wrap');
  const block = within(sheet.getByTestId('order-detail-customer'));
  const phone = block.getByTestId('order-detail-phone');
  expect(phone.textContent).toBe('+44 20 7946 0000');
  expectBefore(block.getByText(ada.name), phone);
  expectBefore(block.getByTestId('order-detail-email'), phone);
  expectBefore(phone, block.getByTestId('order-detail-note'));
});

it('P2: the store sheet shows the billing phone', async () => {
  const sheet = await store(ada, address, undefined, { phone: '+44 20 7946 0000' });
  expect(sheet.getByTestId('store-order-detail-phone').textContent).toBe('+44 20 7946 0000');
});

it.each([undefined, '  '])('P2: the store sheet omits a missing or blank phone (%s)', async (phone) => {
  const sheet = await store(ada, address, undefined, { phone });
  expect(sheet.queryByTestId('store-order-detail-phone')).toBeNull();
});

it('P3: a phone alone shows the store Customer block', async () => {
  const sheet = await store(null, undefined, undefined, { phone: '+44 20 7946 0000' });
  expect(within(sheet.getByTestId('store-order-detail-customer')).getByTestId('store-order-detail-phone').textContent).toBe('+44 20 7946 0000');
});

it('shows till customer details in order, using the editor labels for tax IDs', async () => {
  const sheet = await till({ ...ada, taxIds }, address, 'Gift wrap', { shipping });
  const block = within(sheet.getByTestId('order-detail-customer'));
  const emailLine = block.getByTestId('order-detail-email');
  const note = block.getByTestId('order-detail-note');
  const billingLine = block.getByTestId('order-detail-billing');
  const shippingLine = block.getByTestId('order-detail-shipping');
  const ids = block.getByTestId('order-detail-tax-ids');
  expect(emailLine.textContent).toBe(ada.email);
  expect(note.textContent).toBe('Customer noteGift wrap');
  expect(shippingLine.textContent).toBe(`Shipping address${shipping}`);
  expect(ids.textContent).toBe('Tax IDsEU VATDE123456789Other42');
  expectBefore(block.getByText(ada.name), emailLine);
  expectBefore(emailLine, note);
  expectBefore(note, billingLine);
  expectBefore(billingLine, shippingLine);
  expectBefore(shippingLine, ids);
});

it('shows both lines of a till customer note', async () => {
  const note = 'Leave at the door\nRing twice';
  const sheet = await till(ada, address, note);
  expect(sheet.getByTestId('order-detail-note-text').textContent).toBe(note);
});

it('shows no note panel for an empty till note', async () => {
  const sheet = await till(ada, address, '');
  expect(sheet.getByTestId('order-detail-customer')).toBeTruthy();
  expect(sheet.queryByTestId('order-detail-note')).toBeNull();
});

it('uses the email as the till customer name without repeating it', async () => {
  const sheet = await till({ ...ada, name: '' });
  const block = within(sheet.getByTestId('order-detail-customer'));
  const avatar = block.getByTestId('order-detail-customer-avatar');
  expect(avatar.querySelector('svg')).toBeTruthy();
  expect(avatar.textContent).toBe('');
  expect(block.getByText(ada.email)).toBeTruthy();
  expect(block.queryByTestId('order-detail-email')).toBeNull();
});

it('shows the guest glyph when the till customer name is only spaces', async () => {
  const sheet = await till({ ...ada, name: '   ' });
  const avatar = sheet.getByTestId('order-detail-customer-avatar');
  expect(avatar.querySelector('svg')).toBeTruthy();
  expect(avatar.textContent).toBe('');
});

it('shows the guest avatar and email for a store customer without a name', async () => {
  const sheet = await store({ ...ada, name: '' });
  const block = within(sheet.getByTestId('store-order-detail-customer'));
  const avatar = block.getByTestId('store-order-detail-customer-avatar');
  expect(avatar.querySelector('svg')).toBeTruthy();
  expect(avatar.textContent).toBe('');
  expect(block.getByText(ada.email)).toBeTruthy();
  expect(block.queryByTestId('store-order-detail-email')).toBeNull();
});

it.each([address, ` ${address} `, '—'])('omits a matching or absent shipping address: %s', async (value) => {
  const sheet = await till(ada, address, undefined, { shipping: value });
  expect(sheet.queryByTestId('order-detail-shipping')).toBeNull();
});

it('shows email, shipping and tax IDs in the store Customer block', async () => {
  const sheet = await store(ada, address, undefined, { shipping, taxIds });
  const block = within(sheet.getByTestId('store-order-detail-customer'));
  expect(block.getByTestId('store-order-detail-email').textContent).toBe(ada.email);
  expect(block.getByTestId('store-order-detail-shipping').textContent).toBe(`Shipping address${shipping}`);
  expect(block.getByTestId('store-order-detail-tax-ids').textContent).toBe('Tax IDsEU VATDE123456789Other42');
});

it('shows the store Customer block for tax IDs alone', async () => {
  const sheet = await store(null, undefined, undefined, { taxIds });
  expect(within(sheet.getByTestId('store-order-detail-customer')).getByText('DE123456789')).toBeTruthy();
});

it('shows Guest and the shipping address in the store Customer block for shipping alone', async () => {
  const sheet = await store(null, undefined, undefined, { shipping, taxIds: [] });
  const block = within(sheet.getByTestId('store-order-detail-customer'));
  expect(block.getByText('Guest')).toBeTruthy();
  expect(block.getByTestId('store-order-detail-shipping').textContent).toBe(`Shipping address${shipping}`);
});

it('C1: the till Customer block groups initials, billing address and note', async () => {
  const text = vi.spyOn(components, 'Text');
  const sheet = await till(ada, address, 'Gift wrap');
  const block = sheet.getByTestId('order-detail-customer');
  expect(block.textContent).toMatch(/^Customer/);
  const title = text.mock.calls.find(([props]) => props.children === 'Customer')?.[0].className?.split(/\s+/);
  expect(title).toContain('text-base');
  expect(title).toContain('text-foreground');
  expect(text.mock.calls.find(([props]) => props.children === ada.name)?.[0].className?.split(/\s+/)).toContain('font-medium');
  const avatar = within(block).getByTestId('order-detail-customer-avatar');
  expect(avatar.textContent).toBe('AL');
  expect(avatar.querySelector('svg')).toBeNull();
  expect(within(block).getByTestId('order-detail-billing').textContent).toBe(`Billing address${address}`);
  const caption = text.mock.calls.find(([props]) => props.children === 'Billing address')?.[0].className?.split(/\s+/);
  expect(caption).toContain('uppercase');
  expect(caption).toContain('font-medium');
  expect(within(block).getByTestId('order-detail-note-text').textContent).toBe('Gift wrap');
});

it('C2: notices precede Items and the till customer follows Payment', async () => {
  const sheet = await till(ada);
  const items = sheet.getByText('Items');
  expectBefore(sheet.getByTestId('order-detail-notices'), items);
  expectBefore(items, sheet.getByText(ada.name));
  expectBefore(sheet.getByTestId('order-detail-paid-in-full'), sheet.getByTestId('order-detail-customer'));
});

it('C3: an unaddressed guest sale shows notices and a Customer block with Guest and the glyph', async () => {
  const sheet = await till(null, '—');
  expect(sheet.getByTestId('order-detail-notices')).toBeTruthy();
  expect(sheet.getByTestId('order-detail-customer').childElementCount).toBe(2);
  const block = within(sheet.getByTestId('order-detail-customer'));
  expect(block.getByText('Customer')).toBeTruthy();
  expect(block.getByText('Guest')).toBeTruthy();
  const avatar = block.getByTestId('order-detail-customer-avatar');
  expect(avatar.querySelector('svg')).toBeTruthy();
  expect(avatar.getAttribute('aria-hidden')).toBe('true');
  expect(avatar.textContent).toBe('');
  for (const line of ['billing', 'shipping', 'email', 'phone', 'note', 'tax-ids']) {
    expect(sheet.queryByTestId(`order-detail-${line}`)).toBeNull();
  }
});

it('C4: a customer without billing has a name but no address label', async () => {
  const sheet = await till(ada, '—');
  expect(within(sheet.getByTestId('order-detail-customer')).getByText(ada.name)).toBeTruthy();
  expect(sheet.queryByTestId('order-detail-billing')).toBeNull();
  expect(sheet.queryByText('Billing address')).toBeNull();
});

it('C5: a guest with billing has the Guest name and glyph, as in v2', async () => {
  const block = within((await till(null, address)).getByTestId('order-detail-customer'));
  expect(block.getByText('Guest')).toBeTruthy();
  const avatar = block.getByTestId('order-detail-customer-avatar');
  expect(avatar.querySelector('svg')).toBeTruthy();
  expect(avatar.textContent).toBe('');
});

it('C6: the store Customer block follows Payment, with no customer details above Items', async () => {
  const sheet = await store(ada, address);
  const block = sheet.getByTestId('store-order-detail-customer');
  expectBefore(sheet.getByText('Cash'), block);
  expect(within(block).getByTestId('store-order-detail-customer-avatar').textContent).toBe('AL');
  expect(within(block).getByTestId('store-order-detail-billing').textContent).toBe(`Billing address${address}`);
  for (const label of ['Customer', 'AL', ada.name, 'Billing address', address]) {
    expectBefore(sheet.getByText('Items'), sheet.getByText(label, { normalizer: text => text }));
  }
});

it('C7: the store sheet shows Guest and the glyph without a customer or billing', async () => {
  const sheet = await store(null);
  const block = within(sheet.getByTestId('store-order-detail-customer'));
  expect(block.getByText('Guest')).toBeTruthy();
  const avatar = block.getByTestId('store-order-detail-customer-avatar');
  expect(avatar.querySelector('svg')).toBeTruthy();
  expect(avatar.textContent).toBe('');
});

it('C9: a store order note shows in its Customer block, even for a guest without billing', async () => {
  const block = within((await store(null, '—', 'Gift wrap')).getByTestId('store-order-detail-customer'));
  expect(block.getByTestId('store-order-detail-note-text').textContent).toBe('Gift wrap');
  const avatar = block.getByTestId('store-order-detail-customer-avatar');
  expect(avatar.querySelector('svg')).toBeTruthy();
  expect(avatar.textContent).toBe('');
  expect(block.getByText('Guest')).toBeTruthy();
});

it.each([
  { label: 'without a customer or billing', customer: null, billing: undefined },
  { label: 'with a customer', customer: ada, billing: address },
])('C8: the store divider precedes Items $label', async ({ customer, billing }) => {
  const sheet = await store(customer, billing);
  expectBefore(sheet.getByTestId('store-order-detail-top'), sheet.getByText('Items'));
});
