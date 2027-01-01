import { useEffect, useRef, type ReactNode } from 'react';
import { Platform, Pressable, ScrollView, useWindowDimensions, View } from 'react-native';
import { Path } from 'react-native-svg';
import {
  ChevronLeftIcon, createSvgIcon,
  Button, Checkbox, Dialog, DialogContent, DialogTitle, Table, TableBody, TableCell, TableHead, TableHeader, TableRow, Text,
} from '@tallyui/components';
import { FilterMenuChip } from './closure-filters';
import { PanelClose } from './panel-close';
import { REFUNDS_PANEL_FAILED, type ReportPanel } from '../lib/report-panels';

const PHONE_BREAKPOINT = 600;

const FolderIcon = createSvgIcon('FolderIcon', () => <Path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />);

// A Sales card's report opens as a page on a phone and a right-hand sheet on wider windows.
export function ReportSheet({ panel, covers, onClose, onExport, exportError, onPrint, printing, printError, printIcon, onToggleRow, onToggleAll,
  printWaiting, onRetryRefunds, categories, categoryId, onCategoryChange }: {
  panel: ReportPanel | null; covers: string; onClose: () => void; onExport?: () => void; onPrint?: () => void;
  exportError?: string | null;
  printing: boolean; printError: string | null; printIcon?: ReactNode;
  printWaiting?: string | null;
  /** Set while the Refunds sheet's refunds couldn't be read: the sheet says so and offers Try again. */
  onRetryRefunds?: () => void;
  onToggleRow?: (id: string) => void; onToggleAll?: () => void;
  categories?: { id: string; name: string }[]; categoryId?: string | null; onCategoryChange?: (id: string | null) => void;
}) {
  const phone = useWindowDimensions().width < PHONE_BREAKPOINT;
  const pageOpen = phone && panel !== null;
  const back = useRef<View>(null);
  useEffect(() => {
    if (pageOpen && Platform.OS === 'web') (back.current as unknown as HTMLElement)?.focus({ preventScroll: true });
  }, [pageOpen]);
  const labels = panel?.columns.map(({ label }) => label) ?? [];
  const main = ['Total', 'Amount', 'Tax'].map((label) => labels.indexOf(label)).find((i) => i >= 0) ?? labels.length - 1;
  const tickIds = onToggleRow && onToggleAll ? panel?.rowIds : undefined;
  const leftOutCount = panel?.leftOutCount ?? 0;
  const categoryName = categories?.find(({ id }) => id === categoryId)?.name ?? 'All categories';
  const cellClass = (index: number) => panel?.columns[index]?.align === 'right' ? 'items-end' : undefined;
  const textClass = (index: number) => panel?.columns[index]?.align === 'right' ? 'text-right tabular-nums' : undefined;
  const content = panel
    ? <>
      <View className={`flex-row items-start justify-between gap-3 ${phone ? 'p-4' : 'py-4 pl-4 pr-12'}`}>
        <View className="flex-1 gap-1">
          {phone ? <View className="flex-row items-center gap-3">
            <Pressable ref={back} testID="report-sheet-close" role="button" onPress={onClose}
              className="min-h-11 flex-row items-center gap-1">
              <ChevronLeftIcon size={20} /><Text>Sales</Text>
            </Pressable>
            <Text role="heading" testID="report-sheet-title" className="shrink text-lg font-semibold">{panel.title}</Text>
          </View> : <DialogTitle testID="report-sheet-title" className="text-lg font-semibold">{panel.title}</DialogTitle>}
          <Text testID="report-sheet-covers" className="text-sm text-muted-foreground">{covers}</Text>
          {categories && onCategoryChange ? <View className="self-start">
            <FilterMenuChip value={categoryId ?? 'all'} defaultValue="all" icon={FolderIcon} triggerLabel={`Category: ${categoryName}`}
              options={[{ value: 'all', label: 'All categories' }, ...categories.map(({ id, name }) => ({ value: id, label: name }))]}
              onChange={(v) => onCategoryChange(v === 'all' ? null : v)}
              ids={{ trigger: 'report-sheet-category', menu: 'report-sheet-category-menu',
                row: (value) => `report-sheet-category-${value}`, clear: 'report-sheet-category-clear' }} />
          </View> : null}
        </View>
        {!phone && <PanelClose label="Close" />}
      </View>
      <ScrollView className="flex-1" contentContainerClassName="px-4">
        {tickIds && panel.rows.length > 0 && <View testID="report-sheet-tick-all-row" className="flex-row items-center gap-3 border-b border-border">
          <View className="size-12 items-center justify-center">
            <Checkbox testID="report-sheet-tick-all" className="size-11" accessibilityLabel="All orders" checked={leftOutCount === 0}
              indeterminate={leftOutCount > 0 && leftOutCount < tickIds.length} onCheckedChange={onToggleAll} />
          </View>
          <Text className="flex-1 font-semibold">All orders</Text>
          {leftOutCount > 0 && <Text testID="report-sheet-left-out" className="text-muted-foreground">{leftOutCount} left out</Text>}
        </View>}
        {panel.note ? <Text role="alert" testID="report-sheet-refunds-skipped" className="text-sm text-muted-foreground">{panel.note}</Text> : null}
        {panel.rows.length === 0 ? panel.note ? null : <Text testID="report-sheet-empty" className="text-muted-foreground">{panel.empty ?? 'None in this period'}</Text>
          : onRetryRefunds ? <Text role="alert" testID="report-sheet-refunds-unread" className="text-sm text-muted-foreground">{REFUNDS_PANEL_FAILED}</Text> : null}
        {onRetryRefunds ? <Button testID="report-sheet-refunds-retry" variant="outline" className="my-3 min-h-11 self-start" onPress={onRetryRefunds}>
          <Text className="text-foreground">Try again</Text>
        </Button> : null}
        {panel.rows.length === 0 ? null
          : tickIds ? panel.rows.map(([order, time, payment, total], r) => {
            const leftOut = panel.leftOut?.has(tickIds[r]);
            return <View key={tickIds[r]} testID="report-sheet-row"
              className={`min-h-12 flex-row items-center gap-3 border-b border-border py-2${leftOut ? ' opacity-50' : ''}`}>
              <View className="size-12 items-center justify-center">
                <Checkbox testID="report-sheet-tick" className="size-11" accessibilityLabel={`Include ${order}`}
                  checked={!leftOut} onCheckedChange={() => onToggleRow?.(tickIds[r])} />
              </View>
              <View className="min-w-0 flex-1">
                <Text numberOfLines={1} className="font-semibold text-foreground">{order}</Text>
                <Text className="text-sm text-muted-foreground">{time} · {panel.rowCashiers?.[r]}</Text>
              </View>
              <View className="items-end">
                <Text className="tabular-nums text-foreground">{total}</Text>
                <Text className="text-sm text-muted-foreground">{payment}</Text>
              </View>
            </View>;
          })
          : phone ? panel.rows.map((row, r) => {
            const detail = panel.columns.flatMap(({ label, align }, i) => {
              if (i === 0 || i === main) return [];
              return [align === 'right' ? `${label} ${row[i]}` : row[i]];
            }).join(' · ');
            return <View key={r} testID="report-sheet-row" className="min-h-12 flex-row items-center border-b border-border">
              <View className="min-w-0 flex-1 gap-1 py-2">
                <View className="flex-row items-baseline gap-2">
                  <Text numberOfLines={1} ellipsizeMode="tail" className="min-w-0 flex-1 font-semibold text-foreground">{row[0]}</Text>
                  <Text className="sr-only">{labels[main]}</Text>
                  <Text numberOfLines={1} className="shrink-0 tabular-nums text-foreground">{row[main]}</Text>
                </View>
                <Text className="text-sm text-muted-foreground">{detail}</Text>
              </View>
            </View>;
          })
          : <Table>
            <TableHeader><TableRow>
              {panel.columns.map((column, i) => <TableHead key={column.label} className={cellClass(i)}>
                <Text className={textClass(i)}>{column.label}</Text>
              </TableHead>)}
            </TableRow></TableHeader>
            <TableBody>{panel.rows.map((row, r) => <TableRow key={r} testID="report-sheet-row">
              {row.map((cell, i) => <TableCell key={i} className={cellClass(i)}>
                <Text className={`text-foreground ${textClass(i) ?? ''}`}>{cell}</Text>
              </TableCell>)}
            </TableRow>)}</TableBody>
          </Table>}
        {panel.more > 0 && <Text testID="report-sheet-more" className="py-2 text-sm text-muted-foreground">and {panel.more} more</Text>}
      </ScrollView>
      <View className="gap-3 border-t border-border p-4">
        <Text testID="report-sheet-status" className="text-sm text-muted-foreground">
          {tickIds
            ? `${tickIds.length - leftOutCount} of ${tickIds.length} counted${leftOutCount > 0 ? ' · the numbers follow' : ''}`
            : panel.status}
        </Text>
        {printError ? <Text accessibilityRole="alert" testID="report-sheet-print-error">{printError}</Text> : null}
        {exportError ? <Text accessibilityRole="alert" testID="report-sheet-export-error">{exportError}</Text> : null}
        {printWaiting ? <Text testID="report-sheet-print-waiting" className="text-sm text-muted-foreground">{printWaiting}</Text> : null}
        <View className="flex-row flex-wrap gap-2">
          {!phone && <Button variant="outline" testID="report-sheet-close" onPress={onClose}><Text>Close</Text></Button>}
          {onExport ? <Button variant="outline" testID="report-sheet-export" onPress={onExport}>
            <Text>Export CSV</Text>
          </Button> : null}
          {onPrint ? <Button testID="report-sheet-print" disabled={printing || !!printWaiting} onPress={onPrint}>
            {printIcon}<Text>{printing ? 'Printing…' : 'Print report'}</Text>
          </Button> : null}
        </View>
      </View>
    </>
    : null;
  if (phone) return panel ? <View testID="report-sheet" className="flex-1 bg-card">{content}</View> : null;
  return <Dialog open={panel !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
    {panel ? <DialogContent side="right" testID="report-sheet" className="flex-col p-0">{content}</DialogContent> : null}
  </Dialog>;
}
