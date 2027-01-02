// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildClosureDocument, buildXReportDocument, formatClosureDate, handoverSlip, ENGLISH_CLOSURE_LABELS,
  LATE_CARD_PAYMENTS_NOTE, lateCardUnknownNote, LATE_REFUND_NOTE, REFUND_TAX_NOTE, TAX_ROUNDING_MIXED_NOTE, TAX_STORE_PAID_NOTE,
  type CashMovement, type Closure, type ClosureContext, type RegisterSession, type SalesFigures,
} from '@tallyui/pos';
import {
  closureCounts, closureReportHtml as reportHtml, netSalesDisplay, printHtml, printSalesSummary, printXReport, salesSummaryHtml, xReportHtml, PRINT_FAILED, PRINT_FRAME_ID,
  SUMMARY_PRINT_FAILED, X_PRINT_FAILED, type SalesSummaryInput,
  handoverSlipHtml, printHandoverSlip, HANDOVER_PRINT_FAILED,
} from './closure-print';

function row(overrides: Partial<Closure> = {}): Closure {
  return {
    id: 'closure-fixture', session_id: 'session-fixture', register_id: 'register-fixture', store_key: '1',
    business_day: '2026-09-11', closed_by: '1', corrections_count: 0, number: 42,
    opened_at: '2026-09-11T08:00:00Z', closed_at: '2026-09-11T17:00:00Z',
    till_expected: { cash: 18000, card: 12000 }, expected: { cash: 18000, card: 12000 },
    counted: { cash: 17800, card: 12000 }, variance: { cash: -200, card: 0 },
    period_sales_total_minor: 25000, period_refunds_total_minor: 5000,
    perpetual_sales_total_minor: 525000, perpetual_refunds_total_minor: 25000,
    unsynced_count: 2, unsynced_total_minor: 1200, software_version: 'preview',
    breakdowns: {
      currency: 'EUR', transaction_count: 12, refund_count: 2, cashiers: [{ id: '1', name: 'Alex' }],
      register_name: 'Main register', opened_by: '1', opened_by_name: 'Alex', closed_by_name: 'Alex',
      approved_by: '1', approved_by_name: 'Alex',
      payment_methods: { cash: { sales_minor: 13000, refunds_minor: 5000 }, card: { sales_minor: 12000, refunds_minor: 0 } },
      tax_rates: { vat: { name: 'VAT 20%', net_minor: 16667, tax_minor: 3333, gross_minor: 20000 } },
      opening_float: { expected_minor: 10000, counted_minor: 10000, variance_minor: 0 },
      movements: [{ id: 'm1', type: 'paid_out', amountMinor: 500, reason: 'Petty cash',
        created_at_gmt: '2026-09-11T10:00:00Z', created_by: '1', voids: null, voided_by: 'v1' }],
    },
    order_ids: [], movement_ids: [], server_closure_id: null, printed_at: null, print_count: 0, number_retried: false,
    ...overrides,
  };
}
const context: ClosureContext = {
  currency: 'EUR', exponent: 2, timezone: 'UTC', locale: 'en-GB',
  store: { name: 'Test shop', address: '1 High Street' }, printedAt: '2026-09-11T17:05:00Z',
  i18n: { over: 'Over', short: 'Short', exact: 'Exact', paid_in: 'Paid in', paid_out: 'Paid out', no_sale: 'No sale', void: 'Void', cash_rounding: 'Cash rounding' },
  formatMoney: (v) => `€${v}`,
};
const makeDocument = (overrides: Partial<Closure> = {}, ctx = context) => buildClosureDocument(row(overrides), ctx);
const closureReportHtml = (doc: Parameters<typeof reportHtml>[0], extras?: { netSalesDisplay?: string }, ctx = context) => reportHtml(doc, ctx, extras);
const parse = (html: string) => new DOMParser().parseFromString(html, 'text/html');
const breakdowns = row().breakdowns;
const closureRow = row;
const at = (time: string) => formatClosureDate(time, context).datetime;
// The page (without its CSS) of a closure that holds no counts, as printed before the counts were added.
const OLDER_PAGE = [
  '<!doctype html>\n<html><head><meta charset="utf-8"><title>Z report · Closure #42</title></head>\n<body><main class="z-report">\n  <header><h1>Test shop</h1></header>',
  '  <h2>Z report · Closure #42</h2>\n  <table class="rows"><tbody>\n    ',
  `    <tr><th scope="row">Opened</th><td>${at('2026-09-11T08:00:00Z')}</td></tr><tr><th scope="row">Closed</th><td>${at('2026-09-11T17:00:00Z')}</td></tr>\n    `,
  '    <tr><th scope="row">Sales</th><td>€250.00</td></tr>',
  '    <tr><th scope="row">Refunds</th><td>€50.00</td></tr>',
  '    <tr><th scope="row">Net sales</th><td>€200.00</td></tr>\n    \n  </tbody></table>',
  '  <section class="opening-float"><h3>Opening float</h3><table class="rows"><tbody>',
  '    <tr><th scope="row">Expected</th><td>€100.00</td></tr>',
  '    <tr><th scope="row">Counted</th><td>€100.00</td></tr>',
  '    <tr><th scope="row">Variance</th><td>€0.00</td></tr>\n  </tbody></table></section>',
  '  <section class="tender"><h3>Cash</h3><table class="rows"><tbody>',
  '    <tr><th scope="row">Sales</th><td>€130.00</td></tr><tr><th scope="row">Refunds</th><td>€50.00</td></tr>',
  '    <tr><th scope="row">Expected</th><td>€180.00</td></tr><tr><th scope="row">Counted</th><td>€178.00</td></tr>',
  '    <tr><th scope="row">Variance</th><td>Short €2.00</td></tr>',
  '  </tbody></table></section><section class="tender"><h3>Card</h3><table class="rows"><tbody>',
  '    <tr><th scope="row">Sales</th><td>€120.00</td></tr><tr><th scope="row">Refunds</th><td>€0.00</td></tr>',
  '    <tr><th scope="row">Expected</th><td>€120.00</td></tr><tr><th scope="row">Counted</th><td>€120.00</td></tr>',
  '    <tr><th scope="row">Variance</th><td>Exact</td></tr>\n  </tbody></table></section>\n  \n  ',
  '  <section class="perpetual"><h3>Perpetual totals</h3><table class="rows"><tbody>',
  '    <tr><th scope="row">Perpetual sales</th><td>€5250.00</td></tr>',
  '    <tr><th scope="row">Perpetual refunds</th><td>€250.00</td></tr>\n  </tbody></table></section>\n  \n  ',
  `  <p class="warning">2 sales not sent yet · €12.00</p>\n  \n  <footer><p>Printed ${at('2026-09-11T17:05:00Z')}</p></footer>`,
  '</main></body></html>',
].join('\n');

it('formats net sales by subtracting positive refunds from sales', () => {
  expect(netSalesDisplay(row(), context)).toBe('€200.00');
  expect(netSalesDisplay(row({ period_refunds_total_minor: 0 }), context)).toBe('€250.00');
});

describe('closureReportHtml', () => {
  const row = (scope: ParentNode, label: string) => Array.from(scope.querySelectorAll('tr'))
    .find((tr) => tr.querySelector('th')?.textContent === label)?.querySelector('td')?.textContent;

  it('prints the store, the closure number, the register and the session totals', () => {
    const page = parse(closureReportHtml(makeDocument()));
    expect(page.querySelector('h1')?.textContent).toBe('Test shop');
    expect(page.querySelector('header p')?.textContent).toBe('1 High Street');
    expect(page.querySelector('h2')?.textContent).toBe('Z report · Closure #42');
    expect(page.title).toBe('Z report · Closure #42');
    const totals = page.querySelector('main > table.rows')!;
    expect(row(totals, 'Register')).toBe('Main register');
    expect(row(totals, 'Opened')).toBe(formatClosureDate('2026-09-11T08:00:00Z', context).datetime);
    expect(row(totals, 'Closed')).toBe(formatClosureDate('2026-09-11T17:00:00Z', context).datetime);
    expect(row(totals, 'Closed by')).toBe('Alex');
    expect(row(totals, 'Sales')).toBe('€250.00');
    expect(row(totals, 'Refunds')).toBe('€50.00');
    const labels = Array.from(totals.querySelectorAll('th'), (cell) => cell.textContent);
    expect(labels[labels.indexOf('Sales') + 1]).toBe('Refunds');
    expect(row(totals, 'Opening float')).toBeUndefined();
    expect(row(page.querySelector('section.opening-float')!, 'Counted')).toBe('€100.00');
    expect(page.querySelector('footer')?.textContent).toBe(`Printed ${formatClosureDate(context.printedAt, context).datetime}`);
  });

  it('prints no Refunds row for a closure without refunds', () => {
    const doc = makeDocument({ period_refunds_total_minor: 0 });
    const totals = parse(closureReportHtml(doc)).querySelector('main > table.rows')!;
    expect(row(totals, 'Refunds')).toBeUndefined();
    const withNet = parse(closureReportHtml(doc, { netSalesDisplay: '€250.00' })).querySelector('main > table.rows')!;
    expect(row(withNet, 'Net sales')).toBe('€250.00');
  });

  it('prints net sales immediately after refunds only when supplied', () => {
    const doc = makeDocument();
    const totals = parse(closureReportHtml(doc, { netSalesDisplay: '€200.00' })).querySelector('main > table.rows')!;
    const labels = Array.from(totals.querySelectorAll('th'), (cell) => cell.textContent);
    expect(labels[labels.indexOf('Refunds') + 1]).toBe('Net sales');
    expect(row(totals, 'Net sales')).toBe('€200.00');
    expect(row(parse(closureReportHtml(doc)), 'Net sales')).toBeUndefined();
    expect(row(parse(closureReportHtml(doc, { netSalesDisplay: '' })), 'Net sales')).toBeUndefined();
  });

  it('prints the opening float and signed variance only with a known expectation', () => {
    const opening_float = { expected_minor: 10000, counted_minor: 5000, variance_minor: -5000 };
    const page = parse(closureReportHtml(makeDocument({ breakdowns: { ...breakdowns, opening_float } })));
    const float = page.querySelector('main > table.rows + section.opening-float')!;
    expect(float.querySelector('h3')?.textContent).toBe('Opening float');
    expect(Array.from(float.querySelectorAll('tr'), (tr) => Array.from(tr.cells, (cell) => cell.textContent)))
      .toEqual([['Expected', '€100.00'], ['Counted', '€50.00'], ['Variance', '€-50.00']]);
    const unknown = makeDocument({ breakdowns: { ...breakdowns, opening_float: { counted_minor: 5000 } } });
    expect(Array.from(parse(closureReportHtml(unknown)).querySelectorAll<HTMLTableRowElement>('section.opening-float tr'),
      (tr) => Array.from(tr.cells, (cell) => cell.textContent))).toEqual([['Counted', '€50.00']]);
  });

  it('prints tax rates between tenders and movements only when present', () => {
    const page = parse(closureReportHtml(makeDocument()));
    const rates = page.querySelector('section.tender + section.tax-rates')!;
    expect(rates.querySelector('h3')?.textContent).toBe('Tax rates');
    expect(rates.nextElementSibling?.className).toBe('movements');
    expect(Array.from(rates.querySelectorAll('thead th'), (cell) => cell.textContent)).toEqual(['Tax rate', 'Net', 'Tax', 'Gross']);
    expect(Array.from(rates.querySelectorAll<HTMLTableRowElement>('tbody tr'), (tr) => Array.from(tr.cells, (cell) => cell.textContent)))
      .toEqual([['VAT 20%', '€166.67', '€33.33', '€200.00']]);
    const empty = makeDocument({ breakdowns: { ...breakdowns, tax_rates: {} } });
    expect(parse(closureReportHtml(empty)).querySelector('section.tax-rates')).toBeNull();
  });

  it('prints perpetual totals only when has_perpetual is true', () => {
    const doc = makeDocument();
    const totals = parse(closureReportHtml(doc)).querySelector('section.movements + section.perpetual')!;
    expect(totals.querySelector('h3')?.textContent).toBe('Perpetual totals');
    expect(Array.from(totals.querySelectorAll('tr'), (tr) => Array.from(tr.cells, (cell) => cell.textContent)))
      .toEqual([['Perpetual sales', '€5250.00'], ['Perpetual refunds', '€250.00']]);
    doc.closure.has_perpetual = false;
    expect(parse(closureReportHtml(doc)).querySelector('section.perpetual')).toBeNull();
  });

  it('prints sales and refunds before the count for each matching tender', () => {
    const page = parse(closureReportHtml(makeDocument()));
    const [cash, card] = Array.from(page.querySelectorAll('section.tender'));
    for (const tender of [cash, card]) {
      expect(Array.from(tender.querySelectorAll('th'), (cell) => cell.textContent))
        .toEqual(['Sales', 'Refunds', 'Expected', 'Counted', 'Variance']);
    }
    expect(row(cash, 'Sales')).toBe('€130.00');
    expect(row(cash, 'Refunds')).toBe('€50.00');
    expect(row(card, 'Sales')).toBe('€120.00');
    expect(row(card, 'Refunds')).toBe('€0.00');
  });

  it('prints only the count rows for a tender without a payment method', () => {
    const doc = makeDocument({
      till_expected: { cash: 18000, card: 12000, gift: 500 }, expected: { cash: 18000, card: 12000, gift: 500 },
      counted: { cash: 17800, card: 12000, gift: 500 }, variance: { cash: -200, card: 0, gift: 0 },
    });
    const gift = parse(closureReportHtml(doc)).querySelectorAll('section.tender')[2];
    expect(gift.querySelector('h3')?.textContent).toBe('Gift');
    expect(Array.from(gift.querySelectorAll('th'), (cell) => cell.textContent))
      .toEqual(['Expected', 'Counted', 'Variance']);
  });

  it("prints each tender's expected, counted and variance", () => {
    const page = parse(closureReportHtml(makeDocument()));
    const tenders = Array.from(page.querySelectorAll('section.tender'));
    expect(tenders).toHaveLength(2);
    expect(tenders.map((tender) => tender.querySelector('h3')?.textContent)).toEqual(['Cash', 'Card']);
    expect(row(tenders[0], 'Expected')).toBe('€180.00');
    expect(row(tenders[0], 'Counted')).toBe('€178.00');
    expect(row(tenders[0], 'Variance')).toBe('Short €2.00');
    expect(row(tenders[1], 'Expected')).toBe('€120.00');
    expect(row(tenders[1], 'Counted')).toBe('€120.00');
    expect(row(tenders[1], 'Variance')).toBe('Exact');
  });

  it('prints the formatted cash rounding after Sales only when the closure carries it', () => {
    const rounded = makeDocument({ breakdowns: { ...breakdowns, cash_rounding_minor: 2 } });
    const totals = parse(closureReportHtml(rounded)).querySelector('main > table.rows')!;
    expect(row(totals, 'Cash rounding')).toBe('€0.02');
    const labels = Array.from(totals.querySelectorAll('th'), (cell) => cell.textContent);
    expect(labels.slice(labels.indexOf('Sales'), labels.indexOf('Sales') + 3)).toEqual(['Sales', 'Refunds', 'Cash rounding']);
    expect(row(parse(closureReportHtml(makeDocument())), 'Cash rounding')).toBeUndefined();
  });

  it('prints paid in / out, the unsynced warning and the approver', () => {
    const page = parse(closureReportHtml(makeDocument()));
    expect(page.querySelector('section.movements h3')?.textContent).toBe('Paid in / out');
    expect(row(page.querySelector('section.movements')!, '10:00 · Paid out')).toBe('€5.00 · Petty cash · undone');
    expect(page.querySelector('p.warning')?.textContent).toBe('2 sales not sent yet · €12.00');
    expect(page.querySelector('p.approved')?.textContent).toBe('Approved by Alex');
  });

  it('prints just the movement type when the time is empty', () => {
    const doc = makeDocument();
    doc.closure.breakdowns.movements[0].created_at.time = '';
    const page = parse(closureReportHtml(doc));
    expect(row(page.querySelector('section.movements')!, 'Paid out')).toBe('€5.00 · Petty cash · undone');
  });

  it('says "1 sale" for a single unsynced sale', () => {
    const page = parse(closureReportHtml(makeDocument({ unsynced_count: 1, unsynced_total_minor: 500 })));
    expect(page.querySelector('p.warning')?.textContent).toBe('1 sale not sent yet · €5.00');
  });

  it('leaves out what the closure does not have', () => {
    const minimal = { payment_methods: breakdowns.payment_methods, opening_float: breakdowns.opening_float };
    const page = parse(closureReportHtml(makeDocument({ breakdowns: minimal, unsynced_count: 0 }, { ...context, store: { name: 'Test shop' } })));
    expect(page.querySelector('header p')).toBeNull();
    expect(row(page, 'Register')).toBeUndefined();
    expect(row(page, 'Closed by')).toBeUndefined();
    expect(page.querySelector('section.movements')).toBeNull();
    expect(page.querySelector('p.warning')).toBeNull();
    expect(page.querySelector('p.approved')).toBeNull();
    expect(page.querySelector('p.note')).toBeNull();
  });

  it('prints the tax rounding note when the sales mixed roundings', () => {
    const page = parse(closureReportHtml(makeDocument({ breakdowns: { ...breakdowns, tax_rounding_mixed: true } })));
    expect(page.querySelector('p.note')?.textContent).toBe(TAX_ROUNDING_MIXED_NOTE);
  });

  const refundContext = {
    ...context,
    i18n: {
      ...context.i18n,
      late_refund: ENGLISH_CLOSURE_LABELS.late_refund,
      cards_to_check: ENGLISH_CLOSURE_LABELS.cards_to_check,
      terminal_refunds_owed: ENGLISH_CLOSURE_LABELS.terminal_refunds_owed,
      refund_tax_unassigned: ENGLISH_CLOSURE_LABELS.refund_tax_unassigned,
    },
  };

  it('prints late refunds, card payments to check, refunds owed and tax details in document order', () => {
    const doc = makeDocument({ breakdowns: {
      ...breakdowns, cash_rounding_minor: 2, tax_rounding_mixed: true,
      tax_includes_store_paid: true, refunds_tax_partial: true, refunds_tax_unassigned_minor: 85,
      cards_to_check: { count: 2, amount_minor: 3450 },
      terminal_refunds_owed: { count: 1, amount_minor: 760 },
      late_refunds: [
        { amount_minor: 1299, tax_minor: 217, cash_rounding_minor: 1, by_method: { cash: 500 } },
        { amount_minor: 650 },
      ],
    } }, refundContext);
    const z = doc.closure;
    const page = parse(closureReportHtml(doc));
    const totals = page.querySelector('main > table.rows')!;
    const unassigned = z.refund_tax_unassigned!;
    const labels = Array.from(totals.querySelectorAll('th'), (cell) => cell.textContent);
    expect(labels.slice(labels.indexOf('Sales'))).toEqual(['Sales', 'Refunds', 'Cash rounding', unassigned.name]);
    expect(page.querySelector('main > table.rows + section.opening-float h3')?.textContent).toBe('Opening float');
    expect(row(totals, unassigned.name)).toBe(unassigned.amount_display);
    const late = page.querySelector('section.movements + section.late-refunds[data-testid="z-late-refunds"]')!;
    expect(late.querySelector('h3')?.textContent).toBe('Late refunds');
    const [first, second] = z.late_refunds!;
    expect(Array.from(late.querySelectorAll<HTMLTableRowElement>('table.rows tbody tr'), (tr) =>
      Array.from(tr.cells, (cell) => cell.textContent))).toEqual([
      [first.name, first.amount_display],
      ['Cash', (first as Record<string, unknown>).cash_display],
      ['Tax', first.tax_display],
      ['Rounding', first.cash_rounding_display],
      [second.name, second.amount_display],
    ]);
    expect(late.querySelector('p.note')?.textContent).toBe(LATE_REFUND_NOTE);
    expect(page.querySelector('section.late-refunds + section.perpetual + p.note')?.textContent).toBe(TAX_ROUNDING_MIXED_NOTE);
    expect(Array.from(page.querySelectorAll('main > p.note'), (p) => p.textContent))
      .toEqual([TAX_ROUNDING_MIXED_NOTE, TAX_STORE_PAID_NOTE, REFUND_TAX_NOTE]);
    const cards = z.cards_to_check!;
    const owed = z.terminal_refunds_owed!;
    expect(page.querySelector('p.warning + p.warning[data-testid="z-cards-to-check"]')?.textContent)
      .toBe(`${cards.name} · ${cards.count} · ${cards.amount_display}`);
    expect(page.querySelector('[data-testid="z-cards-to-check"] + p.warning[data-testid="z-refunds-owed"]')?.textContent)
      .toBe(`${owed.name} · ${owed.count} · ${owed.amount_display}`);
  });

  it('omits late refunds, card and refund warnings and tax details from the default closure', () => {
    const page = parse(closureReportHtml(makeDocument()));
    expect(page.querySelector('.late-refunds')).toBeNull();
    expect(page.querySelector('[data-testid="z-cards-to-check"]')).toBeNull();
    expect(page.querySelector('[data-testid="z-refunds-owed"]')).toBeNull();
    expect(row(page, ENGLISH_CLOSURE_LABELS.refund_tax_unassigned)).toBeUndefined();
    expect(page.body.textContent).not.toContain(LATE_REFUND_NOTE);
    expect(page.body.textContent).not.toContain(REFUND_TAX_NOTE);
    expect(page.body.textContent).not.toContain(TAX_STORE_PAID_NOTE);
  });

  it('omits the Rounding row for a late refund with zero cash rounding', () => {
    const doc = makeDocument({ breakdowns: {
      ...breakdowns, late_refunds: [{ amount_minor: 450, cash_rounding_minor: 0 }],
    } }, refundContext);
    const late = parse(closureReportHtml(doc)).querySelector('section.late-refunds')!;
    expect(row(late, 'Rounding')).toBeUndefined();
  });

  describe('card payments from earlier sessions', () => {
    const lateContext = { ...context, i18n: { ...ENGLISH_CLOSURE_LABELS } };
    const card = { order_id: 'o1', payment_id: 'p1', session_id: 's12', closure_number: 12, closed_at: '2026-09-10T17:00:00Z', amount_minor: 2400 };
    const date = formatClosureDate(card.closed_at, context).datetime;
    const lines = { lines: [{ ...card, state: 'captured', sale_count: 1 }], in_minor: 2400, out_minor: 0, net_minor: 2400, sale_count: 1,
      tax_rates: [{ rate_ppm: 200000, net_minor: 2000, tax_minor: 400 }] };
    const unknown = [{ ...card, payment_id: 'p2', closure_number: 11, state: 'failed', hold_released: true, amount_minor: 900 }];
    const common = { ...breakdowns, late_refunds: [{ amount_minor: 650 }], terminal_refunds_owed: { count: 1, amount_minor: 760 } };
    const cards_to_check = { count: 2, amount_minor: 3450 };
    const carried = [card, { ...card, payment_id: 'p3', closure_number: undefined, amount_minor: 1050 }];
    const html = (extra: Record<string, unknown>, ctx: ClosureContext = lateContext) => closureReportHtml(makeDocument({ breakdowns: { ...common, ...extra } }, ctx), undefined, ctx);
    const cells = (scope: Element) => Array.from(scope.querySelectorAll<HTMLTableRowElement>('tr'), (tr) => Array.from(tr.cells, (cell) => cell.textContent));

    it('prints the late cards after the late refunds, the unknown ones each with its note', () => {
      const section = parse(html({ late_card_payments: { ...lines, unknown } }))
        .querySelector('section.late-refunds + section.late-cards[data-testid="z-late-cards"]')!;
      expect(section.nextElementSibling?.className).toBe('perpetual');
      expect(section.querySelector('h3')?.textContent).toBe('Card payments decided after their session closed');
      expect(Array.from(section.children, (child) => child.tagName)).toEqual(['H3', 'TABLE', 'TABLE', 'P', 'P']);
      const [, known, undecided, unknownNote, note] = Array.from(section.children);
      expect(cells(known)).toEqual([[`Confirmed · session #12, ${date}`, '€24.00'], ['Counts this sale and its tax in the totals of this list.'], ['Added', '€24.00'], ['Net change', '€24.00'],
        ['Sales', '+1'], ['Tax 20% on €20.00', '€4.00']]);
      expect(cells(undecided)).toEqual([[`Not taken · session #11, ${date}`, '€9.00']]);
      expect(unknownNote.textContent).toBe(lateCardUnknownNote(11));
      expect(note.textContent).toBe(LATE_CARD_PAYMENTS_NOTE);
    });

    it('prints what came off as a negative, and under each line which way it moves the sale and its tax', () => {
      const section = parse(html({ late_card_payments: { lines: [
        { ...card, state: 'failed', hold_released: true, amount_minor: -4400, sale_count: -1 },
        { ...card, payment_id: 'p4', state: 'captured', amount_minor: 0, sale_count: 1 },
        { ...card, payment_id: 'p5', state: 'captured' },
      ], in_minor: 2400, out_minor: 4400, net_minor: -2000, sale_count: 0, tax_rates: [] } })).querySelector('section.late-cards')!;
      expect(cells(section)).toEqual([[`Not taken · session #12, ${date}`, '€-44.00'], ['Takes this sale and its tax off the totals of this list.'],
        [`Confirmed · session #12, ${date}`, '€0.00'], ['Counts this sale and its tax in the totals of this list.'],
        [`Confirmed · session #12, ${date}`, '€24.00'],
        ['Added', '€24.00'], ['Taken off', '€-44.00'], ['Net change', '€-20.00'], ['Sales', '0']]);
    });

    it('prints only the unknown rows and the notes when no payment changed the figures', () => {
      const section = parse(html({ late_card_payments: { ...lines, lines: [], unknown } })).querySelector('section.late-cards')!;
      expect(cells(section)).toEqual([[`Not taken · session #11, ${date}`, '€9.00']]);
      expect(section.querySelectorAll('p.note')).toHaveLength(2);
    });

    it('prints a line for each carried card between the cards to check and the refunds owed', () => {
      const page = parse(html({ cards_to_check: { ...cards_to_check, carried } }));
      const first = page.querySelector('[data-testid="z-cards-to-check"]')!.nextElementSibling!;
      expect(Array.from(page.querySelectorAll('p.warning[data-testid="z-card-carried"]'), (p) => p.textContent))
        .toEqual([`Of these, session #12, ${date} · €24.00`, 'Of these, from an earlier session · €10.50']);
      expect(first.getAttribute('data-testid')).toBe('z-card-carried');
      expect(first.nextElementSibling?.nextElementSibling?.getAttribute('data-testid')).toBe('z-refunds-owed');
    });

    it('changes nothing else on the page, whitespace included', () => {
      const plain = html({ cards_to_check });
      // The exact joins of the page before these parts existed.
      expect(plain).toContain('</p></section>\n  <section class="perpetual">');
      expect(plain).toContain('</p>\n  <p class="warning" data-testid="z-refunds-owed">');
      expect(html({ cards_to_check: { ...cards_to_check, carried }, late_card_payments: { ...lines, unknown } })
        .replace(/\n {2}<section class="late-cards"[\s\S]*?<\/section>/, '')
        .replace(/\n {2}<p class="warning" data-testid="z-card-carried">.*<\/p>/g, '')).toBe(plain);
    });

    it('escapes the labels, the amounts and the tax codes', () => {
      const bad = '<img src=x onerror=alert(1)>';
      const rates = [bad, 'b'].map((code) => ({ rate_ppm: 200000, code, net_minor: 100, tax_minor: 20 }));
      const text = html({ cards_to_check: { ...cards_to_check, carried }, late_card_payments: { ...lines, unknown, tax_rates: rates } },
        { ...lateContext, formatMoney: (value) => `<b>${value}</b>`,
          i18n: { ...lateContext.i18n, late_card_payments: bad, late_card_confirmed: bad, late_card_not_taken: bad } });
      const page = parse(text);
      expect(page.querySelector('img, b')).toBeNull();
      expect(page.querySelector('section.late-cards h3')?.textContent).toBe(bad);
      expect(row(page, `Tax 20% (${bad}) on <b>1.00</b>`)).toBe('<b>0.20</b>');
      expect(page.querySelector('[data-testid="z-card-carried"]')?.textContent).toContain('<b>24.00</b>');
    });
  });

  describe('payments taken outside a session', () => {
    const ctx = { ...context, i18n: { ...ENGLISH_CLOSURE_LABELS } };
    const cash = { payment_id: 'p1', sale_id: 'S-1', method: 'cash', amount_minor: 1250, taken_at: '2026-09-11T07:30:00.000Z', counted: true };
    const card = { payment_id: 'p2', sale_id: 'S-2', method: 'card', amount_minor: 900, taken_at: '2026-09-11T07:45:00.000Z', counted: false, discarded: true, currency: 'CHF' };
    const lateCards = { lines: [], unknown: [{ order_id: 'o1', payment_id: 'p3', session_id: 's11', closure_number: 11, closed_at: '2026-09-10T17:00:00Z', state: 'failed', hold_released: true, amount_minor: 900 }] };
    const html = (extra: Record<string, unknown> = {}, on: ClosureContext = ctx) => closureReportHtml(makeDocument({ breakdowns: { ...breakdowns, ...extra } }, on), undefined, on);
    const section = (text: string) => parse(text).querySelector('section.outside-session[data-testid="z-outside-session"]')!;
    const cells = (scope: Element) => Array.from(scope.querySelectorAll<HTMLTableRowElement>('tr'), (tr) => Array.from(tr.cells, (cell) => cell.textContent));

    it('lists each payment with its method, time and note after the late cards, in the order of the document', () => {
      const printed = section(html({ late_card_payments: lateCards, taken_outside_session: [cash, card] }));
      expect(printed.previousElementSibling?.className).toBe('late-cards');
      expect(printed.nextElementSibling?.className).toBe('perpetual');
      expect(printed.querySelector('h3')?.textContent).toBe('Taken outside a session');
      expect(cells(printed)).toEqual([
        ['Cash taken outside a session S-1', '€12.50'],
        [`Cash · ${formatClosureDate(cash.taken_at, ctx).datetime} · Counted in this session`],
        ['Payment taken outside a session S-2', '9.00 CHF'],
        [`Card · ${formatClosureDate(card.taken_at, ctx).datetime} · Not counted in this session; The sale was discarded`],
      ]);
      expect(cells(section(html({ taken_outside_session: [card, cash] }))).map(([first]) => first)[0]).toBe('Payment taken outside a session S-2');
    });

    it('changes nothing else on the page, whitespace included', () => {
      const plain = html();
      // The exact join of the page before this section existed.
      expect(plain).toContain('</section>\n  <section class="perpetual">');
      expect(plain).not.toContain('outside-session');
      expect(html({ taken_outside_session: [] })).toBe(plain);
      expect(html({ taken_outside_session: [cash, card] }).replace(/\n {2}<section class="outside-session"[\s\S]*?<\/section>/, '')).toBe(plain);
    });

    it('escapes the sale, the method, the note and the amount', () => {
      const text = html({ taken_outside_session: [{ ...cash, sale_id: '<i>&amp;' }] }, { ...ctx, tenderLabels: { cash: '<b>A&amp;B' },
        formatMoney: (value) => `<u>${value}&amp;`, i18n: { ...ctx.i18n, outside_session_counted: '<s>&amp;' } });
      expect(section(text).querySelector('i, b, u, s')).toBeNull();
      expect(cells(section(text))).toEqual([['Cash taken outside a session <i>&amp;', '<u>12.50&amp;'],
        [`<b>A&amp;B · ${formatClosureDate(cash.taken_at, ctx).datetime} · <s>&amp;`]]);
    });
  });

  it('escapes every value it prints', () => {
    const name = '<img src=x onerror=alert(1)>';
    const address = 'A & B "Ltd"';
    const reason = "<script>alert(1)</script>'";
    const movements = [{ id: 'm1', type: 'paid_out', amountMinor: 500, reason, created_at_gmt: '2026-09-11T10:00:00Z', voided_by: 'v1' }];
    const tax_rates = { vat: { name, net_minor: 16667, tax_minor: 3333, gross_minor: 20000 } };
    const html = closureReportHtml(makeDocument({ breakdowns: { ...breakdowns, movements, tax_rates } }, { ...context, store: { name, address } }));
    const page = parse(html);
    expect(page.querySelector('img')).toBeNull();
    expect(page.querySelector('script')).toBeNull();
    expect(page.querySelector('h1')?.textContent).toBe(name);
    expect(page.querySelector('header p')?.textContent).toBe(address);
    expect(page.querySelector('section.tax-rates tbody tr > :first-child')?.textContent).toBe(name);
    expect(row(page.querySelector('section.movements')!, '10:00 · Paid out')).toBe(`€5.00 · ${reason} · undone`);
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<script');
  });

  describe("the session's counts", () => {
    const movements = [{ id: 'm1', type: 'no_sale', amountMinor: 0, reason: '' }, { id: 'm2', type: 'no_sale', amountMinor: 0, reason: '' },
      { id: 'm3', type: 'no_sale', amountMinor: 0, reason: '', voided_by: '1' }];
    const figures = { ...breakdowns, opened_by_name: 'Kim', transaction_count: 7, refund_count: 2, items_sold: 30, discount_minor: 350, discount_count: 3, movements };
    /** The page as `printClosure` makes it on a register that isn't blind. */
    const print = (b: Record<string, unknown>, ctx: ClosureContext = context) => {
      const frozen = { ...closureRow(), breakdowns: b };
      return reportHtml(buildClosureDocument(frozen, ctx), ctx, { netSalesDisplay: netSalesDisplay(frozen, ctx), counts: closureCounts(frozen) });
    };
    const totals = (html: string) => Array.from(parse(html).querySelectorAll<HTMLTableRowElement>('main > table.rows tr'),
      (tr) => Array.from(tr.cells, (cell) => cell.textContent));

    it('prints every figure the closure holds, in order', () => {
      const html = print({ ...figures, cash_rounding_minor: 2, refunds_tax_unassigned_minor: 85 }, refundContext);
      expect(totals(html)).toEqual([
        ['Register', 'Main register'], ['Opened', at('2026-09-11T08:00:00Z')], ['Opened by', 'Kim'], ['Closed', at('2026-09-11T17:00:00Z')],
        ['Closed by', 'Alex'], ['Sales', '€250.00'], ['Refunds', '€50.00'], ['Discounts', '3 · €3.50'], ['Net sales', '€200.00'],
        ['Cash rounding', '€0.02'], [ENGLISH_CLOSURE_LABELS.refund_tax_unassigned, '€0.85'],
        ['Transactions', '7'], ['Refund count', '2'], ['Items sold', '30'], ['Average sale', '€35.71'], ['Drawer openings', '2'],
      ]);
      expect(parse(html).querySelector('p.approved + p')?.textContent).toBe('Cashiers: Alex');
    });

    it("prints today's page, byte for byte, for an older closure without them", () => {
      const older = { payment_methods: breakdowns.payment_methods, opening_float: breakdowns.opening_float };
      expect(print(older, { ...context, store: { name: 'Test shop' } }).replace(/<style>[^]*<\/style>/, '')).toBe(OLDER_PAGE);
    });

    it('prints 0 transactions and 0 items without an average, and no row for 0 discounts, refunds or drawer openings', () => {
      const labels = totals(print({ ...figures, transaction_count: 0, items_sold: 0, refund_count: 0, discount_minor: 0, discount_count: 0, movements: [movements[2]] }));
      expect(labels.slice(5)).toEqual([['Sales', '€250.00'], ['Refunds', '€50.00'], ['Net sales', '€200.00'], ['Transactions', '0'], ['Items sold', '0']]);
    });

    it('escapes the names', () => {
      const html = print({ ...figures, opened_by_name: '<i>Kim</i>', cashiers: [{ id: '1', name: 'Alex' }, { id: '2', name: '<b>Sam</b>' }] });
      expect(html).toContain('<p class="cashiers">Cashiers: Alex, &lt;b&gt;Sam&lt;/b&gt;</p>');
      expect(html).toContain('<td>&lt;i&gt;Kim&lt;/i&gt;</td>');
    });
  });

  it('is a whole page with print styles and no script', () => {
    const html = closureReportHtml(makeDocument());
    const page = parse(html);
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).toContain('<meta charset="utf-8">');
    expect(page.querySelectorAll('style')).toHaveLength(1);
    expect(page.querySelector('style')?.textContent).toContain('@page');
    expect(page.querySelector('script')).toBeNull();
  });
});

function session(overrides: Partial<RegisterSession> = {}): RegisterSession {
  return {
    id: 's1', register_id: 'register-1', store_key: 'https://shop.test', status: 'open',
    opened_at_gmt: '2026-09-11T08:00:00Z', expected_float_minor: 10000,
    counted_float_minor: 10000, opening_variance_minor: 0, ...overrides,
  };
}

describe('xReportHtml', () => {
  const xContext = { ...context, expected: { cash: 18000, card: 12000 }, breakdowns: { register_name: 'Main register' } };
  const row = (scope: ParentNode, label: string) => Array.from(scope.querySelectorAll('tr'))
    .find((tr) => tr.querySelector('th')?.textContent === label)?.querySelector('td')?.textContent;

  it('prints the store, the register, the opened time, sales so far and the float', () => {
    const page = parse(xReportHtml(buildXReportDocument(session(), xContext), 3));
    expect(page.querySelector('h1')?.textContent).toBe('Test shop');
    expect(page.querySelector('h2')?.textContent).toBe('X-report');
    expect(page.title).toBe('X-report');
    expect(page.querySelector('p.note')?.textContent).toBe('Not a closure. The register stays open.');
    expect(row(page, 'Register')).toBe('Main register');
    expect(row(page, 'Opened')).toBe(formatClosureDate('2026-09-11T08:00:00Z', { timezone: 'UTC', locale: 'en-GB' }).datetime);
    expect(row(page, 'Sales')).toBe('3 sales');
    expect(row(page.querySelector('main > table.rows')!, 'Opening float')).toBeUndefined();
    expect(row(page.querySelector('section.opening-float')!, 'Counted')).toBe('€100.00');
    expect(page.querySelector('main.x-report')).not.toBeNull();
  });

  it('prints the opening float with expected and signed variance when known, otherwise counted alone', () => {
    const current = session({ expected_float_minor: 10000, counted_float_minor: 5000, opening_variance_minor: -5000 });
    const page = parse(xReportHtml(buildXReportDocument(current, xContext), 3));
    const float = page.querySelector('main > table.rows + section.opening-float')!;
    expect(float.querySelector('h3')?.textContent).toBe('Opening float');
    expect(Array.from(float.querySelectorAll('tr'), (tr) => Array.from(tr.cells, (cell) => cell.textContent)))
      .toEqual([['Expected', '€100.00'], ['Counted', '€50.00'], ['Variance', '€-50.00']]);
    const unknown = session({ expected_float_minor: null, counted_float_minor: 5000 });
    const counted = parse(xReportHtml(buildXReportDocument(unknown, xContext), 3));
    expect(Array.from(counted.querySelectorAll<HTMLTableRowElement>('section.opening-float tr'),
      (tr) => Array.from(tr.cells, (cell) => cell.textContent))).toEqual([['Counted', '€50.00']]);
  });

  it('prints expected per tender and no tender count, tender variance or closure number', () => {
    const html = xReportHtml(buildXReportDocument(session(), xContext), 3);
    const page = parse(html);
    const tenders = Array.from(page.querySelectorAll('section.tender'));
    expect(tenders).toHaveLength(2);
    expect(tenders.map((tender) => tender.querySelector('h3')?.textContent)).toEqual(['Cash', 'Card']);
    expect(row(tenders[0], 'Expected')).toBe('€180.00');
    expect(row(tenders[1], 'Expected')).toBe('€120.00');
    for (const tender of tenders) {
      for (const label of ['Counted', 'Variance']) expect(row(tender, label)).toBeUndefined();
    }
    expect(row(page, 'Closed')).toBeUndefined();
    expect(html).not.toContain('Closure #');
  });

  it('says "1 sale" and leaves out an empty register name', () => {
    const page = parse(xReportHtml(buildXReportDocument(session(), { ...xContext, breakdowns: { register_name: '' } }), 1));
    expect(row(page, 'Sales')).toBe('1 sale');
    expect(row(page, 'Register')).toBeUndefined();
  });

  it('escapes the values it prints', () => {
    const name = '<img src=x onerror=alert(1)>';
    const html = xReportHtml(buildXReportDocument(session(), {
      ...xContext, store: { name }, breakdowns: { register_name: '<script>x</script>' },
    }), 3);
    const page = parse(html);
    expect(page.querySelector('img')).toBeNull();
    expect(page.querySelector('script')).toBeNull();
    expect(page.querySelector('h1')?.textContent).toBe(name);
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<script');
  });
});

const handoverInput = {
  session: session(), registerName: 'Main register', cashier: { name: 'Ana' }, openedByName: 'Ben',
  salesCount: 2, expected: { cash: 1500 }, blind: false, context, movements: [],
  outbox: { sales: { pending: 0, rejected: 0, stuck: 0 }, tillUpdates: { pending: 0, rejected: 0, stuck: 0 } },
};

describe('handoverSlipHtml', () => {
  it('prints the hand-over details and expected cash from the document', () => {
    const slip = handoverSlip(handoverInput);
    const page = parse(handoverSlipHtml(slip));
    expect(page.querySelector('main.handover-slip h2')?.textContent).toBe('Hand-over slip');
    expect(page.querySelector('h2 + p')?.textContent).toBe('Drawer handed over · session continues');
    const rows = Array.from(page.querySelectorAll('tr'), (tr) => [tr.cells[0].textContent, tr.cells[1].textContent]);
    expect(rows).toEqual([['Register', 'Main register'], ['Opened', slip.document.closure.opened_at.datetime],
      ['Opened by', 'Ben'], ['Sales', '2 sales'],
      ['Opening float', slip.document.closure.breakdowns.opening_float.counted_display], ['Expected', slip.document.closure.tenders[0].expected_display]]);
    expect(page.querySelector('section.tender h3')?.textContent).toBe('Cash');
    expect(page.querySelector('.warning')).toBeNull();
  });

  it('omits expected figures and tender sections when blind', () => {
    const slip = handoverSlip({ ...handoverInput, blind: true, session: session({ counted: { cash: 1500 } }) });
    expect(slip.document.closure.tenders).toHaveLength(1);
    const page = parse(handoverSlipHtml(slip));
    expect(page.querySelector('section.tender')).toBeNull();
    expect(page.body.textContent).not.toContain('Expected');
  });

  it('warns about unsent sales and till updates', () => {
    const slip = handoverSlip({ ...handoverInput, outbox: { sales: { ...handoverInput.outbox.sales, pending: 1 },
      tillUpdates: { ...handoverInput.outbox.tillUpdates, pending: 3 } } });
    expect(Array.from(parse(handoverSlipHtml(slip)).querySelectorAll('p.warning'), (line) => line.textContent))
      .toEqual(['1 unsent sale', '3 unsent till updates']);
  });

  it('escapes the store and cashier names', () => {
    const slip = handoverSlip({ ...handoverInput, context: { ...context, store: { name: '<b>Shop</b>' } }, cashier: { name: '<b>Ana</b>' } });
    const body = parse(handoverSlipHtml(slip)).body;
    expect(body.querySelector('b')).toBeNull();
    expect(body.querySelector('h1')?.textContent).toBe('<b>Shop</b>');
    expect(body.querySelector('.signatures p')?.textContent).toBe('Handed over by: <b>Ana</b>');
    expect(body.textContent?.split('<b>Ana</b>')).toHaveLength(2);
  });

  const signatures = (page: Document) => Array.from(page.querySelectorAll('.signatures p'), (line) => line.textContent);

  it('has the lines to sign after the figures and warnings, and "Printed" last', () => {
    const page = parse(handoverSlipHtml(handoverSlip({ ...handoverInput, outbox: {
      sales: { ...handoverInput.outbox.sales, pending: 1 }, tillUpdates: { ...handoverInput.outbox.tillUpdates, pending: 3 } } })));
    expect(signatures(page)).toEqual(['Handed over by: Ana', 'Taken over by']);
    expect(Array.from(page.querySelector('main')!.children, (child) => child.className || child.localName))
      .toEqual(['header', 'h2', 'note', 'rows', 'tender', 'warning', 'warning', 'signatures', 'footer']);
  });

  it.each(['', ' '])('leaves no colon when the cashier has no name (%j)', (name) => {
    expect(signatures(parse(handoverSlipHtml(handoverSlip({ ...handoverInput, cashier: { name } })))))
      .toEqual(['Handed over by', 'Taken over by']);
  });

  it.each([
    ['X-report', () => xReportHtml(buildXReportDocument(session(), { ...context, expected: { cash: 1500 } }), 2)],
    ['closing report', () => closureReportHtml(makeDocument())],
  ])('leaves the %s without signatures or their style', (_name, html) => {
    expect(html()).not.toMatch(/signatures|(Handed|Taken) over by/);
  });
});

describe('printHtml', () => {
  afterEach(() => {
    document.getElementById(PRINT_FRAME_ID)?.remove();
    vi.restoreAllMocks();
  });

  it('writes the page into a hidden frame and prints that frame, not the app', async () => {
    const appPrint = vi.spyOn(window, 'print').mockImplementation(() => {});
    const done = printHtml('<!doctype html><html><body><p>Z</p></body></html>');
    const frame = document.getElementById(PRINT_FRAME_ID) as HTMLIFrameElement;
    expect(frame.getAttribute('aria-hidden')).toBe('true');
    const print = vi.spyOn(frame.contentWindow!, 'print').mockImplementation(() => {});
    await done;
    expect(print).toHaveBeenCalledOnce();
    expect(appPrint).not.toHaveBeenCalled();
    expect(frame.contentDocument!.body.textContent).toBe('Z');
  });

  it('a second print replaces the frame', async () => {
    let previous: HTMLIFrameElement | null = null;
    for (const text of ['First', 'Second']) {
      const done = printHtml(`<!doctype html><html><body><p>${text}</p></body></html>`);
      const frame = document.getElementById(PRINT_FRAME_ID) as HTMLIFrameElement;
      expect(frame).not.toBe(previous);
      const print = vi.spyOn(frame.contentWindow!, 'print').mockImplementation(() => {});
      await done;
      expect(print).toHaveBeenCalledOnce();
      expect(document.querySelectorAll(`#${PRINT_FRAME_ID}`)).toHaveLength(1);
      expect(frame.contentDocument!.body.textContent).toBe(text);
      previous = frame;
    }
  });

  it("rejects with the app's message when the browser's print throws", async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const done = printHtml('<!doctype html><html><body>Z</body></html>');
    const frame = document.getElementById(PRINT_FRAME_ID) as HTMLIFrameElement;
    vi.spyOn(frame.contentWindow!, 'print').mockImplementation(() => { throw new Error('boom'); });
    await expect(done).rejects.toThrow(PRINT_FAILED);
  });

  it('prints the X-report with its own title and failure message', async () => {
    const input = { session: session(), expected: { cash: 500 }, salesCount: 0, registerName: 'Main register', openedByName: null, movements: [], context };
    const done = printXReport(input);
    const frame = document.getElementById(PRINT_FRAME_ID) as HTMLIFrameElement;
    expect(frame.title).toBe('X-report');
    const print = vi.spyOn(frame.contentWindow!, 'print').mockImplementation(() => {});
    await done;
    expect(print).toHaveBeenCalledOnce();
    expect(frame.contentDocument!.querySelector('h2')?.textContent).toBe('X-report');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failed = printXReport(input);
    const secondFrame = document.getElementById(PRINT_FRAME_ID) as HTMLIFrameElement;
    vi.spyOn(secondFrame.contentWindow!, 'print').mockImplementation(() => { throw new Error('boom'); });
    await expect(failed).rejects.toThrow(X_PRINT_FAILED);
  });

  it('prints the hand-over slip with its own title and failure message', async () => {
    const done = printHandoverSlip(handoverInput);
    const frame = document.getElementById(PRINT_FRAME_ID) as HTMLIFrameElement;
    expect(frame.title).toBe('Hand-over slip');
    const print = vi.spyOn(frame.contentWindow!, 'print').mockImplementation(() => {});
    await done;
    expect(print).toHaveBeenCalledOnce();
    expect(frame.contentDocument!.querySelector('h2')?.textContent).toBe('Hand-over slip');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failed = printHandoverSlip(handoverInput);
    const secondFrame = document.getElementById(PRINT_FRAME_ID) as HTMLIFrameElement;
    vi.spyOn(secondFrame.contentWindow!, 'print').mockImplementation(() => { throw new Error('boom'); });
    await expect(failed).rejects.toThrow(HANDOVER_PRINT_FAILED);
  });
});

describe('cash paid in and out during the session', () => {
  afterEach(() => { document.getElementById(PRINT_FRAME_ID)?.remove(); });
  const movement = (overrides: Partial<CashMovement> = {}): CashMovement => ({ id: 'm1', session_id: 's1', type: 'paid_in',
    amountMinor: 2000, reason: 'Change', created_at_gmt: '2026-09-11T10:00:00Z', ...overrides });
  const paidOut = movement({ id: 'm2', type: 'paid_out', amountMinor: 500, reason: 'Petty cash', created_at_gmt: '2026-09-11T11:30:00Z' });
  async function printed(print: () => Promise<void>) {
    const done = print();
    const frame = document.getElementById(PRINT_FRAME_ID) as HTMLIFrameElement;
    vi.spyOn(frame.contentWindow!, 'print').mockImplementation(() => {});
    await done;
    return frame.contentDocument!;
  }
  const xReport = (movements: CashMovement[], ctx = context, openedByName: string | null = null) => printed(() => printXReport({
    session: session(), expected: { cash: 1500 }, salesCount: 2, registerName: 'Main register', openedByName, movements, context: ctx }));
  const slip = (movements: CashMovement[], ctx = context, blind = false) => printed(() => printHandoverSlip({ ...handoverInput, blind, movements,
    context: ctx, outbox: { ...handoverInput.outbox, sales: { pending: 1, rejected: 0, stuck: 0 } } }));
  const section = (page: Document) => page.querySelector('section.movements');
  const rows = (page: Document) => Array.from(section(page)?.querySelectorAll('tr') ?? [], (tr) => Array.from(tr.cells, (cell) => cell.textContent));
  const zSection = (movements: CashMovement[]) => section(parse(closureReportHtml(makeDocument({ breakdowns: { ...breakdowns, movements } }))))!.outerHTML;

  describe.each([['X-report', xReport, 'FOOTER'], ['hand-over slip', slip, 'P']] as const)('on the %s', (_name, print, next) => {
    it('prints each one after the tenders, with its time, words and amount', async () => {
      const page = await print([movement(), paidOut]);
      expect(rows(page)).toEqual([['10:00 · Paid in', '€20.00 · Change'], ['11:30 · Paid out', '€5.00 · Petty cash']]);
      expect(section(page)!.querySelector('h3')?.textContent).toBe('Paid in / out');
      expect(section(page)!.previousElementSibling?.className).toBe('tender');
      expect(section(page)!.nextElementSibling?.tagName).toBe(next);
    });

    it.each([
      ['an undone movement and its void row', [{ ...paidOut, voided_by: 'm3' }, movement({ id: 'm3', type: 'void', amountMinor: 500, reason: 'Petty cash', voids: 'm2' })], '· undone'],
      ['a drawer opened without a sale', [movement({ type: 'no_sale', amountMinor: 0, reason: '' })], 'No sale'],
    ])('prints %s as the Z does', async (_case, movements, words) => {
      const html = section(await print(movements))?.outerHTML;
      expect(html).toBe(zSection(movements));
      expect(html).toContain(words);
    });

    it('has no section without movements, or with only those of another session', async () => {
      expect(section(await print([]))).toBeNull();
      expect(section(await print([movement({ session_id: 's0' })]))).toBeNull();
      expect(rows(await print([movement({ session_id: 's0' }), paidOut]))).toEqual([['11:30 · Paid out', '€5.00 · Petty cash']]);
    });

    it('prints a currency without decimals as it is', async () => {
      const yen = { ...context, currency: 'JPY', exponent: 0, formatMoney: (value: string) => `¥${value}` };
      expect(rows(await print([movement({ amountMinor: 500 })], yen))).toEqual([['10:00 · Paid in', '¥500 · Change']]);
    });

    it('escapes the reason', async () => {
      const page = await print([movement({ reason: '<b>x</b>' })]);
      expect(page.querySelector('b')).toBeNull();
      expect(rows(page)).toEqual([['10:00 · Paid in', '€20.00 · <b>x</b>']]);
    });
  });

  describe('in the order they were entered', () => {
    const at = (reason: string, created_at_gmt?: string) => movement({ id: reason, reason, created_at_gmt });
    const oldest = at('oldest', '2026-09-11T09:00:00.100Z');
    const middle = at('middle', '2026-09-11T09:00:00.900Z');
    const newest = at('newest', '2026-09-11T12:00:00.000Z');
    const closure = async (movements: CashMovement[]) => parse(closureReportHtml(makeDocument({ breakdowns: { ...breakdowns, movements } })));
    const reasons = (page: Document) => rows(page).map(([, value]) => value!.split(' · ')[1]);

    it.each([['X-report', xReport], ['hand-over slip', slip], ['closure', closure]] as const)('prints the oldest first on the %s', async (_name, print) => {
      const given = [newest, oldest, middle];
      expect(reasons(await print(given))).toEqual(['oldest', 'middle', 'newest']);
      expect(given).toEqual([newest, oldest, middle]);
      const [b, a] = [at('b', oldest.created_at_gmt), at('a', oldest.created_at_gmt)];
      expect(reasons(await print([middle, b, a, at('no time')]))).toEqual(['no time', 'b', 'a', 'middle']);
    });

    it("leaves the document's own movements as they were", () => {
      const doc = makeDocument({ breakdowns: { ...breakdowns, movements: [newest, oldest, middle] } });
      closureReportHtml(doc);
      expect(doc.closure.breakdowns.movements.map(({ id }) => id)).toEqual(['newest', 'oldest', 'middle']);
    });
  });

  it('breaks a long value without spaces, and keeps room for an amount', async () => {
    const rule = /th \+ td:last-child, td:only-child \{ overflow-wrap: anywhere; min-width: 6\.5em \}/;
    for (const page of [await xReport([]), await slip([]), parse(closureReportHtml(makeDocument()))]) {
      expect(page.querySelector('style')!.textContent).toMatch(rule);
    }
  });

  it('stays off a blind hand-over slip', async () => {
    expect(section(await slip([movement(), paidOut], context, true))).toBeNull();
  });

  it('the X-report names who opened after the opened time, and has no row when unknown', async () => {
    const labels = (page: Document) => Array.from(page.querySelectorAll('main > table.rows th'), (th) => th.textContent);
    const page = await xReport([], context, '<b>Ben</b>');
    expect(labels(page)).toEqual(['Register', 'Opened', 'Opened by', 'Sales']);
    expect(page.querySelectorAll('main > table.rows td')[2].textContent).toBe('<b>Ben</b>');
    expect(labels(await xReport([]))).toEqual(['Register', 'Opened', 'Sales']);
  });
});

function figures(overrides: Partial<SalesFigures> = {}): SalesFigures {
  const margin = { costedNetMinor: 0, costMinor: 0, profitMinor: 0, marginPct: null, missingLines: 0, missingQuantity: 0 };
  return {
    range: { from: '2026-09-11', to: '2026-09-11' },
    totals: { grossMinor: 24000, netMinor: 20000, taxMinor: 4000, discountMinor: 1500, refundsMinor: 2500, embeddedRefundsMinor: 0, roundingMinor: 0, refundBasis: 'dated',
      grossAfterRefundsMinor: 21500,
      orderCount: 6, averageMinor: 4000, items: 11, margin },
    payments: { rows: [{ method: 'cash', label: 'Cash', amountMinor: 14000, orders: 4 },
      { method: 'card', label: 'Card', amountMinor: 7500, orders: 2 }], takenMinor: 21500 },
    products: [], categories: [],
    taxes: [{ key: 'vat-20', ratePpm: 200000, label: 'VAT 20%', taxMinor: 3900, netMinor: 19500 }],
    refunds: { count: 2, amountMinor: 2500, orders: 2 },
    series: [],
    whereSold: { channel: [] }, cashiers: [], brands: [],
    ...overrides,
  };
}

describe('salesSummaryHtml', () => {
  const summary = (overrides: Partial<SalesSummaryInput> = {}) => parse(salesSummaryHtml({
    figures: figures(), context, period: 'Today', scope: 'All registers · All orders', notSentCount: 0, ...overrides,
  }));
  const cells = (scope: ParentNode, label: string) => {
    const tr = Array.from(scope.querySelectorAll('tr')).find((r) => r.querySelector('th')?.textContent === label);
    return tr ? Array.from(tr.querySelectorAll('td')).map((td) => td.textContent) : undefined;
  };
  const section = (page: Document, label: string) => Array.from(page.querySelectorAll('section'))
    .find((s) => s.querySelector('h3')?.textContent === label);

  it('prints the title, store, period, scope and the Sales group with its Total sales', () => {
    const page = summary();
    expect(page.title).toBe('Sales summary');
    expect(page.querySelector('main.sales-summary h2')?.textContent).toBe('Sales summary');
    expect(page.querySelector('h1')?.textContent).toBe('Test shop');
    expect(page.querySelector('header p')?.textContent).toBe('1 High Street');
    expect(page.querySelector('p.period')?.textContent).toBe('Today');
    expect(page.querySelector('p.scope')?.textContent).toBe('All registers · All orders');
    const sales = section(page, 'Sales')!;
    expect(Array.from(sales.querySelectorAll('tbody th')).map((th) => th.textContent))
      .toEqual(['Orders', 'Net sales', 'Tax', 'Refunded', 'Discounts']);
    expect(cells(sales, 'Orders')).toEqual(['6', '']);
    expect(cells(sales, 'Net sales')).toEqual(['', '€200.00']);
    expect(cells(sales, 'Tax')).toEqual(['', '€40.00']);
    expect(cells(sales, 'Refunded')).toEqual(['2', '€-25.00']);
    expect(cells(sales, 'Discounts')).toEqual(['', '€15.00']);
    expect(cells(sales.querySelector('tfoot')!, 'Total sales')).toEqual(['', '€240.00']);
    expect(page.querySelector('footer')?.textContent).toBe(`Printed ${formatClosureDate(context.printedAt, context).datetime}`);
  });

  it('prints payment methods, taxes, orders and the closing Total sales row', () => {
    const page = summary();
    const payments = section(page, 'Payment Methods')!;
    expect(cells(payments, 'Cash')).toEqual(['', '€140.00']);
    expect(cells(payments, 'Card')).toEqual(['', '€75.00']);
    expect(cells(payments.querySelector('tfoot')!, 'Taken')).toEqual(['', '€215.00']);
    const taxes = section(page, 'Taxes')!;
    expect(cells(taxes, 'VAT 20%')).toEqual(['', '€39.00']);
    expect(cells(taxes.querySelector('tfoot')!, 'Tax collected')).toEqual(['', '€39.00']);
    const orders = section(page, 'Orders')!;
    expect(cells(orders, 'Items sold')).toEqual(['11', '']);
    expect(cells(orders, 'Average order')).toEqual(['', '€40.00']);
    expect(cells(page.querySelector('table.total')!, 'Total sales')).toEqual(['6', '€240.00']);
    expect(page.querySelector('table.total')!.compareDocumentPosition(section(page, 'Orders')!) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
  });

  it('prints register and cashier rows in the supplied order between Taxes and Orders', () => {
    const registers = [{ label: 'Back', orderCount: 2, grossMinor: 4000 }, { label: '<b>Front</b>', orderCount: 4, grossMinor: 20000 }];
    const cashiers = [{ label: 'Ben', orderCount: 3, grossMinor: 10000 }, { label: 'Ana', orderCount: 3, grossMinor: 14000 }];
    const page = summary({ registers, cashiers });
    expect(Array.from(page.querySelectorAll('h3'), (heading) => heading.textContent))
      .toEqual(['Sales', 'Payment Methods', 'Taxes', 'Registers', 'Cashiers', 'Orders']);
    const rows = (label: string) => Array.from(section(page, label)!.querySelectorAll('tr'), (row) =>
      Array.from(row.cells, (cell) => cell.textContent));
    expect(rows('Registers')).toEqual([['Back', '2', '€40.00'], ['<b>Front</b>', '4', '€200.00']]);
    expect(rows('Cashiers')).toEqual([['Ben', '3', '€100.00'], ['Ana', '3', '€140.00']]);
    expect(section(page, 'Registers')!.querySelector('b')).toBeNull();
  });

  it('omits groups with only one register or cashier', () => {
    const page = summary({ registers: [{ label: 'Front', orderCount: 6, grossMinor: 24000 }],
      cashiers: [{ label: 'Ana', orderCount: 6, grossMinor: 24000 }] });
    expect(section(page, 'Registers')).toBeUndefined();
    expect(section(page, 'Cashiers')).toBeUndefined();
  });

  it('leaves out Refunded and Taxes when there are none, and warns about unsent sales only when there are some', () => {
    const page = summary({ figures: figures({ refunds: { count: 0, amountMinor: 0, orders: 0 }, taxes: [] }) });
    expect(cells(section(page, 'Sales')!, 'Refunded')).toBeUndefined();
    expect(section(page, 'Taxes')).toBeUndefined();
    expect(page.querySelector('p.warning')).toBeNull();
    expect(summary({ notSentCount: 1 }).querySelector('p.warning')?.textContent).toBe('1 sale not sent yet');
    expect(summary({ notSentCount: 3 }).querySelector('p.warning')?.textContent).toBe('3 sales not sent yet');
  });

  it('prints the refunds note as a warning when given, and nothing extra without one', () => {
    const input: SalesSummaryInput = { figures: figures({ refunds: { count: 0, amountMinor: 0, orders: 0 } }), context,
      period: 'Today', scope: 'All registers · All orders', notSentCount: 1 };
    const note = "Refunds couldn't be read from the store, so the <b>Refunded</b> figure may be short.";
    const html = salesSummaryHtml({ ...input, refundsNote: note });
    expect(Array.from(parse(html).querySelectorAll('p.warning')).map((p) => p.textContent)).toEqual(['1 sale not sent yet', note]);
    expect(html).not.toContain('<b>');
    // The note is the only difference: without it the page is exactly the page as it was.
    const plain = salesSummaryHtml(input);
    expect(html.replace(`\n  <p class="warning">${note.replace(/'/g, '&#39;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>`, ''))
      .toBe(plain);
    expect(salesSummaryHtml({ ...input, refundsNote: '' })).toBe(plain);
    expect(parse(plain).querySelectorAll('p.warning')).toHaveLength(1);
  });

  it('escapes the labels it prints', () => {
    const rows = [{ method: 'gift', label: '<b>Gift</b>', amountMinor: 100, orders: 1 }];
    const html = salesSummaryHtml({ figures: figures({ payments: { rows, takenMinor: 100 } }), context,
      period: 'Today', scope: '<i>x</i>', notSentCount: 0 });
    const page = parse(html);
    expect(page.querySelector('b')).toBeNull();
    expect(page.querySelector('i')).toBeNull();
    expect(cells(section(page, 'Payment Methods')!, '<b>Gift</b>')).toEqual(['', '€1.00']);
    expect(html).not.toContain('<b>');
  });
});

describe('the tables of three and four columns on 80 mm paper', () => {
  const closing = parse(closureReportHtml(makeDocument()));
  const sales = parse(salesSummaryHtml({ figures: figures(), context, period: 'Today', scope: 'All registers · All orders', notSentCount: 0 }));
  /** The style's rules that set `property` on the element, by their selector and value. */
  const rulesFor = (element: Element, property: string) => Array.from(element.ownerDocument.querySelector('style')!.textContent!
    .matchAll(/([^{}]+)\{([^{}]*)\}/g)).filter(([, selector]) => !selector.includes('@') && element.matches(selector.trim()))
    .flatMap(([, , body]) => body.split(';').map((rule) => rule.trim().split(/:\s*/)))
    .filter(([name]) => name === property).map(([, value]) => value);

  it('sets the tax-rate table at 9pt and leaves the other tables as they were', () => {
    expect(rulesFor(closing.querySelector('.tax-rates table')!, 'font-size')).toEqual(['9pt']);
    for (const table of [closing.querySelector('.tender table')!, sales.querySelector('table')!]) expect(rulesFor(table, 'font-size')).toEqual([]);
  });

  it('breaks a long name, also in the line of the register and the cashier, but no head', () => {
    const names = [...Array.from(closing.querySelectorAll('.tax-rates tbody th')), ...Array.from(sales.querySelectorAll('th, .scope'))];
    expect(names.length).toBeGreaterThan(10);
    for (const name of names) expect(rulesFor(name, 'overflow-wrap')).toEqual(['anywhere']);
    for (const head of Array.from(closing.querySelectorAll('.tax-rates thead th'))) expect(rulesFor(head, 'overflow-wrap')).toEqual([]);
  });

  it('never breaks an amount', () => {
    const amounts = [...Array.from(closing.querySelectorAll('.tax-rates td')), ...Array.from(sales.querySelectorAll('td'))];
    expect(amounts.length).toBeGreaterThan(10);
    for (const amount of amounts) {
      expect(rulesFor(amount, 'white-space')).toEqual(['nowrap']);
      for (const property of ['overflow-wrap', 'word-break', 'line-break']) expect(rulesFor(amount, property)).toEqual([]);
    }
  });
});

describe('printSalesSummary', () => {
  afterEach(() => {
    document.getElementById(PRINT_FRAME_ID)?.remove();
    vi.restoreAllMocks();
  });

  it('prints the summary in the frame with its own title and failure message', async () => {
    const input = { figures: figures(), context, period: 'Today', scope: 'All registers · All orders', notSentCount: 0 };
    const done = printSalesSummary(input);
    const frame = document.getElementById(PRINT_FRAME_ID) as HTMLIFrameElement;
    expect(frame.title).toBe('Sales summary');
    const print = vi.spyOn(frame.contentWindow!, 'print').mockImplementation(() => {});
    await done;
    expect(print).toHaveBeenCalledOnce();
    expect(frame.contentDocument!.querySelector('h2')?.textContent).toBe('Sales summary');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failed = printSalesSummary(input);
    const secondFrame = document.getElementById(PRINT_FRAME_ID) as HTMLIFrameElement;
    vi.spyOn(secondFrame.contentWindow!, 'print').mockImplementation(() => { throw new Error('boom'); });
    await expect(failed).rejects.toThrow(SUMMARY_PRINT_FAILED);
  });
});

describe("the store's address", () => {
  const store = { name: 'Test shop', address: 'Street 1\n<b>2nd floor</b>\n\n1165 Copenhagen\nDK\n+45 1234' };
  const many = { ...context, store };
  it.each([
    ['Z report', () => closureReportHtml(makeDocument({}, many), undefined, many)],
    ['X-report', () => xReportHtml(buildXReportDocument(session(), { ...many, expected: { cash: 18000 } }), 3)],
    ['hand-over slip', () => handoverSlipHtml(handoverSlip({ ...handoverInput, context: many }))],
    ['sales summary', () => salesSummaryHtml({ figures: figures(), context: many, period: 'Today', scope: 'All', notSentCount: 0 })],
  ])('prints each line on its own on the %s, without the empty one', (_name, html) => {
    expect(html()).toContain('<header><h1>Test shop</h1><p>Street 1</p><p>&lt;b&gt;2nd floor&lt;/b&gt;</p>'
      + '<p>1165 Copenhagen</p><p>DK</p><p>+45 1234</p></header>');
  });
});
