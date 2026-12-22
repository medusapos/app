// Custom fields ported from @tallyui/components/src/sale/order-note-sheet.tsx:87–111.
import { useEffect, useState } from 'react';
import { Platform, Pressable, ScrollView, View } from 'react-native';
import { Path } from 'react-native-svg';
import {
  Button, createSvgIcon, Dialog, DialogContent, DialogTitle, IconButton, Label, Receipt, Tabs, TabsContent, TabsList,
  TabsTrigger, Text, Textarea, XIcon,
  PlusIcon, PrinterIcon,
  Input, type OrderNoteSheetProps,
} from '@tallyui/components';
import { formatMoney, ORDER_META_KEY_MAX, ORDER_META_MAX, ORDER_NOTE_MAX } from '@tallyui/core';
import type { SentOrder } from '@tallyui/pos';
import { formatReceiptDate } from '../lib/format-date';
import { nativePrintHtml } from '../lib/native-print';
import { receiptTaxLabel } from '../lib/order-detail';
import { printSalePage, standardReceiptPage } from '../lib/receipt-templates';
import { useFrameRail } from '../lib/frame-rail';
import { sheetEdge, sheetEdgeClass } from '../lib/sheet-edge';
import { injectReceiptPrintStyle } from './order-detail-sheet';
import { PaidFooter, paidPrintedLabel } from './paid-footer';
import { paidReceiptData } from './receipt-pickers';
import { RecordJsonView } from './record-json-view';

// A sticky note outline, as v2's cart note row shows.
export const NoteIcon = createSvgIcon('NoteIcon', () => <><Path d="M13 20l7-7" />
  <Path d="M13 20v-6a1 1 0 0 1 1-1h6V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h7" /></>);

/** v2's cart note row (testID cart-note-row): the note's icon and text on one line; pressing it opens the note sheet. */
export function CartNoteRow({ note, onPress }: { note: string; onPress: () => void }) {
  return <Pressable testID="cart-note-row" accessibilityRole="button" accessibilityLabel={`Order note: ${note}`} onPress={onPress}
    className="min-h-11 flex-row items-center gap-2">
    <View className="text-muted-foreground"><NoteIcon size={16} /></View>
    <Text testID="cart-note-text" numberOfLines={1} className="min-w-0 flex-1 text-sm text-foreground">{note}</Text>
  </Pressable>;
}

/**
 * v2's Order details side sheet (DEMO-PARITY row 04c.3). Form holds the order note: each change goes to the sale as typed,
 * so emptying the field removes the note. JSON shows the open sale read-only. Print (web, or a till with the OS print dialog) swaps in the sale's draft
 * receipt, Close and ✕ close, and Void (lines and no payments) closes the sheet and asks first, as the ⋮ menu's Void does.
 * As in v2 it opens over the products, away from the cart. Form also holds Custom fields on stores that accept order.create 12.
 * Sync order, Currency and Tax exempt are not offered here.
 */
export function CartNoteSheet({ open, onOpenChange, value, onChangeText, cartSide, phone, order, store, cashier, registerId, registerName, onVoid, customFields }: {
  open: boolean; onOpenChange: (open: boolean) => void; value: string; onChangeText: (text: string) => void;
  cartSide: 'left' | 'right'; phone: boolean; order: SentOrder; store: { name: string; address?: string };
  cashier: string; registerId: string; onVoid?: () => void;
  registerName?: string;
  customFields?: OrderNoteSheetProps['customFields'];
}) {
  const edge = sheetEdge(cartSide, phone);
  const rail = useFrameRail();
  const [tab, setTab] = useState('form');
  const [receipt, setReceipt] = useState(false);
  const [draft, setDraft] = useState<{ key: string; value: string } | null>(null);
  const [draftError, setDraftError] = useState<string | null>(null);
  function add() {
    if (!draft || !customFields) return;
    const key = draft.key.trim();
    if (customFields.entries.some((entry) => !entry.key.startsWith('_') && entry.key === key)) {
      setDraftError(`This sale already has a custom field named "${key}".`);
      return;
    }
    if (customFields.onSet(draft.key, draft.value)) setDraft(null);
  }
  // Each opening starts on Form, not the receipt or JSON.
  useEffect(() => { if (!open) { setTab('form'); setReceipt(false); setDraft(null); setDraftError(null); } }, [open]);
  useEffect(() => { if (receipt) injectReceiptPrintStyle(); }, [receipt]);
  // The same rule as Receipt's own Print receipt button, or a native till's OS print dialog (at2b).
  const canPrint = (Platform.OS === 'web' && typeof window !== 'undefined' && typeof window.print === 'function') || nativePrintHtml !== undefined;
  const formLayout = { layout: phone ? 'stacked' : 'columns' };
  const formRowClass = phone ? 'flex-col gap-2' : 'flex-row items-start gap-2';
  const printButton = canPrint && !receipt ? <Button variant="outline" testID="cart-note-print" className={phone ? 'w-full flex-row gap-2' : 'flex-row gap-2'} onPress={() => setReceipt(true)}>
    <View className="text-foreground"><PrinterIcon size={16} /></View><Text>Print</Text>
  </Button> : null;
  const voidButton = onVoid && !receipt ? <Button variant="outline" testID="cart-note-void" className={phone ? 'w-full border-destructive' : 'border-destructive'}
    onPress={() => { onOpenChange(false); onVoid(); }}><Text className="text-destructive">Void</Text></Button> : null;
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent side="right" testID="cart-note-sheet" dataSet={{ side: edge }} className={"flex-col gap-4 " + sheetEdgeClass(edge, rail)}>
      <View className="flex-row items-center justify-between">
        <View className="min-w-0 flex-1">
          <DialogTitle>{receipt ? 'Receipt' : 'Order details'}</DialogTitle>
          {receipt && order.balanceDueMinor > 0 ? <Text testID="cart-receipt-not-paid" className="text-warning-text">
            Not paid · {formatMoney({ amount: order.balanceDueMinor, currency: order.currency })} due
          </Text> : null}
        </View>
        <IconButton testID="cart-note-x" accessibilityLabel="Close" className="h-11 w-11" onPress={() => onOpenChange(false)}>
          <View className="text-foreground"><XIcon size={24} /></View>
        </IconButton>
      </View>
      {receipt ? <ScrollView testID="cart-note-receipt-view" dataSet={{ print: 'receipt' }} className="flex-1">
        {/* A native till prints the Standard page through the OS print dialog; the web keeps TallyUI's own Print receipt. */}
        {nativePrintHtml ? <Receipt order={order} store={store} cashier={cashier} registerId={registerId} taxLabel={receiptTaxLabel}
          registerName={registerName}
          formatDate={formatReceiptDate} actions={<PaidFooter doneLabel="Back" newSale={() => setReceipt(false)}
            printedLabel={paidPrintedLabel(undefined, Platform.OS)}
            print={() => printSalePage(standardReceiptPage(paidReceiptData({ order, store, cashier, registerId, registerName })))} />} />
        : <Receipt order={order} store={store} cashier={cashier} registerId={registerId} taxLabel={receiptTaxLabel}
          registerName={registerName}
          formatDate={formatReceiptDate} doneLabel="Back" newSale={() => setReceipt(false)} />}
      </ScrollView> : <Tabs value={tab} onValueChange={setTab}>
        <View className="flex-1 gap-2">
          {/* TallyUI's TabsList has inline-flex but no flex-row, so a View stacks its triggers in a column. */}
          <TabsList className="w-full flex-row">
            <TabsTrigger value="form" testID="cart-order-tab-form" className="flex-1"><Text>Form</Text></TabsTrigger>
            <TabsTrigger value="json" testID="cart-order-tab-json" className="flex-1"><Text>JSON</Text></TabsTrigger>
          </TabsList>
          <TabsContent value="form" className="flex-1">
            <ScrollView className="flex-1" contentContainerClassName="gap-2" keyboardShouldPersistTaps="handled">
              <View testID="order-form-note-row" dataSet={formLayout} className={formRowClass}>
                <Label nativeID="cart-note-label" className={phone ? undefined : 'w-32'}>Note</Label>
                <Textarea testID="cart-note-field" className={phone ? undefined : 'w-auto flex-1'} multiline autoFocus value={value} onChangeText={onChangeText}
                  placeholder="Order note" accessibilityLabel="Order note" />
              </View>
              {customFields ? <View testID="order-form-custom-fields-row" dataSet={formLayout} className={formRowClass}>
                <Label nativeID="order-custom-fields-label" className={phone ? undefined : 'w-32'}>Custom fields</Label>
                <View testID="order-custom-fields" className={phone ? 'gap-2' : 'flex-1 gap-2'}>
                {customFields.entries.map((entry, index) => {
                  if (entry.key.startsWith('_')) return null;
                  const keyAndValue = <>
                    <Text className="flex-1" testID={`order-custom-field-key-${index}`}>{entry.key}</Text>
                    <Input className="flex-1" disabled={customFields.readOnly}><Input.Field testID={`order-custom-field-value-${index}`} accessibilityLabel={entry.key} aria-disabled={customFields.readOnly}
                      value={entry.value} maxLength={ORDER_NOTE_MAX} onChangeText={(text) => customFields.onSet(entry.key, text)} /></Input>
                  </>;
                  return <View key={entry.key} testID={`order-custom-field-row-${index}`} dataSet={formLayout}
                    className={phone ? 'flex-col items-start gap-2' : 'flex-row items-center gap-2'}>
                    {phone ? <View className="w-full flex-row items-center gap-2">{keyAndValue}</View> : keyAndValue}
                    {customFields.readOnly ? null : <Button variant="ghost" testID={`order-custom-field-remove-${index}`} accessibilityLabel={`Remove ${entry.key}`}
                      onPress={() => customFields.onSet(entry.key, null)}><Text>Remove</Text></Button>}
                  </View>;
                })}
                {customFields.readOnly ? <Text testID="order-custom-fields-read-only" className="text-sm text-muted-foreground">Custom fields can't change once payment has started.</Text>
                : draft !== null ? <View className="gap-2" testID="order-custom-field-new">
                  <Input><Input.Field testID="order-custom-field-new-key" accessibilityLabel="New field key" placeholder="Key" maxLength={ORDER_META_KEY_MAX}
                    value={draft.key} onChangeText={(key) => { setDraft({ ...draft, key }); setDraftError(null); }} /></Input>
                  <Input><Input.Field testID="order-custom-field-new-value" accessibilityLabel="New field value" placeholder="Value" maxLength={ORDER_NOTE_MAX}
                    value={draft.value} onChangeText={(value) => setDraft({ ...draft, value })} /></Input>
                  {draftError !== null ? <Text accessibilityRole="alert" testID="order-custom-field-new-error" className="text-sm text-destructive">{draftError}</Text> : null}
                  <View className="flex-row gap-2">
                    <Button variant="outline" testID="order-custom-field-new-cancel" onPress={() => { setDraft(null); setDraftError(null); customFields.onDismissError?.(); }}><Text>Cancel</Text></Button>
                    <Button testID="order-custom-field-new-save" disabled={draft.key.trim() === ''} onPress={add}><Text>Add</Text></Button>
                  </View>
                </View> : customFields.entries.length < ORDER_META_MAX ?
                  <Button variant="outline" testID="order-custom-field-add" accessibilityLabel="Add custom field" size={phone ? 'default' : 'sm'}
                    className={phone ? 'w-full' : 'self-start'} onPress={() => setDraft({ key: '', value: '' })}>
                    {phone ? null : <View className="text-foreground"><PlusIcon size={16} /></View>}<Text>{phone ? 'Add custom field' : 'Custom field'}</Text>
                  </Button> : null}
                {customFields.error ? <Text accessibilityRole="alert" testID="order-custom-fields-error" className="text-sm text-destructive">{customFields.error}</Text> : null}
                </View>
              </View> : null}
            </ScrollView>
          </TabsContent>
          <TabsContent value="json" className="flex-1">
            <ScrollView className="flex-1 p-2">
              <RecordJsonView record={order} testID="cart-order-json" />
            </ScrollView>
          </TabsContent>
        </View>
      </Tabs>}
      <View testID="cart-note-footer" dataSet={{ layout: phone ? 'stacked' : 'row' }} className={phone ? 'flex-col gap-2' : 'flex-row gap-2 border-t border-border pt-4'}>
        {phone ? printButton : voidButton}
        <Button variant="outline" testID="cart-note-close" className={phone ? 'w-full' : 'ml-auto'} onPress={() => onOpenChange(false)}><Text>Close</Text></Button>
        {phone ? voidButton : printButton}
      </View>
    </DialogContent>
  </Dialog>;
}
