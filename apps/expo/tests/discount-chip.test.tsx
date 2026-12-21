// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Cart } from '@tallyui/components';
import { medusaConnector } from '@tallyui/connector-medusa';
import { type StoreSettings } from '@tallyui/core';
import { catalogueEntries, TaxProvider, taxProviderProps, useSale } from '@tallyui/pos';
import { AppliedCoupons, couponDiscountMinor } from '../components/coupon-field';
import { OrderDiscountRow, orderDiscountInRowMinor } from '../components/order-discount-row';
import { createMedusaDiscountCodes } from '../lib/coupons';

vi.mock('expo-localization', () => ({ getCalendars: () => [{ uses24hourClock: null }] }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: vi.fn() }));
vi.mock('../lib/session-context', () => ({ useSession: vi.fn() }));

const pricing: StoreSettings = { currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 250000 } };
const traits = medusaConnector.traits.product;
const [blue] = catalogueEntries([{ id: 'shirt', title: 'Shirt', status: 'published',
  variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE', prices: [{ amount: 12.5, currency_code: 'eur' }] }] }], traits);
let sale: ReturnType<typeof useSale>;

function SaleView({ discountCodes, refusal }: { discountCodes: ReturnType<typeof createMedusaDiscountCodes>; refusal?: string }) {
  sale = useSale(pricing, { registerId: 'register-1', cashierRef: 'cashier', capabilities: { orderCreate: 6, coupons: true }, discountCodes });
  const fieldSale = refusal ? { ...sale, removeCoupon: () => refusal } : sale;
  return <Cart sale={sale} orderActions={false} orderDiscountChips={false}
    afterSubtotal={<><OrderDiscountRow sale={sale} /><AppliedCoupons sale={fieldSale} /></>}
    couponDiscountMinor={couponDiscountMinor(sale.order) + orderDiscountInRowMinor(sale.order)} />;
}

function start(refusal?: string) {
  const fetchImpl = vi.fn<typeof fetch>();
  const discountCodes = createMedusaDiscountCodes({ baseUrl: 'https://store.test', token: () => 't', fetchImpl });
  render(<TaxProvider {...taxProviderProps(pricing)}><SaleView discountCodes={discountCodes} refusal={refusal} /></TaxProvider>);
  act(() => { sale.add(blue, traits); sale.add(blue, traits); });
  act(() => { expect(sale.applyDiscount(null, { type: 'percentage', value: 10 })).toBeNull(); });
  return fetchImpl;
}

async function applyCode(fetchImpl: ReturnType<typeof start>, code: string, prices: Record<string, number>) {
  const coupons = Object.entries(prices).map(([pricedCode, amountMinor]) => ({ code: pricedCode, couponId: `promo-${pricedCode}`,
    lines: [{ lineId: sale.order.lineItems[0].id, amountMinor }] }));
  fetchImpl.mockResolvedValueOnce(new Response(JSON.stringify({ coupons })));
  await act(async () => { expect(await sale.applyCoupon(code)).toBeNull(); });
}

afterEach(cleanup);

it('read-only rows keep their labels and amounts without removal, repricing or refusal UI', async () => {
  const fetchImpl = start();
  await applyCode(fetchImpl, 'save5', { save5: 500 });
  const { container, rerender } = render(<AppliedCoupons sale={{ ...sale, removeCoupon: () => 'Refused' }} />);
  const rows = within(container);
  fireEvent.click(rows.getByRole('button', { name: 'Remove coupon SAVE5' }));
  expect(rows.getByRole('alert').textContent).toBe('Refused');
  rerender(<AppliedCoupons sale={{ ...sale, couponsRepricing: true }} readOnly />);
  expect(container.textContent).toBe('SAVE5−€5.00');
  expect(rows.queryByRole('button')).toBeNull();
  rerender(<><OrderDiscountRow sale={sale} readOnly />
    <AppliedCoupons sale={{ ...sale, order: { ...sale.order, couponPricesStale: true } }} readOnly /></>);
  expect(rows.getByTestId('order-discount-row-0').textContent).toBe('Discount (10%)−€2.50');
  expect(rows.getByTestId('coupon-row-save5').textContent).toBe('SAVE5−€5.00');
  expect(rows.queryByRole('button')).toBeNull();
});

it('read-only coupons render nothing without codes even while repricing or stale', () => {
  start();
  const { container, rerender } = render(<AppliedCoupons sale={{ ...sale, couponsRepricing: true }} readOnly />);
  expect(container.firstChild).toBeNull();
  rerender(<AppliedCoupons sale={{ ...sale, order: { ...sale.order, couponPricesStale: true } }} readOnly />);
  expect(container.firstChild).toBeNull();
});

it('the chip is used by both rows', async () => {
  const fetchImpl = start();
  await applyCode(fetchImpl, 'save5', { save5: 500 });
  for (const [row, label, removeLabel] of [
    ['order-discount-row-0', 'Discount (10%)', 'Remove discount 10%'],
    ['coupon-row-save5', 'SAVE5', 'Remove coupon SAVE5'],
  ]) {
    const chip = within(within(screen.getByTestId(row)).getByTestId('discount-chip'));
    expect(chip.getByText(label)).toBeTruthy();
    expect(chip.getByRole('button', { name: removeLabel })).toBeTruthy();
  }
});

it("a long code's label is clamped to one line", async () => {
  const fetchImpl = start();
  const code = 'much-longer-code-x-12345678901234567';
  await applyCode(fetchImpl, code, { [code]: 100 });
  const chip = within(within(screen.getByTestId(`coupon-row-${code}`)).getByTestId('discount-chip'));
  const label = chip.getByText(code.toUpperCase());
  expect(getComputedStyle(label).whiteSpace).toBe('nowrap');
  expect(getComputedStyle(label).textOverflow).toBe('ellipsis');
  expect(chip.getByRole('button', { name: `Remove coupon ${code.toUpperCase()}` })).toBeTruthy();
});

it('✕ removes the code', async () => {
  const fetchImpl = start();
  await applyCode(fetchImpl, 'save5', { save5: 500 });
  fireEvent.click(screen.getByRole('button', { name: 'Remove coupon SAVE5' }));
  expect(screen.queryByTestId('coupon-row-save5')).toBeNull();
  expect(sale.order.display.coupons?.some(({ code }) => code === 'save5')).toBeFalsy();
});

it('a refused removal still shows its message', async () => {
  const refusal = 'Coupon prices are being checked; try again in a moment';
  const fetchImpl = start(refusal);
  await applyCode(fetchImpl, 'save5', { save5: 500 });
  fireEvent.click(screen.getByRole('button', { name: 'Remove coupon SAVE5' }));
  const field = within(screen.getByTestId('applied-coupons'));
  expect(field.getByRole('alert').textContent).toBe(refusal);
  expect(field.getByTestId('coupon-row-save5')).toBeTruthy();
});

it('totals unchanged with two codes and an order discount', async () => {
  const fetchImpl = start();
  await applyCode(fetchImpl, 'save5', { save5: 500 });
  await applyCode(fetchImpl, 'save2', { save5: 500, save2: 200 });
  const footer = within(screen.getByTestId('cart-footer'));
  expect(footer.getByText('Subtotal').parentElement!.textContent).toBe('Subtotal€25.00');
  expect(footer.queryByText('Discount')).toBeNull();
  expect(within(footer.getByTestId('order-discount-row-0')).getByText('−€2.50')).toBeTruthy();
  expect(within(footer.getByTestId('coupon-row-save5')).getByText('−€5.00')).toBeTruthy();
  expect(within(footer.getByTestId('coupon-row-save2')).getByText('−€2.00')).toBeTruthy();
  expect(footer.getAllByTestId(/^cart-total-tax-/).map(row => row.textContent)).toEqual(['Tax 25%Excluding tax€3.88']);
  expect(footer.getByText('Total').parentElement!.textContent).toBe('Total€19.38');
});
