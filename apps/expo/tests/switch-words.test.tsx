// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { DEFAULT_CATALOGUE_VIEW_STATE } from '@tallyui/pos';
import { PortalHost } from '@tallyui/primitives';
import { useState, type ReactElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { CartSettingsButton } from '../components/cart-settings';
import { CouponColumnsButton } from '../components/coupon-columns-settings';
import { CustomerColumnsButton } from '../components/customer-columns-settings';
import { FilterBarSheet } from '../components/filter-bar-sheet';
import { OrderColumnsButton } from '../components/order-columns-settings';
import { ProductSettingsButton } from '../components/product-settings';
import { ProductsAreaColumnsButton } from '../components/products-area-columns-settings';
import { DEFAULT_CART_SETTINGS } from '../lib/cart-settings';
import { DEFAULT_COUPON_COLUMNS, DEFAULT_COUPON_COLUMN_ORDER } from '../lib/coupon-columns';
import { DEFAULT_CUSTOMER_COLUMNS, DEFAULT_CUSTOMER_COLUMN_ORDER } from '../lib/customer-columns';
import { DEFAULT_ORDER_COLUMNS, DEFAULT_ORDER_COLUMN_ORDER } from '../lib/order-columns';
import { DEFAULT_PRINTING_SETTINGS } from '../lib/printing-settings';
import { DEFAULT_PRODUCT_SETTINGS } from '../lib/product-settings';
import { DEFAULT_PRODUCTS_AREA_COLUMNS, DEFAULT_PRODUCTS_AREA_COLUMN_ORDER } from '../lib/products-area-columns';

afterEach(cleanup);

const words = (testID: string) => document.getElementById(`${testID}-label`)!;
const press = (testID: string) => fireEvent.click(words(testID));
const isOn = (testID: string) => screen.getByTestId(testID).getAttribute('aria-checked');
const mocks = () => ({ save: vi.fn(), reset: vi.fn(), saveOrder: vi.fn() });

function open(name: string, sheet: ReactElement) {
  render(<>{sheet}<PortalHost /></>);
  fireEvent.click(screen.getByTestId(`${name}-settings-button`));
}
function openProduct(showOutOfStock = true) {
  const save = vi.fn(); const onShowOutOfStockChange = vi.fn();
  open('product', <ProductSettingsButton settings={DEFAULT_PRODUCT_SETTINGS} save={save} reset={vi.fn()} viewState={DEFAULT_CATALOGUE_VIEW_STATE}
    onViewStateChange={vi.fn()} showOutOfStock={showOutOfStock} onShowOutOfStockChange={onShowOutOfStockChange} categoryCount={0} />);
  return { save, onShowOutOfStockChange };
}
function openCart() {
  const save = vi.fn(); const savePrinting = vi.fn();
  open('cart', <CartSettingsButton settings={DEFAULT_CART_SETTINGS} save={save} reset={vi.fn()}
    printing={{ settings: DEFAULT_PRINTING_SETTINGS, save: savePrinting }} />);
  return { save, savePrinting };
}
function openCustomers(settings = DEFAULT_CUSTOMER_COLUMNS) {
  const props = mocks();
  open('customers', <CustomerColumnsButton {...props} settings={settings} order={DEFAULT_CUSTOMER_COLUMN_ORDER} />);
  return props.save;
}

it.each([true, false])('Product settings: the words turn Show out-of-stock products from %s to the other value', (on) => {
  const { save, onShowOutOfStockChange } = openProduct(on);
  fireEvent.click(screen.getByText('Show out-of-stock products'));
  expect(onShowOutOfStockChange).toHaveBeenCalledExactlyOnceWith(!on);
  expect(save).not.toHaveBeenCalled();
});

it('Product settings: the words of a tile field, a line under the name and a column each save their own setting once', () => {
  const { save } = openProduct();
  const { tileFields, tableColumns } = DEFAULT_PRODUCT_SETTINGS;
  press('product-settings-tile-field-sku');
  expect(save).toHaveBeenCalledExactlyOnceWith({ ...DEFAULT_PRODUCT_SETTINGS, tileFields: { ...tileFields, sku: !tileFields.sku } });
  save.mockClear();
  press('product-settings-under-name-stock');
  expect(save).toHaveBeenCalledExactlyOnceWith({ ...DEFAULT_PRODUCT_SETTINGS,
    tableColumns: { ...tableColumns, underName: { ...tableColumns.underName, stock: false } } });
  save.mockClear();
  press('product-settings-column-stock');
  expect(save).toHaveBeenCalledExactlyOnceWith({ ...DEFAULT_PRODUCT_SETTINGS,
    tableColumns: { ...tableColumns, show: { ...tableColumns.show, stock: true } } });
});

it('Cart settings: the words save once, and so does the track', () => {
  const { save, savePrinting } = openCart();
  const off = { ...DEFAULT_CART_SETTINGS, completeOnPaid: false };
  fireEvent.click(screen.getByText('Complete sale when paid'));
  expect(save).toHaveBeenCalledExactlyOnceWith(off);
  save.mockClear();
  fireEvent.click(screen.getByTestId('cart-settings-complete-on-paid'));
  expect(save).toHaveBeenCalledExactlyOnceWith(off);
  save.mockClear();
  press('cart-settings-column-image');
  expect(save).toHaveBeenCalledExactlyOnceWith({ ...DEFAULT_CART_SETTINGS,
    columns: { ...DEFAULT_CART_SETTINGS.columns, image: { ...DEFAULT_CART_SETTINGS.columns.image, show: true } } });
  save.mockClear();
  press('cart-settings-auto-show-receipt');
  expect(save).toHaveBeenCalledExactlyOnceWith({ ...DEFAULT_CART_SETTINGS, autoShowReceipt: !DEFAULT_CART_SETTINGS.autoShowReceipt });
  expect(savePrinting).not.toHaveBeenCalled();
  press('cart-settings-auto-print-receipt');
  expect(savePrinting).toHaveBeenCalledExactlyOnceWith({ autoPrintReceipt: true });
});

it('Filter bar: the words turn a filter off and on again', () => {
  const saved = vi.fn();
  function Sheet() {
    const [settings, setSettings] = useState(DEFAULT_PRODUCT_SETTINGS);
    return <FilterBarSheet open onOpenChange={vi.fn()} settings={settings} save={(next) => { saved(next); setSettings(next); }} />;
  }
  render(<><Sheet /><PortalHost /></>);
  press('product-settings-filter-bar-tag');
  expect(saved).toHaveBeenCalledExactlyOnceWith({ ...DEFAULT_PRODUCT_SETTINGS, filterBar: { hidden: ['tag'] } });
  expect(isOn('product-settings-filter-bar-tag')).toBe('false');
  press('product-settings-filter-bar-tag');
  expect(saved).toHaveBeenCalledTimes(2);
  expect(saved).toHaveBeenLastCalledWith(DEFAULT_PRODUCT_SETTINGS);
  expect(isOn('product-settings-filter-bar-tag')).toBe('true');
});

it('Filter bar: with hideFilter, the words turn a filter off through it alone', () => {
  const save = vi.fn(); const hideFilter = vi.fn();
  render(<><FilterBarSheet open onOpenChange={vi.fn()} settings={DEFAULT_PRODUCT_SETTINGS} save={save} hideFilter={hideFilter} /><PortalHost /></>);
  press('product-settings-filter-bar-onSale');
  expect(hideFilter).toHaveBeenCalledExactlyOnceWith('onSale');
  expect(save).not.toHaveBeenCalled();
});

it('Customers: the words turn a column off', () => {
  const save = openCustomers();
  press('customers-settings-column-email');
  expect(save).toHaveBeenCalledExactlyOnceWith({ ...DEFAULT_CUSTOMER_COLUMNS, email: false });
});

it('Customers: the words of the last shown column do nothing and show no pointer', () => {
  const save = openCustomers({ ...DEFAULT_CUSTOMER_COLUMNS, avatar: false, firstName: false, lastName: false, billing: false, createdAt: false });
  press('customers-settings-column-email');
  expect(save).not.toHaveBeenCalled();
  expect(getComputedStyle(words('customers-settings-column-email')).cursor).not.toBe('pointer');
  expect(getComputedStyle(words('customers-settings-column-avatar')).cursor).toBe('pointer');
});

it('Coupons: the words turn a column, and those of Code do nothing', () => {
  const { save, ...props } = mocks();
  open('coupons', <CouponColumnsButton {...props} save={save} settings={DEFAULT_COUPON_COLUMNS} order={DEFAULT_COUPON_COLUMN_ORDER} />);
  press('coupons-settings-column-code');
  expect(save).not.toHaveBeenCalled();
  press('coupons-settings-column-usage');
  expect(save).toHaveBeenCalledExactlyOnceWith({ ...DEFAULT_COUPON_COLUMNS, usage: false });
});

it('Orders: the words of a column turn it once', () => {
  const { save, ...props } = mocks();
  open('orders', <OrderColumnsButton {...props} save={save} settings={DEFAULT_ORDER_COLUMNS} order={DEFAULT_ORDER_COLUMN_ORDER} />);
  press('orders-settings-column-receipt');
  expect(save).toHaveBeenCalledExactlyOnceWith({ ...DEFAULT_ORDER_COLUMNS, receipt: true });
});

it('Products: the words of a column and of a line under Product each turn it once', () => {
  const { save, ...props } = mocks();
  open('products', <ProductsAreaColumnsButton {...props} save={save} settings={DEFAULT_PRODUCTS_AREA_COLUMNS}
    order={DEFAULT_PRODUCTS_AREA_COLUMN_ORDER} variations="list" onVariationsChange={vi.fn()} />);
  press('products-settings-column-sku');
  expect(save).toHaveBeenCalledExactlyOnceWith({ ...DEFAULT_PRODUCTS_AREA_COLUMNS, sku: !DEFAULT_PRODUCTS_AREA_COLUMNS.sku });
  save.mockClear();
  press('products-settings-product-barcode');
  expect(save).toHaveBeenCalledExactlyOnceWith({ ...DEFAULT_PRODUCTS_AREA_COLUMNS, productBarcode: !DEFAULT_PRODUCTS_AREA_COLUMNS.productBarcode });
});

it('the words are no Tab stop and no control, and still name the switch', () => {
  openCart();
  const label = screen.getByText('Complete sale when paid');
  expect(label.hasAttribute('tabindex')).toBe(false);
  expect(label.hasAttribute('role')).toBe(false);
  const control = screen.getByRole('switch', { name: 'Complete sale when paid' });
  expect(control).toBe(screen.getByTestId('cart-settings-complete-on-paid'));
  expect(control.nextElementSibling).toBe(label);
});
