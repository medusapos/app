import { useState, type ReactNode } from 'react';
import { Platform, ScrollView, View } from 'react-native';
import { IconButton, Text } from '@tallyui/components';
import {
  canZoomIn, canZoomOut, fittedZoomPercent, RECEIPT_ZOOM_BOX, RECEIPT_ZOOM_CONTROL, RECEIPT_ZOOM_SCALE,
  setReceiptZoom, stepReceiptZoom, useReceiptZoom,
} from '../lib/receipt-zoom';

// TallyUI's Receipt and ThermalPaidReceipt both use max-w-md.
const RECEIPT_COLUMN_WIDTH = 448;

export function ReceiptZoom({ children }: { children: ReactNode }) {
  const picked = useReceiptZoom();
  const [column, setColumn] = useState(0);
  const [natural, setNatural] = useState({ width: 0, height: 0 });
  const shown = picked ?? fittedZoomPercent(column, natural.width);
  const scale = shown / 100;
  const scaled = scale !== 1 && column > 0 && natural.width > 0;
  const scaledWidth = natural.width * scale;
  const preview = <View dataSet={{ print: RECEIPT_ZOOM_BOX }} className={scaled ? undefined : 'w-full max-w-md self-center'} style={scaled ? {
    width: scaledWidth, height: natural.height * scale, overflow: 'hidden', alignSelf: scaledWidth <= column ? 'center' : 'flex-start',
  } : undefined}>
    <View dataSet={{ print: RECEIPT_ZOOM_SCALE }} className="web:min-w-min" onLayout={({ nativeEvent: { layout } }) =>
      setNatural({ width: layout.width, height: layout.height })}
      style={scaled ? { width: Math.min(column, RECEIPT_COLUMN_WIDTH), transformOrigin: 'top left', transform: [{ scale }] } : undefined}>
      {children}
    </View>
  </View>;

  return <View className="w-full"
    onLayout={({ nativeEvent }) => setColumn(nativeEvent.layout.width)}>
    <View testID="receipt-zoom-control" dataSet={{ print: RECEIPT_ZOOM_CONTROL }} className="w-full max-w-md self-center flex-row items-center justify-end">
      <IconButton testID="receipt-zoom-out" accessibilityLabel="Zoom out" className="h-11 w-11" disabled={!canZoomOut(shown)}
        onPress={() => setReceiptZoom(stepReceiptZoom(shown, picked !== null, -1))}><Text>−</Text></IconButton>
      <Text testID="receipt-zoom-percent">{shown}%</Text>
      <IconButton testID="receipt-zoom-in" accessibilityLabel="Zoom in" className="h-11 w-11" disabled={!canZoomIn(shown)}
        onPress={() => setReceiptZoom(stepReceiptZoom(shown, picked !== null, 1))}><Text>+</Text></IconButton>
    </View>
    {Platform.OS === 'web' ? <View dataSet={{ print: RECEIPT_ZOOM_BOX }} className="overflow-x-auto">{preview}</View>
      : <ScrollView horizontal dataSet={{ print: RECEIPT_ZOOM_BOX }} contentContainerStyle={{ flexDirection: 'column', width: scaled && scaledWidth > column ? scaledWidth : '100%' }}>
        {preview}
      </ScrollView>}
  </View>;
}
