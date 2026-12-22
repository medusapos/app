import { useMemo, type ReactNode } from 'react';
import { Platform, Text, View, type TextStyle } from 'react-native';
import {
  DEFAULT_RECEIPT_TEMPLATES, parseXml, receiptTemplateData, renderReceiptTemplate,
  type ReceiptData, type ReceiptPaper, type ThermalNode,
} from '@tallyui/pos';

const FONT_SIZE = 13;
const CHARACTER = 7.8;
const LINE_HEIGHT = FONT_SIZE * 1.4;

export function NativeThermalReceipt({ receipt, paper }: { receipt: ReceiptData; paper: ReceiptPaper }) {
  const template = useMemo(() => parseXml(renderReceiptTemplate(DEFAULT_RECEIPT_TEMPLATES[paper], receiptTemplateData(receipt))),
    [receipt, paper]);
  const style = {
    fontFamily: Platform.OS === 'ios' ? 'Courier New' : 'monospace',
    fontSize: FONT_SIZE, lineHeight: LINE_HEIGHT, color: '#000',
  };
  return <View testID="receipt-thermal-native" dataSet={{ receiptPaper: 'light' }} style={{
    width: template.paperWidth * CHARACTER + 24, alignSelf: 'center', backgroundColor: '#fff',
    paddingVertical: 16, paddingHorizontal: 12, overflow: 'hidden',
  }}>
    {receipt.awaitingStore === true && <Text allowFontScaling={false} style={style}>Awaiting store · not yet confirmed</Text>}
    {renderNodes(template.children, style)}
  </View>;
}

// Styles can surround a whole row as well as a word. Carry them through Views to the text they affect.
function renderNodes(nodes: ThermalNode[], style: TextStyle & { fontSize: number }): ReactNode {
  return nodes.map((node, key) => {
    switch (node.type) {
      case 'raw-text':
        return <Text key={key} allowFontScaling={false} style={style}>{node.value}</Text>;
      case 'text':
        return <Text key={key} allowFontScaling={false} style={style}>{renderNodes(node.children, style)}</Text>;
      case 'bold':
        return renderNodes(node.children, { ...style, fontWeight: 'bold' });
      case 'underline':
        return renderNodes(node.children, { ...style, textDecorationLine: 'underline' });
      case 'invert':
        return renderNodes(node.children, { ...style, backgroundColor: '#000', color: '#fff' });
      case 'size': {
        const fontSize = style.fontSize * node.width;
        return renderNodes(node.children, { ...style, fontSize, lineHeight: fontSize * 1.4 });
      }
      case 'align':
        return renderNodes(node.children, { ...style, textAlign: node.mode });
      case 'row':
        return <View key={key} style={{ flexDirection: 'row' }}>{renderNodes(node.children, style)}</View>;
      case 'col': {
        const fit = node.fit === 'content';
        const width = fit ? { paddingLeft: CHARACTER } : node.width === '*' ? { flex: 1 } : { width: node.width * CHARACTER };
        const column = { ...style, textAlign: node.align };
        return <Text key={key} allowFontScaling={false} numberOfLines={fit ? 1 : undefined} style={[column, width]}>
          {renderNodes(node.children, column)}
        </Text>;
      }
      case 'line':
      case 'cut': {
        const cut = node.type === 'cut';
        const rule = cut ? 'dashed' : node.style;
        if (rule === 'double') return <View key={key} style={{ marginVertical: 4, height: 3, borderTopWidth: 1, borderBottomWidth: 1, borderColor: '#000' }} />;
        // Clip a uniform border to its top edge so dashed and dotted borders work on iOS.
        return <View key={key} style={{ height: 1, overflow: 'hidden', marginVertical: cut ? 12 : 4 }}>
          <View style={{ height: 4, marginHorizontal: -1, borderWidth: 1, borderColor: cut ? '#ccc' : '#000',
            borderStyle: rule === 'single' ? 'solid' : rule }} />
        </View>;
      }
      case 'feed':
        return <View key={key} style={{ height: node.lines * LINE_HEIGHT }} />;
      case 'barcode':
      case 'qrcode':
        return node.value.trim() ? <Text key={key} allowFontScaling={false} style={[style, { textAlign: 'center', paddingVertical: 8 }]}>
          {node.value.trim()}
        </Text> : null;
      case 'drawer':
      case 'image':
        return null;
      case 'receipt':
        return renderNodes(node.children, style);
    }
  });
}
