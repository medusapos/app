import type { SalesFilters } from '@tallyui/components';
import type { Correction, ProductTraits, ServerCapabilities, StoreClosure, StoreOrder } from '@tallyui/core';
import { clampClosureScope, closureVariance, comparisonRange, DATE_PRESETS, formatClosureDate, inRange, minorToDecimal, presetRange, productCategories, replacedOrderIds, reportOrderFromPosOrder, reportOrderFromStoreOrder, saleFigures, salesFigures, settledOf, type Closure, type ClosureContext, type ClosureScope, type DatePreset, type DayRange, type LineJoin, type PosOrder, type ReportCategory, type ReportRefund, type SalesFigures } from '@tallyui/pos';
import { dayBefore, type ClosureHistoryEntry } from './closure-history';
import { COUPON_DATE_PRESET_LABELS } from './coupon-filters';
import { REFUND_PLUGIN_CONTRACT } from './plugin-contract';

/** List unreplaced sales that count or have money taken, unconfirmed or failed. */
export function countedSales(orders: readonly PosOrder[]): PosOrder[] {
  const replaced = replacedOrderIds(orders);
  return orders.filter((order) => {
    if (replaced.has(order.id)) return false;
    const { counts, taken, toCheckMinor, failedMinor } = saleFigures(order);
    return counts || taken.length > 0 || toCheckMinor !== 0 || failedMinor !== 0;
  });
}

/** When a sale counts in Reports: a sale sent again after the till's clock was put right counts then, as the store has it. */
export const saleTime = (order: Pick<PosOrder, 'createdAt' | 'sendAt'>): string => order.sendAt ?? order.createdAt;

export function localDay(at: Date): string {
  return `${String(at.getFullYear()).padStart(4, '0')}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`;
}

export function localDayStartIso(day: string): string {
  const [year, month, date] = day.split('-').map(Number);
  return new Date(year, month - 1, date).toISOString();
}

export function paymentMethodLabel(method: string): string {
  return method === 'cash' ? 'Cash' : method === 'external' ? 'Card terminal' : method.charAt(0).toUpperCase() + method.slice(1);
}

// The Sales room's status menu; the printed summary's scope line reads the same labels.
export const STATUS_OPTIONS = [{ value: 'all', label: 'All orders' }, { value: 'applied', label: 'Synced' }, { value: 'pending', label: 'Not sent' }];

/** What a report covers: the preset and dates, the register and the status filter. */
export function reportScope(filters: SalesFilters, registers: { id: string; name: string }[], today: string, locale: string): {
  period: string; registerLabel: string; statusLabel: string;
} {
  const { from, to } = filters.range;
  const now = new Date(`${today}T12:00:00`);
  const preset = DATE_PRESETS.find((candidate) => {
    const range = presetRange(candidate, now, 'device');
    return range.from === from && range.to === to;
  });
  const start = new Date(`${from}T00:00:00Z`);
  let dates: string;
  if (preset === 'thisMonth' || preset === 'lastMonth') {
    dates = new Intl.DateTimeFormat(locale, { timeZone: 'UTC', month: 'long' }).format(start);
  } else if (from === to) {
    dates = new Intl.DateTimeFormat(locale, { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' }).format(start);
  } else {
    const end = new Date(`${to}T00:00:00Z`);
    const format = new Intl.DateTimeFormat(locale, { timeZone: 'UTC', day: 'numeric', month: 'short' });
    dates = format.formatRange?.(start, end) ?? `${format.format(start)} – ${format.format(end)}`;
  }
  return {
    period: preset ? `${COUPON_DATE_PRESET_LABELS[preset]} · ${dates}` : dates,
    registerLabel: filters.registerId === null ? 'This till'
      : registers.find((r) => r.id === filters.registerId)?.name ?? '',
    statusLabel: STATUS_OPTIONS.find((option) => option.value === filters.status)?.label ?? '',
  };
}

/** The store's refunds on the till's own sales, by the till's local `PosOrder.id`. Without `at` a refund counts at its sale's instant. */
export type StoreRefunds = ReadonlyMap<string, ReadonlyArray<{ id: string; amountMinor: number; at?: string; reason?: string }>>;
/** A refund the period counts, with its sale; without `at` its own instant isn't known. */
export type PeriodRefund = { id: string; amountMinor: number; at?: string; reason?: string; order: PosOrder };

/** A store order is a till sale's when it carries the sale's id, or the sale carries the store order's id. `dated` keeps the refunds' own dates. */
export function storeRefundsByLocalOrder(local: readonly PosOrder[], store: readonly StoreOrder[], dated = false): StoreRefunds {
  const byId = new Map(local.map((order) => [order.id, order]));
  const byStoreId = new Map(local.filter((order) => order.storeOrderId).map((order) => [order.storeOrderId!, order]));
  const refunds = new Map<string, Array<{ id: string; amountMinor: number; at?: string; reason?: string }>>();
  for (const order of store) {
    if (!order.refunds?.length) continue;
    const sale = (order.clientOrderId ? byId.get(order.clientOrderId) : undefined) ?? byStoreId.get(order.id);
    if (!sale) continue;
    const list = refunds.get(sale.id) ?? [];
    for (const { id, amountMinor, refundedAt, reason } of order.refunds) {
      const at = dated && refundedAt && !Number.isNaN(Date.parse(refundedAt)) ? { at: new Date(refundedAt).toISOString() } : {};
      list.push({ id, amountMinor: Math.abs(amountMinor), ...at, ...(reason ? { reason } : {}) });
    }
    refunds.set(sale.id, list);
  }
  return refunds;
}

/**
 * The `storeOrderId` of each till sale no order in `store` matches (by `storeRefundsByLocalOrder`'s rule), deduplicated
 * and sorted: a reopened sale keeps its store order, which can predate the range read, so Reports reads these by id.
 */
export function storeOrderIdsUnread(local: readonly PosOrder[], store: readonly StoreOrder[]): string[] {
  const clientIds = new Set(store.map((order) => order.clientOrderId));
  const storeIds = new Set(store.map((order) => order.id));
  const unread = local.filter((sale) => sale.storeOrderId && !clientIds.has(sale.id) && !storeIds.has(sale.storeOrderId));
  return [...new Set(unread.map((sale) => sale.storeOrderId!))].sort();
}

/**
 * The store's web orders: store orders no till rang (no TallyUI client id) and no till sale here holds (a reopened
 * web order keeps its store id on the till's sale, which already counts it).
 */
export function webStoreOrders(local: readonly PosOrder[], store: readonly StoreOrder[]): StoreOrder[] {
  const held = new Set(local.map((sale) => sale.storeOrderId).filter(Boolean));
  return store.filter((order) => order.status !== 'canceled' && !order.clientOrderId && !held.has(order.id));
}

/** The store records refunds (the Orders sheet's own gate), so its orders' refunds can be read for Reports. */
export function storeRefundsReadable(capabilities: ServerCapabilities | undefined): boolean {
  return (capabilities?.orderRefund ?? 0) >= 1 && (capabilities?.pluginContract ?? 0) >= REFUND_PLUGIN_CONTRACT;
}

export function catalogueLineJoin(products: readonly unknown[], traits: ProductTraits): LineJoin {
  const categories = new Map<string, { category: ReportCategory }>();
  for (const doc of products) {
    const first = productCategories(doc, traits)[0];
    if (first) categories.set(traits.getId(doc), { category: { id: first.id, name: first.name } });
  }
  return ({ productId }) => productId ? categories.get(productId) : undefined;
}

export function reportCategoryOptions(figures: SalesFigures): { id: string; name: string }[] {
  return figures.categories.filter(({ key }) => key !== '').map(({ key, name }) => ({ id: key, name }))
    .sort((first, second) => first.name.localeCompare(second.name));
}

/** Reports add tax up by rate, so a sale stored with its tax's name must not make a second row beside one without. */
const withoutTaxNames = (order: PosOrder): PosOrder => order.taxByRate
  ? { ...order, taxByRate: order.taxByRate.map(({ label: _label, ...row }) => row) } : order;

export type SummaryGroupRow = { key: string; orderCount: number; grossMinor: number };

/** `older` are the till's sales from before `orders` that `refunds` names: they count for their refunds only. */
export function salesRoomFigures(orders: readonly PosOrder[], filters: SalesFilters, currency: string, refunds?: StoreRefunds, join?: LineJoin,
  productCategoryId?: string | null, leftOut?: ReadonlySet<string>, web?: readonly StoreOrder[] | null, older: readonly PosOrder[] = []): {
  figures: SalesFigures; categoryFigures?: SalesFigures; notSentCount: number; periodOrders: PosOrder[]; periodRefunds: PeriodRefund[];
  byRegister: SummaryGroupRow[]; byCashier: SummaryGroupRow[]; onlineUnread: boolean;
} {
  const matches = (order: PosOrder) => order.currency.toUpperCase() === currency.toUpperCase()
    && (filters.registerId === null || order.registerId === filters.registerId)
    && (filters.cashierId === null || order.cashierRef === filters.cashierId)
    && (filters.status === 'all' || order.syncStatus === filters.status);
  const matching = orders.filter(matches);
  const included = leftOut?.size ? matching.filter((order) => !leftOut.has(order.id)) : matching;
  const compare = comparisonRange(filters.range, filters.compare, filters.preset === 'custom' ? undefined : filters.preset);
  const sales = included.map((order) => {
    const { counts, taken } = saleFigures(order);
    const report = reportOrderFromPosOrder(withoutTaxNames(order), join);
    const held = taken.length === order.payments.length ? report.payments : reportOrderFromPosOrder({ ...order, payments: taken }).payments;
    const payments = held.map((payment) => ({ ...payment, label: payment.label || paymentMethodLabel(payment.method) }));
    const takenMinor = held.reduce((sum, payment) => sum + payment.amountMinor, 0);
    // A leg already returned still settles its part of the original total.
    const paidEarlierMinor = counts ? (report.paidEarlierMinor ?? 0)
      + report.payments.reduce((sum, payment) => sum + payment.amountMinor, 0) - takenMinor : 0;
    return { order, counts, report: { ...report, payments, paidEarlierMinor, totalMinor: counts ? report.totalMinor : takenMinor } };
  });
  const counted = sales.filter((sale) => sale.counts);
  const reportOrders = counted.map((sale) => sale.report);
  // A store refund counts at its own instant, one without a date at its sale's; only counted sales' refunds are passed.
  // Without store refunds no `refunds` key at all, so the report keeps its embedded basis.
  const inHand = new Set(orders.map((order) => order.id)); // whatever the filters say of them
  const olderCounted = older.filter((order) => !inHand.has(order.id) && matches(order) && !leftOut?.has(order.id) && saleFigures(order).counts);
  const listed = refunds && [...counted.map((sale) => sale.order), ...olderCounted]
    .flatMap((order) => (refunds.get(order.id) ?? []).map((refund): PeriodRefund => ({ ...refund, order })));
  const dated = listed?.map(({ id, amountMinor, order, at = saleTime(order) }): ReportRefund => ({ id, orderId: order.id, at, amountMinor }));
  // TallyUI ignores the hourly bucket for multi-day ranges.
  const options = { range: filters.range, compare, timezone: 'device', bucket: 'hour', ...(dated ? { refunds: dated } : {}) } as const;
  const groupRows = (field: 'registerId' | 'cashierRef'): SummaryGroupRow[] => {
    const partitions = new Map<string, typeof reportOrders>();
    counted.forEach(({ order }, index) => {
      const key = order[field] ?? '';
      const partition = partitions.get(key) ?? [];
      partition.push(reportOrders[index]);
      partitions.set(key, partition);
    });
    return Array.from(partitions, ([key, orders]) => {
      const ids = new Set(orders.map((order) => order.id));
      const { orderCount, grossMinor } = salesFigures({ ...options, orders,
        ...(dated ? { refunds: dated.filter((refund) => ids.has(refund.orderId)) } : {}) }).totals;
      return { key, orderCount, grossMinor };
    }).filter((row) => row.orderCount > 0).sort((first, second) => second.grossMinor - first.grossMinor || first.key.localeCompare(second.key));
  };
  // Web orders have no register, cashier or till status, so those filters leave them out.
  const webCounts = filters.registerId === null && filters.cashierId === null && filters.status !== 'pending';
  const figures = salesFigures({ ...options, orders: reportOrders });
  if (counted.length !== sales.length) {
    figures.payments = salesFigures({ ...options, orders: sales.map((sale) => sale.report) }).payments;
  }
  const inPeriod = new Set(figures.refunds.rows); // the very objects of `dated`
  return {
    byRegister: groupRows('registerId'), byCashier: groupRows('cashierRef'),
    figures: web && webCounts ? withWebOrders(figures, web.filter((order) => order.currency.toUpperCase() === currency.toUpperCase()
      && inRange(order.placedAt, filters.range, 'device')), join) : figures,
    onlineUnread: web === null && webCounts,
    ...(productCategoryId ? { categoryFigures: salesFigures({ ...options, orders: reportOrders.map((order) => ({
      ...order, lines: order.lines.filter((line) => line.category?.id === productCategoryId),
    })).filter((order) => order.lines.length > 0) }) } : {}),
    notSentCount: matching.filter((order) => order.syncStatus === 'pending' && inRange(saleTime(order), filters.range, 'device')).length,
    periodOrders: matching.filter((order) => inRange(saleTime(order), filters.range, 'device'))
      .sort((a, b) => (saleTime(a) < saleTime(b) ? 1 : saleTime(a) > saleTime(b) ? -1 : 0)),
    // Newest first; those without an instant of their own last, as their sales stand in the Orders panel.
    periodRefunds: (listed ?? []).filter((_, index) => inPeriod.has(dated![index])).sort((a, b) => Number(!a.at) - Number(!b.at)
      || Date.parse(b.at ?? saleTime(b.order)) - Date.parse(a.at ?? saleTime(a.order))),
  };
}

export function otherCurrencyFigures(orders: readonly PosOrder[], filters: SalesFilters, storeCurrency: string, join?: LineJoin) {
  const currencies = new Set(orders.map((order) => order.currency.toUpperCase()));
  currencies.delete(storeCurrency.toUpperCase());
  return Array.from(currencies, (currency) => {
    const { grossMinor, orderCount, averageMinor } = salesRoomFigures(orders, filters, currency, undefined, join).figures.totals;
    return { currency, grossMinor, orderCount, averageMinor };
  }).filter((row) => row.orderCount > 0)
    .sort((a, b) => b.orderCount - a.orderCount || a.currency.localeCompare(b.currency));
}

/**
 * Where sold over the till's sales and the store's web orders (ar2): only `whereSold` changes, its shares now of the
 * combined gross; every other figure stays the till's own. `web` is already in the report's currency and range.
 */
function withWebOrders(figures: SalesFigures, web: readonly StoreOrder[], join?: LineJoin): SalesFigures {
  if (web.length === 0) return figures;
  const online = web.map((order) => reportOrderFromStoreOrder(order, join, { inStore: () => false }));
  const rows = new Map(figures.whereSold.channel.map(({ key, amountMinor, orders }) => [key, { amountMinor, orders }]));
  const row = rows.get('online') ?? { amountMinor: 0, orders: 0 };
  for (const order of online) { row.amountMinor += order.totalMinor; row.orders += 1; }
  rows.set('online', row);
  const gross = figures.totals.grossMinor + online.reduce((sum, order) => sum + order.totalMinor, 0);
  const channel = Array.from(rows, ([key, { amountMinor, orders }]) => ({ key, amountMinor, orders, share: gross !== 0 ? amountMinor / gross : 0 }))
    .sort((first, second) => second.amountMinor - first.amountMinor);
  return { ...figures, whereSold: { ...figures.whereSold, channel } };
}

export function closureScopeFor(input: { today: string; boundRegisterId: string | null | undefined; storeKey: string }): ClosureScope {
  return clampClosureScope({
    from: input.today, to: input.today, registerId: input.boundRegisterId || 'unbound', storeKey: input.storeKey,
  }, input.today);
}

/** Reports > Closures filters; `registerId: null` is this till's register. */
export type ClosureFilters = { preset: DatePreset | 'custom'; range: DayRange; registerId: string | null; cashierId: string | null };

export function showsTodayClosures(range: DayRange, today: string, ownRegister: boolean): boolean {
  return ownRegister && range.from <= today && today <= range.to;
}

export function byCashier<T>(rows: T[], cashierId: string | null, cashierOf: (row: T) => string | null | undefined): T[] {
  return cashierId === null ? rows : rows.filter((row) => cashierOf(row) === cashierId);
}

export function closureCashierOptions(ids: Iterable<string>, names: Record<string, string>): { value: string; label: string }[] {
  return [...new Set(ids)].map((id) => ({ value: id, label: names[id] || id }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

export function closureVarianceMinor(row: Pick<Closure, 'variance'>): number {
  return Object.values(row.variance).reduce((total, amount) => total + amount, 0);
}

type Figures = Pick<Closure, 'expected' | 'counted' | 'variance'>;
export type StoreFigures = Partial<Figures>;

/** The longer of two lists of one closure's corrections. They are only ever appended, so the longer one is the newer. */
export function newerCorrections(a: Correction[] = [], b: Correction[] = []): Correction[] {
  return b.length > a.length ? b : a;
}

/** The corrections to apply to a closure: the longer list, or none while a count says the store holds more than that. */
export function completeCorrections(counts: (number | undefined)[], a?: Correction[], b?: Correction[]): Correction[] {
  const list = newerCorrections(a, b);
  return counts.some((count) => count !== undefined && count > list.length) ? [] : list;
}

/** A closure's figures per tender with its corrections applied; null without corrections, or when the store withheld a side. */
export function settledFigures({ expected, counted, variance }: Partial<Figures>, corrections: Correction[] | undefined): Figures | null {
  const settled = corrections?.length ? settledOf({ expected, counted, variance, corrections } as StoreClosure) : null;
  return settled && { expected: settled.expected, counted: settled.counted, variance: settled.variance };
}

/** A copy of the closure with its corrected figures, for Export CSV. The closure itself stays as filed, as print needs it. */
export function settledClosure(row: Closure, corrections: Correction[] | undefined): Closure {
  return { ...row, ...settledFigures(row, corrections) };
}

/** A copy of the till's own closure with the figures the store filed for it, which may expect another amount (#2217); the closure
 * itself when the store did not send both its own expected and the count. Never for print: the Z stays as filed. */
export function withStoreFigures(own: Closure, { expected, counted, variance }: StoreFigures = {}): Closure {
  return expected && counted ? { ...own, expected, counted, variance: variance ?? closureVariance(counted, expected) } : own;
}

/** `settledFigures` of a store history row. */
export function settledHistoryFigures(entry: ClosureHistoryEntry): Figures | null {
  return settledFigures({ ...entry, expected: entry.expected ?? entry.tillExpected }, entry.corrections);
}

/** A corrected row's amounts, over the tenders in its settled count: one that was expected but never counted adds nothing. */
function settledTotals({ expected, counted }: Figures) {
  const countedMinor = Object.values(counted).reduce((total, amount) => total + amount, 0);
  const expectedMinor = Object.keys(counted).reduce((total, key) => total + (expected[key] ?? 0), 0);
  return { expectedMinor, countedMinor, varianceMinor: countedMinor - expectedMinor };
}

export type ClosureTableRow = {
  correctionsCount?: number;
  unsynced?: boolean;
  id: string; number: number; day: string; openedAt: string; closedAt: string; registerName: string; cashierName: string;
  salesMinor: number; expectedMinor: number | null; countedMinor: number | null; varianceMinor: number | null;
};

/** Who closed a till's own closure: the stored name, or the known name where only the cashier's id (an email) was stored. */
export function closedByName(row: Pick<Closure, 'closed_by' | 'breakdowns'>, nameOf: (id: string) => string | undefined): string | null {
  const stored = row.breakdowns.closed_by_name;
  if (typeof stored !== 'string' || !stored) return null;
  return (stored === row.closed_by && nameOf(stored)) || stored;
}

export function closureTableRow(row: Closure, registerNames: Record<string, string>, cashierNames: Record<string, string> = {},
  corrections?: Correction[]): ClosureTableRow {
  const { register_name } = row.breakdowns;
  const settled = settledFigures(row, corrections);
  return {
    ...(typeof row.corrections_count === 'number' ? { correctionsCount: row.corrections_count } : {}),
    id: row.id, number: row.number, day: row.business_day || localDay(new Date(row.closed_at)), openedAt: row.opened_at, closedAt: row.closed_at,
    registerName: typeof register_name === 'string' && register_name ? register_name : registerNames[row.register_id] || row.register_id.slice(0, 8),
    cashierName: closedByName(row, (id) => cashierNames[id]) ?? '—',
    salesMinor: row.period_sales_total_minor, countedMinor: Object.values(row.counted).reduce((total, amount) => total + amount, 0),
    expectedMinor: Object.keys(row.counted).reduce((total, key) => total + (row.expected[key] ?? 0), 0),
    varianceMinor: closureVarianceMinor(row),
    ...(settled && settledTotals(settled)),
  };
}

export function historyTableRow(entry: ClosureHistoryEntry, registerName: string, cashierNames: Record<string, string>): ClosureTableRow {
  const expected = entry.expected ?? entry.tillExpected;
  const settled = settledHistoryFigures(entry);
  const variance = entry.variance ?? (entry.counted && expected ? closureVariance(entry.counted, expected) : null);
  const countedMinor = entry.counted ? Object.values(entry.counted).reduce((total, amount) => total + amount, 0) : null;
  return {
    ...(entry.correctionsCount === undefined ? {} : { correctionsCount: entry.correctionsCount }),
    id: entry.closureId, number: entry.number, day: entry.businessDay || localDay(new Date(entry.closedAt)), openedAt: entry.openedAt, closedAt: entry.closedAt,
    registerName: registerName || entry.registerId?.slice(0, 8) || '—',
    cashierName: entry.closedBy ? cashierNames[entry.closedBy] ?? entry.closedBy : '—',
    salesMinor: entry.periodSalesTotalMinor, countedMinor,
    expectedMinor: entry.counted && expected
      ? Object.keys(entry.counted).reduce((total, key) => total + (expected[key] ?? 0), 0) : null,
    varianceMinor: entry.counted && variance ? closureVarianceMinor({ variance }) : null,
    ...(settled && settledTotals(settled)),
  };
}

/** The line under an opened closure's title, as v2's heading: store · register · when · who, without the unknown parts. */
export function closurePanelLine(row: Pick<ClosureTableRow, 'openedAt' | 'closedAt' | 'registerName' | 'cashierName'>,
  storeName: string, ctx: ClosureContext): string {
  // formatClosureDate throws on a time it can't read and gives empty text for a missing one.
  const read = (value: string) => { try { return formatClosureDate(value, ctx); } catch { return null; } };
  const opened = read(row.openedAt), closed = read(row.closedAt);
  const onDay = closed?.time ? `${closed.weekday_short} ${Number(closed.day)} ${closed.month_short}` : '';
  const span = !closed?.time ? '' : !opened?.time ? `${onDay} ${closed.time}`
    : opened.date_ymd === closed.date_ymd ? `${onDay} ${opened.time}–${closed.time}`
    : `${opened.date} ${opened.time} → ${closed.date} ${closed.time}`;
  return [storeName, row.registerName, span, row.cashierName].filter((part) => part && part !== '—').join(' · ');
}

export function varianceLabel(varianceMinor: number, ctx: Pick<ClosureContext, 'formatMoney' | 'exponent'>): string {
  return varianceMinor === 0 ? 'Exact'
    : `${ctx.formatMoney(minorToDecimal(Math.abs(varianceMinor), ctx.exponent))} ${varianceMinor < 0 ? 'short' : 'over'}`;
}

export type ClosureDay = { day: string; rows: ClosureTableRow[]; countedMinor: number | null; varianceMinor: number | null };

const addKnown = (total: number | null, amount: number | null) => amount === null ? total : (total ?? 0) + amount;

/** Groups closure rows by day in order of first appearance, with the day's known counted and variance totals. */
export function closureDays(rows: ClosureTableRow[]): ClosureDay[] {
  const days: ClosureDay[] = [];
  for (const row of rows) {
    let group = days.find((day) => day.day === row.day);
    if (!group) days.push(group = { day: row.day, rows: [], countedMinor: null, varianceMinor: null });
    group.rows.push(row);
    group.countedMinor = addKnown(group.countedMinor, row.countedMinor);
    group.varianceMinor = addKnown(group.varianceMinor, row.varianceMinor);
  }
  return days;
}

function relativeClosureDay(day: string, today: string) {
  if (day === today) return 'Today';
  if (day === dayBefore(today)) return 'Yesterday';
  return null;
}

export function closureDayLabel(day: string, today: string, locale: string): string {
  return relativeClosureDay(day, today) ?? new Intl.DateTimeFormat(locale, { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' })
    .format(new Date(`${day}T00:00:00Z`));
}

export function closureDayHeading(day: string, today: string, locale: string): string {
  return relativeClosureDay(day, today) ?? new Intl.DateTimeFormat(locale,
    { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'short', year: 'numeric' })
    .format(new Date(`${day}T00:00:00Z`));
}

export function closureDayTotal(group: Pick<ClosureDay, 'countedMinor' | 'varianceMinor'>,
  ctx: Pick<ClosureContext, 'formatMoney' | 'exponent'>): string {
  if (group.countedMinor === null) return '';
  const counted = `${ctx.formatMoney(minorToDecimal(group.countedMinor, ctx.exponent))} counted`;
  return group.varianceMinor === null ? counted : `${counted} · ${varianceLabel(group.varianceMinor, ctx)}`;
}

/**
 * The closure a store history row opens: the device's own closure when it holds that row (frozen, so printable),
 * else one built from the store's figures when both counted and till-expected came back, else none.
 */
export function historyClosure(entry: ClosureHistoryEntry, local: Closure[]): { closure: Closure; frozen: boolean } | null {
  const own = local.find((row) => row.id === entry.closureId || row.server_closure_id === entry.closureId);
  if (own) return { closure: own, frozen: true };
  if (!entry.counted || !entry.tillExpected) return null;
  return { frozen: false, closure: {
    id: entry.closureId, session_id: '', register_id: entry.registerId ?? '',
    ...(entry.businessDay ? { business_day: entry.businessDay } : {}), number: entry.number,
    opened_at: entry.openedAt, closed_at: entry.closedAt, till_expected: entry.tillExpected, expected: entry.expected ?? entry.tillExpected,
    counted: entry.counted, variance: entry.variance ?? closureVariance(entry.counted, entry.expected ?? entry.tillExpected),
    period_sales_total_minor: entry.periodSalesTotalMinor, period_refunds_total_minor: 0, perpetual_sales_total_minor: 0,
    perpetual_refunds_total_minor: 0, unsynced_count: 0, unsynced_total_minor: 0, software_version: '', breakdowns: {},
    order_ids: [], movement_ids: [], print_count: 0,
  } };
}

/**
 * The closure Export CSV writes for a store history row: the device's own copy (`withStoreFigures`) when it holds one, else the store's
 * figures with the register and closer as the table names them, with the entry's corrections applied. None without figures (`historyClosure`).
 */
export function historyCsvClosure(entry: ClosureHistoryEntry, local: Closure[], registerName: string,
  cashierNames: Record<string, string>): Closure | null {
  const found = historyClosure(entry, local);
  if (!found) return null;
  const closure = settledClosure(found.frozen ? withStoreFigures(found.closure, entry) : found.closure, entry.corrections);
  if (found.frozen) return closure;
  const shown = historyTableRow(entry, registerName, cashierNames);
  return { ...closure, unsynced_count: entry.unsyncedCount ?? closure.unsynced_count, breakdowns: {
    register_name: shown.registerName, ...(entry.closedBy ? { closed_by_name: shown.cashierName } : {}),
    ...(entry.countNote ? { variance_note: entry.countNote } : {}),
  } };
}

export const CSV_LABELS: Record<string, string> = {
  'reports.csv_business_day': 'Business day',
  'reports.csv_closure': 'Closure',
  'reports.csv_register': 'Register',
  'reports.csv_store': 'Store',
  'reports.csv_opened': 'Opened',
  'reports.csv_closed': 'Closed',
  'reports.csv_closer': 'Closer',
  'reports.document.expected': 'Expected',
  'register.counted': 'Counted',
  'register.variance': 'Variance',
  'reports.csv_status': 'Status',
  'reports.csv_note': 'Note',
  'register.unknown_cashier': 'Cashier',
  'register.short': 'short',
  'register.over': 'over',
  'reports.exact': 'Exact',
  'register.unsynced': 'Unsynced',
  'reports.corrected': 'Corrected',
};

export function csvLabel(key: string): string {
  return CSV_LABELS[key] ?? key;
}

export function closuresCsvFilename(scope: Pick<ClosureScope, 'from' | 'to'>): string {
  return `closures-${scope.from}-${scope.to}.csv`;
}

export function downloadCsv(filename: string, csv: string): void {
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.hidden = true;
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}
