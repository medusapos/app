import { useState, type ReactNode } from 'react';
import { Platform, ScrollView, View, type ViewStyle } from 'react-native';
import { IconButton, Text, Tooltip, TooltipContent, TooltipTrigger } from '@tallyui/components';
import {
  canZoomIn, canZoomOut, fittedZoomPercent, RECEIPT_ZOOM_BOX, RECEIPT_ZOOM_CONTROL, RECEIPT_ZOOM_SCALE,
  stepReceiptZoom,
} from '../lib/receipt-zoom';

// TallyUI's Receipt and ThermalPaidReceipt both use max-w-md.
const RECEIPT_COLUMN_WIDTH = 448;
// An enlarged preview's height follows the pane's width, so a classic scrollbar that came and went with the height would
// change the width back and forth. Its space is always kept (web only).
const STABLE_GUTTER = { scrollbarGutter: 'stable' } as ViewStyle;

// `enlarge`: until the cashier picks a size, a preview narrower than the pane grows to fill it.
export function ReceiptZoom({ children, frame, enlarge = false }: { children: ReactNode; frame?: { scrollTestID?: string }; enlarge?: boolean }) {
  const [picked, setPicked] = useState<number | null>(null);
  const [column, setColumn] = useState(0);
  const [natural, setNatural] = useState({ width: 0, height: 0 });
  const shown = picked ?? fittedZoomPercent(column, natural.width, enlarge);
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
          onPress={() => setPicked(stepReceiptZoom(shown, picked !== null, -1))}><Text>−</Text></IconButton>
      </TooltipTrigger>
      <TooltipContent><Text>Zoom out</Text></TooltipContent>
    </Tooltip>
    <View className="min-w-11 items-center justify-center border-x border-border px-2">
      <Text testID="receipt-zoom-percent" className="text-xs tabular-nums text-foreground">{shown}%</Text>
    </View>
    <Tooltip>
      <TooltipTrigger asChild>
        <IconButton testID="receipt-zoom-in" accessibilityLabel="Zoom in" className="h-7 w-7" disabled={!canZoomIn(shown)}
          onPress={() => setPicked(stepReceiptZoom(shown, picked !== null, 1))}><Text>+</Text></IconButton>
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
    <ScrollView testID={frame.scrollTestID} dataSet={{ print: 'scroll' }} className="min-h-0 flex-1" contentContainerClassName="p-3"
      style={enlarge && Platform.OS === 'web' ? STABLE_GUTTER : undefined}>
      {content}
    </ScrollView>
  </View>;
}
