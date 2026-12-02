import { orderReference, type SalesCardId } from '@tallyui/components';
import { csvFromCells, formatClosureDate, minorToDecimal, type ClosureContext, type GroupRow, type PosOrder, type SalesFigures } from '@tallyui/pos';
import { closureDayLabel, localDay, paymentMethodLabel } from './reports';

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
  leftOut?: ReadonlySet<string>;
  leftOutCount?: number;
  more: number;
  status: string;
  filename: string;
  filter?: string;
  /** What the sheet says when the panel has no rows; the sheet's own "None in this period" when absent. */
  empty?: string;
};

// v2's Orders panel lists the 60 most recent orders of the period.
const ORDERS_LISTED = 60;
// A figure the till does not know reads as a dash, never 0 (as TallyUI's cards show it).
const UNKNOWN = '—';
// What an empty Refunds panel says while the store's refunds are unread, so it never reads as "none in this period".
export const REFUNDS_PANEL_FAILED = "Refunds couldn't be read from the store.";
export const REFUNDS_PANEL_READING = 'Refunds are still being read from the store.';

const left = (label: string): ReportColumn => ({ label, align: 'left' });
const right = (label: string): ReportColumn => ({ label, align: 'right' });

export function reportPanel(card: PanelCardId, input: {
  figures: SalesFigures; orders: readonly PosOrder[];
  cashierName?: (id: string) => string | undefined;
  category?: { id: string; name: string };
  leftOut?: ReadonlySet<string>;
  ctx: Pick<ClosureContext, 'formatMoney' | 'exponent' | 'locale'>; today: string;
  /** The store's refunds failed or are still being read, so an empty Refunds panel must not claim there were none. */
  refundsState?: 'failed' | 'reading';
}): ReportPanel {
  const { figures, orders, ctx, today } = input;
  const { totals, range } = figures;
  const money = (minor: number) => ctx.formatMoney(minorToDecimal(minor, ctx.exponent));
  // Medusa keeps no cost of goods by default: without a costed line the cost columns would only ever read a dash.
  const costed = totals.margin.costedNetMinor > 0;
  const costColumns = costed ? [right('Cost'), right('Profit'), right('Margin %')] : [];
  const costCells = (row: GroupRow) => !costed ? [] : row.margin.costedNetMinor === 0 ? [UNKNOWN, UNKNOWN, UNKNOWN] : [
    money(row.margin.costMinor), money(row.margin.profitMinor),
    row.margin.marginPct === null ? UNKNOWN : `${(row.margin.marginPct * 100).toFixed(1)}%`,
  ];
  const group = (row: GroupRow, name: string) => [name, String(row.quantity), money(row.netMinor), ...costCells(row)];
  const category = card === 'products' ? input.category : undefined;
  const amount = category ? figures.products.reduce((sum, row) => sum + row.netMinor, 0) : totals.grossMinor;
  let status = `${totals.orderCount} ${totals.orderCount === 1 ? 'order' : 'orders'} · ${money(amount)}`;
  const costStatus = () => {
    if (costed && totals.margin.missingQuantity > 0) status += ` · cost missing on ${totals.margin.missingQuantity} of ${totals.items} items`;
  };
  const panel = (title: string, slug: string, columns: ReportColumn[], rows: string[][], more = 0): ReportPanel =>
    ({ card, title, columns, rows, more, status, filename: `${slug}-${range.from}-${range.to}.csv` });

  switch (card) {
    case 'orders': {
      const listed = orders.slice(0, ORDERS_LISTED);
      const more = orders.length - listed.length;
      if (more > 0) status += ` · ${more} more`;
      const rowIds = listed.map((order) => order.id);
      const count = rowIds.filter((id) => input.leftOut?.has(id)).length;
      const rows = listed.map((order) => {
        const at = new Date(order.createdAt);
        const time = at.toLocaleTimeString(ctx.locale, { hour: '2-digit', minute: '2-digit' });
        const methods = [...new Set(order.payments.map((p) => paymentMethodLabel(p.method)))];
        return [orderReference(order), range.from !== range.to ? `${closureDayLabel(localDay(at), today, ctx.locale)} ${time}` : time,
          methods.length ? methods.join(' + ') : UNKNOWN, money(order.totalMinor)];
      });
      return { ...panel('Orders', 'orders', [left('Order'), left('Time'), left('Payment'), right('Total')], rows, more),
        rowIds, leftOut: input.leftOut, leftOutCount: count };
    }
    case 'payments':
      return panel('Sales by payment method', 'payment-methods', [left('Method'), right('Orders'), right('Amount')],
        figures.payments.rows.map((row) => [
          row.label || (row.method === 'unpaid' ? 'Unpaid' : row.method === 'unknown' ? 'Unknown' : paymentMethodLabel(row.method)),
          String(row.orders), money(row.amountMinor),
        ]));
    case 'products': {
      if (category) status += ' net';
      costStatus();
      const slug = category?.name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'category';
      const products = panel('Top products', category ? `top-products-${slug}` : 'top-products', [left('Product'), right('Qty'), right('Amount'), ...costColumns],
        figures.products.map((row) => group(row, row.name)));
      return category ? { ...products, filter: category.name } : products;
    }
    case 'categories':
      costStatus();
      return panel('Sales by category', 'categories', [left('Category'), right('Qty'), right('Amount'), ...costColumns],
        figures.categories.map((row) => group(row, row.key === '' ? 'Uncategorised' : row.name)));
    case 'where-sold':
      return panel('Channels', 'channels', [left('Channel'), right('Orders'), right('Amount'), right('Share')],
        figures.whereSold.channel.map((row) => [row.key === 'store' ? 'In store' : 'Online', String(row.orders),
          money(row.amountMinor), `${(row.share * 100).toFixed(1)}%`]));
    case 'cashiers':
      return panel('Sales by cashier', 'cashiers', [left('Cashier'), right('Orders'), right('Avg order'), right('Amount')],
        figures.cashiers.map((row) => [(row.key && input.cashierName?.(row.key)) || 'Unknown', String(row.orders),
          row.orders === 0 ? UNKNOWN : money(Math.round(row.amountMinor / row.orders)), money(row.amountMinor)]));
    case 'taxes':
      return panel('Taxes collected', 'taxes', [left('Rate'), right('Net'), right('Tax'), right('Gross')],
        figures.taxes.map((row) => [row.label || 'Tax', row.netMinor === null ? UNKNOWN : money(row.netMinor),
          money(row.taxMinor), row.netMinor === null ? UNKNOWN : money(row.netMinor + row.taxMinor)]));
    case 'refunds': {
      const refunds = panel('Refunds', 'refunds', [left('Refunds'), right('Orders'), right('Amount')],
        figures.refunds.count > 0 ? [['Refunds', String(figures.refunds.count), money(figures.refunds.amountMinor)]] : []);
      if (refunds.rows.length > 0 || !input.refundsState) return refunds;
      return { ...refunds, empty: input.refundsState === 'failed' ? REFUNDS_PANEL_FAILED : REFUNDS_PANEL_READING };
    }
  }
}

export function includedRows({ rows, rowIds, leftOut }: ReportPanel): string[][] {
  return rowIds && leftOut?.size ? rows.filter((_, index) => !leftOut.has(rowIds[index])) : rows;
}

export function reportPanelCsv(panel: ReportPanel): string {
  // An empty panel with a note carries the note, so the file never reads as "none in this period".
  const rows = panel.rows.length === 0 && panel.empty ? [[panel.empty]] : includedRows(panel);
  return csvFromCells([panel.columns.map((column) => column.label), ...rows]);
}

// Black on white, readable on 80 mm paper and as a centred column on A4 (as the till's other printed reports).
const STYLE = `
@page { margin: 6mm }
body { margin: 0; font: 11pt/1.4 system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif; color: #000; background: #fff }
main { max-width: 80mm; margin: 0 auto }
h1 { font-size: 14pt } h2 { font-size: 12pt }
table { width: 100%; border-collapse: collapse }
th { font-weight: normal; border-bottom: 1px solid #000 }
th, td { text-align: left; vertical-align: top }
.right { text-align: right; font-variant-numeric: tabular-nums }
footer { font-size: 9pt }
`;

function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function reportPanelHtml(panel: ReportPanel, input: {
  ctx: Pick<ClosureContext, 'store' | 'formatMoney' | 'exponent' | 'timezone' | 'locale' | 'printedAt'>;
  covers: string;
}): string {
  const { ctx, covers } = input;
  const { store } = ctx;
  const align = (index: number) => panel.columns[index]?.align === 'right' ? ' class="right"' : '';
  // An empty panel with a note prints the note in place of the empty table body.
  const note = panel.rows.length === 0 ? panel.empty : undefined;
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>${escapeHtml(panel.title)}</title><style>${STYLE}</style></head>
<body><main class="report-panel">
  <header><h1>${escapeHtml(store.name)}</h1>${typeof store.address === 'string' && store.address ? `<p>${escapeHtml(store.address)}</p>` : ''}</header>
  <h2>${escapeHtml(panel.title)}</h2>
  <p class="covers">${escapeHtml(covers)}</p>${panel.filter !== undefined ? `\n  <p class="filter">Category: ${escapeHtml(panel.filter)}</p>` : ''}
  <table class="report">
    <thead><tr>${panel.columns.map((column, i) => `<th scope="col"${align(i)}>${escapeHtml(column.label)}</th>`).join('')}</tr></thead>
    ${note ? '' : `<tbody>${includedRows(panel).map((row) => `<tr>${row.map((cell, i) => `<td${align(i)}>${escapeHtml(cell)}</td>`).join('')}</tr>`).join('')}</tbody>`}
  </table>${note ? `
  <p class="warning">${escapeHtml(note)}</p>` : ''}
  <p class="status">${escapeHtml(panel.status)}${(panel.leftOutCount ?? 0) > 0 ? ` · ${panel.leftOutCount} left out` : ''}</p>
  <footer><p>Printed ${escapeHtml(formatClosureDate(ctx.printedAt, ctx).datetime)}</p></footer>
</main></body></html>`;
}
