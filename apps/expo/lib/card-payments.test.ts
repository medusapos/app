import { defaultPaymentMethods, paymentMethodOf, type PaymentMethodDescriptor } from '@tallyui/core';
import { describe, expect, it } from 'vitest';
import { cardPaymentMode, settlesLater, storePaymentMethods, tillPaymentMethods, TILL_PAYMENT_METHODS } from './card-payments';

it('applies rounding only to the checkout cash method without changing the defaults', () => {
  const [cash, card] = defaultPaymentMethods();
  const rounding = { incrementMinor: 5, mode: 'nearest' } as const;
  expect(tillPaymentMethods(rounding)).toEqual([{ ...cash, defaults: { ...cash.defaults, rounding } }, card]);
  expect(tillPaymentMethods(null)).toEqual(defaultPaymentMethods());
  expect(TILL_PAYMENT_METHODS[0].defaults.rounding).toBeNull();
});

describe('cardPaymentMode', () => {
  it("describes the till's own card method as a separate terminal with nothing paired", () => {
    expect(cardPaymentMode(TILL_PAYMENT_METHODS)).toEqual({
      method: 'Card terminal', capture: 'Separate card terminal', readers: 'None paired', manual: true,
    });
  });

  it('is null when the till offers no card method', () => {
    expect(cardPaymentMode([paymentMethodOf('cash')])).toBeNull();
  });

  it('names the provider and leaves readers to it for a driver-backed card method', () => {
    const device: PaymentMethodDescriptor = {
      ...paymentMethodOf('external'),
      capture: { mode: 'device', provider: 'Stripe Terminal', hardware: { discovery: 'server', readers: [], defaultReader: null, lockToDefault: false } },
    };
    expect(cardPaymentMode([paymentMethodOf('cash'), device])).toEqual({
      method: 'Card terminal', capture: 'Through Stripe Terminal', readers: 'Managed by the payment provider', manual: false,
    });
  });

  it("is TallyUI's default payment methods", () => {
    expect(TILL_PAYMENT_METHODS).toEqual(defaultPaymentMethods());
  });
});

describe('storePaymentMethods (ADR 0027)', () => {
  const rounding = { incrementMinor: 5, mode: 'nearest' } as const;
  const readers = {
    readers: [{ id: 'tmr_1', label: 'Front counter', status: 'online' as const, default: true }], defaultReader: 'tmr_1', lockToDefault: false,
  };
  const on = { contract: 22, terminal: { provider: 'stripe', currency: ['eur', 'usd'] }, currency: 'EUR', readers };

  it('settles cash and manual card later, but not a reader payment', () => {
    const [cash, manualCard] = tillPaymentMethods(rounding);
    expect(settlesLater(cash)).toBe(true);
    expect(settlesLater(manualCard)).toBe(true);
    expect(settlesLater(storePaymentMethods(rounding, on)[1])).toBe(false);
  });

  it.each([
    ['the plugin is below contract 22', { ...on, contract: 21 }],
    ['the plugin is unreachable', { ...on, contract: null }],
    ['/info has no terminal', { ...on, terminal: null }],
    ['the terminal is not Stripe', { ...on, terminal: { provider: 'adyen', currency: ['eur'] } }],
    ["the till's currency is not in terminal.currency", { ...on, currency: 'GBP' }],
  ])('flag off keeps the external card: %s', (_name, store) => {
    expect(storePaymentMethods(rounding, store)).toEqual(tillPaymentMethods(rounding));
  });

  it("flag on: the card method is captured on the store's Stripe reader, keeping its id, title and kind", () => {
    const [cash, card] = tillPaymentMethods(rounding);
    const methods = storePaymentMethods(rounding, on);
    expect(methods).toEqual([cash, {
      ...card,
      capabilities: { ...card.capabilities, offline: 'none' },
      capture: { mode: 'server', provider: 'stripe', hardware: { discovery: 'server', ...readers } },
    }]);
    expect(methods).toHaveLength(2);
    expect(cardPaymentMode(methods)).toEqual({
      method: 'Card terminal', capture: 'Through stripe', readers: 'Managed by the payment provider', manual: false,
    });
  });

  it('flag on with a failed readers read still offers the server card, with no readers', () => {
    const card = storePaymentMethods(null, { ...on, readers: null })[1];
    expect(card.capture).toEqual({ mode: 'server', provider: 'stripe', hardware: { discovery: 'server', readers: [], defaultReader: null, lockToDefault: false } });
  });
});
