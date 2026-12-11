import { View } from 'react-native';
import { InfoCircleIcon } from '@tallyui/components';
import { AppText as Text } from './app-text';

export function EmptyState({ testID, title, description }: { testID?: string; title: string; description: string }) {
  return <View className="items-center gap-2 px-6 py-12">
    <InfoCircleIcon size={32} className="text-muted-foreground" />
    <Text testID={testID} className="text-center font-medium text-foreground">{title}</Text>
    <Text testID={testID ? `${testID}-description` : undefined} className="text-center text-muted-foreground">{description}</Text>
  </View>;
}
