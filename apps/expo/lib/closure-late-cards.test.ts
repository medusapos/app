import { describe, expect, it } from 'vitest';
import {
  buildClosureDocument, ENGLISH_CLOSURE_LABELS, formatClosureDate, LATE_CARD_PAYMENTS_NOTE, lateCardUnknownNote, type Closure, type ClosureContext,
} from '@tallyui/pos';
import { carriedCardRows, lateCardSection } from './closure-late-cards';

const CLOSED_AT = '2026-09-10T17:00:00Z';
const context: ClosureContext = {
  currency: 'EUR', exponent: 2, timezone: 'UTC', locale: 'en-GB', store: { name: 'Test shop' }, printedAt: '2026-09-11T17:05:00Z',
  i18n: { ...ENGLISH_CLOSURE_LABELS }, formatMoney: (value) => `€${value}`,
};
const date = formatClosureDate(CLOSED_AT, context).datetime;

/** The real document of a closure that stored these breakdowns. */
function documentOf(breakdowns: Closure['breakdowns']) {
  return buildClosureDocument({
    id: 'closure-13', session_id: 'session-13', register_id: 'register-1', number: 13,
    opened_at: '2026-09-11T08:00:00Z', closed_at: '2026-09-11T17:00:00Z',
    till_expected: {}, expected: {}, counted: {}, variance: {},
    period_sales_total_minor: 0, period_refunds_total_minor: 0, perpetual_sales_total_minor: 0, perpetual_refunds_total_minor: 0,
    unsynced_count: 0, unsynced_total_minor: 0, software_version: 'test', breakdowns,
    order_ids: [], movement_ids: [], print_count: 0,
  }, context).closure;
}
// The stored shape of TallyUI's `lateCardPayments`.
const card = (overrides: Record<string, unknown> = {}) => ({
  order_id: 'order-1', payment_id: 'payment-1', session_id: 'session-12', closure_number: 12, closed_at: CLOSED_AT,
  method: 'card', state: 'captured', amount_minor: 2400, ...overrides,
});
const late = (overrides: Record<string, unknown>, ctx = context) =>
  lateCardSection(documentOf({ late_card_payments: { lines: [], in_minor: 0, out_minor: 0, net_minor: 0, sale_count: 0, tax_rates: [], ...overrides } }), ctx);
const ADDS_SALE = 'Counts this sale and its tax in the totals of this list.';
const REMOVES_SALE = 'Takes this sale and its tax off the totals of this list.';
const carried = (rows: Record<string, unknown>[]) => carriedCardRows(documentOf({ cards_to_check: { count: 3, amount_minor: 5000,
  carried: rows.map((row, i) => ({ order_id: `order-${i}`, payment_id: `payment-${i}`, session_id: 'session-12', amount_minor: 1500, ...row })) } }));

describe('lateCardSection', () => {
  it('is undefined for a closure without late card payments', () => {
    expect(lateCardSection(documentOf({}), context)).toBeUndefined();
    expect(lateCardSection(documentOf({ late_card_payments: { lines: [], unknown: [] } }), context)).toBeUndefined();
  });

  it('names a confirmed payment with its session and date, then the totals', () => {
    expect(late({ lines: [card({ sale_count: 1 })], in_minor: 2400, net_minor: 2400, sale_count: 1,
      tax_rates: [{ rate_ppm: 200000, net_minor: 2000, tax_minor: 400 }] })).toEqual({
      title: 'Card payments decided after their session closed', note: LATE_CARD_PAYMENTS_NOTE,
      lines: [{ label: `Confirmed · session #12, ${date}`, value: '€24.00', note: ADDS_SALE }],
      totals: [{ label: 'Added', value: '€24.00' }, { label: 'Net change', value: '€24.00' }, { label: 'Sales', value: '+1' },
        { label: 'Tax 20% on €20.00', value: '€4.00' }],
      unknown: [],
    });
  });

  it('tells a payment not taken from one whose hold is still open, and shows what came off', () => {
    const section = late({ lines: [card({ state: 'failed', hold_released: true, amount_minor: -2400, sale_count: -1 }),
      card({ payment_id: 'payment-2', state: 'failed', hold_released: false, amount_minor: -1000 })],
      out_minor: 3400, net_minor: -3400, sale_count: -1 })!;
    expect(section.lines).toEqual([{ label: `Not taken · session #12, ${date}`, value: '€-24.00', note: REMOVES_SALE },
      { label: `Not taken, hold still open · session #12, ${date}`, value: '€-10.00' }]);
    expect(section.totals).toEqual([{ label: 'Taken off', value: '€-34.00' }, { label: 'Net change', value: '€-34.00' }, { label: 'Sales', value: '-1' }]);
  });

  it('says which way a line moves the sale and its tax, also at 0, and nothing without a sale count of 1 or -1', () => {
    const notes = [card({ sale_count: 1 }), card({ sale_count: 1, amount_minor: 0 }), card({ sale_count: -1 }), card(), card({ sale_count: 0 }), card({ sale_count: 2 })]
      .map((line) => late({ lines: [line] })!.lines[0].note);
    expect(notes).toEqual([ADDS_SALE, ADDS_SALE, REMOVES_SALE, undefined, undefined, undefined]);
    // The document drops any other count; one that reached the section would still say nothing.
    const { late_card_payments } = documentOf({ late_card_payments: { lines: [card({ sale_count: 1 })] } });
    const odd = { ...late_card_payments!, lines: [2, 0].flatMap((sale_count) => late_card_payments!.lines.map((line) => ({ ...line, sale_count }))) };
    expect(lateCardSection({ late_card_payments: odd }, context)!.lines.map((line) => line.note)).toEqual([undefined, undefined]);
  });

  it('has no Taken off row when nothing came off or the closure does not say', () => {
    for (const out_minor of [0, undefined]) {
      expect(late({ lines: [card()], out_minor })!.totals.map(({ label }) => label)).not.toContain('Taken off');
    }
  });

  it('writes the tax rate in the locale of the closure', () => {
    const label = (rate_ppm: number, locale: string) => late({ lines: [card()], tax_rates: [{ rate_ppm, net_minor: 2000, tax_minor: 110 }] },
      { ...context, locale })!.totals.at(-1)!.label;
    expect(label(55000, 'de-DE')).toBe('Tax 5,5% on €20.00');
    expect(label(55000, 'en-GB')).toBe('Tax 5.5% on €20.00');
    expect(label(88750, 'de-DE')).toBe('Tax 8,875% on €20.00');
    expect(label(81234, 'en-GB')).toBe('Tax 8.1234% on €20.00');
    expect(label(200000, 'de-DE')).toBe('Tax 20% on €20.00');
  });

  it('leaves no comma or empty date when the closing date is absent', () => {
    expect(late({ lines: [card({ closed_at: undefined })] })!.lines[0].label).toBe('Confirmed · session #12');
  });

  it('keeps a line of 0 that only carries a sale and its tax', () => {
    const section = late({ lines: [card({ amount_minor: 0, sale_count: -1 })], sale_count: -1,
      tax_rates: [{ rate_ppm: 55000, net_minor: -2000, tax_minor: -110 }] })!;
    expect(section.lines).toEqual([{ label: `Confirmed · session #12, ${date}`, value: '€0.00', note: REMOVES_SALE }]);
    expect(section.totals).toEqual([{ label: 'Net change', value: '€0.00' }, { label: 'Sales', value: '-1' },
      { label: 'Tax 5.5% on €-20.00', value: '€-1.10' }]);
  });

  it('shows Sales as 0 and leaves out the totals the closure does not have', () => {
    expect(late({ lines: [card()] })!.totals).toEqual([{ label: 'Net change', value: '€0.00' }, { label: 'Sales', value: '0' }]);
    expect(lateCardSection(documentOf({ late_card_payments: { lines: [card()] } }), context)!.totals).toEqual([]);
  });

  it('gives unknown payments their own note and no totals', () => {
    const section = late({ unknown: [card(), card({ payment_id: 'payment-2', closure_number: 11, closed_at: undefined, amount_minor: 900 })],
      tax_rates: [{ rate_ppm: 200000, net_minor: 0, tax_minor: 0 }] })!;
    expect(section).toMatchObject({ lines: [], totals: [], note: LATE_CARD_PAYMENTS_NOTE });
    expect(section.unknown).toEqual([
      { label: `Confirmed · session #12, ${date}`, value: '€24.00', note: lateCardUnknownNote(12) },
      { label: 'Confirmed · session #11', value: '€9.00', note: lateCardUnknownNote(11) },
    ]);
  });

  it('shows a tax code only on rates that share a percentage', () => {
    const section = late({ lines: [card()], tax_rates: [
      { rate_ppm: 100000, code: 'food', net_minor: 1000, tax_minor: 100 },
      { rate_ppm: 200000, code: 'a', net_minor: 500, tax_minor: 100 },
      { rate_ppm: 200000, code: 'b', net_minor: 300, tax_minor: 60 },
    ] })!;
    expect(section.totals.slice(2)).toEqual([{ label: 'Tax 10% on €10.00', value: '€1.00' },
      { label: 'Tax 20% (a) on €5.00', value: '€1.00' }, { label: 'Tax 20% (b) on €3.00', value: '€0.60' }]);
  });
});

describe('carriedCardRows', () => {
  it('has no rows without carried cards', () => {
    expect(carriedCardRows(documentOf({}))).toEqual([]);
    expect(carriedCardRows(documentOf({ cards_to_check: { count: 1, amount_minor: 1500 } }))).toEqual([]);
  });

  it('names the session each carried card came from, as far as the closure knows it', () => {
    expect(carried([{ closure_number: 12, closed_at: CLOSED_AT }, { closure_number: 11, amount_minor: 700 }, { closed_at: CLOSED_AT }])).toEqual([
      { label: `Of these, session #12, ${date}`, value: '€15.00' },
      { label: 'Of these, session #11', value: '€7.00' },
      { label: 'Of these, from an earlier session', value: '€15.00' },
    ]);
  });
});
