import { View } from 'react-native';
import { AlertCircleIcon, CheckIcon } from '@tallyui/components';
import { AppText as Text } from './app-text';

export type MarkOutcome = 'saved' | 'failed';

/** v2's mark beside a setting: "Saved", or "Not saved" when this device refused to store the choice. */
export function SavedMark({ name, outcome = 'saved' }: { name: 'theme' | 'scale' | 'till-name' | 'default-customer'; outcome?: MarkOutcome }) {
  const failed = outcome === 'failed', Icon = failed ? AlertCircleIcon : CheckIcon, color = failed ? 'text-destructive' : 'text-success';
  // The key mounts a new element when the outcome changes, so a screen reader announces the alert.
  return <View key={outcome} testID={`${outcome}-${name}`} role={failed ? 'alert' : 'status'} className="flex-row items-center gap-1">
    <Icon size={14} className={color} />
    <Text className={`text-xs ${color}`}>{failed ? 'Not saved' : 'Saved'}</Text>
  </View>;
}
