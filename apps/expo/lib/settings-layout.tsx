import { createContext, useContext, type ReactNode } from 'react';
import { View } from 'react-native';
import { SettingsGroup as BoxedGroup, SettingsRow as BoxedRow } from './first-screen';
import type { SettingsGroupProps, SettingsRowProps } from '@tallyui/components';
import { cn } from '@tallyui/theme';
import { AppText as Text } from '../components/app-text';

// True inside the Settings section card, where groups are flat and can have dividers.
export const SettingsFlatContext = createContext(false);
// True on a phone's section card, where a flat row puts its label above its value.
export const SettingsStackedContext = createContext(false);

export function SettingsGroup({ title, description, children, className, divider, ...viewProps }: SettingsGroupProps & { divider?: boolean }) {
  const flat = useContext(SettingsFlatContext);
  // A boxed group ignores divider. It cannot be flattened: TallyUI draws its box on an inner view no className reaches.
  if (!flat) return <BoxedGroup title={title} description={description} className={className} {...viewProps}>{children}</BoxedGroup>;
  // -mx-4 undoes the section card's p-4, so the title, the rows and their notes keep their px-4 and line up under
  // the card's title, as v2's do.
  return <View className={cn('-mx-4 gap-1', divider && '-mt-3', className)} {...viewProps}>
    {divider ? <View testID="settings-group-divider" aria-hidden className="mx-4 mb-2 h-px bg-border" /> : null}
    <View className="px-4 py-2">
      <Text className="text-sm font-semibold text-foreground">{title}</Text>
      {description ? <Text className="text-xs text-muted-foreground">{description}</Text> : null}
    </View>
    {children}
  </View>;
}

/** `divider` draws the line above a row in a boxed group; flat rows have none, as in v2. */
export function SettingsRow({ label, description, action, actionAlign = 'start', aside, divider, className, ...viewProps }: SettingsRowProps & { actionAlign?: 'start' | 'end'; aside?: ReactNode; divider?: boolean }) {
  const flat = useContext(SettingsFlatContext);
  const stacked = useContext(SettingsStackedContext);
  if (!flat) return <BoxedRow label={label} description={description} action={aside == null ? action : <View className="items-end gap-1">{action}{aside}</View>}
    className={cn(divider && 'border-t border-border', className)} {...viewProps} />;
  // On wide screens the value starts after the w-56 label column; an aside gets its own column at the row's right edge.
  return <View className={cn(stacked && actionAlign === 'start' ? 'gap-1 px-4 py-3' : 'flex-row items-center gap-3 px-4 py-3', className)} {...viewProps}>
    <View className={actionAlign === 'end' ? 'min-w-0 flex-1 gap-0.5' : stacked ? 'gap-0.5' : 'w-56 shrink-0 gap-0.5'}>
      <Text className="text-sm font-normal text-muted-foreground">{label}</Text>
      {description ? <Text className="text-xs text-muted-foreground">{description}</Text> : null}
    </View>
    {action ? <View className={actionAlign === 'end' ? 'shrink-0 items-end' : stacked ? 'items-start' : 'min-w-0 flex-1 items-start'}>{action}</View> : null}
    {aside == null ? null : <View className={stacked ? 'items-start' : 'shrink-0 flex-row items-center'}>{aside}</View>}
  </View>;
}
