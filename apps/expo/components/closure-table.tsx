import { Fragment, type ReactElement } from 'react';
import { Pressable, useWindowDimensions } from 'react-native';
import { AppText as Text } from './app-text';
import { Badge, badgeTextVariants, Table, TableBody, TableRow, TableCell, TableHead, TableHeader, Text as TableText } from '@tallyui/components';
import { formatClosureDate, minorToDecimal, type ClosureContext } from '@tallyui/pos';
import { closureDayLabel, closureDays, closureDayTotal, varianceLabel, type ClosureDay, type ClosureTableRow } from '../lib/reports';

// ADR 0009: below this width the counted total and the result stack in one cell so the title keeps the row.
const PHONE_BREAKPOINT = 600;

const varianceClass = (varianceMinor: number | null) =>
  varianceMinor === null || varianceMinor === 0 ? 'text-muted-foreground' : varianceMinor < 0 ? 'text-destructive' : 'text-success';
// The result badges as TU's ClosureList draws them (6.19.0): a pale tint with a tone word, never a solid fill.
const RESULT = {
  exact: ['Exact', 'bg-muted', 'text-muted-foreground'],
  short: ['Short', 'bg-destructive/15', 'text-destructive-text'],
  over: ['Over', 'bg-success/15', 'text-success'],
} as const;
const resultBadge = (testID: string, varianceMinor: number) => {
  const [word, tint, tone] = RESULT[varianceMinor === 0 ? 'exact' : varianceMinor < 0 ? 'short' : 'over'];
  return <Badge testID={testID} className={tint}><TableText className={`${badgeTextVariants()} ${tone}`}>{word}</TableText></Badge>;
};

export function ClosureTable({ rows, ctx, testID, rowTestID, today, onOpen, openable, todayLead, onRecount, recountable }: {
  rows: ClosureTableRow[]; ctx: ClosureContext; testID: string; rowTestID: (id: string) => string; today: string;
  onOpen?: (id: string) => void; openable?: (id: string) => boolean;
  onRecount?: (id: string) => void; recountable?: (id: string) => boolean;
  /** A row shown first under the Today header (Closures' open session); the table draws that header when today has no rows. */
  todayLead?: ReactElement;
}) {
  const phone = useWindowDimensions().width < PHONE_BREAKPOINT;
  if (rows.length === 0 && !todayLead) return null;
  const recountColumn = !phone && onRecount && rows.some((row) => recountable?.(row.id));
  const openFor = (id: string) => onOpen && (openable ? openable(id) : true) ? onOpen : undefined;
  const pressable = (row: ClosureTableRow, line: ReactElement, className?: string) => {
    const open = openFor(row.id);
    return open ? <Pressable key={row.id} testID={`${rowTestID(row.id)}-open`} accessibilityRole="button"
      accessibilityLabel={`Open closure #${row.number}`} className={`${className ?? ''} active:bg-accent web:hover:bg-accent`} onPress={() => open(row.id)}>{line}</Pressable> : line;
  };
  const dayHeader = (group: ClosureDay) => {
    const total = closureDayTotal(group, ctx);
    const counted = closureDayTotal({ countedMinor: group.countedMinor, varianceMinor: null }, ctx);
    return <TableRow key={`day-${group.day}`} testID={`${testID}-day-${group.day}`} className="bg-muted">
      <TableCell><Text testID={`${testID}-day-${group.day}-label`} className="font-semibold text-foreground">
        {closureDayLabel(group.day, today, ctx.locale)}
      </Text></TableCell>
      {total ? <TableCell className="items-end">
        <Text testID={`${testID}-day-${group.day}-total`} className="text-right tabular-nums">
          <Text className="text-muted-foreground">{counted}</Text>
          {total.length > counted.length ? <Text className={varianceClass(group.varianceMinor)}>{total.slice(counted.length)}</Text> : null}
        </Text>
      </TableCell> : null}
    </TableRow>;
  };
  const closureRow = (row: ClosureTableRow) => {
    const id = rowTestID(row.id);
    const status = row.unsynced ? 'Unsynced' : (row.correctionsCount ?? 0) >= 1 ? 'Corrected' : null;
    const counted = <Text testID={`${id}-counted`} className="text-right tabular-nums text-foreground">
      {row.countedMinor === null ? '—' : ctx.formatMoney(minorToDecimal(row.countedMinor, ctx.exponent))}
    </Text>;
    const variance = <Text testID={`${id}-variance`} className={`text-right tabular-nums ${varianceClass(row.varianceMinor)}`}>
      {row.varianceMinor === null ? '—' : phone ? varianceLabel(row.varianceMinor, ctx)
        : (row.varianceMinor < 0 ? '−' : row.varianceMinor > 0 ? '+' : '') + ctx.formatMoney(minorToDecimal(Math.abs(row.varianceMinor), ctx.exponent))}
    </Text>;
    const result = row.varianceMinor === null ? null : resultBadge(`${id}-result`, row.varianceMinor);
    const cells = <>
      <TableCell className="min-w-0 gap-0.5">
        <Text testID={`${id}-title`} numberOfLines={1} className="text-foreground">{`Closure ${row.number} · ${row.registerName}`}</Text>
        <Text testID={`${id}-detail`} className="text-sm text-muted-foreground">
          {`${formatClosureDate(row.openedAt, ctx).time} → ${formatClosureDate(row.closedAt, ctx).time} · `}
          <Text testID={`${id}-cashier`}>{row.cashierName}</Text>
        </Text>
        {status ? <Badge testID={`${id}-${status.toLowerCase()}`} className="self-start bg-warning/15">
          <TableText className={`${badgeTextVariants()} text-warning-text`}>{status}</TableText></Badge> : null}
      </TableCell>
      {phone ? <TableCell className="flex-none items-end gap-0.5">{counted}{variance}{result}</TableCell> : <>
        <TableCell className="w-24 flex-none items-end"><Text testID={`${id}-expected`} className="text-right tabular-nums text-muted-foreground">
          {row.expectedMinor === null ? '—' : ctx.formatMoney(minorToDecimal(row.expectedMinor, ctx.exponent))}
        </Text></TableCell>
        <TableCell className="w-32 flex-none items-end">{counted}</TableCell>
        <TableCell className="w-28 flex-none items-end">{variance}</TableCell>
        <TableCell className="w-24 flex-none items-end">{result}</TableCell>
      </>}
      {onOpen ? <TableCell className="w-10 flex-none items-end">
        {openFor(row.id) ? <Text className="text-muted-foreground">›</Text> : null}
      </TableCell> : null}
    </>;
    const recount = onRecount && recountable?.(row.id) ? onRecount : undefined;
    if (recountColumn || recount) return <TableRow key={row.id} testID={id} className="items-center">
      {pressable(row, cells, 'min-w-0 flex-1 flex-row items-center')}
      <TableCell className={phone ? 'flex-none' : 'w-28 flex-none'}>
        {recount ? <Pressable testID={`${id}-recount`} accessibilityRole="button" accessibilityLabel={`Recount closure #${row.number}`}
          className="min-h-11 justify-center" onPress={() => recount(row.id)}><Text className="text-foreground">Recount…</Text></Pressable> : null}
      </TableCell>
    </TableRow>;
    return pressable(row, <TableRow key={row.id} testID={id} className="items-center">{cells}</TableRow>);
  };
  const days = closureDays(rows);
  // Without a closure today the lead still sits under its own Today header (no total), ahead of the earlier days.
  const groups = todayLead && !days.some((group) => group.day === today)
    ? [{ day: today, rows: [], countedMinor: null, varianceMinor: null }, ...days] : days;
  return <Table testID={testID}>
    {!phone && <TableHeader testID={`${testID}-header`}><TableRow>
      <TableHead><TableText>Closure</TableText></TableHead>
      <TableHead className="w-24 flex-none items-end"><TableText>Expected</TableText></TableHead>
      <TableHead className="w-32 flex-none items-end"><TableText>Counted</TableText></TableHead>
      <TableHead className="w-28 flex-none items-end"><TableText>Difference</TableText></TableHead>
      <TableHead className="w-24 flex-none items-end"><TableText>Result</TableText></TableHead>
      {onOpen && <TableHead className="w-10 flex-none" />}
      {recountColumn && <TableHead className="w-28 flex-none" />}
    </TableRow></TableHeader>}
    <TableBody>{groups.flatMap((group) => [dayHeader(group), ...(todayLead && group.day === today ? [<Fragment key="today-lead">{todayLead}</Fragment>] : []),
      ...group.rows.map(closureRow)])}</TableBody>
  </Table>;
}
