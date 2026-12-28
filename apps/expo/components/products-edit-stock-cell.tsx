import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ActivityIndicator, Pressable, View, type TextInput } from 'react-native';
import { InputField, Text } from '@tallyui/components';
import type { ProductEditController } from '@tallyui/pos';
import type { ProductAreaItem } from '../lib/products-area';
import { useSelectOnOpen } from '../lib/use-select-on-open';
import { noticeText } from './products-edit-price-cell';
import { STANDALONE_FIELD } from './standalone-field';

/** Edit the absolute count at the till location, starting from the store's snapshot rather than the catalogue row. */
export function EditableStockCount({ row, edit, readOnly }: {
  row: Extract<ProductAreaItem, { kind: 'variant' }>; edit: ProductEditController; readOnly: ReactNode;
}) {
  const { id } = row, target = edit.targetOf(row), cell = target ? edit.stateOf(target) : null;
  const snapshot = cell?.snapshot, stock = snapshot?.stockOnHand;
  const [text, setText] = useState(''), [error, setError] = useState<string>();
  const [focused, setFocused] = useState(false);
  const [catalogue, setCatalogue] = useState({ snapshot, stock: row.stock, follow: false });
  const input = useRef<TextInput>(null), cancelling = useRef(false);
  const typed = useRef(false);
  const snapshotText = String(stock?.quantity ?? '');
  const notice = cell?.notice?.field === 'stockOnHand' ? cell.notice : null;
  useEffect(() => { typed.current = false; }, [snapshot]);
  useEffect(() => { setText(snapshotText); setError(undefined); }, [snapshot, snapshotText]);
  useEffect(() => {
    if (notice?.kind === 'refused') setText(snapshotText);
  }, [notice, snapshotText]);
  useSelectOnOpen(input, cell?.phase, text, snapshotText);
  if (snapshot !== catalogue.snapshot) {
    setCatalogue({ snapshot, stock: row.stock, follow: false });
  } else if (stock && !catalogue.follow && row.stock !== catalogue.stock) {
    setCatalogue({ snapshot, stock: row.stock, follow: row.stockValue !== stock.quantity });
  }
  if (!target || !cell || (cell.phase === 'open' && !stock)) return <>{readOnly}</>;
  const showText = cell.phase === 'saving' || (cell.phase === 'open' && (focused || error || notice || !catalogue.follow));
  const commit = () => {
    if (cell.phase !== 'open' || !stock) return;
    const count = Number(text);
    if (!/^\d+$/.test(text.trim()) || !Number.isSafeInteger(count)) setError('Enter a whole number of 0 or more.');
    else if (count === stock.quantity && typed.current && catalogue.follow) {
      setError(`The count changed to ${row.stock} while this field was open. Press the field to read it again.`);
    }
    else edit.commit(target, 'stockOnHand', count);
  };
  return <View className="w-full items-center gap-1">
    <InputField testID={`product-edit-stockOnHand-${id}`} accessibilityLabel={`Stock of ${row.name}${row.attributes ? ` (${row.attributes})` : ''}`}
      inputMode="numeric"
      className={`w-full min-w-0 rounded-md border border-border bg-background px-2 py-1 text-center tabular-nums text-foreground ${STANDALONE_FIELD}`}
      value={showText ? text : row.stock} onFocus={() => { setFocused(true); edit.open(target, 'stockOnHand'); }}
      ref={input} onKeyPress={({ nativeEvent }) => {
        if (nativeEvent.key !== 'Escape' || cell.phase !== 'open') return;
        typed.current = false;
        setText(snapshotText);
        setError(undefined);
        cancelling.current = true;
        input.current?.blur();
        cancelling.current = false;
      }}
      onBlur={() => { setFocused(false); if (!cancelling.current) commit(); }} onSubmitEditing={commit} onChangeText={next => { if (cell.phase === 'open') { typed.current = true; setText(next); setError(undefined); } }} />
    {cell.phase === 'reading' || cell.phase === 'saving' ? <ActivityIndicator size="small" testID={`product-edit-stock-busy-${id}`} /> : null}
    {error ? <Text role="alert" className="text-center text-xs text-destructive" testID={`product-edit-stock-error-${id}`}>{error}</Text> : null}
    {notice ? <View role="alert" className="flex-row items-center justify-center gap-2" testID={`product-edit-stock-notice-${id}`}>
      <Text className="text-center text-xs">{noticeText(notice, fresh => fresh.stockOnHand?.quantity?.toLocaleString() ?? 'this value')}</Text>
      <Pressable role="button" accessibilityLabel="Dismiss" hitSlop={16}
        className="web:-my-3.5 web:min-h-11 web:min-w-11 items-center justify-center" onPress={() => edit.dismiss(target)}><Text className="text-xs text-primary">Dismiss</Text></Pressable>
    </View> : null}</View>;
}
