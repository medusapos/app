import { useEffect, useState } from 'react';
import { ScrollView, useWindowDimensions, View } from 'react-native';
import { Button, ConfirmDialog, DialogClose, DialogFooter, OrderEditForm, Text } from '@tallyui/components';
import type { OrderEditField, PaymentMethodKind, StoreOrder, SyncContext, TallyConnector } from '@tallyui/core';
import { useOrderEdit, type PosOrder } from '@tallyui/pos';
import { storeOrderTableCells } from '../lib/orders-table';

export type StoreOrderEdit = {
  connector: Pick<TallyConnector, 'orderEdit' | 'getOrders'>; context: SyncContext;
  lock: { online: boolean; storageDegraded: boolean; rows: readonly PosOrder[] };
  editable: { billing: boolean; shipping: boolean };
  onSaved: (field: OrderEditField) => void;
};

// Text typed on the Edit tab and not saved. `ask` acts at once when there is none, else `question` asks to discard it first.
// `question` goes beside the sheet's Dialog, as useOrderRefundFlow's overlays do.
export function useDiscardQuestion<Asked extends string>(orderId: string | undefined, act: (asked: Asked) => void) {
  const [unsaved, setUnsaved] = useState(false);
  const [asked, setAsked] = useState<{ orderId?: string; to: Asked } | null>(null);
  // Reset while rendering: the old order's form reports no unsaved rows as it goes, which must not act for the next order.
  if (asked && asked.orderId !== orderId) setAsked(null);
  const proceed = () => {
    if (!asked) return;
    setAsked(null);
    act(asked.to);
  };
  // A save that was on its way when the question opened has landed: nothing is left to discard.
  useEffect(() => { if (!unsaved) proceed(); });
  return {
    ask: (to: Asked) => { if (unsaved) setAsked({ orderId, to }); else act(to); },
    onUnsavedChange: (rows: readonly unknown[]) => setUnsaved(rows.length > 0),
    question: <ConfirmDialog testID="order-edit-discard" title="Discard changes?" description="What you typed isn't saved."
      cancelLabel="Keep editing" confirmLabel="Discard" open={asked !== null} onOpenChange={(open) => { if (!open) setAsked(null); }}
      onConfirm={proceed} />,
  };
}

// The Edit tab of a store order, on another till's panel and on this till's own sale.
export function EditView({ testIDPrefix, order, edit, cashier, tillKinds, onUnsavedChange }: {
  testIDPrefix: 'store-order-edit' | 'order-detail-edit';
  order: StoreOrder; edit: StoreOrderEdit; cashier?: string;
  tillKinds?: readonly PaymentMethodKind[] | null;
  onUnsavedChange: (rows: readonly unknown[]) => void;
}) {
  const phone = useWindowDimensions().width < 600;
  const { connector, context, lock, editable } = edit;
  const { edit: view } = useOrderEdit({ connector, context, orderId: order.id, order, lock });
  if (view.kind === 'none') return null;
  const footer = <DialogFooter bordered className="px-4 pb-4">
    <DialogClose asChild>
      <Button variant="outline" testID={`${testIDPrefix}-close`}><Text>Close</Text></Button>
    </DialogClose>
  </DialogFooter>;
  if (view.kind !== 'open') return <><Text className="flex-1 px-4 py-3 text-sm text-muted-foreground">
    {view.kind === 'reading' ? 'Reading the order…' : view.kind === 'read_failed'
      ? "The store didn't answer. Try again." : 'The store no longer has this order.'}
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
