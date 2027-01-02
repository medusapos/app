import {
  buildXReportDocument, closureFigures, formatClosureDate, minorToDecimal, type buildClosureDocument, type CashMovement, type Closure, type ClosureContext, type RegisterSession, type SalesFigures,
  handoverSlip, type HandoverSlipData, type HandoverSlipInput,
} from '@tallyui/pos';
import { carriedCardRows, lateCardSection } from './closure-late-cards';
import { nativePrintHtml } from './native-print';
import { isPrintCancelled } from './print-failure';

export type ClosureDocument = ReturnType<typeof buildClosureDocument>;
export type XReportDocument = ReturnType<typeof buildXReportDocument>;
export const PRINT_FAILED = "Couldn't print the Z report. Try again.";
export const X_PRINT_FAILED = "Couldn't print the X-report. Try again.";
export const HANDOVER_PRINT_FAILED = "Couldn't print the hand-over slip. Try again.";
export const PRINT_FRAME_ID = 'closure-print-frame';
// Lets the frame lay out before the dialog.
const PRINT_SETTLE_MS = 50;
// Black on white, readable on 80 mm paper and as a centred column on A4.
// A row's one value breaks when it is too long for the paper; its min-width keeps an amount beside a long label whole.
// In the tax-rate table (9pt, as v2's) and the sales summary the name breaks and an amount never does.
const STYLE = `
@page { margin: 6mm }
body { margin: 0; font: 11pt/1.4 system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif; color: #000; background: #fff }
main { max-width: 80mm; margin: 0 auto }
h1 { font-size: 14pt } h2 { font-size: 12pt } h3 { font-size: 11pt; font-weight: bold }
table { width: 100%; border-collapse: collapse }
th { text-align: left; font-weight: normal }
.tax-rates thead th:not(:first-child) { text-align: right }
td { text-align: right; font-variant-numeric: tabular-nums }
th + td:last-child, td:only-child { overflow-wrap: anywhere; min-width: 6.5em }
.tax-rates table { font-size: 9pt }
.tax-rates th[scope="row"], .sales-summary th, .sales-summary .scope { overflow-wrap: anywhere }
.tax-rates td, .sales-summary td { white-space: nowrap }
section { border-top: 1px solid #000; padding-top: 2mm }
.warning { font-weight: bold }
header p:not(:last-child) { margin-bottom: 0 } header p + p { margin-top: 0 }
footer { font-size: 9pt }
`;
const SIGNATURE_STYLE = `
.signatures { break-inside: avoid; border-top: 0 }
.signatures p { margin: 0 0 4mm; padding-bottom: 12mm; border-bottom: 1px solid #000; overflow-wrap: anywhere }
`;

function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** The store's name and address over a printed report, each line of the address on its own as the receipts print it. */
function storeHeader(store: ClosureContext['store']): string {
  const lines = typeof store.address === 'string' ? store.address.split('\n').filter((line) => line.trim()) : [];
  return `<header><h1>${escapeHtml(store.name)}</h1>${lines.map((line) => `<p>${escapeHtml(line)}</p>`).join('')}</header>`;
}

/** The cash paid in and out of the drawer, oldest first, the same on the Z, the X-report and the hand-over slip; nothing without a movement. */
function movementsSection(movements: ClosureDocument['closure']['breakdowns']['movements']): string {
  const row = (label: unknown, value: unknown) => `<tr><th scope="row">${escapeHtml(label)}</th><td>${escapeHtml(value)}</td></tr>`;
  const time = (movement: (typeof movements)[number]) => Date.parse(String((movement as { created_at_gmt?: unknown }).created_at_gmt)) || 0;
  return movements.length ? `<section class="movements"><h3>Paid in / out</h3><table class="rows"><tbody>
    ${[...movements].sort((a, b) => time(a) - time(b)).map((movement) => row(
      movement.created_at.time ? `${movement.created_at.time} · ${movement.type_label}` : movement.type_label,
      `${movement.amount_display}${movement.reason ? ` · ${movement.reason}` : ''}${movement.voided ? ' · undone' : ''}`)).join('')}
  </tbody></table></section>` : '';
}

/** The open session's own movements as a document takes them: a Z converts the minor units itself, the other two don't. */
function documentMovements(session: RegisterSession, movements: readonly CashMovement[], { exponent }: ClosureContext) {
  return movements.filter((movement) => movement.session_id === session.id)
    .map((movement) => ({ ...movement, amount: minorToDecimal(movement.amountMinor, exponent) }));
}

export function netSalesDisplay(closure: Closure, context: ClosureContext): string {
  return context.formatMoney(minorToDecimal(closure.period_sales_total_minor - (closure.period_refunds_total_minor ?? 0), context.exponent));
}

/** The session's counts from the frozen closure (ADR 0018), for the printed Z and the Last closure sheet alike. */
export function closureCounts(closure: Closure) {
  const figures = closureFigures(closure);
  return { ...figures, noSaleCount: figures.movements.filter(({ type, voided }) => type === 'no_sale' && !voided).length,
    averageSaleMinor: figures.transactionCount ? Math.round(closure.period_sales_total_minor / figures.transactionCount) : undefined };
}

/** `counts` is left out for a blind register: the page then has no Opened by, counts or cashiers. */
export function closureReportHtml(document: ClosureDocument, context: ClosureContext, extras?: { netSalesDisplay?: string; counts?: ReturnType<typeof closureCounts> }): string {
  const { store, fiscal, register, closure: z, order } = document;
  const { opening_float: float, tax_rates: rates } = z.breakdowns;
  const hasExpected = typeof float.expected === 'string' && float.expected.length > 0;
  const row = (label: unknown, value: unknown) => `<tr><th scope="row">${escapeHtml(label)}</th><td>${escapeHtml(value)}</td></tr>`;
  const title = `Z report · Closure #${fiscal.receipt_number}`;
  const note = (z.breakdowns as Record<string, unknown>).variance_note;
  const approver = z.approved_by ? String(z.breakdowns.labels.approved_by_name || z.approved_by) : null;
  const { cards_to_check: cards, terminal_refunds_owed: owed } = z;
  const lateCards = lateCardSection(z, context);
  const counts = extras?.counts;
  const money = (minor: number) => context.formatMoney(minorToDecimal(minor, context.exponent));
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title><style>${STYLE}</style></head>
<body><main class="z-report">
  ${storeHeader(store)}
  <h2>${escapeHtml(title)}</h2>
  <table class="rows"><tbody>
    ${register.name ? row('Register', register.name) : ''}
    ${row('Opened', z.opened_at.datetime)}${counts && z.breakdowns.labels.opened_by_name ? row('Opened by', z.breakdowns.labels.opened_by_name) : ''}${row('Closed', z.closed_at.datetime)}
    ${z.breakdowns.labels.closed_by_name ? row('Closed by', z.breakdowns.labels.closed_by_name) : ''}
    ${row('Sales', z.period_sales_total_display)}
    ${Number(z.period_refunds_total || 0) !== 0 ? row('Refunds', z.period_refunds_total_display) : ''}
    ${counts?.discountCount && counts.discountMinor !== undefined ? row('Discounts', `${counts.discountCount} · ${money(counts.discountMinor)}`) : ''}${typeof extras?.netSalesDisplay === 'string' && extras.netSalesDisplay ? row('Net sales', extras.netSalesDisplay) : ''}
    ${z.has_cash_rounding && z.cash_rounding ? row(z.cash_rounding.name, z.cash_rounding.amount_display) : ''}${z.refund_tax_unassigned ? `
    ${row(z.refund_tax_unassigned.name, z.refund_tax_unassigned.amount_display)}` : ''}${counts ? [
      counts.transactionCount !== undefined ? row('Transactions', counts.transactionCount) : '',
      counts.refundCount ? row('Refund count', counts.refundCount) : '',
      counts.itemsSold !== undefined ? row('Items sold', counts.itemsSold) : '',
      counts.averageSaleMinor !== undefined ? row('Average sale', money(counts.averageSaleMinor)) : '',
      counts.noSaleCount ? row('Drawer openings', counts.noSaleCount) : ''].join('') : ''}
  </tbody></table>
  <section class="opening-float"><h3>Opening float</h3><table class="rows"><tbody>
    ${hasExpected ? row('Expected', float.expected_display) : ''}
    ${row('Counted', float.counted_display)}
    ${hasExpected ? row('Variance', float.variance_display) : ''}
  </tbody></table></section>
  ${z.tenders.map((tender) => {
    const method = z.breakdowns.payment_methods.find((entry) => entry.method === tender.name);
    return `<section class="tender"><h3>${escapeHtml(tender.label)}</h3><table class="rows"><tbody>
    ${method ? row('Sales', method.sales_display) + row('Refunds', method.refunds_display) : ''}
    ${row('Expected', tender.expected_display)}${row('Counted', tender.counted_display)}
    ${row('Variance', tender.has_variance ? `${tender.variance_label} ${tender.variance_absolute_display}` : tender.variance_label)}
  </tbody></table></section>`;
  }).join('')}
  ${rates.length ? `<section class="tax-rates"><h3>Tax rates</h3><table class="rows">
    <thead><tr><th>Tax rate</th><th>Net</th><th>Tax</th><th>Gross</th></tr></thead>
    <tbody>${rates.map((rate) => `<tr><th scope="row">${escapeHtml(rate.name)}</th><td>${escapeHtml(rate.net_display)}</td>
      <td>${escapeHtml(rate.tax_display)}</td><td>${escapeHtml(rate.gross_display)}</td></tr>`).join('')}</tbody>
  </table></section>` : ''}
  ${movementsSection(z.breakdowns.movements)}${z.has_late_refunds && z.late_refunds ? `
  <section class="late-refunds" data-testid="z-late-refunds"><h3>Late refunds</h3><table class="rows"><tbody>
    ${z.late_refunds.map((entry) => {
      const { cash_display, tax, cash_rounding } = entry as Record<string, unknown>;
      return row(entry.name, entry.amount_display)
        + (typeof cash_display === 'string' ? row('Cash', cash_display) : '')
        + (tax !== undefined ? row('Tax', entry.tax_display) : '')
        + (cash_rounding !== undefined && Number(cash_rounding) !== 0 ? row('Rounding', entry.cash_rounding_display) : '');
    }).join('')}
  </tbody></table><p class="note">${escapeHtml(z.late_refund_note)}</p></section>` : ''}${lateCards ? `
  <section class="late-cards" data-testid="z-late-cards"><h3>${escapeHtml(lateCards.title)}</h3>${lateCards.lines.length ? `<table class="rows"><tbody>
    ${[...lateCards.lines, ...lateCards.totals].map(({ label, value, note }) => row(label, value)
      + (note ? `<tr><td colspan="2" style="text-align: left">${escapeHtml(note)}</td></tr>` : '')).join('')}
  </tbody></table>` : ''}${lateCards.unknown.map((card) => `<table class="rows"><tbody>
    ${row(card.label, card.value)}
  </tbody></table><p class="note">${escapeHtml(card.note)}</p>`).join('')}<p class="note">${escapeHtml(lateCards.note)}</p></section>` : ''}${z.taken_outside_session?.length ? `
  <section class="outside-session" data-testid="z-outside-session"><h3>Taken outside a session</h3><table class="rows"><tbody>
    ${z.taken_outside_session.map((entry) => row(entry.name, entry.amount_display)
      + `<tr><td colspan="2" style="text-align: left">${escapeHtml([entry.method_name, entry.taken_at.datetime, entry.note].join(' · '))}</td></tr>`).join('')}
  </tbody></table></section>` : ''}
  ${z.has_perpetual ? `<section class="perpetual"><h3>Perpetual totals</h3><table class="rows"><tbody>
    ${row('Perpetual sales', z.perpetual_sales_total_display)}
    ${row('Perpetual refunds', z.perpetual_refunds_total_display)}
  </tbody></table></section>` : ''}
  ${typeof note === 'string' && note.trim() ? `<p class="note" data-testid="z-count-note">Note · ${escapeHtml(note)}</p>` : ''}
  ${z.tax_rounding_note ? `<p class="note">${escapeHtml(z.tax_rounding_note)}</p>` : ''}${z.tax_store_paid_note ? `
  <p class="note">${escapeHtml(z.tax_store_paid_note)}</p>` : ''}${z.refund_tax_note ? `
  <p class="note">${escapeHtml(z.refund_tax_note)}</p>` : ''}
  ${z.unsynced_count > 0 ? `<p class="warning">${escapeHtml(`${z.unsynced_count} ${z.unsynced_count === 1 ? 'sale' : 'sales'} not sent yet · ${z.unsynced_total_display}`)}</p>` : ''}${z.has_cards_to_check && cards ? `
  <p class="warning" data-testid="z-cards-to-check">${escapeHtml(`${cards.name} · ${cards.count} · ${cards.amount_display}`)}</p>` : ''}${carriedCardRows(z).map(({ label, value }) => `
  <p class="warning" data-testid="z-card-carried">${escapeHtml(`${label} · ${value}`)}</p>`).join('')}${z.has_terminal_refunds_owed && owed ? `
  <p class="warning" data-testid="z-refunds-owed">${escapeHtml(`${owed.name} · ${owed.count} · ${owed.amount_display}`)}</p>` : ''}
  ${approver ? `<p class="approved">Approved by ${escapeHtml(approver)}</p>` : ''}${counts?.cashiers.length ? `
  <p class="cashiers">Cashiers: ${escapeHtml(counts.cashiers.map(({ name }) => name).join(', '))}</p>` : ''}
  <footer><p>Printed ${escapeHtml(order.printed.datetime)}</p></footer>
</main></body></html>`;
}

export function xReportHtml(document: XReportDocument, salesCount: number): string {
  const { store, register, closure: x, order } = document;
  const float = x.breakdowns.opening_float;
  const hasExpected = typeof float.expected === 'string' && float.expected.length > 0;
  const row = (label: unknown, value: unknown) => `<tr><th scope="row">${escapeHtml(label)}</th><td>${escapeHtml(value)}</td></tr>`;
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>X-report</title><style>${STYLE}</style></head>
<body><main class="x-report">
  ${storeHeader(store)}
  <h2>X-report</h2>
  <p class="note">Not a closure. The register stays open.</p>
  <table class="rows"><tbody>
    ${register.name ? row('Register', register.name) : ''}
    ${row('Opened', x.opened_at.datetime)}${x.breakdowns.labels.opened_by_name ? row('Opened by', x.breakdowns.labels.opened_by_name) : ''}
    ${row('Sales', `${salesCount} ${salesCount === 1 ? 'sale' : 'sales'}`)}
  </tbody></table>
  <section class="opening-float"><h3>Opening float</h3><table class="rows"><tbody>
    ${hasExpected ? row('Expected', float.expected_display) : ''}
    ${row('Counted', float.counted_display)}
    ${hasExpected ? row('Variance', float.variance_display) : ''}
  </tbody></table></section>
  ${x.tenders.map((tender) => `<section class="tender"><h3>${escapeHtml(tender.label)}</h3><table class="rows"><tbody>
    ${row('Expected', tender.expected_display)}
  </tbody></table></section>`).join('')}
  ${movementsSection(x.breakdowns.movements)}
  <footer><p>Printed ${escapeHtml(order.printed.datetime)}</p></footer>
</main></body></html>`;
}

export function printXReport(input: {
  session: RegisterSession; expected: Record<string, number>; salesCount: number; registerName: string | null;
  openedByName: string | null; movements: readonly CashMovement[]; context: ClosureContext;
}): Promise<void> {
  return printHtml(xReportHtml(buildXReportDocument(input.session, {
    ...input.context, expected: input.expected, breakdowns: { register_name: input.registerName ?? '',
      opened_by_name: input.openedByName ?? '', movements: documentMovements(input.session, input.movements, input.context) },
  }), input.salesCount), { title: 'X-report', failed: X_PRINT_FAILED });
}

export function handoverSlipHtml(slip: HandoverSlipData): string {
  const { store, closure, order } = slip.document;
  const row = (label: unknown, value: unknown) => `<tr><th scope="row">${escapeHtml(label)}</th><td>${escapeHtml(value)}</td></tr>`;
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Hand-over slip</title><style>${STYLE}${SIGNATURE_STYLE}</style></head>
<body><main class="handover-slip">
  ${storeHeader(store)}
  <h2>Hand-over slip</h2>
  <p class="note">Drawer handed over · session continues</p>
  <table class="rows"><tbody>
    ${slip.registerName ? row('Register', slip.registerName) : ''}
    ${row('Opened', closure.opened_at.datetime)}
    ${slip.openedByName ? row('Opened by', slip.openedByName) : ''}
    ${row('Sales', `${slip.salesCount} ${slip.salesCount === 1 ? 'sale' : 'sales'}`)}
    ${row('Opening float', closure.breakdowns.opening_float.counted_display)}
  </tbody></table>
  ${slip.expected !== null ? closure.tenders.map((tender) => `<section class="tender"><h3>${escapeHtml(tender.label)}</h3><table class="rows"><tbody>
    ${row('Expected', tender.expected_display)}
  </tbody></table></section>`).join('') + movementsSection(closure.breakdowns.movements) : ''}
  ${slip.unsentSales > 0 ? `<p class="warning">${escapeHtml(slip.unsentSales)} unsent ${slip.unsentSales === 1 ? 'sale' : 'sales'}</p>` : ''}
  ${slip.unsentTillUpdates > 0 ? `<p class="warning">${escapeHtml(slip.unsentTillUpdates)} unsent till ${slip.unsentTillUpdates === 1 ? 'update' : 'updates'}</p>` : ''}
  <section class="signatures"><p>Handed over by${slip.cashierName.trim() ? `: ${escapeHtml(slip.cashierName)}` : ''}</p><p>Taken over by</p></section>
  <footer><p>Printed ${escapeHtml(order.printed.datetime)}</p></footer>
</main></body></html>`;
}

export function printHandoverSlip({ movements, ...input }: HandoverSlipInput & { movements: readonly CashMovement[] }): Promise<void> {
  const context = { ...input.context, breakdowns: { ...input.context.breakdowns, movements: documentMovements(input.session, movements, input.context) } };
  return printHtml(handoverSlipHtml(handoverSlip({ ...input, context })), { title: 'Hand-over slip', failed: HANDOVER_PRINT_FAILED });
}

export const SUMMARY_PRINT_FAILED = 'Could not print. Try again.';

export type SalesSummaryInput = {
  figures: SalesFigures;
  context: Pick<ClosureContext, 'store' | 'formatMoney' | 'exponent' | 'timezone' | 'locale' | 'printedAt'>;
  period: string; scope: string; notSentCount: number;
  registers?: { label: string; orderCount: number; grossMinor: number }[];
  cashiers?: { label: string; orderCount: number; grossMinor: number }[];
  /** Printed as a warning when the store's refunds were not read in full, so the Refunded figure may be short. */
  refundsNote?: string;
};

/** v2's Reports "Print summary": the period's figures exactly as the Sales room has them, grouped as v2 prints them. */
export function salesSummaryHtml(input: SalesSummaryInput): string {
  const { figures: { totals, payments, taxes, refunds }, context, period, scope, notSentCount, refundsNote } = input;
  const { store } = context;
  const money = (minor: number) => context.formatMoney(minorToDecimal(minor, context.exponent));
  // Every row has the same three cells: label, count, amount.
  const row = (label: unknown, count: unknown, amount: unknown) =>
    `<tr><th scope="row">${escapeHtml(label)}</th><td>${escapeHtml(count)}</td><td>${escapeHtml(amount)}</td></tr>`;
  const group = (label: string, rows: string, subtotal?: string) => `<section><h3>${escapeHtml(label)}</h3><table class="rows">
    <tbody>${rows}</tbody>${subtotal ? `<tfoot>${subtotal}</tfoot>` : ''}</table></section>`;
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Sales summary</title><style>${STYLE}</style></head>
<body><main class="sales-summary">
  ${storeHeader(store)}
  <h2>Sales summary</h2>
  <p class="period">${escapeHtml(period)}</p><p class="scope">${escapeHtml(scope)}</p>
  ${group('Sales', `${row('Orders', totals.orderCount, '')}${row('Net sales', '', money(totals.netMinor))}${row('Tax', '', money(totals.taxMinor))}
    ${refunds.count > 0 ? row('Refunded', refunds.count, context.formatMoney(`-${minorToDecimal(refunds.amountMinor, context.exponent)}`)) : ''}
    ${row('Discounts', '', money(totals.discountMinor))}`, row('Total sales', '', money(totals.grossMinor)))}
  ${group('Payment Methods', payments.rows.map((payment) => row(payment.label, '', money(payment.amountMinor))).join(''),
    row('Taken', '', money(payments.takenMinor)))}
  ${taxes.length ? group('Taxes', taxes.map((tax) => row(tax.label, '', money(tax.taxMinor))).join(''),
    row('Tax collected', '', money(taxes.reduce((total, tax) => total + tax.taxMinor, 0)))) : ''}
  ${input.registers && input.registers.length > 1 ? group('Registers', input.registers.map((entry) => row(entry.label, entry.orderCount, money(entry.grossMinor))).join('')) : ''}
  ${input.cashiers && input.cashiers.length > 1 ? group('Cashiers', input.cashiers.map((entry) => row(entry.label, entry.orderCount, money(entry.grossMinor))).join('')) : ''}
  ${group('Orders', `${row('Items sold', totals.items, '')}${row('Average order', '', money(totals.averageMinor))}`)}
  <table class="total"><tbody>${row('Total sales', totals.orderCount, money(totals.grossMinor))}</tbody></table>
  ${notSentCount > 0 ? `<p class="warning">${escapeHtml(`${notSentCount} ${notSentCount === 1 ? 'sale' : 'sales'} not sent yet`)}</p>` : ''}${refundsNote ? `
  <p class="warning">${escapeHtml(refundsNote)}</p>` : ''}
  <footer><p>Printed ${escapeHtml(formatClosureDate(context.printedAt, context).datetime)}</p></footer>
</main></body></html>`;
}

export function printSalesSummary(input: SalesSummaryInput): Promise<void> {
  return printHtml(salesSummaryHtml(input), { title: 'Sales summary', failed: SUMMARY_PRINT_FAILED });
}

export async function printHtml(html: string, options: { title?: string; failed?: string } = {}): Promise<void> {
  const { title = 'Z report', failed = PRINT_FAILED } = options;
  // A native till: the OS print dialog (expo-print), not the iframe.
  if (nativePrintHtml) {
    try {
      await nativePrintHtml(html);
    } catch (error) {
      if (isPrintCancelled(error)) return;
      console.warn(`Could not print the ${title}:`, error);
      throw new Error(failed);
    }
    return;
  }
  if (typeof document === 'undefined') throw new Error(failed);
  try {
    document.getElementById(PRINT_FRAME_ID)?.remove();
    const frame = document.createElement('iframe');
    frame.id = PRINT_FRAME_ID;
    frame.title = title;
    frame.setAttribute('aria-hidden', 'true');
    frame.tabIndex = -1;
    frame.style.cssText = 'position: fixed; right: 0; bottom: 0; width: 0; height: 0; border: 0';
    document.body.appendChild(frame);
    const doc = frame.contentDocument;
    if (!doc) throw new Error(failed);
    doc.open();
    doc.write(html);
    doc.close();
    await new Promise<void>((resolve) => setTimeout(resolve, PRINT_SETTLE_MS));
    if (!frame.contentWindow) throw new Error(failed);
    frame.contentWindow.focus();
    frame.contentWindow.print();
  } catch (error) {
    console.warn(`Could not print the ${title}:`, error);
    throw new Error(failed);
  }
}
