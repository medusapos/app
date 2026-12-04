import { useState } from 'react';
import { ScrollView, View } from 'react-native';
import { Button, Dialog, DialogContent, DialogTitle, IconButton, Label, Switch, Text, XIcon } from '@tallyui/components';
import { ORDER_COLUMNS, type useOrderColumns } from '../lib/order-columns';
import { DRAG_ROW_SHADOW, GripVerticalIcon, useColumnDrag } from './column-drag';
import { SlidersIcon } from './customer-columns-settings';
import { RestoreDefaultsButton } from './restore-defaults-button';

export function OrderColumnsButton({ settings, save, reset, order, saveOrder }: ReturnType<typeof useOrderColumns>) {
  const [open, setOpen] = useState(false);
  const { boxes, drag, startDrag } = useColumnDrag(open, order, saveOrder);
  return <>
    <IconButton testID="orders-settings-button" accessibilityLabel="Order settings" onPress={() => setOpen(true)}><SlidersIcon /></IconButton>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent side="right" testID="orders-settings-sheet" className="flex-col gap-4">
        <View className="flex-row items-center justify-between">
          <DialogTitle>Order Settings</DialogTitle>
          <IconButton testID="orders-settings-x" accessibilityLabel="Close" className="h-11 w-11" onPress={() => setOpen(false)}>
            <View className="text-foreground"><XIcon size={24} /></View>
          </IconButton>
        </View>
        <ScrollView className="flex-1" contentContainerClassName="gap-4">
          <Text>Columns</Text>
          {order.map((unit) => {
            const moving = drag?.id === unit;
            return <View key={unit} className={`gap-4${moving ? ' bg-card' : ''}`}
              style={moving ? { transform: [{ translateY: drag.dy }], zIndex: 1, boxShadow: DRAG_ROW_SHADOW } : undefined}
              onLayout={({ nativeEvent }) => { boxes.current[unit] = nativeEvent.layout; }}>
              {ORDER_COLUMNS.filter(({ id, parent }) => id === unit || parent === unit).map(({ id, label, parent }) => {
                const testID = `orders-settings-column-${id}`;
                return <View key={id} className={`flex-row items-center gap-2${parent ? ' pl-12' : ''}`}>
                  {!parent && <View testID={`orders-settings-drag-${id}`} accessibilityLabel={`Drag to move ${label}`}
                    className={`self-stretch justify-center text-muted-foreground web:touch-none ${moving ? 'web:cursor-grabbing' : 'web:cursor-grab'}`}
                    onPointerDown={(event) => { event.preventDefault(); startDrag(unit, event.nativeEvent.clientY); }}>
                    <GripVerticalIcon size={16} />
                  </View>}
                  <Label className="flex-1" nativeID={`${testID}-label`}>{label}</Label>
                  <Switch testID={testID} className="flex-row" aria-labelledby={`${testID}-label`} checked={settings[id]} disabled={parent && !settings[parent]}
                    onCheckedChange={(on) => save({ ...settings, [id]: on })} />
                </View>;
              })}
            </View>;
          })}
        </ScrollView>
        <View className="flex-row justify-between gap-2">
          <RestoreDefaultsButton testID="orders-settings-restore" onPress={reset} />
          <Button variant="outline" testID="orders-settings-close" onPress={() => setOpen(false)}><Text>Close</Text></Button>
        </View>
      </DialogContent>
    </Dialog>
  </>;
}
