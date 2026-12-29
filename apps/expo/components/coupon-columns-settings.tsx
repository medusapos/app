import { useState } from 'react';
import { ScrollView, View } from 'react-native';
import { Button, Dialog, DialogContent, DialogTitle, IconButton, Text, Tooltip, TooltipContent, TooltipTrigger, XIcon } from '@tallyui/components';
import { COUPON_COLUMNS, type useCouponColumns } from '../lib/coupon-columns';
import { DRAG_ROW_SHADOW, GripVerticalIcon, useColumnDrag } from './column-drag';
import { SlidersIcon } from './customer-columns-settings';
import { LabelledSwitch } from './labelled-switch';
import { RestoreDefaultsButton } from './restore-defaults-button';

export function CouponColumnsButton({ settings, save, reset, order, saveOrder }: ReturnType<typeof useCouponColumns>) {
  const [open, setOpen] = useState(false);
  const { boxes, drag, gripProps } = useColumnDrag(open, order, saveOrder);
  return <>
    <Tooltip>
      <TooltipTrigger asChild>
        <IconButton testID="coupons-settings-button" accessibilityLabel="Coupon settings" onPress={() => setOpen(true)}><SlidersIcon /></IconButton>
      </TooltipTrigger>
      <TooltipContent><Text>Coupon Settings</Text></TooltipContent>
    </Tooltip>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent side="right" testID="coupons-settings-sheet" className="flex-col gap-4">
        <View className="flex-row items-center justify-between">
          <DialogTitle>Coupon Settings</DialogTitle>
          <IconButton testID="coupons-settings-x" accessibilityLabel="Close" className="h-11 w-11" onPress={() => setOpen(false)}>
            <View className="text-foreground"><XIcon size={24} /></View>
          </IconButton>
        </View>
        <ScrollView className="flex-1" contentContainerClassName="gap-4">
          <Text>Columns</Text>
          {order.map((id) => {
            const { label } = COUPON_COLUMNS.find((column) => column.id === id)!;
            const moving = drag?.id === id;
            const testID = `coupons-settings-column-${id}`;
            return <View key={id} className={`flex-row items-center gap-3${moving ? ' bg-card' : ''}`}
              style={moving ? { transform: [{ translateY: drag.dy }], zIndex: 1, boxShadow: DRAG_ROW_SHADOW } : undefined}
              onLayout={({ nativeEvent }) => { boxes.current[id] = nativeEvent.layout; }}>
              <View testID={`coupons-settings-drag-${id}`} accessibilityLabel={`Drag to move ${label}`}
                className={`self-stretch justify-center text-muted-foreground web:touch-none ${moving ? 'web:cursor-grabbing' : 'web:cursor-grab'}`}
                {...gripProps(id)}>
                <GripVerticalIcon size={16} />
              </View>
              <LabelledSwitch testID={testID} checked={settings[id]} disabled={id === 'code'}
                onCheckedChange={(on) => save({ ...settings, [id]: on })}>{label}</LabelledSwitch>
            </View>;
          })}
          <Text className="text-muted-foreground">Code always shows.</Text>
        </ScrollView>
        <View className="flex-row justify-between gap-2">
          <RestoreDefaultsButton testID="coupons-settings-restore" onPress={reset} />
          <Button variant="outline" testID="coupons-settings-close" onPress={() => setOpen(false)}><Text>Close</Text></Button>
        </View>
      </DialogContent>
    </Dialog>
  </>;
}
