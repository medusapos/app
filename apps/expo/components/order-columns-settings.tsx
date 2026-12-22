import { useState } from 'react';
import { ScrollView, View } from 'react-native';
import { Button, Dialog, DialogContent, DialogFooter, DialogTitle, IconButton, Label, Switch, Text, Tooltip, TooltipContent, TooltipTrigger, XIcon } from '@tallyui/components';
import { ORDER_COLUMNS, type useOrderColumns } from '../lib/order-columns';
import { DRAG_ROW_SHADOW, GripVerticalIcon, useColumnDrag } from './column-drag';
import { SlidersIcon } from './customer-columns-settings';
import { RestoreDefaultsButton } from './restore-defaults-button';

export function OrderColumnsButton({ settings, save, reset, order, saveOrder }: ReturnType<typeof useOrderColumns>) {
  const [open, setOpen] = useState(false);
  const { boxes, drag, startDrag } = useColumnDrag(open, order, saveOrder);
  return <>
    <Tooltip>
      <TooltipTrigger asChild>
        <IconButton testID="orders-settings-button" accessibilityLabel="Order settings" onPress={() => setOpen(true)}><SlidersIcon /></IconButton>
      </TooltipTrigger>
      <TooltipContent><Text>Order Settings</Text></TooltipContent>
    </Tooltip>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent side="right" testID="orders-settings-sheet" className="flex-col gap-4">
        <View className="flex-row items-center justify-between">
          <DialogTitle>Order Settings</DialogTitle>
          <IconButton testID="orders-settings-x" accessibilityLabel="Close" className="h-11 w-11" onPress={() => setOpen(false)}>
            <View className="text-foreground"><XIcon size={24} /></View>
          </IconButton>
        </View>
        <ScrollView className="flex-1">
          <Text accessibilityRole="header" className="text-sm font-semibold text-foreground">Columns</Text>
          {order.map((unit) => {
            const moving = drag?.id === unit;
            return <View key={unit} className={`gap-4 p-2${moving ? ' bg-card' : ''}`}
              style={moving ? { transform: [{ translateY: drag.dy }], zIndex: 1, boxShadow: DRAG_ROW_SHADOW } : undefined}
              onLayout={({ nativeEvent }) => { boxes.current[unit] = nativeEvent.layout; }}>
              {ORDER_COLUMNS.filter(({ id, parent }) => id === unit || (parent === unit && settings[unit])).map(({ id, label, parent }) => {
                const testID = `orders-settings-column-${id}`;
                // 16px grip + 12px gap + v2’s 18px indent.
                return <View key={id} className={`flex-row items-center gap-3${parent ? ' pl-[46px]' : ''}`}>
                  {!parent && <View testID={`orders-settings-drag-${id}`} accessibilityLabel={`Drag to move ${label}`}
                    className={`self-stretch justify-center text-muted-foreground web:touch-none ${moving ? 'web:cursor-grabbing' : 'web:cursor-grab'}`}
                    onPointerDown={(event) => { event.preventDefault(); startDrag(unit, event.nativeEvent.clientY); }}>
                    <GripVerticalIcon size={16} />
                  </View>}
                  <Switch size="sm" testID={testID} className="flex-row" aria-labelledby={`${testID}-label`} checked={settings[id]}
                    onCheckedChange={(on) => save({ ...settings, [id]: on })} />
                  <Label nativeID={`${testID}-label`}>{label}</Label>
                </View>;
              })}
            </View>;
          })}
        </ScrollView>
        <DialogFooter bordered className="-mx-6 flex-row justify-between gap-2 px-6 sm:justify-between">
          <RestoreDefaultsButton testID="orders-settings-restore" onPress={reset} />
          <Button variant="outline" testID="orders-settings-close" onPress={() => setOpen(false)}><Text>Close</Text></Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>;
}
