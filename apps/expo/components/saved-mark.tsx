import { View } from 'react-native';
import { CheckIcon } from '@tallyui/components';
import { AppText as Text } from './app-text';

export function SavedMark({ name }: { name: 'theme' | 'scale' | 'till-name' | 'default-customer' }) {
  return <View testID={`saved-${name}`} role="status" className="flex-row items-center gap-1">
    <CheckIcon size={14} className="text-success" />
    <Text className="text-xs text-success">Saved</Text>
  </View>;
}
