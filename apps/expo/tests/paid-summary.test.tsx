// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ScrollViewProps, TextProps, ViewProps } from 'react-native';
import { orderReference } from '@tallyui/components';
import { formatMoney } from '@tallyui/core';
import { buildReceiptData, couponPricingBasis, createOrderBuilder, type Discount, displayLineTotalMinor, finalizeOrder } from '@tallyui/pos';
import { PaidSummary } from '../components/paid-summary';
import { SummaryPayments } from '../components/summary-payments';

vi.mock('react-native', async (original) => {
  const actual = await original<typeof import('react-native')>();
  return { ...actual,
    View: (props: ViewProps) => <actual.View {...props} dataSet={{ ...props.dataSet, class: props.className ?? '' }} />,
    ScrollView: (props: ScrollViewProps) => <actual.ScrollView {...props}
      {...{ dataSet: { class: `${props.className} ${props.contentContainerClassName}` } }} />,
    Text: (props: TextProps) => <actual.Text {...props} {...{ dataSet: { class: props.className } }} />,
  };
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function renderSummary(discounts?: Discount[], taxRates?: { ratePpm: number }[], pricesIncludeTax = false,
  takenAt: string[] = [], hour12?: boolean) {
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax, getTaxRatePpm: () => 0 } });
  builder.addLine({ productId: 'shirt', name: 'Shirt', quantity: 2, unitPrice: { amount: 1200, currency: 'EUR' }, regularUnitPriceMinor: 1200, taxRates });
  if (discounts) {
    builder.addLine({ productId: 'hat', name: 'Hat', sku: 'H-1', quantity: 1, unitPrice: { amount: 795, currency: 'EUR' }, taxRates });
    for (const discount of discounts) builder.applyOrderDiscount(discount);
  } else {
    builder.addLine({ productId: 'hat', name: 'Hat', quantity: 3, unitPrice: { amount: 350, currency: 'EUR' }, regularUnitPriceMinor: 425, taxRates });
  }
  const total = builder.getSnapshot().totalMinor;
  const firstMinor = takenAt.length === 2 ? 1000 : 0;
  if (firstMinor) builder.addPayment({ method: 'cash', amountMinor: firstMinor });
  builder.addPayment({ method: 'cash', amountMinor: total - firstMinor });
  const order = builder.getSnapshot();
  const posOrder = finalizeOrder(order, { capabilities: { orderCreate: 2 } });
  takenAt.forEach((time, index) => { posOrder.payments[index].takenAt = time; });
  const props = { order, posOrder, storeName: 'Store', taxLabel: (ppm: number) => `VAT ${ppm / 10000}%`, awaiting: false, hour12 };
  const { rerender } = render(<PaidSummary {...props} />);
  return { order, posOrder, props, rerender, summary: within(screen.getByTestId('paid-summary')) };
}

it('heads the cart columns with Qty, Item, Price and Total', () => {
  renderSummary();
  expect(screen.getAllByRole('columnheader').map((head) => head.textContent)).toEqual(['Qty', 'Item', 'Price', 'Total']);
});

it('shows the chosen read-only columns with each subtotal before the order discount', () => {
  const { order, props, rerender, summary } = renderSummary([{ type: 'fixed', value: 100 }]);
  rerender(<PaidSummary {...props} columns={{
    order: ['total', 'quantity', 'name', 'sku', 'subtotal'], quantity: { split: true },
    sku: { show: true }, subtotal: { show: true }, price: { show: false },
  }} />);
  expect(summary.getAllByRole('columnheader').map(head => head.textContent)).toEqual(['Total', 'Qty', 'Item', 'SKU', 'Subtotal']);
  expect(summary.getByText('H-1')).toBeTruthy();
  expect(summary.queryByTestId('cart-line-price')).toBeNull();
  expect(summary.queryByRole('button')).toBeNull();
  for (const { lineId, amountMinor } of order.display.lines) {
    const row = within(summary.getByTestId(`paid-summary-line-${lineId}`));
    expect(amountMinor).not.toBe(displayLineTotalMinor(order, lineId));
    expect(row.getByTestId('cart-line-subtotal').textContent).toBe(formatMoney({ amount: amountMinor, currency: order.currency }));
  }
});

it('sorts only the displayed items, keeping the subtotal, tax and total rows', () => {
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 200000 } });
  for (const name of ['Shirt', 'Hat', 'Socks']) {
    builder.addLine({ productId: name, name, quantity: 1, unitPrice: { amount: 1000, currency: 'EUR' } });
  }
  builder.addPayment({ method: 'cash', amountMinor: builder.getSnapshot().totalMinor });
  const order = builder.getSnapshot();
  const posOrder = finalizeOrder(order, { capabilities: { orderCreate: 2 } });
  const props = { order, posOrder, storeName: 'Store', taxLabel: () => 'VAT', awaiting: false };
  const { rerender } = render(<PaidSummary {...props} />);
  const names = () => screen.getAllByText(/^(Shirt|Hat|Socks)$/).map(item => item.textContent);
  const rows = () => [screen.getByText('Subtotal').parentElement!.textContent,
    screen.getByTestId('paid-summary-tax-0').textContent, screen.getByTestId('summary-total').textContent];
  const original = rows();
  expect(names()).toEqual(['Shirt', 'Hat', 'Socks']);
  rerender(<PaidSummary {...props} sortItems="name" />);
  expect(names()).toEqual(['Hat', 'Shirt', 'Socks']);
  expect(rows()).toEqual(original);
  rerender(<PaidSummary {...props} sortItems="newest-top" />);
  expect(names()).toEqual(['Socks', 'Hat', 'Shirt']);
  expect(rows()).toEqual(original);
});

it('scrolls the items through Paid in full below the fixed title and column heads', () => {
  const { order, summary } = renderSummary();
  const scroll = within(summary.getByTestId('paid-summary-scroll'));
  for (const line of order.lineItems) {
    expect(scroll.getByTestId(`paid-summary-line-${line.id}`)).toBeTruthy();
  }
  expect(scroll.getByText('Subtotal')).toBeTruthy();
  expect(scroll.getByTestId('paid-in-full')).toBeTruthy();
  expect(scroll.queryByTestId('paid-summary-title')).toBeNull();
  expect(scroll.queryAllByRole('columnheader')).toHaveLength(0);
});

it('runs the heads and lines edge to edge, with the title and totals 12 px in', () => {
  const { order, props, rerender, summary } = renderSummary(undefined, [{ ratePpm: 200000 }]);
  const charge = { id: 'charge', name: 'Wrapping', amountMinor: 125 };
  rerender(<PaidSummary {...props} order={{ ...order, display: { ...order.display, fees: [charge], shipping: [charge] } }} />);
  const outer = screen.getByTestId('paid-summary');
  /** The side padding classes from an element's container out to the summary's outer view. */
  const sides = (element: HTMLElement) => {
    let classes = '';
    for (let at = element.parentElement!; at !== outer.parentElement; at = at.parentElement!) classes += ` ${at.getAttribute('data-class') ?? ''}`;
    return classes.split(/\s+/).filter(name => /^-?[pm][xlrse]?-/.test(name));
  };
  expect(outer.getAttribute('data-class')?.split(' ')).toEqual(expect.arrayContaining(['bg-card', 'border-l', 'py-4']));
  const lines = [...order.lineItems.map(line => `paid-summary-line-${line.id}`), 'paid-summary-fee-0', 'paid-summary-shipping-0'];
  for (const row of [summary.getAllByRole('columnheader')[0], ...lines.map(id => summary.getByTestId(id))]) expect(sides(row)).toEqual([]);
  // TallyUI's CheckoutTitle adds px-2 of its own to the wrapper's px-1.
  expect(sides(summary.getByTestId('paid-summary-title'))).toEqual(['px-2', 'px-1']);
  for (const row of [...['Subtotal', 'Fees', 'Shipping'].map(label => summary.getByText(label)),
    ...['paid-summary-tax-0', 'summary-total', 'paid-in-full'].map(id => summary.getByTestId(id))]) expect(sides(row)).toEqual(['px-3']);
});

it('strikes the regular price only on the sale line, alongside its unit price', () => {
  const { order } = renderSummary();
  const [shirt, hat] = order.lineItems;
  const saleLine = within(screen.getByTestId(`paid-summary-line-${hat.id}`));
  expect(saleLine.getByLabelText('Regular price €4.25').style.textDecoration).toContain('line-through');
  expect(saleLine.getByText('€3.50')).toBeTruthy();
  expect(within(screen.getByTestId(`paid-summary-line-${shirt.id}`)).queryByLabelText(/^Regular price/)).toBeNull();
});

it('titles the summary with the finalized order reference, Guest and Today', () => {
  const { posOrder } = renderSummary();
  expect(screen.getByTestId('paid-summary-title').textContent).toContain(`${orderReference(posOrder)} · Guest · Today · `);
});

it.each([
  { language: 'de-DE', hour12: undefined, amPm: false },
  { language: 'en-US', hour12: undefined, amPm: true },
  { language: 'de-DE', hour12: true, amPm: true },
])("writes the title's time as a $language device does (hour12: $hour12)", ({ language, hour12, amPm }) => {
  const options = Intl.DateTimeFormat().resolvedOptions();
  vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({ ...options, locale: language });
  renderSummary(undefined, undefined, false, [], hour12);
  expect(screen.getByTestId('paid-summary-title').textContent).toMatch(amPm ? / · Today · \d{2}:\d{2}\s[AP]M$/ : / · Today · \d{2}:\d{2}$/);
});

// v2 pos/cart/cart-header.tsx: the billing name, then the shipping name, then the account's.
it.each<[string, Partial<ReturnType<typeof renderSummary>['order']>, string]>([
  ['the billing name over the account name',
    { customer: { id: 'c', name: 'Acme Account', billing: { firstName: 'Ada', lastName: 'Jensen' } } }, 'Ada Jensen'],
  ['the shipping name when there is no billing name',
    { customer: null, addresses: { shipping: { firstName: 'Mia', lastName: 'Holm' } } }, 'Mia Holm'],
  ['the sale\'s own addresses over the customer\'s',
    { customer: { id: 'c', name: 'Acme Account', billing: { firstName: 'Ada', lastName: 'Jensen' } }, addresses: {} }, 'Acme Account'],
])('titles the summary with %s', (_, over, name) => {
  const { order, props, rerender } = renderSummary();
  rerender(<PaidSummary {...props} order={{ ...order, ...over }} />);
  expect(screen.getByTestId('paid-summary-title').textContent).toContain(` · ${name} · Today · `);
});

it('shows each cart line total and confirms payment in full', () => {
  const { order, summary } = renderSummary();
  for (const line of order.lineItems) {
    const total = formatMoney({ amount: displayLineTotalMinor(order, line.id), currency: order.currency })!;
    expect(within(summary.getByTestId(`paid-summary-line-${line.id}`)).getByText(total)).toBeTruthy();
  }
  expect(summary.getByText('Paid in full')).toBeTruthy();
  expect(summary.queryByTestId(/-time$/)).toBeNull();
  expect(summary.getByTestId('paid-in-full').textContent).toBe('Paid in full');
});

it('does not say Paid in full while the payments fall short of the total', () => {
  const { posOrder, props, rerender, summary } = renderSummary();
  rerender(<PaidSummary {...props} posOrder={{ ...posOrder,
    payments: posOrder.payments.map((payment) => ({ ...payment, amountMinor: payment.amountMinor - 1 })) }} />);
  expect(summary.queryByTestId('paid-in-full')).toBeNull();
});

it('keeps Total and Paid plain and emphasizes Remaining', () => {
  render(<SummaryPayments currency="EUR" payments={[]} totalMinor={1200} paidMinor={0} remainingMinor={1200} />);
  for (const id of ['summary-total', 'summary-paid', 'summary-remaining']) {
    const classes = Array.from(screen.getByTestId(id).children, text => text.getAttribute('data-class'));
    const weight = id === 'summary-remaining' ? expect.stringContaining('font-bold') : expect.not.stringMatching(/font-(semi)?bold/);
    expect(classes).toEqual([weight, weight]);
  }
});

it('shows each local payment time and closes with the last one', () => {
  const times = [5, 42].map(minute => new Date(2026, 0, 15, 10, minute).toISOString());
  const { posOrder, summary } = renderSummary(undefined, undefined, false, times, false);
  const [first, last] = posOrder.payments;
  for (const payment of posOrder.payments) {
    const row = summary.getByTestId(`summary-payment-${payment.id}`);
    expect(row.parentElement!.getAttribute('data-class')?.split(' ')).toContain('border-b');
    expect(within(row).getByText('Cash').getAttribute('data-class')).toContain('font-semibold');
    expect(within(row).getByText(formatMoney({ amount: payment.amountMinor, currency: 'EUR' })!).getAttribute('data-class')).toContain('tabular-nums');
  }
  const paid = summary.getByTestId('paid-in-full');
  expect(paid.getAttribute('data-class')).toContain('font-semibold');
  expect(paid.parentElement!.getAttribute('data-class')).toContain('border-t');
  expect(summary.getByTestId(`summary-payment-${first.id}-time`).textContent).toBe('10:05');
  expect(summary.getByTestId(`summary-payment-${last.id}-time`).textContent).toBe('10:42');
  expect(summary.getByTestId('paid-in-full').textContent).toBe('Paid in full · 10:42');
});

it('uses a 12-hour clock for the payment and closing line when requested', () => {
  const time = new Date(2026, 0, 15, 10, 42).toISOString();
  const { summary } = renderSummary(undefined, undefined, false, [time], true);
  expect(summary.getByTestId(/-time$/).textContent).toMatch(/10:42\s?am/i);
  expect(summary.getByTestId('paid-in-full').textContent).toMatch(/10:42\s?am/i);
});

it('omits an invalid payment time', () => {
  const { summary } = renderSummary(undefined, undefined, false, ['invalid']);
  expect(summary.queryByTestId(/-time$/)).toBeNull();
  expect(summary.getByTestId('paid-in-full').textContent).toBe('Paid in full');
  expect(summary.queryByText(/Invalid Date/)).toBeNull();
});

it('uses the last valid time when the final payment has an invalid time', () => {
  const time = new Date(2026, 0, 15, 10, 5).toISOString();
  const { summary } = renderSummary(undefined, undefined, false, [time, 'invalid'], false);
  expect(summary.getByTestId('paid-in-full').textContent).toBe('Paid in full · 10:05');
});

it('shows each excluded tax rate with its own label, tag and amount', () => {
  const { summary } = renderSummary(undefined, [{ ratePpm: 200000 }, { ratePpm: 100000 }]);
  expect(summary.getAllByTestId(/^paid-summary-tax-/)).toHaveLength(2);
  expect(summary.getByTestId('paid-summary-tax-0').textContent).toBe('VAT 20%Excluding tax€6.90');
  expect(summary.getByTestId('paid-summary-tax-1').textContent).toBe('VAT 10%Excluding tax€3.45');
});

it('shows Including tax beside the rate without an incl. prefix', () => {
  const { summary } = renderSummary(undefined, [{ ratePpm: 200000 }], true);
  expect(summary.getByTestId('paid-summary-tax-0').textContent).toBe('VAT 20%Including tax€5.75');
  expect(screen.getByTestId('paid-summary').textContent).not.toContain('incl.');
});

it('omits tax rows when the sale has no tax lines', () => {
  const { summary } = renderSummary(undefined, []);
  expect(summary.queryAllByTestId(/^paid-summary-tax-/)).toHaveLength(0);
});

it('shows a fixed order discount once and splits it across the line totals', () => {
  const { order, summary } = renderSummary([{ type: 'fixed', value: 100 }]);
  expect(summary.getByText('Order discount').parentElement!.textContent).toBe('Order discount−€1.00');
  expect(summary.queryByText('Discount')).toBeNull();
  order.lineItems.forEach((line, index) => {
    const total = within(summary.getByTestId(`paid-summary-line-${line.id}`)).getByTestId('cart-line-price').nextElementSibling!.lastElementChild!.textContent;
    expect(total).toBe(['€23.25', '€7.70'][index]);
    expect(total).toBe(formatMoney({ amount: displayLineTotalMinor(order, line.id), currency: order.currency }));
  });
});

it('strikes each total before the order discount until On Sale under Total is off', () => {
  const { order, props, rerender, summary } = renderSummary([{ type: 'fixed', value: 100 }]);
  const totals = () => order.lineItems.map((line) => Array.from(within(summary.getByTestId(`paid-summary-line-${line.id}`))
    .getByTestId('cart-line-price').nextElementSibling!.children, (text) => text.textContent));
  expect(totals()).toEqual([['€24.00', '€23.25'], ['€7.95', '€7.70']]);
  for (const struck of summary.getAllByTestId('cart-line-original-total')) expect(struck.style.textDecoration).toContain('line-through');
  rerender(<PaidSummary {...props} columns={{ total: { show: true, onSale: false } }} />);
  expect(totals()).toEqual([['€23.25'], ['€7.70']]);
});

it('strikes no total without a discount', () => {
  const { summary } = renderSummary([]);
  expect(summary.queryByTestId('cart-line-original-total')).toBeNull();
});

it('labels a percentage order discount with its rate', () => {
  const { summary } = renderSummary([{ type: 'percentage', value: 10 }]);
  expect(summary.getByText('Discount (10%)')).toBeTruthy();
});

it('leaves both order discount amounts empty and shows their combined discount', () => {
  const { order, summary } = renderSummary([{ type: 'fixed', value: 100 }, { type: 'percentage', value: 10 }]);
  for (const label of ['Discount (€1.00)', 'Discount (10%)']) {
    expect(summary.getByText(label).nextElementSibling!.textContent).toBe('');
  }
  const { totals } = buildReceiptData(order, { storeName: 'Store' });
  const combined = formatMoney({ amount: totals.discountMinor, currency: order.currency });
  expect(summary.getByText('Discount').nextElementSibling!.textContent).toBe(`−${combined}`);
});

it('omits all discount rows without a discount', () => {
  const { summary } = renderSummary([]);
  expect(summary.queryByText(/^(Order discount$|Discount$|Discount \()/)).toBeNull();
});

it('keeps fees then shipping after the sorted products, with only their sums below Subtotal', () => {
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 250000 } });
  for (const name of ['Shirt', 'Hat']) {
    builder.addLine({ productId: name, name, unitPrice: { amount: 1000, currency: 'EUR' } });
  }
  builder.addFee({ name: 'Wrapping', amountMinor: 125, amountIncludesTax: true });
  builder.addFee({ name: 'Handling', amountMinor: 250 });
  builder.addShipping({ name: 'Courier', amountMinor: 500, amountIncludesTax: true });
  builder.addPayment({ method: 'cash', amountMinor: builder.getSnapshot().totalMinor });
  const order = builder.getSnapshot();
  const posOrder = finalizeOrder(order, { capabilities: { orderCreate: 5, chargeTaxMode: true } });
  const props = { order, posOrder, storeName: 'Store', taxLabel: () => 'VAT', awaiting: false };
  const { rerender } = render(<PaidSummary {...props} />);
  const scroll = within(screen.getByTestId('paid-summary-scroll'));
  const names = () => scroll.getAllByText(/^(Shirt|Hat|Wrapping|Handling|Courier|Subtotal|Fees|Shipping)$/).map(item => item.textContent);
  const charges = ['Wrapping', 'Handling', 'Courier', 'Subtotal', 'Fees', 'Shipping'];
  expect(names()).toEqual(['Shirt', 'Hat', ...charges]);
  for (const [id, name, price, total] of [
    ['fee-0', 'Wrapping', '€1.25', '€1.00'],
    ['fee-1', 'Handling', '€2.50', '€2.50'],
    ['shipping-0', 'Courier', '€5.00', '€4.00'],
  ]) {
    const row = within(scroll.getByTestId(`paid-summary-${id}`));
    expect(row.getByText(name)).toBeTruthy();
    expect(row.getByTestId('cart-line-quantity').textContent).toBe('');
    expect(row.getByTestId('cart-line-price').textContent).toBe(price);
    expect(row.getByTestId('cart-line-price').nextElementSibling!.textContent).toBe(total);
  }
  expect(scroll.getByText('Fees').nextElementSibling!.textContent).toBe('€3.50');
  expect(scroll.getByText('Shipping').nextElementSibling!.textContent).toBe('€4.00');
  rerender(<PaidSummary {...props} sortItems="name" />);
  expect(names()).toEqual(['Hat', 'Shirt', ...charges]);
});

it.each(['none', 'line', 'order'])('shows each coupon saving once with additional discount type %s', (discount) => {
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
  const lineId = builder.addLine({ productId: 'shirt', name: 'Shirt', unitPrice: { amount: 1200, currency: 'EUR' } });
  if (discount === 'line') builder.applyLineDiscount(lineId, { type: 'fixed', value: 150 });
  if (discount === 'order') builder.applyOrderDiscount({ type: 'fixed', value: 300 });
  const codes = discount === 'order' ? ['save2'] : ['save2', 'extra'];
  builder.setCoupons(codes, { kind: 'store-priced', basis: couponPricingBasis(builder.getSnapshot()),
    priced: new Map(codes.map(code => [code, { couponId: code, lines: [{ lineId, amountMinor: code === 'save2' ? 200 : 75 }] }])) });
  builder.addPayment({ method: 'cash', amountMinor: builder.getSnapshot().totalMinor });
  const order = builder.getSnapshot();
  const posOrder = finalizeOrder(order, { capabilities: { orderCreate: 6 } });
  render(<PaidSummary order={order} posOrder={posOrder} storeName="Store" taxLabel={() => 'VAT'} awaiting={false} />);
  const summary = within(screen.getByTestId('paid-summary'));
  let previous = summary.getByText('Subtotal');
  for (const code of codes) {
    const row = summary.getByTestId(`paid-summary-coupon-${code}`);
    expect(previous.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(row).getByTestId('discount-chip').textContent).toBe(code.toUpperCase());
    expect(within(row).queryByRole('button')).toBeNull();
    expect(row.textContent).toBe(code === 'save2' ? 'SAVE2−€2.00' : 'EXTRA−€0.75');
    previous = row;
  }
  if (discount === 'line') expect(summary.getByText('Discount').nextElementSibling!.textContent).toBe('−€1.50');
  else expect(summary.queryByText('Discount')).toBeNull();
  if (discount === 'order') {
    const label = summary.getByText('Order discount');
    expect(previous.compareDocumentPosition(label) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(label.nextElementSibling!.textContent).toBe('−€3.00');
  }
});

it('shows a coupon on tax-inclusive prices once, tax included, and strikes the line total before it', () => {
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: true, getTaxRatePpm: () => 200_000 } });
  const lineId = builder.addLine({ productId: 'shirt', name: 'Shirt', unitPrice: { amount: 1200, currency: 'EUR' } });
  builder.setCoupons(['save2'], { kind: 'store-priced', basis: couponPricingBasis(builder.getSnapshot()),
    priced: new Map([['save2', { couponId: 'save2', lines: [{ lineId, amountMinor: 200 }] }]]) });
  builder.addPayment({ method: 'cash', amountMinor: builder.getSnapshot().totalMinor });
  const order = builder.getSnapshot();
  const posOrder = finalizeOrder(order, { capabilities: { orderCreate: 6 } });
  render(<PaidSummary order={order} posOrder={posOrder} storeName="Store" taxLabel={() => 'VAT'} awaiting={false} />);
  const summary = within(screen.getByTestId('paid-summary'));
  expect(summary.getByTestId('paid-summary-coupon-save2').textContent).toBe('SAVE2−€2.00');
  // The coupon's row carries the whole saving, tax included: nothing is left for a second row.
  expect(summary.queryByText('Discount')).toBeNull();
  const line = within(summary.getByTestId(`paid-summary-line-${lineId}`));
  expect(Array.from(line.getByTestId('cart-line-price').nextElementSibling!.children, (text) => text.textContent)).toEqual(['€12.00', '€10.00']);
  expect(summary.getByTestId('paid-summary-tax-0').textContent).toBe('VATIncluding tax€1.67');
  expect(summary.getAllByText('Total').at(-1)!.parentElement!.textContent).toBe('Total€10.00');
});
