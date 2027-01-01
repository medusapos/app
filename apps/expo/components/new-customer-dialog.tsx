import { useRef } from 'react';
import { Dialog, DialogContent, DialogTitle } from '@tallyui/components';
import type { Customer, CustomerInput, CustomerPatch } from '@tallyui/core';
import { CustomerAddLayout } from './customer-add-layout';
import { useDiscardQuestion } from './discard-question';
import { CustomerEditor } from './customer-editor';
import { saveNewCustomer } from '../lib/save-new-customer';

/** v2's cart "+" menu "Add new customer": v2's Add Customer form, the Customers screen's own, in a dialog. */
export function NewCustomerDialog({ open, onOpenChange, create, update, onSaved, onAdded, onUnauthorized, defaultCountry }: {
  defaultCountry?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  create: (input: CustomerInput) => Promise<Customer>;
  update?: (id: string, patch: CustomerPatch) => Promise<Customer>;
  onSaved: (customer: Customer) => void;
  /** Once per successful save of this opening, with the final customer, before the dialog closes. */
  onAdded?: (customer: Customer) => void;
  onUnauthorized: () => void;
}) {
  // A save belongs to the opening it started in: each opening gets its own `created` holder (the customer an earlier Save
  // created, so a retry patches it), and a save that settles after the dialog closed reports nothing and leaks nothing.
  const session = useRef<{ current: Customer | null } | null>(null);
  if (!open) session.current = null;
  else if (!session.current) session.current = { current: null };
  const { ask, question, onUnsavedChange } = useDiscardQuestion(open ? 'new' : undefined, 'customer-discard', () => onOpenChange(false), false);
  const cancel = () => ask('close');
  return <><Dialog open={open} onOpenChange={(next) => { if (next) onOpenChange(true); else cancel(); }}>
    <DialogContent testID="new-customer-dialog" className="max-h-[90%]">
      <DialogTitle>Add Customer</DialogTitle>
      {open && <CustomerEditor onUnsavedChange={onUnsavedChange} customer={null} onUnauthorized={onUnauthorized} defaultCountry={defaultCountry}
        layout={(parts) => <CustomerAddLayout {...parts} onCancel={cancel} />}
        saveLabel="Add Customer" optionalDetails save={async (values, billing, shipping, unanswered) => {
          const created = session.current!;
          const added = await saveNewCustomer({ create, update }, values, billing, shipping, created, (c) => { if (session.current === created) onSaved(c); }, unanswered);
          if (session.current !== created) return;
          onAdded?.(added);
          onOpenChange(false);
        }} />}
    </DialogContent>
  </Dialog>{question}</>;
}
