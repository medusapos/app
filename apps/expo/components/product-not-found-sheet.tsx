import { View } from 'react-native';
import { Dialog, DialogClose, DialogContent, DialogTitle, EmptyState, IconButton, XIcon } from '@tallyui/components';

export function ProductNotFoundSheet({ variation, onClose }: { variation: boolean; onClose: () => void }) {
  return <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
    <DialogContent side="right" className="flex-col p-0" testID="product-not-found">
      <View className="flex-row items-center justify-between px-4 pt-4">
        <DialogTitle className="min-w-0 flex-1 text-lg font-semibold" numberOfLines={1}>
          {variation ? 'Variation' : 'Product'}
        </DialogTitle>
        <DialogClose asChild>
          <IconButton variant="ghost" size="sm" testID="product-not-found-close" accessibilityLabel="Close panel">
            <XIcon size={16} />
          </IconButton>
        </DialogClose>
      </View>
      <EmptyState kind="empty" title={variation ? 'No variation found' : 'No product found'} />
    </DialogContent>
  </Dialog>;
}
