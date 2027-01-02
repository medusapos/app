// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SalesFilters } from '@tallyui/components';
import type { Correction, StoreOrder } from '@tallyui/core';
import { buildClosureDocument, createOrderBuilder, exportCsv, finalizeOrder, reportOrderFromPosOrder, salesFigures, selectClosureRows, type Closure, type PosOrder } from '@tallyui/pos';
import { createPosConnector } from './pos-connector';
import { byCashier, catalogueLineJoin, closureCashierOptions, closureDayHeading, closureDayLabel, closureDays, closureDayTotal, closurePanelLine, closureScopeFor, closuresCsvFilename, closureTableRow, closureVarianceMinor, completeCorrections, countedSales, csvLabel, downloadCsv, historyClosure, historyCsvClosure, historyTableRow, localDay, localDayStartIso, otherCurrencyFigures, paymentMethodLabel, reportCategoryOptions, reportScope, salesRoomFigures, showsTodayClosures, storeOrderIdsUnread, storeRefundsByLocalOrder, storeRefundsReadable, varianceLabel, webStoreOrders, withStoreFigures } from './reports';
import { closureContext } from '../components/register-close';
import { closureReportHtml } from './closure-print';
import { reportPanel } from './report-panels';
import { fetchClosureHistory, type ClosureHistoryEntry } from './closure-history';

vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
// The real salesFigures, watched so a test can read what Reports hands it.
vi.mock('@tallyui/pos', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tallyui/pos')>();
  return { ...actual, salesFigures: vi.fn(actual.salesFigures) };
});

const today = '2026-11-10';
const storeKey = 'https://store.test';
function order(overrides: Partial<PosOrder> = {}): PosOrder {
  const currency = overrides.currency ?? 'EUR';
  const builder = createOrderBuilder({ currency, taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
  builder.addLine({ productId: 'shirt', name: 'Shirt', unitPrice: { amount: overrides.totalMinor ?? 1200, currency } });
  builder.addPayment({ method: 'cash', amountMinor: overrides.totalMinor ?? 1200 });
  return { ...finalizeOrder(builder.getSnapshot()), id: 'order', createdAt: new Date(2026, 10, 10, 12, 0).toISOString(),
    syncStatus: 'applied', ...overrides };
}
function storeOrder(overrides: Partial<StoreOrder> = {}): StoreOrder {
  return { id: 'store-1', reference: '1001', status: 'completed', placedAt: new Date(2026, 10, 10, 12, 0).toISOString(),
    currency: 'EUR', pricesIncludeTax: false, customer: null, lines: [], fees: [], shipping: [], coupons: [], taxLines: [],
    discountMinor: 0, discountTaxMinor: 0, taxMinor: 0, totalMinor: 1200, payments: [], refunds: [], ...overrides };
}
function closure(overrides: Partial<Closure> = {}): Closure {
  return {
    id: 'closure', session_id: 'session', register_id: 'register-1', store_key: storeKey, business_day: today, number: 1,
    opened_at: new Date(2026, 10, 10, 8).toISOString(), closed_at: new Date(2026, 10, 10, 12).toISOString(),
    till_expected: { cash: 1000 }, expected: { cash: 1000 }, counted: { cash: 1000 }, variance: { cash: 0 },
    period_sales_total_minor: 1000, period_refunds_total_minor: 0, perpetual_sales_total_minor: 1000, perpetual_refunds_total_minor: 0,
    unsynced_count: 0, unsynced_total_minor: 0, software_version: 'test', breakdowns: {},
    order_ids: [], movement_ids: [], print_count: 0, ...overrides,
  };
}
const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;
afterEach(() => {
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
  vi.restoreAllMocks();
});

describe('closureTableRow', () => {
  it('carries the local corrections count only when present', () => {
    expect(closureTableRow(closure({ corrections_count: 2 }), {}).correctionsCount).toBe(2);
    expect(closureTableRow(closure(), {})).not.toHaveProperty('correctionsCount');
  });
  it('uses breakdown names and sums expected, counted and variance across counted tenders', () => {
    const row = closure({ breakdowns: { register_name: 'Front till', closed_by_name: 'Ana' },
      expected: { cash: 1000, external: 450, card: 300 },
      counted: { cash: 800, external: 500 }, variance: { cash: -200, external: 50 } });
    const result = closureTableRow(row, { 'register-1': 'Register 1' });
    expect(result).toEqual({
      id: row.id, number: row.number, day: today, openedAt: row.opened_at, closedAt: row.closed_at, registerName: 'Front till', cashierName: 'Ana',
      salesMinor: 1000, expectedMinor: 1450, countedMinor: 1300, varianceMinor: -150,
    });
    expect(result.varianceMinor).toBe(result.countedMinor! - result.expectedMinor!);
    expect(result.varianceMinor).toBe(Object.values(row.variance).reduce((sum, amount) => sum + amount, 0));
  });
  it('uses the server expected, not the till expected, for a server variance', () => {
    const row = closure({ till_expected: { cash: 10000 }, expected: { cash: 9500 }, counted: { cash: 9300 }, variance: { cash: -200 } });
    expect(closureTableRow(row, {})).toMatchObject({ expectedMinor: 9500, countedMinor: 9300, varianceMinor: -200 });
  });
  it('excludes expected amounts for uncounted tenders', () => {
    const row = closure({ expected: { cash: 5000, card: 3000 }, counted: { cash: 5000 }, variance: { cash: 0 } });
    expect(closureTableRow(row, {}).expectedMinor).toBe(5000);
  });
  it('uses the map or id slice and an unknown cashier when breakdown names are empty', () => {
    expect(closureTableRow(closure(), { 'register-1': 'Register 1' }))
      .toMatchObject({ registerName: 'Register 1', cashierName: '—' });
    expect(closureTableRow(closure({ breakdowns: { register_name: '', closed_by_name: '' } }), {}))
      .toMatchObject({ registerName: 'register', cashierName: '—' });
  });
  it.each([
    ['ana@store.test', { 'ana@store.test': 'Ana Diaz' }, 'Ana Diaz'],
    ['ana@store.test', { 'ben@store.test': 'Ben' }, 'ana@store.test'],
    ['ana@store.test', undefined, 'ana@store.test'],
    ['Ana (stored)', { 'ana@store.test': 'Ana Diaz' }, 'Ana (stored)'],
    [undefined, { 'ana@store.test': 'Ana Diaz' }, '—'],
    ['', { 'ana@store.test': 'Ana Diaz', '': 'Nobody' }, '—'],
  ])('names the closer stored as %j with known names %j: %s', (stored, names, expected) => {
    const row = closure({ closed_by: 'ana@store.test', breakdowns: stored === undefined ? {} : { closed_by_name: stored } });
    expect(closureTableRow(row, {}, names).cashierName).toBe(expected);
  });
  it('falls back to the local day of the closed time when the business day is absent', () => {
    const row = closure({ business_day: undefined, closed_at: new Date(2026, 10, 8, 23, 30).toISOString() });
    expect(closureTableRow(row, {}).day).toBe('2026-11-08');
    expect(closureTableRow({ ...row, business_day: '' }, {}).day).toBe('2026-11-08');
  });
});

describe('closurePanelLine', () => {
  const ctx = closureContext('EUR', { name: 'Shop' });
  const at = (day: number, hour: number, minute: number) => new Date(2026, 10, day, hour, minute).toISOString();
  const row = { openedAt: at(7, 2, 17), closedAt: at(7, 2, 26), registerName: 'Till 1', cashierName: 'Brenda' };
  it.each([
    ['same day', {}, 'US Store', 'US Store · Till 1 · Sat 7 Nov 02:17–02:26 · Brenda'],
    ['over midnight', { openedAt: at(6, 22, 5) }, 'US Store', 'US Store · Till 1 · 6 Nov 2026 22:05 → 7 Nov 2026 02:26 · Brenda'],
    ['no cashier', { cashierName: '—' }, 'US Store', 'US Store · Till 1 · Sat 7 Nov 02:17–02:26'],
    ['no register', { registerName: '—' }, 'US Store', 'US Store · Sat 7 Nov 02:17–02:26 · Brenda'],
    ['no store name', {}, '', 'Till 1 · Sat 7 Nov 02:17–02:26 · Brenda'],
    ['no opening time', { openedAt: '' }, 'US Store', 'US Store · Till 1 · Sat 7 Nov 02:26 · Brenda'],
    ['an unreadable opening time', { openedAt: 'soon' }, 'US Store', 'US Store · Till 1 · Sat 7 Nov 02:26 · Brenda'],
  ])('%s', (_, change, storeName, line) => {
    expect(closurePanelLine({ ...row, ...change }, storeName, ctx)).toBe(line);
  });
});

describe('historyTableRow', () => {
  const entry = { closureId: 'c1', number: 1, openedAt: '2026-11-09T09:00:00Z', closedAt: '2026-11-09T18:00:00Z',
    periodSalesTotalMinor: 1000, registerId: 'register-1', closedBy: 'user-1' };
  it('calculates counted and variance and resolves the cashier name', () => {
    expect(historyTableRow({ ...entry, counted: { cash: 800 }, tillExpected: { cash: 1000 } }, 'Register 1', { 'user-1': 'Ana' }))
      .toEqual({ id: 'c1', number: 1, day: localDay(new Date(entry.closedAt)), openedAt: entry.openedAt, closedAt: entry.closedAt, registerName: 'Register 1', cashierName: 'Ana',
        salesMinor: 1000, expectedMinor: 1000, countedMinor: 800, varianceMinor: -200 });
  });
  it("historyTableRow uses the store's stored expected and variance when present", () => {
    expect(historyTableRow({ ...entry, counted: { cash: 1100 }, tillExpected: { cash: 1500 },
      expected: { cash: 1100 }, variance: { cash: 0 } }, '', {})).toMatchObject({ expectedMinor: 1100, varianceMinor: 0 });
    expect(historyTableRow({ ...entry, counted: { cash: 1100, card: 500 }, tillExpected: { cash: 1500, card: 500 },
      expected: { cash: 1200, card: 450 }, variance: { cash: -100, card: 50 } }, '', {}))
      .toMatchObject({ expectedMinor: 1650, varianceMinor: -50 });
  });
  it('historyTableRow falls back to tillExpected when the stored figures are absent', () => {
    const till = { ...entry, counted: { cash: 1100 }, tillExpected: { cash: 1500 } };
    expect(historyTableRow(till, '', {})).toMatchObject({ expectedMinor: 1500, varianceMinor: -400 });
    // The store's own expected is the basis (#2217, row 13).
    expect(historyTableRow({ ...till, expected: { cash: 1100 } }, '', {})).toMatchObject({ expectedMinor: 1100, varianceMinor: 0 });
    expect(historyTableRow({ ...till, variance: { cash: 0 } }, '', {})).toMatchObject({ expectedMinor: 1500, varianceMinor: 0 });
  });
  it('Earlier closures and Reports › Closures give the same Difference for a server-judged closure', () => {
    const figures = { expected: { cash: 1100 }, counted: { cash: 1100 }, variance: { cash: 0 } };
    const tillExpected = { cash: 1500 };
    for (const correctionsCount of [undefined, 1]) {
      const { expectedMinor, countedMinor, varianceMinor } = closureTableRow(closure({ ...figures, till_expected: tillExpected,
        ...(correctionsCount === undefined ? {} : { corrections_count: correctionsCount }) }), {});
      expect(historyTableRow({ ...entry, ...figures, tillExpected, ...(correctionsCount === undefined ? {} : { correctionsCount }) }, '', {}))
        .toMatchObject({ expectedMinor, countedMinor, varianceMinor });
    }
  });
  it('carries the list corrections count only when present', () => {
    expect(historyTableRow({ ...entry, correctionsCount: 1 }, '', {}).correctionsCount).toBe(1);
    expect(historyTableRow(entry, '', {})).not.toHaveProperty('correctionsCount');
  });
  it('includes till expected amounts only for counted tenders', () => {
    expect(historyTableRow({ ...entry, counted: { cash: 1000 }, tillExpected: { cash: 1000, card: 400 } }, '', {}).expectedMinor).toBe(1000);
  });
  it('keeps unknown figures null and falls back to cashier id or a dash', () => {
    expect(historyTableRow({ ...entry, tillExpected: { cash: 1000 } }, 'Register 1', {}))
      .toMatchObject({ expectedMinor: null, countedMinor: null, varianceMinor: null, cashierName: 'user-1' });
    expect(historyTableRow({ ...entry, closedBy: undefined, counted: { cash: 800 } }, 'Register 1', {}))
      .toMatchObject({ expectedMinor: null, countedMinor: 800, varianceMinor: null, cashierName: '—' });
  });
  it('uses the register id slice or a dash when the register name is empty', () => {
    expect(historyTableRow(entry, '', {}).registerName).toBe('register');
    expect(historyTableRow({ ...entry, registerId: undefined }, '', {}).registerName).toBe('—');
  });
  it('uses the business day, else the local day of the closed time', () => {
    expect(historyTableRow({ ...entry, businessDay: '2026-11-07' }, '', {}).day).toBe('2026-11-07');
    const closedAt = new Date(2026, 10, 8, 23, 30).toISOString();
    expect(historyTableRow({ ...entry, closedAt }, '', {}).day).toBe('2026-11-08');
  });
  it('historyTableRow: an uncounted tender is not a shortage', () => {
    expect(historyTableRow({ ...entry, counted: { cash: 1000 }, tillExpected: { cash: 1000, external: 50000 } }, '', {}))
      .toMatchObject({ countedMinor: 1000, varianceMinor: 0 });
    // The server's figure for the same count (integration-tests/http/register-approval-close.spec.ts:75).
    expect(historyTableRow({ ...entry, counted: { cash: 1601 }, tillExpected: { cash: 1100, external: 20 } }, '', {}))
      .toMatchObject({ countedMinor: 1601, varianceMinor: 501 });
  });
});

describe('closureDays', () => {
  const row = (id: string, day: string, countedMinor: number | null, varianceMinor: number | null) => ({
    id, number: 1, day, openedAt: '', closedAt: '', registerName: '', cashierName: '', salesMinor: 0, expectedMinor: null, countedMinor, varianceMinor });
  it('groups by day in order of first appearance and sums counted and variance', () => {
    const [a, b, c] = [row('a', '2026-11-10', 800, -200), row('b', '2026-11-09', 500, 0), row('c', '2026-11-10', 1000, 50)];
    expect(closureDays([a, b, c])).toEqual([
      { day: '2026-11-10', rows: [a, c], countedMinor: 1800, varianceMinor: -150 },
      { day: '2026-11-09', rows: [b], countedMinor: 500, varianceMinor: 0 },
    ]);
  });
  it('keeps nulls when every row is unknown and sums only known figures', () => {
    expect(closureDays([row('a', 'd', null, null), row('b', 'd', null, null)])[0]).toMatchObject({ countedMinor: null, varianceMinor: null });
    expect(closureDays([row('a', 'd', null, null), row('b', 'd', 700, null), row('c', 'd', 300, -100)])[0])
      .toMatchObject({ countedMinor: 1000, varianceMinor: -100 });
  });
});

describe('closureDayLabel', () => {
  it('names today and yesterday and formats earlier days', () => {
    expect(closureDayLabel(today, today, 'en-GB')).toBe('Today');
    expect(closureDayLabel('2026-11-09', today, 'en-GB')).toBe('Yesterday');
    expect(closureDayLabel('2026-11-08', today, 'en-GB')).toBe(new Intl.DateTimeFormat('en-GB',
      { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' }).format(new Date('2026-11-08T00:00:00Z')));
  });
});

describe('closureDayHeading', () => {
  it('names today and yesterday and includes the full weekday and year for earlier days', () => {
    expect(closureDayHeading(today, today, 'en-GB')).toBe('Today');
    expect(closureDayHeading('2026-11-09', today, 'en-GB')).toBe('Yesterday');
    const heading = closureDayHeading('2026-11-07', today, 'en-GB');
    expect(heading).toContain('Saturday');
    expect(heading).toContain('7 Nov');
    expect(heading).toContain('2026');
  });
});

it('names payments taken outside a session on the printed closing report with the labels of the app', () => {
  const ctx = closureContext('EUR', { name: 'X' });
  const paid = { payment_id: 'p1', sale_id: 'S-1', method: 'cash', amount_minor: 1250, taken_at: '2026-11-10T07:30:00.000Z', counted: true };
  const taken_outside_session = [paid, { ...paid, payment_id: 'p2', sale_id: 'S-2', method: 'external', counted: false, discarded: true }];
  const html = closureReportHtml(buildClosureDocument(closure({ breakdowns: { taken_outside_session } }), ctx), ctx);
  for (const text of ['Cash taken outside a session S-1', 'Payment taken outside a session S-2', '· Counted in this session<',
    '· Not counted in this session; The sale was discarded<']) expect(html).toContain(text);
  expect(html).not.toContain('undefined');
});

describe('closureDayTotal', () => {
  const ctx = closureContext('EUR', { name: 'X' });
  it('reads counted and variance for the day', () => {
    expect(closureDayTotal({ countedMinor: null, varianceMinor: null }, ctx)).toBe('');
    expect(closureDayTotal({ countedMinor: 1800, varianceMinor: null }, ctx)).toBe(`${ctx.formatMoney('18.00')} counted`);
    expect(closureDayTotal({ countedMinor: 1800, varianceMinor: 0 }, ctx)).toBe(`${ctx.formatMoney('18.00')} counted · Exact`);
    expect(closureDayTotal({ countedMinor: 1800, varianceMinor: -200 }, ctx))
      .toBe(`${ctx.formatMoney('18.00')} counted · ${ctx.formatMoney('2.00')} short`);
  });
});

describe('historyClosure', () => {
  const entry: ClosureHistoryEntry = { closureId: 'c12', number: 12, businessDay: '2026-11-09', openedAt: '2026-11-09T09:00:00Z',
    closedAt: '2026-11-09T18:00:00Z', periodSalesTotalMinor: 4500, registerId: 'register-1', counted: { cash: 4400 }, tillExpected: { cash: 4500 } };
  it('opens the device\'s own closure by id or server closure id', () => {
    const own = closure({ id: 'c12' });
    expect(historyClosure(entry, [closure(), own])).toEqual({ closure: own, frozen: true });
    const synced = closure({ id: 'local', server_closure_id: 'c12' });
    expect(historyClosure(entry, [synced])).toEqual({ closure: synced, frozen: true });
  });
  it('builds a closure from the store figures', () => {
    expect(historyClosure(entry, [closure()])).toEqual({ frozen: false, closure: {
      id: 'c12', session_id: '', register_id: 'register-1', business_day: '2026-11-09', number: 12,
      opened_at: entry.openedAt, closed_at: entry.closedAt, till_expected: { cash: 4500 }, expected: { cash: 4500 },
      counted: { cash: 4400 }, variance: { cash: -100 }, period_sales_total_minor: 4500, period_refunds_total_minor: 0,
      perpetual_sales_total_minor: 0, perpetual_refunds_total_minor: 0, unsynced_count: 0, unsynced_total_minor: 0,
      software_version: '', breakdowns: {}, order_ids: [], movement_ids: [], print_count: 0,
    } });
  });
  it('keeps the stored expected and variance alongside the till estimate', () => {
    const figures = { expected: { cash: 4400 }, variance: { cash: 0 } };
    expect(historyClosure({ ...entry, ...figures }, [])).toMatchObject({ frozen: false, closure: { ...figures, till_expected: { cash: 4500 } } });
  });
  it('opens nothing without counted or till-expected figures', () => {
    expect(historyClosure({ ...entry, counted: undefined }, [])).toBeNull();
    expect(historyClosure({ ...entry, tillExpected: undefined }, [])).toBeNull();
  });
});

describe('historyCsvClosure', () => {
  const entry: ClosureHistoryEntry = { closureId: 'c12', number: 12, businessDay: '2026-11-09', openedAt: '2026-11-09T09:00:00Z',
    closedAt: '2026-11-09T18:00:00Z', periodSalesTotalMinor: 4500, registerId: 'register-1', closedBy: 'user-1',
    counted: { cash: 4400 }, tillExpected: { cash: 4500 }, unsyncedCount: 2, countNote: 'Float was short' };
  it('writes the device\'s own copy when it holds the closure', () => {
    const own = closure({ id: 'local', server_closure_id: 'c12', breakdowns: { closed_by_name: 'Ben' } });
    expect(historyCsvClosure(entry, [own], 'Register 1', { 'user-1': 'Ana' })).toEqual(own);
    expect(historyCsvClosure({ ...entry, counted: undefined }, [own], 'Register 1', {})).toEqual(own);
  });
  it('adds the closer, register, note and unsynced count to the store figures, and leaves historyClosure alone', () => {
    const plain = historyClosure(entry, [])!.closure;
    expect(plain).toMatchObject({ unsynced_count: 0, breakdowns: {} });
    expect(historyCsvClosure(entry, [], 'Register 1', { 'user-1': 'Ana' })).toEqual({ ...plain, unsynced_count: 2,
      breakdowns: { register_name: 'Register 1', closed_by_name: 'Ana', variance_note: 'Float was short' } });
    expect(historyClosure(entry, [])!.closure).toEqual(plain);
  });
  it('sets nothing the store did not send', () => {
    const bare = { ...entry, closedBy: undefined, unsyncedCount: undefined, countNote: undefined };
    expect(historyCsvClosure(bare, [], '', {})).toEqual({ ...historyClosure(bare, [])!.closure, breakdowns: { register_name: 'register' } });
  });
  it('gives none without counted or till-expected figures', () => {
    expect(historyCsvClosure({ ...entry, counted: undefined }, [], 'Register 1', {})).toBeNull();
    expect(historyCsvClosure({ ...entry, tillExpected: undefined }, [], 'Register 1', {})).toBeNull();
  });
  it('the store read keeps a good unsynced count and note and drops the rest', async () => {
    const { unsyncedCount: _count, countNote: _note, ...base } = entry;
    const rows = [{ unsyncedCount: 2, countNote: 'Short' }, { unsyncedCount: 0 }, { unsyncedCount: -1, countNote: '' }, { unsyncedCount: 1.5, countNote: 7 },
      { unsyncedCount: '2', countNote: null }].map((fields) => ({ ...base, ...fields }));
    const page = await fetchClosureHistory({ baseUrl: storeKey, email: 'a@b.c', token: 't' }, 'register-1', { to: today },
      async () => new Response(JSON.stringify({ closures: rows, more: false })));
    expect(page.closures).toStrictEqual([rows[0], rows[1], base, base, base]);
  });
});

describe('a corrected closure', () => {
  const filed = { cash: 10000, card: 5000 }, both = { cash: 9800, card: 5000 }, cashOnly = { cash: 9800 };
  const correction = (id: number, type: Correction['type'], figures: Correction['figures']): Correction => ({ id, type,
    created_at: `2026-11-10T13:0${id}:00.000Z`, actor: { id: 'user-1', name: 'Ana' }, approver: null, reason: 'Again', figures });
  const recount = (cash: number, id = 1) => correction(id, 'recount', { counted: { cash } });
  const cardRefund = (id = 1) => correction(id, 'late_refund', { expected_delta: { card: 1000 }, refunds_delta: 1000 });
  const base = { closureId: 'c1', number: 1, openedAt: '2026-11-09T09:00:00Z', closedAt: '2026-11-09T18:00:00Z', periodSalesTotalMinor: 1000 };
  const rows: [string, Record<string, number>, Correction[] | undefined, number, number, number][] = [
    ['1 no correction', both, undefined, 15000, 14800, -200],
    ['2 a recount', both, [recount(10000)], 15000, 15000, 0],
    ['3 two recounts, the last one counts', both, [recount(9900), recount(10000, 2)], 15000, 15000, 0],
    ['4 a recount over', both, [recount(10100)], 15000, 15100, 100],
    ['5 a failed card refund', both, [cardRefund()], 16000, 14800, -1200],
    ['6 a recount, then a failed card refund', both, [recount(10000), cardRefund(2)], 16000, 15000, -1000],
    ['6 a failed card refund, then a recount', both, [cardRefund(), recount(10000, 2)], 16000, 15000, -1000],
    ['7 a recount, card never counted', cashOnly, [recount(10000)], 10000, 10000, 0],
    ['8 a failed card refund, card never counted (pins what happens today)', cashOnly, [cardRefund()], 10000, 9800, -200],
  ];
  // The till's own estimate differs, so a figure on the wrong basis shows.
  const figures = (counted: Record<string, number>) => ({ expected: filed, counted,
    variance: Object.fromEntries(Object.keys(counted).map((key) => [key, key === 'cash' ? -200 : 0])) });

  it.each(rows)("the till's own row %s", (_, counted, corrections, expectedMinor, countedMinor, varianceMinor) => {
    expect(closureTableRow(closure({ ...figures(counted), till_expected: { cash: 1, card: 1 } }), {}, {}, corrections))
      .toMatchObject({ expectedMinor, countedMinor, varianceMinor, salesMinor: 1000 });
  });
  it.each(rows)("the store's row %s", (_, counted, corrections, expectedMinor, countedMinor, varianceMinor) => {
    expect(historyTableRow({ ...base, ...figures(counted), tillExpected: { cash: 1, card: 1 }, corrections }, '', {}))
      .toMatchObject({ expectedMinor, countedMinor, varianceMinor, salesMinor: 1000 });
  });
  it('completeCorrections gives the longer list, or none while a count says the store holds more', () => {
    const one = [recount(9900)], two = [recount(9900), recount(10000, 2)];
    expect(completeCorrections([1], one)).toEqual(one);
    expect(completeCorrections([2], one)).toEqual([]);
    expect(completeCorrections([1], two)).toEqual(two);
    expect(completeCorrections([1])).toEqual([]);
    expect(completeCorrections([undefined], one)).toEqual(one);
    // The highest count and the longer list decide, whichever side each comes from.
    for (const counts of [[1, 2], [2, 1], [undefined, 2], [2, undefined]]) {
      expect(completeCorrections(counts, one, one)).toEqual([]);
      expect(completeCorrections(counts, one, two)).toEqual(two);
      expect(completeCorrections(counts, two, one)).toEqual(two);
    }
  });
  it.each<[string, string, Record<string, number>, Record<string, number>, Correction[], number, number, number, string]>([
    ['two recounts listed last one first', 'EUR', { cash: 10000 }, { cash: 9800 }, [recount(10100, 2), recount(9900)], 10000, 10100, 100, '€1.00 over'],
    ['a recount with a card nobody had counted', 'EUR', filed, cashOnly, [correction(1, 'recount', { counted: { cash: 10000, card: 5000 } })], 15000, 15000, 0, 'Exact'],
    ['a recount in yen', 'JPY', { cash: 10000 }, { cash: 9900 }, [recount(9950)], 10000, 9950, -50, 'JP¥50 short'],
    ['a recount of rounded cash', 'EUR', { cash: 9998 }, { cash: 10000 }, [recount(9995)], 9998, 9995, -3, '€0.03 short'],
  ])('%s', (_, currency, expected, counted, corrections, expectedMinor, countedMinor, varianceMinor, label) => {
    const variance = { cash: counted.cash - expected.cash };
    for (const row of [closureTableRow(closure({ expected, counted, variance }), {}, {}, corrections),
      historyTableRow({ ...base, expected, counted, variance, corrections }, '', {})])
      expect(row).toMatchObject({ expectedMinor, countedMinor, varianceMinor });
    expect(varianceLabel(varianceMinor, closureContext(currency, { name: 'Shop' }))).toBe(label);
  });
  it("row 9: without the store's expected, the till's is the basis", () => {
    expect(historyTableRow({ ...base, tillExpected: filed, counted: both, corrections: [recount(10000)] }, '', {}))
      .toMatchObject({ expectedMinor: 15000, countedMinor: 15000, varianceMinor: 0 });
  });
  it.each([['recount', recount(10000)], ['late refund', cardRefund()]])('row 10: a withheld count stays unknown after a %s', (_, own) => {
    const entry = { ...base, expected: filed, tillExpected: filed, corrections: [own] };
    expect(historyTableRow(entry, '', {})).toMatchObject({ expectedMinor: null, countedMinor: null, varianceMinor: null });
    expect(historyCsvClosure(entry, [], '', {})).toBeNull();
  });
  it.each([['11 not sent', {}], ['12 unreadable', { corrections: [{ id: 1, type: 'recount', figures: { counted: { cash: 10000 } } }] }]])(
    'row %s: the corrections leave the filed figures and the count for the chip', async (_, sent) => {
      const row = { ...base, ...figures(both), tillExpected: filed, correctionsCount: 1, ...sent };
      const page = await fetchClosureHistory({ baseUrl: storeKey, email: 'a@b.c', token: 't' }, 'register-1', { to: today },
        async () => new Response(JSON.stringify({ closures: [row], more: false })));
      expect(historyTableRow(page.closures[0], '', {}))
        .toMatchObject({ expectedMinor: 15000, countedMinor: 14800, varianceMinor: -200, correctionsCount: 1 });
    });
});

describe('varianceLabel', () => {
  it('labels exact, short and over amounts', () => {
    const ctx = closureContext('EUR', { name: 'X' });
    expect(varianceLabel(0, ctx)).toBe('Exact');
    expect(varianceLabel(-200, ctx)).toBe(`${ctx.formatMoney('2.00')} short`);
    expect(varianceLabel(50, ctx)).toBe(`${ctx.formatMoney('0.50')} over`);
  });
});

describe('localDay', () => {
  it('formats the local calendar day zero-padded', () => {
    expect(localDay(new Date(2026, 0, 5, 23, 59))).toBe('2026-01-05');
  });
  it('localDayStartIso is local midnight of that day', () => {
    expect(localDayStartIso(today)).toBe(new Date(2026, 10, 10).toISOString());
    expect(localDay(new Date(localDayStartIso(today)))).toBe(today);
  });
});

describe('paymentMethodLabel', () => {
  it('capitalises other methods', () => {
    expect(paymentMethodLabel('gift_card')).toBe('Gift_card');
  });
});

describe('reportScope', () => {
  const today = '2026-11-07';
  const period = (from: string, to: string) => reportScope({
    preset: 'custom', range: { from, to }, compare: 'previous', status: 'all', cashierId: null, registerId: null,
  }, [], today, 'en-GB').period;

  it('names today and gives its calendar date', () => {
    expect(period(today, today)).toBe('Today · Sat 7 Nov');
  });

  it('names this week and dates both ends without weekday or relative labels', () => {
    const week = period('2026-11-02', today);
    expect(week.startsWith('This Week · ')).toBe(true);
    expect(week).toContain('2');
    expect(week).toContain('7 Nov');
    expect(week).not.toMatch(/Today|Mon/);
  });

  it('names this month and last month with their full month names', () => {
    expect(period('2026-11-01', today)).toBe('This Month · November');
    expect(period('2026-10-01', '2026-10-31')).toBe('Last Month · October');
  });

  it('does not name a range that only starts like a preset', () => {
    expect(period('2026-10-01', '2026-10-15')).not.toContain('Last Month');
  });

  it('shows just the dates for a range without a matching preset', () => {
    const range = period('2026-10-28', '2026-11-03');
    expect(range).not.toContain(' · ');
    expect(range).toContain('28 Oct');
    expect(range).toContain('3 Nov');
  });
});

describe('countedSales', () => {
  const filters: SalesFilters = { preset: 'today', range: { from: today, to: today }, compare: 'previous',
    status: 'all', cashierId: null, registerId: null };
  const sent = order({ id: 'sent', totalMinor: 1550, cashierRef: 'Ana' });
  const refused = order({ id: 'refused', totalMinor: 900, syncStatus: 'rejected', cashierRef: 'Ana' });
  const replacement = order({ id: 'replacement', saleId: refused.id, totalMinor: 900, cashierRef: 'Ben' });

  it('credits the replacement to its cashier and preserves the order of the surviving sales', () => {
    const counted = countedSales([replacement, refused, sent]);
    expect(counted).toEqual([replacement, sent]);
    const report = salesRoomFigures(counted, filters, 'EUR');
    expect(report.figures.totals).toMatchObject({ orderCount: 2, grossMinor: 2450 });
    expect(report.byCashier).toEqual([
      { key: 'Ana', orderCount: 1, grossMinor: 1550 }, { key: 'Ben', orderCount: 1, grossMinor: 900 },
    ]);
  });

  it.each([
    [false, 2450, 0],
    [true, 1550, 900],
  ] as const)('reports yesterday and today with a replacement today: %s', (replaced, yesterdayGross, todayGross) => {
    const yesterday = '2026-11-09';
    const createdAt = new Date(2026, 10, 9, 12).toISOString();
    const counted = countedSales([{ ...sent, createdAt }, { ...refused, createdAt }, ...(replaced ? [replacement] : [])]);
    expect(salesRoomFigures(counted, { ...filters, range: { from: yesterday, to: yesterday } }, 'EUR').figures.totals.grossMinor)
      .toBe(yesterdayGross);
    expect(salesRoomFigures(counted, filters, 'EUR').figures.totals.grossMinor).toBe(todayGross);
  });

  it.each([
    ['money given back', { reopenedAt: refused.createdAt, payments: refused.payments.map((leg) => ({ ...leg, amountMinor: 0, paidBackMinor: 900 })) }, 1550],
    ['cash kept', { reopenedAt: refused.createdAt }, 2450],
    ['admin rejection', { error: { code: 'platform_error', message: 'Refused', data: { platformCode: 'TALLY_ADMIN_REJECTED' } } }, 1550],
  ] as const)('reports the drawer total after %s', (_reason, changes, grossMinor) => {
    const counted = countedSales([sent, { ...refused, ...changes }]);
    expect(salesRoomFigures(counted, filters, 'EUR').figures.totals.grossMinor).toBe(grossMinor);
  });

  it.each([
    ['cancel', 'done', 1550], ['reverse', 'done', 1550], ['pay', 'done', 2450],
    ['cancel', 'sending', 2450], ['cancel', 'refused', 2450], ['cancel', 'gone', 2450],
    ['reverse', 'sending', 2450], ['reverse', 'refused', 2450], ['reverse', 'gone', 2450],
  ] as const)('reports the drawer total for a store %s that is %s', (kind, state, grossMinor) => {
    const counted = countedSales([sent, { ...refused, storeSettlement: { kind, state, attemptId: 'attempt', at: refused.createdAt } }]);
    expect(salesRoomFigures(counted, filters, 'EUR').figures.totals.grossMinor).toBe(grossMinor);
  });
});

describe('salesRoomFigures', () => {
  const filters: SalesFilters = { preset: 'today', range: { from: today, to: today }, compare: 'previous',
    status: 'all', cashierId: null, registerId: null };
  const drinks = { id: 'drinks', name: 'Drinks' };
  const food = { id: 'food', name: 'Food' };
  const join = catalogueLineJoin([
    { id: 'tea', categories: [drinks, food] }, { id: 'cake', categories: [food] }, { id: 'shirt', categories: [] },
  ], createPosConnector().traits.product);

  it('joins only the first category of a known categorised product', () => {
    expect(join({ productId: 'tea' })).toEqual({ category: drinks });
    expect(join({ productId: 'shirt' })).toBeUndefined();
    expect(join({ productId: 'missing' })).toBeUndefined();
    expect(join({ variantId: 'tea' })).toBeUndefined();
  });

  it('groups line net amounts by category without changing totals', () => {
    const shirt = order();
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
    builder.addLine({ productId: 'tea', name: 'Tea', unitPrice: { amount: 300, currency: 'EUR' } });
    builder.addLine({ productId: 'cake', name: 'Cake', unitPrice: { amount: 500, currency: 'EUR' } });
    builder.addPayment({ method: 'cash', amountMinor: 800 });
    const orders = [shirt, { ...finalizeOrder(builder.getSnapshot()), createdAt: shirt.createdAt }];
    const joined = salesRoomFigures(orders, filters, 'EUR', undefined, join).figures;
    const plain = salesRoomFigures(orders, filters, 'EUR').figures;
    expect(joined.categories).toMatchObject([
      { key: '', netMinor: 1200 }, { key: 'food', name: 'Food', netMinor: 500 }, { key: 'drinks', name: 'Drinks', netMinor: 300 },
    ]);
    expect(plain.categories).toMatchObject([{ key: '', netMinor: 2000 }]);
    expect(joined.totals).toEqual(plain.totals);
  });
  it('counts a sale the same with and without its tax\'s name, in one row per percentage', () => {
    const sold = (id: string) => {
      const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 250_000 } });
      builder.addLine({ productId: 'tea', name: 'Tea', unitPrice: { amount: 400, currency: 'EUR' } });
      builder.addPayment({ method: 'cash', amountMinor: 500 });
      const finalized = finalizeOrder(builder.getSnapshot(), { capabilities: { orderCreate: 6 } });
      return order({ ...finalized, id, createdAt: order().createdAt });
    };
    const [first, second] = [sold('a'), sold('b')];
    const named = { ...first, taxByRate: first.taxByRate!.map((row) => ({ ...row, label: 'Danish VAT 25%' })) };
    const { periodOrders: _named, ...mixed } = salesRoomFigures([named, second], filters, 'EUR');
    const { periodOrders: _plain, ...plain } = salesRoomFigures([first, second], filters, 'EUR');
    expect(mixed).toEqual(plain);
    expect(mixed.figures.taxes).toEqual([expect.objectContaining({ ratePpm: 250_000, taxMinor: 200 })]);
  });
  it('labels cash and external payments Cash and Card', () => {
    const { figures } = salesRoomFigures([
      order(), order({ id: 'card', payments: [{ id: 'card', method: 'external', amountMinor: 1200 }] }),
    ], filters, 'EUR');
    expect(figures.totals).toMatchObject({ orderCount: 2, grossMinor: 2400 });
    expect(figures.payments.rows).toHaveLength(2);
    expect(figures.payments.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ method: 'cash', label: 'Cash', amountMinor: 1200, orders: 1 }),
      expect.objectContaining({ method: 'external', label: 'Card terminal', amountMinor: 1200, orders: 1 }),
    ]));
  });
  it('totals today\'s in-currency orders of every sync status and counts the notes', () => {
    const summary = salesRoomFigures([
      order(),
      order({ id: 'pending', syncStatus: 'pending', totalMinor: 800, payments: [{ id: 'card', method: 'external', amountMinor: 800 }] }),
      order({ id: 'rejected', syncStatus: 'rejected', totalMinor: 500, payments: [{ id: 'cash', method: 'cash', amountMinor: 500 }] }),
      order({ id: 'usd', currency: 'USD', syncStatus: 'pending', totalMinor: 700 }),
    ], filters, 'eur');
    expect(summary.figures.totals).toMatchObject({ orderCount: 3, grossMinor: 2500 });
    expect(summary).toMatchObject({ notSentCount: 1 });
  });
  it.each([
    { status: 'pending', registerId: null, grossMinor: 1300, orderCount: 2, notSentCount: 2 },
    { status: 'all', registerId: 'register-1', grossMinor: 2000, orderCount: 2, notSentCount: 1 },
    { status: 'pending', registerId: 'register-1', grossMinor: 800, orderCount: 1, notSentCount: 1 },
  ])('restricts status=$status and register=$registerId', ({ status, registerId, grossMinor, orderCount, notSentCount }) => {
    const summary = salesRoomFigures([
      order({ registerId: 'register-1' }),
      order({ id: 'pending-1', registerId: 'register-1', syncStatus: 'pending', totalMinor: 800 }),
      order({ id: 'pending-2', registerId: 'register-2', syncStatus: 'pending', totalMinor: 500 }),
      order({ id: 'rejected', registerId: 'register-2', syncStatus: 'rejected', totalMinor: 400 }),
      order({ id: 'usd', registerId: 'register-2', currency: 'USD', totalMinor: 700 }),
    ], { ...filters, status, registerId }, 'EUR');
    expect(summary.figures.totals).toMatchObject({ grossMinor, orderCount });
    expect(summary).toMatchObject({ notSentCount });
  });
  it('counts only the chosen cashier\'s orders, and everyone\'s with no cashier chosen', () => {
    const orders = [
      order({ id: 'ana', cashierRef: 'ana@store.test' }),
      order({ id: 'ben', cashierRef: 'ben@store.test', totalMinor: 800 }),
    ];
    const ana = salesRoomFigures(orders, { ...filters, cashierId: 'ana@store.test' }, 'EUR');
    expect(ana.figures.totals).toMatchObject({ orderCount: 1, grossMinor: 1200 });
    expect(ana.periodOrders.map((o) => o.id)).toEqual(['ana']);
    expect(ana.byCashier).toEqual([{ key: 'ana@store.test', orderCount: 1, grossMinor: 1200 }]);
    const everyone = salesRoomFigures(orders, filters, 'EUR');
    expect(everyone.figures.totals).toMatchObject({ orderCount: 2, grossMinor: 2000 });
    expect(everyone.periodOrders.map((o) => o.id).sort()).toEqual(['ana', 'ben']);
  });
  it('reconciles register and cashier partitions to the period totals, with store refunds', () => {
    const sales = [
      order({ id: 'front', registerId: 'reg-1', cashierRef: 'ana', totalMinor: 500 }),
      order({ id: 'back', registerId: 'reg-2', cashierRef: 'ben', totalMinor: 900 }),
      order({ id: 'unbound', cashierRef: 'ana', totalMinor: 500 }),
      order({ id: 'back-2', registerId: 'reg-2', cashierRef: 'ben', totalMinor: 300 }),
      order({ id: 'yesterday', registerId: 'old', cashierRef: 'old', createdAt: new Date(2026, 10, 9, 12).toISOString() }),
    ];
    const refund = { id: 'refund', amountMinor: 150 };
    const dated = { ...refund, orderId: 'front', at: sales[0].createdAt };
    const { totals } = salesFigures({ range: filters.range, timezone: 'device', refunds: [dated], orders: [reportOrderFromPosOrder(sales[0])] });
    const calls = vi.mocked(salesFigures).mock.calls.length;
    const { byRegister, byCashier, figures } = salesRoomFigures(sales, filters, 'EUR', new Map([['front', [refund]]]));
    expect(byRegister).toEqual([
      { key: 'reg-2', orderCount: 2, grossMinor: 1200 }, { key: '', orderCount: 1, grossMinor: 500 },
      { key: 'reg-1', orderCount: 1, grossMinor: totals.grossMinor },
    ]);
    expect(byCashier).toEqual([{ key: 'ben', orderCount: 2, grossMinor: 1200 }, { key: 'ana', orderCount: 2, grossMinor: 1000 }]);
    for (const rows of [byRegister, byCashier]) {
      expect(rows.reduce((sum, row) => sum + row.orderCount, 0)).toBe(figures.totals.orderCount);
      expect(rows.reduce((sum, row) => sum + row.grossMinor, 0)).toBe(figures.totals.grossMinor);
    }
    for (const [input] of vi.mocked(salesFigures).mock.calls.slice(calls)) {
      expect(input.refunds).toEqual(input.orders.some((sale) => sale.id === 'front') ? [dated] : []);
    }
    const narrowed = salesRoomFigures(sales, { ...filters, registerId: 'reg-2' }, 'EUR');
    expect(narrowed.byRegister).toEqual([byRegister[0]]);
    expect(narrowed.byCashier).toEqual([byCashier[0]]);
  });
  it('puts yesterday\'s orders in the comparison, outside today\'s totals and notes', () => {
    const createdAt = new Date(2026, 10, 9, 23, 30).toISOString();
    const summary = salesRoomFigures([
      order(), order({ id: 'yesterday', createdAt, syncStatus: 'pending', totalMinor: 800 }),
      order({ id: 'usd', createdAt, currency: 'USD' }),
    ], filters, 'EUR');
    expect(summary.figures.totals).toMatchObject({ orderCount: 1, grossMinor: 1200 });
    expect(summary.figures.comparison?.totals).toMatchObject({ orderCount: 1, grossMinor: 800 });
    expect(summary).toMatchObject({ notSentCount: 0 });
  });
  it('splits a split-tender order across its methods', () => {
    const { figures } = salesRoomFigures([order({ totalMinor: 2000, payments: [
      { id: 'cash', method: 'cash', amountMinor: 500 }, { id: 'card', method: 'external', amountMinor: 1500 },
    ] })], filters, 'EUR');
    expect(figures.totals).toMatchObject({ orderCount: 1, grossMinor: 2000 });
    expect(figures.payments.rows).toHaveLength(2);
    expect(figures.payments.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ method: 'cash', amountMinor: 500 }),
      expect.objectContaining({ method: 'external', amountMinor: 1500 }),
    ]));
  });
  it('is empty for a day with no orders', () => {
    expect(salesRoomFigures([], filters, 'EUR')).toMatchObject({ notSentCount: 0,
      figures: { totals: { orderCount: 0, grossMinor: 0 }, payments: { rows: [] } } });
  });
});

describe('salesRoomFigures for applied card captures', () => {
  const filters: SalesFilters = { preset: 'today', range: { from: today, to: today }, compare: 'previous',
    status: 'all', cashierId: null, registerId: null };
  function sale(cash: number, card: number, code?: 'payment_capture_failed' | 'payment_capture_uncertain') {
    const clientPaymentId = crypto.randomUUID();
    const paymentIntentId = crypto.randomUUID();
    const payments: PosOrder['payments'] = [];
    if (cash) payments.push({ id: crypto.randomUUID(), method: 'cash', amountMinor: cash });
    if (card) payments.push({ id: clientPaymentId, method: 'external', methodId: 'card', amountMinor: card });
    return order({ id: crypto.randomUUID(), totalMinor: cash + card, payments, registerId: 'front', cashierRef: 'ana',
      warnings: code === 'payment_capture_failed' ? [{ code, clientPaymentId, paymentIntentId, holdReleased: true }]
        : code ? [{ code, clientPaymentId, paymentIntentId }] : [] });
  }
  const cash = sale(100, 0), card = sale(0, 200);
  const failed = sale(0, 400, 'payment_capture_failed'), uncertain = sale(0, 800, 'payment_capture_uncertain');
  const split = sale(1600, 3200, 'payment_capture_failed');
  const sales = countedSales([cash, card, failed, uncertain, split]);

  it.each([failed, uncertain])('lists the $totalMinor card sale with no sale, refund or payment figure', (order) => {
    const listed = countedSales([order]);
    const refunds = new Map([[order.id, [{ id: 'refund', amountMinor: 125 }]]]);
    const { periodOrders, figures } = salesRoomFigures(listed, filters, 'EUR', refunds);
    expect(periodOrders).toEqual([order]);
    expect(figures.totals).toMatchObject({ orderCount: 0, grossMinor: 0, refundsMinor: 0 });
    expect(figures.payments).toEqual({ takenMinor: 0, rows: [] });
  });

  it('keeps only the cash beside a failed card, until the cashier leaves the sale out', () => {
    const kept = salesRoomFigures([split], filters, 'EUR');
    expect(kept.figures.totals).toMatchObject({ orderCount: 0, grossMinor: 0 });
    expect(kept.figures.payments).toEqual({ takenMinor: 1600,
      rows: [{ method: 'cash', label: 'Cash', amountMinor: 1600, orders: 1 }] });
    const omitted = salesRoomFigures([split], filters, 'EUR', undefined, undefined, undefined, new Set([split.id]));
    expect(omitted.figures.payments).toEqual({ takenMinor: 0, rows: [] });
  });

  it('keeps the unknown remainder on a counting sale that owes money', () => {
    const owing = order({ payments: cash.payments, totalMinor: 300 });
    const { figures } = salesRoomFigures([owing], filters, 'EUR');
    expect(figures.totals).toMatchObject({ orderCount: 1, grossMinor: 300 });
    expect(figures.payments).toEqual({ takenMinor: 300, rows: [
      { method: 'unknown', label: '', amountMinor: 200, orders: 1 },
      { method: 'cash', label: 'Cash', amountMinor: 100, orders: 1 },
    ] });
  });

  it('counts a reversal in progress and records only the leg still held', () => {
    const reversing = sale(100, 200);
    reversing.storeSettlement = { kind: 'reverse', state: 'sending', at: reversing.createdAt, attemptId: crypto.randomUUID(),
      legs: reversing.payments.map((leg) => ({ paymentId: leg.id, commandId: crypto.randomUUID(), done: leg.method === 'external' })) };
    const { figures } = salesRoomFigures([reversing], filters, 'EUR');
    expect(figures.totals).toMatchObject({ orderCount: 1, grossMinor: 300 });
    expect(figures.payments).toEqual({ takenMinor: 100, rows: [{ method: 'cash', label: 'Cash', amountMinor: 100, orders: 1 }] });
  });

  it('keeps the store order held by a failed sale out of Where sold', () => {
    const web = storeOrder();
    const listed = countedSales([{ ...failed, storeOrderId: web.id }]);
    const result = salesRoomFigures(listed, filters, 'EUR', undefined, undefined, undefined, undefined, webStoreOrders(listed, [web]));
    expect(result.periodOrders).toEqual([{ ...failed, storeOrderId: web.id }]);
    expect(result.figures.whereSold.channel).toEqual([]);
  });

  it('uses the counting sales for the other-currency line', () => {
    expect(otherCurrencyFigures(sales.map((order) => ({ ...order, currency: 'USD' })), filters, 'EUR'))
      .toEqual([{ currency: 'USD', orderCount: 2, grossMinor: 300, averageMinor: 150 }]);
  });

  it('uses the counting sales for the register, cashier, category and their lines', () => {
    const join = () => ({ category: { id: 'clothes', name: 'Clothes' } });
    const result = salesRoomFigures(sales, filters, 'EUR', undefined, join, 'clothes');
    const expected = salesRoomFigures([cash, card], filters, 'EUR', undefined, join, 'clothes');
    expect(result.byRegister).toEqual([{ key: 'front', orderCount: 2, grossMinor: 300 }]);
    expect(result.byCashier).toEqual([{ key: 'ana', orderCount: 2, grossMinor: 300 }]);
    expect(result.categoryFigures).toEqual(expected.categoryFigures);
    expect(result.categoryFigures?.totals).toMatchObject({ orderCount: 2, grossMinor: 300 });
    expect(result.figures).toEqual({ ...expected.figures, payments: { takenMinor: 1900, rows: [
      { method: 'cash', label: 'Cash', amountMinor: 1700, orders: 2 },
      { method: 'external:card', label: 'card', amountMinor: 200, orders: 1 },
    ] } });
  });
});

describe('otherCurrencyFigures', () => {
  const filters: SalesFilters = { preset: 'today', range: { from: today, to: today }, compare: 'previous',
    status: 'all', cashierId: null, registerId: null };
  const sales = [
    order(), order({ id: 'gbp', currency: 'GBP', totalMinor: 900, registerId: 'back', cashierRef: 'ben' }),
    order({ id: 'usd', currency: 'USD', totalMinor: 500, registerId: 'front', cashierRef: 'ana', syncStatus: 'pending' }),
    { ...order({ id: 'usd-2', currency: 'USD', totalMinor: 800, registerId: 'back', cashierRef: 'ben' }), currency: 'uSd' },
  ];

  it('groups mixed-case codes outside the store currency and sorts by count, then code', () => {
    expect(otherCurrencyFigures(sales, filters, 'eur')).toEqual([
      { currency: 'USD', grossMinor: 1300, orderCount: 2, averageMinor: 650 },
      { currency: 'GBP', grossMinor: 900, orderCount: 1, averageMinor: 900 },
    ]);
    const tied = otherCurrencyFigures([sales[2], sales[1]], filters, 'EUR');
    expect(tied.map((row) => row.currency)).toEqual(['GBP', 'USD']);
  });

  it('keeps 500 yen as 500 minor units beside EUR', () => {
    const yen = order({ id: 'yen', currency: 'JPY', totalMinor: 500 });
    expect(otherCurrencyFigures([order(), yen], filters, 'EUR')).toEqual([
      { currency: 'JPY', grossMinor: 500, orderCount: 1, averageMinor: 500 },
    ]);
  });

  it.each([{ registerId: 'front' }, { cashierId: 'ana' }, { status: 'pending' }])(
    'drops excluded orders and empty currencies with %o', (filter) => {
      expect(otherCurrencyFigures(sales, { ...filters, ...filter }, 'EUR')).toEqual([
        { currency: 'USD', grossMinor: 500, orderCount: 1, averageMinor: 500 },
      ]);
    });

  it('matches each currency’s headline totals and excludes comparison-only currencies', () => {
    const yesterday = order({ id: 'cad', currency: 'CAD', createdAt: new Date(2026, 10, 9, 12).toISOString() });
    const orders = [...sales, yesterday];
    const entries = otherCurrencyFigures(orders, filters, 'EUR');
    expect(entries.map((row) => row.currency)).toEqual(['USD', 'GBP']);
    for (const entry of entries) {
      const { grossMinor, orderCount, averageMinor } = salesRoomFigures(orders, filters, entry.currency).figures.totals;
      expect(entry).toEqual({ currency: entry.currency, grossMinor, orderCount, averageMinor });
    }
  });
});

describe('salesRoomFigures with left-out orders', () => {
  const filters: SalesFilters = { preset: 'today', range: { from: today, to: today }, compare: 'previous',
    status: 'all', cashierId: null, registerId: null };
  const sales = [order({ id: 'first', registerId: 'reg-1', cashierRef: 'ana', totalMinor: 500, syncStatus: 'pending' }),
    order({ id: 'second', registerId: 'reg-1', cashierRef: 'ana', totalMinor: 700 }),
    order({ id: 'third', registerId: 'reg-2', cashierRef: 'ben', totalMinor: 800 }), order({ id: 'usd', currency: 'USD' })];

  it('an empty left-out set changes nothing', () => {
    expect(salesRoomFigures(sales, filters, 'EUR', undefined, undefined, undefined, new Set())).toEqual(salesRoomFigures(sales, filters, 'EUR'));
  });

  it('leaves a left-out order out of figures, registers and cashiers', () => {
    const result = salesRoomFigures(sales, filters, 'EUR', undefined, undefined, undefined, new Set(['first', 'usd']));
    expect(result.figures.totals).toMatchObject({ orderCount: 2, grossMinor: 1500 });
    expect(result.byRegister).toEqual([{ key: 'reg-2', orderCount: 1, grossMinor: 800 }, { key: 'reg-1', orderCount: 1, grossMinor: 700 }]);
    expect(result.byCashier).toEqual([{ key: 'ben', orderCount: 1, grossMinor: 800 }, { key: 'ana', orderCount: 1, grossMinor: 700 }]);
    expect(result.periodOrders.map(({ id }) => id).sort()).toEqual(['first', 'second', 'third']);
    expect(result.notSentCount).toBe(1);
    const other = salesRoomFigures(sales, filters, 'EUR', undefined, undefined, undefined, new Set(['third']));
    expect(other.byRegister).toEqual([{ key: 'reg-1', orderCount: 2, grossMinor: 1200 }]);
    expect(other.byCashier).toEqual([{ key: 'ana', orderCount: 2, grossMinor: 1200 }]);
  });

  it("a left-out order's store refund leaves with it", () => {
    const pair = sales.slice(0, 2);
    const refunds = storeRefundsByLocalOrder(pair, [storeOrder({ clientOrderId: 'first', refunds: [{ id: 'refund', amountMinor: 500 }] })]);
    expect(salesRoomFigures(pair, filters, 'EUR', refunds).figures.refunds).toEqual({ count: 1, amountMinor: 500, orders: 1,
      rows: [{ id: 'refund', orderId: 'first', at: pair[0].createdAt, amountMinor: 500 }] });
    const { figures } = salesRoomFigures(pair, filters, 'EUR', refunds, undefined, undefined, new Set(['first']));
    expect(figures.refunds).toEqual({ count: 0, amountMinor: 0, orders: 0, rows: [] });
  });

  it('every order left out counts none', () => {
    const result = salesRoomFigures(sales, filters, 'EUR', undefined, undefined, undefined, new Set(sales.map(({ id }) => id)));
    expect(result.figures.totals).toMatchObject({ orderCount: 0, grossMinor: 0 });
    expect(result.byRegister).toEqual([]);
    expect(result.byCashier).toEqual([]);
  });

  it("drops a left-out order's lines from the category figures", () => {
    const join = catalogueLineJoin([{ id: 'shirt', categories: [{ id: 'clothes', name: 'Clothes' }] }], createPosConnector().traits.product);
    const result = salesRoomFigures(sales, filters, 'EUR', undefined, join, 'clothes', new Set(['third']));
    expect(result.categoryFigures?.products).toMatchObject([{ name: 'Shirt', netMinor: 1200 }]);
    expect(result.categoryFigures?.totals.orderCount).toBe(2);
  });
});

describe('salesRoomFigures category filter', () => {
  const filters: SalesFilters = { preset: 'today', range: { from: today, to: today }, compare: 'previous',
    status: 'all', cashierId: null, registerId: null };
  const drinks = { id: 'drinks', name: 'Drinks' };
  const food = { id: 'food', name: 'Food' };
  const join = catalogueLineJoin([{ id: 'A', categories: [drinks] }, { id: 'B', categories: [drinks] },
    { id: 'C', categories: [food] }, { id: 'D', categories: [] }], createPosConnector().traits.product);
  const sales = [['A', 'C', 'D'], ['B'], ['C']].map((ids, index) => {
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
    for (const id of ids) builder.addLine({ productId: id, name: id, unitPrice: { amount: id === 'C' ? 500 : 100, currency: 'EUR' } });
    builder.addPayment({ method: 'cash', amountMinor: builder.getSnapshot().totalMinor });
    return order({ ...finalizeOrder(builder.getSnapshot()), id: `order-${index}`, createdAt: new Date(2026, 10, 10, 12).toISOString() });
  });
  const all = salesRoomFigures(sales, filters, 'EUR', undefined, join);

  it('counts orders with a Drinks line and leaves the full figures unchanged', () => {
    const result = salesRoomFigures(sales, filters, 'EUR', undefined, join, drinks.id);
    expect(result.categoryFigures?.products.map(({ name }) => name).sort()).toEqual(['A', 'B']);
    expect(result.categoryFigures?.totals.orderCount).toBe(2);
    expect(all).not.toHaveProperty('categoryFigures');
    expect(result.figures).toEqual(all.figures);
    expect(result.byRegister).toEqual(all.byRegister);
    expect(result.byCashier).toEqual(all.byCashier);
  });

  it('offers only named categories, sorted by name rather than amount', () => {
    expect(all.figures.categories.map(({ key }) => key)).toContain('');
    expect(reportCategoryOptions(all.figures)).toEqual([drinks, food]);
  });

  it.each([drinks, food])('matches the $name row in Categories and never includes D', ({ id }) => {
    const category = all.figures.categories.find(({ key }) => key === id)!;
    const { products } = salesRoomFigures(sales, filters, 'EUR', undefined, join, id).categoryFigures!;
    expect(products.map(({ name }) => name)).not.toContain('D');
    expect(products.reduce((sum, product) => sum + product.quantity, 0)).toBe(category.quantity);
    expect(products.reduce((sum, product) => sum + product.netMinor, 0)).toBe(category.netMinor);
  });
});

describe('salesRoomFigures periodOrders', () => {
  const filters: SalesFilters = { preset: 'today', range: { from: today, to: today }, compare: 'previous',
    status: 'all', cashierId: null, registerId: null };
  const at = (day: number, hour: number) => new Date(2026, 10, day, hour, 0).toISOString();
  it('lists the period\'s orders newest first', () => {
    const { periodOrders } = salesRoomFigures([
      order({ id: 'noon', createdAt: at(10, 12) }), order({ id: 'evening', createdAt: at(10, 18) }),
      order({ id: 'morning', createdAt: at(10, 9) }),
    ], filters, 'EUR');
    expect(periodOrders.map((row) => row.id)).toEqual(['evening', 'noon', 'morning']);
  });
  it('leaves out an order from an earlier day', () => {
    const { periodOrders } = salesRoomFigures([
      order({ id: 'earlier', createdAt: at(9, 12) }), order({ id: 'today', createdAt: at(10, 12) }),
    ], filters, 'EUR');
    expect(periodOrders.map((row) => row.id)).toEqual(['today']);
  });
});

describe('closureScopeFor', () => {
  it('scopes today, the bound register and the store', () => {
    expect(closureScopeFor({ today, boundRegisterId: 'register-1', storeKey }))
      .toEqual({ from: today, to: today, registerId: 'register-1', storeKey });
  });
  it('an unbound till matches no register', () => {
    for (const boundRegisterId of [null, undefined]) {
      const scope = closureScopeFor({ today, boundRegisterId, storeKey });
      expect(scope.registerId).toBe('unbound');
      expect(selectClosureRows([closure()], scope, 'device')).toEqual([]);
    }
  });
  it('with selectClosureRows keeps today\'s closures of this register and store, newest first', () => {
    const rows = [
      closure({ id: 'A' }), closure({ id: 'B', closed_at: new Date(2026, 10, 10, 17).toISOString() }),
      closure({ id: 'C', register_id: 'register-2' }), closure({ id: 'D', business_day: '2026-11-09' }),
      closure({ id: 'E', store_key: 'https://other.test' }),
    ];
    expect(selectClosureRows(rows, closureScopeFor({ today, boundRegisterId: 'register-1', storeKey }), 'device').map((row) => row.id))
      .toEqual(['B', 'A']);
  });
});

describe('closureVarianceMinor', () => {
  it('sums every tender', () => {
    expect(closureVarianceMinor({ variance: { cash: -200, external: 50 } })).toBe(-150);
    expect(closureVarianceMinor({ variance: {} })).toBe(0);
  });
});

describe('csv', () => {
  it('exportCsv with csvLabel gives WCPOS\'s English header', () => {
    expect(exportCsv([closure()], 2, csvLabel).split('\r\n')[0]).toBe(
      '"Business day","Closure","Register","Store","Opened","Closed","Closer","Expected (cash)","Counted (cash)","Variance (cash)","Status","Note"',
    );
  });
  it('csvLabel falls back to the key', () => {
    expect(csvLabel('reports.unknown')).toBe('reports.unknown');
  });
  it('closuresCsvFilename uses the scope days', () => {
    expect(closuresCsvFilename({ from: today, to: today })).toBe('closures-2026-11-10-2026-11-10.csv');
  });
  it('downloadCsv clicks a download link for a CSV blob and frees it', () => {
    URL.createObjectURL = vi.fn(() => 'blob:csv');
    URL.revokeObjectURL = vi.fn();
    let clicked!: HTMLAnchorElement;
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked = this;
      expect(document.body.contains(this)).toBe(true);
      expect(this.hidden).toBe(true);
    });
    downloadCsv('closures-x.csv', 'a,b');
    expect(clicked.download).toBe('closures-x.csv');
    expect(clicked.href).toMatch(/blob:csv$/);
    const blob = vi.mocked(URL.createObjectURL).mock.calls[0][0] as Blob;
    expect(blob).toBeInstanceOf(Blob);
    expect(blob.type).toBe('text/csv;charset=utf-8');
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:csv');
    expect(document.body.querySelector('a')).toBeNull();
  });
});

describe('closure filters', () => {
  it('showsTodayClosures only for the own register when the range holds today', () => {
    expect(showsTodayClosures({ from: today, to: today }, today, true)).toBe(true);
    expect(showsTodayClosures({ from: '2026-11-03', to: '2026-11-10' }, today, true)).toBe(true);
    expect(showsTodayClosures({ from: '2026-11-09', to: '2026-11-09' }, today, true)).toBe(false);
    expect(showsTodayClosures({ from: today, to: today }, today, false)).toBe(false);
  });
  it('byCashier keeps every row for null and the cashier\'s rows otherwise', () => {
    const rows = [{ id: 'a', by: 'user-1' }, { id: 'b', by: 'user-2' }, { id: 'c', by: null }];
    expect(byCashier(rows, null, (row) => row.by)).toEqual(rows);
    expect(byCashier(rows, 'user-2', (row) => row.by)).toEqual([{ id: 'b', by: 'user-2' }]);
  });
  it('closureCashierOptions dedupes, falls back to the id and sorts by label', () => {
    expect(closureCashierOptions(['user-2', 'user-1', 'user-2', 'user-9'], { 'user-1': 'Zoe', 'user-2': 'Ana' })).toEqual([
      { value: 'user-2', label: 'Ana' }, { value: 'user-9', label: 'user-9' }, { value: 'user-1', label: 'Zoe' },
    ]);
  });
});

describe('salesRoomFigures with the store\'s refunds', () => {
  const filters: SalesFilters = { preset: 'today', range: { from: today, to: today }, compare: 'previous',
    status: 'all', cashierId: null, registerId: null };
  const lastInput = () => vi.mocked(salesFigures).mock.calls.at(-1)![0];

  it('counts a store refund on the till\'s sale', () => {
    const sales = [order({ id: 'sale-1' }), order({ id: 'sale-2', totalMinor: 800 })];
    const refunds = storeRefundsByLocalOrder(sales, [storeOrder({ clientOrderId: 'sale-1', refunds: [{ id: 'r1', amountMinor: 500 }] })]);
    const { figures } = salesRoomFigures(sales, filters, 'EUR', refunds);
    expect(figures.refunds).toEqual({ count: 1, amountMinor: 500, orders: 1,
      rows: [{ id: 'r1', orderId: 'sale-1', at: sales[0].createdAt, amountMinor: 500 }] });
    expect(figures.totals).toMatchObject({ grossMinor: 2000, refundBasis: 'dated', grossAfterRefundsMinor: 1500 });
    expect(lastInput().refunds).toEqual([{ id: 'r1', orderId: 'sale-1', at: sales[0].createdAt, amountMinor: 500 }]);
    expect(lastInput().orders.every((o) => o.refunds.length === 0)).toBe(true);
  });
  it('two refunds on one sale count twice, on one order', () => {
    const sales = [order({ id: 'sale-1' }), order({ id: 'sale-2', totalMinor: 800 })];
    const refunds = storeRefundsByLocalOrder(sales, [storeOrder({ clientOrderId: 'sale-1',
      refunds: [{ id: 'r1', amountMinor: 300 }, { id: 'r2', amountMinor: -200 }] })]);
    expect(refunds.get('sale-1')).toEqual([{ id: 'r1', amountMinor: 300 }, { id: 'r2', amountMinor: 200 }]);
    const { figures } = salesRoomFigures(sales, filters, 'EUR', refunds);
    expect(figures.refunds).toEqual({ count: 2, amountMinor: 500, orders: 1, rows: [
      { id: 'r1', orderId: 'sale-1', at: sales[0].createdAt, amountMinor: 300 },
      { id: 'r2', orderId: 'sale-1', at: sales[0].createdAt, amountMinor: 200 },
    ] });
    expect(figures.totals.orderCount).toBe(2);
  });
  it('a refund without a date counts on its sale\'s day, not in a later period', () => {
    const yesterday = order({ id: 'yesterday', createdAt: new Date(2026, 10, 9, 12, 0).toISOString() });
    const refunds = storeRefundsByLocalOrder([yesterday], [storeOrder({ clientOrderId: 'yesterday', refunds: [{ id: 'r1', amountMinor: 400 }] })]);
    const { figures } = salesRoomFigures([yesterday], filters, 'EUR', refunds);
    expect(figures.refunds).toEqual({ count: 0, amountMinor: 0, orders: 0, rows: [] });
    expect(figures.comparison?.totals).toMatchObject({ grossMinor: 1200, grossAfterRefundsMinor: 800 });
  });
  it('ignores refunds on store orders the till did not make', () => {
    const sales = [order({ id: 'sale-1', storeOrderId: 'store-mine' })];
    const refunds = storeRefundsByLocalOrder(sales, [
      storeOrder({ id: 'store-other', clientOrderId: 'other-till', refunds: [{ id: 'r1', amountMinor: 500 }] }),
      storeOrder({ id: 'store-admin', refunds: [{ id: 'r2', amountMinor: 700 }] }),
      storeOrder({ id: 'store-mine', refunds: [] }),
    ]);
    expect(refunds.size).toBe(0);
    expect(salesRoomFigures(sales, filters, 'EUR', refunds).figures.refunds).toEqual({ count: 0, amountMinor: 0, orders: 0, rows: [] });
  });
  it('matches a store order by clientOrderId or by the sale\'s storeOrderId', () => {
    const sales = [order({ id: 'by-client' }), order({ id: 'by-store-id', storeOrderId: 'store-2' })];
    const refunds = storeRefundsByLocalOrder(sales, [
      storeOrder({ id: 'store-1', clientOrderId: 'by-client', refunds: [{ id: 'r1', amountMinor: 100 }] }),
      storeOrder({ id: 'store-2', refunds: [{ id: 'r2', amountMinor: 200 }] }),
    ]);
    expect([...refunds.entries()]).toEqual([
      ['by-client', [{ id: 'r1', amountMinor: 100 }]], ['by-store-id', [{ id: 'r2', amountMinor: 200 }]],
    ]);
    expect(salesRoomFigures(sales, filters, 'EUR', refunds).figures.refunds).toEqual({ count: 2, amountMinor: 300, orders: 2, rows: [
      { id: 'r1', orderId: 'by-client', at: sales[0].createdAt, amountMinor: 100 },
      { id: 'r2', orderId: 'by-store-id', at: sales[1].createdAt, amountMinor: 200 },
    ] });
  });
  it('a refund is filtered out with its sale', () => {
    const sales = [
      order({ id: 'kept', registerId: 'register-1', cashierRef: 'ana@store.test' }),
      order({ id: 'other-register', registerId: 'register-2', cashierRef: 'ana@store.test' }),
      order({ id: 'other-cashier', registerId: 'register-1', cashierRef: 'ben@store.test' }),
      order({ id: 'pending', registerId: 'register-1', cashierRef: 'ana@store.test', syncStatus: 'pending' }),
      order({ id: 'usd', registerId: 'register-1', cashierRef: 'ana@store.test', currency: 'USD' }),
    ];
    const refunds = storeRefundsByLocalOrder(sales, sales.map((sale) =>
      storeOrder({ id: `store-${sale.id}`, clientOrderId: sale.id, refunds: [{ id: `r-${sale.id}`, amountMinor: 100 }] })));
    expect(refunds.size).toBe(5);
    const { figures } = salesRoomFigures(sales, { ...filters, registerId: 'register-1', cashierId: 'ana@store.test', status: 'applied' }, 'EUR', refunds);
    expect(figures.refunds).toEqual({ count: 1, amountMinor: 100, orders: 1,
      rows: [{ id: 'r-kept', orderId: 'kept', at: sales[0].createdAt, amountMinor: 100 }] });
    expect(lastInput().refunds?.map((refund) => refund.orderId)).toEqual(['kept']);
  });
  it('without store refunds the figures are unchanged', () => {
    const sales = [order({ id: 'sale-1' }), order({ id: 'yesterday', createdAt: new Date(2026, 10, 9, 12, 0).toISOString() })];
    const { figures } = salesRoomFigures(sales, filters, 'EUR');
    const input = lastInput();
    expect(Object.keys(input).sort()).toEqual(['bucket', 'compare', 'orders', 'range', 'timezone']);
    expect(figures.totals.refundBasis).toBe('embedded');
    expect(JSON.stringify(figures)).toBe(JSON.stringify(salesFigures({ orders: input.orders, range: filters.range,
      compare: input.compare, timezone: 'device', bucket: 'hour' })));
  });
  it('charts a one-day range by local hour', () => {
    const sales = [order(), order({ id: 'morning', totalMinor: 800, createdAt: new Date(2026, 10, 10, 9, 15).toISOString() })];
    const { figures } = salesRoomFigures(sales, filters, 'EUR');
    const { hourly } = figures;
    expect(hourly).toHaveLength(24);
    expect(hourly?.map((point) => point.hour)).toEqual(Array.from({ length: 24 }, (_, hour) => hour));
    expect(hourly?.[12]).toMatchObject({ grossMinor: 1200, orderCount: 1 });
    expect(hourly?.[9]).toMatchObject({ grossMinor: 800, orderCount: 1 });
    expect(hourly?.filter(({ hour }) => hour !== 12 && hour !== 9).every(({ orderCount }) => orderCount === 0)).toBe(true);
    expect(hourly?.reduce((sum, point) => sum + point.grossMinor, 0)).toBe(figures.totals.grossMinor);
    expect(figures.comparison?.hourly).toHaveLength(24);
  });
  it('keeps a multi-day range charted by day', () => {
    const { figures } = salesRoomFigures([order()], { ...filters, preset: 'custom', range: { from: '2026-11-04', to: '2026-11-10' } }, 'EUR');
    expect(figures.hourly).toBeUndefined();
    expect(figures.series).toHaveLength(7);
  });
  it('store refunds leave gross, net and tax unchanged', () => {
    const sales = [order({ id: 'sale-1' }), order({ id: 'sale-2', totalMinor: 800 })];
    const without = salesRoomFigures(sales, filters, 'EUR').figures;
    const refunds = storeRefundsByLocalOrder(sales, [storeOrder({ clientOrderId: 'sale-2', refunds: [{ id: 'r1', amountMinor: 800 }] })]);
    const withRefunds = salesRoomFigures(sales, filters, 'EUR', refunds).figures;
    for (const key of ['grossMinor', 'netMinor', 'taxMinor', 'orderCount'] as const) expect(withRefunds.totals[key]).toBe(without.totals[key]);
    expect(withRefunds.payments).toEqual(without.payments);
    expect(withRefunds.taxes).toEqual(without.taxes);
  });
});

describe('a sale sent again after the clock was put right counts when it was sent again (#2335)', () => {
  const at = (day: number, hour = 12, minute = 0) => new Date(2027, 0, day, hour, minute).toISOString();
  const on = (day: number): SalesFilters => ({ preset: 'custom', range: { from: `2027-01-0${day}`, to: `2027-01-0${day}` }, compare: 'previous',
    status: 'all', cashierId: null, registerId: null });
  // Rung up with the clock 30 hours ahead.
  const ahead = (more: Partial<PosOrder> = {}) => order({ id: 'S', totalMinor: 1000, taxMinor: 100, createdAt: at(3, 6), sendAt: at(2, 0, 29), ...more });
  const figuresOn = (day: number, sales = [ahead()], refunds?: StoreOrder['refunds'], older: PosOrder[] = []) => salesRoomFigures(sales, on(day), 'EUR',
    refunds && storeRefundsByLocalOrder([...older, ...sales], [storeOrder({ clientOrderId: 'S', refunds })], true), undefined, undefined, undefined, undefined, older);
  const ids = (orders: PosOrder[]) => orders.map(({ id }) => id);

  it('row 1: counts once on the day and hour of the resend', () => {
    const { figures, periodOrders } = figuresOn(2);
    expect(figures.totals).toMatchObject({ orderCount: 1, grossMinor: 1000, taxMinor: 100 });
    expect(figures.payments.rows).toMatchObject([{ method: 'cash', amountMinor: 1000 }]);
    expect(figures.hourly?.filter(({ grossMinor }) => grossMinor)).toMatchObject([{ hour: 0, grossMinor: 1000 }]);
    expect(ids(periodOrders)).toEqual(['S']);
  });

  it('rows 2 and 3: on its own day it is in the comparison only', () => {
    const { figures, periodOrders } = figuresOn(3);
    expect(figures.totals).toMatchObject({ orderCount: 0, grossMinor: 0 });
    expect(figures.payments).toEqual({ rows: [], takenMinor: 0 });
    expect(periodOrders).toEqual([]);
    expect(figures.comparison?.totals).toMatchObject({ orderCount: 1, grossMinor: 1000 });
  });

  it.each([[2, 400, 1], [3, 0, 0]])('row 7: its refund without a date, on %i January: %i', (day, amountMinor, listed) => {
    const { figures, periodRefunds } = figuresOn(day, [ahead()], [{ id: 'r1', amountMinor: 400 }]);
    expect(figures.refunds).toMatchObject({ amountMinor, count: listed });
    expect(periodRefunds).toHaveLength(listed);
  });

  it('row 8: of its refund on 4 January only the refund counts there, once', () => {
    const { figures, periodOrders } = figuresOn(4, [], [{ id: 'r1', amountMinor: 400, refundedAt: at(4) }], [ahead()]);
    expect(figures.refunds).toMatchObject({ amountMinor: 400, count: 1 });
    expect(figures.totals.orderCount).toBe(0);
    expect(periodOrders).toEqual([]);
  });

  it.each([[2, 1], [3, 0]])('row 9: still not sent, on %i January it is counted as such: %i', (day, count) => {
    expect(figuresOn(day, [ahead({ syncStatus: 'pending' })]).notSentCount).toBe(count);
  });

  it('lists the sales, and their undated refunds, by that time, newest first', () => {
    const sales = [ahead(), order({ id: 'noon', createdAt: at(2) }), order({ id: 'early', createdAt: at(1), sendAt: at(2, 15) })];
    const refunds = storeRefundsByLocalOrder(sales, sales.map(({ id }) => storeOrder({ id: `store-${id}`, clientOrderId: id, refunds: [{ id: `r-${id}`, amountMinor: 100 }] })), true);
    const { periodOrders, periodRefunds } = salesRoomFigures(sales, on(2), 'EUR', refunds);
    expect(ids(periodOrders)).toEqual(['early', 'noon', 'S']);
    expect(periodRefunds.map(({ id }) => id)).toEqual(['r-early', 'r-noon', 'r-S']);
  });
});

describe('salesRoomFigures counts a refund on its own day (plugin contract 23)', () => {
  const at = (day: number, hour = 12, minute = 0) => new Date(2026, 10, day, hour, minute).toISOString();
  const TODAY = 10, YESTERDAY = 9, OLD = -30; // 40 days before 10 November
  const on = (day: number, more: Partial<SalesFilters> = {}): SalesFilters => {
    const date = localDay(new Date(2026, 10, day));
    return { preset: 'custom', range: { from: date, to: date }, compare: 'previous', status: 'all', cashierId: null, registerId: null, ...more };
  };
  const sale = (day: number, more: Partial<PosOrder> = {}) =>
    order({ id: 'S', totalMinor: 1000, registerId: 'B', cashierRef: 'ben', createdAt: at(day), ...more });
  const other = order({ id: 'other', totalMinor: 700, registerId: 'A', cashierRef: 'ana', createdAt: at(TODAY, 9) });
  const refund = (amountMinor: number, refundedAt?: string, id = `r${amountMinor}`) => ({ id, amountMinor, refundedAt });
  type Refund = ReturnType<typeof refund>;
  /** The page's split: sales from the day before the period on are its own, S from before that comes with the refunds. */
  function figuresOf(s: PosOrder, refunds: Refund[], filters: SalesFilters, { dated = true, leftOut }: { dated?: boolean; leftOut?: Set<string> } = {}) {
    const old = s.createdAt < at(YESTERDAY, 0);
    const [sales, older] = old ? [[other], [s]] : [[other, s], []];
    const store = storeRefundsByLocalOrder([...older, ...sales], [storeOrder({ clientOrderId: 'S', refunds })], dated);
    const run = (map?: typeof store) => salesRoomFigures(sales, filters, 'EUR', map, undefined, undefined, leftOut, undefined, map && older);
    return { ...run(store), without: run() };
  }
  const refunded = (result: ReturnType<typeof figuresOf>) => [result.figures.refunds.amountMinor, result.figures.refunds.orders];

  it.each<[string, PosOrder, Refund[], number, [number, number]]>([
    ['1: sold and refunded today', sale(TODAY), [refund(400, at(TODAY))], TODAY, [400, 1]],
    ['2: sold yesterday, refunded today, on today', sale(YESTERDAY), [refund(400, at(TODAY))], TODAY, [400, 1]],
    ['3: sold yesterday, refunded today, on yesterday', sale(YESTERDAY), [refund(400, at(TODAY))], YESTERDAY, [0, 0]],
    ['4: sold 40 days ago, refunded today', sale(OLD), [refund(400, at(TODAY))], TODAY, [400, 1]],
    ['5: sold 40 days ago, refunded 20 days ago and today', sale(OLD), [refund(400, at(-10)), refund(100, at(TODAY))], TODAY, [100, 1]],
  ])('row %s; no sale figure changes', (_, s, refunds, day, expected) => {
    const result = figuresOf(s, refunds, on(day));
    expect(refunded(result)).toEqual(expected);
    const { figures, without } = result;
    for (const key of ['grossMinor', 'netMinor', 'taxMinor', 'discountMinor', 'orderCount'] as const)
      expect(figures.totals[key]).toBe(without.figures.totals[key]);
    for (const key of ['payments', 'taxes', 'products', 'categories', 'cashiers', 'whereSold'] as const) expect(figures[key]).toEqual(without.figures[key]);
    for (const key of ['periodOrders', 'notSentCount', 'byRegister', 'byCashier'] as const) expect(result[key]).toEqual(without[key]);
  });

  it('row 4: the older sale is in no list and no count, also when it is not sent yet', () => {
    const result = figuresOf(sale(OLD, { syncStatus: 'pending' }), [refund(400, at(TODAY))], on(TODAY));
    expect(refunded(result)).toEqual([400, 1]);
    expect(result.periodOrders.map(({ id }) => id)).toEqual(['other']);
    expect(result.figures.totals).toMatchObject({ orderCount: 1, grossMinor: 700, grossAfterRefundsMinor: 300 });
    expect(result.notSentCount).toBe(0);
  });

  it.each([['without a date', undefined], ['with a date nobody can read', 'soon']])('row 6: a refund %s counts on its sale\'s day', (_, refundedAt) => {
    expect(refunded(figuresOf(sale(YESTERDAY), [refund(400, refundedAt)], on(TODAY)))).toEqual([0, 0]);
    expect(refunded(figuresOf(sale(YESTERDAY), [refund(400, refundedAt)], on(YESTERDAY)))).toEqual([400, 1]);
  });

  it('row 7: below contract 23 a dated refund counts on its sale\'s day, the comparison included', () => {
    const result = figuresOf(sale(YESTERDAY), [refund(400, at(TODAY))], on(TODAY), { dated: false });
    expect(refunded(result)).toEqual([0, 0]);
    expect(result.figures.comparison?.totals).toMatchObject({ grossMinor: 1000, grossAfterRefundsMinor: 600 });
    expect(refunded(figuresOf(sale(YESTERDAY), [refund(400, at(TODAY))], on(YESTERDAY), { dated: false }))).toEqual([400, 1]);
  });

  it.each<[string, Partial<PosOrder>, Partial<SalesFilters>, number]>([
    ['8: another register', {}, { registerId: 'A' }, 0], ['8: its register', {}, { registerId: 'B' }, 400],
    ['9: another cashier', {}, { cashierId: 'ana' }, 0], ['9: its cashier', {}, { cashierId: 'ben' }, 400],
    ['10: another currency', { currency: 'USD' }, {}, 0],
    ['rule 6: another status', {}, { status: 'pending' }, 0], ['rule 6: its status', {}, { status: 'applied' }, 400],
  ])('row %s, on a sale from 40 days ago', (_, more, filters, amountMinor) => {
    expect(refunded(figuresOf(sale(OLD, more), [refund(400, at(TODAY))], on(TODAY, filters)))[0]).toBe(amountMinor);
  });

  it('row 14: an older sale that does not count, or is left out, brings no refund', () => {
    const failed = sale(OLD, { payments: [{ id: 'card', method: 'external', methodId: 'card', amountMinor: 1000 }],
      warnings: [{ code: 'payment_capture_failed', clientPaymentId: 'card', paymentIntentId: 'pi', holdReleased: true }] });
    expect(countedSales([failed])).toEqual([failed]); // the look-up hands it over; the figures leave it out
    expect(refunded(figuresOf(failed, [refund(400, at(TODAY))], on(TODAY)))).toEqual([0, 0]);
    expect(refunded(figuresOf(sale(OLD), [refund(400, at(TODAY))], on(TODAY), { leftOut: new Set(['S']) }))).toEqual([0, 0]);
  });

  it('row 15: a refund of yesterday is in the comparison only', () => {
    const result = figuresOf(sale(YESTERDAY), [refund(400, at(YESTERDAY, 15))], on(TODAY));
    expect(refunded(result)).toEqual([0, 0]);
    expect(result.figures.comparison?.totals).toMatchObject({ grossMinor: 1000, grossAfterRefundsMinor: 600 });
    expect(result.figures.totals.grossAfterRefundsMinor).toBe(700);
  });

  it('row 16: near midnight a refund is on the local day of its instant', () => {
    const refunds = [refund(300, at(YESTERDAY, 23, 59)), refund(100, at(TODAY, 0, 0))];
    expect(refunded(figuresOf(sale(OLD), refunds, on(YESTERDAY)))).toEqual([300, 1]);
    expect(refunded(figuresOf(sale(OLD), refunds, on(TODAY)))).toEqual([100, 1]);
    // The same instant written with another offset is the same day.
    const local = new Date(at(TODAY, 0, 0)).getTime() + 5 * 3_600_000;
    expect(refunded(figuresOf(sale(OLD), [refund(100, new Date(local).toISOString().replace('Z', '+05:00'))], on(TODAY)))).toEqual([100, 1]);
  });

  it('a sale that is in the period\'s list too counts its refund once', () => {
    const s = sale(TODAY);
    const refunds = storeRefundsByLocalOrder([s, s], [storeOrder({ clientOrderId: 'S', refunds: [refund(400, at(TODAY))] })], true);
    expect(salesRoomFigures([s], on(TODAY), 'EUR', refunds, undefined, undefined, undefined, undefined, [s]).figures.refunds)
      .toMatchObject({ count: 1, amountMinor: 400 });
    // Its own filters decide, not the older copy.
    expect(salesRoomFigures([s], on(TODAY, { registerId: 'A' }), 'EUR', refunds, undefined, undefined, undefined, undefined, [s]).figures.refunds.count).toBe(0);
  });

  describe('the Refunds report lists each refund', () => {
    const S = sale(TODAY, { id: 'sale-0000000S' }), T = sale(TODAY, { id: 'sale-0000000T', registerId: 'A', createdAt: at(TODAY, 9) });
    /** The report's cells; every row's amount together is the card's figure. */
    function cells(sales: PosOrder[], refunds: Record<string, (Refund & { reason?: string })[]>, filters: SalesFilters, { dated = true, older = [] as PosOrder[] } = {}) {
      const store = Object.entries(refunds).map(([clientOrderId, list]) => storeOrder({ id: `store-${clientOrderId}`, clientOrderId, refunds: list }));
      const { figures, periodRefunds, periodOrders } = salesRoomFigures(sales, filters, 'EUR',
        storeRefundsByLocalOrder([...sales, ...older], store, dated), undefined, undefined, undefined, undefined, older);
      expect(periodRefunds.reduce((sum, { amountMinor }) => sum + amountMinor, 0)).toBe(figures.refunds.amountMinor);
      return reportPanel('refunds', { figures, refunds: periodRefunds, orders: periodOrders, today,
        ctx: { formatMoney: (value) => `€${value}`, exponent: 2, locale: 'en-GB' } }).table;
    }

    it('two refunds on two orders, the newest first', () => {
      const table = cells([S, T], { [S.id]: [{ ...refund(400, at(TODAY, 13, 5)), reason: 'Too small' }], [T.id]: [refund(100, at(TODAY, 15, 30))] }, on(TODAY));
      expect(table.rows.map((row) => row.cells)).toEqual([['0000000T', '15:30', '—', '€1.00'], ['0000000S', '13:05', 'Too small', '€4.00']]);
      expect(table.total).toEqual(['Refunded', '', '', '€5.00']);
    });

    it('two refunds on one order are two rows', () => {
      const table = cells([S], { [S.id]: [refund(400, at(TODAY, 13)), refund(100, at(TODAY, 14))] }, on(TODAY));
      expect(table.rows.map((row) => row.cells)).toEqual([['0000000S', '14:00', '—', '€1.00'], ['0000000S', '13:00', '—', '€4.00']]);
      expect(table.total).toEqual(['Refunded', '', '', '€5.00']);
    });

    it('a week shows the date, with the year, of the refund and not of its sale', () => {
      const week = on(TODAY, { range: { from: '2026-11-09', to: '2026-11-15' } });
      const table = cells([S], { [S.id]: [refund(400, at(12, 9, 5))] }, week);
      // The comma after an English weekday depends on the runtime's own language data.
      expect(table.rows.map((row) => row.cells.map((cell) => cell.replace(',', '')))).toEqual([['0000000S', 'Thu 12 Nov 2026 09:05', '—', '€4.00']]);
    });

    it('a refund of today on a sale from before the period has that sale\'s reference', () => {
      const old = sale(OLD, { id: 'sale-0000000O', serverRefs: { orderId: 'store-7', displayId: '7', totalMinor: 1000 } });
      expect(cells([S], { [old.id]: [refund(400, at(TODAY, 13))] }, on(TODAY), { older: [old] }).rows.map((row) => row.cells))
        .toEqual([['0000000O · #7', '13:00', '—', '€4.00']]);
    });

    it('a refund without a date of its own has a dash and stands last, in the order of the sales', () => {
      const refunds = { [T.id]: [{ ...refund(100), reason: 'Torn' }, refund(300, at(TODAY, 8))], [S.id]: [{ ...refund(400), reason: 'Too small' }] };
      expect(cells([T, S], refunds, on(TODAY)).rows.map((row) => row.cells))
        .toEqual([['0000000T', '08:00', '—', '€3.00'], ['0000000S', '—', 'Too small', '€4.00'], ['0000000T', '—', 'Torn', '€1.00']]);
      // Below plugin contract 23 no refund's own date is used.
      expect(cells([S], { [S.id]: [{ ...refund(400, at(TODAY, 13)), reason: 'Too small' }] }, on(TODAY), { dated: false }).rows.map((row) => row.cells))
        .toEqual([['0000000S', '—', 'Too small', '€4.00']]);
    });

    it('leaves out a refund of another day and one on another register\'s sale', () => {
      const refunds = { [S.id]: [refund(400, at(TODAY, 13)), refund(200, at(TODAY + 1))], [T.id]: [refund(100, at(TODAY, 15))] };
      expect(cells([S, T], refunds, on(TODAY, { registerId: 'B' })).rows.map((row) => row.cells)).toEqual([['0000000S', '13:00', '—', '€4.00']]);
    });
  });
});

describe('storeOrderIdsUnread', () => {
  it('returns a local sale\'s storeOrderId that no store order matches', () => {
    expect(storeOrderIdsUnread([order({ id: 'reopened', storeOrderId: 'store-old' })], [storeOrder({ id: 'store-1', clientOrderId: 'other' })]))
      .toEqual(['store-old']);
    expect(storeOrderIdsUnread([order({ id: 'reopened', storeOrderId: 'store-old' })], [])).toEqual(['store-old']);
  });
  it('leaves out a sale matched by clientOrderId, one matched by store id, and one with no storeOrderId', () => {
    const sales = [order({ id: 'by-client', storeOrderId: 'store-a' }), order({ id: 'by-store-id', storeOrderId: 'store-2' }),
      order({ id: 'not-on-store' })];
    expect(storeOrderIdsUnread(sales, [storeOrder({ id: 'store-1', clientOrderId: 'by-client' }), storeOrder({ id: 'store-2' })]))
      .toEqual([]);
  });
  it('deduplicates and sorts the ids', () => {
    const sales = [order({ id: 'c', storeOrderId: 'store-c' }), order({ id: 'a', storeOrderId: 'store-a' }),
      order({ id: 'a-again', storeOrderId: 'store-a' }), order({ id: 'b', storeOrderId: 'store-b' })];
    expect(storeOrderIdsUnread(sales, [])).toEqual(['store-a', 'store-b', 'store-c']);
  });
});

describe('storeRefundsReadable', () => {
  it('needs order.refund and the refund plugin contract', () => {
    expect(storeRefundsReadable(undefined)).toBe(false);
    expect(storeRefundsReadable({ orderCreate: 1, orderRefund: 1 })).toBe(false);
    expect(storeRefundsReadable({ orderCreate: 1, orderRefund: 1, pluginContract: 4 })).toBe(false);
    expect(storeRefundsReadable({ orderCreate: 1, pluginContract: 5 })).toBe(false);
    expect(storeRefundsReadable({ orderCreate: 1, orderRefund: 1, pluginContract: 5 })).toBe(true);
  });
});

describe('salesRoomFigures with the store\'s web orders (ar2)', () => {
  const filters: SalesFilters = { preset: 'today', range: { from: today, to: today }, compare: 'previous',
    status: 'all', cashierId: null, registerId: null };
  const at = (day: number, hour = 12) => new Date(2026, 10, day, hour, 0).toISOString();
  const sales = [order({ id: 'sale-1', registerId: 'reg-1', cashierRef: 'ana@store.test' }),
    order({ id: 'sale-0', totalMinor: 700, createdAt: at(9), registerId: 'reg-1', cashierRef: 'ana@store.test' })];
  const web = storeOrder({ id: 'web-1', totalMinor: 800, taxMinor: 100, placedAt: at(10, 15) });
  const where = (orders: readonly StoreOrder[] | null | undefined, narrowed: Partial<SalesFilters> = {}) =>
    salesRoomFigures(sales, { ...filters, ...narrowed }, 'EUR', undefined, undefined, undefined, undefined, orders);

  it('a: counts a web order in the range as Online, with shares of the combined gross', () => {
    expect(where([web]).figures.whereSold.channel).toEqual([
      { key: 'store', amountMinor: 1200, orders: 1, share: 0.6 }, { key: 'online', amountMinor: 800, orders: 1, share: 0.4 }]);
  });

  it('b: changes no figure but Where sold', () => {
    const refunds = new Map([['sale-1', [{ id: 'r1', amountMinor: 200 }]]]);
    const run = (orders?: readonly StoreOrder[]) => salesRoomFigures(sales, filters, 'EUR', refunds, undefined, undefined, undefined, orders);
    const { figures: withWeb, ...restWithWeb } = run([web, storeOrder({ id: 'web-2', totalMinor: 300, placedAt: at(10, 9) })]);
    const { figures: plain, ...restPlain } = run();
    expect(withWeb.whereSold).not.toEqual(plain.whereSold);
    expect({ ...withWeb, whereSold: null }).toEqual({ ...plain, whereSold: null });
    expect(restWithWeb).toEqual(restPlain);
  });

  it('c: leaves out web orders outside the range, in another currency, and store orders a till rang or holds', () => {
    const read = [
      storeOrder({ id: 'web-later', placedAt: at(11) }), storeOrder({ id: 'web-before', placedAt: at(8, 23) }),
      storeOrder({ id: 'web-usd', currency: 'USD' }), storeOrder({ id: 'other-till', clientOrderId: 'their-sale' }),
      storeOrder({ id: 'reopened' }),
    ];
    const local = [...sales, order({ id: 'sale-r', createdAt: at(10, 8), storeOrderId: 'reopened', totalMinor: 500 })];
    expect(webStoreOrders(local, read).map(({ id }) => id)).toEqual(['web-later', 'web-before', 'web-usd']);
    const { figures } = salesRoomFigures(local, filters, 'EUR', undefined, undefined, undefined, undefined, webStoreOrders(local, read));
    expect(figures.whereSold.channel).toEqual([{ key: 'store', amountMinor: 1700, orders: 2, share: 1 }]);
  });

  it('leaves canceled web orders out of Online and counts completed and pending orders', () => {
    const orders = webStoreOrders(sales, [
      storeOrder({ id: 'completed', status: 'completed', totalMinor: 500 }),
      storeOrder({ id: 'canceled', status: 'canceled', totalMinor: 700 }),
      storeOrder({ id: 'pending', status: 'pending', totalMinor: 300 }),
    ]);
    expect(orders.map(({ id }) => id)).toEqual(['completed', 'pending']);
    expect(where(orders).figures.whereSold.channel.find(({ key }) => key === 'online'))
      .toEqual({ key: 'online', amountMinor: 800, orders: 2, share: 0.4 });
  });

  it('d: a register, cashier or not-sent filter leaves web orders out', () => {
    for (const narrowed of [{ registerId: 'reg-1' }, { cashierId: 'ana@store.test' }, { status: 'pending' }]) {
      const summary = where([web], narrowed);
      expect(summary.figures.whereSold.channel.map(({ key }) => key)).not.toContain('online');
      expect(where(null, narrowed).onlineUnread).toBe(false);
    }
    expect(where([web], { status: 'applied' }).figures.whereSold.channel.map(({ key }) => key)).toEqual(['store', 'online']);
  });

  it('e: each period counts its own web orders', () => {
    // TallyUI 6.19.0 builds Where sold for the range only (`comparison` has no `whereSold`), so a compare-day web order
    // counts when that day is the range, and never in today's Where sold or comparison.
    const earlier = storeOrder({ id: 'web-0', totalMinor: 300, placedAt: at(9, 15) });
    expect(where([earlier]).figures).toEqual(where(undefined).figures);
    expect(where([earlier, web], { preset: 'yesterday', range: { from: '2026-11-09', to: '2026-11-09' } }).figures.whereSold.channel)
      .toEqual([{ key: 'store', amountMinor: 700, orders: 1, share: 0.7 }, { key: 'online', amountMinor: 300, orders: 1, share: 0.3 }]);
  });

  it('f: unread web orders keep today\'s Where sold and set the note flag', () => {
    const unread = where(null);
    expect(unread).toEqual({ ...where(undefined), onlineUnread: true });
    expect(unread.figures.whereSold.channel).toEqual([{ key: 'store', amountMinor: 1200, orders: 1, share: 1 }]);
    expect(where([]).onlineUnread).toBe(false);
  });
});

describe('one expected amount per closure (#2217)', () => {
  const at = { created_at: '2026-11-10T13:01:00.000Z', actor: { id: 'user-1', name: 'Ana' }, approver: null, reason: 'Again' };
  const recount: Correction = { id: 1, type: 'recount', figures: { counted: { cash: 9900 } }, ...at };
  const lateRefund: Correction = { id: 1, type: 'late_refund', figures: { expected_delta: { cash: -400 }, refunds_delta: 400 }, ...at };
  const own = () => closure({ id: 'own', server_closure_id: 'c1', till_expected: { cash: 10000 }, expected: { cash: 10000 }, counted: { cash: 9800 },
    variance: { cash: -200 }, breakdowns: { variance_note: 'Mine' }, unsynced_count: 1 });
  const entry: ClosureHistoryEntry = { closureId: 'c1', number: 1, openedAt: '2026-11-09T09:00:00Z', closedAt: '2026-11-09T18:00:00Z',
    periodSalesTotalMinor: 1000, tillExpected: { cash: 10000 }, counted: { cash: 9800 } };
  const judged = { expected: { cash: 10500 }, variance: { cash: -700 } };

  it.each<[string, Partial<ClosureHistoryEntry>, [number, number, number]]>([
    ['row 1, the store expects the same', { expected: { cash: 10000 }, variance: { cash: -200 } }, [10000, 9800, -200]],
    ['row 2, the store expects more', judged, [10500, 9800, -700]],
    ['row 3, the store expects less', { expected: { cash: 9500 }, variance: { cash: 300 } }, [9500, 9800, 300]],
    ['row 4, row 2 recounted', { ...judged, corrections: [recount] }, [10500, 9900, -600]],
    ['row 5, row 2 with a late refund', { ...judged, corrections: [lateRefund] }, [10100, 9800, -300]],
    ['row 13, the store sent no variance', { expected: { cash: 10500 } }, [10500, 9800, -700]],
    ['row 13 recounted', { expected: { cash: 10500 }, corrections: [recount] }, [10500, 9900, -600]],
  ])("%s: the row and the file's line agree, with and without the till's own copy", (_, sent, [expectedMinor, countedMinor, varianceMinor]) => {
    const listed = { ...entry, ...sent };
    expect(historyTableRow(listed, '', {})).toMatchObject({ expectedMinor, countedMinor, varianceMinor });
    for (const local of [[own()], []]) expect(historyCsvClosure(listed, local, '', {}))
      .toMatchObject({ till_expected: { cash: 10000 }, expected: { cash: expectedMinor }, counted: { cash: countedMinor }, variance: { cash: varianceMinor } });
  });
  it("row 12: a withheld count leaves the till's own figures in the file", () => {
    expect(historyCsvClosure({ ...entry, ...judged, counted: undefined }, [own()], '', {})).toEqual(own());
    expect(withStoreFigures(own(), { ...judged, counted: undefined })).toEqual(own());
  });
  it('row 14: a card nobody counted adds nothing to the difference, and the cash is as in row 2', () => {
    const card = { ...own(), till_expected: { cash: 10000, card: 3000 }, expected: { cash: 10000, card: 3000 } };
    const listed = { ...entry, tillExpected: card.till_expected, expected: { cash: 10500, card: 3000 }, variance: { cash: -700 } };
    expect(historyTableRow(listed, '', {})).toMatchObject({ expectedMinor: 10500, countedMinor: 9800, varianceMinor: -700 });
    const file = historyCsvClosure(listed, [card], '', {})!;
    expect([file.expected, file.counted, file.variance]).toEqual([{ cash: 10500, card: 3000 }, { cash: 9800 }, { cash: -700 }]);
  });
  it("lays the store's figures over a copy: the rest, and the till's own closure, stay as filed", () => {
    const filed = own();
    expect(withStoreFigures(filed, { ...judged, counted: { cash: 9800 } })).toEqual({ ...own(), expected: { cash: 10500 }, variance: { cash: -700 } });
    expect(filed).toEqual(own());
    for (const nothing of [undefined, {}, { counted: { cash: 1 } }, { expected: { cash: 1 } }]) expect(withStoreFigures(filed, nothing)).toBe(filed);
  });
});
