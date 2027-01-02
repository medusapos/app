import { Fragment, useContext, useRef, useState, type ReactNode } from 'react';
import { Platform, useWindowDimensions, View } from 'react-native';
import {
  Badge, Button, Dialog, DialogContent, DialogTitle, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Text,
} from '@tallyui/components';
import type { PrinterProfile } from '@tallyui/pos';
import { nativePrintHtml } from '../lib/native-print';
import { useOutboxOrders } from '../lib/outbox-context';
import { isPrintCancelled } from '../lib/print-failure';
import { usePrinterProfiles } from '../lib/printers';
import { SettingsFlatContext, SettingsGroup } from '../lib/settings-layout';
import { printReceiptPage, RECEIPT_TEMPLATES, receiptHtmlPage, sampleReceipt, saveReceiptTemplate, useReceiptPrinter, useReceiptTemplate, type ReceiptTemplateId } from '../lib/receipt-templates';
import { defaultStorage, type Session } from '../lib/session';
import { loadCachedSettings } from '../lib/store-settings';
import { PanelClose } from './panel-close';
import { FittedReceiptFrame, printerLabel, resolveReceiptPrinter } from './receipt-pickers';
import { SavedMark, useSavedMark } from './saved-mark';

type Template = (typeof RECEIPT_TEMPLATES)[number];
type PrintStatus = 'idle' | 'printing' | 'sent' | 'failed';

// Name, format, printer and Preview need about 630 px on one line. In a narrower window the actions go under the name.
const STACK_BREAKPOINT = 1024;

// The row's buttons come as children: the mark goes after them, so in a full row it is the mark that wraps, not a button.
function TemplatePrinterSelect({ session, template, printers, stacked, children }: { session: Session; template: Template; printers: PrinterProfile[]; stacked: boolean; children?: ReactNode }) {
  const { printerId, save } = useReceiptPrinter(defaultStorage(), session.baseUrl, template.id);
  const { mark, show } = useSavedMark();
  const { listed, printer: fits } = resolveReceiptPrinter(template.id, printers);
  const auto = `Auto — ${printerLabel(fits)}`;
  const chosen = listed.find((profile) => profile.id === printerId);
  const testID = `settings-receipt-template-${template.id}-printer`;
  // Against the stored id, not the shown one: Auto over a printer no longer listed still clears it.
  const choose = (id: string | null) => { if (id !== printerId) show(save(id)); };
  return <><View className={stacked ? 'w-56 max-w-full' : 'w-64 max-w-full'}>
    <Select value={{ value: chosen?.id ?? '', label: chosen ? printerLabel(chosen) : auto }} onValueChange={(option) => { if (option) choose(option.value || null); }}>
      <SelectTrigger testID={testID} accessibilityLabel={`Printer for ${template.name}`}><SelectValue placeholder="Printer" className="text-foreground" /></SelectTrigger>
      <SelectContent>
        <SelectItem testID={`${testID}-option-auto`} value="" label={auto}><Text>{auto}</Text></SelectItem>
        {listed.map((profile) => <SelectItem key={profile.id} testID={`${testID}-option-${profile.id}`} value={profile.id} label={printerLabel(profile)}>
          <Text>{printerLabel(profile)}</Text>
        </SelectItem>)}
      </SelectContent>
    </Select>
  </View>{children}{mark && <SavedMark name={`receipt-printer-${template.id}`} outcome={mark} />}</>;
}

// The till's own template. Gift is not offered: it is only ever picked for one sale.
const DEFAULT_TEMPLATES = RECEIPT_TEMPLATES.filter((template) => template.id !== 'gift');

function DefaultTemplateRow({ session, stacked }: { session: Session; stacked: boolean }) {
  const { templateId } = useReceiptTemplate(defaultStorage(), session.baseUrl);
  const { mark, show } = useSavedMark();
  const choose = (id: ReceiptTemplateId) => { if (id !== templateId) show(saveReceiptTemplate(defaultStorage(), session.baseUrl, id)); };
  const testID = 'settings-receipt-default-template';
  const select = <><View className={stacked ? 'w-56 max-w-full' : 'w-64 max-w-full'}>
    <Select value={{ value: templateId, label: DEFAULT_TEMPLATES.find((template) => template.id === templateId)!.name }}
      onValueChange={(option) => { if (option) choose(option.value as ReceiptTemplateId); }}>
      <SelectTrigger testID={testID} accessibilityLabel="Default template"><SelectValue placeholder="Template" className="text-foreground" /></SelectTrigger>
      <SelectContent>
        {DEFAULT_TEMPLATES.map(({ id, name }) => <SelectItem key={id} testID={`${testID}-option-${id}`} value={id} label={name}><Text>{name}</Text></SelectItem>)}
      </SelectContent>
    </Select>
  </View>{mark && <SavedMark name="receipt-template" outcome={mark} />}</>;
  return <>
    <View testID={`${testID}-row`} className="flex-row items-center gap-3 px-4 py-3">
      <View className="min-w-40 flex-1 gap-0.5">
        <Text className="max-w-full text-base font-medium text-foreground">Default template</Text>
        <Text className="text-sm text-muted-foreground">Each sale opens on this one. A template picked on the paid screen lasts for that sale.</Text>
      </View>
      {stacked ? null : select}
    </View>
    {stacked ? <View testID={`${testID}-actions`} className="flex-row flex-wrap items-center gap-3 px-4 pb-3">{select}</View> : null}
  </>;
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
    {printable ? <DefaultTemplateRow session={session} stacked={stacked} /> : null}
    {RECEIPT_TEMPLATES.map((template, index) => {
      const ruled = printable || index > 0;
      const badge = <Badge testID={`settings-receipt-template-${template.id}-format`} className="max-w-full" variant="secondary" label={template.tag} />;
      const buttons = <>
        {web && template.page ? <Button variant="outline" size="sm" testID={`settings-receipt-template-${template.id}-preview`}
          accessibilityLabel={`Preview ${template.name}`} onPress={() => open(template)}>
          <Text>Preview</Text>
        </Button> : null}
        {!web && printable && template.page ? <Button variant="outline" size="sm" testID={`settings-receipt-template-${template.id}-test-print`}
          accessibilityLabel={`Test print ${template.name}`} disabled={rowStatus[template.id] === 'printing'} onPress={() => rowTestPrint(template)}>
          <Text>Test print</Text>
        </Button> : null}
      </>;
      const actions = <>
        {stacked ? null : badge}
        {printable ? <TemplatePrinterSelect session={session} template={template} printers={printers} stacked={stacked}>{buttons}</TemplatePrinterSelect> :
          <Text testID={`settings-receipt-template-${template.id}-printer`} className="text-right text-sm text-foreground">
            Not available on this device
          </Text>}
      </>;
      const printed = rowStatus[template.id];
      return <Fragment key={template.id}>
        {flat && ruled ? <View testID={`settings-receipt-template-${template.id}-rule`} aria-hidden className="mx-4 border-t border-border" /> : null}
        <View testID={`settings-receipt-template-${template.id}`}
          className={`flex-row items-center gap-3 px-4 py-3 ${!flat && ruled ? 'border-t border-border' : ''}`}>
          <View className={stacked ? 'min-w-0 flex-1 flex-row flex-wrap items-center gap-2' : 'min-w-40 flex-1'}>
            <Text numberOfLines={stacked ? undefined : 1} className="max-w-full text-base font-medium text-foreground">{template.name}</Text>
            {stacked ? badge : null}
          </View>
          {stacked ? null : <View className="flex-row flex-wrap items-center justify-end gap-3 shrink">{actions}</View>}
        </View>
        {stacked ? <View testID={`settings-receipt-template-${template.id}-actions`}
          className="flex-row flex-wrap items-center gap-3 px-4 pb-3">{actions}</View> : null}
        {printed === 'sent' || printed === 'failed' ? <Text testID={`settings-receipt-template-${template.id}-print-status`}
          role={printed === 'failed' ? 'alert' : undefined}
          className={`px-4 pb-3 text-sm ${printed === 'sent' ? 'text-muted-foreground' : 'text-destructive'}`}>
          {printed === 'sent' ? 'Sent to Print dialog' : "Couldn't print. Try again."}</Text> : null}
      </Fragment>;
    })}
    <Dialog open={preview !== null} onOpenChange={(next) => { if (!next) close(); }}>
      {preview ? <DialogContent side="right" testID="receipt-template-preview" className="flex-col p-0">
        <View className="flex-row items-start justify-between gap-3 py-4 pl-4 pr-12">
          <View className="flex-1 gap-1">
            <DialogTitle className="text-lg font-semibold">{preview.template.name}</DialogTitle>
            <Text className="text-sm text-muted-foreground">Sample sale</Text>
          </View>
          <PanelClose label="Close panel" />
        </View>
        <View className="flex-1">
          {web ? <FittedReceiptFrame page={preview.page} title="Receipt preview" testID="receipt-template-preview-frame" /> : null}
        </View>
        <View className="gap-3 border-t border-border p-4">
          {status === 'sent' ? <Text testID="receipt-template-print-status" className="text-sm text-muted-foreground">Sent to Print dialog</Text>
            : status === 'failed' ? <Text role="alert" testID="receipt-template-print-status" className="text-sm text-destructive">Couldn't print. Try again.</Text>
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
