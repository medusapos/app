import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ActivityIndicator, Pressable, View, type TextInput } from 'react-native';
import { formatMoney as cataloguePrice, minorUnitDigits, useFormatMoney, useMoneyFormat, type ProductEditSnapshot } from '@tallyui/core';
import { EntryKeypad, InputField, KEYPAD_CELLS, parsePrice, Text } from '@tallyui/components';
import { STANDALONE_FIELD } from './standalone-field';
import type { ProductEditController, ProductEditNotice } from '@tallyui/pos';
import { useCatalogueSnapshot } from '../lib/catalogue-snapshot';
import type { ProductAreaItem } from '../lib/products-area';
import { useSelectOnOpen } from '../lib/use-select-on-open';
import { useKeypadEntry } from './use-keypad-entry';

/** Minor units as input text: no grouping, the currency's places, in the store's decimal separator ('.' without one). */
function inputText(amount: number, currency: string, separator = '.'): string {
  const digits = minorUnitDigits(currency);
  const text = String(Math.abs(amount)).padStart(digits + 1, '0');
  return (amount < 0 ? '-' : '') + (digits ? `${text.slice(0, -digits)}${separator}${text.slice(-digits)}` : text);
}

/** The notice line's text; `value` is the snapshot's base price as money. */
export function noticeText(notice: ProductEditNotice, value: (snapshot: ProductEditSnapshot) => string): string {
  switch (notice.kind) {
    case 'conflict': return `The store has changed this to ${value(notice.snapshot)}. Nothing was saved.`;
    case 'already': return `The store already has ${value(notice.snapshot)}.`;
    case 'refused':
      if (notice.code === 'forbidden') return 'This store does not let you edit products.';
      if (notice.code === 'not_found') return 'This product is no longer in the store.';
      return 'The store refused this value. Nothing was saved.';
    case 'read_failed': return 'Could not read this product from the store.';
    case 'unconfirmed': return 'The store did not confirm the change. Check it in the store before trying again.';
  }
}

/**
 * A variant row's Regular price as an input (row 78), modelled on TallyUI's EditablePriceCell for `basePrice`: the row's
 * price while idle, the store's fresh amount once read; a blur or Enter writes the base price through the controller.
 * On the web, as in v2, the cell is a button that opens a keypad, and closing the keypad is the blur.
 * `readOnly` is the plain cell, shown when the row has no edit target.
 */
export function EditableRegularPrice({ row, edit, readOnly, offline }: {
  row: Extract<ProductAreaItem, { kind: 'variant' }>; edit: ProductEditController; readOnly: ReactNode;
  offline?: boolean;
}) {
  const { id, regularPrice, onSale } = row;
  const formatMoney = useFormatMoney();
  const format = useMoneyFormat();
  const target = edit.targetOf(row);
  const cell = target ? edit.stateOf(target) : null;
  const snapshot = cell?.snapshot;
  const price = snapshot?.basePrice;
  const input = useRef<TextInput>(null), cancelling = useRef(false);
  const typed = useRef(false);
  const separator = format?.decimalSeparator || '.';
  const snapshotText = price ? inputText(price.amount, price.currency, separator) : '';
  // Before the first read the row's own currency is all there is.
  const currency = useCatalogueSnapshot()?.currency ?? '';
  const [text, setText] = useState('');
  const [error, setError] = useState<string>();
  const [focused, setFocused] = useState(false);
  const [catalogue, setCatalogue] = useState({ snapshot, regularPrice, follow: false });
  const notice = cell?.notice?.field === 'basePrice' ? cell.notice : null;
  const entry = useKeypadEntry<string>(cell?.phase, (before) => commit(before));
  useEffect(() => { if (!entry.draft) typed.current = false; }, [snapshot]);
  useEffect(() => {
    if (entry.draft) return;
    setText(snapshotText);
    setError(undefined);
  }, [snapshot, format, snapshotText]);
  useEffect(() => {
    if (notice?.kind === 'refused' && !entry.draft) setText(snapshotText);
  }, [notice, snapshotText]);
  useSelectOnOpen(input, cell?.phase, text, snapshotText);

  if (snapshot !== catalogue.snapshot) {
    setCatalogue({ snapshot, regularPrice, follow: false });
  } else if (price && !catalogue.follow && regularPrice !== catalogue.regularPrice) {
    // Keep the input's formatting when the catalogue catches up to the saved amount.
    setCatalogue({ snapshot, regularPrice, follow: regularPrice !== cataloguePrice(price) });
  }
  if (!target || !cell) return <>{readOnly}</>;
  const showText = cell.phase === 'saving' || (cell.phase === 'reading' && entry.draft) || (cell.phase === 'open' && (focused || error || notice || !catalogue.follow));
  const changed = (now: string) =>
    setError(`The price changed to ${now} while this field was open. Press the field to read it again.`);
  const commit = (before?: string) => {
    if (cell.phase !== 'open' || !price) return;
    const amount = parsePrice(text, price.currency, format);
    if (typeof amount === 'string') setError(amount);
    else if (before !== undefined && amount !== price.amount
      && (before === cataloguePrice({ ...price, amount }) || parsePrice(before, price.currency, format) === amount)) changed(value(snapshot));
    else if (amount === price.amount && typed.current && catalogue.follow) changed(regularPrice);
    else edit.commit(target, 'basePrice', amount);
  };
  const value = (fresh: ProductEditSnapshot) => {
    const money = fresh.basePrice && { amount: fresh.basePrice.amount, currency: fresh.basePrice.currency };
    return money ? formatMoney(money) ?? inputText(money.amount, money.currency) : 'this value';
  };
  const restore = () => {
    typed.current = false;
    setText(snapshotText);
    setError(undefined);
  };
  const change = (next: string) => {
    typed.current = true;
    setText(next);
    setError(undefined);
    return true;
  };
  const figure = showText ? text : regularPrice;
  // A closed keypad cell reads as money, like the other rows. `figure` stays what `entry.open` compares.
  const rest = cell.phase === 'open' && snapshot && price && !focused && !error && !notice && !catalogue.follow ? value(snapshot) : figure;
  const digits = regularPrice.replace(/\D/g, '');
  const label = `Regular price of ${row.name}${row.attributes ? ` (${row.attributes})` : ''}`;
  const look = (box: boolean) => `border ${box ? 'border-border bg-background' : 'border-transparent bg-transparent'} px-2 py-1`;
  const boxed = focused || cell.phase === 'reading' || cell.phase === 'saving';
  // Offline a closed, settled cell is the plain one. An open cell's message is about the figure in its field, so that field stays.
  const plain = offline && !focused && !entry.draft && (cell.phase === 'idle' || (cell.phase === 'open' && !error && !notice));
  return <View className="items-end gap-1">
    {cell.phase === 'open' && !price ? <>
      {readOnly}
      <Text className="text-xs text-muted-foreground" testID={`product-edit-locked-${id}`}>Not editable from the till.</Text>
    </> : plain ? readOnly : KEYPAD_CELLS ? <EntryKeypad kind="price" testID={`product-edit-basePrice-${id}`} label={label}
      text={showText || !currency || !digits ? text : inputText(Number(digits), currency, separator)} rest={rest}
      places={minorUnitDigits(price?.currency ?? currency)} separator={separator} busy={cell.phase !== 'open'}
      className={`mx-0 w-full min-w-0 ${look(boxed)}`} textClassName={onSale ? 'text-muted-foreground' : undefined}
      onOpen={() => { entry.open(error ? snapshotText : figure); setFocused(true); edit.open(target, 'basePrice'); }}
      onText={(next) => entry.type() && change(next)}
      onClose={(discard) => { setFocused(false); if (discard) restore(); entry.close(discard); }} />
    : <InputField testID={`product-edit-basePrice-${id}`} accessibilityLabel={label}
      inputMode="decimal"
      className={`w-full min-w-0 rounded-md ${look(boxed)} text-right tabular-nums ${onSale ? 'text-muted-foreground' : 'text-foreground'} ${STANDALONE_FIELD}`}
      value={figure}
      ref={input} onKeyPress={({ nativeEvent }) => {
        if (nativeEvent.key !== 'Escape' || cell.phase !== 'open') return;
        restore();
        cancelling.current = true;
        input.current?.blur();
        cancelling.current = false;
      }}
      onFocus={() => { setFocused(true); edit.open(target, 'basePrice'); }}
      onBlur={() => { setFocused(false); if (!cancelling.current) commit(); }} onSubmitEditing={() => commit()}
      onChangeText={(next) => { if (cell.phase === 'open') change(next); }} />}
    {cell.phase === 'reading' || cell.phase === 'saving' ? <ActivityIndicator size="small" testID={`product-edit-busy-${id}`} /> : null}
    {error ? <Text role="alert" className="text-xs text-destructive" testID={`product-edit-error-${id}`}>{error}</Text> : null}
    {notice ? <View role="alert" className="flex-row items-center gap-2" testID={`product-edit-notice-${id}`}>
      <Text className="text-xs">{noticeText(notice, value)}</Text>
      <Pressable role="button" accessibilityLabel="Dismiss" hitSlop={16}
        className="web:-my-3.5 web:min-h-11 web:min-w-11 items-center justify-center" onPress={() => edit.dismiss(target)}>
        <Text className="text-xs text-primary">Dismiss</Text>
      </Pressable>
    </View> : null}
  </View>;
}
