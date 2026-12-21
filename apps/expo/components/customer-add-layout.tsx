import type { ReactNode } from 'react';
import { ScrollView, useWindowDimensions, View } from 'react-native';
import { Button, Text } from '@tallyui/components';
import { PHONE_BREAKPOINT } from './customers-table';

export function CustomerAddLayout({ form, message, save, onCancel }: {
  form: ReactNode; message: ReactNode; save: ReactNode; onCancel: () => void;
}) {
  const phone = useWindowDimensions().width < PHONE_BREAKPOINT;
  const cancel = <Button variant="outline" testID="customer-cancel" onPress={onCancel}><Text>Cancel</Text></Button>;
  return <>
    <ScrollView className="shrink" keyboardShouldPersistTaps="handled">{form}</ScrollView>
    {message}
    <View className={`gap-2 border-t border-border pt-4 ${phone ? 'flex-col items-stretch' : 'flex-row justify-end'}`}>
      {phone ? <>{save}{cancel}</> : <>{cancel}{save}</>}
    </View>
  </>;
}
