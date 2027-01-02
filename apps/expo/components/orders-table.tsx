import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Platform, Pressable, Text, View, useWindowDimensions, type ViewStyle } from 'react-native';
import {
  Button, Card, CashRegisterIcon, IconButton, ListRow, OrderStatusBadge, OrderSyncNotices, orderReference, Skeleton, Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
  ChevronDownIcon, ChevronRightIcon, ChevronUpIcon, ReceiptIcon, Text as TableText, Tooltip, TooltipContent, TooltipTrigger, usePointer, useRowKeyboard,
} from '@tallyui/components';
import { formatMoney, type PaymentMethodKind, type StoreOrder } from '@tallyui/core';
import { capturedMinor, sortProducts, storeOrderLeft, adminRejected, type PosOrder, type UseOrderOutboxResult } from '@tallyui/pos';
import { formatDayHeader, formatShortDay } from '../lib/format-date';
import type { OrderRowAddresses } from '../lib/order-billing';
import { DEFAULT_ORDER_COLUMNS, DEFAULT_ORDER_COLUMN_ORDER, ORDER_COLUMNS, type OrderColumnSettings, type OrderedColumn } from '../lib/order-columns';
import { orderStatusBadge } from '../lib/order-detail';
import { GUEST_CUSTOMER, MEDUSA_ORDER_STATUS_OPTIONS, orderRowFilterStatus } from '../lib/order-filters';
import { isOrderSortField, type OrderSort } from '../lib/order-sort';
import { groupOrderRowsByDay, orderBillingCell, orderFulfilmentText, orderNoteCell, orderRefundedCell, orderRegisterCell, orderRegisterId, orderRowDate, orderShippingCell, ordersTableCells, storeOrderSoldTotalMinor, storeOrderTableCells } from '../lib/orders-table';
import type { OrdersRow } from '../lib/store-orders';
import { reopensWithoutCoupons, retriesReopen, tillReopenable, tillReopenText, type TillReopenFailure } from '../lib/till-reopen';
import { NoteIcon } from './cart-note';
import { ListSkeleton } from './list-skeleton';
import { useTableColumnWidths } from './table-column-widths';

type ReopenState = { busy?: true; toCollectMinor?: number; toGiveBackMinor?: number; failed?: TillReopenFailure };

const NO_ADDRESSES: ReadonlyMap<string, OrderRowAddresses> = new Map();
const NO_BILLING: ReadonlyMap<string, string | null> = new Map();
const NO_NOTES: ReadonlyMap<string, string | null> = new Map();
const FILTER_CHIP_CLASS = 'max-w-full self-start rounded-full border border-border h-8 flex-row items-center px-2.5';
// The wide table follows v2's column weights. Compact rows reserve space for the status badge.
// A column with a share of the free width can be resized; the others are fixed by their class.
const WIDE_SHARES: Partial<Record<OrderedColumn, number>> = { status: 1.6, number: 1, customer: 1, billing: 2, shipping: 2,
  date: 1, dateModified: 1, datePaid: 1, cashier: 1.4, register: 1, payment: 1, total: 1 };
const COMPACT_SHARES: typeof WIDE_SHARES = { number: 1.5, customer: 1.2, billing: 1.5, shipping: 1.5,
  date: 1.5, dateModified: 1.5, datePaid: 1.5, cashier: 1.1, register: 1.1, payment: 1.1, total: 1.1 };
const WIDE_CLASSES: Partial<Record<OrderedColumn, string>> = {
  number: 'items-center', note: 'w-[46px] flex-none items-center', createdVia: 'w-[46px] flex-none items-center',
  total: 'items-end tabular-nums', receipt: 'w-[46px] flex-none items-center', actions: 'w-10 flex-none items-end',
};
const COMPACT_CLASSES: typeof WIDE_CLASSES = { ...WIDE_CLASSES, status: 'w-[100px] flex-none' };
// ADR 0009: below this width the rows are two lines, as Products' phone list, in place of the table. The row leaves
// out Billing Address and Cashier; the detail sheet it opens shows both (orders.tsx hands it the address).
export const PHONE_BREAKPOINT = 600;

// Store orders carry metadata.tally_client_id as clientOrderId only when a till created them.
export const madeAtTill = (item: OrdersRow): boolean => item.kind === 'local' || !!item.order.clientOrderId;

// Pending sales are the outbox's to settle. A store order left behind stays under attention unless an admin
// reject cancelled it (TallyUI#2447).
export function canMarkHandled(order: PosOrder): boolean {
  return order.syncStatus !== 'pending' && (storeOrderLeft(order) === undefined || adminRejected(order));
}

// v2's POS source badge marks orders made at a till.
export function PosSourceBadge({ testID }: { testID: string }) {
  return <Tooltip delayDuration={150}>
    <TooltipTrigger asChild openOnPress onPress={(event) => event.stopPropagation()}>
      <Pressable testID={testID} accessibilityLabel="Made at the POS" role={undefined} accessibilityRole="image"
        focusable={Platform.OS === 'web' ? false : undefined} tabIndex={Platform.OS === 'web' ? -1 : undefined}
        className="text-foreground"><CashRegisterIcon size={16} /></Pressable>
    </TooltipTrigger>
    <TooltipContent><TableText testID={`${testID}-text`}>POS Store</TableText></TooltipContent>
  </Tooltip>;
}

// v2's Orders table: a row opens the sale. With `onRetry` (the attention table only) each row is followed by a
// full-width row of TallyUI's OrderSyncNotices, which says why the sale needs attention and holds Retry, as OrdersList does.
// `rows` mixes the till's sales with orders only the store has; `orders` lists the till's sales alone. `billing` and `notes` hold
// store orders' addresses, notes and cashier refs by id; `days` puts v2's day headers (Today, Yesterday, then the date) between the rows.
// `onHandled` (the attention table only) adds v2's Handled: the sale is stamped dealt with and leaves the band.
export function OrdersTable({ orders, rows, testID, rowTestID = `${testID}-row`, formatDate, onOpen, onOpenStore, onRetry, stuck,
  onHandled, onReceipt, onReceiptStore, onReopen, onResume, loadingLabel,
  onFilterCustomer,
  canFilterGuests,
  onFilterStatus,
  onFilterRegister,
  cashierNames,
  addresses = NO_ADDRESSES,
  registers = NO_BILLING, registerLabel = (id) => id,
  paymentKinds,
  columns = DEFAULT_ORDER_COLUMNS, order = DEFAULT_ORDER_COLUMN_ORDER, fill, stickyHeader, sort, onSortChange,
  billing = NO_BILLING, notes = NO_NOTES, modified, paid, shipping = NO_BILLING, cashiers, fulfilments, days, emptyState }: {
  emptyState?: ReactNode;
  loadingLabel?: string;
  fill?: boolean;
  stickyHeader?: boolean;
  columns?: OrderColumnSettings; order?: OrderedColumn[];
  sort?: OrderSort; onSortChange?: (sort: OrderSort) => void;
  orders?: PosOrder[]; rows?: OrdersRow[]; testID: string; rowTestID?: string; formatDate: (iso: string) => string;
  addresses?: ReadonlyMap<string, OrderRowAddresses>;
  billing?: ReadonlyMap<string, string | null>; notes?: ReadonlyMap<string, string | null>; days?: boolean;
  modified?: ReadonlyMap<string, string | null>;
  paid?: ReadonlyMap<string, string | null>;
  shipping?: ReadonlyMap<string, string | null>;
  registers?: ReadonlyMap<string, string | null>; registerLabel?: (id: string) => string;
  cashiers?: ReadonlyMap<string, string | null>;
  fulfilments?: ReadonlyMap<string, string | null>;
  paymentKinds?: ReadonlyMap<string, readonly PaymentMethodKind[] | null>;
  cashierNames?: Readonly<Record<string, string>>;
  onOpen: (id: string) => void; onOpenStore?: (order: StoreOrder) => void;
  onRetry?: (orderIds: string[]) => Promise<number>; stuck?: UseOrderOutboxResult['state']['stuck'];
  onHandled?: (orderId: string) => Promise<boolean>;
  onReopen?: (order: PosOrder, options?: { withoutCoupons: true }) => Promise<void>;
  onResume?: (order: PosOrder) => void;
  onReceipt?: (orderId: string) => void;
  onReceiptStore?: (order: StoreOrder) => void;
  onFilterCustomer?: (customerId: string) => void;
  canFilterGuests?: boolean;
  onFilterStatus?: (status: string) => void;
  onFilterRegister?: (registerId: string) => void;
}) {
  const items = useMemo<OrdersRow[]>(() => rows ?? (orders ?? []).map((order) => ({ kind: 'local', key: order.id, order })),
    [rows, orders]);
  // The ref stops a second press before React re-renders; the state disables the button.
  const retrying = useRef(new Set<string>());
  const [retryingIds, setRetryingIds] = useState(new Set<string>());
  const handling = useRef(new Set<string>());
  const [handlingIds, setHandlingIds] = useState(new Set<string>());
  const reopening = useRef(new Set<string>());
  const [reopens, setReopens] = useState(new Map<string, ReopenState>());
  const { width } = useWindowDimensions();
  const phone = width < PHONE_BREAKPOINT;
  const wide = width >= 1024;
  const columnClass = (id: OrderedColumn) => wide ? WIDE_CLASSES[id] ?? '' : `${COMPACT_CLASSES[id] ?? ''} px-2`;
  useEffect(() => {
    for (const id of retrying.current) {
      if (!items.some(({ kind, order }) => kind === 'local' && order.id === id && order.syncStatus === 'rejected')) {
        retrying.current.delete(id);
      }
    }
    setRetryingIds(new Set(retrying.current));
    // A stamped sale leaves the rows; a requeue that brings it back finds Handled enabled again.
    for (const id of handling.current) if (!items.some(({ kind, order }) => kind === 'local' && order.id === id)) handling.current.delete(id);
    setHandlingIds(new Set(handling.current));
  }, [items]);
  const cellsFor = useCallback((item: OrdersRow) => {
    const storeId = item.kind === 'store' ? item.order.id : item.storeId;
    const stored = storeId === undefined ? undefined : addresses.get(storeId);
    return item.kind === 'local'
      ? { ...ordersTableCells(item.order, cashierNames, stored), status: orderStatusBadge(item.order, item.storeStatus), number: orderReference(item.order), date: item.order.createdAt }
      : { ...storeOrderTableCells(item.order, paymentKinds?.get(item.order.id), cashiers?.get(item.order.id), cashierNames, stored), retryable: false };
  }, [cashierNames, paymentKinds, cashiers, addresses]);
  // v2's DataTable only hides the column, so its sort stays active; its phone rows follow the same sort.
  const active = sort;
  const [hoveredField, setHoveredField] = useState<OrderSort['field'] | null>(null);
  const groups = useMemo(() => {
    if (!active) return days ? groupOrderRowsByDay(items) : [{ day: null, rows: items }];
    // As v2, a sale the store has already taken sorts with the rest; only unsent ones stay on top.
    const pinned = (item: OrdersRow) => item.kind === 'local' && !item.storeId && item.order.syncStatus !== 'applied';
    const sorted = sortProducts(items.filter((item) => !pinned(item)), active, (item) => {
      if (active.field === 'total') return item.kind === 'store' ? storeOrderSoldTotalMinor(item.order) ?? item.order.totalMinor : item.order.totalMinor;
      if (active.field === 'date') return Date.parse(orderRowDate(item));
      const cells = cellsFor(item);
      switch (active.field) {
        case 'status': return cells.status === 'canceled' ? 'cancelled' : cells.status.replace('-', ' ');
        case 'number': { const digits = cells.number.replace(/\D/g, ''); return digits ? Number(digits) : cells.number; }
        case 'customer': return cells.customer;
        case 'payment': return cells.payment === '—' ? undefined : cells.payment;
      }
    });
    const ordered = [...items.filter(pinned), ...sorted];
    return active.field === 'date' ? groupOrderRowsByDay(ordered, active.dir) : [{ day: null, rows: ordered }];
  }, [active, days, items, cellsFor]);
  const ids = useMemo(() => groups.flatMap((group) => group.rows.map((item) => item.key)), [groups]);
  const rowNodes = useRef(new Map<string, View & { scrollIntoView?: HTMLElement['scrollIntoView'] }>());
  const keyboard = useRowKeyboard(ids, (id) => {
    const item = items.find((item) => item.key === id);
    if (item) line(item).open();
  }, (id) => {
    // v2 centres the chosen order without animation on each arrow key move.
    rowNodes.current.get(id)?.scrollIntoView?.({ block: 'center', behavior: 'auto' });
  });
  const keys = keyboard.onKeyDown ? keyboard : undefined;
  const visible = order.filter((id) => columns[id]);
  // Both tables can be on screen at once, so the attention table's handles have their own ids.
  const widths = useTableColumnWidths(onRetry ? 'orders-attention' : 'orders', visible, wide ? WIDE_SHARES : COMPACT_SHARES);
  // v2's orders/cells/actions.tsx gives the chevron sole control of opening on a fine pointer.
  const chevronOpens = usePointer() === 'fine' && visible.includes('actions');
  const chipProps = (className?: string) => chevronOpens && !phone
    ? { accessibilityRole: 'button' as const, focusable: true,
        className: `${className ?? ''} web:focus-visible:outline-2 web:focus-visible:outline-primary web:focus-visible:-outline-offset-2` }
    : { accessibilityRole: Platform.OS === 'web' ? undefined : 'button' as const, focusable: Platform.OS === 'web' ? false : undefined, className };
  const receiptButtonProps = chipProps();
  // A plain View then: react-native-web's Pressable stops Enter on the row, and v2 still opens the focused row on Enter.
  const RowPress = (chevronOpens ? View : Pressable) as typeof Pressable;
  const loading = items.length === 0 && loadingLabel !== undefined;
  if (loading && phone) return <ListSkeleton testID="orders-loading" label={loadingLabel} />;
  if (!loading && items.length === 0 && (phone || emptyState == null)) return emptyState ?? null;
  const retry = async (id: string) => {
    if (!onRetry || retrying.current.has(id)) return;
    retrying.current.add(id);
    setRetryingIds(new Set(retrying.current));
    const requeued = await onRetry([id]).catch(() => 0);
    if (requeued === 0) {
      retrying.current.delete(id);
      setRetryingIds(new Set(retrying.current));
    }
  };
  const handled = async (id: string) => {
    if (!onHandled || handling.current.has(id)) return;
    handling.current.add(id);
    setHandlingIds(new Set(handling.current));
    if (!(await onHandled(id).catch(() => false))) {
      handling.current.delete(id);
      setHandlingIds(new Set(handling.current));
    }
  };
  const dayLabel = (group: (typeof groups)[number]) => formatDayHeader(orderRowDate(group.rows[0]!));
  const line = (item: OrdersRow) => {
    const row = `${rowTestID}-${item.key}`;
    const cells = cellsFor(item);
    const status = onFilterStatus && orderRowFilterStatus(item);
    const badge = <OrderStatusBadge status={cells.status} />;
    const statusBadge = onFilterStatus && status ? <Pressable testID={`${row}-status-chip`}
      {...chipProps()}
      accessibilityLabel={`Filter orders by ${MEDUSA_ORDER_STATUS_OPTIONS.find(({ value }) => value === status)!.label}`}
      onPress={(event) => { event.stopPropagation?.(); onFilterStatus(status); }}>
      {badge}
    </Pressable> : badge;
    const fulfilmentText = item.kind === 'store' ? orderFulfilmentText(item.order, fulfilments?.get(item.order.id)) : undefined;
    const fulfilment = fulfilmentText ? <Text testID={`${row}-fulfilment`} numberOfLines={1} className="text-xs text-muted-foreground">{fulfilmentText}</Text> : null;
    return { row, cells, statusBadge, fulfilment, notices: (onRetry || onReopen || onResume) && item.kind === 'local' ? item.order : null,
      ref: (node: View | null) => {
        if (node) rowNodes.current.set(item.key, node);
        else rowNodes.current.delete(item.key);
        keys?.focusRow(item.key, node);
      },
      open: () => item.kind === 'local' ? onOpen(item.order.id) : onOpenStore?.(item.order) };
  };
  const handleable = (order: PosOrder) => !!onHandled && canMarkHandled(order);
  const syncNotices = (order: PosOrder, row: string, retryable: boolean) => {
    const state = reopens.get(order.id);
    const setState = (next: ReopenState) => setReopens((current) => new Map(current).set(order.id, next));
    const run = async (action: () => void) => {
      if (reopening.current.has(order.id)) return;
      reopening.current.add(order.id);
      setState({ ...state, busy: true });
      try { await action(); setState({}); }
      catch (error) {
        const failure = (error ?? {}) as TillReopenFailure;
        setState(failure.reason === 'coupon_carry_inexact' && failure.toCollectMinor !== undefined
          ? { toCollectMinor: failure.toCollectMinor, toGiveBackMinor: failure.toGiveBackMinor } : { failed: failure });
      } finally { reopening.current.delete(order.id); }
    };
    const reopenable = onReopen && tillReopenable(order) && (!state?.failed || retriesReopen(state.failed.reason));
    const without = reopensWithoutCoupons(order);
    const notices = <OrderSyncNotices order={order} stuck={stuck}>
    {state?.failed && <TableText role="alert" testID={`${row}-reopen-error`}>{tillReopenText(state.failed)}</TableText>}
    {onResume && order.reopenedAt !== undefined && <>
      <TableText testID={`${row}-reopened`}>Reopened as a parked sale.</TableText>
      <Button size="sm" className="self-start" testID={`${row}-resume`} disabled={state?.busy} onPress={() => run(() => onResume(order))}>
        <TableText>Resume</TableText>
      </Button>
    </>}
    {(onRetry && retryable) || reopenable ? <View className="flex-row gap-2">
      {onRetry && retryable ? <Button size="sm" testID={`${row}-retry`} accessibilityLabel="Retry" className="self-start"
        disabled={retryingIds.has(order.id)} onPress={() => { void retry(order.id); }}>
        <TableText>Retry</TableText>
      </Button> : null}
      {reopenable && !without && <Button size="sm" testID={`${row}-reopen`} disabled={state?.busy} onPress={() => run(() => onReopen(order))}>
        <TableText>Reopen</TableText>
      </Button>}
      {reopenable && (without || state?.toCollectMinor !== undefined) && <Button size="sm" variant="ghost" testID={`${row}-reopen-without-coupon`}
        disabled={state?.busy} onPress={() => run(() => onReopen(order, { withoutCoupons: true }))}>
        <TableText>{state?.toCollectMinor === undefined ? 'Reopen without the coupon'
          : state.toGiveBackMinor ? `Reopen without the coupon: ${formatMoney({ amount: state.toGiveBackMinor, currency: order.currency })} to give back`
          : `Reopen without the coupon: ${formatMoney({ amount: state.toCollectMinor, currency: order.currency })} to collect`}</TableText>
      </Button>}
    </View> : null}
    </OrderSyncNotices>;
    // v2's attention band: the notice fills the row and Handled sits at its right.
    return <View testID={`${row}-band`} className="flex-row items-center gap-3">
      <View className="min-w-0 flex-1 gap-1">{notices}</View>
      {handleable(order) ? <Button size="sm" variant="ghost" className="shrink-0" testID={`${row}-handled`} accessibilityLabel="Handled"
        disabled={handlingIds.has(order.id)} onPress={() => { void handled(order.id); }}>
        <TableText>Handled</TableText>
      </Button> : null}
    </View>;
  };
  // The phone's rows run edge to edge under the screen's padding, with a divider under each, as Products' phone list.
  // As in v2's orders/row.tsx, the customer shares the number's line and the amounts sit beside the chevron.
  if (phone) return <View testID={testID} className="-mx-4" {...(keys && { tabIndex: 0, onKeyDown: keys.onKeyDown })}>
  {groups.map((group) => <Fragment key={group.day ?? ''}>
    {group.day ? <View testID={`${rowTestID}-day-${group.day}`} className="bg-muted/50 px-3 py-2">
      <Text accessibilityRole="header" className="text-xs font-medium uppercase text-muted-foreground">{dayLabel(group)}</Text>
    </View> : null}
    {group.rows.map((item) => {
      const { row, cells, statusBadge, fulfilment, notices, open, ref } = line(item);
      const note = orderNoteCell(item, notes);
      const refunded = orderRefundedCell(item);
      const focused = keys?.focusId === item.key;
      return <Fragment key={item.key}>
        <View testID={row} className={notices ? undefined : 'border-b border-border'}>
          <ListRow accessibilityRole="button" accessibilityLabel={`Open order ${cells.number}`}
            {...(keys && { dataSet: { orderRow: item.key }, tabIndex: focused ? 0 : -1,
              onFocus: () => keys.focusFrom(item.key), ref })}
            onPress={open} className={`border-b-0${focused && keys?.ring ? ' web:outline-2 web:outline-primary web:-outline-offset-2' : ''}`}
            bodyClassName="gap-1" trailing={<>
              <View>
                <Text testID={`${row}-total`} className="text-right tabular-nums text-foreground">{cells.total}</Text>
                {refunded !== '' && <Text testID={`${row}-refunded`} className="text-right tabular-nums text-sm text-destructive-text">{refunded}</Text>}
              </View>
              <View className="text-muted-foreground"><ChevronRightIcon size={20} /></View>
            </>}>
            <View className="flex-row items-center gap-1">
              <Text testID={`${row}-number`} numberOfLines={1} className="shrink-0 text-foreground">{cells.number}</Text>
              <Text testID={`${row}-customer`} numberOfLines={1} className="min-w-0 shrink text-foreground">{`\u00a0· ${cells.customer}`}</Text>
              {note !== '' && note !== '—' ? <View testID={`${row}-note-icon`} accessibilityLabel="Customer note" className="text-muted-foreground"><NoteIcon size={16} /></View> : null}
            </View>
            <View className="flex-row items-center gap-1">
              <View testID={`${row}-status`}>{statusBadge}</View>
              <View className="min-w-0 flex-1 flex-row">
                <Text numberOfLines={1} className="shrink-0 text-sm text-muted-foreground">
                  {'\u00a0· '}<Text testID={`${row}-date`}>{formatShortDay(cells.date)}</Text></Text>
                {cells.payment !== '—' ? <Text testID={`${row}-payment`} numberOfLines={1} className="min-w-0 shrink text-sm text-muted-foreground">{`\u00a0· ${cells.payment}`}</Text> : null}
              </View>
            </View>
            {fulfilment}
          </ListRow>
        </View>
        {notices ? <View testID={`${row}-notices`} className="gap-1 border-b border-border px-3 pb-3">
          {syncNotices(notices, row, cells.retryable)}
        </View> : null}
      </Fragment>;
    })}
  </Fragment>)}</View>;
  const cellClass = (id: OrderedColumn) => `${columnClass(id)} justify-center py-1.5`;
  const sticky = stickyHeader && Platform.OS === 'web';
  // Clip preserves the card's rounded corners without making it the sticky row's scroll container.
  return <Card testID={loading ? 'orders-loading' : `${testID}-card`} className={`${sticky ? '' : 'overflow-hidden'}${items.length === 0 ? ' flex-1' : fill ? ' grow' : ''}`}
    {...(loading && { accessibilityRole: 'progressbar', accessibilityLabel: loadingLabel, 'aria-busy': true })}
    style={sticky ? { overflow: 'clip' as ViewStyle['overflow'] } : undefined}>
    <Table testID={testID} className={`w-full ${widths.tableClass}`}>
      <TableHeader style={sticky ? { display: 'contents' } : undefined}>
      <TableRow className={sticky ? 'border-b-2 bg-card web:hover:bg-card' : undefined}
        style={sticky ? { position: 'sticky' as ViewStyle['position'], top: 0, zIndex: 1 } : undefined}>
        {visible.map((field) => {
          const label = ORDER_COLUMNS.find((column) => column.id === field)!.label;
          if (field === 'note' || field === 'createdVia' || field === 'receipt' || field === 'actions') return <TableHead key={field} accessibilityLabel={label} className={columnClass(field)} />;
          if (loading || !active || !isOrderSortField(field)) return <TableHead key={field} className={columnClass(field)} {...widths.head(field, label)}>
            <TableText numberOfLines={1} className={field === 'total' ? 'text-right' : field === 'number' ? 'text-center' : undefined}>{label}</TableText>
            {widths.handle(field, label)}
          </TableHead>;
          const dir = active.field === field ? active.dir : null;
          return <TableHead key={field} className={columnClass(field)} {...widths.head(field, label)} aria-sort={dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : 'none'}>
            <Pressable accessibilityRole="button" accessibilityLabel={`Sort by ${label}`} testID={`orders-sort-${field}`}
              className={`w-full flex-row items-center${field === 'total' ? ' justify-end' : field === 'number' ? ' justify-center' : ''}`}
              onHoverIn={() => setHoveredField(field)} onHoverOut={() => setHoveredField(null)}
              onPress={() => onSortChange?.({ field, dir: dir === 'asc' ? 'desc' : 'asc' })}>
              <TableText numberOfLines={1} className={`min-w-0 shrink${field === 'total' ? ' text-right' : ''}`}>{label}</TableText>
              {(dir || hoveredField === field) && <View testID={`orders-sort-${field}-${dir ?? 'hover'}`} className="ml-1 shrink-0">
                {dir === 'desc'
                  ? <ChevronDownIcon size={14} className="text-foreground" />
                  : <ChevronUpIcon size={14} className={dir ? 'text-foreground' : 'text-muted-foreground'} />}
              </View>}
            </Pressable>
            {widths.handle(field, label)}
          </TableHead>;
        })}
      </TableRow></TableHeader>
      <TableBody {...(keys && { tabIndex: 0, onKeyDown: keys.onKeyDown })}>
      {loading ? Array.from({ length: 5 }, (_, row) => <TableRow key={row}>
        {widths.cells((field) => <TableCell key={field} className={columnClass(field)}>
          <Skeleton testID="list-skeleton-line" shape="line" className="w-3/4" />
        </TableCell>)}
      </TableRow>) : items.length === 0 ? <View testID={`${testID}-empty`} className="items-center py-10">{emptyState}</View> : groups.map((group) => <Fragment key={group.day ?? ''}>
        {days && group.day ? <TableRow testID={`${rowTestID}-day-${group.day}`} className="bg-muted/50">
          <TableCell className="py-2"><Text accessibilityRole="header" className="text-xs font-medium uppercase text-muted-foreground">
            {dayLabel(group)}</Text></TableCell>
        </TableRow> : null}
        {group.rows.map((item) => {
        const { row, cells, statusBadge, fulfilment, notices, open, ref } = line(item);
        const muted = (value: string) => value === '—' ? 'text-muted-foreground' : 'text-foreground';
        const cellText = (value: string) => value || (onRetry ? '—' : '');
        const address = orderBillingCell(item, billing);
        const shippingAddress = columns.customerShipping ? orderShippingCell(item, shipping) : '';
        const billingText = cellText(address);
        const customerId = item.order.customer?.id || (canFilterGuests && (item.kind === 'store' || !item.order.customer?.email)
          ? GUEST_CUSTOMER.value : undefined);
        const focused = keys?.focusId === item.key;
        return <Fragment key={item.key}>
          {/* The notices row below carries the line under an attention row. */}
          <TableRow testID={row} className={notices ? 'border-b-0' : undefined}>
            <RowPress {...(!chevronOpens && { accessibilityRole: 'button', accessibilityLabel: `Open order ${cells.number}`, onPress: open })}
              {...(keys && { dataSet: { orderRow: item.key }, tabIndex: focused ? 0 : -1,
                onFocus: () => keys.focusFrom(item.key), ref })}
              className={`min-h-row flex-1 flex-row${focused && keys?.ring ? ' web:outline-2 web:outline-primary web:-outline-offset-2' : ''}${chevronOpens ? '' : ' active:bg-accent'} web:hover:bg-accent`}>
              {widths.cells((id) => { switch (id) {
              case 'status': return <TableCell key={id} testID={`${row}-status`} className={cellClass(id)}>{statusBadge}{fulfilment}</TableCell>;
              // v2's Order column shows a store order's bare number; labels, phone rows and till references keep the "#".
              case 'number': return <TableCell key={id} testID={`${row}-number`} className={cellClass(id)}><Text className="text-foreground">{cells.number.replace(/^#/, '')}</Text></TableCell>;
              case 'customer': return <TableCell key={id} testID={`${row}-customer`} className={cellClass(id)}>
                {onFilterCustomer && customerId ? <Pressable testID={`${row}-customer-chip`}
                  {...chipProps(FILTER_CHIP_CLASS)}
                  accessibilityLabel={`Filter orders by ${customerId === GUEST_CUSTOMER.value ? GUEST_CUSTOMER.label : cells.customer}`}
                  onPress={(event) => { event.stopPropagation?.(); onFilterCustomer(customerId); }}>
                  <Text numberOfLines={1} className="shrink text-sm text-foreground">{cells.customer}</Text>
                </Pressable> : <Text numberOfLines={1} className="text-foreground">{cells.customer}</Text>}
                {columns.customerBilling && address !== '' && <Text testID={`${row}-customer-billing`} className="text-sm text-muted-foreground">{address}</Text>}
                {shippingAddress !== '' && <Text testID={`${row}-customer-shipping`} className="text-sm text-muted-foreground">{shippingAddress}</Text>}
              </TableCell>;
              case 'billing': return <TableCell key={id} testID={`${row}-billing`} className={cellClass(id)}><Text className={muted(billingText)}>{billingText}</Text></TableCell>;
              case 'shipping': {
                const text = cellText(orderShippingCell(item, shipping));
                return <TableCell key={id} testID={`${row}-shipping`} className={cellClass(id)}><Text className={muted(text)}>{text}</Text></TableCell>;
              }
              case 'note': {
                const note = orderNoteCell(item, notes);
                return <TableCell key={id} testID={`${row}-note`} className={cellClass(id)}>
                  {note !== '' && note !== '—' ? <Tooltip delayDuration={150}>
                    <TooltipTrigger asChild openOnPress onPress={(event) => event.stopPropagation()}>
                      <Pressable testID={`${row}-note-icon`} accessibilityLabel="Customer note" role={chevronOpens ? 'button' : undefined}
                        accessibilityRole={Platform.OS === 'web' && !chevronOpens ? undefined : 'button'} focusable={Platform.OS === 'web' ? chevronOpens : undefined}
                        className="text-muted-foreground"><NoteIcon size={16} /></Pressable>
                    </TooltipTrigger>
                    <TooltipContent><TableText testID={`${row}-note-text`}>{note}</TableText></TooltipContent>
                  </Tooltip> : null}
                </TableCell>;
              }
              case 'date': return <TableCell key={id} testID={`${row}-date`} className={cellClass(id)}>
                <Text className="text-foreground">{formatDate(cells.date)}</Text>
              </TableCell>;
              case 'dateModified': {
                const storeId = item.kind === 'store' ? item.order.id : item.storeId;
                const date = storeId === undefined ? undefined : modified?.get(storeId);
                return <TableCell key={id} testID={`${row}-dateModified`} className={cellClass(id)}>
                  {date && <Text className="text-foreground">{formatDate(date)}</Text>}
                </TableCell>;
              }
              case 'datePaid': {
                const storeId = item.kind === 'store' ? item.order.id : item.storeId;
                let date = storeId === undefined ? undefined : paid?.get(storeId);
                if (item.kind === 'local' && storeId === undefined && capturedMinor(item.order.payments) >= item.order.totalMinor) {
                  for (const { takenAt } of item.order.payments) {
                    if (takenAt && Date.parse(takenAt) > (date ? Date.parse(date) : -Infinity)) date = takenAt;
                  }
                }
                return <TableCell key={id} testID={`${row}-datePaid`} className={cellClass(id)}>
                  {date && <Text className="text-foreground">{formatDate(date)}</Text>}
                </TableCell>;
              }
              case 'createdVia': return <TableCell key={id} testID={`${row}-createdVia`} className={cellClass(id)}>
                {madeAtTill(item) && <PosSourceBadge testID={`${row}-pos`} />}
              </TableCell>;
              case 'cashier': return <TableCell key={id} testID={`${row}-cashier`} className={cellClass(id)}><Text numberOfLines={1} className={muted(cells.cashier)}>{cells.cashier}</Text></TableCell>;
              case 'register': {
                const text = cellText(orderRegisterCell(item, registers, registerLabel));
                const registerId = orderRegisterId(item, registers);
                return <TableCell key={id} testID={`${row}-register`} className={cellClass(id)}>
                  {onFilterRegister && registerId && text && text !== '—' ? <Pressable testID={`${row}-register-chip`}
                    {...chipProps(FILTER_CHIP_CLASS)}
                    accessibilityLabel={`Filter orders by ${text}`}
                    onPress={(event) => { event.stopPropagation?.(); onFilterRegister(registerId); }}>
                    <Text numberOfLines={1} className="shrink text-sm text-foreground">{text}</Text>
                  </Pressable> : <Text numberOfLines={1} className={muted(text)}>{text}</Text>}
                </TableCell>;
              }
              case 'payment': return <TableCell key={id} testID={`${row}-payment`} className={cellClass(id)}><Text numberOfLines={1} className={muted(cells.payment)}>{cells.payment}</Text></TableCell>;
              case 'receipt': return <TableCell key={id} testID={`${row}-receipt`} className={cellClass(id)}>
                {(item.kind === 'local' ? onReceipt : onReceiptStore) && <Tooltip delayDuration={150}>
                  <TooltipTrigger asChild>
                    <Pressable testID={`${row}-receipt-button`} role={undefined} {...receiptButtonProps}
                      tabIndex={receiptButtonProps.focusable === false ? -1 : undefined}
                      accessibilityLabel={`Print receipt for order ${cells.number}`}
                      onPress={(event) => { event.stopPropagation?.(); item.kind === 'local' ? onReceipt?.(item.order.id) : onReceiptStore?.(item.order); }}>
                      <ReceiptIcon size={18} className="text-muted-foreground" />
                    </Pressable>
                  </TooltipTrigger>
                  <TooltipContent><TableText>Receipt</TableText></TooltipContent>
                </Tooltip>}
              </TableCell>;
              case 'actions': return <TableCell key={id} testID={`${row}-actions`} className={cellClass(id)}>
                {chevronOpens ? <IconButton testID={`${row}-open`} accessibilityLabel={`Open order ${cells.number}`} onPress={open}>
                  <ChevronRightIcon size={20} />
                </IconButton> : <Text className="text-muted-foreground">›</Text>}
              </TableCell>;
              case 'total': {
                const refunded = orderRefundedCell(item);
                return <TableCell key={id} testID={`${row}-total`} className={cellClass(id)}>
                  <Text className="text-right tabular-nums text-foreground">{cells.total}</Text>
                  {refunded !== '' && <Text testID={`${row}-refunded`} className="text-right tabular-nums text-sm text-destructive-text">{refunded}</Text>}
                  {columns.totalPayment && cells.payment !== '—' && <Text testID={`${row}-total-payment`} className="text-right text-sm text-muted-foreground" numberOfLines={1}>{cells.payment}</Text>}
                </TableCell>;
              }
              } })}
            </RowPress>
          </TableRow>
          {notices ? <TableRow testID={`${row}-notices`}>
            <TableCell className="gap-1 pt-0">
              {syncNotices(notices, row, cells.retryable)}
            </TableCell>
          </TableRow> : null}
        </Fragment>;
        })}
      </Fragment>)}</TableBody>
    </Table>
  </Card>;
}
