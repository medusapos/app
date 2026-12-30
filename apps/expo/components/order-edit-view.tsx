import { ScrollView, useWindowDimensions, View } from 'react-native';
import { Button, DialogClose, DialogFooter, OrderEditForm, Text } from '@tallyui/components';
import type { OrderEditField, PaymentMethodKind, StoreOrder, SyncContext, TallyConnector } from '@tallyui/core';
import { useOrderEdit, type PosOrder } from '@tallyui/pos';
import { storeOrderTableCells } from '../lib/orders-table';
import { useOnReconnect } from './order-refund-flow';

export type StoreOrderEdit = {
  connector: Pick<TallyConnector, 'orderEdit' | 'getOrders'>; context: SyncContext;
  lock: { online: boolean; storageDegraded: boolean; rows: readonly PosOrder[] };
  editable: { billing: boolean; shipping: boolean };
  onSaved: (field: OrderEditField) => void;
};

// The Edit tab of a store order, on another till's panel and on this till's own sale.
export function EditView({ testIDPrefix, order, edit, cashier, tillKinds, onUnsavedChange }: {
  testIDPrefix: 'store-order-edit' | 'order-detail-edit';
  order: StoreOrder; edit: StoreOrderEdit; cashier?: string;
  tillKinds?: readonly PaymentMethodKind[] | null;
  onUnsavedChange: (rows: readonly unknown[]) => void;
}) {
  const phone = useWindowDimensions().width < 600;
  const { connector, context, lock, editable } = edit;
  const { edit: view, refresh } = useOrderEdit({ connector, context, orderId: order.id, order, lock });
  // Only a failed read: an open form keeps what is typed in it.
  useOnReconnect(() => { if (view.kind === 'read_failed') refresh(); });
  if (view.kind === 'none') return null;
  const footer = <DialogFooter bordered className="px-4 pb-4">
    <DialogClose asChild>
      <Button variant="outline" testID={`${testIDPrefix}-close`}><Text>Close</Text></Button>
    </DialogClose>
  </DialogFooter>;
  if (view.kind === 'read_failed') return <><View className="flex-1 gap-3 px-4 py-3">
    <Text role="alert" className="text-sm text-muted-foreground">The store didn't answer. Try again.</Text>
    <Button variant="outline" className="min-h-11 self-start" testID={`${testIDPrefix}-retry`} onPress={refresh}>
      <Text>Try again</Text>
    </Button>
  </View>{footer}</>;
  if (view.kind !== 'open') return <><Text className="flex-1 px-4 py-3 text-sm text-muted-foreground">
    {view.kind === 'reading' ? 'Reading the order…' : 'The store no longer has this order.'}
  </Text>{footer}</>;
  const { note, billingAddress, shippingAddress, locked } = view.form;
  const payment = storeOrderTableCells(order, tillKinds).payment;
  const paymentDetails = <>
    <Text className="min-w-0 flex-1 text-sm text-foreground">{payment === '—' ? null : payment}</Text>
    <Text className="shrink-0 text-xs text-muted-foreground">Set at checkout</Text>
  </>;
  const wrap = <Change, Result extends { kind: string }>(field: OrderEditField, save?: (change: Change) => Promise<Result>) => save && (async (change: Change) => {
    const result = await save(change);
    if (result.kind === 'saved') edit.onSaved(field);
    return result;
  });
  return <><ScrollView className="flex-1">
    {cashier && cashier !== '—' ? <View testID={`${testIDPrefix}-cashier`}
      className={phone ? 'gap-1 px-4 py-3' : 'flex-row items-center gap-4 px-4 py-3'}>
      <Text className="w-[128px] shrink-0 text-sm text-muted-foreground">Cashier</Text>
      <View className={phone ? 'flex-row items-center gap-2' : 'min-w-0 flex-1 flex-row items-center gap-2'}>
        <Text className="min-w-0 flex-1 text-sm text-foreground">{cashier}</Text>
        <Text className="shrink-0 text-xs text-muted-foreground">Set at the sale</Text>
      </View>
    </View> : null}
    <OrderEditForm testID={`${testIDPrefix}-form`} locked={locked} onUnsavedChange={onUnsavedChange}
      note={note && { ...note, onSave: wrap('customerNote', note.onSave) }}
      billingAddress={billingAddress && (editable.billing
        ? { ...billingAddress, showEmail: false, onSave: wrap('billingAddress', billingAddress.onSave) }
        : { value: billingAddress.value, showEmail: false,
          reason: "This sale keeps the customer's billing address in the order's metadata. Change it in Medusa Admin." })}
      shippingAddress={shippingAddress && (editable.shipping
        ? { ...shippingAddress, onSave: wrap('shippingAddress', shippingAddress.onSave) }
        : { value: shippingAddress.value, reason: order.clientOrderId
          ? "A till sale keeps the store's address as its shipping address, which Medusa taxes by."
          : "This sale keeps the customer's shipping address in the order's metadata. Change it in Medusa Admin." })} />
    {payment ? <View testID={`${testIDPrefix}-payment`}
      className={phone ? 'gap-1 px-4 py-3' : 'flex-row items-center gap-4 px-4 py-3'}>
      <Text className={phone ? 'text-sm text-muted-foreground' : 'w-[128px] shrink-0 text-sm text-muted-foreground'}>Payment</Text>
      {phone ? <View className="flex-row items-center gap-4">{paymentDetails}</View> : paymentDetails}
    </View> : null}
  </ScrollView>{footer}</>;
}
