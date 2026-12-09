// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { DEFAULT_CATALOGUE_VIEW_STATE } from '@tallyui/pos';
import { PortalHost } from '@tallyui/primitives';
import { afterEach, expect, it, vi } from 'vitest';
import { ProductSettingsButton } from '../components/product-settings';
import { DEFAULT_PRODUCT_SETTINGS } from '../lib/product-settings';

afterEach(cleanup);

function open(phone: boolean, save = vi.fn()) {
  render(<><ProductSettingsButton settings={DEFAULT_PRODUCT_SETTINGS} save={save} reset={vi.fn()} viewState={DEFAULT_CATALOGUE_VIEW_STATE}
    onViewStateChange={vi.fn()} showOutOfStock onShowOutOfStockChange={vi.fn()} phone={phone} categoryCount={0} /><PortalHost /></>);
  fireEvent.click(screen.getByTestId('product-settings-button'));
  return save;
}
const checked = (testID: string) => screen.getByTestId(testID).getAttribute('aria-checked');

it("draws v2's Columns after Tile Fields: Product Name's four lines, then five columns (TallyUI 6.20.0 adds Category), checked per v2's defaults", () => {
  open(false);
  const section = screen.getByTestId('product-settings-columns');
  const texts = within(section).getAllByText(/./).map((node) => node.textContent);
  expect(texts).toEqual(['Columns', 'Product Name', 'Stock', 'SKU', 'Barcode', 'Categories', 'SKU', 'Barcode', 'Type', 'Stock', 'Category']);
  expect(screen.getByTestId('product-settings-tile-field-stock').compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(['stock', 'sku', 'barcode', 'categories'].map((id) => checked(`product-settings-under-name-${id}`))).toEqual(['true', 'false', 'false', 'true']);
  expect(['sku', 'barcode', 'type', 'stock', 'category'].map((id) => checked(`product-settings-column-${id}`))).toEqual(['false', 'false', 'false', 'false', 'false']);
  for (const id of ['under-name-stock', 'under-name-categories', 'column-sku', 'column-type']) {
    const control = screen.getByTestId(`product-settings-${id}`);
    expect(control.parentElement?.firstElementChild).toBe(control);
    expect(control.nextElementSibling?.id).toBe(`product-settings-${id}-label`);
  }
});

it('saves show.sku when the SKU column is turned on, keeping the other settings', () => {
  const save = open(false);
  fireEvent.click(screen.getByTestId('product-settings-column-sku'));
  expect(save).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenCalledWith({ ...DEFAULT_PRODUCT_SETTINGS, tableColumns: {
    ...DEFAULT_PRODUCT_SETTINGS.tableColumns, show: { ...DEFAULT_PRODUCT_SETTINGS.tableColumns.show, sku: true },
  } });
});

it('saves underName.categories off when its line is turned off', () => {
  const save = open(false);
  fireEvent.click(screen.getByTestId('product-settings-under-name-categories'));
  expect(save).toHaveBeenCalledWith({ ...DEFAULT_PRODUCT_SETTINGS, tableColumns: {
    ...DEFAULT_PRODUCT_SETTINGS.tableColumns, underName: { ...DEFAULT_PRODUCT_SETTINGS.tableColumns.underName, categories: false },
  } });
});

it('draws no Columns on the phone, which has no table view', () => {
  open(true);
  expect(screen.getByTestId('product-settings-tile-field-stock')).toBeTruthy();
  expect(screen.queryByTestId('product-settings-columns')).toBeNull();
  expect(screen.queryByTestId('product-settings-column-sku')).toBeNull();
  expect(screen.queryByText('Columns')).toBeNull();
});
