import { Fragment, useState, type JSX, type ReactNode } from 'react';
import { Pressable, useWindowDimensions, View } from 'react-native';
import { AppText as Text } from './app-text';
import { ChevronRightIcon, IconButton } from '@tallyui/components';
import { formatClosureDate, minorToDecimal, type ClosureContext } from '@tallyui/pos';
import type { RegisterContextValue } from '../lib/register-context';
import { registerStripClosedFigures, registerStripEquation } from '../lib/register-strip';
import { closedByName, closureDayLabel, closureVarianceMinor, varianceLabel } from '../lib/reports';
import type { LastClosureFigures } from '../lib/use-last-closure-figures';
import { RegisterPanelSheet } from './register';


export function RegisterStrip({ register, lastFigures, registerName, cashierName, ctx, action, panel, onOpenCount, onOpenClosures, onOpenLastClosure }: {
  register: RegisterContextValue['register']; ctx: ClosureContext; action?: ReactNode;
  /** The store's figures for `register.lastClosure`, corrections included; without them the strip shows the till's own. */
  lastFigures?: LastClosureFigures | null;
  // WCPOS v2's reports/till-strip.tsx names the bound register and the session opener.
  registerName?: string | null;
  cashierName?: (id: string) => string | undefined;
  /** The strip's Register block opens the till's register panel, while there is a session or a last closure. */
  panel?: { currency: string; store: { name: string; address?: string } };
  /** Goes to the count at the till: the Register block's press while counting, and after the panel's Close register. */
  onOpenCount?: () => void;
  /** v2's chevron at the strip's right edge opens Closures (reports/index.mdx#closures). */
  onOpenClosures?: () => void;
  onOpenLastClosure?: () => void;
}): JSX.Element {
  const [panelOpen, setPanelOpen] = useState(false);
  const phone = useWindowDimensions().width < 600; // ADR 0009 phone breakpoint
  const { session, terms, lastClosure, blind } = register;
  const open = session?.status === 'open';
  const active = open || session?.status === 'counting';
  const equation = active && terms && blind !== true ? registerStripEquation(terms, register.movements) : null;
  const closed = registerStripClosedFigures({ active, blind, lastClosure: lastFigures ?? lastClosure });
  const voids = terms?.voids ?? 0;
  const note = equation && terms ? [
    terms.noSales > 0 ? `${terms.noSales} ${terms.noSales === 1 ? 'no-sale' : 'no-sales'}` : '',
    voids > 0 ? `${voids} ${voids === 1 ? 'void' : 'voids'}` : '',
  ].filter(Boolean).join(' · ') : '';
  const closedAt = lastClosure ? formatClosureDate(lastClosure.closed_at, ctx) : null;
  const today = formatClosureDate(new Date().toISOString(), ctx).date_ymd;
  const openedAt = active && session ? formatClosureDate(session.opened_at_gmt, ctx) : null;
  const closedBy = lastClosure ? closedByName(lastClosure, (id) => cashierName?.(id)) : null;
  const statusDetail = openedAt && session
    ? `since ${openedAt.date_ymd < today ? `${openedAt.weekday_short} ` : ''}${openedAt.time}${session.opened_by ? ` · ${cashierName?.(session.opened_by) ?? session.opened_by}` : ''}`
    : closedAt ? `Closed ${closedAt.time} · ${closedBy ?? 'Cashier'}` : null;
  const variance = lastFigures?.varianceMinor ?? (lastClosure ? closureVarianceMinor(lastClosure) : 0);
  const openCount = session?.status === 'counting' ? onOpenCount : undefined;
  const showPanel = !!panel && !!(session || lastClosure) && session?.status !== 'conflict';
  const status = <View className="min-w-0 flex-row flex-wrap items-center gap-2">
    <Text testID="register-strip-name" className="font-semibold text-foreground">{registerName || 'Register'}</Text>
    <View className={`h-2 w-2 rounded-full ${open ? 'bg-success' : 'bg-muted-foreground'}`} />
    <Text testID="register-strip-status" className="text-foreground">{open ? 'Open' : active ? 'Counting' : 'Closed'}</Text>
    {statusDetail ? <Text testID="register-strip-since" className="text-muted-foreground">{statusDetail}</Text> : null}
  </View>;
  const last = lastClosure && closedAt ? <Text testID="register-strip-last-closure" className="text-sm text-muted-foreground">
    {`Last closure #${lastClosure.number} · ${closureDayLabel(closedAt.date_ymd, today, ctx.locale)} ${closedAt.time} · `}
    <Text className={variance === 0 ? 'text-muted-foreground' : variance < 0 ? 'text-destructive' : 'text-success'}>
      {varianceLabel(variance, ctx)}
    </Text>
  </Text> : null;
  const chevron = onOpenClosures ? <IconButton testID="register-strip-open-closures" accessibilityRole="button"
    accessibilityLabel="Open closures" variant="ghost" onPress={onOpenClosures}>
    <View className="text-muted-foreground"><ChevronRightIcon size={20} /></View>
  </IconButton> : null;
  const money = (minor: number) => ctx.formatMoney(minorToDecimal(minor, ctx.exponent));
  // A pay-in's or pay-out's label carries what the cashier typed: one line, cut at the end, beside a whole amount.
  const typed = (key: string) => key.startsWith('paid-');
  const figure = (key: string, op: string | null, label: string, value: string, tone = 'text-foreground') => phone
    ? <View key={key} testID={`register-strip-${key}`} className="flex-row items-center gap-2 rounded-md bg-muted px-2.5 py-1">
      <Text className="w-4 text-center font-semibold text-muted-foreground">{op ?? ''}</Text>
      <Text numberOfLines={typed(key) ? 1 : undefined} className="min-w-0 flex-1 text-muted-foreground">{label}</Text>
      <Text className={`shrink-0 text-right font-semibold tabular-nums ${tone}`}>{value}</Text>
    </View> : <Fragment key={key}>
      {op ? <Text className="text-muted-foreground">{op}</Text> : null}
      <View testID={`register-strip-${key}`} className={`rounded-md bg-muted px-3 py-1 ${typed(key) ? 'max-w-[240px]' : ''}`}>
        <Text numberOfLines={typed(key) ? 1 : undefined} className="text-xs text-muted-foreground">{label}</Text>
        <Text className={tone}>{value}</Text>
      </View>
    </Fragment>;

  // v2's three rows: Register and Last closure on the left with the action and › at the top right, the chips below.
  // On a phone the action and › are the card's last row, as v2's till-actions, clear of the cashier's line.
  return <><View testID="register-strip" className="gap-3 rounded-lg border border-border bg-card p-4">
    <View testID="register-strip-header" className="flex-row items-center gap-4">
      {/* A phone has no other way to the last closure's panel and its re-approval card while the register is closed. */}
      <View className="min-w-0 flex-1 gap-1">
        {showPanel ? <Pressable testID="register-strip-open-panel" accessibilityRole="button"
          accessibilityHint={openCount ? 'Opens the count' : 'Opens the register panel'} className={last ? 'min-h-11 -mt-6 pt-6' : undefined}
          onPress={openCount ?? (() => setPanelOpen(true))}>
          {status}
        </Pressable> : status}
        {lastClosure && onOpenLastClosure ? <Pressable accessibilityRole="button" accessibilityLabel={`Open closure #${lastClosure.number}`}
          className="min-h-11 -mb-6 pb-6" onPress={onOpenLastClosure}>{last}</Pressable> : last}
      </View>
      {!phone && (action || onOpenClosures) ? <View className="shrink-0 flex-row items-center gap-2">
        {action}
        {chevron}
      </View> : null}
    </View>
    {/* WCPOS v2's reports/till-strip.tsx keeps each sign in its till-ledger row on phones. */}
    {equation && phone ? <View testID="register-strip-equation" className="gap-1">
      {equation.chips.map((chip) => figure(chip.key, chip.op, chip.label, money(chip.amountMinor)))}
      <View testID="register-strip-expected" className="flex-row items-center gap-2 rounded-md bg-primary px-2.5 py-1">
        <Text className="w-4 text-center font-semibold text-primary-foreground">=</Text>
        <Text className="flex-1 text-primary-foreground">Expected</Text>
        <Text className="text-right font-semibold tabular-nums text-primary-foreground">
          {ctx.formatMoney(minorToDecimal(equation.expectedMinor, ctx.exponent))}
        </Text>
      </View>
    </View> : equation ? <View testID="register-strip-equation" className="flex-row flex-wrap items-center justify-end gap-2">
      {equation.chips.map((chip) => figure(chip.key, chip.op, chip.label, money(chip.amountMinor)))}
      <Text className="text-muted-foreground">=</Text>
      <View testID="register-strip-expected" className="rounded-md bg-primary px-3 py-1">
        <Text className="text-xs text-primary-foreground">Expected</Text>
        <Text className="text-primary-foreground">{ctx.formatMoney(minorToDecimal(equation.expectedMinor, ctx.exponent))}</Text>
      </View>
    </View> : null}
    {closed ? <View testID="register-strip-closed-figures" className={phone ? 'gap-1' : 'flex-row flex-wrap items-center justify-end gap-2'}>
      {figure('closed-expected', null, 'Expected', money(closed.expectedMinor))}
      {figure('closed-counted', '·', 'Counted', money(closed.countedMinor))}
      {figure('closed-result', '=', 'Drawer result', varianceLabel(closed.varianceMinor, ctx),
        closed.varianceMinor === 0 ? undefined : closed.varianceMinor < 0 ? 'text-destructive' : 'text-success')}
    </View> : null}
    {note ? <Text testID="register-strip-note" className="text-right text-sm text-muted-foreground">
      {note}
    </Text> : null}
    {phone && (action || chevron) ? <View className="flex-row items-center gap-2">
      <View className="min-w-0 flex-1 items-start">{action}</View>
      {chevron}
    </View> : null}
  </View>
  {/* Reports has no connection state of its own; the re-approval dialog checks the store is reachable itself. */}
  {showPanel ? <RegisterPanelSheet currency={panel.currency} store={panel.store} online open={panelOpen}
    onOpenChange={setPanelOpen} onCounting={onOpenCount} /> : null}
  </>;
}
