import { useState } from 'react';
import { ScrollView, View } from 'react-native';
import { Button, Dialog, DialogContent, DialogTitle, IconButton, Label, Switch, Text, XIcon } from '@tallyui/components';
import { COUPON_COLUMNS, type useCouponColumns } from '../lib/coupon-columns';
import { SlidersIcon } from './customer-columns-settings';
import { RestoreDefaultsButton } from './restore-defaults-button';

export function CouponColumnsButton({ settings, save, reset }: ReturnType<typeof useCouponColumns>) {
  const [open, setOpen] = useState(false);
  return <>
    <IconButton testID="coupons-settings-button" accessibilityLabel="Coupon settings" onPress={() => setOpen(true)}><SlidersIcon /></IconButton>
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
          {COUPON_COLUMNS.map(({ id, label }) => {
            const testID = `coupons-settings-column-${id}`;
            return <View key={id} className="flex-row items-center justify-between gap-2">
              <Label nativeID={`${testID}-label`}>{label}</Label>
              {/* TallyUI's Switch track sets no flex direction and react-native-web defaults to column, so
                  items-center would center the thumb and the "on" translate would push it past the track. */}
              <Switch testID={testID} className="flex-row" aria-labelledby={`${testID}-label`} checked={settings[id]} disabled={id === 'code'}
                onCheckedChange={(on) => save({ ...settings, [id]: on })} />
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
