import { useState, type ReactNode } from 'react';
import { Platform, ScrollView, View } from 'react-native';
import { IconButton, Text, Tooltip, TooltipContent, TooltipTrigger } from '@tallyui/components';
import {
  canZoomIn, canZoomOut, fittedZoomPercent, RECEIPT_ZOOM_BOX, RECEIPT_ZOOM_CONTROL, RECEIPT_ZOOM_SCALE,
  setReceiptZoom, stepReceiptZoom, useReceiptZoom,
} from '../lib/receipt-zoom';

// TallyUI's Receipt and ThermalPaidReceipt both use max-w-md.
const RECEIPT_COLUMN_WIDTH = 448;

export function ReceiptZoom({ children, frame }: { children: ReactNode; frame?: { scrollTestID?: string } }) {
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
    <View dataSet={{ print: RECEIPT_ZOOM_SCALE }} onLayout={({ nativeEvent: { layout } }) =>
      setNatural({ width: layout.width, height: layout.height })}
      style={scaled ? { width: Math.min(column, RECEIPT_COLUMN_WIDTH), transformOrigin: 'top left', transform: [{ scale }] } : undefined}>
      {children}
    </View>
  </View>;

  const control = <View testID="receipt-zoom-control" dataSet={{ print: RECEIPT_ZOOM_CONTROL }}
    className={`flex-row items-stretch overflow-hidden rounded-lg border border-border bg-background/95 ${frame ? 'absolute right-2 top-2 z-10' : 'self-end'}`}>
    <Tooltip>
      <TooltipTrigger asChild>
        <IconButton testID="receipt-zoom-out" accessibilityLabel="Zoom out" className="h-7 w-7" disabled={!canZoomOut(shown)}
          onPress={() => setReceiptZoom(stepReceiptZoom(shown, picked !== null, -1))}><Text>−</Text></IconButton>
      </TooltipTrigger>
      <TooltipContent><Text>Zoom out</Text></TooltipContent>
    </Tooltip>
    <View className="min-w-11 items-center justify-center border-x border-border px-2">
      <Text testID="receipt-zoom-percent" className="text-xs tabular-nums text-foreground">{shown}%</Text>
    </View>
    <Tooltip>
      <TooltipTrigger asChild>
        <IconButton testID="receipt-zoom-in" accessibilityLabel="Zoom in" className="h-7 w-7" disabled={!canZoomIn(shown)}
          onPress={() => setReceiptZoom(stepReceiptZoom(shown, picked !== null, 1))}><Text>+</Text></IconButton>
      </TooltipTrigger>
      <TooltipContent><Text>Zoom in</Text></TooltipContent>
    </Tooltip>
  </View>;

  const content = <View className="w-full" onLayout={({ nativeEvent }) => setColumn(nativeEvent.layout.width)}>
    {!frame && <View className="w-full max-w-md self-center">{control}</View>}
    {Platform.OS === 'web' ? <View dataSet={{ print: RECEIPT_ZOOM_BOX }} className="overflow-x-auto">{preview}</View>
      : <ScrollView horizontal dataSet={{ print: RECEIPT_ZOOM_BOX }} contentContainerStyle={{ flexDirection: 'column', width: scaled && scaledWidth > column ? scaledWidth : '100%' }}>
        {preview}
      </ScrollView>}
  </View>;
  if (!frame) return content;
  return <View dataSet={{ print: 'scroll' }} className="relative min-h-0 flex-1 rounded-md border border-border bg-muted">
    {control}
    <ScrollView testID={frame.scrollTestID} dataSet={{ print: 'scroll' }} className="min-h-0 flex-1" contentContainerClassName="p-3">
      {content}
    </ScrollView>
  </View>;
}
