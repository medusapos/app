import type { ReactNode } from 'react';
import { Label, Switch } from '@tallyui/components';

type SwitchWordsProps = {
  // The switch's own testID; the words' id is `<testID>-label`.
  testID: string; checked: boolean; disabled?: boolean; onCheckedChange: (on: boolean) => void;
  // For the words, not the switch.
  className?: string; children: ReactNode;
};

// A switch's words turn it, as in v2 (form/switch.tsx). The switch stays the one control: the words get no role or Tab stop.
export function SwitchLabel({ testID, checked, disabled, onCheckedChange, className = '', children }: SwitchWordsProps) {
  return <Label nativeID={`${testID}-label`} className={disabled ? className : `web:select-none ${className}`.trimEnd()}
    onPress={disabled ? undefined : () => onCheckedChange(!checked)}>{children}</Label>;
}

// The switch, then its words, as two siblings of the row that holds them.
export function LabelledSwitch(props: SwitchWordsProps) {
  const { testID, checked, disabled, onCheckedChange } = props;
  return <>
    {/* TallyUI's Switch track sets no flex direction and react-native-web defaults to column, so
        items-center would center the thumb and the "on" translate would push it past the track. */}
    <Switch size="sm" testID={testID} className="flex-row" aria-labelledby={`${testID}-label`}
      checked={checked} disabled={disabled} onCheckedChange={onCheckedChange} />
    <SwitchLabel {...props} />
  </>;
}
