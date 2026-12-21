// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { DEFAULT_CATALOGUE_VIEW_STATE } from '@tallyui/pos';
import { PortalHost } from '@tallyui/primitives';
import type { ComponentProps } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { CartSettingsButton } from '../components/cart-settings';
import { CouponColumnsButton } from '../components/coupon-columns-settings';
import { CustomerColumnsButton } from '../components/customer-columns-settings';
import { OrderColumnsButton } from '../components/order-columns-settings';
import { ProductSettingsButton } from '../components/product-settings';
import { ProductsAreaColumnsButton } from '../components/products-area-columns-settings';
import { RestoreDefaultsButton } from '../components/restore-defaults-button';
import { DEFAULT_CART_SETTINGS } from '../lib/cart-settings';
import { DEFAULT_COUPON_COLUMNS, DEFAULT_COUPON_COLUMN_ORDER } from '../lib/coupon-columns';
import { DEFAULT_CUSTOMER_COLUMNS, DEFAULT_CUSTOMER_COLUMN_ORDER } from '../lib/customer-columns';
import { DEFAULT_ORDER_COLUMNS, DEFAULT_ORDER_COLUMN_ORDER } from '../lib/order-columns';
import { DEFAULT_PRINTING_SETTINGS } from '../lib/printing-settings';
import { DEFAULT_PRODUCT_SETTINGS } from '../lib/product-settings';
import { DEFAULT_PRODUCTS_AREA_COLUMNS, DEFAULT_PRODUCTS_AREA_COLUMN_ORDER } from '../lib/products-area-columns';

vi.mock('@tallyui/components', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tallyui/components')>();
  return { ...actual,
    Button: (props: ComponentProps<typeof actual.Button>) =>
      <actual.Button {...props} dataSet={{ class: props.className ?? '', variant: props.variant ?? '' }} />,
    Text: (props: ComponentProps<typeof actual.Text>) =>
      <actual.Text {...props} {...{ dataSet: { class: props.className ?? '' } }} />,
  };
});

vi.mock('react-native', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-native')>();
  return { ...actual, View: (props: ComponentProps<typeof actual.View>) =>
    <actual.View {...props} dataSet={{ ...props.dataSet, class: props.className ?? '' }} /> };
});

afterEach(cleanup);

it('shows Restore Default Settings under the supplied testID and calls onPress once per press', () => {
  const onPress = vi.fn();
  render(<RestoreDefaultsButton testID="restore" onPress={onPress} />);
  const button = screen.getByTestId('restore');
  expect(button.textContent).toBe('Restore Default Settings');
  fireEvent.click(button);
  expect(onPress).toHaveBeenCalledTimes(1);
});

it('uses an outline with a destructive border, not destructive text', () => {
  render(<RestoreDefaultsButton testID="restore" onPress={vi.fn()} />);
  const button = screen.getByTestId('restore');
  expect(button.dataset.variant).toBe('outline');
  expect(button.dataset.class?.split(' ')).toContain('border-destructive');
  expect(within(button).getByText('Restore Default Settings').dataset.class).not.toContain('text-destructive');
});

const actions = { save: vi.fn(), reset: vi.fn() };
it.each([
  ['cart', <CartSettingsButton {...actions} settings={DEFAULT_CART_SETTINGS} printing={{ settings: DEFAULT_PRINTING_SETTINGS, save: vi.fn() }} />],
  ['coupons', <CouponColumnsButton {...actions} settings={DEFAULT_COUPON_COLUMNS} order={DEFAULT_COUPON_COLUMN_ORDER} saveOrder={vi.fn()} />],
  ['customers', <CustomerColumnsButton {...actions} settings={DEFAULT_CUSTOMER_COLUMNS} order={DEFAULT_CUSTOMER_COLUMN_ORDER} saveOrder={vi.fn()} />],
  ['orders', <OrderColumnsButton {...actions} settings={DEFAULT_ORDER_COLUMNS} order={DEFAULT_ORDER_COLUMN_ORDER} saveOrder={vi.fn()} />],
  ['products', <ProductsAreaColumnsButton {...actions} settings={DEFAULT_PRODUCTS_AREA_COLUMNS} order={DEFAULT_PRODUCTS_AREA_COLUMN_ORDER}
    saveOrder={vi.fn()} variations={DEFAULT_PRODUCT_SETTINGS.variations} onVariationsChange={vi.fn()} />],
  ['product', <ProductSettingsButton {...actions} settings={DEFAULT_PRODUCT_SETTINGS} viewState={DEFAULT_CATALOGUE_VIEW_STATE}
    onViewStateChange={vi.fn()} showOutOfStock onShowOutOfStockChange={vi.fn()} categoryCount={0} />],
] as const)('places red-outline Restore before outline Close in the %s settings footer', (name, sheet) => {
  render(<>{sheet}<PortalHost /></>);
  fireEvent.click(screen.getByTestId(`${name}-settings-button`));
  const dialog = within(screen.getByTestId(`${name}-settings-sheet`));
  const restore = dialog.getByTestId(`${name}-settings-restore`);
  const close = dialog.getByTestId(`${name}-settings-close`);
  expect(restore.dataset.class?.split(' ')).toContain('border-destructive');
  expect(restore.nextElementSibling).toBe(close);
  expect(restore.parentElement?.dataset.class?.split(' ')).toContain('justify-between');
  expect(close.dataset.variant).toBe('outline');
});
