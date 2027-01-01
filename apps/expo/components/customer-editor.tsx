import { useEffect, useRef, useState, type ReactNode } from 'react';
import { View } from 'react-native';
import { Button, Combobox, ComboboxContent, ComboboxEmpty, ComboboxInput, ComboboxItem, ComboboxList, ComboboxTrigger,
  CustomerForm, InputField, PlusIcon, Text, type CustomerFormProps, type CustomerFormValues } from '@tallyui/components';
import { STANDALONE_FIELD } from './standalone-field';
import { ConnectorUnauthorizedError, CustomerServiceError, type Customer, type CustomerAddress } from '@tallyui/core';
import { billingAddress, billingChanged, billingCountryValid, billingFields, hasBilling, BillingNotSavedError,
  BILLING_COUNTRY_HINT, BILLING_LOAD_FAILED, BILLING_LOAD_FORBIDDEN, BILLING_NOT_SAVED, BILLING_SAVE_FORBIDDEN, SHIPPING_COUNTRY_HINT, type BillingFields } from '../lib/customer-billing';
import { COUNTRIES, countryName } from '../lib/countries';
import { EMAIL_SHAPE } from '../lib/email-shape';
import { LIMIT_MESSAGE } from '../lib/limited-fetch';
import { foldText as fold } from '../lib/search-words';
import { useNetworkOnline } from '../lib/use-network-online';

export const NETWORK_ERROR_TEXT = "Couldn't reach the store. Check the connection and try again.";
export const CUSTOMER_SAVE_UNANSWERED = "The store didn't answer in time, so this may already be saved. Save again to check.";
export const CUSTOMER_SAVE_FAILED = "Couldn't save the customer. Try again.";
/** TallyUI's own words for a refused customer search (`customers.error_forbidden`). */
export const CUSTOMER_SAVE_FORBIDDEN = "Your account isn't allowed to do this on this store. Ask the store owner.";
export const CUSTOMER_EMAIL_TAKEN = 'A customer with this email already exists. Find them with the customer search.';

/** Medusa's duplicate message: dev/medusa-store/node_modules/@medusajs/utils/dist/dal/mikro-orm/db-error-mapper.js:20-28. */
export function isCustomerEmailTaken(error: unknown): boolean {
  return error instanceof CustomerServiceError && error.code === 'invalid'
    && /^Customer with email: .+ already exists\.$/.test(error.message);
}

/** A 403: the session is good, but the account's role doesn't allow it, so trying again can't work. */
const isForbidden = (error: unknown) => error instanceof ConnectorUnauthorizedError && error.code === 'forbidden';
const isUnanswered = (error: unknown) => error instanceof CustomerServiceError
  && ((error.code === 'network' && error.message === LIMIT_MESSAGE)
    || (error.code === 'server' && error.status !== undefined && error.status >= 200 && error.status < 300));

type Addresses = { billing?: CustomerAddress; shipping?: CustomerAddress };
/** Shipping starts as "Same as billing" when there is none stored or its six fields match billing's. */
const shippingIsBilling = ({ billing, shipping }: Addresses) => !shipping || !billingChanged(billingFields(shipping), billing);
/** Which address blocks start open behind `optionalDetails`: a stored billing opens both, a stored shipping its own. */
const openBlocks = ({ billing, shipping }: Addresses) => {
  const billingOpen = hasBilling(billingFields(billing));
  return { billing: billingOpen, shipping: billingOpen || hasBilling(billingFields(shipping)) };
};

function differs<T extends object>(current: T, initial: T) {
  return (Object.keys(initial) as (keyof T)[]).some((key) => current[key] !== initial[key]);
}

export function CustomerEditor({ customer, save, onUnauthorized, loadAddresses, layout, saveLabel = 'Save customer',
  optionalDetails, taxIds, defaultCountry, onUnsavedChange }: {
  onUnsavedChange?: (rows: readonly string[]) => void;
  /** The store's country, filled into an address block the cashier adds. */
  defaultCountry?: string;
  taxIds?: CustomerFormProps['taxIds'];
  customer: Customer | null;
  /** `unanswered`: the values of this form's earlier Saves that the store may hold, as nobody knows how they ended. Left out when none. */
  save: (values: CustomerFormValues, billing: CustomerAddress | undefined, shipping: CustomerAddress | undefined, unanswered?: CustomerFormValues[]) => Promise<void>;
  onUnauthorized: () => void;
  /** Reads the stored billing and shipping addresses of `customer`; used only when `customer` is not null. */
  loadAddresses?: () => Promise<Addresses>;
  /** Places the editor's parts; without it they render in order: form, message, save. */
  layout?: (parts: { form: ReactNode; message: ReactNode; save: ReactNode }) => ReactNode;
  /** The save button's words; the new-customer forms (Customers screen and the cart's dialog) read v2's "Add Customer". */
  saveLabel?: string;
  /**
   * v2's Add Customer form: company and addresses start behind add buttons unless already stored.
   * Without it all three are always open (the cart's address dialog).
   */
  optionalDetails?: boolean;
}) {
  const [values, setValues] = useState<CustomerFormValues>({ firstName: customer?.firstName ?? '',
    lastName: customer?.lastName ?? '', email: customer?.email ?? '', phone: customer?.phone ?? '',
    company: customer?.company ?? '', address: '' });
  const [saving, setSaving] = useState(false);
  const [emailError, setEmailError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [stored, setStored] = useState(customer && !loadAddresses ? customer.billing : undefined);
  const [fields, setFields] = useState(() => billingFields(stored));
  const [storedShipping, setStoredShipping] = useState(customer && !loadAddresses ? customer.shipping : undefined);
  const [shippingFields, setShippingFields] = useState(() => billingFields(storedShipping));
  const [sameAsBilling, setSameAsBilling] = useState(() => shippingIsBilling({ billing: stored, shipping: storedShipping }));
  const [billingStatus, setBillingStatus] = useState(customer && loadAddresses ? 'loading' : 'ready');
  const [addressAttempt, setAddressAttempt] = useState(0);
  const addressesRefused = useRef(false);
  const [companyOpen, setCompanyOpen] = useState(() => !!customer?.company?.trim());
  const [open, setOpen] = useState(() => openBlocks({ billing: stored, shipping: storedShipping }));
  // The add button just pressed: a grid its press mounts takes the focus. Cleared after that render, so no later mount does.
  const added = useRef<'billing' | 'shipping' | null>(null);
  useEffect(() => { added.current = null; }, [open]);
  const initial = useRef({ values, fields, shippingFields, sameAsBilling });
  const unsaved = saving || differs(values, initial.current.values) || (billingStatus === 'ready' && (
    differs(fields, initial.current.fields) || differs(shippingFields, initial.current.shippingFields)
    || sameAsBilling !== initial.current.sameAsBilling));
  const report = useRef(onUnsavedChange);
  report.current = onUnsavedChange;
  useEffect(() => {
    report.current?.(unsaved ? ['customer'] : []);
  }, [unsaved]);
  const dirty = useRef(unsaved);
  dirty.current = unsaved;
  useEffect(() => () => { if (dirty.current) report.current?.([]); }, []);
  const countryValid = billingCountryValid(fields);
  const shippingCountryValid = sameAsBilling || billingCountryValid(shippingFields);
  useEffect(() => {
    if (!customer || !loadAddresses) return;
    setBillingStatus('loading');
    let live = true; // a load that settles after the editor closes changes nothing
    void loadAddresses().then((addresses) => {
      if (!live) return;
      setStored(addresses.billing);
      initial.current.fields = billingFields(addresses.billing);
      setFields(initial.current.fields);
      setStoredShipping(addresses.shipping);
      initial.current.shippingFields = billingFields(addresses.shipping);
      setShippingFields(initial.current.shippingFields);
      initial.current.sameAsBilling = shippingIsBilling(addresses);
      setSameAsBilling(initial.current.sameAsBilling);
      setOpen(openBlocks(addresses));
      setBillingStatus('ready');
    }, (error) => {
      if (!live) return;
      setBillingStatus(isForbidden(error) ? 'forbidden' : 'failed');
      addressesRefused.current = error instanceof ConnectorUnauthorizedError && error.code === 'unauthorized';
      if (addressesRefused.current) onUnauthorized();
    });
    return () => { live = false; };
  }, [customer?.id, addressAttempt]);
  const online = useNetworkOnline();
  const wasOnline = useRef(online);
  // When the network comes back, press Retry for addresses that couldn't load, unless the sign-in was refused.
  useEffect(() => {
    const returned = online && !wasOnline.current;
    wasOnline.current = online;
    if (returned && billingStatus === 'failed' && !addressesRefused.current) setAddressAttempt((previous) => previous + 1);
  }, [online]);
  const unanswered = useRef<({ values: CustomerFormValues } & Addresses)[]>([]);
  async function submit() {
    if (saving || !countryValid || !shippingCountryValid) return;
    if (!EMAIL_SHAPE.test(values.email.trim())) {
      setEmailError(values.email.trim() ? 'Invalid email address' : 'Enter an email address');
      return;
    }
    setSaving(true);
    setMessage(null);
    const sent: typeof unanswered.current[number] = { values };
    try {
      const namesBase = { ...(values.firstName.trim() ? { firstName: values.firstName.trim() } : {}),
        ...(values.lastName.trim() ? { lastName: values.lastName.trim() } : {}) };
      const billingWrite = customer ? billingStatus === 'ready' && billingChanged(fields, stored) : hasBilling(fields);
      const billingValue = billingAddress(fields, stored ?? namesBase);
      // Same as billing: with no stored shipping the billing address stands for both; otherwise shipping follows billing.
      sent.shipping = billingStatus !== 'ready' ? undefined
        : unanswered.current.some((earlier) => earlier.shipping) && (storedShipping || hasBilling(sameAsBilling ? fields : shippingFields))
          ? sameAsBilling ? billingValue : billingAddress(shippingFields, storedShipping ?? namesBase)
        : sameAsBilling ? (storedShipping && (billingWrite || billingChanged(fields, storedShipping)) ? billingValue : undefined)
          : (customer ? billingChanged(shippingFields, storedShipping) : hasBilling(shippingFields))
            ? billingAddress(shippingFields, storedShipping ?? namesBase) : undefined;
      sent.billing = billingWrite || (unanswered.current.some((earlier) => earlier.billing) && (stored || hasBilling(fields))) ? billingValue : undefined;
      await save(values, sent.billing, sent.shipping, ...(unanswered.current.length ? [unanswered.current.map((earlier) => earlier.values)] : []));
    } catch (error) {
      const cause = error instanceof BillingNotSavedError ? error.cause : error;
      if (isUnanswered(cause) || (cause instanceof CustomerServiceError && cause.code === 'network')) unanswered.current.push(sent);
      if (error instanceof BillingNotSavedError) {
        setMessage(isUnanswered(error.cause) ? CUSTOMER_SAVE_UNANSWERED : isForbidden(error.cause) ? BILLING_SAVE_FORBIDDEN : BILLING_NOT_SAVED);
        if (error.cause instanceof ConnectorUnauthorizedError && error.cause.code === 'unauthorized') onUnauthorized();
      } else if (error instanceof ConnectorUnauthorizedError && error.code === 'unauthorized') onUnauthorized();
      else if (isForbidden(error)) setMessage(CUSTOMER_SAVE_FORBIDDEN);
      else if (isCustomerEmailTaken(error)) setEmailError(CUSTOMER_EMAIL_TAKEN);
      else if (error instanceof CustomerServiceError && error.code === 'invalid') setMessage(error.message);
      else if (isUnanswered(error)) setMessage(CUSTOMER_SAVE_UNANSWERED);
      else if (error instanceof CustomerServiceError && error.code === 'network') setMessage(NETWORK_ERROR_TEXT);
      else setMessage(CUSTOMER_SAVE_FAILED);
    } finally {
      setSaving(false);
    }
  }
  const addressError = billingStatus === 'forbidden' ? <Text role="alert" className="text-sm text-muted-foreground">{BILLING_LOAD_FORBIDDEN}</Text>
    : billingStatus === 'failed' && <>
    <Text role="alert" className="text-sm text-muted-foreground">{BILLING_LOAD_FAILED}</Text>
    <Button variant="outline" className="self-start" testID="customer-addresses-retry" onPress={() => setAddressAttempt(addressAttempt + 1)}>
      <Text>Retry</Text>
    </Button>
  </>;
  const form = <>
    <CustomerForm values={values} emailError={emailError ?? undefined} onChangeField={(field, value) => {
      setValues((current) => ({ ...current, [field]: value }));
      if (field === 'email') setEmailError(null);
    }}
      showAddress={false} showCompany={!optionalDetails || companyOpen} taxIds={taxIds} />
    {optionalDetails && <View className="gap-3 px-4 pt-4">
      <Text className="text-sm font-medium text-muted-foreground">Addresses and other optional details</Text>
      {addressError}
    </View>}
    {(!optionalDetails || open.billing) && <View className="gap-3 p-4">
      <Text className="text-sm font-medium text-foreground">Billing address</Text>
      <AddressGrid fields={fields} disabled={billingStatus !== 'ready'} countryTestID="customer-billing-country"
        autoFocus={added.current === 'billing'}
        onChange={(field, value) => setFields((current) => ({ ...current, [field]: value }))} />
      {!optionalDetails && addressError}
      {!countryValid && <Text className="text-sm text-destructive">{BILLING_COUNTRY_HINT}</Text>}
    </View>}
    {(!optionalDetails || open.shipping) && <View className="gap-3 p-4">
      <Text className="text-sm font-medium text-foreground">Shipping address</Text>
      {sameAsBilling ? <>
        <Text className="text-sm text-muted-foreground">Same as billing</Text>
        <Button variant="outline" className="self-start" testID="customer-shipping-different"
          disabled={billingStatus !== 'ready'} onPress={() => setSameAsBilling(false)}>
          <Text>Use a different address</Text>
        </Button>
      </> : <>
        <AddressGrid fields={shippingFields} disabled={billingStatus !== 'ready'} labelPrefix="Shipping"
          countryTestID="customer-shipping-country"
          autoFocus={added.current === 'shipping'}
          onChange={(field, value) => setShippingFields((current) => ({ ...current, [field]: value }))} />
        {!shippingCountryValid && <Text className="text-sm text-destructive">{SHIPPING_COUNTRY_HINT}</Text>}
        <Button variant="link" className="self-start" testID="customer-shipping-same"
          disabled={billingStatus !== 'ready'} onPress={() => setSameAsBilling(true)}>
          <Text>Same as billing</Text>
        </Button>
      </>}
    </View>}
    {optionalDetails && !(companyOpen && open.billing && open.shipping) && <View className="flex-row flex-wrap gap-2 px-4 pb-4">
      {!companyOpen && <Button variant="outline" testID="customer-add-company" onPress={() => setCompanyOpen(true)}>
        <View className="text-foreground"><PlusIcon size={14} /></View>
        <Text>Company</Text>
      </Button>}
      {([['billing', 'Billing Address'], ['shipping', 'Shipping Address']] as const).filter(([block]) => !open[block])
        .map(([block, label]) => <Button key={block} variant="outline" testID={`customer-add-${block}`}
          disabled={billingStatus !== 'ready'} onPress={() => {
            const country = defaultCountry && /^[a-z]{2}$/i.test(defaultCountry) ? defaultCountry.toUpperCase() : '';
            if (block === 'billing' && country && !fields.country) {
              initial.current.fields = { ...initial.current.fields, country };
              setFields({ ...fields, country });
            }
            // Shipping added with no billing on screen opens its own fields: there is no billing to be the same as.
            if (block === 'shipping' && !open.billing) {
              if (sameAsBilling === initial.current.sameAsBilling) {
                initial.current.sameAsBilling = false;
                setSameAsBilling(false);
              }
              if (country && !shippingFields.country) {
                initial.current.shippingFields = { ...initial.current.shippingFields, country };
                setShippingFields({ ...shippingFields, country });
              }
            }
            added.current = block;
            setOpen((current) => ({ ...current, [block]: true }));
          }}>
          <View className="text-foreground"><PlusIcon size={14} /></View>
          <Text>{label}</Text>
        </Button>)}
    </View>}
  </>;
  const shown = message ? <Text accessibilityRole="alert" className="text-sm text-destructive">{message}</Text> : null;
  const saveButton = <Button testID="customer-save" disabled={saving || !countryValid || !shippingCountryValid}
    onPress={submit}>
    <Text>{saving ? 'Saving…' : saveLabel}</Text>
  </Button>;
  return layout ? <>{layout({ form, message: shown, save: saveButton })}</> : <>{form}{shown}{saveButton}</>;
}

/**
 * The address inputs, in rows. With `labelPrefix` (e.g. "Shipping") each input's accessibility label starts with it,
 * so two grids on one form stay apart; the visible labels are the same. `countryTestID` prefixes the picker's testIDs.
 */
function AddressGrid({ fields, onChange, disabled, labelPrefix, countryTestID, autoFocus }: { fields: BillingFields; autoFocus: boolean;
  onChange: (field: keyof BillingFields, value: string) => void; disabled: boolean; labelPrefix?: string; countryTestID: string }) {
  const named = (label: string) => labelPrefix ? `${labelPrefix} ${label.toLowerCase()}` : label;
  return <>{([[['address1', 'Address line 1']], [['address2', 'Address line 2']],
    [['city', 'City'], ['state', 'State / province']], [['postcode', 'Postal code'], ['country', 'Country']]] as const
  ).map((row) => <View key={row[0][0]} className="flex-row gap-3">
    {row.map(([field, label]) => <View key={field} className="flex-1 gap-1">
      <Text className="text-xs font-medium text-muted-foreground">{label}</Text>
      {field === 'country'
        ? <CountryPicker value={fields.country} disabled={disabled} testID={countryTestID} accessibilityLabel={named(label)}
          onChange={(country) => onChange('country', country)} />
        : <InputField accessibilityLabel={named(label)} value={fields[field]} editable={!disabled}
          autoFocus={autoFocus && field === 'address1'}
          onChangeText={(value) => onChange(field, value)}
          className={`rounded-lg border border-border bg-card px-3 py-2 text-sm text-foreground ${STANDALONE_FIELD}`}
          placeholderTextColorClassName="accent-muted-foreground" />}
    </View>)}
  </View>)}</>;
}

/** Countries whose code is the query (those first) or whose name or a word of it starts with it, accent-blind. */
function countryMatches(query: string) {
  const q = fold(query.trim());
  return COUNTRIES.filter(({ code, name }) => code.toLowerCase() === q
    || [fold(name), ...fold(name).split(/[\s\-()[\],'’]+/)].some((part) => q !== '' && part.startsWith(q)))
    .sort((a, b) => Number(b.code.toLowerCase() === q) - Number(a.code.toLowerCase() === q));
}

/** v2's Country combobox: TallyUI's Combobox, composed as its AddressFields' PartPicker (not exported).
 * The value is the stored code; a code missing from the list shows as it is. */
function CountryPicker({ value, disabled, onChange, testID, accessibilityLabel }: { value: string; disabled: boolean;
  onChange: (code: string) => void; testID: string; accessibilityLabel: string }) {
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState(false);
  const onOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) setSearch('');
  };
  const picked = value ? { value, label: countryName(value) ?? value } : undefined;
  const matches = search ? countryMatches(search) : COUNTRIES;
  return <Combobox open={open} onOpenChange={onOpenChange} value={picked} onValueChange={(next) => onChange(next?.value ?? '')}
    searchValue={search} onSearchValueChange={setSearch}>
    <ComboboxTrigger testID={testID} accessibilityLabel={accessibilityLabel} disabled={disabled} accessibilityState={{ disabled }}
      className={`rounded-lg border-border ${STANDALONE_FIELD} ${disabled ? 'opacity-50' : ''}`}>
      <Text className={`text-sm ${picked ? 'text-foreground' : 'text-muted-foreground'}`}>{picked?.label ?? 'Select a country'}</Text>
    </ComboboxTrigger>
    <ComboboxContent>
      <View className="border-b border-border px-2 py-1.5"><ComboboxInput testID={`${testID}-search`}
        accessibilityLabel={`${accessibilityLabel} search`} placeholder="Search countries" onSubmitEditing={() => {
          if (!search || !matches[0]) return;
          onChange(matches[0].code);
          onOpenChange(false);
        }} /></View>
      <ComboboxList testID={`${testID}-matches`}>
        {picked && !search && <ComboboxItem testID={`${testID}-none`} value="" label="No country">
          <Text className="text-sm text-popover-foreground">No country</Text></ComboboxItem>}
        {matches.map(({ code, name }) => <ComboboxItem key={code} testID={`${testID}-${code}`} value={code} label={name}>
          <Text className="text-sm text-popover-foreground">{name}</Text></ComboboxItem>)}
        {matches.length ? null : <ComboboxEmpty />}
      </ComboboxList>
    </ComboboxContent>
  </Combobox>;
}
