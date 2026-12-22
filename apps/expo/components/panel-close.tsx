import { DialogClose, IconButton, XIcon } from '@tallyui/components';
// WCPOS v2 packages/components/src/dialog/index.tsx:213-246
export function PanelClose({ label, testID }: { label: string; testID?: string }) {
  return <DialogClose asChild>
    <IconButton variant="ghost" className="absolute right-1 top-1 h-11 w-11" testID={testID} accessibilityLabel={label}><XIcon size={18} /></IconButton>
  </DialogClose>;
}
