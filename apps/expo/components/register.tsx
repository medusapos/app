import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ScrollView, View } from 'react-native';
import { AppText as Text } from './app-text';
import {
  ClosureSheet, InfoCircleIcon, OpenRegisterCard, orderReference, RegisterColumn, RegisterCount, type RegisterCountProps, RegisterPanel, RegisterPicker,
} from '@tallyui/components';
import { formatMoney } from '@tallyui/core';
import {
  formatClosureDate, RegisterSessionRequiredError, replacedOrderIds, watchFresh, type ApprovalNeeded, type Closure, type PosOrder, type useRegisterSession, type useSale,
} from '@tallyui/pos';
import { TILL_PAYMENT_METHODS } from '../lib/card-payments';
import { loadCartSettings } from '../lib/cart-settings';
import { loadCashierNames } from '../lib/cashiers';
import { printXReport } from '../lib/closure-print';
import { heldSettings } from '../lib/held-settings';
import { openerName } from '../lib/open-session';
import { fetchRegisterState, type RegisterState } from '../lib/register-state';
import { openCashDrawerOrThrow } from '../lib/thermal-printing';
import { useOutboxContext } from '../lib/outbox-context';
import { useRegister } from '../lib/register-context';
import { defaultStorage, type Session } from '../lib/session';
import { useSession } from '../lib/session-context';
import { formatShiftDuration, SHIFT_TICK_MS } from '../lib/shift-duration';
import { useLastClosureWaiting } from '../lib/use-applied-closures';
import { canPrintHtml, closureContext, LastClosureSheet, printClosure, storeApproval, useApprove, type RefusedSale } from './register-close';
import { MovementToast, movementToastText, useMovementToast } from './movement-toast';
import { useRefusedRegisterNotice } from './refused-register-chip';
import { RegisterConflictCard } from './register-conflict';
import { WarningIcon } from './warning-icon';

// RegisterColumn's Finish closing button's nativeID (TallyUI #175).
const FINISH_CLOSE_BUTTON = 'register-column-finish-close-button';
type CloseInput = Parameters<ReturnType<typeof useRegisterSession>['actions']['closeSession']>[0];

// The refusals at tender start (ADR 0017): paying needs an open register; browsing and the cart don't.
export const OPEN_TO_PAY = 'Open the register to take payment.';
// Before the order store opens (also the tender pane's wait for it).
export const GETTING_READY = 'Getting ready to save sales…';
export const CHECK_FAILED = "Couldn't check the register. Try again.";

type Sale = ReturnType<typeof useSale>;

/** v2's amber line on the count (row 09e.2): the till's open sales, which the close leaves open. Null for none. */
export function openCartsWarning(count: number): string | null {
  if (count <= 0) return null;
  return count === 1 ? '1 cart still open · it stays open after the close' : `${count} carts still open · they stay open after the close`;
}

/** TallyUI's "A sale is partly paid": the store counts a sale's payments in one closure (#1958), so finish it before the close. */
export function partlyPaidWarning(whose: 'own' | 'other' | null | undefined): string | null {
  if (!whose) return null;
  return whose === 'own' ? 'A sale is partly paid · finish it before you close'
    : 'A sale another cashier parked is partly paid · they should finish it before you close';
}

/** v2's unsent-sales note: the closure records them as its unsynced sales. */
export function unsentSalesNote(count: number): string | null {
  if (count <= 0) return null;
  return count === 1 ? '1 sale not yet on the server — the closure will record it' : `${count} sales not yet on the server — the closure will record them`;
}

/**
 * The sale the Cart gets: its Cash and Card start the tender only once `requireSaleSession()` confirms an open
 * session (TallyUI c1's gate at tender start), and pin that session for the tender (`complete()` stamps it, TallyUI
 * #170, #172). Also reports the tender to the register.
 */
export function useGatedSale(sale: Sale): { sale: Sale; refused: string | null } {
  const { register, setTenderInProgress, setLiveSale } = useRegister();
  const latest = useRef(sale);
  latest.current = sale;
  const [refused, setRefused] = useState<string | null>(null);
  // A check in flight: further Cash or Card taps are ignored until it settles.
  const checking = useRef(false);
  const open = register.session?.status === 'open';
  useEffect(() => { if (open) setRefused(null); }, [open]);
  const tender = sale.stage.kind === 'tender';
  useEffect(() => setTenderInProgress(tender), [tender, setTenderInProgress]);
  useEffect(() => () => setTenderInProgress(false), [setTenderInProgress]);
  // TallyUI 5.0.0 S3: the live sale's taken legs count in their session's expected cash and Z, read through `latest`.
  useEffect(() => setLiveSale(() => latest.current.registerView()), [setLiveSale]);
  const startTender = (method: 'cash' | 'external') => {
    if (checking.current) return;
    // Before the order store opens there is no session to check, nor one to stamp the sale with.
    if (!register.enabled) return setRefused(GETTING_READY);
    checking.current = true;
    // requireSaleSession() reads storage, which can be ahead of the render (a session opened just before the tap), so
    // the confirmed session is passed to startTender explicitly, and useSale pins it for this tender (TallyUI #172).
    // It resolves null only while sessions are off; the tender then starts as it did before registers.
    register.requireSaleSession().then((session) => {
      checking.current = false;
      if (latest.current.stage.kind !== 'cart') return;
      setRefused(null);
      latest.current.startTender(method, { session: session ?? undefined });
    }, (error: unknown) => {
      checking.current = false;
      if (error instanceof RegisterSessionRequiredError) return setRefused(OPEN_TO_PAY);
      console.warn('Could not check the register at tender start:', error);
      setRefused(CHECK_FAILED);
    });
  };
  return { sale: { ...sale, startTender }, refused };
}

function useSessionSales(sessionId: string | undefined): PosOrder[] {
  const { orders } = useOutboxContext();
  const [sales, setSales] = useState<PosOrder[]>([]);
  useEffect(() => {
    setSales([]);
    if (!orders || !sessionId) return;
    const subscription = watchFresh(orders, { selector: { sessionId }, sort: [{ createdAt: 'asc' }] }).subscribe(setSales);
    return () => subscription.unsubscribe();
  }, [orders, sessionId]);
  return sales;
}

function useUnsentSaleCount(sessionId: string | undefined): number {
  const sales = useSessionSales(sessionId);
  return useMemo(() => {
    // closureFigures counts pending sales of this session that no successor replaced.
    const replaced = replacedOrderIds(sales);
    return sales.filter((order) => order.syncStatus === 'pending' && !replaced.has(order.id)).length;
  }, [sales]);
}

/**
 * The session's sales the store refused, read from the till's pos_orders: TallyUI's drawer rule (`replacedOrderIds` over
 * the session's sales, linked by the refused orders of every session), so a sale a successor replaced is left out, also
 * through a copy refused in another session, and the rest still count their cash in the drawer. Empty until both are read.
 */
function useRefusedSales(sessionId: string | undefined): RefusedSale[] {
  const { orders } = useOutboxContext();
  const sales = useSessionSales(sessionId);
  const [links, setLinks] = useState<PosOrder[] | null>(null);
  useEffect(() => {
    setLinks(null);
    if (!orders || !sessionId) return;
    const subscription = watchFresh(orders, { selector: { syncStatus: 'rejected' } }).subscribe(setLinks);
    return () => subscription.unsubscribe();
  }, [orders, sessionId]);
  return useMemo(() => {
    if (!links) return [];
    const replaced = replacedOrderIds(sales, links);
    return sales.filter((order) => order.syncStatus === 'rejected' && !replaced.has(order.id)).map((order) => ({
      id: order.id, reference: orderReference(order), code: order.error?.code ?? 'no code',
      // The cash this till took; a payment already on the store (storePaymentId) never reached this drawer.
      amount: formatMoney({ currency: order.currency, amount: order.payments
        .filter((payment) => payment.method === 'cash' && payment.storePaymentId === undefined)
        .reduce((total, payment) => total + payment.amountMinor, 0) }) ?? '',
    }));
  }, [sales, links]);
}

/**
 * The register panel (movements with Undo, Close register), opened from the control as v2's side sheet; between sessions, the last
 * closure's figures, unless the store refused a closure's approval: then the panel, whose card asks a manager again.
 */
export function RegisterPanelSheet({ currency, store, online, open, onOpenChange, onCounting }: {
  currency: string; store: { name: string; address?: string }; online: boolean; open: boolean; onOpenChange: (open: boolean) => void;
  /** Close register started the count, which stands only in the till's cart (RegisterGate). Not called when it was refused. */
  onCounting?: () => void;
}) {
  const { register, registerName } = useRegister();
  const { session: signedIn } = useSession();
  const names = useMemo(() => signedIn && register.session?.id ? loadCashierNames(defaultStorage(), signedIn.baseUrl) : undefined,
    [signedIn?.baseUrl, signedIn?.email, register.session?.id]);
  // Desk, 2026-11-23: the re-approval lists the refused sales behind the store's variance.
  const refused = useRefusedSales(register.approvalNeeded?.sessionId);
  const { approve, dialog } = useApprove(signedIn?.baseUrl ?? '', online, refused);
  const { orders } = useOutboxContext();
  const { toast, show, openDrawer, voidMovement, undo, close } = useMovementToast();
  const { notice, movementIds } = useRefusedRegisterNotice(currency);
  const waiting = useLastClosureWaiting();
  const empty = !register.session && !register.lastClosure && !notice;
  // TU's RegisterPanel draws nothing without a session, closure or notices; close it so the Sale's panelOpen can't pop it later unasked (#1302).
  useEffect(() => {
    if (open && empty) onOpenChange(false);
  }, [open, empty, onOpenChange]);
  // Toast the recorded movement, then open the drawer if this cashier's settings ask, without waiting. No sale opens it from its own sheet.
  const drawerRegister = useMemo(() => ({ ...register, actions: { ...register.actions, voidMovement,
    startCounting: async () => {
      const row = await register.actions.startCounting();
      onCounting?.();
      return row;
    },
    recordMovement: async (input: Parameters<typeof register.actions.recordMovement>[0]) => {
      const row = await register.actions.recordMovement(input);
      const text = movementToastText(input.type, input.amountMinor, currency, register.blind);
      show(row.id, text);
      if ((input.type === 'paid_in' || input.type === 'paid_out') && signedIn
        && loadCartSettings(heldSettings, signedIn.baseUrl, signedIn.email).openDrawerOnMovement) {
        void openDrawer(row.id, text, (onStart) => openCashDrawerOrThrow(orders, onStart));
      }
      return row;
    } } }), [register, currency, show, openDrawer, voidMovement, signedIn, orders, onCounting]);
  if (!register.session && register.lastClosure && !register.approvalNeeded) {
    return <LastClosureSheet register={register} currency={currency} store={store} open={open} onOpenChange={onOpenChange} notice={notice ?? undefined} waiting={waiting} />;
  }
  // ADR 0023: the store's new proof for the refused closure's session and variance; not live at the store, offline.
  const reapprove = async (needed: ApprovalNeeded) => {
    const result = await approve(signedIn && needed.liveAtStore
      ? storeApproval(signedIn.baseUrl, signedIn.token, needed.sessionId, async () => needed) : undefined, needed.liveAtStore);
    return result?.approval ? { approvedBy: result.approvedBy, approval: result.approval } : null;
  };
  // v2's opener in the header and the "opened … by" line: the session's own opener, named as the user sheet names it
  // (the signed-in cashier by the sale screen's display name). None without one: the header then reads "Cashier".
  const opener = signedIn ? openerName(register.session?.opened_by, signedIn.email, signedIn.name || signedIn.email, names) : null;
  return <>
    {/* v2's Pay in / Pay out take the amount on a keypad at every size (DEMO 09d.2). */}
    {/* v2 keeps its refused-update notice in the register panel (cart LEDGER 57).
        The header chip keeps refused rows reachable when no RegisterPanel shows. */}
    <RegisterPanel register={drawerRegister} currency={currency} registerName={registerName ?? undefined} open={open}
      notices={notice ?? undefined} refusedMovementIds={movementIds}
      movementKeypad
      movementInline
      onOpenDrawer={() => openCashDrawerOrThrow(orders)}
      presentation="side" storeName={store.name} openedBy={opener ? { name: opener } : undefined}
      onPrintXReport={canPrintHtml() && register.session?.status === 'open'
        ? () => printXReport({ session: register.session!, expected: register.expected,
          salesCount: register.salesCount, registerName, openedByName: opener, movements: register.movements, context: closureContext(currency, store) }) : undefined}
      onOpenChange={onOpenChange} reapprove={reapprove} />
    {dialog}
    {toast && <MovementToast toast={toast} undo={undo} close={close} />}
  </>;
}

// RegisterColumn mounts the slot only while counting. Keep ticks here so only the description changes.
function TickingRegisterCount({ descriptionAt, ...props }: RegisterCountProps & { descriptionAt: (nowMs: number) => string | undefined }) {
  const [nowMs, setNowMs] = useState(Date.now);
  useEffect(() => {
    const interval = setInterval(() => setNowMs(Date.now()), SHIFT_TICK_MS);
    return () => clearInterval(interval);
  }, []);
  return <RegisterCount {...props} description={descriptionAt(nowMs)} />;
}

/**
 * The picker, with each register's state from the store once it answers; a row without one reads "Not opened". Every
 * mount asks once and keeps its own answers, so one that arrives after the picker has gone changes nothing.
 */
function StoreRegisterPicker({ session, registers, onPick }: {
  session: Session | null; registers: { id: string; name: string }[]; onPick: (id: string) => void;
}) {
  const [states, setStates] = useState<Record<string, RegisterState>>({});
  useEffect(() => {
    if (!session) return;
    for (const { id } of registers) {
      void fetchRegisterState(session, id).then((state) => { if (state) setStates((known) => ({ ...known, [id]: state })); });
    }
  }, []);
  return <RegisterPicker registers={registers.map((entry) => ({ ...entry, ...states[entry.id] }))} onPick={onPick} switchHint={registers.length > 1} />;
}

/**
 * Above the cart until a session is open: the picker while unbound, then the open card, with the cart still
 * usable below. RegisterColumn swaps the cart out wholesale, so it is used only for a non-conflict session, for
 * the count (RegisterCount, ADR 0018) while counting, and for its Finish closing card when a session closed but its
 * closure didn't finish. A close here shows the closure sheet.
 */
export function RegisterGate({ currency, storeName = '', online, refused, cartEmpty, openSaleCount, partlyPaid, focus, printStore, openToast, pinnedTop, pinnedBottom, children }: {
  currency: string; storeName?: string; online: boolean; refused: string | null; cartEmpty: boolean; children: ReactNode;
  pinnedTop?: ReactNode; pinnedBottom?: ReactNode;
  /** The till host's open toast. */
  openToast?: { show: (float: string) => void };
  /** The Z report's store header, as RegisterClosedSheet's `store`. Given (and on the web), the count's Close reads
   *  "Close & print" and prints the closure it made. */
  printStore?: { name: string; address?: string };
  /** The till's open sales (the current one with lines, plus parked ones), warned of on the count; never a gate. */
  openSaleCount: number;
  /** Whose open sale holds taken money, on the till now or parked: warned of on the count; never a gate. */
  partlyPaid?: 'own' | 'other' | null;
  /** A pill tap's request (`key`) and the last one handled, kept by the screen so a gate that mounts for it (a
   *  phone's cart view) still honours it. */
  focus: { key: number; handled: { current: number } };
}) {
  const { register, registerName, boundRegisterId, registers, bind, close } = useRegister();
  const { session: signedIn } = useSession();
  const [pickFailed, setPickFailed] = useState(false);
  // Counts the taps and the changes of register: a refusal shows only while its own tap is still the latest of them.
  const pickTurn = useRef(0);
  const nextPickTurn = () => { setPickFailed(false); return ++pickTurn.current; };
  useEffect(() => { nextPickTurn(); }, [boundRegisterId]);
  const pick = (id: string) => {
    const turn = nextPickTurn();
    bind(id).catch((error: unknown) => {
      console.warn('Could not bind the register:', error);
      if (pickTurn.current === turn) setPickFailed(true);
    });
  };
  // A pill tap scrolls the gate into view and focuses its first control (web): for "Close not finished" (TallyUI
  // #175), the Finish closing button, even with the app's error line above it.
  const gate = useRef<View>(null);
  useEffect(() => {
    if (focus.handled.current === focus.key) return;
    focus.handled.current = focus.key;
    const node = gate.current as unknown as HTMLElement | null;
    node?.scrollIntoView?.({ block: 'nearest' });
    (node?.querySelector?.<HTMLElement>(`#${FINISH_CLOSE_BUTTON}`) ?? node?.querySelector?.<HTMLElement>('input, [role="button"]'))?.focus();
  }, [focus.key, focus.handled]);
  const { approve, dialog } = useApprove(signedIn?.baseUrl ?? '', online);
  const session = register.session;
  const names = useMemo(() => signedIn && session?.id ? loadCashierNames(defaultStorage(), signedIn.baseUrl) : undefined,
    [signedIn?.baseUrl, signedIn?.email, session?.id]);
  const countShows = !!session && (session.status === 'counting' || register.closing);
  // The unsent-sales count subscribes only while the count shows.
  const unsentNote = unsentSalesNote(useUnsentSaleCount(countShows ? session.id : undefined));
  const [cancelFailed, setCancelFailed] = useState(false);
  useEffect(() => { setCancelFailed(false); }, [session?.id]);
  // The session whose Cancel is still being stored: its count is locked. The ref stops a second press before `disabled` is drawn.
  const [cancelling, setCancelling] = useState<string>();
  const cancelPending = useRef<string | undefined>(undefined);
  const cancelCount = () => {
    const id = session?.id;
    if (!id || cancelPending.current === id) return;
    cancelPending.current = id;
    setCancelling(id);
    setCancelFailed(false);
    register.actions.backToSelling().catch(() => setCancelFailed(true)).finally(() => {
      if (cancelPending.current !== id) return;
      cancelPending.current = undefined;
      setCancelling(undefined);
    });
  };
  const descriptionAt = (nowMs: number) => {
    if (!countShows) return;
    const since = formatClosureDate(session.opened_at_gmt, closureContext(currency, { name: storeName })).time;
    return [storeName, since && `open since ${since}`, formatShiftDuration(session.opened_at_gmt, nowMs),
      signedIn && openerName(session.opened_by, signedIn.email, signedIn.name || signedIn.email, names)].filter(Boolean).join(' · ');
  };
  // ADR 0023: store-verified at register contract 3 with the store's registerApproval while the store holds the
  // session; otherwise ADR 0018's second login, with no proof.
  const capabilities = signedIn?.capabilities;
  const storeVerified = (capabilities?.register ?? 0) >= 3 && capabilities?.registerApproval != null && register.liveAtStore;
  const approveCount = ({ counted }: { counted: Record<string, number> }) => approve(storeVerified && signedIn && session
    ? storeApproval(signedIn.baseUrl, signedIn.token, session.id, () => register.actions.closureApprovalInput(counted)) : undefined);
  // Both closes go through the provider's close flow, so its sheet and masking outlive this gate (a phone's cart view).
  // The closure the count's own close resolved with, which is what "Close & print" prints: never
  // `register.lastClosure` from the render that made `printCount`, which can still be the previous closure.
  const closed = useRef<Closure | null>(null);
  const counting = { ...register, actions: { ...register.actions, closeSession: async (input: CloseInput) => {
    const closure = await close.run(input, true);
    // The close resolves with an RxDocument; the Z report needs the plain row.
    closed.current = closure.toJSON() as Closure;
    return closure;
  } } };
  // The close has already happened and the count is going away, so a print failure has nowhere to show: it is
  // logged, never rethrown. The closure sheet that opens next has its own Print, which retries and shows its own
  // error. A failed print never undoes or repeats the close.
  const printCount = canPrintHtml() && printStore ? async () => {
    const closure = closed.current;
    closed.current = null;
    if (!closure) return;
    try {
      await printClosure(closure, currency, printStore, register.blind);
    } catch (error) {
      console.warn('Could not print the Z report after the close:', error);
    }
  } : undefined;
  // A session closed but whose closure didn't finish (a restart mid-close, #88 review) gets RegisterColumn's own
  // Finish closing card (TallyUI #174), which resumes with the count and approver stored on the session. During a
  // close (`register.closing`, TallyUI #175) the column keeps the count instead, so the card never flashes.
  const column = { ...register, actions: { ...register.actions, closeSession: (input: CloseInput) => close.run(input, false) } };
  const openCarts = openCartsWarning(openSaleCount);
  const partPaid = partlyPaidWarning(partlyPaid);
  const [lastClosureOpen, setLastClosureOpen] = useState(false);
  const waiting = useLastClosureWaiting();
  const showOpenCard = !!boundRegisterId && !session && !register.loading;
  const showLastClosure = showOpenCard && !register.approvalNeeded && !!register.lastClosure;
  useEffect(() => { if (!showLastClosure) setLastClosureOpen(false); }, [showLastClosure]);
  const cart = <>{pinnedTop}{showOpenCard ? <ScrollView testID="register-closed-cart" className="min-h-0 flex-1"
    contentContainerClassName="grow [&>:last-child]:flex-[1_0_auto]" keyboardShouldPersistTaps="handled">{children}</ScrollView> : children}{pinnedBottom}</>;
  return <View ref={gate} className="flex-1">
    {boundRegisterId === null && pickFailed
      ? <Text testID="register-pick-error" accessibilityRole="alert" className="px-4 pt-3 text-destructive">Couldn't choose the register. Try again.</Text> : null}
    {/* Keyed by store: the state of one store's register never shows for another's. */}
    {boundRegisterId === null ? <StoreRegisterPicker key={signedIn?.baseUrl} session={signedIn} registers={registers} onPick={pick} /> : null}
    {/* While the bound register's session loads, RegisterColumn shows its own skeleton (#673), never this card. */}
    {/* As high as the card, and no higher; on a low screen it shrinks and the card scrolls, as v2's does. */}
    {showOpenCard ? <ScrollView testID="open-register-scroll" style={{ flexGrow: 0, flexShrink: 1 }} keyboardShouldPersistTaps="handled">
      {/* Keyed by register: a clock question and a typed amount never show for another one. */}
      <OpenRegisterCard key={boundRegisterId} className="shrink-0 [&_input]:min-w-0" register={register} currency={currency} keypad onOpened={(countedFloatMinor) => {
        openToast?.show(formatMoney({ currency, amount: countedFloatMinor }) ?? '');
      }} onLastClosure={showLastClosure ? () => setLastClosureOpen(true) : undefined} />
    </ScrollView> : null}
    {showLastClosure ? <LastClosureSheet register={register} currency={currency} store={printStore ?? { name: storeName }} open={lastClosureOpen} onOpenChange={setLastClosureOpen} waiting={waiting} /> : null}
    {session?.status === 'conflict' ? <RegisterConflictCard /> : null}
    {refused ? <Text accessibilityRole="alert" className="px-3 py-2 text-destructive">{refused}</Text> : null}
    {/* Why the count's own close failed, above the Finish closing card (which shows only its own run's error). */}
    {session?.status === 'closed' && !register.closing && close.error
      ? <Text testID="close-error" accessibilityRole="alert" className="px-4 pt-3 text-destructive">{close.error}</Text> : null}
    {boundRegisterId && (session ? session.status !== 'conflict' : register.loading) ? <RegisterColumn register={column} registerId={boundRegisterId} registers={registers}
      onPick={pick} currency={currency} cartEmpty={cartEmpty}
      countSlot={<View className="flex-1">
        {cancelFailed ? <Text testID="count-cancel-error" accessibilityRole="alert" className="px-4 pt-3 text-destructive">Couldn't go back to selling. Try again.</Text> : null}
        {/* Above the count, not in its notices: those start below the keypad, out of sight on a 720 px high till. */}
        {countShows && partPaid ? <View testID="count-partly-paid" accessibilityRole="alert"
          className="mx-4 mt-3 flex-row items-center gap-2 rounded-md border border-warning bg-warning/15 px-3 py-2">
          <WarningIcon size={16} />
          <Text className="flex-1 text-sm text-foreground">{partPaid}</Text>
        </View> : null}
        <TickingRegisterCount register={counting} currency={currency} approve={approveCount} onPrint={printCount} registerName={registerName ?? undefined}
          notices={unsentNote || openCarts ? <>
            {unsentNote ? <View testID="count-unsent-sales"
              className="flex-row items-center gap-2 rounded-md border border-border px-3 py-2">
              <InfoCircleIcon size={16} />
              <Text className="flex-1 text-sm text-foreground">{unsentNote}</Text>
            </View> : null}
            {openCarts ? <View testID="count-open-carts" accessibilityRole="alert"
              className="flex-row items-center gap-2 rounded-md border border-warning bg-warning/15 px-3 py-2">
              <WarningIcon size={16} />
              <Text className="flex-1 text-sm text-foreground">{openCarts}</Text>
            </View> : null}
          </> : undefined}
          descriptionAt={descriptionAt} onCancel={cancelCount} disabled={!!session && cancelling === session.id} />
      </View>}>
      {cart}
    </RegisterColumn> : cart}
    {dialog}
  </View>;
}

/**
 * TallyUI's ClosureSheet for the closure a close through the app resolved with (it shows "Approved by …" itself,
 * #174), until Done. Mounted by the sale screen, not the gate, so a phone's cart view closing doesn't lose it.
 * On the web or a native till it passes `onPrint`, which prints the Z report.
 */
export function RegisterClosedSheet({ currency, store }: { currency: string; store: { name: string; address?: string } }) {
  const { register, close } = useRegister();
  if (!close.shown || register.lastClosure?.id !== close.shown) return null;
  const closure = register.lastClosure;
  return <ClosureSheet presentation="side" register={register} currency={currency} paymentMethods={TILL_PAYMENT_METHODS} onDone={close.dismiss}
    onPrint={canPrintHtml() ? () => printClosure(closure, currency, store, register.blind) : undefined} />;
}
