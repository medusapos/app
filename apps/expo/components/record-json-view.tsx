import { useMemo, useState, type JSX } from 'react';
import { View } from 'react-native';
import { Button, JsonTree, Text } from '@tallyui/components';
import { recordJson, redactRecord } from '../lib/record-json';

export function RecordJsonView({ record, testID }: { record: unknown; testID: string }): JSX.Element {
  const value = useMemo(() => redactRecord(record), [record]);
  const [raw, setRaw] = useState(false);
  // The tree has no whole-record copy; raw mode keeps the full JSON selectable.
  return <>
    {raw ? <View className="rounded-md border border-border p-2">
      <Text testID={`${testID}-raw`} selectable className="font-mono text-xs text-foreground">{recordJson(record)}</Text>
    </View> : <JsonTree value={value} collapsed={1} testID={testID} />}
    <Button variant="ghost" size="sm" className="self-start" testID={`${testID}-mode`} onPress={() => setRaw(current => !current)}>
      <Text>{raw ? 'Show tree' : 'Show raw JSON'}</Text>
    </Button>
  </>;
}
