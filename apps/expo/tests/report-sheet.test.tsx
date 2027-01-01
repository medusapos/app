// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { PortalHost } from '@tallyui/primitives';
import { salesFigures } from '@tallyui/pos';
import { afterEach, expect, it, vi } from 'vitest';
import { ReportSheet } from '../components/report-sheet';
import { reportPanel, type ReportPanel } from '../lib/report-panels';

const viewport = vi.hoisted(() => ({ width: 390 }));
vi.mock('react-native', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-native')>();
  return {
    ...actual,
    View: (props: React.ComponentProps<typeof actual.View>) =>
      <actual.View {...props} dataSet={{ class: props.className ?? '', ...props.dataSet }} />,
    Pressable: (props: React.ComponentProps<typeof actual.Pressable>) =>
      <actual.Pressable {...props} dataSet={{ class: props.className ?? '', ...props.dataSet }} />,
    useWindowDimensions: () => ({ width: viewport.width, height: 844, scale: 1, fontScale: 1 }),
  };
});

const base = {
  more: 0, status: '3 orders', filename: 'report.csv', range: { from: '2026-12-01', to: '2026-12-01' },
  table: { head: [], keys: [], types: [], align: [], rows: [], total: [], totalRaw: [] },
};
const products: ReportPanel = {
  ...base, card: 'products', title: 'Top products',
  columns: [
    { label: 'Product', align: 'left' }, { label: 'Qty', align: 'right' }, { label: 'Amount', align: 'right' },
    { label: 'Cost', align: 'right' }, { label: 'Profit', align: 'right' }, { label: 'Margin %', align: 'right' },
  ],
  rows: [['Tea', '3', '€12.00', '€3.00', '€9.00', '75.0%']],
};
const productDetail = 'Qty 3 · Cost €3.00 · Profit €9.00 · Margin % 75.0%';
const props = { covers: 'Today', onClose: vi.fn(), printing: false, printError: null };

afterEach(() => { cleanup(); viewport.width = 390; });

it('at 390 px shows the report as a page with a focused Sales button', () => {
  const onClose = vi.fn();
  render(<><ReportSheet {...props} panel={products} onClose={onClose} /><PortalHost /></>);
  expect(screen.queryByRole('dialog')).toBeNull();
  const page = within(screen.getByTestId('report-sheet'));
  expect(page.getByRole('heading', { name: products.title })).toBe(page.getByTestId('report-sheet-title'));
  expect(page.getByTestId('report-sheet-covers').textContent).toBe('Today');
  expect(page.getByTestId('report-sheet-row').textContent).toContain('Tea');
  expect(page.queryByTestId('report-sheet-more')).toBeNull();
  expect(page.getByTestId('report-sheet-status').textContent).toBe(products.status);
  expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
  const sales = page.getByRole('button', { name: 'Sales' });
  expect(screen.getByTestId('report-sheet-close')).toBe(sales);
  expect(document.activeElement).toBe(sales);
  fireEvent.click(sales);
  expect(onClose).toHaveBeenCalledOnce();
});

it('at 1024 px keeps both Close buttons in the dialog', () => {
  viewport.width = 1024;
  render(<><ReportSheet {...props} panel={products} /><PortalHost /></>);
  const dialog = within(screen.getByRole('dialog'));
  expect(dialog.getAllByRole('button', { name: 'Close' })).toHaveLength(2);
  expect(screen.queryByRole('button', { name: 'Sales' })).toBeNull();
});

it('disables Print report and shows the reason while waiting for refunds', () => {
  const printWaiting = 'Still loading refunds for this range';
  render(<><ReportSheet {...props} panel={products} onPrint={vi.fn()} printWaiting={printWaiting} /><PortalHost /></>);
  expect(screen.getByTestId('report-sheet-print').getAttribute('aria-disabled')).toBe('true');
  expect(screen.getByTestId('report-sheet-print-waiting').textContent).toBe(printWaiting);
});

it('enables Print report without a waiting note when printWaiting is absent', () => {
  render(<><ReportSheet {...props} panel={products} onPrint={vi.fn()} /><PortalHost /></>);
  expect(screen.queryByTestId('report-sheet-print-waiting')).toBeNull();
  expect(screen.getByTestId('report-sheet-print').getAttribute('aria-disabled')).not.toBe('true');
});

it('at 390 px leads with the product and Amount, then labels the remaining figures in column order', () => {
  render(<><ReportSheet {...props} panel={products} /><PortalHost /></>);
  expect(screen.queryByRole('columnheader')).toBeNull();
  expect(screen.queryByRole('table')).toBeNull();
  const row = within(screen.getByTestId('report-sheet-row'));
  expect(row.getAllByText(/.+/).map((cell) => cell.textContent)).toEqual(['Tea', 'Amount', '€12.00', productDetail]);
});

it('at 390 px leads with Tax and puts Net and Gross on the second line', () => {
  const taxes: ReportPanel = {
    ...base, card: 'taxes', title: 'Taxes collected',
    columns: [
      { label: 'Rate', align: 'left' }, { label: 'Net', align: 'right' },
      { label: 'Tax', align: 'right' }, { label: 'Gross', align: 'right' },
    ],
    rows: [['VAT 20%', '€10.00', '€2.00', '€12.00']],
  };
  render(<><ReportSheet {...props} panel={taxes} /><PortalHost /></>);
  const row = within(screen.getByTestId('report-sheet-row'));
  expect(row.getAllByText(/.+/).map((cell) => cell.textContent))
    .toEqual(['VAT 20%', 'Tax', '€2.00', 'Net €10.00 · Gross €12.00']);
});

it.each([390, 1024])('at %i px lists orders with cashiers and ticks and dims only the order left out', (width) => {
  viewport.width = width;
  const orders: ReportPanel = {
    ...base, card: 'orders', title: 'Orders',
    columns: [
      { label: 'Order', align: 'left' }, { label: 'Time', align: 'left' },
      { label: 'Payment', align: 'left' }, { label: 'Total', align: 'right' },
    ],
    rows: [['#21', '14:10', 'Cash', '€6.00'], ['#20', '14:05', 'Card', '€12.00']],
    rowCashiers: ['Ann', 'Unknown'],
    rowIds: ['order-a', 'order-b'], leftOut: new Set(['order-b']), leftOutCount: 1,
  };
  const onToggleRow = vi.fn(), onToggleAll = vi.fn();
  render(<><ReportSheet {...props} panel={orders} onToggleRow={onToggleRow} onToggleAll={onToggleAll} /><PortalHost /></>);
  expect(screen.queryByRole('table')).toBeNull();
  expect(screen.queryByRole('columnheader')).toBeNull();
  const [first, second] = screen.getAllByTestId('report-sheet-row');
  expect(first.getAttribute('data-class')).not.toContain('opacity-50');
  expect(second.getAttribute('data-class')).toContain('opacity-50');
  expect(within(first).getByText('14:10 · Ann')).toBeTruthy();
  expect(within(second).getAllByText(/.+/).map((cell) => cell.textContent))
    .toEqual(['#20', '14:05 · Unknown', '€12.00', 'Card']);
  expect(within(first).getByRole('checkbox', { name: 'Include #21', checked: true })).toBeTruthy();
  const tick = within(second).getByTestId('report-sheet-tick');
  expect(tick).toBe(within(second).getByRole('checkbox', { name: 'Include #20', checked: false }));
  fireEvent.click(tick);
  expect(onToggleRow).toHaveBeenCalledExactlyOnceWith('order-b');
  fireEvent.click(screen.getByTestId('report-sheet-tick-all'));
  expect(onToggleAll).toHaveBeenCalledOnce();
  // v2's orders panel draws every tick, the mixed one too, at size-11 (reports/panels/orders-panel.tsx).
  for (const box of [screen.getByTestId('report-sheet-tick-all'), ...screen.getAllByTestId('report-sheet-tick')]) {
    expect(box.getAttribute('data-class')?.split(' ')).toContain('size-11');
  }
});

it('at 390 px shows the empty panel note without rows', () => {
  render(<><ReportSheet {...props} panel={{ ...products, rows: [], empty: 'No products sold' }} /><PortalHost /></>);
  expect(screen.getByTestId('report-sheet-empty').textContent).toBe('No products sold');
  expect(screen.queryByTestId('report-sheet-row')).toBeNull();
});

it('at 600 px keeps the table with every column header and individual cell', () => {
  viewport.width = 600;
  render(<><ReportSheet {...props} panel={products} /><PortalHost /></>);
  const table = within(screen.getByRole('table'));
  expect(table.getAllByRole('columnheader').map((head) => head.textContent)).toEqual(products.columns.map(({ label }) => label));
  expect(table.getAllByRole('cell').map((cell) => cell.textContent)).toEqual(products.rows[0]);
  expect(screen.queryByText(productDetail)).toBeNull();
});

it('at 599 px still shows phone rows without a table', () => {
  viewport.width = 599;
  render(<><ReportSheet {...props} panel={products} /><PortalHost /></>);
  expect(screen.queryByRole('table')).toBeNull();
  expect(screen.queryByRole('columnheader')).toBeNull();
  expect(within(screen.getByTestId('report-sheet-row')).getByText(productDetail)).toBeTruthy();
});

const refunds: ReportPanel = {
  ...base, card: 'refunds', title: 'Refunds',
  columns: [{ label: 'Order', align: 'left' }, { label: 'Time', align: 'left' }, { label: 'Reason', align: 'left' }, { label: 'Amount', align: 'right' }],
  rows: [['1a2b3c4d', '15:30', 'Too small', '€5.00']],
};

it.each([390, 1024])('at %i px says above its own rows that the refunds could not be read, and offers Try again', (width) => {
  viewport.width = width;
  const onRetryRefunds = vi.fn();
  render(<><ReportSheet {...props} panel={refunds} onRetryRefunds={onRetryRefunds} /><PortalHost /></>);
  const text = screen.getByTestId('report-sheet-refunds-unread');
  const button = screen.getByTestId('report-sheet-refunds-retry');
  expect(text.textContent).toBe("Refunds couldn't be read from the store.");
  expect(text.getAttribute('role')).toBe('alert');
  expect(text.nextElementSibling).toBe(button);
  expect(button.textContent).toBe('Try again');
  expect(button.compareDocumentPosition(screen.getByTestId('report-sheet-row')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(button);
  expect(onRetryRefunds).toHaveBeenCalledOnce();
});

it('without rows puts Try again below the one sentence', () => {
  const empty = "Refunds couldn't be read from the store.";
  render(<><ReportSheet {...props} panel={{ ...refunds, rows: [], empty }} onRetryRefunds={vi.fn()} /><PortalHost /></>);
  expect(screen.getAllByText(empty)).toEqual([screen.getByTestId('report-sheet-empty')]);
  expect(screen.getByTestId('report-sheet-empty').nextElementSibling).toBe(screen.getByTestId('report-sheet-refunds-retry'));
});

it('shows neither once there is nothing to try again', () => {
  render(<><ReportSheet {...props} panel={refunds} /><PortalHost /></>);
  expect(screen.queryByTestId('report-sheet-refunds-unread')).toBeNull();
  expect(screen.queryByTestId('report-sheet-refunds-retry')).toBeNull();
});

it('m: an incomplete Refunds sheet warns instead of claiming there were no refunds', () => {
  const figures = salesFigures({ orders: [], range: base.range, timezone: 'device' });
  const panel = reportPanel('refunds', { figures, orders: [], today: base.range.to, refundsIncomplete: true,
    ctx: { formatMoney: (amount) => amount, exponent: 2, locale: 'en-GB' } });
  render(<><ReportSheet {...props} panel={panel} /><PortalHost /></>);
  expect(screen.getByTestId('report-sheet-refunds-skipped').textContent)
    .toBe('Not every changed order could be read from the store, so refunds may be missing here.');
  expect(screen.queryByText('None in this period')).toBeNull();
});

it.each([390, 1024])('at %i px says above its rows, or in their place, how many orders are left out, with no Try again', (width) => {
  viewport.width = width;
  const note = "1 order couldn't be read from the store, so refunds may be missing here.";
  const view = render(<><ReportSheet {...props} panel={{ ...refunds, note }} /><PortalHost /></>);
  const text = screen.getByTestId('report-sheet-refunds-skipped');
  expect(text.textContent).toBe(note);
  expect(text.compareDocumentPosition(screen.getByTestId('report-sheet-row')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.queryByTestId('report-sheet-refunds-retry')).toBeNull();
  view.rerender(<><ReportSheet {...props} panel={{ ...refunds, rows: [], note }} /><PortalHost /></>);
  expect(screen.getByTestId('report-sheet-refunds-skipped').textContent).toBe(note);
  expect(screen.queryByText('None in this period')).toBeNull();
  expect(screen.queryByTestId('report-sheet-refunds-retry')).toBeNull();
});
