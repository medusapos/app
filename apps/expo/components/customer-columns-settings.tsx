import { useState } from 'react';
import { ScrollView, View } from 'react-native';
import { Circle, Line } from 'react-native-svg';
import { Button, createSvgIcon, Dialog, DialogContent, DialogFooter, DialogTitle, IconButton, Label, Switch, Text, Tooltip, TooltipContent, TooltipTrigger, XIcon } from '@tallyui/components';
import { CUSTOMER_COLUMNS, type useCustomerColumns } from '../lib/customer-columns';
import { DRAG_ROW_SHADOW, GripVerticalIcon, useColumnDrag } from './column-drag';
import { RestoreDefaultsButton } from './restore-defaults-button';

export const SlidersIcon = createSvgIcon('SlidersIcon', () => <>
  <Line x1={3} y1={6} x2={21} y2={6} /><Circle cx={8} cy={6} r={2} />
  <Line x1={3} y1={12} x2={21} y2={12} /><Circle cx={16} cy={12} r={2} />
  <Line x1={3} y1={18} x2={21} y2={18} /><Circle cx={8} cy={18} r={2} />
</>);

// v2's customers table settings sheet: which columns the table shows.
export function CustomerColumnsButton({ settings, save, reset, order, saveOrder }: ReturnType<typeof useCustomerColumns>) {
  const [open, setOpen] = useState(false);
  const { boxes, drag, startDrag } = useColumnDrag(open, order, saveOrder);
  const shown = CUSTOMER_COLUMNS.filter(({ id }) => id !== 'actions' && settings[id]).length;
  return <>
    <Tooltip>
      <TooltipTrigger asChild>
        <IconButton testID="customers-settings-button" accessibilityLabel="Customer settings" onPress={() => setOpen(true)}><SlidersIcon /></IconButton>
      </TooltipTrigger>
      <TooltipContent><Text>Customer Settings</Text></TooltipContent>
    </Tooltip>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent side="right" testID="customers-settings-sheet" className="flex-col gap-4">
        <View className="flex-row items-center justify-between">
          <DialogTitle>Customer Settings</DialogTitle>
          <IconButton testID="customers-settings-x" accessibilityLabel="Close" className="h-11 w-11" onPress={() => setOpen(false)}>
            <View className="text-foreground"><XIcon size={24} /></View>
          </IconButton>
        </View>
        <ScrollView className="flex-1">
          <Text role="heading" className="mt-4 mb-1 text-sm font-semibold text-foreground">Columns</Text>
          {order.map((id) => {
            const { label } = CUSTOMER_COLUMNS.find((column) => column.id === id)!;
            const moving = drag?.id === id;
            const testID = `customers-settings-column-${id}`;
            const last = id !== 'actions' && settings[id] && shown === 1;
            return <View key={id} className={`flex-row items-center gap-3 p-2 rounded${moving ? ' bg-card' : ''}`}
              style={moving ? { transform: [{ translateY: drag.dy }], zIndex: 1, boxShadow: DRAG_ROW_SHADOW } : undefined}
              onLayout={({ nativeEvent }) => { boxes.current[id] = nativeEvent.layout; }}>
              <View testID={`customers-settings-drag-${id}`} accessibilityLabel={`Drag to move ${label}`}
                className={`self-stretch justify-center text-muted-foreground web:touch-none ${moving ? 'web:cursor-grabbing' : 'web:cursor-grab'}`}
                onPointerDown={(event) => { event.preventDefault(); startDrag(id, event.nativeEvent.clientY); }}>
                <GripVerticalIcon size={16} />
              </View>
              {/* TallyUI's Switch track sets no flex direction and react-native-web defaults to column, so
                  items-center would center the thumb and the "on" translate would push it past the track. */}
              <Switch size="sm" testID={testID} className="flex-row" aria-labelledby={`${testID}-label`} checked={settings[id]} disabled={last}
                onCheckedChange={(on) => save({ ...settings, [id]: on })} />
              <Label nativeID={`${testID}-label`}>{label}</Label>
            </View>;
          })}
          <Text className="mt-4 px-2 text-muted-foreground">At least one column always shows.</Text>
        </ScrollView>
        <DialogFooter bordered className="flex-row justify-between sm:justify-between gap-2">
          <RestoreDefaultsButton testID="customers-settings-restore" onPress={reset} />
          <Button variant="outline" testID="customers-settings-close" onPress={() => setOpen(false)}><Text>Close</Text></Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>;
}
