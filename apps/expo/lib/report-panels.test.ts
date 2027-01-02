// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { createClosureContext, formatClosureDate, type GroupRow, type Margin, type PosOrder, type SalesFigures } from '@tallyui/pos';
import { includedRows, isPanelCard, reportPanel, reportPanelCsv, reportPanelHtml, UNADOPTED_CARDS } from './report-panels';
import type { PeriodRefund } from './reports';

const today = '2026-11-18';
const ctx = { formatMoney: (value: string) => `€${value}`, exponent: 2, locale: 'en-GB' };
const htmlInput = {
  ctx: createClosureContext({ currency: 'EUR', store: { name: 'Test shop' }, locale: 'en-GB', timezone: 'device', printedAt: '2026-11-18T10:00:00Z' }),
  covers: 'Today · All registers',
};
const page = (html: string) => new DOMParser().parseFromString(html, 'text/html');
const noCost: Margin = { costedNetMinor: 0, costMinor: 0, profitMinor: 0, marginPct: null, missingLines: 0, missingQuantity: 0 };
function figures(overrides: Partial<SalesFigures> = {}, margin: Margin = noCost): SalesFigures {
  return {
    range: { from: today, to: today },
    totals: { grossMinor: 1200, netMinor: 1200, taxMinor: 0, discountMinor: 0, refundsMinor: 0, embeddedRefundsMinor: 0, roundingMinor: 0, refundBasis: 'embedded',
      grossAfterRefundsMinor: 1200,
      orderCount: 2, averageMinor: 600, items: 5, margin },
    payments: { rows: [], takenMinor: 0 }, products: [], categories: [], taxes: [],
    whereSold: { channel: [] }, cashiers: [], brands: [],
    refunds: { count: 0, amountMinor: 0, orders: 0 }, series: [], ...overrides,
  };
}
const row = (key: string, name: string, quantity: number, netMinor: number, margin: Margin = noCost): GroupRow =>
  ({ key, name, quantity, netMinor, margin });
const panel = (card: Parameters<typeof reportPanel>[0], f: SalesFigures, orders: PosOrder[] = []) =>
  reportPanel(card, { figures: f, orders, ctx, today });
/** The Refunds panel over `refunds`, with the figures the report has for them. */
const refundsPanel = (refunds: PeriodRefund[], overrides: Partial<SalesFigures> = {}, refundsState?: 'failed' | 'reading',
  refundsUnreadable?: number) => reportPanel('refunds', {
  figures: figures({ refunds: { count: refunds.length, amountMinor: refunds.reduce((sum, { amountMinor }) => sum + amountMinor, 0),
    orders: new Set(refunds.map(({ order }) => order.id)).size }, ...overrides }), orders: [], refunds, ctx, today, refundsState, refundsUnreadable });
const refundOf = (orderId: string, amountMinor: number, more: Partial<PeriodRefund> = {}): PeriodRefund =>
  ({ id: `r-${orderId}`, amountMinor, order: { id: orderId } as PosOrder, ...more });

describe('reportPanel', () => {
  it('isPanelCard refuses the cards with no panel', () => {
    expect(UNADOPTED_CARDS).toEqual(['brands']);
    for (const card of UNADOPTED_CARDS) expect(isPanelCard(card)).toBe(false);
    for (const card of ['orders', 'payments', 'products', 'categories', 'taxes', 'refunds', 'cashiers', 'where-sold'] as const)
      expect(isPanelCard(card)).toBe(true);
  });

  it('lists channels in figures order with order counts, gross amounts and shares', () => {
    const result = panel('where-sold', figures({ whereSold: { channel: [
      { key: 'store', amountMinor: 1500, orders: 3, share: 0.75 },
      { key: 'online', amountMinor: 500, orders: 1, share: 0.25 },
    ] } }));
    expect(result.title).toBe('Channels');
    expect(result.columns.map((column) => column.label)).toEqual(['Channel', 'Orders', 'Amount', 'Share']);
    expect(result.columns.map((column) => column.align)).toEqual(['left', 'right', 'right', 'right']);
    expect(result.rows).toEqual([['In store', '3', '€15.00', '75.0%'], ['Online', '1', '€5.00', '25.0%']]);
    expect(result.status).toBe('4 orders · €20.00');
    expect(result.filename).toBe(`channels-${today}-${today}.csv`);
  });

  it('shows a single web order and the full share when the till has no sales', () => {
    const result = panel('where-sold', figures({
      totals: { ...figures().totals, grossMinor: 0, orderCount: 0 },
      whereSold: { channel: [{ key: 'online', amountMinor: 800, orders: 1, share: 1 }] },
    }));
    expect(result.status).toBe('1 order · €8.00');
    expect(result.table.total).toEqual(['Total', '1', '€8.00', '100.0%']);
  });

  it('blanks the total share when both channels have zero sales', () => {
    const result = panel('where-sold', figures({ whereSold: { channel: [
      { key: 'store', amountMinor: 0, orders: 0, share: 0 },
      { key: 'online', amountMinor: 0, orders: 0, share: 0 },
    ] } }));
    expect(result.status).toBe('0 orders · €0.00');
    expect(result.table.total).toEqual(['Total', '0', '€0.00', '']);
  });

  it('lists cashiers in figures order with names, rounded averages and gross amounts', () => {
    const result = reportPanel('cashiers', { figures: figures({ cashiers: [
      { key: 'ann@x.test', amountMinor: 1001, orders: 2, share: 1001 / 1801 },
      { key: '', amountMinor: 500, orders: 1, share: 500 / 1801 },
      { key: 'bob@x.test', amountMinor: 300, orders: 1, share: 300 / 1801 },
    ] }), cashierName: (id) => id === 'ann@x.test' ? 'Ann' : undefined, orders: [], ctx, today });
    expect(result.title).toBe('Sales by cashier');
    expect(result.columns.map((column) => column.label)).toEqual(['Cashier', 'Orders', 'Avg order', 'Amount']);
    expect(result.columns.map((column) => column.align)).toEqual(['left', 'right', 'right', 'right']);
    expect(result.rows).toEqual([['Ann', '2', '€5.01', '€10.01'], ['Unknown', '1', '€5.00', '€5.00'], ['Unknown', '1', '€3.00', '€3.00']]);
    expect(result.filename).toBe(`cashiers-${today}-${today}.csv`);
  });

  it('shows a dash for the average when a cashier has no orders', () => {
    const result = panel('cashiers', figures({ cashiers: [{ key: '', amountMinor: 0, orders: 0, share: 0 }] }));
    expect(result.rows).toEqual([['Unknown', '0', '—', '€0.00']]);
  });

  it('lists Top products without cost columns when no line has a cost', () => {
    const result = panel('products', figures({ products: [row('shirt', 'Shirt', 2, 800), row('hat', 'Hat', 1, 400)] }));
    expect(result.title).toBe('Top products');
    expect(result.columns.map((column) => column.label)).toEqual(['Product', 'Qty', 'Amount']);
    expect(result.columns.map((column) => column.align)).toEqual(['left', 'right', 'right']);
    expect(result.rows).toEqual([['Shirt', '2', '€8.00'], ['Hat', '1', '€4.00']]);
    expect(result.status).toBe('2 orders · €12.00');
    expect(result.more).toBe(0);
    expect(result.filename).toBe('top-products-2026-11-18-2026-11-18.csv');
  });

  it('adds Cost, Profit and Margin % once a line has a cost, with dashes on an uncosted row', () => {
    const costed: Margin = { costedNetMinor: 800, costMinor: 500, profitMinor: 300, marginPct: 0.375, missingLines: 0, missingQuantity: 0 };
    const total: Margin = { ...costed, missingLines: 1, missingQuantity: 3 };
    const result = panel('products', figures({ products: [row('shirt', 'Shirt', 2, 800, costed), row('hat', 'Hat', 3, 400)] }, total));
    expect(result.columns.map((column) => column.label)).toEqual(['Product', 'Qty', 'Amount', 'Cost', 'Profit', 'Margin %']);
    expect(result.rows[0]).toEqual(['Shirt', '2', '€8.00', '€5.00', '€3.00', '37.5%']);
    expect(result.rows[1]).toEqual(['Hat', '3', '€4.00', '—', '—', '—']);
    expect(result.status).toBe('2 orders · €12.00 · cost missing on 3 of 5 items');
  });

  it('reads a category with no key as Uncategorised', () => {
    const result = panel('categories', figures({ categories: [row('', '', 1, 400), row('tops', 'Tops', 2, 800)] }));
    expect(result.title).toBe('Sales by category');
    expect(result.rows.map((cells) => cells[0])).toEqual(['Uncategorised', 'Tops']);
    expect(result.filename).toBe('categories-2026-11-18-2026-11-18.csv');
  });

  it.each([
    // Two listed products whatever the order count: v2 counts products while a category filters.
    { name: ' <Hot & Cold>! ', slug: 'hot-cold', count: 1, status: '2 products' },
    { name: 'Café Crème', slug: 'cafe-creme', count: 1, status: '2 products' },
    { name: '茶!', slug: 'category', count: 2, status: '2 products' },
  ])('uses the listed amount and filtered costs for $name', ({ name, slug, count, status }) => {
    const filtered = figures({ products: [row('A', 'A', 1, 200), row('B', 'B', 2, 400)] });
    filtered.totals = { ...filtered.totals, orderCount: count, items: 3,
      margin: { ...noCost, costedNetMinor: 200, missingQuantity: 2 } };
    const input = { figures: filtered, orders: [], ctx, today, category: { id: 'chosen', name } };
    const result = reportPanel('products', input);
    expect(result).toMatchObject({ filter: name, filename: `top-products-${slug}-${today}-${today}.csv`,
      status: `${status} · €6.00 net · cost missing on 2 of 3 items` });
    expect(reportPanel('payments', input)).toEqual(panel('payments', filtered));
  });

  it('names an unlabelled unpaid payment row Unpaid', () => {
    const result = panel('payments', figures({ payments: { takenMinor: 800, rows: [
      { method: 'cash', label: 'Cash', amountMinor: 800, orders: 1 }, { method: 'unpaid', label: '', amountMinor: 400, orders: 1 },
    ] } }));
    expect(result.title).toBe('Sales by payment method');
    expect(result.columns.map((column) => column.label)).toEqual(['Method', 'Orders', 'Amount', 'Share']);
    expect(result.rows).toEqual([['Cash', '1', '€8.00', '66.7%'], ['Unpaid', '1', '€4.00', '33.3%']]);
    expect(result.table.total).toEqual(['Total', '2', '€12.00', '100.0%']);
    expect(result.filename).toBe('payment-methods-2026-11-18-2026-11-18.csv');
  });

  it('shows dashes for an unknown tax net and gross, and net + tax when the net is known', () => {
    const result = panel('taxes', figures({ taxes: [
      { key: 'a', ratePpm: 230000, label: 'VAT 23%', taxMinor: 230, netMinor: 1000 },
      { key: 'b', ratePpm: 0, label: '', taxMinor: 50, netMinor: null },
    ] }));
    expect(result.columns.map((column) => column.label)).toEqual(['Rate', 'Net', 'Tax', 'Gross']);
    expect(result.rows).toEqual([['VAT 23%', '€10.00', '€2.30', '€12.30'], ['Tax', '—', '€0.50', '—']]);
  });

  it('lists each refund with its order, time, reason and amount, and the total in the CSV and the print', () => {
    expect(refundsPanel([]).rows).toEqual([]);
    const result = refundsPanel([refundOf('order-aaaaaaaa', 400, { at: new Date(2026, 10, 18, 15, 30).toISOString() }),
      refundOf('order-bbbbbbbb', 300, { at: new Date(2026, 10, 18, 9, 5).toISOString(), reason: 'Too small' })]);
    expect(result.columns).toEqual([{ label: 'Order', align: 'left' }, { label: 'Time', align: 'left' },
      { label: 'Reason', align: 'left' }, { label: 'Amount', align: 'right' }]);
    expect(result.rows).toEqual([['aaaaaaaa', '15:30', '—', '€4.00'], ['bbbbbbbb', '09:05', 'Too small', '€3.00']]);
    expect(result.table).toMatchObject({ types: ['text', 'text', 'text', 'money'], total: ['Refunded', '', '', '€7.00'], totalRaw: ['Refunded', '', '', 7] });
    expect(result).toMatchObject({ more: 0, status: '2 orders · €12.00', filename: `refunds-${today}-${today}.csv` });
    expect(result.empty).toBeUndefined();
  });
  it('paints 60 of 61 refunds, and exports and prints all of them with the total', () => {
    const result = refundsPanel(Array.from({ length: 61 }, (_, i) => refundOf(`order-${String(i).padStart(8, '0')}`, 100)));
    expect(result.rows).toHaveLength(60);
    expect(result.more).toBe(1);
    const csv = reportPanelCsv(result).split('\r\n');
    expect(csv).toHaveLength(63);
    expect(csv.slice(-2)).toEqual(['"00000060","—","—","€1.00"', '"Refunded","","","€61.00"']);
    const doc = page(reportPanelHtml(result, htmlInput));
    expect(doc.querySelectorAll('tbody tr')).toHaveLength(61);
    expect(Array.from(doc.querySelectorAll('tfoot td'), (td) => td.textContent)).toEqual(['Refunded', '', '', '€61.00']);
  });
  it('keeps a typed reason intact in the CSV and escapes it in the print', () => {
    const reason = 'Torn, "badly"\n<b>twice</b>';
    const result = refundsPanel([refundOf('order-aaaaaaaa', 400, { reason })]);
    expect(reportPanelCsv(result)).toBe('"Order","Time","Reason","Amount"\r\n'
      + '"aaaaaaaa","—","Torn, ""badly""\n<b>twice</b>","€4.00"\r\n"Refunded","","","€4.00"');
    const html = reportPanelHtml(result, htmlInput);
    expect(page(html).querySelectorAll('tbody td')[2].textContent).toBe(reason);
    expect(html).not.toContain('<b>');
  });
  it('the refunds panel says the refunds could not be read when the read failed', () => {
    const unread = reportPanel('refunds', { figures: figures(), orders: [], ctx, today, refundsState: 'failed' });
    expect(unread).toMatchObject({ rows: [], empty: "Refunds couldn't be read from the store." });
    expect(panel('refunds', figures()).empty).toBeUndefined();
    // Refunds that were counted still show; another card's empty text is never changed.
    const counted = refundsPanel([refundOf('order-aaaaaaaa', 300)], {}, 'failed');
    expect(counted.rows).toEqual([['aaaaaaaa', '—', '—', '€3.00']]);
    expect(counted.empty).toBeUndefined();
    expect(reportPanel('products', { figures: figures(), orders: [], ctx, today, refundsState: 'failed' }).empty).toBeUndefined();
  });

  const at = new Date(2026, 10, 18, 9, 5);
  const orders = Array.from({ length: 61 }, (_, i) => ({
    id: `order-${String(i).padStart(8, '0')}`, createdAt: at.toISOString(), totalMinor: 100 * (i + 1),
    payments: i === 0 ? [{ method: 'cash' }, { method: 'external' }, { method: 'cash' }] : i === 1 ? [] : [{ method: 'cash' }],
  }) as unknown as PosOrder);
  const ids = orders.map((order) => order.id);

  it('names each order’s cashier only on screen, using Unknown for an unresolved or absent reference', () => {
    const result = reportPanel('orders', {
      figures: figures(), ctx, today, cashierName: (id) => id === 'ann@x.test' ? 'Ann' : undefined,
      orders: [{ ...orders[0], cashierRef: 'ann@x.test' }, { ...orders[1], cashierRef: 'missing' }, orders[2]],
    });
    expect(result.rowCashiers).toEqual(['Ann', 'Unknown', 'Unknown']);
    expect(JSON.stringify(result.table)).not.toMatch(/cashier|Ann|Unknown/i);
    expect(reportPanelCsv(result)).not.toMatch(/cashier|Ann|Unknown/i);
  });

  it('lists the 60 most recent orders on screen and exports and prints all 61 in order', () => {
    const result = panel('orders', figures(), orders);
    const time = at.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    expect(result.columns.map((column) => column.label)).toEqual(['Order', 'Time', 'Payment', 'Total']);
    expect(result.rows).toHaveLength(60);
    expect(result.rowIds).toEqual(ids);
    expect(result.table.rows.map((tableRow) => tableRow.key)).toEqual(ids);
    expect(result.table.keys).toEqual(['order', 'time', 'paid_by', 'total']);
    expect(includedRows(result)).toBe(result.rows);
    expect(includedRows({ ...result, leftOut: new Set() })).toBe(result.rows);
    expect(result.more).toBe(1);
    expect(result.status).toBe('2 orders · €12.00');
    expect(result.leftOutCount ?? 0).toBe(0);
    const csv = reportPanelCsv(result).split('\r\n');
    expect(csv[0]).toBe('"Order","Time","Payment","Total"');
    expect(csv.slice(1, -1).map((line) => line.split(',')[0])).toEqual(ids.map((id) => `"${id.slice(-8)}"`));
    expect(csv.at(-1)).toBe('"Counted","","","€12.00"');
    const doc = page(reportPanelHtml(result, htmlInput));
    expect(doc.querySelector('p[role="alert"]')).toBeNull();
    expect(Array.from(doc.querySelectorAll('tbody tr'), (tr) => tr.querySelector('td')?.textContent)).toEqual(ids.map((id) => id.slice(-8)));
    expect(result.rows[0]).toEqual(['00000000', time, 'Cash + Card terminal', '€1.00']);
    expect(result.rows[1][2]).toBe('—');
    expect(result.rows[59][0]).toBe('00000059');

    const leftOut = new Set(['order-00000001', 'order-00000060', 'elsewhere']);
    const input = { figures: figures(), orders, ctx, today, leftOut };
    const partial = reportPanel('orders', input);
    expect(partial.status).toBe('2 orders · €12.00');
    expect(partial.more).toBe(1);
    expect(partial.leftOutCount).toBe(2);
    expect(partial.rows).toEqual(result.rows);
    const partialCsv = reportPanelCsv(partial);
    expect(partialCsv.split('\r\n')).toHaveLength(61);
    expect(partialCsv).not.toContain('00000001');
    const html = page(reportPanelHtml(partial, htmlInput));
    expect(html.querySelectorAll('tbody tr')).toHaveLength(59);
    const renderedIds = Array.from(html.querySelectorAll('tbody tr'), (row) => row.querySelector('td')?.textContent);
    expect(renderedIds).not.toContain('00000001');
    expect(renderedIds).toContain('00000000');
    expect(renderedIds).toContain('00000002');
    expect(Array.from(html.querySelectorAll('tfoot td'), (td) => td.textContent)).toEqual(['Counted', '', '', '€12.00']);

    const none = reportPanel('orders', { ...input, leftOut: new Set(ids) });
    expect(reportPanelCsv(none)).toBe('"Order","Time","Payment","Total"\r\n"Counted","","","€12.00"');
    expect(page(reportPanelHtml(none, htmlInput)).querySelectorAll('tbody tr')).toHaveLength(0);
    const products = reportPanel('products', input);
    expect(products).not.toHaveProperty('rowIds');
    expect(products).not.toHaveProperty('leftOut');
    expect(products).not.toHaveProperty('leftOutCount');
    expect(products.status).not.toContain('left out');
  });

  it.each([
    ['en-GB', ['Wed 18 Nov 2026 09:05', 'Tue 17 Nov 2026 23:50']],
    ['de-DE', ['Mi., 18. Nov. 2026 09:05', 'Di., 17. Nov. 2026 23:50']],
  ])('a period of several days gives each order its date in %s on screen, in the CSV and in print', (locale, cells) => {
    const late = { ...orders[1], createdAt: new Date(2026, 10, 17, 23, 50).toISOString() };
    const week = reportPanel('orders', { figures: figures({ range: { from: '2026-11-16', to: today } }), orders: [orders[0], late],
      ctx: { ...ctx, locale }, today });
    // The comma after an English weekday depends on the runtime's own language data.
    const plain = (value?: string | null) => locale === 'en-GB' ? value?.replace(',', '') : value;
    expect(week.rows.map((cellsOf) => plain(cellsOf[1]))).toEqual(cells);
    const csv = reportPanelCsv(week);
    const doc = page(reportPanelHtml(week, { ...htmlInput, covers: 'This week · All registers' }));
    expect(Array.from(doc.querySelectorAll('tbody tr'), (tr) => plain(tr.querySelectorAll('td')[1]?.textContent))).toEqual(cells);
    for (const { 1: cell } of week.rows) expect(csv).toContain(`"${cell}"`);
    for (const output of [JSON.stringify(week.rows), csv, doc.body.textContent]) expect(output).not.toMatch(/Today|Yesterday/);
  });

  it.each([
    ['one day', '2027-01-02', '2027-01-02', '00:29'],
    ['several days', '2027-01-01', '2027-01-03', 'Sat 2 Jan 2027 00:29'],
  ])('a sale sent again after a clock fix shows when it was sent again, over %s, on screen, in the CSV and in print', (_, from, to, cell) => {
    const resent = { ...orders[0], createdAt: new Date(2027, 0, 3, 6).toISOString(), sendAt: new Date(2027, 0, 2, 0, 29).toISOString() };
    const result = panel('orders', figures({ range: { from, to } }), [resent]);
    // The comma after an English weekday depends on the runtime's own language data.
    const plain = (value?: string | null) => value?.replace(',', '');
    expect(plain(result.rows[0][1])).toBe(cell);
    expect(reportPanelCsv(result)).toContain(`"${result.rows[0][1]}"`);
    expect(plain(page(reportPanelHtml(result, htmlInput)).querySelectorAll('tbody td')[1]?.textContent)).toBe(cell);
  });

  it.each([60, 1])('omits order at index %i from CSV and print while keeping 60 rows on screen', (index) => {
    const result = reportPanel('orders', { figures: figures(), orders, ctx, today, leftOut: new Set([ids[index]]) });
    expect(result.leftOutCount).toBe(1);
    expect(result.rows).toEqual(panel('orders', figures(), orders).rows);
    const expected = ids.filter((id) => id !== ids[index]).map((id) => id.slice(-8));
    const csv = reportPanelCsv(result).split('\r\n');
    expect(csv.slice(1, -1).map((line) => line.split(',')[0])).toEqual(expected.map((ref) => `"${ref}"`));
    expect(csv.at(-1)).toBe('"Counted","","","€12.00"');
    const doc = page(reportPanelHtml(result, htmlInput));
    expect(Array.from(doc.querySelectorAll('tbody tr'), (tr) => tr.querySelector('td')?.textContent)).toEqual(expected);
  });

  it('gives the report table decimal major units for money and \'\' for an unknown cell, never minor units', () => {
    const payments = panel('payments', figures({ payments: { takenMinor: 1234, rows: [{ method: 'cash', label: 'Cash', amountMinor: 1234, orders: 1 }] },
      totals: { ...figures().totals, grossMinor: 1234 } }));
    expect(payments.table).toMatchObject({ keys: ['method', 'orders', 'amount', 'share'], types: ['text', 'number', 'money', 'number'],
      align: ['left', 'right', 'right', 'right'], total: ['Total', '2', '€12.34', '100.0%'], totalRaw: ['Total', 2, 12.34, 100] });
    expect(payments.table.rows[0]).toEqual({ key: 0, cells: ['Cash', '1', '€12.34', '100.0%'], raw: ['Cash', 1, 12.34, 100] });
    const cashiers = panel('cashiers', figures({ cashiers: [{ key: '', amountMinor: 0, orders: 0, share: 0 }] }));
    expect(cashiers.table.rows[0].raw).toEqual(['Unknown', 0, '', 0]);
    expect(cashiers.table.total).toEqual(['Total', '2', '€6.00', '€12.00']);
    const channel = [{ key: 'store', amountMinor: 1500, orders: 3, share: 0.75 }, { key: 'online', amountMinor: 500, orders: 1, share: 0.25 }];
    const sold = panel('where-sold', figures({ whereSold: { channel } }));
    expect(sold.table).toMatchObject({ total: ['Total', '4', '€20.00', '100.0%'], totalRaw: ['Total', 4, 20, 100] });
    expect(sold.table.rows[0].raw).toEqual(['In store', 3, 15, 75]);
    const none = figures({ whereSold: { channel } });
    none.totals = { ...none.totals, grossMinor: 0 };
    expect(panel('where-sold', none).table.total[3]).toBe('100.0%');
    expect(panel('refunds', figures()).table).toMatchObject({ total: ['', '', '', ''], totalRaw: ['', '', '', ''] });
  });

  it('adds a Rounding row to the taxes table but not to the panel, so each column adds up to its total', () => {
    const rounded = figures({ taxes: [{ key: 'a', ratePpm: 230000, label: 'VAT 23%', taxMinor: 230, netMinor: 1000 }] });
    rounded.totals = { ...rounded.totals, netMinor: 1000, taxMinor: 230, grossMinor: 1231, roundingMinor: 1 };
    const taxes = panel('taxes', rounded);
    expect(taxes.rows).toEqual([['VAT 23%', '€10.00', '€2.30', '€12.30']]);
    expect(taxes.table.rows.map((row) => row.cells)).toEqual([...taxes.rows, ['Rounding', '', '', '€0.01']]);
    expect(taxes.table.rows[1].raw).toEqual(['Rounding', '', '', 0.01]);
    expect(taxes.table.total).toEqual(['Total', '€10.00', '€2.30', '€12.31']);
    expect(reportPanelCsv(taxes).split('\r\n')).toEqual([
      '"Rate","Net","Tax","Gross"', '"VAT 23%","€10.00","€2.30","€12.30"',
      '"Rounding","","","€0.01"', '"Total","€10.00","€2.30","€12.31"',
    ]);
    expect(panel('taxes', { ...rounded, totals: { ...rounded.totals, roundingMinor: 0 } }).table.rows).toHaveLength(1);
  });

  it('totals Top products as All products, with cost cells only when the panel has cost columns', () => {
    const costed: Margin = { costedNetMinor: 800, costMinor: 500, profitMinor: 300, marginPct: 0.375, missingLines: 0, missingQuantity: 0 };
    const withCosts = panel('products', figures({ products: [row('shirt', 'Shirt', 2, 800, costed), row('hat', 'Hat', 3, 400)] }, costed));
    expect(withCosts.table.total).toEqual(['All products', '5', '€12.00', '€5.00', '€3.00', '37.5%']);
    expect(withCosts.table.totalRaw).toEqual(['All products', 5, 12, 5, 3, 37.5]);
    expect(withCosts.table.keys).toEqual(['product', 'qty', 'amount', 'cost', 'profit', 'margin']);
    expect(withCosts.table.rows[1].raw).toEqual(['Hat', 3, 4, '', '', '']);
    expect(panel('products', figures({ products: [row('hat', 'Hat', 1, 400)] })).table.total).toEqual(['All products', '1', '€4.00']);
  });
});

describe('the store\'s number format', () => {
  const big = figures({
    payments: { takenMinor: 800, rows: [
      { method: 'cash', label: 'Cash', amountMinor: 800, orders: 1234 }, { method: 'unpaid', label: '', amountMinor: 400, orders: 1 },
    ] },
    whereSold: { channel: [{ key: 'store', amountMinor: 900, orders: 1234, share: 0.75 }, { key: 'online', amountMinor: 300, orders: 1, share: 0.25 }] },
    products: [row('tea', 'Tea', 1234, 1200, { ...noCost, costedNetMinor: 1200, costMinor: 300, profitMinor: 900, marginPct: 0.75 })],
  });
  big.totals = { ...big.totals, orderCount: 1235, items: 5678,
    margin: { ...noCost, costedNetMinor: 1200, costMinor: 300, profitMinor: 900, marginPct: 0.75, missingQuantity: 1234 } };
  const localised = (card: Parameters<typeof reportPanel>[0], locale: string, category?: { id: string; name: string }) =>
    reportPanel(card, { figures: big, orders: [], ctx: { ...ctx, locale }, today, category });

  it.each([
    { locale: 'de-DE', count: '1.234', total: '1.235', items: '5.678', pct: (value: string) => `${value.replace('.', ',')}\u00a0%` },
    { locale: 'en-GB', count: '1,234', total: '1,235', items: '5,678', pct: (value: string) => `${value}%` },
    // A locale the runtime rejects keeps the plain text.
    { locale: 'not a locale', count: '1234', total: '1235', items: '5678', pct: (value: string) => `${value}%` },
  ])('formats counts and percentages for $locale, and keeps counts plain in the CSV and the raw values', ({ locale, count, total, items, pct }) => {
    const payments = localised('payments', locale);
    expect(payments.rows).toEqual([['Cash', count, '€8.00', pct('66.7')], ['Unpaid', '1', '€4.00', pct('33.3')]]);
    expect(payments.table.total).toEqual(['Total', total, '€12.00', pct('100.0')]);
    expect(payments.table.rows[0].raw).toEqual(['Cash', 1234, 8, (800 / 1200) * 100]);
    expect(payments.table.totalRaw).toEqual(['Total', 1235, 12, 100]);
    expect(payments.status).toBe(`${total} orders · €12.00`);
    expect(reportPanelCsv(payments).split('\r\n')).toEqual(['"Method","Orders","Amount","Share"', `"Cash","1234","€8.00","${pct('66.7')}"`,
      `"Unpaid","1","€4.00","${pct('33.3')}"`, `"Total","1235","€12.00","${pct('100.0')}"`]);

    const channels = localised('where-sold', locale);
    expect(channels.rows).toEqual([['In store', count, '€9.00', pct('75.0')], ['Online', '1', '€3.00', pct('25.0')]]);
    expect(channels.table.total).toEqual(['Total', total, '€12.00', pct('100.0')]);
    expect(channels.status).toBe(`${total} orders · €12.00`);

    const products = localised('products', locale);
    expect(products.rows).toEqual([['Tea', count, '€12.00', '€3.00', '€9.00', pct('75.0')]]);
    expect(products.status).toBe(`${total} orders · €12.00 · cost missing on ${count} of ${items} items`);
    expect(reportPanelCsv(products)).toContain(`"Tea","1234","€12.00","€3.00","€9.00","${pct('75.0')}"`);
    expect(localised('products', locale, { id: 'c', name: 'Tea' }).status).toMatch(/^1 product · /);
  });

  it('shows a zero share for each method and no total share when the gross is 0', () => {
    const zero = figures({ payments: { takenMinor: 0, rows: [{ method: 'cash', label: 'Cash', amountMinor: 0, orders: 1 }] } });
    zero.totals = { ...zero.totals, grossMinor: 0, orderCount: 1 };
    const result = panel('payments', zero);
    expect(result.rows).toEqual([['Cash', '1', '€0.00', '0.0%']]);
    expect(result.table.total).toEqual(['Total', '1', '€0.00', '']);
    expect(result.table.totalRaw).toEqual(['Total', 1, 0, '']);
    expect(result.status).toBe('1 order · €0.00');
  });
});

describe('reportPanelCsv and reportPanelHtml', () => {
  const products = panel('products', figures({ products: [row('x', '<b>x</b>', 1, 400), row('hat', 'Hat', 2, 800)] }));
  it('starts the CSV with the column labels', () => {
    const lines = reportPanelCsv(products).split('\r\n');
    // csvFromCells quotes every cell.
    expect(lines[0]).toBe('"Product","Qty","Amount"');
    expect(lines).toContain('"<b>x</b>","1","€4.00"');
  });
  it('only prints the escaped category as the subtitle when filtered', () => {
    expect(page(reportPanelHtml(products, htmlInput)).querySelector('h2')).toBeNull();
    const html = reportPanelHtml({ ...products, filter: '<Food & Drink>' }, htmlInput);
    expect(page(html).querySelector('h2')?.textContent).toBe('Category: <Food & Drink>');
    expect(html).toContain('Category: &lt;Food &amp; Drink&gt;');
    expect(html).not.toContain('<Food');
  });
  it('prints the title, what it covers and one table row per report row, escaped', () => {
    const html = reportPanelHtml(products, htmlInput);
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(page(html).querySelector('h1')?.textContent).toBe('Top products');
    expect(html).toContain('Test shop · Today · All registers');
    expect(page(html).querySelectorAll('tbody tr')).toHaveLength(2);
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt;');
    expect(html).not.toContain('<b>x</b>');
    expect(html).toContain(formatClosureDate(htmlInput.ctx.printedAt, htmlInput.ctx).datetime);
  });
  it('prints a payments panel as v2\'s report table, with its totals row', () => {
    const payments = panel('payments', figures({ payments: { takenMinor: 800, rows: [
      { method: 'cash', label: 'Cash', amountMinor: 800, orders: 1 }, { method: 'unpaid', label: '', amountMinor: 400, orders: 1 },
    ] } }));
    const doc = page(reportPanelHtml(payments, htmlInput));
    const texts = (cells: ArrayLike<Element>) => Array.from(cells, (cell) => cell.textContent);
    expect(texts(doc.querySelectorAll('table thead th'))).toEqual(['Method', 'Orders', 'Amount', 'Share']);
    expect(Array.from(doc.querySelectorAll('tbody tr'), (tr) => texts(tr.querySelectorAll('td')))).toEqual(payments.rows);
    expect(texts(doc.querySelectorAll('tfoot td'))).toEqual(['Total', '2', '€12.00', '100.0%']);
  });

  it('an unread Refunds panel prints and exports the couldn\'t-be-read note, not an empty table', () => {
    const unread = reportPanel('refunds', { figures: figures(), orders: [], ctx, today, refundsState: 'failed' });
    const html = reportPanelHtml(unread, htmlInput);
    expect(page(html).querySelector('p[role="alert"]')?.textContent).toBe("Refunds couldn't be read from the store.");
    expect(html).toContain('<p role="alert"><strong>Refunds couldn\'t be read from the store.</strong></p>');
    expect(Array.from(page(html).querySelectorAll('thead th')).map((th) => th.textContent)).toEqual(['Order', 'Time', 'Reason', 'Amount']);
    expect(page(html).querySelectorAll('tbody tr')).toHaveLength(0);
    expect(reportPanelCsv(unread).split('\r\n')).toEqual(['"Order","Time","Reason","Amount"', '"Refunds couldn\'t be read from the store."']);
  });
  it('a Refunds panel still being read prints and exports the reading note, not an empty table', () => {
    const reading = reportPanel('refunds', { figures: figures(), orders: [], ctx, today, refundsState: 'reading' });
    const html = reportPanelHtml(reading, htmlInput);
    expect(page(html).querySelector('p[role="alert"]')?.textContent).toBe('Refunds are still being read from the store.');
    expect(page(html).querySelectorAll('tbody tr')).toHaveLength(0);
    expect(reportPanelCsv(reading).split('\r\n')).toEqual(['"Order","Time","Reason","Amount"', '"Refunds are still being read from the store."']);
  });
  it('an empty Refunds panel without a note exports only the header', () => {
    const none = panel('refunds', figures());
    expect(none.empty).toBeUndefined();
    const html = reportPanelHtml(none, htmlInput);
    expect(page(html).querySelectorAll('tbody tr')).toHaveLength(0);
    expect(page(html).querySelector('p[role="alert"]')).toBeNull();
    expect(reportPanelCsv(none)).toBe('"Order","Time","Reason","Amount"');
    // A note never replaces rows that are there.
    const listed = { ...products, empty: 'None read' };
    expect(reportPanelHtml(listed, htmlInput)).toBe(reportPanelHtml(products, htmlInput));
    expect(reportPanelCsv(listed)).toBe(reportPanelCsv(products));
  });
});

describe('the Refunds panel with orders left out', () => {
  const rows = [refundOf('order-aaaaaaaa', 400)];
  it('m: the CSV and print warn of an incomplete read in place of any unreadable count', () => {
    const note = 'Not every changed order could be read from the store, so refunds may be missing here.';
    for (const refunds of [rows, []]) {
      const result = reportPanel('refunds', { figures: figures(), orders: [], refunds, ctx, today, refundsIncomplete: true, refundsUnreadable: 1 });
      expect(reportPanelCsv(result).split('\r\n').at(-1)).toBe(`"${note}"`);
      const html = page(reportPanelHtml(result, htmlInput));
      expect(html.querySelector('p[role="alert"]')?.textContent).toBe(note);
      expect(html.body.textContent).not.toContain('None in this period');
    }
  });

  it.each([
    [1, "1 order couldn't be read from the store, so refunds may be missing here."],
    [3, "3 orders couldn't be read from the store, so refunds may be missing here."],
  ])('%i: the CSV ends with the sentence and the print gives it as the reason, with rows and without', (count, sentence) => {
    for (const refunds of [rows, []]) {
      const result = refundsPanel(refunds, {}, undefined, count);
      expect(result.note).toBe(sentence);
      expect(reportPanelCsv(result)).toBe(`${reportPanelCsv(refundsPanel(refunds)).trimEnd()}\r\n"${sentence}"`);
      const html = page(reportPanelHtml(result, htmlInput));
      expect(html.querySelector('p[role="alert"]')?.textContent).toBe(sentence);
      expect(html.body.textContent).not.toContain('None in this period');
    }
  });

  it('0 changes nothing', () => {
    for (const refunds of [rows, []]) {
      const result = refundsPanel(refunds, {}, undefined, 0);
      expect(result).toEqual(refundsPanel(refunds));
      expect(reportPanelHtml(result, htmlInput)).toBe(reportPanelHtml(refundsPanel(refunds), htmlInput));
    }
  });
});
