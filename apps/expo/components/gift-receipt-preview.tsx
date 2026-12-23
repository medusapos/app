import { StyleSheet, Text, View } from 'react-native';
import type { ReceiptData } from '@tallyui/pos';
import { giftReceiptData, GIFT_RECEIPT_RETURN_POLICY } from '../lib/receipt-templates';

export function GiftReceiptPreview({ receipt }: { receipt: ReceiptData }) {
  const gift = giftReceiptData(receipt);
  return <View testID="gift-receipt" dataSet={{ receiptPaper: 'light' }} style={styles.paper}>
    {receipt.awaitingStore === true ? <Text style={styles.body}>Awaiting store · not yet confirmed</Text> : null}
    <Text style={styles.store}>{gift.storeName}</Text>
    {gift.addressLines.map((line, index) => <Text key={index} style={[styles.small, styles.address]}>{line}</Text>)}
    <View style={styles.heading}>
      <View style={styles.rule} />
      <Text style={styles.title}>Gift Receipt</Text>
      <View style={styles.rule} />
    </View>
    <View style={styles.details}>
      <Text style={styles.small}>Order <Text style={styles.value}>#{gift.orderNumber}</Text></Text>
      <Text style={styles.small}>Date <Text style={styles.value}>{gift.date}</Text></Text>
      {gift.cashier ? <Text style={styles.small}>{gift.cashierLabel} <Text style={styles.value}>{gift.cashier}</Text></Text> : null}
      {gift.customer ? <Text style={styles.small}>Customer <Text style={styles.value}>{gift.customer}</Text></Text> : null}
    </View>
    <View style={[styles.row, styles.header]}>
      <Text style={[styles.label, styles.item]}>Item</Text>
      <Text style={[styles.label, styles.sku]}>SKU</Text>
      <Text style={[styles.label, styles.qty]}>Qty</Text>
    </View>
    {gift.lines.map((line, index) => <View key={index} style={styles.row}>
      <View style={styles.item}>
        <Text style={styles.body}>{line.name}</Text>
        {line.options.map(({ text }) => <Text key={text} style={styles.small}>{text}</Text>)}
      </View>
      <Text style={[styles.small, styles.sku]}>{line.sku}</Text>
      <Text style={[styles.body, styles.qty]}>{line.qty}</Text>
    </View>)}
    {gift.note ? <View style={styles.message}>
      <Text style={styles.label}>A message for you</Text>
      <Text style={styles.note}>{gift.note}</Text>
    </View> : null}
    <View style={styles.footer}>
      <Text style={styles.small}>{GIFT_RECEIPT_RETURN_POLICY}</Text>
      <Text testID="gift-receipt-foot" numberOfLines={1} style={styles.small}>{`#${gift.orderNumber}${gift.day ? ` · ${gift.day}` : ''}`}</Text>
    </View>
  </View>;
}

const styles = StyleSheet.create({
  paper: { backgroundColor: 'white', padding: 20 },
  body: { color: '#111', fontSize: 13, lineHeight: 20 },
  store: { color: '#111', fontSize: 20, fontWeight: '600', textAlign: 'center' },
  small: { color: '#4b4b4b', fontSize: 11, lineHeight: 17 },
  address: { textAlign: 'center', marginTop: 2 },
  heading: { flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: 18, marginBottom: 4 },
  rule: { flex: 1, borderTopWidth: 1, borderColor: '#111' },
  title: { color: '#111', fontSize: 11, fontWeight: '600', letterSpacing: 3, textTransform: 'uppercase' },
  details: { flexDirection: 'row', flexWrap: 'wrap', rowGap: 4, columnGap: 14, paddingVertical: 10 },
  value: { color: '#111', fontWeight: 'bold' },
  row: { flexDirection: 'row', gap: 8, paddingVertical: 6, borderBottomWidth: 1, borderColor: '#e5e5e5' },
  header: { marginTop: 8, borderTopWidth: 1.5, borderColor: '#111' },
  label: { color: '#6b6b6b', fontSize: 10, fontWeight: '600', textTransform: 'uppercase', letterSpacing: 1.6 },
  item: { flex: 2 },
  sku: { flex: 1 },
  qty: { minWidth: 28, textAlign: 'right', fontVariant: ['tabular-nums'] },
  message: { marginTop: 16, paddingLeft: 10, borderLeftWidth: 3, borderColor: '#111', gap: 4 },
  note: { color: '#111', fontStyle: 'italic', lineHeight: 21 },
  footer: { marginTop: 20, paddingTop: 10, borderTopWidth: 1, borderColor: '#111', gap: 4 },
});
