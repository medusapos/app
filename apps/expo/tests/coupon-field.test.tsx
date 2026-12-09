// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatMoney, type StoreSettings as PricingSettings } from '@tallyui/core';
import { medusaConnector } from '@tallyui/connector-medusa';
import { catalogueEntries, SALE_HAS_PAYMENT, TaxProvider, taxProviderProps, useSale } from '@tallyui/pos';
import { Cart } from '@tallyui/components';
import { PortalHost } from '@tallyui/primitives';
import { CartAddMenu } from '../components/cart-add-menu';
import { AppliedCoupons, couponDiscountMinor, couponsEnabled } from '../components/coupon-field';
import { createMedusaDiscountCodes } from '../lib/coupons';

vi.mock('expo-localization', () => ({ getCalendars: () => [{ uses24hourClock: null }] }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: vi.fn() }));
vi.mock('../lib/session-context', () => ({ useSession: vi.fn() }));

const pricing: PricingSettings = { currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 250000 } };
const traits = medusaConnector.traits.product;
const [blue] = catalogueEntries([{ id: 'shirt', title: 'Shirt', status: 'published',
  variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE', prices: [{ amount: 12.5, currency_code: 'eur' }] }] }], traits);
const money = (amount: number) => formatMoney({ amount, currency: 'EUR' });
let sale: ReturnType<typeof useSale>;
function SaleView({ discountCodes }: { discountCodes: ReturnType<typeof createMedusaDiscountCodes> }) {
  sale = useSale(pricing, { registerId: 'register-1', cashierRef: 'cashier', capabilities: { orderCreate: 6, coupons: true }, discountCodes });
  return <Cart sale={sale} afterSubtotal={<AppliedCoupons sale={sale} />} couponDiscountMinor={couponDiscountMinor(sale.order)} />;
}
function start() {
  const fetchImpl = vi.fn<typeof fetch>();
  const discountCodes = createMedusaDiscountCodes({ baseUrl: 'https://store.test', token: () => 't', fetchImpl });
  render(<TaxProvider {...taxProviderProps(pricing)}><SaleView discountCodes={discountCodes} /></TaxProvider>);
  act(() => { sale.add(blue, traits); sale.add(blue, traits); });
  return fetchImpl;
}
const response = (coupons: unknown[]) => new Response(JSON.stringify({ coupons }), { status: 200 });
const priced = (amountMinor = 500) => response([{ code: 'save5', couponId: 'PROMO_1',
  lines: [{ lineId: sale.order.lineItems[0].id, amountMinor }] }]);
async function applySave5(fetchImpl: ReturnType<typeof start>) {
  fetchImpl.mockResolvedValueOnce(priced());
  await act(async () => { expect(await sale.applyCoupon('save5')).toBeNull(); });
}

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('AppliedCoupons', () => {
  it('renders nothing with no applied coupon', () => {
    start();
    expect(screen.queryByTestId('applied-coupons')).toBeNull();
  });

  it('applies a store-priced code once, displays its amount and keeps the total and Discount row correct', async () => {
    const fetchImpl = start();
    await applySave5(fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith('https://store.test/tally/v1/promotions/preview', expect.objectContaining({ method: 'POST' }));
    const row = within(screen.getByTestId('coupon-row-save5'));
    expect(row.getByText('SAVE5')).toBeTruthy();
    expect(row.getByText(`−${money(500)}`)).toBeTruthy();
    expect(sale.order.totalMinor).toBe(2500);
    const footer = within(screen.getByTestId('cart-footer'));
    expect(footer.getByText('Total').parentElement!.textContent).toBe(`Total${money(2500)}`);
    const discount = footer.queryByText('Discount');
    expect(discount?.parentElement?.textContent ?? '').not.toContain(money(500));
  });

  it('removes the applied code and restores the total', async () => {
    const fetchImpl = start();
    await applySave5(fetchImpl);
    fireEvent.click(screen.getByRole('button', { name: 'Remove coupon SAVE5' }));
    expect(screen.queryByTestId('coupon-row-save5')).toBeNull();
    expect(sale.order.totalMinor).toBe(3125);
  });

  it('shows repricing progress and retries a failed re-price with fresh store amounts', async () => {
    const fetchImpl = start();
    await applySave5(fetchImpl);
    let reject!: (reason: Error) => void;
    fetchImpl.mockReturnValueOnce(new Promise<Response>((_, fail) => { reject = fail; }));
    act(() => { sale.add(blue, traits); });
    expect(await screen.findByText('Checking coupon prices…')).toBeTruthy();
    expect(screen.queryByTestId('coupon-reprice')).toBeNull();
    await act(async () => { reject(new Error('Offline')); });
    expect(screen.queryByText('Checking coupon prices…')).toBeNull();
    expect(screen.getByTestId('coupon-reprice').textContent).toBe('Check coupons again');
    expect(within(screen.getByTestId('applied-coupons')).queryByRole('alert')).toBeNull();
    fetchImpl.mockResolvedValueOnce(priced(750));
    fireEvent.click(screen.getByTestId('coupon-reprice'));
    await waitFor(() => expect(within(screen.getByTestId('coupon-row-save5')).getByText(`−${money(750)}`)).toBeTruthy());
    expect(screen.queryByTestId('coupon-reprice')).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  // TallyUI 6.20.0: the + menu's Coupon tab gets the coded refusal, so it shows v2's wording, not the English "Coupon save5 is already applied".
  it('a second apply of the same code in the Coupon tab reads "This coupon is already on the order."', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const discountCodes = createMedusaDiscountCodes({ baseUrl: 'https://store.test', token: () => 't', fetchImpl });
    function MenuView() {
      sale = useSale(pricing, { registerId: 'register-1', cashierRef: 'cashier', capabilities: { orderCreate: 6, coupons: true }, discountCodes });
      return <CartAddMenu sale={sale} />;
    }
    render(<><TaxProvider {...taxProviderProps(pricing)}><MenuView /></TaxProvider><PortalHost /></>);
    act(() => { sale.add(blue, traits); });
    await applySave5(fetchImpl);
    fireEvent.click(screen.getByTestId('cart-add-menu'));
    await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: 'Add Discount' })); });
    const sheet = within(screen.getByTestId('cart-add-discount-sheet'));
    fireEvent.click(sheet.getByTestId('add-discount-kind-coupon'));
    fireEvent.click(sheet.getByTestId('add-coupon-combobox'));
    fireEvent.change(screen.getByTestId('add-coupon-search-input'), { target: { value: 'save5' } });
    fireEvent.click(sheet.getByTestId('add-coupon-combobox'));
    await act(async () => { fireEvent.click(sheet.getByTestId('add-coupon-submit')); });
    expect(within(screen.getByTestId('cart-add-discount-sheet')).getByRole('alert').textContent).toBe('This coupon is already on the order.');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('keeps a refused removal\'s message while the coupons stay the same and clears it when they change (#1009)', async () => {
    const fetchImpl = start();
    await applySave5(fetchImpl);
    let leg: string | null = null;
    act(() => { leg = sale.addTender({ method: 'cash', amountMinor: 500 }); });
    expect(leg).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Remove coupon SAVE5' }));
    expect(within(screen.getByTestId('applied-coupons')).getByRole('alert').textContent).toBe(SALE_HAS_PAYMENT);
    let voided = false;
    act(() => { voided = sale.voidTender(leg!); });
    expect(voided).toBe(true);
    expect(sale.order.display.coupons).toStrictEqual([{ code: 'save5', amountMinor: 500 }]);
    expect(within(screen.getByTestId('applied-coupons')).getByRole('alert').textContent).toBe(SALE_HAS_PAYMENT);
    fetchImpl.mockResolvedValueOnce(priced(750));
    act(() => { sale.add(blue, traits); });
    await waitFor(() => expect(within(screen.getByTestId('coupon-row-save5')).getByText(`−${money(750)}`)).toBeTruthy());
    expect(within(screen.getByTestId('applied-coupons')).queryByRole('alert')).toBeNull();
  });

  it('enables coupons only with coupons and order.create v6 or above', () => {
    expect(couponsEnabled({ coupons: true, orderCreate: 6 })).toBe(true);
    expect(couponsEnabled(undefined)).toBe(false);
    expect(couponsEnabled({ orderCreate: 6 })).toBe(false);
    expect(couponsEnabled({ coupons: true, orderCreate: 5 })).toBe(false);
  });

  it('sums displayed coupon amounts and returns zero without coupons', () => {
    start();
    expect(couponDiscountMinor(sale.order)).toBe(0);
    expect(couponDiscountMinor({ ...sale.order, display: { ...sale.order.display,
      coupons: [{ code: 'save5', amountMinor: 500 }, { code: 'save2', amountMinor: 200 }] } })).toBe(700);
  });
});
