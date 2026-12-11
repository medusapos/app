import { defaultPaymentMethods, type PaymentMethodDescriptor, type PaymentRounding } from '@tallyui/core';
import { terminalOn, type PluginTerminal } from './plugin-contract';
import type { TerminalReaders } from './terminal-client';

// The payment methods this till offers at checkout. The Medusa connector has no `paymentMethods`,
// so it is TallyUI's default pair: Cash and Card terminal.
export const TILL_PAYMENT_METHODS: PaymentMethodDescriptor[] = defaultPaymentMethods();

export function tillPaymentMethods(rounding: PaymentRounding): PaymentMethodDescriptor[] {
  return defaultPaymentMethods().map((method) => method.kind === 'cash'
    ? { ...method, defaults: { ...method.defaults, rounding } } : method);
}

/** What the till knows of the store's terminal: the flag's inputs (terminalOn) and the readers it read, if any. */
export type StoreTerminal = { contract: number | null; terminal: PluginTerminal | null; currency: string; readers: TerminalReaders | null };

/**
 * The till's methods for this store. With the terminal flag on (ADR 0027), the card method is captured on the store's
 * Stripe reader instead of recorded by hand; it keeps its id, title and kind, so receipts, Orders and closures read it as
 * today. With the flag off, exactly tillPaymentMethods(rounding). A failed readers read still offers the server card,
 * with no readers: the reader line then points at Settings › Card readers.
 */
export function storePaymentMethods(rounding: PaymentRounding, store: StoreTerminal): PaymentMethodDescriptor[] {
  const methods = tillPaymentMethods(rounding);
  if (!terminalOn(store)) return methods;
  const { readers = [], defaultReader = null, lockToDefault = false } = store.readers ?? {};
  return methods.map((method) => method.kind === 'card'
    ? { ...method, capabilities: { ...method.capabilities, offline: 'none' },
      capture: { mode: 'server', provider: 'stripe', hardware: { discovery: 'server', readers, defaultReader, lockToDefault } } }
    : method);
}

/** Whether the till can take this method offline and send it when the store is back. */
export function settlesLater(method: PaymentMethodDescriptor): boolean {
  return method.capabilities.offline !== 'none';
}

/** How this till takes card payments, as Settings shows it: three display strings and whether the card method is taken manually. */
export type CardPaymentMode = { method: string; capture: string; readers: string; manual: boolean };

/** The till's card method in words, or `null` when the till offers no card method. */
export function cardPaymentMode(methods: readonly PaymentMethodDescriptor[]): CardPaymentMode | null {
  const card = methods.find((method) => method.kind === 'card');
  if (!card) return null;
  const { mode, provider, hardware } = card.capture;
  const manual = mode === 'manual';
  return {
    method: card.title,
    capture: manual ? 'Separate card terminal' : `Through ${provider ?? mode}`,
    readers: hardware === null ? 'None paired' : 'Managed by the payment provider',
    manual,
  };
}
