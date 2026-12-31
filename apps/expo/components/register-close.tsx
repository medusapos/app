import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Platform, ScrollView, type TextInput, View, useWindowDimensions } from 'react-native';
import { getLocales } from 'expo-localization';
import { Button, Dialog, DialogBody, DialogContent, DialogTitle, Input, Label, Text } from '../lib/first-screen';
import { formatMoney, minorUnitDigits, moneyFromDecimalString } from '@tallyui/core';
import { buildClosureDocument, ENGLISH_CLOSURE_LABELS, minorToDecimal, type Closure, type ClosureContext, type useRegisterSession } from '@tallyui/pos';
import { APPROVAL_TIMEOUT_MS, ApprovalError, rememberApprover, requestApproval, requestStoreApproval, type Approval } from '../lib/approval';
import { TILL_PAYMENT_METHODS } from '../lib/card-payments';
import { carriedCardRows, lateCardSection } from '../lib/closure-late-cards';
import { closureCounts, closureReportHtml, netSalesDisplay, printHtml, PRINT_FAILED } from '../lib/closure-print';
import { nativePrintHtml } from '../lib/native-print';
import { paymentMethodLabel } from '../lib/reports';
import { defaultStorage } from '../lib/session';

type Register = ReturnType<typeof useRegisterSession>;

// ADR 0018's copy.
export const APPROVE_OFFLINE = 'Connect to approve, or count again.';
export const APPROVE_CONTEXT = "This count is over the threshold. A manager's admin login approves it.";
const APPROVE_FAILED = "Couldn't check the approval. Try again.";

// Why a refused closure's variance is what it is (desk, 2026-11-23): the till's drawer counts these sales' cash.
export const APPROVE_REFUSED_SALES = "The store refused these sales, so its expected cash leaves out the cash they took:";

/** A sale the store refused, listed on a refused closure's re-approval: its reference, its cash and its refusal code. */
export type RefusedSale = { id: string; reference: string; amount: string; code: string };

/** The approver and, for store verification, the proof and closure inputs approved. */
export type DialogApproval = Approval & { approval?: string } &
  Pick<Parameters<Register['actions']['closeSession']>[0], 'approvedVariance' | 'approvedRefundIds' | 'approvedHeldPayments'>;
/** What Approve sends the email and password to; without one, ADR 0018's second login. */
export type ApprovalRequest = (email: string, password: string, signal: AbortSignal) => Promise<DialogApproval>;

/** Reads the closure inputs at Approve and returns the same values with the store's proof. */
export function storeApproval(baseUrl: string, token: string, sessionId: string,
  readInput: () => ReturnType<Register['actions']['closureApprovalInput']>): ApprovalRequest {
  return async (email, password, signal) => {
    const { variance, refundIds, heldPayments } = await readInput();
    const { approvedBy, approvedByName, approval } = await requestStoreApproval(baseUrl, token,
      { sessionId, variance, ...(refundIds && { refundIds }), ...(heldPayments && { heldPayments }), email, password },
      { signal, timeoutMs: APPROVAL_TIMEOUT_MS });
    return { approvedBy, approvedByName, approval, approvedVariance: variance,
      ...(refundIds && { approvedRefundIds: refundIds }), ...(heldPayments && { approvedHeldPayments: heldPayments }) };
  };
}

/**
 * Opens "Manager approval" (ADR 0018, option b) and resolves with the approver, or null on Cancel. `request` makes it
 * store-verified (ADR 0023); `reachable: false` shows only its offline line. `dialog` must be rendered by the caller.
 * `refused` lists the store's refused sales behind a refused closure's variance.
 */
export function useApprove(baseUrl: string, online: boolean, refused?: readonly RefusedSale[]) {
  const [pending, setPending] = useState<{ resolve: (result: DialogApproval | null) => void; request?: ApprovalRequest; reachable: boolean } | null>(null);
  const approve = (request?: ApprovalRequest, reachable = true) =>
    new Promise<DialogApproval | null>((resolve) => setPending({ resolve, request, reachable }));
  const dialog = pending ? <ApprovalDialog baseUrl={baseUrl} online={online && pending.reachable} request={pending.request}
    refused={refused} onResult={(result) => { setPending(null); pending.resolve(result); }} /> : null;
  return { approve, dialog };
}

/**
 * The "Manager approval" dialog. `onResult` fires exactly once: with the approver, or `null` on Cancel, Escape or
 * the dialog closing. Cancel works while a request is in flight: it aborts it, and a late answer is ignored.
 */
export function ApprovalDialog({ baseUrl, online, request: send, onResult, context = APPROVE_CONTEXT, offlineText = APPROVE_OFFLINE,
  remember = true, refused }: {
  baseUrl: string; online: boolean; request?: ApprovalRequest; onResult: (result: DialogApproval | null) => void;
  /** The dialog's copy and whether an approver's name is kept (`rememberApprover`); a close's by default. */
  context?: string; offlineText?: string; remember?: boolean;
  refused?: readonly RefusedSale[];
}) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [unreachable, setUnreachable] = useState(false);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const request = useRef<AbortController | null>(null);
  const settled = useRef(false);
  const emailRef = useRef<TextInput>(null);
  const passwordRef = useRef<TextInput>(null);
  const finish = (result: DialogApproval | null) => {
    if (settled.current) return;
    settled.current = true;
    request.current?.abort();
    onResult(result);
  };
  const finishRef = useRef(finish);
  finishRef.current = finish;
  // Escape cancels (web), as Cancel does. Unmounting aborts whatever is still in flight.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') finishRef.current(null); };
    globalThis.document?.addEventListener('keydown', onKey);
    return () => { globalThis.document?.removeEventListener('keydown', onKey); request.current?.abort(); };
  }, []);
  const offline = !online || unreachable;
  const submit = async () => {
    if (busyRef.current || settled.current || !email.trim() || !password) return;
    busyRef.current = true;
    setBusy(true);
    setError('');
    // The password leaves state with the request, whatever its answer; nothing else keeps it.
    const secret = password;
    setPassword('');
    const controller = request.current = new AbortController();
    try {
      const approval = send ? await send(email.trim(), secret, controller.signal)
        : await requestApproval(baseUrl, email.trim(), secret, { signal: controller.signal, timeoutMs: APPROVAL_TIMEOUT_MS });
      // A late answer after Cancel never approves (and is never kept).
      if (settled.current || controller.signal.aborted) return;
      if (remember) rememberApprover(defaultStorage(), baseUrl, approval.approvedBy, approval.approvedByName);
      finish(approval);
    } catch (e) {
      if (settled.current) return;
      if (e instanceof ApprovalError && e.code === 'offline') setUnreachable(true);
      else {
        setError(e instanceof ApprovalError ? e.message : APPROVE_FAILED);
        // The manager types the password again at once, unless they are already correcting the address.
        if (!emailRef.current?.isFocused()) passwordRef.current?.focus();
      }
    } finally {
      busyRef.current = false;
      if (!settled.current) setBusy(false);
    }
  };
  return <Dialog open onOpenChange={(open) => { if (!open) finish(null); }}><DialogContent testID="approval-dialog">
    <DialogTitle>Manager approval</DialogTitle>
    {/* Only this part scrolls: in a low window the error and the buttons under it stay on screen. */}
    <DialogBody testID="approval-body" keyboardShouldPersistTaps="handled">
      <Text testID="approval-context" className="text-muted-foreground">{context}</Text>
      {refused?.length ? <View testID="approval-refused-sales" className="gap-1">
        <Text className="text-muted-foreground">{APPROVE_REFUSED_SALES}</Text>
        {refused.map((sale) => <View key={sale.id} testID={`approval-refused-sale-${sale.id}`} className="flex-row justify-between gap-3">
          <Text className="shrink">{`Order ${sale.reference} · ${sale.code}`}</Text>
          <Text className="tabular-nums">{sale.amount}</Text>
        </View>)}
      </View> : null}
      {offline ? <Text testID="approval-offline" accessibilityRole="alert">{offlineText}</Text> : <>
        <Label nativeID="approval-email-label">Email</Label>
        <Input><Input.Field ref={emailRef} testID="approval-email" value={email} onChangeText={setEmail} autoCapitalize="none" autoComplete="off"
          keyboardType="email-address" returnKeyType="next" blurOnSubmit={false} onSubmitEditing={() => passwordRef.current?.focus()}
          accessibilityLabel="Email" accessibilityLabelledBy="approval-email-label" /></Input>
        <Label nativeID="approval-password-label">Password</Label>
        {/* new-password: browsers ignore "off" on a password field; this keeps them from filling in the cashier's
            saved password. A browser may still offer to save the approver's (ADR 0018; testers.md says never to). */}
        <Input><Input.Field ref={passwordRef} testID="approval-password" value={password} onChangeText={setPassword} secureTextEntry
          autoComplete="new-password" returnKeyType="go" blurOnSubmit={false}
          onSubmitEditing={() => { void submit(); }} accessibilityLabel="Password" accessibilityLabelledBy="approval-password-label" /></Input>
      </>}
    </DialogBody>
    {offline ? null : <>
      {error ? <Text testID="approval-error" accessibilityRole="alert" className="text-destructive">{error}</Text> : null}
      <Button testID="approval-approve" className="min-h-11" disabled={busy || !email.trim() || !password} onPress={() => { void submit(); }}>
        <Text>{busy ? 'Checking…' : 'Approve'}</Text>
      </Button>
    </>}
    <Button testID="approval-cancel" variant="outline" className="min-h-11" onPress={() => finish(null)}>
      <Text>Cancel</Text>
    </Button>
  </DialogContent></Dialog>;
}

const I18N = {
  over: 'Over', short: 'Short', exact: 'Exact', paid_in: 'Paid in', paid_out: 'Paid out', no_sale: 'No sale', void: 'Void', cash_rounding: 'Cash rounding',
  late_refund: ENGLISH_CLOSURE_LABELS.late_refund,
  cards_to_check: ENGLISH_CLOSURE_LABELS.cards_to_check,
  terminal_refunds_owed: ENGLISH_CLOSURE_LABELS.terminal_refunds_owed,
  refund_tax_unassigned: ENGLISH_CLOSURE_LABELS.refund_tax_unassigned,
  late_card_payments: ENGLISH_CLOSURE_LABELS.late_card_payments,
  late_card_confirmed: ENGLISH_CLOSURE_LABELS.late_card_confirmed,
  late_card_not_taken: ENGLISH_CLOSURE_LABELS.late_card_not_taken,
  late_card_hold_open: ENGLISH_CLOSURE_LABELS.late_card_hold_open,
  late_card_in: ENGLISH_CLOSURE_LABELS.late_card_in,
  late_card_out: ENGLISH_CLOSURE_LABELS.late_card_out,
  late_card_net: ENGLISH_CLOSURE_LABELS.late_card_net,
  outside_session_cash: ENGLISH_CLOSURE_LABELS.outside_session_cash,
  outside_session_payment: ENGLISH_CLOSURE_LABELS.outside_session_payment,
  outside_session_counted: ENGLISH_CLOSURE_LABELS.outside_session_counted,
  outside_session_not_counted: ENGLISH_CLOSURE_LABELS.outside_session_not_counted,
  outside_session_discarded: ENGLISH_CLOSURE_LABELS.outside_session_discarded,
};

export function closureContext(currency: string, store: { name: string; address?: string }): ClosureContext {
  const locale = getLocales()[0]?.languageTag ?? 'en';
  return {
    currency, exponent: minorUnitDigits(currency), timezone: 'device', locale,
    store, printedAt: new Date().toISOString(), i18n: I18N,
    tenderLabels: Object.fromEntries(TILL_PAYMENT_METHODS.map(({ id }) => [id, paymentMethodLabel(id)])),
    // The envelope's money is decimal text ('-5.00'); shown as the till shows every amount.
    formatMoney: (value) => {
      const negative = value.startsWith('-');
      const money = moneyFromDecimalString(negative ? value.slice(1) : value, currency);
      // `|| 0`: '-0.00' shows as €0.00, never −€0.00.
      return money ? formatMoney({ ...money, amount: (negative ? -money.amount : money.amount) || 0 }, locale) ?? value : value;
    },
  };
}

// The web prints the X and Z reports through an iframe; a native till through the OS print dialog.
export function canPrintHtml(): boolean {
  return Platform.OS === 'web' || nativePrintHtml !== undefined;
}

export function printClosure(closure: Closure, currency: string, store: { name: string; address?: string }, blind: boolean): Promise<void> {
  const context = closureContext(currency, store);
  return printHtml(closureReportHtml(buildClosureDocument(closure, context), context, { netSalesDisplay: netSalesDisplay(closure, context), counts: blind ? undefined : closureCounts(closure) }));
}

// `wrapLabel`: a long label wraps instead of pushing its amount off a phone's sheet.
const Row = ({ label, value, testID, wrapLabel }: { label: string; value: ReactNode; testID?: string; wrapLabel?: boolean }) =>
  <View className="min-h-11 flex-row items-center justify-between gap-3">
    <Text className={`${wrapLabel ? 'shrink' : 'shrink-0'} text-muted-foreground`}>{label}</Text>
    <Text testID={testID} className={`${wrapLabel ? 'shrink-0' : 'shrink'} text-right tabular-nums`}>{value}</Text>
  </View>;

/**
 * The last closure's Z figures (ADR 0018), only ever from the frozen `Closure` row through TallyUI's
 * `buildClosureDocument`, never recomputed from sales or movements. Reached from "Register ›" while no session is open.
 */
export function LastClosureSheet({ register, currency, store, open, onOpenChange, notice, waiting }: {
  register: Register; currency: string; store: { name: string; address?: string }; open: boolean; onOpenChange: (open: boolean) => void;
  notice?: ReactNode;
  waiting?: string;
}) {
  const { height } = useWindowDimensions();
  const closure = register.lastClosure;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!open || !closure) return null;
  const context = closureContext(currency, store);
  const { closure: z, fiscal } = buildClosureDocument(closure, context);
  const { cashiers, transactionCount, itemsSold, discountMinor, discountCount, averageSaleMinor, noSaleCount } = closureCounts(closure);
  const showSession = !register.blind && (cashiers.length > 0 || transactionCount !== undefined || noSaleCount > 0
    || itemsSold !== undefined || discountMinor !== undefined);
  // The frozen payment_methods row for cash (its sales and refunds at close); absent when cash took nothing.
  const cash = z.breakdowns.payment_methods.find((row) => row.method === 'cash') as
    { sales_display: string; refunds?: string; refunds_minor?: number } | undefined;
  const others = z.tenders.filter((tender) => tender.name !== 'cash');
  const cards = z.cards_to_check;
  const lateCards = lateCardSection(z, context);
  const owed = z.terminal_refunds_owed as { count: number; amount_display: string };
  const counts = (tender: (typeof z.tenders)[number]) => <>
    <Row label="Counted" value={tender.counted_display} testID={`last-closure-counted-${tender.name}`} />
    <Row label="Variance" testID={`last-closure-variance-${tender.name}`}
      value={tender.has_variance ? `${tender.variance_label} ${tender.variance_absolute_display}` : tender.variance_label} />
  </>;
  const approver = z.approved_by ? String(z.breakdowns.labels.approved_by_name || z.approved_by) : null;
  const unsynced = z.unsynced_count;
  const movements = z.breakdowns.movements;
  const note = (z.breakdowns as Record<string, unknown>).variance_note;
  const print = async () => {
    setBusy(true);
    setError('');
    try {
      await printClosure(closure, currency, store, register.blind);
    } catch (e) {
      setError(e instanceof Error ? e.message : PRINT_FAILED);
    } finally {
      setBusy(false);
    }
  };
  return <Dialog open onOpenChange={onOpenChange}>
    <DialogContent testID="last-closure" className="flex-col overflow-hidden" style={{ maxHeight: Math.max(280, height - 64) }}>
      <DialogTitle>{`Last closure · Closure #${fiscal.receipt_number}`}</DialogTitle>
      <ScrollView className="flex-1" contentContainerClassName="gap-1">
        {notice}
        {waiting ? <Text testID="last-closure-waiting" accessibilityRole="alert" className="text-warning">{waiting}</Text> : null}
        <Row label="Opened" value={z.opened_at.datetime} testID="last-closure-opened" />
        <Row label="Closed" value={z.closed_at.datetime} testID="last-closure-closed" />
        <Row label="Sales" value={z.period_sales_total_display} testID="last-closure-sales" />
        {z.refund_tax_unassigned ? <Row label={z.refund_tax_unassigned.name} value={z.refund_tax_unassigned.amount_display}
          testID="last-closure-refund-tax-unassigned" /> : null}
        <Row label="Opening float" value={z.breakdowns.opening_float.counted_display} testID="last-closure-float" />
        {z.tenders.filter((tender) => tender.name === 'cash').map((tender) => <View key={tender.name} testID={`last-closure-tender-${tender.name}`} className="border-t border-border pt-2">
          <Text className="font-semibold">{String(tender.label)}</Text>
          <Row label="Cash sales" value={cash?.sales_display ?? context.formatMoney(minorToDecimal(0, context.exponent))} testID="last-closure-cash-sales" />
          {cash && (cash.refunds_minor ?? 0) > 0 ? <Row label="Cash refunds" value={context.formatMoney(`-${cash.refunds}`)} testID="last-closure-cash-refunds" /> : null}
          <Row label="Expected" value={tender.expected_display} testID={`last-closure-expected-${tender.name}`} />
          {counts(tender)}
        </View>)}
        {others.length ? <View testID="last-closure-other-tenders" className="border-t border-border pt-2">
          <Text className="font-semibold">Other tenders</Text>
          {others.map((tender) => <View key={tender.name}>
            <Row label={TILL_PAYMENT_METHODS.find((method) => method.id === tender.name)?.title ?? String(tender.label)}
              value={tender.expected_display} testID={`last-closure-other-${tender.name}`} />
            {tender.counted !== '' ? counts(tender) : null}
          </View>)}
        </View> : null}
        {z.has_cards_to_check && cards ? <Row label={`${cards.name} · ${cards.count}`} value={cards.amount_display}
          testID="last-closure-cards-to-check" /> : null}
        {carriedCardRows(z).map(({ label, value }, index) => <Row key={index} wrapLabel label={label} value={value}
          testID={`last-closure-card-carried-${index}`} />)}
        {z.has_terminal_refunds_owed ? <Row label={`Refunds owed · ${owed.count}`} value={owed.amount_display} testID="last-closure-refunds-owed" /> : null}
        {movements.length ? <View testID="last-closure-movements" className="border-t border-border pt-2">
          <Text className="font-semibold">Paid in / out</Text>
          {movements.map((movement) => <Row key={movement.id} label={movement.type_label}
            value={`${movement.amount_display}${movement.reason ? ` · ${movement.reason}` : ''}${movement.voided ? ' · undone' : ''}`} />)}
        </View> : null}
        {z.has_late_refunds && z.late_refunds ? <View testID="last-closure-late-refunds" className="border-t border-border pt-2">
          <Text className="font-semibold">Late refunds</Text>
          {z.late_refunds.map((entry, index) => {
            const { cash_display, tax, cash_rounding } = entry as Record<string, unknown>;
            return <View key={index}>
              <Row label={entry.name} value={entry.amount_display} />
              {typeof cash_display === 'string' ? <Row label="Cash" value={cash_display} /> : null}
              {tax !== undefined ? <Row label="Tax" value={entry.tax_display} /> : null}
              {cash_rounding !== undefined && Number(cash_rounding) !== 0 ? <Row label="Rounding" value={entry.cash_rounding_display} /> : null}
            </View>;
          })}
          <Text testID="last-closure-late-refund-note">{z.late_refund_note}</Text>
        </View> : null}
        {lateCards ? <View testID="last-closure-late-cards" className="border-t border-border pt-2">
          <Text className="font-semibold">{lateCards.title}</Text>
          {/* A blind register shows no figures here, as on TallyUI's own closure sheet. */}
          {register.blind ? null : <>
            {[...lateCards.lines, ...lateCards.totals, ...lateCards.unknown].map((card, index) => <View key={index}>
              <Row wrapLabel label={card.label} value={card.value} />
              {card.note ? <Text>{card.note}</Text> : null}
            </View>)}
          </>}
          <Text testID="last-closure-late-card-note">{lateCards.note}</Text>
        </View> : null}
        {typeof note === 'string' && note.trim() ? <Text testID="last-closure-count-note">{`Note · ${note}`}</Text> : null}
        {z.tax_rounding_note ? <Text testID="last-closure-tax-rounding-note">{z.tax_rounding_note}</Text> : null}
        {z.tax_store_paid_note ? <Text testID="last-closure-tax-store-paid-note">{z.tax_store_paid_note}</Text> : null}
        {z.refund_tax_note ? <Text testID="last-closure-refund-tax-note">{z.refund_tax_note}</Text> : null}
        {unsynced > 0 ? <Text testID="last-closure-unsynced" accessibilityRole="alert" className="text-warning">
          {`${unsynced} ${unsynced === 1 ? 'sale' : 'sales'} not sent yet · ${z.unsynced_total_display}`}</Text> : null}
        {showSession ? <View testID="last-closure-session" className="border-t border-border pt-2">
          <Text className="font-semibold">Session</Text>
          {cashiers.length > 0 ? <Row label="Cashiers" value={cashiers.map((c) => c.name).join(', ')} testID="last-closure-session-cashiers" /> : null}
          {transactionCount !== undefined ? <Row label="Sales" value={String(transactionCount)} testID="last-closure-session-sales" /> : null}
          {itemsSold !== undefined ? <Row label="Items sold" value={String(itemsSold)} testID="last-closure-session-items-sold" /> : null}
          {discountMinor !== undefined ? <Row label="Discounts" testID="last-closure-session-discounts"
            value={`${discountCount} · ${context.formatMoney(minorToDecimal(discountMinor, context.exponent))}`} /> : null}
          {averageSaleMinor !== undefined ? <Row label="Average sale" testID="last-closure-session-average-sale"
            value={context.formatMoney(minorToDecimal(averageSaleMinor, context.exponent))} /> : null}
          {noSaleCount > 0 ? <Row label="No sale" value={String(noSaleCount)} testID="last-closure-session-no-sale" /> : null}
        </View> : null}
        {approver ? <Text testID="last-closure-approved-by" className="min-h-11">{`Approved by ${approver}`}</Text> : null}
      </ScrollView>
      {canPrintHtml() && error ? <Text testID="last-closure-print-error" accessibilityRole="alert" className="text-destructive">{error}</Text> : null}
      <View className="flex-row gap-2">
        {canPrintHtml() ? <Button testID="last-closure-print" variant="outline" className="min-h-11 flex-1" disabled={busy} onPress={print}>
          <Text>{busy ? 'Printing…' : 'Print closure'}</Text>
        </Button> : null}
        <Button testID="last-closure-done" className="min-h-11 flex-1" onPress={() => onOpenChange(false)}><Text>Done</Text></Button>
      </View>
    </DialogContent>
  </Dialog>;
}
