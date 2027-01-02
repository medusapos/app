import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ActivityIndicator, Pressable, View, type TextInput } from 'react-native';
import { EntryKeypad, InputField, KEYPAD_CELLS, Text } from '@tallyui/components';
import type { ProductEditController } from '@tallyui/pos';
import { reservedUnits, type ProductAreaItem } from '../lib/products-area';
import { useSelectOnOpen } from '../lib/use-select-on-open';
import { noticeText } from './products-edit-price-cell';
import { STANDALONE_FIELD } from './standalone-field';
import { useKeypadEntry } from './use-keypad-entry';

const NOT_WHOLE = 'Enter a whole number of 0 or more.';
const are = (count: number, of = '') => `${count.toLocaleString()}${of} ${count === 1 ? 'is' : 'are'}`;

/** Edit the absolute count at the till location, starting from the store's snapshot rather than the catalogue row; on a keypad on the web. */
export function EditableStockCount({ row, edit, readOnly, offline }: {
  row: Extract<ProductAreaItem, { kind: 'variant' }>; edit: ProductEditController; readOnly: ReactNode;
  offline?: boolean;
}) {
  const { id } = row, target = edit.targetOf(row), cell = target ? edit.stateOf(target) : null;
  const snapshot = cell?.snapshot, stock = snapshot?.stockOnHand;
  // The row counts what can still be sold, the store what is in stock: they differ by the units reserved.
  const reserved = stock ? reservedUnits(row, stock.location?.id) : 0, onHand = (row.stockValue ?? 0) + reserved;
  const [text, setText] = useState(''), [error, setError] = useState<string>();
  const [focused, setFocused] = useState(false), [unread, setUnread] = useState(false);
  const [catalogue, setCatalogue] = useState({ snapshot, onHand, follow: false, phase: cell?.phase, old: false,
    sent: undefined as number | undefined, saved: undefined as number | undefined });
  const input = useRef<TextInput>(null), cancelling = useRef(false);
  const typed = useRef(false), told = useRef(false);
  const snapshotText = String(stock?.quantity ?? '');
  const notice = cell?.notice?.field === 'stockOnHand' ? cell.notice : null;
  const entry = useKeypadEntry<number>(cell?.phase, before => commit(before));
  useEffect(() => { if (!entry.draft) typed.current = false; }, [snapshot]);
  useEffect(() => { if (!entry.draft) { setText(snapshotText); setError(undefined); } }, [snapshot, snapshotText]);
  useEffect(() => {
    if (notice?.kind === 'refused' && !entry.draft) setText(snapshotText);
  }, [notice, snapshotText]);
  useEffect(() => {
    if (stock) setUnread(false);
    // Only the count's own read failed: the keypad goes with its number, so say so.
    else if (cell?.phase === 'open' && entry.draft) { setUnread(true); setFocused(false); setText(''); entry.close(true); }
  }, [cell?.phase, snapshot]);
  useSelectOnOpen(input, cell?.phase, text, snapshotText);
  if (snapshot !== catalogue.snapshot) {
    // Only a read can show the row's reserved units to be old: after the till's own save the row is just behind.
    const unsaved = [cell?.notice, ...(cell?.earlierNotices ?? [])].some(said => said?.field === 'stockOnHand');
    const saved = unsaved ? catalogue.saved : catalogue.sent ?? catalogue.saved;
    const next = { ...catalogue, snapshot, follow: false, phase: cell?.phase, sent: undefined };
    if (!stock) setCatalogue(next);
    else if (stock.quantity === saved && onHand === catalogue.onHand) setCatalogue({ ...next, saved });
    else setCatalogue({ ...next, onHand, saved: undefined, old: onHand !== stock.quantity });
  } else if (stock && !catalogue.follow && onHand !== catalogue.onHand) {
    setCatalogue({ ...catalogue, onHand, follow: onHand !== stock.quantity, old: false, sent: undefined, saved: undefined });
  } else if (cell?.phase !== catalogue.phase) setCatalogue({ ...catalogue, phase: cell?.phase, sent: cell?.phase === 'saving' ? catalogue.sent : undefined });
  const held = catalogue.old ? 0 : reserved;
  const changed = (now: string) =>
    setError(`The count changed to ${now} while this field was open. Press the field to read it again.`);
  const commit = (before?: number) => {
    if (!target || cell?.phase !== 'open' || !stock) return;
    const count = Number(text);
    if (!/^\d+$/.test(text.trim()) || !Number.isSafeInteger(count)) setError(NOT_WHOLE);
    else if (before !== undefined && stock.quantity !== null && count !== stock.quantity && (count === before || (reserved > 0 && !told.current))) {
      if (held) setError(`${stock.quantity - count === held ? `${count.toLocaleString()} is what can still be sold: ` : ''}${are(stock.quantity)} in stock and ${
        are(held, ' of them')} reserved. Press the field again to enter the number in stock.`);
      else changed(stock.quantity.toLocaleString());
    }
    else if (count === stock.quantity && typed.current && catalogue.follow) changed(onHand.toLocaleString());
    else {
      if (count !== stock.quantity) setCatalogue(now => ({ ...now, onHand, sent: count }));
      edit.commit(target, 'stockOnHand', count);
    }
  };
  const problem = error ?? (unread ? 'Could not read this count from the store. Nothing was saved.' : undefined);
  const alert = problem ? <Text role="alert" className="text-center text-xs text-destructive" testID={`product-edit-stock-error-${id}`}>{problem}</Text> : null;
  if (!target || !cell || (cell.phase === 'open' && !stock)) return unread ? <View className="w-full items-center gap-1">{readOnly}{alert}</View> : <>{readOnly}</>;
  const showText = cell.phase === 'saving' || (cell.phase === 'reading' && entry.draft) || (cell.phase === 'open' && (focused || error || notice || (!catalogue.follow && !reserved)));
  const inStock = catalogue.follow ? onHand : stock?.quantity ?? null;
  const resting = reserved && inStock !== null ? inStock - held : row.stockValue;
  const restText = resting?.toLocaleString() ?? row.stock;
  const restore = () => { typed.current = false; setText(snapshotText); setError(undefined); };
  const change = (next: string) => { typed.current = true; setText(next); setError(undefined); return true; };
  const label = `Stock of ${row.name}${row.attributes ? ` (${row.attributes})` : ''}`;
  const plain = offline && !focused && !entry.draft && (cell.phase === 'idle' || (cell.phase === 'open' && !error && !notice));
  return <View className="w-full items-center gap-1">
    {plain ? readOnly : KEYPAD_CELLS ? <EntryKeypad kind="count" testID={`product-edit-stockOnHand-${id}`} label={label} places={0}
      text={showText ? text : String(resting ?? '')} rest={showText ? text : restText} busy={cell.phase !== 'open'}
      className="w-full min-w-0 items-center rounded-md bg-background px-0 text-center"
      onOpen={() => {
        // An error that names the store's count has told the cashier, so typing over it is meant.
        if (!entry.draft && error !== NOT_WHOLE) told.current = !!error;
        entry.open(Number(error ? snapshotText : showText ? text : resting));
        setFocused(true); setUnread(false);
        edit.open(target, 'stockOnHand');
      }}
      onText={next => entry.type() && change(next)}
      onClose={discard => { setFocused(false); if (discard) restore(); entry.close(discard); }} />
    : <InputField testID={`product-edit-stockOnHand-${id}`} accessibilityLabel={label}
      inputMode="numeric"
      className={`w-full min-w-0 rounded-md border border-border bg-background px-0 py-1 text-center tabular-nums text-foreground ${STANDALONE_FIELD}`}
      value={showText ? text : restText} onFocus={() => { setFocused(true); edit.open(target, 'stockOnHand'); }}
      ref={input} onKeyPress={({ nativeEvent }) => {
        if (nativeEvent.key !== 'Escape' || cell.phase !== 'open') return;
        restore();
        cancelling.current = true;
        input.current?.blur();
        cancelling.current = false;
      }}
      onBlur={() => { setFocused(false); if (!cancelling.current) commit(); }} onSubmitEditing={() => commit()} onChangeText={next => { if (cell.phase === 'open') change(next); }} />}
    {cell.phase === 'reading' || cell.phase === 'saving' ? <ActivityIndicator size="small" testID={`product-edit-stock-busy-${id}`} /> : null}
    {cell.phase === 'open' && held > 0 && inStock !== null && (focused || error || notice) ? <Text
      className="text-center text-xs text-muted-foreground" testID={`product-edit-stock-reserved-${id}`}>
      {`${inStock.toLocaleString()} in stock, ${held.toLocaleString()} reserved`}</Text> : null}
    {alert}
    {notice ? <View role="alert" className="flex-row items-center justify-center gap-2" testID={`product-edit-stock-notice-${id}`}>
      <Text className="text-center text-xs">{noticeText(notice, fresh => fresh.stockOnHand?.quantity?.toLocaleString() ?? 'this value')}</Text>
      <Pressable role="button" accessibilityLabel="Dismiss" hitSlop={16}
        className="web:-my-3.5 web:min-h-11 web:min-w-11 items-center justify-center" onPress={() => edit.dismiss(target)}><Text className="text-xs text-primary">Dismiss</Text></Pressable>
    </View> : null}</View>;
}
