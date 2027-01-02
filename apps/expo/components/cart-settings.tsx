import { createRef, useRef, useState } from 'react';
import { Platform, Pressable, ScrollView, View } from 'react-native';
import { Circle, Line } from 'react-native-svg';
import { BackspaceIcon, Button, CheckIcon, createSvgIcon, Dialog, DialogContent, DialogTitle, DIGIT_ROWS, IconButton, Input,
  Keypad, Popover, PopoverContent, PopoverTrigger, Select, SelectContent, SelectItem,
  SelectTrigger, SelectValue, Text, ToggleGroup, ToggleGroupItem, XIcon } from '@tallyui/components';
import type { CartColumnId } from '@tallyui/components';
import { CART_COLUMN_SHOWN, QUICK_DISCOUNT_SLOTS, cartColumnOrder, type CartSortItems, type useCartSettings } from '../lib/cart-settings';
import { DEFAULT_PRINTING_SETTINGS, type PrintingSettings } from '../lib/printing-settings';
import { useFrameRail } from '../lib/frame-rail';
import { useOutboxOrders } from '../lib/outbox-context';
import { usePrinterProfilesRead } from '../lib/printers';
import { sheetEdge, sheetEdgeClass } from '../lib/sheet-edge';
import { drawerPrinter } from '../lib/thermal-printing';
import { DRAG_ROW_SHADOW, GripVerticalIcon, useColumnDrag } from './column-drag';
import { LabelledSwitch } from './labelled-switch';
import { RestoreDefaultsButton } from './restore-defaults-button';

// v2's Columns rows are [column, flag, label]. The sheet groups them by column in saved order (cartColumnOrder) and indents Split, Name's SKU, and On Sale under their columns.
const COLUMN_ROWS: [CartColumnId, 'show' | 'split' | 'sku' | 'onSale', string][] = [['quantity', 'show', 'Qty'], ['quantity', 'split', 'Split'],
  ['image', 'show', 'Image'], ['name', 'show', 'Name'], ['name', 'sku', 'SKU'], ['sku', 'show', 'SKU'], ['price', 'show', 'Price'],
  ['price', 'onSale', 'On Sale'], ['regularPrice', 'show', 'Regular Price'], ['subtotal', 'show', 'Subtotal'], ['total', 'show', 'Total'],
  ['total', 'onSale', 'On Sale']];
// v2's Sort items choices, in v2's order and words.
const SORT_ITEMS: [CartSortItems, string][] = [['newest-bottom', 'Newest at bottom'], ['newest-top', 'Newest at top'],
  ['name', 'Name'], ['price', 'Price']];

const SlidersIcon = createSvgIcon('SlidersIcon', () => <>
  <Line x1={3} y1={6} x2={21} y2={6} /><Circle cx={8} cy={6} r={2} />
  <Line x1={3} y1={12} x2={21} y2={12} /><Circle cx={16} cy={12} r={2} />
  <Line x1={3} y1={18} x2={21} y2={18} /><Circle cx={8} cy={18} r={2} />
</>);

// The printer the kick asks (drawerPrinter over this till's printers), so the row never names another one.
function DrawerPrinterRow({ orders, close }: { orders: ReturnType<typeof useOutboxOrders>; close: () => void }) {
  const { profiles, reading } = usePrinterProfilesRead(orders);
  if (!orders || reading) return null;
  const printer = drawerPrinter(profiles);
  return <View className="flex-row items-center gap-2 pl-13">
    {printer
      ? <View testID="cart-settings-drawer-printer" className="flex-1 flex-row gap-2">
        <Text className="text-muted-foreground">Drawer</Text><Text className="flex-1">{printer.name}</Text>
      </View>
      : <Text testID="cart-settings-drawer-none" className="flex-1 text-sm text-warning-text">Nothing opens until a printer opens the drawer</Text>}
    <Button variant="outline" size="sm" testID="cart-settings-drawer-setup" onPress={() => {
      close();
      void import('expo-router').then(({ router }) => router.push({ pathname: '/settings', params: { section: 'printing' } }));
    }}><Text>{printer ? 'Change' : 'Set up'}</Text></Button>
  </View>;
}

export function CartSettingsButton({ settings, save, reset, printing, phone = false }: ReturnType<typeof useCartSettings> & {
  printing: { settings: PrintingSettings; save: (next: PrintingSettings) => void }; phone?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const order = cartColumnOrder(settings.columns);
  const { boxes, drag, gripProps } = useColumnDrag(open, order, (next) => save({ ...settings, columns: { ...settings.columns, order: next } }));
  const edge = sheetEdge(settings.cartSide, phone);
  const rail = useFrameRail();
  const orders = useOutboxOrders();
  const [editing, setEditing] = useState<number | null>(null);
  const [draft, setDraft] = useState('');
  const replaceOnDigit = useRef(false);
  const [error, setError] = useState<string | null>(null);
  // True from leaving a key with a refused value until the next press starts, so the key opened by that same press keeps the message.
  const refusedByPress = useRef(false);
  const value = Number(draft.trim());
  const double = editing !== null && value !== settings.quickDiscounts[editing] && settings.quickDiscounts.includes(value);
  const refused = double || !(value >= 0 && value <= 100 && value % 1 === 0);
  // A press outside and then blur both land here; the second call finds no key open. `stay` (Done, Enter) keeps a refused value open.
  function commit(stay = false): number[] {
    if (editing === null) return settings.quickDiscounts;
    const list = [...settings.quickDiscounts];
    if (value === 0) list.splice(editing, 1);
    else list.splice(editing, 1, value);
    try {
      if (double) throw new Error('That discount is already a key');
      if (value !== (settings.quickDiscounts[editing] ?? 0)) save({ ...settings, quickDiscounts: list.sort((a, b) => a - b) });
      setError(null);
    }
    catch (err) {
      setError((err as Error).message);
      if (stay && refused) return settings.quickDiscounts;
      refusedByPress.current = true;
      if (Platform.OS === 'web') for (const press of ['pointerdown', 'keydown'])
        window.addEventListener(press, () => { refusedByPress.current = false; }, { capture: true, once: true });
      setEditing(null); return settings.quickDiscounts;
    }
    setEditing(null);
    return list;
  }
  function edit(i: number) {
    setDraft(String(commit()[i] ?? '')); setEditing(i);
    if (!refusedByPress.current) setError(null);
    refusedByPress.current = false;
    replaceOnDigit.current = true;
  }
  function pressDigitKey(key: string) {
    if (key === 'done') return void commit(true);
    if (key === 'backspace') setDraft(draft.slice(0, -1));
    else if (replaceOnDigit.current || draft.length < 3) setDraft(replaceOnDigit.current ? key : draft + key);
    replaceOnDigit.current = false;
  }
  function onReset() {
    reset(); setEditing(null); setError(null);
    printing.save({ ...printing.settings, autoPrintReceipt: DEFAULT_PRINTING_SETTINGS.autoPrintReceipt });
  }
  const message = error ? <Text className="text-destructive" accessibilityRole="alert">{error}</Text> : null;
  // On web the open key's popover covers the space under the row, so the message goes inside it.
  const messageInPopover = Platform.OS === 'web' && editing !== null;
  return <>
    <IconButton testID="cart-settings-button" accessibilityLabel="Cart settings" onPress={() => setOpen(true)}><SlidersIcon /></IconButton>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent side="right" testID="cart-settings-sheet" dataSet={{ side: edge }}
        className={`flex-col gap-4 ${sheetEdgeClass(edge, rail)}`.trimEnd()}>
        <View className="flex-row items-center justify-between">
          <DialogTitle>Cart Settings</DialogTitle>
          <IconButton testID="cart-settings-x" accessibilityLabel="Close" className="h-11 w-11" onPress={() => setOpen(false)}>
            <View className="text-foreground"><XIcon size={24} /></View>
          </IconButton>
        </View>
        <ScrollView className="flex-1" contentContainerClassName="gap-4">
        <Text>Panel position</Text>
        <ToggleGroup type="single" variant="outline" attached aria-label="Panel position" value={settings.cartSide}
          onValueChange={(cartSide) => { if (cartSide === 'left' || cartSide === 'right') save({ ...settings, cartSide }); }}>
          {(['left', 'right'] as const).map((side) => <ToggleGroupItem key={side} value={side}
            testID={`cart-settings-side-${side}`} className="min-h-11 flex-1">
            <Text>{side === 'left' ? 'Cart left' : 'Cart right'}</Text>
          </ToggleGroupItem>)}
        </ToggleGroup>
        <Text>Open orders position</Text>
        <ToggleGroup type="single" variant="outline" attached aria-label="Open orders position" value={settings.openOrders}
          onValueChange={(openOrders) => { if (openOrders === 'top' || openOrders === 'bottom') save({ ...settings, openOrders }); }}>
          {(['top', 'bottom'] as const).map((position) => <ToggleGroupItem key={position} value={position}
            testID={`cart-settings-open-orders-${position}`} className="min-h-11 flex-1">
            <Text>{position === 'top' ? 'Top' : 'Bottom'}</Text>
          </ToggleGroupItem>)}
        </ToggleGroup>
        <Text>Sort items</Text>
        <Select value={{ value: settings.sortItems, label: SORT_ITEMS.find(([value]) => value === settings.sortItems)?.[1] ?? '' }}
          onValueChange={(option) => { if (option) save({ ...settings, sortItems: option.value as CartSortItems }); }}>
          <SelectTrigger testID="cart-settings-sort-items" accessibilityLabel="Sort items"><SelectValue placeholder="Sort items" className="text-foreground" /></SelectTrigger>
          <SelectContent>
            {SORT_ITEMS.map(([value, label]) => <SelectItem key={value} testID={`cart-settings-sort-${value}`} value={value} label={label}>
              <Text>{label}</Text>
            </SelectItem>)}
          </SelectContent>
        </Select>
        <Text testID="cart-settings-sort-items-hint" className="text-sm text-muted-foreground">Fees and shipping always stay last</Text>
        <Text>Quick Discounts</Text>
        {/* v2's joined row (cart-8): a tapped key becomes its field in the same cell. */}
        <View testID="cart-settings-discounts" className="flex-row items-stretch rounded-md border border-input overflow-hidden">
          {Array.from({ length: QUICK_DISCOUNT_SLOTS }, (_, i) => settings.quickDiscounts[i]).map((value, i) => {
            // TallyUI measures after the press, when the button has already become a field. Anchor to the persistent cell.
            const trigger = Platform.OS === 'web' ? createRef<View & { open(): void }>() : null;
            const cell = <View key={i} className={`flex-1 min-h-11${i > 0 ? ' border-l border-input' : ''}`}>
              {editing === i
              ? <Input className="flex-1 rounded-none border-0"><Input.Field accessibilityLabel={`Quick discount ${i + 1}`}
                  keyboardType="number-pad" autoFocus selectTextOnFocus value={draft}
                  onChangeText={(text) => { replaceOnDigit.current = false; setDraft(text); }}
                  onKeyPress={Platform.OS === 'web' ? ({ nativeEvent }) => { if (nativeEvent.key === 'Escape') setEditing(null); } : undefined}
                  blurOnSubmit={false} aria-invalid={error !== null && refused}
                  onSubmitEditing={() => commit(true)} onBlur={() => commit()} /></Input>
              : <Pressable testID={`cart-settings-discount-${i + 1}`} accessibilityRole="button"
                  accessibilityLabel={value === undefined ? `Add quick discount ${i + 1}` : `Edit quick discount ${i + 1} (${value}%)`}
                  onPress={() => trigger ? trigger.current?.open() : edit(i)}
                  className="px-3 py-2 items-center justify-center flex-1 bg-card">
                  {(value !== undefined || i === settings.quickDiscounts.length) && <Text className="text-primary">{value === undefined ? '+' : `−${value}%`}</Text>}
                </Pressable>}
            </View>;
            if (!trigger) return cell;
            return <Popover key={i} open={editing === i} onOpenChange={(next) => next ? edit(i) : commit()}>
              <PopoverTrigger asChild role="presentation" ref={trigger}>{cell}</PopoverTrigger>
              {/* No bottom sheet on a phone: it takes the focus, and the field's blur commits the edit. */}
              <PopoverContent className="gap-2" sheet={false} focusable={false} onEscapeKeyDown={(event) => { event.preventDefault(); setEditing(null); setError(null); }}
                onPointerDown={(event) => event.preventDefault()} {...{ onMouseDown: (event: React.MouseEvent) => event.preventDefault() }}>
                {message}
                <Keypad face="cell" testID="cart-settings-discount-keypad" onPress={pressDigitKey}
                  rows={[...DIGIT_ROWS, [{ name: 'backspace', label: 'Backspace', icon: BackspaceIcon },
                    { name: '0', label: '0' }, { name: 'done', label: 'Done', icon: CheckIcon }]]} />
              </PopoverContent>
            </Popover>;
          })}
        </View>
        <Text testID="cart-settings-discounts-help" className="text-muted-foreground">{settings.quickDiscounts.length === 0
          ? 'No quick keys. The price keypad shows the digits only.' : 'As the cashier sees them on the price keypad. Tap a key to change it.'}</Text>
        {messageInPopover ? null : message}
        <View className="flex-row items-center gap-2">
          <LabelledSwitch testID="cart-settings-complete-on-paid" checked={settings.completeOnPaid}
            onCheckedChange={(on) => save({ ...settings, completeOnPaid: on })}>Complete sale when paid</LabelledSwitch>
        </View>
        <View className="flex-row items-center gap-2">
          <LabelledSwitch testID="cart-settings-auto-show-receipt" checked={settings.autoShowReceipt}
            onCheckedChange={(on) => save({ ...settings, autoShowReceipt: on })}>Automatically show receipt after checkout</LabelledSwitch>
        </View>
        <View className="flex-row items-center gap-2">
          <LabelledSwitch testID="cart-settings-auto-print-receipt" checked={printing.settings.autoPrintReceipt}
            onCheckedChange={(on) => printing.save({ ...printing.settings, autoPrintReceipt: on })}>Automatically print receipt after checkout</LabelledSwitch>
        </View>
        {printing.settings.autoPrintReceipt && !settings.autoShowReceipt && <Text testID="cart-settings-auto-print-hint" className="pl-13 text-sm text-muted-foreground">
          Without a receipt printer, the print dialog opens after each sale.
        </Text>}
        <View className="flex-row items-center gap-2">
          <LabelledSwitch testID="cart-settings-open-drawer-on-movement" className="flex-1" checked={settings.openDrawerOnMovement}
            onCheckedChange={(on) => save({ ...settings, openDrawerOnMovement: on })}>Open the cash drawer for Paid in and Paid out</LabelledSwitch>
        </View>
        <Text testID="cart-settings-open-drawer-hint" className="pl-13 text-sm text-muted-foreground">The drawer opens when the cashier confirms.</Text>
        {settings.openDrawerOnMovement && <DrawerPrinterRow orders={orders} close={() => setOpen(false)} />}
        <Text>Columns</Text>
        {order.map((column) => {
          const moving = drag?.id === column;
          const shown = settings.columns[column]?.show ?? CART_COLUMN_SHOWN[column];
          return <View key={column} className={`gap-4${moving ? ' bg-card' : ''}`}
            style={moving ? { transform: [{ translateY: drag.dy }], zIndex: 1, boxShadow: DRAG_ROW_SHADOW } : undefined}
            onLayout={({ nativeEvent }) => { boxes.current[column] = nativeEvent.layout; }}>
            {COLUMN_ROWS.filter(([group, flag]) => group === column && (flag === 'show' || shown)).map(([, flag, label]) => {
              const id = `cart-settings-column-${column}${flag === 'show' ? '' : `-${flag}`}`;
              const value = (settings.columns[column] as Record<string, boolean | undefined> | undefined)?.[flag];
              const checked = flag === 'show' ? shown : value ?? (flag === 'onSale');
              return <View key={id} className={`flex-row items-center gap-2${flag === 'show' ? '' : ' pl-[42px]'}`}>
                {flag === 'show' && <View testID={`cart-settings-drag-${column}`} accessibilityLabel={`Drag to move ${label}`}
                  className={`self-stretch justify-center text-muted-foreground web:touch-none ${moving ? 'web:cursor-grabbing' : 'web:cursor-grab'}`}
                  {...gripProps(column)}>
                  <GripVerticalIcon size={16} />
                </View>}
                <LabelledSwitch testID={id} className="flex-1" checked={checked} onCheckedChange={(on) => save({ ...settings,
                  columns: { ...settings.columns, [column]: { ...settings.columns[column], [flag]: on } } })}>{label}</LabelledSwitch>
              </View>;
            })}
          </View>;
        })}
        </ScrollView>
        <View className="flex-row justify-between gap-2">
          <RestoreDefaultsButton testID="cart-settings-restore" onPress={onReset} />
          <Button variant="outline" testID="cart-settings-close" onPress={() => setOpen(false)}><Text>Close</Text></Button>
        </View>
      </DialogContent>
    </Dialog>
  </>;
}
