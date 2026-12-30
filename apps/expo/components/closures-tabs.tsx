import type { JSX } from 'react';
import { View } from 'react-native';
import { Tabs, TabsList, TabsTrigger, Text } from '@tallyui/components';
import { AppText } from './app-text';
import { recordTabListClasses, recordTabTriggerClasses } from './record-tab-classes';

export type ClosuresTab = 'all' | 'open' | 'closed';

const TABS: { value: ClosuresTab; label: string }[] = [
  { value: 'all', label: 'All' }, { value: 'open', label: 'Open' }, { value: 'closed', label: 'Closed' },
];

/** v2's All | Open | Closed tabs above the Closures list, with the shown sessions' count at the right. */
export function ClosuresTabs({ value, onChange, count }: {
  value: ClosuresTab; onChange: (tab: ClosuresTab) => void; count: number | null;
}): JSX.Element {
  return <View testID="closures-tabs" className="flex-row flex-wrap items-center justify-between gap-2">
    <Tabs value={value} onValueChange={(next) => onChange(next as ClosuresTab)}>
      <TabsList aria-label="Sessions" className={`${recordTabListClasses} w-auto`}>
        {TABS.map((tab) => <TabsTrigger key={tab.value} value={tab.value} testID={`closures-tab-${tab.value}`}
          className={`${recordTabTriggerClasses(value === tab.value)} min-h-11 flex-none`}>
          <Text>{tab.label}</Text>
        </TabsTrigger>)}
      </TabsList>
    </Tabs>
    {count !== null ? <AppText testID="closures-count" className="text-muted-foreground">{count === 1 ? '1 session' : `${count} sessions`}</AppText> : null}
  </View>;
}
