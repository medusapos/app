import { Fragment, useContext, useRef, useState } from 'react';
import { Platform, useWindowDimensions, View } from 'react-native';
import {
  Badge, Button, Dialog, DialogClose, DialogContent, DialogTitle, IconButton, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Text, XIcon,
} from '@tallyui/components';
import type { PrinterProfile } from '@tallyui/pos';
import { nativePrintHtml } from '../lib/native-print';
import { useOutboxOrders } from '../lib/outbox-context';
import { isPrintCancelled } from '../lib/print-failure';
import { usePrinterProfiles } from '../lib/printers';
import { SettingsFlatContext, SettingsGroup } from '../lib/settings-layout';
import { printReceiptPage, RECEIPT_TEMPLATES, receiptHtmlPage, sampleReceipt, useReceiptPrinter } from '../lib/receipt-templates';
import { defaultStorage, type Session } from '../lib/session';
import { loadCachedSettings } from '../lib/store-settings';
import { FittedReceiptFrame, printerLabel, receiptPrintersFor } from './receipt-pickers';

type Template = (typeof RECEIPT_TEMPLATES)[number];
type PrintStatus = 'idle' | 'printing' | 'sent' | 'failed';

// Name, format, printer and Preview need about 630 px on one line. In a narrower window the actions go under the name.
const STACK_BREAKPOINT = 1024;

function TemplatePrinterSelect({ session, template, printers, stacked }: { session: Session; template: Template; printers: PrinterProfile[]; stacked: boolean }) {
  const { printerId, save } = useReceiptPrinter(defaultStorage(), session.baseUrl, template.id);
  const listed = receiptPrintersFor(template.id, printers);
  const printer = listed.find((profile) => profile.id === printerId) ?? listed.find((profile) => profile.connectionType === 'system');
  if (!printer) return null;
  const testID = `settings-receipt-template-${template.id}-printer`;
  return <View className={stacked ? 'w-56 max-w-full' : 'w-64 max-w-full'}>
    <Select value={{ value: printer.id, label: printerLabel(printer) }} onValueChange={(option) => { if (option) save(option.value); }}>
      <SelectTrigger testID={testID} accessibilityLabel={`Printer for ${template.name}`}><SelectValue placeholder="Printer" /></SelectTrigger>
      <SelectContent>
        {listed.map((profile) => <SelectItem key={profile.id} testID={`${testID}-option-${profile.id}`} value={profile.id} label={printerLabel(profile)}>
          <Text>{printerLabel(profile)}</Text>
        </SelectItem>)}
      </SelectContent>
    </Select>
  </View>;
}

// v2's Settings › Printing "Receipt templates": each template, its format and the printer it goes to.
export function ReceiptTemplatesGroup({ session }: { session: Session }) {
  const printers = usePrinterProfiles(useOutboxOrders());
  const web = Platform.OS === 'web';
  // A native till prints through the OS print dialog, but has no preview frame: Test print sits on the row there.
  const printable = web || nativePrintHtml !== undefined;
  const [rowStatus, setRowStatus] = useState<Record<string, PrintStatus>>({});
  const stacked = useWindowDimensions().width < STACK_BREAKPOINT;
  const flat = useContext(SettingsFlatContext);
  const [preview, setPreview] = useState<{ template: Template; page: string } | null>(null);
  const [status, setStatus] = useState<PrintStatus>('idle');
  // Each opening is its own; a print still pending from an earlier opening never shows its outcome here.
  const opening = useRef(0);
  const samplePage = (template: Template) => {
    const settings = loadCachedSettings(defaultStorage(), session.baseUrl);
    const store = settings
      ? { name: settings.storeName, address: settings.location.receiptAddress ?? settings.location.addressLine, currency: settings.currency }
      : { name: 'Your store', currency: 'USD' };
    return receiptHtmlPage(template.id, sampleReceipt(store));
  };
  const open = (template: Template) => {
    const page = samplePage(template);
    if (!page) return;
    opening.current += 1;
    setStatus('idle');
    setPreview({ template, page });
  };
  const rowTestPrint = (template: Template) => {
    if (rowStatus[template.id] === 'printing') return;
    const page = samplePage(template);
    if (!page) return;
    const settle = (next: PrintStatus) => setRowStatus((current) => ({ ...current, [template.id]: next }));
    settle('printing');
    printReceiptPage(page).then(() => settle('sent'), (error: unknown) => settle(isPrintCancelled(error) ? 'idle' : 'failed'));
  };
  const close = () => {
    opening.current += 1;
    setStatus('idle');
    setPreview(null);
  };
  const testPrint = (page: string) => {
    const mine = opening.current;
    setStatus('printing');
    printReceiptPage(page).then(
      () => { if (opening.current === mine) setStatus('sent'); },
      () => { if (opening.current === mine) setStatus('failed'); },
    );
  };
  return <SettingsGroup divider title="Receipt templates" testID="settings-receipt-templates"
    description="Choose which printer each template prints to.">
    {RECEIPT_TEMPLATES.map((template, index) => {
      const badge = <Badge testID={`settings-receipt-template-${template.id}-format`} className="max-w-full" variant="secondary" label={template.tag} />;
      const actions = <>
        {stacked ? null : badge}
        {printable ? <TemplatePrinterSelect session={session} template={template} printers={printers} stacked={stacked} /> :
          <Text testID={`settings-receipt-template-${template.id}-printer`} className="text-right text-sm text-foreground">
            Not available on this device
          </Text>}
        {web && template.page ? <Button variant="outline" size="sm" testID={`settings-receipt-template-${template.id}-preview`}
          accessibilityLabel={`Preview ${template.name}`} onPress={() => open(template)}>
          <Text>Preview</Text>
        </Button> : null}
        {!web && printable && template.page ? <Button variant="outline" size="sm" testID={`settings-receipt-template-${template.id}-test-print`}
          accessibilityLabel={`Test print ${template.name}`} disabled={rowStatus[template.id] === 'printing'} onPress={() => rowTestPrint(template)}>
          <Text>Test print</Text>
        </Button> : null}
      </>;
      const printed = rowStatus[template.id];
      return <Fragment key={template.id}>
        {flat && index > 0 ? <View testID={`settings-receipt-template-${template.id}-rule`} aria-hidden className="mx-4 border-t border-border" /> : null}
        <View testID={`settings-receipt-template-${template.id}`}
          className={`flex-row items-center gap-3 px-4 py-3 ${!flat && index > 0 ? 'border-t border-border' : ''}`}>
          <View className={stacked ? 'min-w-0 flex-1 flex-row flex-wrap items-center gap-2' : 'min-w-40 flex-1'}>
            <Text numberOfLines={stacked ? undefined : 1} className="max-w-full text-base font-medium text-foreground">{template.name}</Text>
            {stacked ? badge : null}
          </View>
          {stacked ? null : <View className="flex-row flex-wrap items-center justify-end gap-3 shrink">{actions}</View>}
        </View>
        {stacked ? <View testID={`settings-receipt-template-${template.id}-actions`}
          className="flex-row flex-wrap items-center gap-3 px-4 pb-3">{actions}</View> : null}
        {printed === 'sent' || printed === 'failed' ? <Text testID={`settings-receipt-template-${template.id}-print-status`}
          className={`px-4 pb-3 text-sm ${printed === 'sent' ? 'text-muted-foreground' : 'text-destructive'}`}>
          {printed === 'sent' ? 'Sent to Print dialog' : "Couldn't print. Try again."}</Text> : null}
      </Fragment>;
    })}
    <Dialog open={preview !== null} onOpenChange={(next) => { if (!next) close(); }}>
      {preview ? <DialogContent side="right" testID="receipt-template-preview" className="flex-col p-0">
        <View className="flex-row items-start justify-between gap-3 p-4">
          <View className="flex-1 gap-1">
            <DialogTitle className="text-lg font-semibold">{preview.template.name}</DialogTitle>
            <Text className="text-sm text-muted-foreground">Sample sale</Text>
          </View>
          <DialogClose asChild>
            <IconButton variant="ghost" size="sm" accessibilityLabel="Close panel"><XIcon size={16} /></IconButton>
          </DialogClose>
        </View>
        <View className="flex-1">
          {web ? <FittedReceiptFrame page={preview.page} title="Receipt preview" testID="receipt-template-preview-frame" /> : null}
        </View>
        <View className="gap-3 border-t border-border p-4">
          {status === 'sent' ? <Text testID="receipt-template-print-status" className="text-sm text-muted-foreground">Sent to Print dialog</Text>
            : status === 'failed' ? <Text testID="receipt-template-print-status" className="text-sm text-destructive">Couldn't print. Try again.</Text>
              : null}
          <View className="flex-row flex-wrap gap-2">
            <Button testID="receipt-template-test-print" disabled={status === 'printing'} onPress={() => testPrint(preview.page)}>
              <Text>Test print</Text>
            </Button>
            <Button variant="outline" testID="receipt-template-close" onPress={close}><Text>Close</Text></Button>
          </View>
        </View>
      </DialogContent> : null}
    </Dialog>
  </SettingsGroup>;
}
