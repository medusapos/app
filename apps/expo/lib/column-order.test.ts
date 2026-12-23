import { expect, it, vi } from 'vitest';
import { loadColumnOrder, moveColumn } from './column-order';
import { DEFAULT_ORDER_COLUMN_ORDER as defaults } from './order-columns';

it('loads known columns in stored order and inserts each missing column at its default index', () => {
  const storage = { getItem: vi.fn(() => '["date","status","date","bogus"]'), setItem: vi.fn(), removeItem: vi.fn() };
  expect(loadColumnOrder(storage, 'order', defaults)).toEqual(['date', 'number', 'customer', 'billing', 'shipping', 'note', 'status', 'dateModified', 'datePaid', 'createdVia', 'cashier', 'register', 'payment', 'total', 'receipt', 'actions']);
  storage.getItem.mockReturnValue('{}');
  expect(loadColumnOrder(storage, 'order', defaults)).toEqual(defaults);
});

it('clamps a column move past the end and leaves an unknown id alone', () => {
  expect(moveColumn(defaults, 'status', 20)).toEqual(['number', 'customer', 'billing', 'shipping', 'note', 'date', 'dateModified', 'datePaid', 'createdVia', 'cashier', 'register', 'payment', 'total', 'receipt', 'actions', 'status']);
  expect(moveColumn(defaults, 'bogus', 0)).toBe(defaults);
});
