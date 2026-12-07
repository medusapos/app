import type { ReactNode } from 'react';
import { View } from 'react-native';
import { Text } from '@tallyui/components';
import type { CustomerTaxId } from '@tallyui/core';
import { receiptTaxIdLines } from '../lib/customer-tax-ids';

export function receiptTaxIdsFooter(taxIds: readonly CustomerTaxId[] | undefined): ReactNode | undefined {
  const lines = receiptTaxIdLines(taxIds);
  return lines.length ? <View testID="receipt-tax-ids">
    {lines.map((line, index) => <Text key={index} className="text-foreground">{line}</Text>)}
  </View> : undefined;
}
