import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ScrollView, View } from 'react-native';
import { Button, Dialog, DialogContent, DialogTitle, IconButton, Text, XIcon, type CustomerFormProps } from '@tallyui/components';
import { ConnectorUnauthorizedError, type Customer, type CustomerAddress, type CustomerPatch } from '@tallyui/core';
import { useDiscardQuestion } from './discard-question';
import { CustomerEditor } from './customer-editor';
import { CUSTOMER_GONE, saveCustomerEdits } from '../lib/save-customer-edits';
import { useFrameRail } from '../lib/frame-rail';
import { useNetworkOnline } from '../lib/use-network-online';
import { sheetEdge, sheetEdgeClass } from '../lib/sheet-edge';

export const CUSTOMER_LOADING = 'Loading customer…';
export { CUSTOMER_GONE };
export const CUSTOMER_LOAD_FAILED = "Couldn't load this customer. Check the connection and try again.";

/**
 * v2's cart chip map pin (DEMO-PARITY row 04a.2): the cart customer in the Customers area's editor. Medusa keeps addresses
 * on the customer, so saving updates the customer record and its default billing/shipping addresses. As in v2 it is a side
 * sheet over the products, away from the cart, with a ✕ and a Close / Save footer.
 */
export function CustomerAddressDialog({ customerId, onClose: close, getCustomer, loadAddresses, update, onSaved, onUnauthorized,
  cartSide, phone, taxIds }: {
  taxIds?: CustomerFormProps['taxIds'];
  customerId: string | null;
  onClose: () => void;
  getCustomer: (id: string) => Promise<Customer | null>;
  loadAddresses: (id: string) => Promise<{ billing?: CustomerAddress; shipping?: CustomerAddress }>;
  update: (id: string, patch: CustomerPatch) => Promise<Customer>;
  onSaved: (customer: Customer) => void;
  onUnauthorized: () => void;
  cartSide: 'left' | 'right';
  phone: boolean;
}) {
  const [loaded, setLoaded] = useState<{ id: string; customer: Customer | null | 'failed' } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const currentId = useRef(customerId); // the save outlives its render, so it reads the dialog's customer now
  currentId.current = customerId;
  const refused = useRef(false);
  useEffect(() => {
    setLoaded(null);
    if (customerId === null) return;
    let live = true; // a result that arrives after the dialog closed or moved to another customer changes nothing
    getCustomer(customerId).then((customer) => { if (live) setLoaded({ id: customerId, customer }); }, (error) => {
      if (!live) return;
      setLoaded({ id: customerId, customer: 'failed' });
      refused.current = error instanceof ConnectorUnauthorizedError && error.code === 'unauthorized';
      if (refused.current) onUnauthorized();
    });
    return () => { live = false; };
  }, [customerId, attempt]);
  const customer = loaded && loaded.id === customerId ? loaded.customer : undefined;
  const online = useNetworkOnline();
  const wasOnline = useRef(online);
  // When the network comes back, press Retry for a customer that couldn't load, unless the sign-in was refused.
  useEffect(() => {
    const returned = online && !wasOnline.current;
    wasOnline.current = online;
    if (returned && customer === 'failed' && !refused.current) setAttempt((previous) => previous + 1);
  }, [online]);
  const { ask, question, onUnsavedChange } = useDiscardQuestion(customerId ?? undefined, 'customer-discard', close, false);
  const onClose = () => ask('close');
  const edge = sheetEdge(cartSide, phone);
  const rail = useFrameRail();
  // The scrolling body, a failed save's message above the footer, and the footer: Close, then Save once the editor shows.
  const parts = ({ form, message = null, save = null }: { form: ReactNode; message?: ReactNode; save?: ReactNode }) => <>
    <ScrollView className="flex-1" keyboardShouldPersistTaps="handled">{form}</ScrollView>
    {message}
    <View testID="customer-address-footer" className="flex-row justify-end gap-2">
      <Button variant="outline" testID="customer-address-close" onPress={onClose}><Text>Close</Text></Button>
      {save}
    </View>
  </>;
  return <><Dialog open={customerId !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
    <DialogContent side="right" testID="customer-address-dialog" dataSet={{ side: edge }}
      className={"flex-col gap-4 " + sheetEdgeClass(edge, rail)}>
      <View className="flex-row items-center justify-between">
        <DialogTitle>Edit customer address</DialogTitle>
        <IconButton testID="customer-address-x" accessibilityLabel="Close" className="h-11 w-11" onPress={onClose}>
          <View className="text-foreground"><XIcon size={24} /></View>
        </IconButton>
      </View>
      {customer === undefined ? parts({ form: <Text className="p-4 text-sm text-muted-foreground">{CUSTOMER_LOADING}</Text> })
        : customer === null ? parts({ form: <Text className="p-4 text-sm text-muted-foreground">{CUSTOMER_GONE}</Text> })
          : customer === 'failed' ? parts({ form: <>
            <Text accessibilityRole="alert" className="p-4 text-sm text-destructive">{CUSTOMER_LOAD_FAILED}</Text>
            <Button variant="outline" testID="customer-address-retry" onPress={() => setAttempt(attempt + 1)}><Text>Retry</Text></Button>
          </> })
            : <CustomerEditor onUnsavedChange={onUnsavedChange} key={customer.id} customer={customer} onUnauthorized={onUnauthorized} layout={parts} taxIds={taxIds}
              loadAddresses={() => loadAddresses(customer.id)} save={async (values, billing, shipping, unanswered) => {
                const updated = await saveCustomerEdits(update, customer, values, billing, shipping, getCustomer, unanswered);
                if (currentId.current !== customer.id) return; // settled after the dialog closed or moved on: changes nothing
                if (updated) onSaved(updated);
                close();
              }} />}
    </DialogContent>
  </Dialog>{question}</>;
}
