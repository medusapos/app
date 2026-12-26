import { ENGLISH_CLOSURE_LABELS, type ClosureContext } from '@tallyui/pos';
import type { ClosureDocument } from './closure-print';

type Z = ClosureDocument['closure'];
type LateCards = NonNullable<Z['late_card_payments']>;
export type LateCardRow = { label: string; value: string; note?: string };
export type LateCardSection = {
  title: string; note: string; lines: LateCardRow[]; totals: LateCardRow[]; unknown: (LateCardRow & { note: string })[];
};

// The printed Z and the "Last closure" sheet both show these rows, so their words are only here. Every amount is the
// document's own text, but for "Taken off": the document has it unsigned, so it is negated here and formatted by the
// closure's own context. Nothing is added up.

// TallyUI's `closure_sheet.late_card_add_sale` and `closure_sheet.late_card_remove_sale`, word for word.
const saleNote = (count: number | undefined) => (count === 1 ? 'Counts this sale and its tax in the totals of this list.'
  : count === -1 ? 'Takes this sale and its tax off the totals of this list.' : undefined);

const sessionLabel = (start: string, number: number, closedAt: Record<string, string>) =>
  `${start}session #${number}${closedAt.datetime ? `, ${closedAt.datetime}` : ''}`;

/** The cards to check that came from an earlier session, one row each. */
export function carriedCardRows(z: Pick<Z, 'cards_to_check'>): LateCardRow[] {
  return (z.cards_to_check?.carried ?? []).map(({ closure_number, closed_at, amount_display }) => ({
    label: closure_number === null ? 'Of these, from an earlier session' : sessionLabel('Of these, ', closure_number, closed_at),
    value: amount_display,
  }));
}

function totalRows(late: LateCards, context: ClosureContext): LateCardRow[] {
  const { in_display: added, out_display: takenOff, net_display: net, sale_count: sales, tax_rates: rates } = late;
  return [
    ...(added !== undefined && Number(late.in) !== 0 ? [{ label: ENGLISH_CLOSURE_LABELS.late_card_in, value: added }] : []),
    ...(takenOff !== undefined && Number(late.out) !== 0 ? [{ label: ENGLISH_CLOSURE_LABELS.late_card_out, value: context.formatMoney(`-${late.out}`) }] : []),
    ...(net !== undefined ? [{ label: ENGLISH_CLOSURE_LABELS.late_card_net, value: net }] : []),
    ...(sales !== undefined ? [{ label: 'Sales', value: `${sales > 0 ? '+' : ''}${sales}` }] : []),
    ...rates.map(({ rate, code, net_display, tax_display }) => {
      const shared = rates.filter((other) => other.rate === rate).length > 1;
      const percent = Number(rate).toLocaleString(context.locale, { maximumFractionDigits: 4 });
      return { label: `Tax ${percent}%${shared && code ? ` (${code})` : ''} on ${net_display}`, value: tax_display };
    }),
  ];
}

/** The card payments decided after their session closed, or `undefined` when the closure has none. */
export function lateCardSection(z: Pick<Z, 'late_card_payments'>, context: ClosureContext): LateCardSection | undefined {
  const late = z.late_card_payments;
  if (!late) return undefined;
  const cardRow = (card: LateCards['lines'][number] | LateCards['unknown'][number]) =>
    ({ label: sessionLabel(`${card.name} · `, card.closure_number, card.closed_at), value: card.amount_display });
  return {
    title: late.name, note: late.note, lines: late.lines.map((card) => ({ ...cardRow(card), note: saleNote(card.sale_count) })),
    // The totals are the lines' own: an unknown payment is in none of them.
    totals: late.lines.length ? totalRows(late, context) : [],
    unknown: late.unknown.map((card) => ({ ...cardRow(card), note: card.note })),
  };
}
