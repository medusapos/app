// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { buildClosureDocument, formatClosureDate, LATE_CARD_PAYMENTS_NOTE, lateCardUnknownNote, LATE_REFUND_NOTE, REFUND_TAX_NOTE, TAX_STORE_PAID_NOTE, type Closure } from '@tallyui/pos';
import { PortalHost } from '@tallyui/primitives';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RegisterGate } from '../components/register';
import { closureContext } from '../components/register-close';
import { useRegister, type RegisterContextValue } from '../lib/register-context';
import { openRegisterFixture, OPEN_SESSION } from './register-fixture';

vi.mock('expo-localization', () => ({ getCalendars: () => [{ uses24hourClock: null }], getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('../lib/register-context', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/register-context')>(), useRegister: vi.fn(),
}));
vi.mock('../lib/session-context', () => ({ useSession: () => ({ session: null }) }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: () => ({ orders: null }) }));

function closure(tender = 'cash'): Closure {
  return {
    id: 'closure-7', session_id: 'session-7', register_id: 'register-1', number: 7,
    opened_at: '2026-09-11T08:00:00Z', closed_at: '2026-09-11T16:00:00Z',
    till_expected: { [tender]: 14000 }, expected: { [tender]: 14000 }, counted: { [tender]: 15000 }, variance: { [tender]: 1000 },
    period_sales_total_minor: 0, period_refunds_total_minor: 0, perpetual_sales_total_minor: 0, perpetual_refunds_total_minor: 0,
    unsynced_count: 0, unsynced_total_minor: 0, software_version: 'test', breakdowns: {},
    order_ids: [], movement_ids: [], print_count: 0,
  };
}

function mount(overrides: Partial<RegisterContextValue['register']> = {}) {
  const fixture = openRegisterFixture();
  const register = {
    ...fixture.register, session: null, loading: false, lastClosure: closure(), ...overrides,
  };
  vi.mocked(useRegister).mockReturnValue({ ...fixture, register });
  const Gate = () => <>
    <RegisterGate currency="EUR" online refused={null} cartEmpty openSaleCount={0} focus={{ key: 0, handled: { current: 0 } }}>
      <span>Cart</span>
    </RegisterGate>
    <PortalHost />
  </>;
  const { rerender } = render(<Gate />);
  return (session: typeof register.session) => {
    vi.mocked(useRegister).mockReturnValue({ ...fixture, register: { ...register, session } });
    rerender(<Gate />);
  };
}

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('the last closure row on the Open register card', () => {
  it('shows the closure number and formatted counted cash', () => {
    mount();
    expect(screen.getAllByTestId('open-register-last-closure')).toHaveLength(1);
    const row = screen.getByTestId('open-register-last-closure');
    expect(within(row).getByText('Last closure')).toBeTruthy();
    expect(row.textContent).toContain('Closure 7');
    expect(row.textContent).toContain('€150.00');
  });

  it('shows just the closure number without a cash tender', () => {
    mount({ lastClosure: closure('card') });
    const text = screen.getByTestId('open-register-last-closure').textContent;
    expect(text).toContain('Closure 7');
    expect(text).not.toContain('€');
  });

  it('hides the row when there is no last closure', () => {
    const { lastClosure } = openRegisterFixture().register;
    expect(lastClosure).toBeNull();
    mount({ lastClosure });
    expect(screen.queryByTestId('open-register-last-closure')).toBeNull();
  });

  it('shows the row as plain text while the closure needs approval', () => {
    mount({ approvalNeeded: { closureId: 'closure-7', sessionId: 'session-7', variance: { cash: 1000 },
      code: 'register_approval_invalid', liveAtStore: false } });
    const row = screen.getByTestId('open-register-last-closure');
    expect(row.getAttribute('role')).not.toBe('button');
    expect(within(row).queryByRole('button')).toBeNull();
    fireEvent.click(row);
    expect(screen.queryByTestId('last-closure-counted-cash')).toBeNull();
  });

  it('opens the last closure sheet when pressed', async () => {
    mount();
    expect(screen.queryByTestId('last-closure-counted-cash')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Last closure/ }));
    expect((await screen.findByTestId('last-closure-counted-cash')).textContent).toBe('€150.00');
  });

  const sessionClosure = { ...closure(), period_sales_total_minor: 10003, breakdowns: {
    transaction_count: 4, items_sold: 9, discount_minor: 350, discount_count: 2,
    cashiers: [{ id: '1', name: 'Alex' }, { id: '2', name: 'Sam' }],
    movements: [
      { id: 'm1', type: 'no_sale', amountMinor: 0, reason: '' },
      { id: 'm2', type: 'no_sale', amountMinor: 0, reason: '', voided_by: '1' },
      { id: 'm3', type: 'paid_in', amountMinor: 500, reason: 'float' },
    ],
  } };

  it('shows the frozen Session figures, rounding the average and counting only unvoided no sales', async () => {
    mount({ lastClosure: sessionClosure });
    fireEvent.click(screen.getByRole('button', { name: /Last closure/ }));
    const session = within(await screen.findByTestId('last-closure-session'));
    expect(session.getByText('Session')).toBeTruthy();
    expect(session.getByTestId('last-closure-session-cashiers').textContent).toBe('Alex, Sam');
    expect(session.getByTestId('last-closure-session-sales').textContent).toBe('4');
    expect(session.getByTestId('last-closure-session-items-sold').textContent).toBe('9');
    expect(session.getByTestId('last-closure-session-discounts').textContent).toBe('2 · €3.50');
    expect(session.getByTestId('last-closure-session-average-sale').textContent).toBe('€25.01');
    expect(session.getByTestId('last-closure-session-no-sale').textContent).toBe('1');
  });

  it('shows zero sales without an average sale', async () => {
    mount({ lastClosure: { ...closure(), breakdowns: { transaction_count: 0 } } });
    fireEvent.click(screen.getByRole('button', { name: /Last closure/ }));
    expect((await screen.findByTestId('last-closure-session-sales')).textContent).toBe('0');
    expect(screen.queryByTestId('last-closure-session-average-sale')).toBeNull();
  });

  it('omits Session when the closure has no session figures', async () => {
    mount();
    fireEvent.click(screen.getByRole('button', { name: /Last closure/ }));
    expect(await screen.findByTestId('last-closure-counted-cash')).toBeTruthy();
    expect(screen.queryByTestId('last-closure-session')).toBeNull();
  });

  it('omits Session on a blind register', async () => {
    mount({ lastClosure: sessionClosure, blind: true });
    fireEvent.click(screen.getByRole('button', { name: /Last closure/ }));
    expect(await screen.findByTestId('last-closure-counted-cash')).toBeTruthy();
    expect(screen.queryByTestId('last-closure-session')).toBeNull();
  });

  it('shows late refunds, cards to check and refund tax lines on the sheet as the printed Z does', async () => {
    const lastClosure = { ...closure(), breakdowns: {
      currency: 'EUR', transaction_count: 12, refund_count: 2, cashiers: [{ id: '1', name: 'Alex' }],
      register_name: 'Main register', opened_by: '1', opened_by_name: 'Alex', closed_by_name: 'Alex',
      approved_by: '1', approved_by_name: 'Alex',
      payment_methods: { cash: { sales_minor: 13000, refunds_minor: 5000 }, card: { sales_minor: 12000, refunds_minor: 0 } },
      tax_rates: { vat: { name: 'VAT 20%', net_minor: 16667, tax_minor: 3333, gross_minor: 20000 } },
      opening_float: { expected_minor: 10000, counted_minor: 10000, variance_minor: 0 },
      movements: [{ id: 'm1', type: 'paid_out', amountMinor: 500, reason: 'Petty cash',
        created_at_gmt: '2026-09-11T10:00:00Z', created_by: '1', voids: null, voided_by: 'v1' }],
      cash_rounding_minor: 2, tax_rounding_mixed: true,
      tax_includes_store_paid: true, refunds_tax_partial: true, refunds_tax_unassigned_minor: 85,
      cards_to_check: { count: 2, amount_minor: 3450 },
      terminal_refunds_owed: { count: 1, amount_minor: 760 },
      late_refunds: [
        { amount_minor: 1299, tax_minor: 217, cash_rounding_minor: 1, by_method: { cash: 500 } },
        { amount_minor: 650 },
      ],
    } };
    mount({ lastClosure });
    fireEvent.click(screen.getByRole('button', { name: /Last closure/ }));
    const { closure: z } = buildClosureDocument(lastClosure, closureContext('EUR', { name: 'Test store' }));
    expect((await screen.findByTestId('last-closure-refund-tax-unassigned')).textContent).toBe(z.refund_tax_unassigned!.amount_display);
    const late = within(screen.getByTestId('last-closure-late-refunds'));
    expect(late.getByText('Late refunds')).toBeTruthy();
    const [first, second] = z.late_refunds!;
    for (const entry of [first, second]) {
      expect(late.getByText(entry.amount_display).previousElementSibling?.textContent).toBe(entry.name);
    }
    expect(late.getAllByText('Cash')).toHaveLength(1);
    expect(late.getByText('Cash').nextElementSibling?.textContent).toBe((first as Record<string, unknown>).cash_display);
    expect(late.getByText('Tax').nextElementSibling?.textContent).toBe(first.tax_display);
    expect(late.getByText('Rounding').nextElementSibling?.textContent).toBe(first.cash_rounding_display);
    expect(late.getByTestId('last-closure-late-refund-note').textContent).toBe(LATE_REFUND_NOTE);
    expect(screen.getByTestId('last-closure-tax-store-paid-note').textContent).toBe(TAX_STORE_PAID_NOTE);
    expect(screen.getByTestId('last-closure-refund-tax-note').textContent).toBe(REFUND_TAX_NOTE);
    const cards = screen.getByTestId('last-closure-cards-to-check');
    expect(cards.textContent).toBe(z.cards_to_check!.amount_display);
    expect(cards.parentElement?.textContent).toContain(`${z.cards_to_check!.name} · 2`);
    expect(screen.getByTestId('last-closure-refunds-owed')).toBeTruthy();
  });

  const card = { order_id: 'o1', payment_id: 'p1', session_id: 's6', closure_number: 6, closed_at: '2026-09-10T17:00:00Z', amount_minor: 2400 };
  const earlierCards = { ...closure(), breakdowns: {
    cards_to_check: { count: 2, amount_minor: 3450, carried: [card, { ...card, payment_id: 'p3', closure_number: undefined, amount_minor: 1050 }] },
    late_card_payments: { lines: [{ ...card, state: 'captured', sale_count: 1 }], in_minor: 2400, out_minor: 0, net_minor: 2400, sale_count: 1,
      unknown: [{ ...card, payment_id: 'p2', closure_number: 5, state: 'failed', hold_released: true, amount_minor: 900 }],
      tax_rates: [{ rate_ppm: 200000, net_minor: 2000, tax_minor: 400 }] },
  } };
  const carriedRows = (date: string) => [0, 1].map((index) => screen.getByTestId(`last-closure-card-carried-${index}`).parentElement?.textContent)
    .join() === [`Of these, session #6, ${date}€24.00`, 'Of these, from an earlier session€10.50'].join();

  it.each([false, true])('shows the card payments of earlier sessions as the printed Z does; blind (%s) hides the late figures', async (blind) => {
    mount({ lastClosure: earlierCards, blind });
    fireEvent.click(screen.getByRole('button', { name: /Last closure/ }));
    const section = await screen.findByTestId('last-closure-late-cards');
    const date = formatClosureDate(card.closed_at, closureContext('EUR', { name: 'Test store' })).datetime;
    expect(carriedRows(date)).toBe(true);
    expect(screen.getByTestId('last-closure-cards-to-check').parentElement?.nextElementSibling)
      .toBe(screen.getByTestId('last-closure-card-carried-0').parentElement);
    expect(section.textContent).toBe(['Card payments decided after their session closed',
      ...(blind ? [] : [`Confirmed · session #6, ${date}€24.00`, 'Counts this sale and its tax in the totals of this list.', 'Added€24.00', 'Net change€24.00', 'Sales+1', 'Tax 20% on €20.00€4.00',
        `Not taken · session #5, ${date}€9.00`, lateCardUnknownNote(5)]), LATE_CARD_PAYMENTS_NOTE].join(''));
    expect(within(section).getByTestId('last-closure-late-card-note').textContent).toBe(LATE_CARD_PAYMENTS_NOTE);
  });

  it.each([false, true])('shows a late card that was not taken as a negative Taken off; blind (%s) shows neither figure nor sentence', async (blind) => {
    const notTaken = { ...card, state: 'failed', hold_released: true, amount_minor: -4400, sale_count: -1 };
    mount({ blind, lastClosure: { ...closure(), breakdowns: { late_card_payments: { lines: [notTaken], in_minor: 0, out_minor: 4400, net_minor: -4400, sale_count: -1, tax_rates: [] } } } });
    fireEvent.click(screen.getByRole('button', { name: /Last closure/ }));
    const text = (await screen.findByTestId('last-closure-late-cards')).textContent;
    const off = closureContext('EUR', { name: 'Test store' }).formatMoney('-44.00');
    expect(off).toBe('-€44.00');
    const shown = [`${off}Takes this sale and its tax off the totals of this list.`, `Taken off${off}`, `Net change${off}`];
    expect(shown.map((part) => text!.includes(part))).toEqual(shown.map(() => !blind));
    if (blind) expect(text).toBe(`Card payments decided after their session closed${LATE_CARD_PAYMENTS_NOTE}`);
  });

  it('shows none of those lines for a closure without them', async () => {
    mount();
    fireEvent.click(screen.getByRole('button', { name: /Last closure/ }));
    expect(await screen.findByTestId('last-closure-counted-cash')).toBeTruthy();
    for (const id of ['last-closure-refund-tax-unassigned', 'last-closure-late-refunds', 'last-closure-late-refund-note',
      'last-closure-tax-store-paid-note', 'last-closure-refund-tax-note', 'last-closure-cards-to-check',
      'last-closure-card-carried-0', 'last-closure-late-cards', 'last-closure-late-card-note']) {
      expect(screen.queryByTestId(id)).toBeNull();
    }
  });

  it('hides both the card and the row during an open session', () => {
    mount({ session: OPEN_SESSION });
    expect(screen.queryByTestId('open-register-card')).toBeNull();
    expect(screen.queryByTestId('open-register-last-closure')).toBeNull();
  });

  it('keeps the sheet closed when the row returns after an open session', async () => {
    const setSession = mount();
    fireEvent.click(screen.getByRole('button', { name: /Last closure/ }));
    expect(await screen.findByTestId('last-closure-counted-cash')).toBeTruthy();
    setSession(OPEN_SESSION);
    expect(screen.queryByTestId('open-register-last-closure')).toBeNull();
    setSession(null);
    expect(screen.getByTestId('open-register-last-closure')).toBeTruthy();
    expect(screen.queryByTestId('last-closure-counted-cash')).toBeNull();
  });
});
