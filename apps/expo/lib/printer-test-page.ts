import { encodeThermalTemplate, type PrinterProfile } from '@tallyui/pos';

/** WCPOS v2's diagnostic page without the raster logo. */
export function printerTestPageBytes(profile: PrinterProfile, date: string): Uint8Array {
  const columns = profile.columns ?? 42;
  const ruler = Array.from({ length: columns }, (_, i) => (i + 1) % 10).join('');
  const template = `<receipt paper-width="${columns}">
  <align mode="center">
    <bold><text>MedusaPOS</text></bold>
    <text>Printer Diagnostic</text>
  </align>
  <feed lines="1" />
  <line />
  <row><col width="12">Printer</col><col width="*" align="right">{{printerName}}</col></row>
  <row><col width="12">Width</col><col width="*" align="right">${columns} columns</col></row>
  <row><col width="12">Date</col><col width="*" align="right">{{date}}</col></row>
  <line style="dashed" />
  <text>1 COLUMN RULER</text>
  <text>${ruler}</text>
  <text>Must end flush right.</text>
  <line style="dashed" />
  <text>2 QR CODE</text>
  <align mode="center"><qrcode size="4">https://medusapos.com</qrcode></align>
  <text>Scan it: opens medusapos.com</text>
  <line style="dashed" />
  <text>3 BARCODE CODE128</text>
  <align mode="center"><barcode type="code128" height="60">MEDUSAPOS-TEST</barcode></align>
  <text>4 BARCODE EAN-13</text>
  <align mode="center"><barcode type="ean13" height="60">5901234123457</barcode></align>
  <text>Both must scan, and</text>
  <text>print their digits.</text>
  <line style="dashed" />
  <text>5 TEXT STYLES</text>
  <text>Normal</text>
  <bold><text>Bold</text></bold>
  <underline><text>Underline</text></underline>
  <invert><text>Inverted</text></invert>
  <size width="2" height="2"><text>Double</text></size>
  <line style="dashed" />
  <text>6 ALIGNMENT</text>
  <align mode="left"><text>Left</text></align>
  <align mode="center"><text>Centre</text></align>
  <align mode="right"><text>Right</text></align>
  <row><col width="*">Row left</col><col width="12" align="right">Row right</col></row>
  <line style="dashed" />
  <text>7 CHARACTERS</text>
  <text>àéîöü ñ ç ß åøæ</text>
  <text>£ € ¥ ¢ ° ½</text>
  <text>Garbled? Set the code</text>
  <text>page for this printer.</text>
  <line />
  <align mode="center">
    <text>Any blank or garbled</text>
    <text>section above is a</text>
    <text>capability this printer</text>
    <text>did not print.</text>
  </align>
  <feed lines="3" />
  <cut />
</receipt>`;
  return encodeThermalTemplate(template, { printerName: profile.name, date }, {
    columns, language: profile.language, codePage: profile.codePage, cut: profile.autoCut, openDrawer: false,
  });
}
