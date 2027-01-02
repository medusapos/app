import { useEffect, useMemo, useRef, useState } from 'react';
import { Platform, Pressable, View } from 'react-native';
import { CashierSheet, ExternalLinkIcon, SwitchConfirm, Text, type SalesFilters } from '@tallyui/components';
import { formatMoney, useFormatMoney } from '@tallyui/core';
import { formatClosureDate, presetRange, switchWarnings, watchFresh, type PosOrder, type SwitchWarningInput } from '@tallyui/pos';
import { handToCashiers, latestCashierSignIn, loadCashierNames, loadCashierSignIns } from '../lib/cashiers';
import { printHandoverSlip } from '../lib/closure-print';
import { useOutboxContext } from '../lib/outbox-context';
import { useRegister } from '../lib/register-context';
import { medusaAdminUrl, openMedusaAdmin } from '../lib/medusa-admin';
import { openerName } from '../lib/open-session';
import { countErrorText } from '../lib/register-error-text';
import { countedSales, localDayStartIso, salesRoomFigures } from '../lib/reports';
import { defaultStorage, type Session } from '../lib/session';
import { useLocalDay } from '../lib/use-local-day';
import { canPrintHtml, closureContext } from './register-close';

const NEXT_CASHIER = 'the next cashier';
const salesCountText = (count: number) => `${count} ${count === 1 ? 'sale' : 'sales'}`;

/** v2's FigureTile (user-sheet.tsx:112-176). Every line wraps, so two tiles fit side by side at 390 px. */
function SummaryTile({ testID, label, figure, line }: { testID: string; label: string; figure?: string; line: string }) {
  return <View testID={testID} className="min-w-0 flex-1 rounded-lg border border-border px-3 py-2.5">
    <Text className="text-sm text-muted-foreground">{label}</Text>
    <Text className="text-xl font-bold tabular-nums text-foreground">{figure}</Text>
    {!!line && <Text className="text-sm text-muted-foreground">{line}</Text>}
  </View>;
}

export function UserSheet({ session, displayName, storeName, storeAddress, currency, online, paying, open, onOpenChange, onRegister, onChooseRegister, signOut, parkSale, signOutLocked, lockMessage, outbox, parkedSales: storedParked, cashierParked: storedCashierParked, openCarts, paidMinor }: {
  session: Session; displayName: string; initials: string; storeName: string; currency: string;
  storeAddress?: string; // On the hand-over slip only.
  online: boolean; paying: boolean;
  open: boolean; onOpenChange: (open: boolean) => void; onRegister: () => void; onChooseRegister: () => void;
  signOut: () => void; signOutLocked: boolean; lockMessage: string;
  // Parks the sale on screen, or gives the reason it can't. Undefined with nothing to keep.
  parkSale?: () => Promise<string | null>;
  outbox: SwitchWarningInput['outbox']; parkedSales: number; cashierParked: number; openCarts: ReadonlyMap<string, number>; paidMinor: number;
}) {
  const { register, registerPending, registerName, registers, boundRegisterId, unbind } = useRegister();
  // The sale on screen is parked before the cashier leaves, so the question counts it already.
  const parkedSales = storedParked + (parkSale ? 1 : 0);
  const cashierParked = storedCashierParked + (parkSale ? 1 : 0);
  const signOutDisabled = signOutLocked || paying || (registerPending && !!boundRegisterId);
  const severalRegisters = registers.length > 1;
  const sheetRegisterName = severalRegisters ? registerName ?? undefined : undefined;
  // Any session, even a closed one with an unfinished closure: unbinding would strand it.
  const sessionExists = register.session != null;
  const switchBlocked = !online ? 'Needs the store to switch' : sessionExists ? 'Close the register first' : undefined;
  const { orders } = useOutboxContext();
  const formatShown = useFormatMoney();
  const [sales, setSales] = useState<PosOrder[]>([]);
  const day = useLocalDay(open);
  const filters = useMemo<SalesFilters>(() => ({
    preset: 'today', range: presetRange('today', new Date(), 'device'), compare: 'previous',
    // The local outbox holds only this till's sales, recorded under the device id, not the bound register's id.
    status: 'all', cashierId: null, registerId: null,
  }), [open, day]);
  useEffect(() => {
    if (!open || !orders) return;
    const subscription = watchFresh(orders, { selector: { createdAt: { $gte: localDayStartIso(filters.range.from) } } }).subscribe((rows) => setSales(countedSales(rows)));
    return () => subscription.unsubscribe();
  }, [open, orders, filters]);
  const { cashiers, names, signedInAt } = useMemo(() => {
    if (!open) return { cashiers: [], names: {}, signedInAt: null };
    const signIns = loadCashierSignIns(defaultStorage(), session.baseUrl);
    const names = loadCashierNames(defaultStorage(), session.baseUrl);
    return { cashiers: handToCashiers(signIns, names, session.email), names, signedInAt: latestCashierSignIn(signIns, session.email) };
  }, [open, session.baseUrl, session.email]);
  const [confirm, setConfirm] = useState<{ kind: 'signOut' | 'cashier'; targetName?: string; printError?: string } | null>(null);
  const [countError, setCountError] = useState<string | null>(null);
  const [switchFailed, setSwitchFailed] = useState(false);
  const [leaveError, setLeaveError] = useState<string | null>(null);
  const switching = useRef(false);
  const leaving = useRef(false);
  // Who is signed in now; null once the screen is gone.
  const cashierNow = useRef<string | null>(null);
  const cashier = `${session.baseUrl} ${session.email}`;
  useEffect(() => { cashierNow.current = cashier; return () => { cashierNow.current = null; }; }, [cashier]);
  // Counts the sheet's closings: a refused switch shows only in the opening it was pressed in.
  const closings = useRef(0);
  useEffect(() => {
    if (open) return;
    closings.current += 1;
    setCountError(null);
    setSwitchFailed(false);
    setLeaveError(null);
  }, [open]);
  const switchRegister = () => {
    if (switchBlocked || switching.current) return;
    switching.current = true;
    setSwitchFailed(false);
    const pressedIn = closings.current;
    unbind().then(() => {
      switching.current = false;
      onOpenChange(false);
      // Also when the cashier closed the sheet meanwhile: the till has no register now.
      onChooseRegister();
    }, (error) => {
      switching.current = false;
      console.warn('Could not unbind the register:', error);
      if (closings.current === pressedIn) setSwitchFailed(true);
    });
  };
  // Sign out and hand-over: the cart is parked under this cashier's name first, and nobody is signed out if it can't be.
  const leave = async () => {
    if (leaving.current) return;
    if (!parkSale) { signOut(); return; }
    leaving.current = true;
    setConfirm(null);
    setLeaveError(null);
    const pressedIn = closings.current;
    let refusal: string | null;
    try {
      refusal = await parkSale();
    } catch (error) {
      console.warn('Could not park the sale before signing out:', error);
      refusal = "Couldn't keep this sale. Try again.";
    }
    leaving.current = false;
    if (refusal !== null) {
      if (closings.current === pressedIn) setLeaveError(refusal);
    // Parking takes a moment: another cashier may have signed in since the press.
    } else if (cashierNow.current === cashier) signOut();
  };
  const handTo = (targetName: string) => {
    if (signOutLocked || paying || leaving.current || drawerStatus === 'counting') return;
    setConfirm({ kind: 'cashier', targetName });
  };
  const warningInput = { outbox, parkedSales, paidMinor, sessionStatus: register.session?.status };
  const drawerStatus = register.session?.status;
  const registerSession = register.session;
  const drawerOpen = drawerStatus === 'open' || drawerStatus === 'counting';
  // Only while shown: closureContext reads the device locale.
  const openedAt = open && drawerOpen && register.session
    ? formatClosureDate(register.session.opened_at_gmt, closureContext(currency, { name: storeName })).time : null;
  // v2 user-sheet.tsx:697-715 dates the header from the cashier's sign-in, not the drawer opening.
  const since = signedInAt ? formatClosureDate(signedInAt, closureContext(currency, { name: storeName })).time : null;
  const opener = openerName(register.session?.opened_by, session.email, displayName, names);
  const showAdmin = Platform.OS === 'web';
  // The signed-in cashier's own sales: the app records every local order with cashierRef = session.email.
  // A refused sale counts until the drawer stops counting it.
  const totals = salesRoomFigures(sales.filter((order) => order.cashierRef === session.email),
    filters, currency).figures.totals;
  const ownSales = salesCountText(totals.orderCount);
  const sinceText = since && `since ${since}`;
  const summary = confirm?.kind === 'cashier' && (orders || drawerOpen) ? <View className="flex-row gap-2">
    {/* v2: a blind cashier still reads their own sales, as on the sheet; only the drawer's cash is withheld. */}
    {orders && <SummaryTile testID="switch-summary-sales" label="Your sales today"
      figure={formatShown({ amount: totals.grossMinor, currency })}
      line={[ownSales, sinceText].filter(Boolean).join(' · ')} />}
    {drawerOpen && <SummaryTile testID="switch-summary-drawer" label="Drawer stays at"
      figure={register.blind ? salesCountText(register.salesCount) : formatShown({ amount: register.expected.cash ?? 0, currency })}
      line={`Opened ${openedAt ?? '—'}${opener ? ` by ${opener}` : ''}`} />}
  </View> : undefined;
  const printHandover = () => {
    if (!confirm || !registerSession) return;
    // A new object per press: a failure shows only while its own press is still the confirmation on screen.
    const attempt = { ...confirm, printError: undefined };
    setConfirm(attempt);
    printHandoverSlip({ session: registerSession, cashier: { name: displayName }, registerName: registerName ?? '',
      openedByName: opener ?? '', salesCount: register.salesCount, expected: register.expected, blind: register.blind,
      outbox, movements: register.movements, context: closureContext(currency, { name: storeName, address: storeAddress }),
    }).catch((error) => {
      console.warn('Could not print the hand-over slip:', error);
      const printError = error instanceof Error ? error.message : String(error);
      setConfirm((current) => current === attempt ? { ...attempt, printError } : current);
    });
  };
  return <>
    {open && <CashierSheet cashier={{ name: displayName }} paying={paying}
      description={[storeName, sheetRegisterName, sinceText].filter(Boolean).join(' · ')}
      signedInAt={signedInAt ? Date.parse(signedInAt) : undefined}
      salesToday={orders ? { amountMinor: totals.grossMinor, currency } : undefined}
      drawer={!boundRegisterId ? undefined : drawerOpen ? {
        state: drawerStatus,
        figure: register.blind ? { kind: 'blind', salesCount: register.salesCount } : { kind: 'cash', amountMinor: register.expected.cash ?? 0, currency },
        openedAt: openedAt ?? '—', opener: opener ? { name: opener } : undefined, registerName: sheetRegisterName,
        countingSince: register.session?.counting_started_at_gmt
          ? formatClosureDate(register.session.counting_started_at_gmt, closureContext(currency, { name: storeName })).time : undefined,
        onOpen: () => { onOpenChange(false); onRegister(); },
      } : register.lastClosure ? {
        state: 'closed', lastClosure: register.lastClosure.number,
        onOpen: () => { onOpenChange(false); onRegister(); },
      } : undefined}
      handTo={online ? {
        counting: drawerStatus === 'counting',
        cashiers: cashiers.map(({ email, name }) => ({ id: email, name, openCarts: openCarts.get(email) })),
        onHandTo: (id) => handTo(cashiers.find(({ email }) => email === id)!.name),
        // v2 (user-sheet.tsx:731-759) offers Another account only outside a payment; named cashiers stay, held.
        onAnotherAccount: paying ? undefined : () => handTo(NEXT_CASHIER), disabled: signOutLocked,
      } : undefined}
      awaitingStore={outbox.sales.pending}
      // Not v2's rule: on Medusa the waiting sales belong to the till, not to one cashier.
      awaitingStoreDescription="Waiting on this till. They are sent when any cashier is signed in online."
      store={storeName ? { name: storeName } : undefined}
      register={boundRegisterId && severalRegisters ? {
        name: registerName ?? boundRegisterId, heldReason: switchBlocked,
        onSwitch: switchRegister,
      } : undefined}
      foot={showAdmin || signOutLocked || countError !== null || switchFailed || leaveError !== null ? <>
        {showAdmin && <Pressable testID="user-sheet-admin" accessibilityRole="link" className="min-h-11 flex-row items-center gap-2 text-muted-foreground"
          onPress={() => openMedusaAdmin(medusaAdminUrl(session.baseUrl))}><ExternalLinkIcon size={14} /><Text className="text-sm text-muted-foreground">Medusa Admin</Text></Pressable>}
        {signOutLocked && <Text testID="user-sheet-locked" className="text-sm text-muted-foreground">{lockMessage}</Text>}
        {countError !== null && <Text role="alert" testID="user-sheet-count-error" className="text-sm text-destructive">{countError}</Text>}
        {switchFailed && <Text role="alert" testID="user-sheet-switch-error" className="text-sm text-destructive">Couldn't switch the register. Try again.</Text>}
        {leaveError !== null && <Text role="alert" testID="user-sheet-leave-error" className="text-sm text-destructive">{leaveError}</Text>}
      </> : undefined}
      showClose showHeaderClose signOutDisabled={signOutDisabled} onOpenChange={onOpenChange}
      onSignOut={() => {
        if (signOutDisabled || leaving.current) return;
        if (switchWarnings({ kind: 'signOut', ...warningInput }).warnings.length === 0) void leave();
        // As v2: the confirm opens over the sheet, so Cancel returns to it.
        else setConfirm({ kind: 'signOut' });
      }} />}
    {confirm && !signOutLocked && <SwitchConfirm layout="footer" kind={confirm.kind}
      warnings={switchWarnings({ kind: confirm.kind, ...warningInput, parkedSales: confirm.kind === 'cashier' ? cashierParked : parkedSales })}
      targetName={confirm.targetName}
      // As v2's switch-confirm.tsx:139: a hand-over names the drawer that stays open only while one is open.
      registerName={confirm.kind === 'cashier' && !drawerOpen ? undefined : registerName || undefined}
      amount={confirm.kind === 'signOut' && !register.blind ? formatMoney({ amount: register.expected.cash ?? 0, currency }) : undefined}
      onConfirm={() => void leave()} onCancel={() => setConfirm(null)}
      onPrintHandover={confirm.kind === 'cashier' && canPrintHtml() && registerSession?.status === 'open' && !register.blind
        ? printHandover : undefined}
      handoverPrintError={confirm.printError} summary={summary}
      handoverDescription={confirm.kind === 'cashier'
        ? `You'll be signed out. ${confirm.targetName === NEXT_CASHIER ? 'The next cashier' : confirm.targetName} will need to sign in.` : undefined}
      onCloseRegister={confirm.kind === 'signOut' ? async () => {
        setConfirm(null);
        setCountError(null);
        try {
          await register.actions.startCounting();
        } catch (error) {
          console.warn('The count could not start:', error);
          setCountError(countErrorText(error));
          return;
        }
        onOpenChange(false);
      } : undefined} />}
  </>;
}
