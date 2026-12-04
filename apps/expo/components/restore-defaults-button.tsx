import { Button, Text } from '@tallyui/components';

export function RestoreDefaultsButton({ testID, onPress }: { testID: string; onPress: () => void }) {
  return <Button variant="outline" className="border-destructive" testID={testID} onPress={onPress}>
    <Text>Restore Default Settings</Text>
  </Button>;
}
