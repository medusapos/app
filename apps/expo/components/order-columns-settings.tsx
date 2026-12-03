import { useState } from 'react';
import { ScrollView, View } from 'react-native';
import { Button, Dialog, DialogContent, DialogTitle, IconButton, Label, Switch, Text, XIcon } from '@tallyui/components';
import { ORDER_COLUMNS, type useOrderColumns } from '../lib/order-columns';
import { SlidersIcon } from './customer-columns-settings';

export function OrderColumnsButton({ settings, save, reset }: ReturnType<typeof useOrderColumns>) {
  const [open, setOpen] = useState(false);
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
          {ORDER_COLUMNS.map(({ id, label, parent }) => {
            const testID = `orders-settings-column-${id}`;
            return <View key={id} className={`flex-row items-center justify-between gap-2${parent ? ' pl-6' : ''}`}>
              <Label nativeID={`${testID}-label`}>{label}</Label>
              <Switch testID={testID} className="flex-row" aria-labelledby={`${testID}-label`} checked={settings[id]} disabled={parent && !settings[parent]}
                onCheckedChange={(on) => save({ ...settings, [id]: on })} />
            </View>;
          })}
        </ScrollView>
        <View className="flex-row justify-between gap-2">
          <Button variant="outline" testID="orders-settings-restore" onPress={reset}><Text>Restore Default Settings</Text></Button>
          <Button variant="outline" testID="orders-settings-close" onPress={() => setOpen(false)}><Text>Close</Text></Button>
        </View>
      </DialogContent>
    </Dialog>
  </>;
}
