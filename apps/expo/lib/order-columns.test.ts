import { describe, expect, it } from 'vitest';
import { DEFAULT_ORDER_COLUMNS, DEFAULT_ORDER_COLUMN_ORDER, loadOrderColumns, saveOrderColumns } from './order-columns';

function fakeStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
  };
}

const baseUrl = 'https://a.test';
const key = 'medusapos.order-columns.' + baseUrl;

describe('order-columns', () => {
  it('starts with every column on except the nested options, Shipping Address, Date Modified, Date paid, Register and Receipt', () => {
    expect(loadOrderColumns(fakeStorage(), baseUrl)).toEqual({
      status: true, number: true, customer: true, customerBilling: false, customerShipping: false, billing: true, shipping: false, note: true, date: true, dateModified: false, datePaid: false, createdVia: true, cashier: true, register: false, payment: true, total: true, receipt: false,
      actions: true, totalPayment: false,
    });
    expect(DEFAULT_ORDER_COLUMN_ORDER).toEqual(['status', 'number', 'customer', 'billing', 'shipping', 'note', 'date', 'dateModified', 'datePaid', 'createdVia', 'cashier', 'register', 'payment', 'total', 'receipt', 'actions']);
  });

  it('starts with Payment Method under Total off and outside the drag order', () => {
    expect(DEFAULT_ORDER_COLUMNS.totalPayment).toBe(false);
    expect(DEFAULT_ORDER_COLUMN_ORDER).not.toContain('totalPayment');
  });

  it('loads a saved Payment Method under Total without changing the other defaults', () => {
    expect(loadOrderColumns(fakeStorage({ [key]: '{"totalPayment":true}' }), baseUrl)).toEqual({ ...DEFAULT_ORDER_COLUMNS, totalPayment: true });
  });

  it('shows Created Via by default', () => {
    expect(DEFAULT_ORDER_COLUMNS.createdVia).toBe(true);
  });

  it('round-trips a choice even with every switch off', () => {
    const storage = fakeStorage();
    const settings = { status: false, number: false, customer: false, customerBilling: false, customerShipping: false, billing: false, shipping: false, note: false, date: false, dateModified: false, datePaid: false, createdVia: false, cashier: false, register: false, payment: false, total: false, receipt: false, actions: false, totalPayment: false };
    saveOrderColumns(storage, baseUrl, settings);
    expect(loadOrderColumns(storage, baseUrl)).toEqual(settings);
  });

  it.each(['{', '[false]', '{"cashier":false,"other":true}', '{"cashier":false,"payment":0}'])('rejects invalid settings: %s', (raw) => {
    expect(loadOrderColumns(fakeStorage({ [key]: raw }), baseUrl)).toEqual(DEFAULT_ORDER_COLUMNS);
  });

  it('fills missing keys with their defaults', () => {
    expect(loadOrderColumns(fakeStorage({ [key]: '{"cashier":false}' }), baseUrl)).toEqual({ ...DEFAULT_ORDER_COLUMNS, cashier: false, note: true });
  });

  it('keeps choices separate per store', () => {
    const storage = fakeStorage();
    const settings = { ...DEFAULT_ORDER_COLUMNS, payment: false };
    saveOrderColumns(storage, baseUrl, settings);
    expect(loadOrderColumns(storage, 'https://b.test')).toEqual(DEFAULT_ORDER_COLUMNS);
    expect(loadOrderColumns(storage, baseUrl)).toEqual(settings);
  });
});
