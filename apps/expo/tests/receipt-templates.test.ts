// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { SYSTEM_PRINTER_ID } from '@tallyui/pos';
import { loadReceiptPrinter, loadReceiptTemplate, saveReceiptPrinter, saveReceiptTemplate, useReceiptPrinter, useReceiptPrinterPick, useReceiptTemplate, type ReceiptTemplateId } from '../lib/receipt-templates';

const baseUrl = 'https://store.test';
afterEach(() => { cleanup(); sessionStorage.clear(); });

it('a till with no saved template opens on Standard, and an unknown or corrupt value reads as Standard', () => {
  expect(loadReceiptTemplate(sessionStorage, baseUrl)).toBe('standard');
  const key = 'medusapos.receipt-template.' + baseUrl;
  for (const value of ['"unknown"', '{']) {
    sessionStorage.setItem(key, value);
    expect(loadReceiptTemplate(sessionStorage, baseUrl)).toBe('standard');
  }
});

it('a saved template is kept per store', () => {
  saveReceiptTemplate(sessionStorage, baseUrl, 'thermal-80mm');
  expect(loadReceiptTemplate(sessionStorage, baseUrl)).toBe('thermal-80mm');
  expect(loadReceiptTemplate(sessionStorage, 'https://other.test')).toBe('standard');
});

it('a new saved default reaches an open reader, and a pick on one screen stays off another', () => {
  const picker = renderHook(() => useReceiptTemplate(sessionStorage, baseUrl));
  const reader = renderHook(() => useReceiptTemplate(sessionStorage, baseUrl));
  act(() => saveReceiptTemplate(sessionStorage, baseUrl, 'thermal-58mm'));
  expect(reader.result.current.templateId).toBe('thermal-58mm');
  act(() => picker.result.current.setPick('thermal-80mm'));
  expect(picker.result.current.templateId).toBe('thermal-80mm');
  expect(reader.result.current.templateId).toBe('thermal-58mm');
});

it('reads a stored Gift as Standard and never overwrites a saved template with Gift', () => {
  const key = 'medusapos.receipt-template.' + baseUrl;
  sessionStorage.setItem(key, '"gift"');
  expect(loadReceiptTemplate(sessionStorage, baseUrl)).toBe('standard');
  saveReceiptTemplate(sessionStorage, baseUrl, 'thermal-58mm');
  saveReceiptTemplate(sessionStorage, baseUrl, 'gift');
  expect(sessionStorage.getItem(key)).toBe('"thermal-58mm"');
  expect(loadReceiptTemplate(sessionStorage, baseUrl)).toBe('thermal-58mm');
});

it('the last pick counts for the sale and none of them is saved', () => {
  const { result } = renderHook(() => useReceiptTemplate(sessionStorage, baseUrl, 'sale-1'));
  act(() => saveReceiptTemplate(sessionStorage, baseUrl, 'thermal-80mm'));
  for (const id of ['thermal-58mm', 'gift', 'standard'] as const) {
    act(() => result.current.setPick(id));
    expect(result.current.templateId).toBe(id);
    expect(loadReceiptTemplate(sessionStorage, baseUrl)).toBe('thermal-80mm');
  }
});

it.each(['thermal-58mm', 'gift'] as const)('keeps %s only for its document and follows the saved template until picked', (id) => {
  const { result, rerender } = renderHook(({ key }) => useReceiptTemplate(sessionStorage, baseUrl, key),
    { initialProps: { key: 'order-1' } });
  act(() => saveReceiptTemplate(sessionStorage, baseUrl, 'thermal-80mm'));
  expect(result.current.templateId).toBe('thermal-80mm');
  act(() => result.current.setPick(id));
  expect(loadReceiptTemplate(sessionStorage, baseUrl)).toBe('thermal-80mm');
  rerender({ key: 'order-1' });
  expect(result.current.templateId).toBe(id);
  act(() => saveReceiptTemplate(sessionStorage, baseUrl, 'standard'));
  expect(result.current.templateId).toBe(id);
  rerender({ key: 'order-2' });
  expect(result.current.templateId).toBe('standard');
  rerender({ key: 'order-1' });
  expect(result.current.templateId).toBe('standard');
});

it('uses the print dialog for missing or corrupt printer choices', () => {
  expect(loadReceiptPrinter(sessionStorage, baseUrl, 'thermal-80mm')).toBeNull();
  saveReceiptPrinter(null, baseUrl, 'thermal-80mm', 'counter');
  expect(loadReceiptPrinter(null, baseUrl, 'thermal-80mm')).toBeNull();
  for (const value of ['{', 'null', '{"thermal-80mm":42}']) {
    sessionStorage.setItem('medusapos.receipt-printer.' + baseUrl, value);
    expect(loadReceiptPrinter(sessionStorage, baseUrl, 'thermal-80mm')).toBeNull();
  }
});

it('keeps the print dialog as a choice, and saving null removes only that template’s', () => {
  const reader = renderHook(() => useReceiptPrinterPick(sessionStorage, baseUrl, 'thermal-80mm'));
  expect(reader.result.current).toMatchObject({ autoId: null, pick: null, printerId: null });
  act(() => saveReceiptPrinter(sessionStorage, baseUrl, 'thermal-80mm', SYSTEM_PRINTER_ID));
  expect(loadReceiptPrinter(sessionStorage, baseUrl, 'thermal-80mm')).toBe(SYSTEM_PRINTER_ID);
  expect(reader.result.current.printerId).toBe(SYSTEM_PRINTER_ID);
  saveReceiptPrinter(sessionStorage, baseUrl, 'thermal-58mm', 'back');
  act(() => saveReceiptPrinter(sessionStorage, baseUrl, 'thermal-80mm', null));
  expect(reader.result.current.printerId).toBeNull();
  expect(sessionStorage.getItem('medusapos.receipt-printer.' + baseUrl)).toBe('{"thermal-58mm":"back"}');
});

it('keeps each template’s printer per store and notifies mounted readers', () => {
  const reader = renderHook(() => useReceiptPrinter(sessionStorage, baseUrl, 'thermal-80mm'));
  act(() => saveReceiptPrinter(sessionStorage, baseUrl, 'thermal-80mm', 'counter'));
  expect(reader.result.current.printerId).toBe('counter');
  expect(loadReceiptPrinter(sessionStorage, baseUrl, 'thermal-58mm')).toBeNull();
  act(() => saveReceiptPrinter(sessionStorage, baseUrl, 'thermal-58mm', 'back'));
  expect(loadReceiptPrinter(sessionStorage, baseUrl, 'thermal-80mm')).toBe('counter');
  expect(loadReceiptPrinter(sessionStorage, baseUrl, 'thermal-58mm')).toBe('back');
  expect(loadReceiptPrinter(sessionStorage, 'https://other.test', 'thermal-80mm')).toBeNull();
});

it('uses a printer pick for one template and document without saving it', () => {
  saveReceiptPrinter(sessionStorage, baseUrl, 'thermal-80mm', 'counter');
  const first = { templateId: 'thermal-80mm' as ReceiptTemplateId, key: 'sale-1' };
  const { result, rerender } = renderHook(({ templateId, key }) => useReceiptPrinterPick(sessionStorage, baseUrl, templateId, key),
    { initialProps: first });
  expect(result.current).toMatchObject({ autoId: 'counter', pick: null, printerId: 'counter' });
  act(() => result.current.setPick('back'));
  expect(result.current).toMatchObject({ autoId: 'counter', pick: 'back', printerId: 'back' });
  expect(loadReceiptPrinter(sessionStorage, baseUrl, first.templateId)).toBe('counter');
  rerender({ ...first, templateId: 'thermal-58mm' });
  expect(result.current).toMatchObject({ pick: null, printerId: null });
  rerender(first);
  expect(result.current).toMatchObject({ pick: null, printerId: 'counter' });
  act(() => result.current.setPick('back'));
  rerender({ ...first, key: 'sale-2' });
  expect(result.current).toMatchObject({ pick: null, printerId: 'counter' });
});

it('returns to the saved printer on Auto and follows Settings while there is no pick', () => {
  saveReceiptPrinter(sessionStorage, baseUrl, 'thermal-80mm', 'counter');
  const { result } = renderHook(() => useReceiptPrinterPick(sessionStorage, baseUrl, 'thermal-80mm'));
  act(() => result.current.setPick(SYSTEM_PRINTER_ID));
  expect(result.current.printerId).toBe(SYSTEM_PRINTER_ID);
  act(() => result.current.setPick(null));
  expect(result.current).toMatchObject({ pick: null, printerId: 'counter' });
  act(() => saveReceiptPrinter(sessionStorage, baseUrl, 'thermal-80mm', 'back'));
  expect(result.current).toMatchObject({ autoId: 'back', pick: null, printerId: 'back' });
});
