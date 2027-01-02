import { orderReference, type SalesCardId } from '@tallyui/components';
import { buildReportDocument, csvFromCells, DEFAULT_REPORT_TEMPLATE, minorToDecimal, renderLogiclessTemplate, type ClosureContext, type GroupRow,
  type Margin, type PosOrder, type ReportTable, type SalesFigures } from '@tallyui/pos';
import { paymentMethodLabel, saleTime, type PeriodRefund } from './reports';

// Brands stays hidden because Medusa has no product brand to group by.
export const UNADOPTED_CARDS = ['brands'] as const satisfies readonly SalesCardId[];
export type PanelCardId = Exclude<SalesCardId, (typeof UNADOPTED_CARDS)[number]>;

export function isPanelCard(card: SalesCardId): card is PanelCardId {
  return !UNADOPTED_CARDS.some((id) => id === card);
}

export type ReportColumn = { label: string; align: 'left' | 'right' };
export type ReportPanel = {
  card: PanelCardId;
  title: string;
  columns: ReportColumn[];
  rows: string[][];
  rowIds?: string[];
  rowCashiers?: string[];
  leftOut?: ReadonlySet<string>;
  leftOutCount?: number;
  more: number;
  status: string;
  filename: string;
  filter?: string;
  /** What the sheet says when the panel has no rows; the sheet's own "None in this period" when absent. */
  empty?: string;
  /** Said with the rows or without them: what the report lacks. */
  note?: string;
  /** The panel as TallyUI's report table, with v2's totals row: what Print report prints. */
  table: ReportTable;
  range: { from: string; to: string };
};

// Only the rows painted on the Orders and Refunds sheets are cut, to the 60 most recent.
const ORDERS_LISTED = 60;
// A figure the till does not know reads as a dash, never 0 (as TallyUI's cards show it).
const UNKNOWN = '—';
// What an empty Refunds panel says while the store's refunds are unread, so it never reads as "none in this period".
export const REFUNDS_PANEL_FAILED = "Refunds couldn't be read from the store.";
export const REFUNDS_PANEL_READING = 'Refunds are still being read from the store.';
export const INCOMPLETE_ORDERS = 'Not every changed order could be read from the store';
/** How every note on left-out orders starts: under the cards, in the sheet and in print. */
export const unreadableOrders = (count: number) => `${count} ${count === 1 ? 'order' : 'orders'} couldn't be read from the store`;

const left = (label: string): ReportColumn => ({ label, align: 'left' });
const right = (label: string): ReportColumn => ({ label, align: 'right' });

// A cell is its text, or its text and the wire value TallyUI's report table carries for it; an unknown (dash) cell's is ''.
type Cell = string | readonly [string, number];
const text = (cell: Cell) => typeof cell === 'string' ? cell : cell[0];
const raw = (cell: Cell) => typeof cell === 'string' ? (cell === UNKNOWN ? '' : cell) : cell[1];
const tableRow = (cells: Cell[], key: string | number) => ({ key, cells: cells.map(text), raw: cells.map(raw) });
const sum = <T>(rows: readonly T[], of: (row: T) => number) => rows.reduce((total, row) => total + of(row), 0);
// Column keys are TallyUI's: the label in snake_case, but for these two. Left columns are text, right ones money or a number.
const KEYS: Record<string, string> = { Payment: 'paid_by', 'Margin %': 'margin' };
const MONEY_KEYS = new Set(['total', 'amount', 'avg_order', 'cost', 'profit', 'net', 'tax', 'gross']);
const PERCENT_KEYS = new Set(['share', 'margin']);

// The locale's own way to write a number, or the plain text when the runtime rejects the locale.
function numberText(value: number, locale: string, options: Intl.NumberFormatOptions, plain: string): string {
  try { return new Intl.NumberFormat(locale, options).format(value); } catch { return plain; }
}

export function reportPanel(card: PanelCardId, input: {
  figures: SalesFigures; orders: readonly PosOrder[]; refunds?: readonly PeriodRefund[];
  cashierName?: (id: string) => string | undefined;
  category?: { id: string; name: string };
  leftOut?: ReadonlySet<string>;
  ctx: Pick<ClosureContext, 'formatMoney' | 'exponent' | 'locale'>; today: string;
  /** The store's refunds failed or are still being read, so an empty Refunds panel must not claim there were none. */
  refundsState?: 'failed' | 'reading';
  /** The orders left out of the store's refunds because they can't be read: the Refunds panel says so. */
  refundsUnreadable?: number;
  refundsIncomplete?: boolean;
}): ReportPanel {
  const { figures, orders, ctx } = input;
  const { totals, range } = figures;
  const money = (minor: number) => ctx.formatMoney(minorToDecimal(minor, ctx.exponent));
  // The wire value of money is decimal major units, never minor: the one float step TallyUI's ReportTable asks for.
  const m = (minor: number): Cell => [money(minor), minor / 10 ** ctx.exponent];
  const countText = (count: number) => numberText(count, ctx.locale, { maximumFractionDigits: 20 }, String(count));
  const n = (count: number): Cell => [countText(count), count];
  const pct = (fraction: number): Cell => [numberText(fraction, ctx.locale,
    { style: 'percent', minimumFractionDigits: 1, maximumFractionDigits: 1 }, `${(fraction * 100).toFixed(1)}%`), fraction * 100];
  // Medusa keeps no cost of goods by default: without a costed line the cost columns would only ever read a dash.
  const costed = totals.margin.costedNetMinor > 0;
  const costColumns = costed ? [right('Cost'), right('Profit'), right('Margin %')] : [];
  const costCells = (margin: Margin): Cell[] => !costed ? [] : margin.costedNetMinor === 0 ? [UNKNOWN, UNKNOWN, UNKNOWN] : [
    m(margin.costMinor), m(margin.profitMinor), margin.marginPct === null ? UNKNOWN : pct(margin.marginPct),
  ];
  const group = (row: GroupRow, name: string): Cell[] => [name, n(row.quantity), m(row.netMinor), ...costCells(row.margin)];
  const groupTotal = (label: string, rows: readonly GroupRow[]): Cell[] =>
    [label, n(sum(rows, (row) => row.quantity)), m(sum(rows, (row) => row.netMinor)), ...costCells(totals.margin)];
  const category = card === 'products' ? input.category : undefined;
  const amount = category ? figures.products.reduce((sum, row) => sum + row.netMinor, 0) : totals.grossMinor;
  const orderStatus = (count: number, minor: number) => `${countText(count)} ${count === 1 ? 'order' : 'orders'} · ${money(minor)}`;
  // v2 (panel.tsx productStatus) counts the listed products, not orders, while a category filters them.
  const productCount = figures.products.length;
  let status = category ? `${countText(productCount)} ${productCount === 1 ? 'product' : 'products'} · ${money(amount)}` : orderStatus(totals.orderCount, amount);
  const costStatus = () => {
    if (costed && totals.margin.missingQuantity > 0) status += ` · cost missing on ${countText(totals.margin.missingQuantity)} of ${countText(totals.items)} items`;
  };
  // The file and the printed page are read on later days too, so the cell holds the date, never Today or Yesterday.
  const time = (at: Date) => {
    const day = at.toLocaleDateString(ctx.locale, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
    return `${range.from !== range.to ? `${day} ` : ''}${at.toLocaleTimeString(ctx.locale, { hour: '2-digit', minute: '2-digit' })}`;
  };
  const panel = (title: string, slug: string, columns: ReportColumn[], rows: Cell[][], total: Cell[] = columns.map(() => ''), more = 0,
    rowIds?: string[]): ReportPanel => {
    const keys = columns.map(({ label }) => KEYS[label] ?? label.toLowerCase().replace(/ /g, '_'));
    const table: ReportTable = { head: columns.map((column) => column.label), keys, align: columns.map((column) => column.align),
      types: columns.map((column, i) => column.align === 'left' ? 'text' : MONEY_KEYS.has(keys[i]) ? 'money' : 'number'),
      rows: rows.map((cells, i) => tableRow(cells, rowIds?.[i] ?? i)), total: total.map(text), totalRaw: total.map(raw) };
    return { card, title, columns, rows: rows.slice(0, rows.length - more).map((cells) => cells.map(text)), more, status,
      filename: `${slug}-${range.from}-${range.to}.csv`, range, table };
  };

  switch (card) {
    case 'orders': {
      const more = Math.max(0, orders.length - ORDERS_LISTED);
      const rowIds = orders.map((order) => order.id);
      const rowCashiers = orders.map(({ cashierRef }) => (cashierRef && input.cashierName?.(cashierRef)) || 'Unknown');
      const count = rowIds.filter((id) => input.leftOut?.has(id)).length;
      const rows = orders.map((order): Cell[] => {
        const methods = [...new Set(order.payments.map((p) => paymentMethodLabel(p.method)))];
        return [orderReference(order), time(new Date(saleTime(order))),
          methods.length ? methods.join(' + ') : UNKNOWN, m(order.totalMinor)];
      });
      return { ...panel('Orders', 'orders', [left('Order'), left('Time'), left('Payment'), right('Total')], rows,
        ['Counted', '', '', m(totals.grossMinor)], more, rowIds), rowIds, rowCashiers, leftOut: input.leftOut, leftOutCount: count };
    }
    case 'payments': {
      const share = (row: { amountMinor: number }) => totals.grossMinor === 0 ? 0 : row.amountMinor / totals.grossMinor;
      return panel('Sales by payment method', 'payment-methods', [left('Method'), right('Orders'), right('Amount'), right('Share')],
        figures.payments.rows.map((row) => [
          row.label || (row.method === 'unpaid' ? 'Unpaid' : row.method === 'unknown' ? 'Unknown' : paymentMethodLabel(row.method)),
          n(row.orders), m(row.amountMinor), pct(share(row)),
        ]), ['Total', n(totals.orderCount), m(totals.grossMinor), totals.grossMinor === 0 ? '' : pct(sum(figures.payments.rows, share))]);
    }
    case 'products': {
      if (category) status += ' net';
      costStatus();
      const slug = category?.name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'category';
      const products = panel('Top products', category ? `top-products-${slug}` : 'top-products', [left('Product'), right('Qty'), right('Amount'), ...costColumns],
        figures.products.map((row) => group(row, row.name)), groupTotal('All products', figures.products));
      return category ? { ...products, filter: category.name } : products;
    }
    case 'categories':
      costStatus();
      return panel('Sales by category', 'categories', [left('Category'), right('Qty'), right('Amount'), ...costColumns],
        figures.categories.map((row) => group(row, row.key === '' ? 'Uncategorised' : row.name)), groupTotal('Total', figures.categories));
    case 'where-sold': {
      const channels = figures.whereSold.channel;
      const orderCount = sum(channels, (row) => row.orders);
      const grossMinor = sum(channels, (row) => row.amountMinor);
      status = orderStatus(orderCount, grossMinor);
      return panel('Channels', 'channels', [left('Channel'), right('Orders'), right('Amount'), right('Share')],
        channels.map((row) => [row.key === 'store' ? 'In store' : 'Online', n(row.orders),
          m(row.amountMinor), pct(row.share)]), ['Total', n(orderCount), m(grossMinor),
          grossMinor === 0 ? '' : pct(sum(channels, (row) => row.share))]);
    }
    case 'cashiers':
      return panel('Sales by cashier', 'cashiers', [left('Cashier'), right('Orders'), right('Avg order'), right('Amount')],
        figures.cashiers.map((row) => [(row.key && input.cashierName?.(row.key)) || 'Unknown', n(row.orders),
          row.orders === 0 ? UNKNOWN : m(Math.round(row.amountMinor / row.orders)), m(row.amountMinor)]),
        ['Total', n(totals.orderCount), m(totals.averageMinor), m(totals.grossMinor)]);
    case 'taxes': {
      const taxes = panel('Taxes collected', 'taxes', [left('Rate'), right('Net'), right('Tax'), right('Gross')],
        figures.taxes.map((row) => [row.label || 'Tax', row.netMinor === null ? UNKNOWN : m(row.netMinor),
          m(row.taxMinor), row.netMinor === null ? UNKNOWN : m(row.netMinor + row.taxMinor)]),
        ['Total', m(totals.netMinor), m(totals.taxMinor), m(totals.grossMinor)]);
      // As TallyUI's own Taxes panel: the printed table's Rounding row makes each column add up to its total.
      if (totals.roundingMinor !== 0) taxes.table.rows.push(tableRow(['Rounding', '', '', m(totals.roundingMinor)], taxes.rows.length));
      return taxes;
    }
    case 'refunds': {
      const rows = (input.refunds ?? []).map(({ order, at, reason, amountMinor }): Cell[] =>
        [orderReference(order), at ? time(new Date(at)) : UNKNOWN, reason ?? UNKNOWN, m(amountMinor)]);
      const refunds = panel('Refunds', 'refunds', [left('Order'), left('Time'), left('Reason'), right('Amount')], rows,
        rows.length > 0 ? ['Refunded', '', '', m(figures.refunds.amountMinor)] : undefined, Math.max(0, rows.length - ORDERS_LISTED));
      const skipped = input.refundsIncomplete ? INCOMPLETE_ORDERS : input.refundsUnreadable && unreadableOrders(input.refundsUnreadable);
      if (skipped) refunds.note = `${skipped}, so refunds may be missing here.`;
      if (refunds.rows.length > 0 || !input.refundsState) return refunds;
      return { ...refunds, empty: input.refundsState === 'failed' ? REFUNDS_PANEL_FAILED : REFUNDS_PANEL_READING };
    }
  }
}

export function includedRows<T>({ rows, rowIds, leftOut }: Pick<ReportPanel, 'rowIds' | 'leftOut'> & { rows: T[] }): T[] {
  return rowIds && leftOut?.size ? rows.filter((_, index) => !leftOut.has(rowIds[index])) : rows;
}

export function reportPanelCsv(panel: ReportPanel): string {
  const { table } = panel;
  // An empty panel with a note carries the note, so the file never reads as "none in this period".
  if (table.rows.length === 0 && panel.empty) return csvFromCells([table.head, [panel.empty]]);
  const rows = includedRows({ ...panel, rows: table.rows });
  // Counts go out as plain digits: a spreadsheet can read a thousands separator as a decimal point.
  const plain = (texts: string[], raws: readonly unknown[] = []) => texts.map((cell, i) =>
    table.types[i] === 'number' && !PERCENT_KEYS.has(table.keys[i]) && typeof raws[i] === 'number' ? String(raws[i]) : cell);
  const cells = [table.head, ...rows.map((row) => plain(row.cells, row.raw))];
  if (table.total.some((cell) => cell !== '')) cells.push(plain(table.total, table.totalRaw));
  if (panel.note) cells.push([panel.note]);
  return csvFromCells(cells);
}

function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// v2 prints a report as its report document through the default report template (TallyUI's ports of both).
export function reportPanelHtml(panel: ReportPanel, input: { ctx: ClosureContext; covers: string }): string {
  const { ctx, covers } = input;
  const doc = buildReportDocument({ ...panel.table, rows: includedRows({ ...panel, rows: panel.table.rows }) }, { key: panel.card,
    title: panel.title, label: covers, storeId: '', registerId: '', registerName: '', from: panel.range.from, to: panel.range.to,
    generatedAt: ctx.printedAt }, ctx);
  if (panel.filter !== undefined) doc.report.subtitle = `Category: ${panel.filter}`;
  // A panel's note, and what an empty one says, print where v2 prints a partial report's reason.
  if (panel.note || (panel.table.rows.length === 0 && panel.empty)) Object.assign(doc.report, { is_partial: true, partial_reason: panel.note ?? panel.empty });
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(panel.title)}</title></head><body>${
    renderLogiclessTemplate(DEFAULT_REPORT_TEMPLATE, doc)}</body></html>`;
}
