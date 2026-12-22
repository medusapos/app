import { View } from 'react-native';
import { Dialog, DialogClose, DialogContent, DialogTitle, EmptyState, IconButton, XIcon } from '@tallyui/components';

export function OrderNotFoundSheet({ onClose }: { onClose: () => void }) {
  return <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
    <DialogContent side="right" className="flex-col p-0">
      <View className="flex-row items-center justify-between px-4 pt-4">
        <DialogTitle className="min-w-0 flex-1 text-lg font-semibold" numberOfLines={1}>Order</DialogTitle>
        <DialogClose asChild>
          <IconButton variant="ghost" size="sm" testID="store-order-dismiss" accessibilityLabel="Close panel">
            <XIcon size={16} />
          </IconButton>
        </DialogClose>
      </View>
      <EmptyState testID="orders-not-found" title="No order found" />
    </DialogContent>
  </Dialog>;
}
