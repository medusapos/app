import { Pressable, ScrollView, View } from 'react-native';
import { Button, Dialog, DialogContent, DialogTitle, IconButton, Text, XIcon } from '@tallyui/components';
import { chordLabel, otherOverlayOpen, runShortcut, SHORTCUTS, useAvailableShortcuts, type ShortcutId } from '../lib/shortcuts';

const isMac = () => typeof navigator !== 'undefined' && /Mac/.test(`${navigator.platform} ${navigator.userAgent}`);

function KeyCaps({ keys }: { keys: string[] }) {
  return <View className="flex-row shrink-0 gap-1">
    {keys.map((key) => <View key={key} className="min-w-7 items-center rounded-md border border-border bg-muted px-1.5">
      <Text className="text-muted-foreground">{key}</Text>
    </View>)}
  </View>;
}

// v2's hotkeys help sheet (help-sheet.tsx l.50-94): each shortcut with its key caps, greyed while it cannot run; a row
// press closes the sheet and then runs it, as its chord does (only help over another dialog). Dialog closes on Escape.
export function ShortcutsSheet({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const available = useAvailableShortcuts();
  const mac = isMac();
  const beneath = open && otherOverlayOpen();
  const press = (id: ShortcutId) => {
    onOpenChange(false);
    if (id !== 'help.open') setTimeout(() => runShortcut(id), 0);
  };
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent side="right" testID="shortcuts-sheet" className="flex-col gap-4">
      <View className="flex-row items-center justify-between">
        <DialogTitle className="text-lg font-semibold">Keyboard shortcuts</DialogTitle>
        <IconButton testID="shortcuts-sheet-close" accessibilityLabel="Close" className="h-11 w-11" onPress={() => onOpenChange(false)}>
          <View className="text-foreground"><XIcon size={24} /></View>
        </IconButton>
      </View>
      <ScrollView className="flex-1" contentContainerClassName="gap-1">
        {SHORTCUTS.map(({ id, label }) => {
          const on = available.has(id) && (id === 'help.open' || !beneath);
          return <Pressable key={id} testID={`shortcuts-row-${id}`} accessibilityRole="button" aria-disabled={!on || undefined}
            disabled={!on} onPress={() => press(id)}
            className={`min-h-9 flex-row items-center gap-2 rounded-md px-2.5 py-1.5 ${on ? 'hover:bg-accent' : 'opacity-50'}`}>
            <Text numberOfLines={1} className="min-w-0 flex-1 text-foreground">{label}</Text>
            <KeyCaps keys={chordLabel(id, mac)} />
          </Pressable>;
        })}
        <View testID="shortcuts-row-escape" className="min-h-9 flex-row items-center gap-2 border-t border-border px-2.5 py-1.5">
          <Text numberOfLines={1} className="min-w-0 flex-1 text-muted-foreground">Close a sheet</Text>
          <KeyCaps keys={['Esc']} />
        </View>
      </ScrollView>
      {!mac && <Text testID="shortcuts-firefox-note" className="text-xs text-muted-foreground">On Windows, Alt+F and Alt+D may also open the Firefox menu.</Text>}
      <View className="flex-row justify-end border-t border-border pt-3">
        <Button variant="outline" testID="shortcuts-close" onPress={() => onOpenChange(false)}><Text>Close</Text></Button>
      </View>
    </DialogContent>
  </Dialog>;
}
