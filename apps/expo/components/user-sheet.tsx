import { useEffect, useMemo, useState } from 'react';
import { Pressable } from 'react-native';
import { CashierSheet, ExternalLinkIcon, SwitchConfirm, Text, type SalesFilters } from '@tallyui/components';
import { formatMoney } from '@tallyui/core';
import { formatClosureDate, presetRange, switchWarnings, watchFresh, type PosOrder, type SwitchWarningInput } from '@tallyui/pos';
import { handToCashiers, latestCashierSignIn, loadCashierNames, loadCashierSignIns } from '../lib/cashiers';
import { printHandoverSlip } from '../lib/closure-print';
import { useOutboxContext } from '../lib/outbox-context';
import { useRegister } from '../lib/register-context';
import { medusaAdminUrl, openMedusaAdmin } from '../lib/medusa-admin';
import { openerName } from '../lib/open-session';
import { localDayStartIso, salesRoomFigures } from '../lib/reports';
import { formatShiftDuration, SHIFT_TICK_MS } from '../lib/shift-duration';
import { defaultStorage, type Session } from '../lib/session';
import { canPrintHtml, closureContext } from './register-close';

export function UserSheet({ session, displayName, storeName, currency, online, paying, open, onOpenChange, onRegister, onChooseRegister, signOut, signOutLocked, lockMessage, outbox, parkedSales, openCarts, paidMinor }: {
  session: Session; displayName: string; initials: string; storeName: string; currency: string;
  online: boolean; paying: boolean;
  open: boolean; onOpenChange: (open: boolean) => void; onRegister: () => void; onChooseRegister: () => void;
  signOut: () => void; signOutLocked: boolean; lockMessage: string;
  outbox: SwitchWarningInput['outbox']; parkedSales: number; openCarts: ReadonlyMap<string, number>; paidMinor: number;
}) {
  const { register, registerName, boundRegisterId, unbind } = useRegister();
  // Any session, even a closed one with an unfinished closure: unbinding would strand it.
  const sessionExists = register.session != null;
  const switchBlocked = !online ? 'Needs the store to switch' : sessionExists ? 'Close the register first' : undefined;
  const { orders } = useOutboxContext();
  const [sales, setSales] = useState<PosOrder[]>([]);
  const filters = useMemo<SalesFilters>(() => ({
    preset: 'today', range: presetRange('today', new Date(), 'device'), compare: 'previous',
    // The local outbox holds only this till's sales, recorded under the device id, not the bound register's id.
    status: 'all', cashierId: null, registerId: null,
  }), [open]);
  useEffect(() => {
    if (!open || !orders) return;
    const subscription = watchFresh(orders, { selector: { createdAt: { $gte: localDayStartIso(filters.range.from) } } }).subscribe(setSales);
    return () => subscription.unsubscribe();
  }, [open, orders, filters]);
  const { cashiers, signedInAt } = useMemo(() => {
    if (!open) return { cashiers: [], signedInAt: null };
    const signIns = loadCashierSignIns(defaultStorage(), session.baseUrl);
    return { cashiers: handToCashiers(signIns, loadCashierNames(defaultStorage(), session.baseUrl), session.email), signedInAt: latestCashierSignIn(signIns, session.email) };
  }, [open, session.baseUrl, session.email]);
  const [confirm, setConfirm] = useState<{ kind: 'signOut' | 'cashier'; targetName?: string } | null>(null);
  const [countError, setCountError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) setCountError(null);
  }, [open]);
  const handTo = (targetName: string) => {
    if (signOutLocked || paying || drawerStatus === 'counting') return;
    onOpenChange(false);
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
  // The shift duration ticks only while the sheet shows it.
  const ticking = signedInAt !== null;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), SHIFT_TICK_MS);
    return () => clearInterval(timer);
  }, [ticking]);
  const duration = signedInAt ? formatShiftDuration(signedInAt, now) : null;
  const opener = openerName(register.session?.opened_by, session.email, displayName);
  // The signed-in cashier's own sales: the app records every local order with cashierRef = session.email.
  const totals = salesRoomFigures(sales.filter((order) => order.cashierRef === session.email), filters, currency).figures.totals;
  return <>
    {open && <CashierSheet cashier={{ name: displayName }} paying={paying}
      description={[session.email !== displayName && session.email, storeName, registerName, since && `since ${since}`, duration].filter(Boolean).join(' · ')}
      salesToday={orders ? { amountMinor: totals.grossMinor, currency, salesCount: totals.orderCount } : undefined}
      drawer={!boundRegisterId ? undefined : drawerOpen ? {
        state: drawerStatus,
        figure: register.blind ? { kind: 'blind', salesCount: register.salesCount } : { kind: 'cash', amountMinor: register.expected.cash ?? 0, currency },
        openedAt: openedAt ?? '—', opener: opener ? { name: opener } : undefined, registerName: registerName ?? undefined,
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
        onAnotherAccount: () => handTo('the next cashier'), disabled: signOutLocked,
      } : undefined}
      awaitingStore={outbox.sales.pending}
      register={boundRegisterId ? {
        name: registerName ?? boundRegisterId, heldReason: switchBlocked,
        onSwitch: () => {
          if (switchBlocked) return;
          onOpenChange(false);
          unbind().then(onChooseRegister, (error) => console.warn('Could not unbind the register:', error));
        },
      } : undefined}
      foot={<>
        <Pressable testID="user-sheet-admin" accessibilityRole="link" className="min-h-11 flex-row items-center gap-2 text-muted-foreground"
          onPress={() => openMedusaAdmin(medusaAdminUrl(session.baseUrl))}><ExternalLinkIcon size={14} /><Text className="text-sm text-muted-foreground">Medusa Admin</Text></Pressable>
        {signOutLocked && <Text testID="user-sheet-locked" className="text-sm text-muted-foreground">{lockMessage}</Text>}
        {countError !== null && <Text testID="user-sheet-count-error" className="text-sm text-destructive">The count could not start: {countError}</Text>}
      </>}
      showClose showHeaderClose signOutDisabled={signOutLocked || paying} onOpenChange={onOpenChange}
      onSignOut={() => {
        if (signOutLocked || paying) return;
        if (switchWarnings({ kind: 'signOut', ...warningInput }).warnings.length === 0) signOut();
        // As v2: the confirm opens over the sheet, so Cancel returns to it.
        else setConfirm({ kind: 'signOut' });
      }} />}
    {confirm && !signOutLocked && <SwitchConfirm layout="footer" kind={confirm.kind} warnings={switchWarnings({ kind: confirm.kind, ...warningInput })}
      targetName={confirm.targetName} registerName={registerName || undefined}
      amount={confirm.kind === 'signOut' && !register.blind ? formatMoney({ amount: register.expected.cash ?? 0, currency }) : undefined}
      onConfirm={signOut} onCancel={() => setConfirm(null)}
      onPrintHandover={confirm.kind === 'cashier' && canPrintHtml() && registerSession?.status === 'open' && !register.blind
        ? () => printHandoverSlip({ session: registerSession, cashier: { name: displayName }, registerName: registerName ?? '',
          openedByName: opener ?? '', salesCount: register.salesCount, expected: register.expected, blind: register.blind,
          outbox, context: closureContext(currency, { name: storeName }),
        }).catch((error) => console.warn('Could not print the hand-over slip:', error)) : undefined}
      onCloseRegister={confirm.kind === 'signOut' ? async () => {
        setConfirm(null);
        setCountError(null);
        try {
          await register.actions.startCounting();
        } catch (error) {
          console.warn('The count could not start:', error);
          setCountError(error instanceof Error ? error.message : String(error));
          return;
        }
        onOpenChange(false);
      } : undefined} />}
  </>;
}
