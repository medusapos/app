import { Fragment, useCallback, useContext, useRef, useState } from 'react';
import { Platform, ScrollView, useWindowDimensions, View } from 'react-native';
import { Circle, Line, Path, Rect } from 'react-native-svg';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
  Badge, Button, createSvgIcon, Dialog, DialogContent, DialogTitle, DropdownMenu, DropdownMenuContent, DropdownMenuItem,
  DropdownMenuSeparator, DropdownMenuTrigger, EmptyState, ExternalLinkIcon, FeaturedIcon, I18nProvider, IconButton, InfoCircleIcon, Loader, Notice, PlusIcon, PrinterForm, PrinterIcon, Text, ToneDisc, TrashIcon, usePointer, type PrinterFormDraft, type PrinterFormProps,
} from '@tallyui/components';
import { SettingsFlatContext, SettingsGroup } from '../lib/settings-layout';
import { PrintError, type PrinterProfile } from '@tallyui/pos';
import { copyText } from '../lib/copy-text';
import { nativePrintHtml } from '../lib/native-print';
import { useOutboxOrders } from '../lib/outbox-context';
import { isPrintCancelled, PRINT_FAILED, testPrintFailureText } from '../lib/print-failure';
import { findPrinters, localNetworkPermission, type PrinterSearch } from '../lib/printer-discovery';
import { BUILT_IN_PRINTER, deletePrinter, printerAcknowledgesJob, printerDraftRefusal, PRINTER_REFUSALS, printerProfilesOf, printerTestPage, printerWebEndpoint, printTestPage, savePrinter, usePrinterProfilesRead } from '../lib/printers';
import { defaultStorage, type Session } from '../lib/session';
import { buildPrinterSetupReport } from '../lib/setup-report';
import { loadCachedSettings } from '../lib/store-settings';
import { openDrawerOn, printDiagnosticPage, printTestReceipt } from '../lib/thermal-printing';
import { version } from '../package.json';
import { PanelClose } from './panel-close';
import { RefundProcessedToast, useRefundProcessedToast } from './refund-processed-toast';

type PrintStatus = 'idle' | 'printing' | 'sent' | 'failed';
const PHONE_BREAKPOINT = 600;

// WCPOS v2's printer field and switch names.
const PRINTER_FORM_RESOURCES = {
  en: {
    'printer_form.address': 'IP Address',
    'printer_form.paper_width': 'Paper width',
    'printer_form.receipt_language': 'Receipt language',
    'printer_form.auto_cut': 'Auto-cut paper',
    'printer_form.open_cash_drawer': 'Auto-open cash drawer',
    'printer_form.set_as_default': 'Set as default',
    'printer_form.no_printers_found': 'No network printers found. Make sure the printer is on the same network, or enter its IP address manually.',
    // An edit saves as you go: its Close button, and what a write that fails says.
    'printer_form.not_saved': 'Not saved',
    'common.close': 'Close',
  },
};

const MoreVerticalIcon = createSvgIcon('MoreVerticalIcon', () => <>
  <Circle cx={12} cy={5} r={1} /><Circle cx={12} cy={12} r={1} /><Circle cx={12} cy={19} r={1} /></>);
const PencilIcon = createSvgIcon('PencilIcon', () => <>
  <Path d="M17 3a2.85 2.85 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" /><Path d="m15 5 4 4" /></>);
const MonitorIcon = createSvgIcon('MonitorIcon', () => <>
  <Rect x={2} y={3} width={20} height={14} rx={2} /><Line x1={8} y1={21} x2={16} y2={21} /><Line x1={12} y1={17} x2={12} y2={21} />
</>);
// Why Find Printers could not really look.
const DISCOVER_NOTICES = {
  denied: "This browser can't reach your network. Allow local network access for this site in the browser's settings, then search again.",
  unsupported: "This browser can't search the network from a secure page. Use Chrome or Edge, or enter the printer's IP address.",
};
const DRAWER_FAILED = "Couldn't open the drawer. Check the printer's address and that it is on.";

// MedusaPOS's receipt printer page, which v2's "Having trouble?" link opens (pinned by medusapos/web#308).
export const PRINTER_GUIDE_URL = 'https://medusapos.com/docs/receipt-printers';

function openPrinterGuide(): void {
  if (Platform.OS === 'web') window.open(PRINTER_GUIDE_URL, '_blank', 'noopener,noreferrer');
  else void import('expo-linking').then((Linking) => Linking.openURL(PRINTER_GUIDE_URL))
    .catch((error) => console.warn('Failed to open printer guide URL:', error));
}

// A network printer's second line: address and port, then make and drawer hint.
const networkLine = (profile: PrinterProfile) => [
  profile.port ? `${profile.address}:${profile.port}` : profile.address,
  profile.vendor === 'epson' ? 'Epson' : profile.vendor === 'star' ? 'Star' : null,
  profile.autoOpenDrawer ? 'Opens cash drawer' : null].filter(Boolean).join(' · ');

// v2's Settings › Printing "Printers": the print dialog built in, and on the web and iOS v2's "+ Add printer" for an
// Epson or Star network printer; Android says network printers are not available yet (desk ruling 2026-12-09, A2).
// Receipts still go through the print dialog; a network printer opens the cash drawer.
export function PrintersGroup({ session }: { session: Session }) {
  const flat = useContext(SettingsFlatContext);
  const phone = useWindowDimensions().width < PHONE_BREAKPOINT;
  const finePointer = usePointer() === 'fine';
  const web = Platform.OS === 'web';
  const networkable = web || Platform.OS === 'ios';
  const android = Platform.OS === 'android';
  // The built-in print dialog: the browser's on the web, the OS print dialog on a native till.
  const dialog = web || nativePrintHtml !== undefined;
  const orders = useOutboxOrders();
  const collection = orders ? printerProfilesOf(orders) : undefined;
  const { profiles, reading } = usePrinterProfilesRead(orders);
  const [status, setStatus] = useState<Record<string, PrintStatus>>({});
  // Why each printer's last Test print failed, as its row and its setup report say it.
  const [failures, setFailures] = useState<Record<string, string | undefined>>({});
  const toast = useRefundProcessedToast('settings-test-print-toast');
  const [reportStatus, setReportStatus] = useState<Record<string, string | undefined>>({});
  const pending = useRef(new Set<string>());
  const [editing, setEditing] = useState<{ printer?: PrinterProfile; saved?: PrinterFormDraft } | null>(null);
  const focusDone = useCallback((button: View | null) => {
    if (web && button) (button as unknown as HTMLElement).focus({ preventScroll: true });
  }, [web]);
  const [formTest, setFormTest] = useState<{ status: PrintStatus; message: string; page?: string; tested?: PrinterFormDraft; copied?: string } | null>(null);
  const testPages = useRef(0);
  const formPending = useRef(new Set<'test' | 'drawer'>());
  // What formPending holds, for the buttons' loaders.
  const [formBusy, setFormBusy] = useState({ test: false, drawer: false });
  const [searchReason, setSearchReason] = useState<PrinterSearch['reason']>();
  // An earlier action or opening must not overwrite the current form status.
  const opening = useRef(0);
  const [deleting, setDeleting] = useState<PrinterProfile | null>(null);
  const store = () => {
    const settings = loadCachedSettings(defaultStorage(), session.baseUrl);
    return settings ? { name: settings.storeName, address: settings.location.receiptAddress ?? settings.location.addressLine, currency: settings.currency }
      : { name: 'Your store', currency: 'USD' };
  };
  // Only the web says how the copy went; a native till opens its share sheet.
  const copySetupReport = (printer: PrinterProfile, lastTest: Parameters<typeof buildPrinterSetupReport>[0]['lastTest'], say: (message: string) => void) => {
    const report = buildPrinterSetupReport({ app: { version, platform: Platform.OS }, printer, lastTest });
    const feedback = (message: string) => { if (web) say(message); };
    copyText(report).then(() => feedback('Setup report copied.'), () => feedback("Couldn't copy the report."));
  };
  const copyReport = (printer: PrinterProfile) => {
    const result = status[printer.id];
    copySetupReport(printer, result === 'sent' || result === 'failed'
        ? { status: result, message: result === 'sent' ? `Sent to ${printer.name}` : failures[printer.id] ?? PRINT_FAILED } : null,
    (message) => setReportStatus((current) => ({ ...current, [printer.id]: message })));
  };
  const testPrint = (profile: PrinterProfile) => {
    if (pending.current.has(profile.id)) return;
    pending.current.add(profile.id);
    toast.clear();
    setReportStatus((current) => ({ ...current, [profile.id]: undefined }));
    const settle = (next: PrintStatus, failure?: string) => {
      pending.current.delete(profile.id);
      setFailures((current) => ({ ...current, [profile.id]: failure }));
      setStatus((current) => ({ ...current, [profile.id]: next }));
    };
    setStatus((current) => ({ ...current, [profile.id]: 'printing' }));
    setFailures((current) => ({ ...current, [profile.id]: undefined }));
    const printed = profile.connectionType === 'system'
      ? printTestPage(profile, printerTestPage({ printerName: profile.name, storeName: store().name }))
      : printTestReceipt(profile, store());
    printed.then(() => {
      settle('sent');
      toast.show(`${printerAcknowledgesJob(profile) ? 'Printed on' : 'Sent to'} ${profile.name}`);
    }, (error: unknown) => {
      const system = profile.connectionType === 'system';
      if (!web && system && isPrintCancelled(error)) settle('idle');
      else settle('failed', system ? PRINT_FAILED : testPrintFailureText(error));
    });
  };
  const showForm = (next: typeof editing) => {
    opening.current += 1; formPending.current = new Set(); testPages.current = 0;
    setFormBusy({ test: false, drawer: false }); setFormTest(null); setSearchReason(undefined); setEditing(next);
  };
  const openForm = (printer?: PrinterProfile) => showForm({ printer });
  const closeForm = () => showForm(null);
  const save = async (draft: PrinterFormDraft) => {
    if (!collection) return PRINTER_REFUSALS.failed;
    const refused = await savePrinter(collection, draft);
    if (refused === null) setEditing((current) => current && current === editing ? { saved: draft } : current);
    return refused;
  };
  // v2 saves an existing printer's edits as they are made. The id is the opened printer's: the form's last write can land after the sheet closes.
  const autosaveTo = ({ id }: PrinterProfile) => (draft: PrinterFormDraft) =>
    collection ? savePrinter(collection, draft, id) : PRINTER_REFUSALS.failed;
  const runFormAction = (kind: 'test' | 'drawer', draft: PrinterFormDraft, send: (profile: PrinterProfile) => Promise<void>, success: string) => {
    const actions = formPending.current;
    if (actions.has(kind)) return;
    toast.clear();
    const mine = ++opening.current;
    const refusal = printerDraftRefusal({ ...draft, autoOpenDrawer: false });
    if (refusal) return setFormTest({ status: 'failed', message: refusal });
    actions.add(kind);
    setFormBusy((current) => ({ ...current, [kind]: true }));
    setFormTest({ status: 'printing', message: kind === 'test' ? `Sending to ${draft.name}…` : 'Opening the drawer…' });
    const settle = (status: PrintStatus, message: string, tested?: PrinterFormDraft) => {
      actions.delete(kind);
      if (actions !== formPending.current) return;
      setFormBusy((current) => ({ ...current, [kind]: false }));
      // A later drawer action can own the status while this page still counts.
      const page = kind === 'test' && status === 'sent'
        ? `Test page ${++testPages.current} · ${draft.columns ?? 42} characters per line` : undefined;
      if (opening.current === mine) setFormTest({ status, message, page, tested });
      if (opening.current === mine && kind === 'drawer' && status === 'sent') toast.show(message);
    };
    const unsent = (error: unknown) => error instanceof PrintError && error.code === 'unsupported';
    const failure = (error: unknown) => unsent(error)
      ? draft.connectionType === 'system' ? PRINTER_REFUSALS.system : PRINTER_REFUSALS.vendor
      : kind === 'test' ? testPrintFailureText(error) : DRAWER_FAILED;
    send({ ...draft, id: 'draft' }).then(() => settle('sent', success), (error: unknown) => settle('failed', failure(error), kind === 'test' && !unsent(error) ? draft : undefined));
  };
  const copyFormReport = (tested: PrinterFormDraft, message: string) => {
    const mine = opening.current;
    copySetupReport({ ...tested, id: 'draft' }, { status: 'failed', message }, (copied) => { if (opening.current === mine) setFormTest((current) => current && { ...current, copied }); });
  };
  const formHelp = { label: 'Having trouble?', onPress: openPrinterGuide, primary: true, testID: 'printer-form-test-status-help' };
  // The form aborts `signal` on Stop, on a new search and when it goes: closed, saved or the page left.
  const discover: PrinterFormProps['onDiscover'] = async (_connection, { signal, onProgress }) => {
    setSearchReason(undefined);
    const { printers, reason } = await findPrinters({ secure: window.location.protocol === 'https:', fetch, permission: localNetworkPermission, signal, onProgress });
    if (!signal.aborted) setSearchReason(reason);
    return printers;
  };
  const formTestPrint = (draft: PrinterFormDraft) => runFormAction('test', draft, (profile) => printDiagnosticPage(profile, new Date().toLocaleString()), `Sent to ${draft.name}`);
  const formOpenDrawer = (draft: PrinterFormDraft) => runFormAction('drawer', draft, openDrawerOn, 'Cash drawer opened');
  const remove = (profile: PrinterProfile) => {
    setDeleting(null);
    if (collection) deletePrinter(collection, profile.id).catch((error: unknown) => console.warn('Could not delete the printer:', error));
  };
  const setDefault = async (profile: PrinterProfile) => {
    if (!collection) return;
    try {
      const refusal = await savePrinter(collection, { ...profile, isDefault: true }, profile.id);
      if (refusal !== null) console.warn('Could not set the default printer:', refusal);
    } catch (error) { console.warn('Could not set the default printer:', error); }
  };
  const networkRows = profiles.filter((profile) => !profile.isBuiltIn && profile.connectionType === 'network');
  const canAddPrinter = networkable && collection && !reading;
  // An empty collection also uses the built-in constant. Only a stored profile enables guidance.
  const noNetworkPrinters = networkRows.length === 0 && profiles[0] !== BUILT_IN_PRINTER;
  const defaultProfile = profiles.find((profile) => !profile.isBuiltIn && profile.isDefault) ?? profiles.find((profile) => profile.isBuiltIn);
  return <SettingsGroup title="Printers" testID="settings-printers" description="Devices receipts can be sent to.">
    {!reading && profiles.map((profile, index) => {
      const id = `settings-printer-${profile.id}`;
      const network = networkable && !profile.isBuiltIn && profile.connectionType === 'network';
      const printable = (dialog && profile.connectionType === 'system') || network;
      const subtitle = profile.isBuiltIn ? 'Print dialog · built-in' : profile.connectionType === 'network' ? networkLine(profile) : undefined;
      const badge = profile === defaultProfile ? <Badge variant="secondary" label="Default" testID={`${id}-default`} /> : null;
      const actions =
          <View className={`flex-row flex-wrap items-center justify-end gap-3${phone ? '' : ' max-w-[65%]'}`}>
            {phone ? null : badge}
            {printable ? <Button variant="outline" size="sm" testID={`${id}-test-print`} accessibilityLabel={`Test print ${profile.name}`}
              disabled={status[profile.id] === 'printing'} onPress={() => testPrint(profile)}>
              {status[profile.id] === 'printing' ? <Loader size="sm" testID={`${id}-test-print-loading`} /> : null}
              <Text>Test print</Text>
            </Button> : <Text testID={`${id}-status`} className="text-right text-sm text-muted-foreground">
              {android && profile.connectionType === 'network' ? 'Not available on Android yet' : 'Not available on this device'}
            </Text>}
            {network ? <Button variant="outline" size="sm" testID={`${id}-edit`} accessibilityLabel={`Edit ${profile.name}`} onPress={() => openForm(profile)}>
              <View className="text-foreground"><PencilIcon size={16} /></View><Text>Edit</Text>
            </Button> : null}
            {network || (!phone && networkable && networkRows.length > 0) ? <View className="w-9">{network && <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <IconButton size="sm" testID={`${id}-menu`} accessibilityLabel={`More actions for ${profile.name}`}>
                  <View className="text-muted-foreground"><MoreVerticalIcon size={16} /></View>
                </IconButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem testID={`${id}-copy-report`} className="gap-2" onPress={() => copyReport(profile)}>
                  <View className="text-foreground"><InfoCircleIcon size={16} /></View><Text>Copy setup report</Text>
                </DropdownMenuItem>
                {profile.isDefault !== true ? (
                  <DropdownMenuItem testID={`${id}-set-default`} className="gap-2" onPress={() => setDefault(profile)}>
                    <View className="text-foreground"><FeaturedIcon size={16} /></View><Text>Set Default</Text>
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuSeparator />
                <DropdownMenuItem testID={`${id}-delete`} className="gap-2" onPress={() => setDeleting(profile)}>
                  <View className="text-destructive"><TrashIcon size={16} /></View><Text className="text-destructive">Delete</Text>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>}</View> : null}
          </View>;
      return <Fragment key={profile.id}>
        {flat && index > 0 ? <View testID={`${id}-rule`} aria-hidden className="mx-4 border-t border-border" /> : null}
        <View testID={id} className={`gap-3 px-4 py-3${!flat && index > 0 ? ' border-t border-border' : ''}`}>
          <View className="flex-row items-center gap-3">
            <View testID={`${id}-icon`} className="h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
              {profile.connectionType === 'system' ? <MonitorIcon size={20} /> : <PrinterIcon size={20} />}
            </View>
            <View className="min-w-0 flex-1 gap-0.5">
              <Text numberOfLines={1} className="text-sm font-medium text-foreground">{profile.name}</Text>
              {subtitle ? <Text numberOfLines={1} className="text-xs text-muted-foreground">{subtitle}</Text> : null}
            </View>
            {phone ? badge : actions}
          </View>
          {phone ? actions : null}
        </View>
        {reportStatus[profile.id] ? <Text testID={`${id}-report-status`} accessibilityLiveRegion="polite" className="px-4 pb-4 text-sm text-muted-foreground">
          {reportStatus[profile.id]}
        </Text> : null}
        {status[profile.id] === 'failed' ? <View className="px-4 pb-4">
          <Notice tone="bad" testID={`${id}-print-status`}
            title={failures[profile.id] ?? PRINT_FAILED}
            actions={[{ label: 'Having trouble?', onPress: openPrinterGuide, primary: true, testID: `${id}-print-status-help` }]} />
        </View> : null}
      </Fragment>;
    })}
    {toast.text ? <RefundProcessedToast testID={toast.testID} text={toast.text} /> : null}
    {networkRows.length > 0 ? <Text testID="settings-printers-note" className="px-4 pb-2 text-sm text-muted-foreground">
      Pick the printer for each receipt on the paid screen. A network printer with Auto-open cash drawer on opens the cash drawer.
    </Text> : null}
    {android ? <Text testID="settings-printers-android-note" className="px-4 pb-2 text-sm text-muted-foreground">
      Network printers are not available on Android yet.
    </Text> : null}
    {canAddPrinter && noNetworkPrinters ? <EmptyState testID="settings-printers-empty" icon={PrinterIcon}
      title="No printers configured"
      description="Add a printer to send receipts straight to your hardware. You can always use the print dialog without one.">
      <Button testID="settings-printers-guide" variant="link" size="sm" role="link" className="h-11 px-0" onPress={openPrinterGuide}>
        <Text className="text-xs">Open the printer guide</Text>
        <View className="text-primary"><ExternalLinkIcon size={12} /></View>
      </Button>
    </EmptyState> : null}
    <View className="items-start gap-2 px-4 pt-3 pb-4">
      {canAddPrinter ? <Button variant={noNetworkPrinters ? 'default' : 'outline'} size="sm"
        testID="settings-add-printer" accessibilityLabel="Add printer" onPress={() => openForm()}>
        <View className={noNetworkPrinters ? 'text-primary-foreground' : 'text-foreground'}><PlusIcon size={16} /></View>
        <Text>Add printer</Text>
      </Button> : null}
      <Button testID="printing-having-trouble" variant="link" size="sm" role="link"
        className={`self-start px-0 ${finePointer ? 'h-auto py-0' : 'h-11'}`} onPress={openPrinterGuide}>
        <Text className="text-xs">Having trouble?</Text>
        <View className="text-primary"><ExternalLinkIcon size={12} /></View>
      </Button>
    </View>
    {editing ? <Dialog open onOpenChange={(next) => { if (!next) closeForm(); }}>
      <DialogContent side="right" testID="printer-dialog" className="max-w-[800px] flex-col p-0">
        <View className="py-4 pl-4 pr-12">
          <DialogTitle className="text-lg font-semibold">{editing.printer ? 'Edit printer' : 'Add printer'}</DialogTitle>
          <PanelClose testID="printer-dialog-close" label="Close panel" />
        </View>
        {editing.saved ? <ScrollView contentContainerClassName="grow justify-center px-4 pb-4">
          <View testID="printer-saved" className="items-center gap-4">
            <ToneDisc tone="ok" />
            <Text className="w-full text-center text-2xl font-bold">{editing.saved.name.trim()} is set up</Text>
            {editing.saved.isDefault && <Text className="text-center text-sm text-muted-foreground">It is your default printer.</Text>}
            <Button ref={focusDone} testID="printer-saved-done" onPress={closeForm}><Text>Done</Text></Button>
            <Text className="text-center text-sm text-muted-foreground">Name, address and cash drawer are under the printer’s row in Settings.</Text>
          </View>
        </ScrollView> : <View testID="printer-form-page" className="min-h-0 shrink gap-3 px-4 pb-4">
          {/* As in v2's add-printer.web.tsx, explain browser support before Name. */}
          {web ? <Notice tone="info" testID="printer-form-web-notice"
            title="Web browsers can print directly to Epson and Star Micronics printers over the network." /> : null}
          <I18nProvider locale="en" resources={PRINTER_FORM_RESOURCES}>
            {/* Its fields scroll and its buttons stay, so nothing around it scrolls. */}
            <PrinterForm layout="dialog" printer={editing.printer} connections={['network']} onSave={save} onCancel={closeForm}
              // A browser cannot print to a Generic printer. The first printer added starts as the default, as in v2.
              vendors={web ? ['epson', 'star'] : undefined}
              initialIsDefault={profiles.every((profile) => profile.isBuiltIn)}
              webEndpoint={web ? (draft) => printerWebEndpoint(draft, window.location.protocol === 'https:') : undefined}
              onDiscover={web ? discover : undefined}
              onAutosave={editing.printer && autosaveTo(editing.printer)}
              onTest={formTestPrint} testLoading={formBusy.test} onOpenDrawer={formOpenDrawer} drawerLoading={formBusy.drawer} />
          </I18nProvider>
          {searchReason ? <Notice tone="info" testID="printer-form-discover-notice" title={DISCOVER_NOTICES[searchReason]} /> : null}
          {formTest?.status === 'printing' || formTest?.status === 'sent' ? <Text testID="printer-form-test-status" className="text-sm text-muted-foreground">{formTest.message}</Text>
            : formTest?.status === 'failed' ? <Notice tone="bad" testID="printer-form-test-status" title={formTest.message}
              actions={formTest.tested ? [formHelp, { label: 'Copy setup report', onPress: () => copyFormReport(formTest.tested!, formTest.message), testID: 'printer-form-copy-report' }] : [formHelp]} /> : null}
          {formTest?.copied ? <Text testID="printer-form-report-status" accessibilityLiveRegion="polite" className="text-sm text-muted-foreground">{formTest.copied}</Text> : null}
          {formTest?.page ? <Text testID="printer-form-test-page" className="text-sm text-muted-foreground">{formTest.page}</Text> : null}
        </View>}
      </DialogContent>
    </Dialog> : null}
    {deleting ? <AlertDialog open onOpenChange={(next) => { if (!next) setDeleting(null); }}>
      <AlertDialogContent testID="printer-delete-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle>{`Delete ${deleting.name}?`}</AlertDialogTitle>
          <AlertDialogDescription testID="printer-delete-description">Receipts routed to it print with Auto instead.</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel asChild onPress={() => setDeleting(null)}>
            <Button variant="outline" testID="printer-delete-cancel"><Text>Cancel</Text></Button>
          </AlertDialogCancel>
          <AlertDialogAction asChild onPress={() => remove(deleting)}>
            <Button variant="destructive" testID="printer-delete-confirm"><Text>Delete</Text></Button>
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog> : null}
  </SettingsGroup>;
}
