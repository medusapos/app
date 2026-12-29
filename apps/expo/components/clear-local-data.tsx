import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { Platform, View } from 'react-native';
import type { MangoQuerySelector, RxCollection } from 'rxdb';
import { map, of, startWith, switchMap } from 'rxjs';
import { Button, Dialog, DialogBody, DialogContent, DialogTitle, Input, Label, Text } from '@tallyui/components';
import { discardedRecord } from '@tallyui/pos';
import { APPROVAL_TIMEOUT_MS, ApprovalError, requestDeviceClearApproval } from '../lib/approval';
import {
  CLEAR_APPROVE_CONTEXT, CLEAR_APPROVE_OFFLINE, CLEAR_BODY, CLEAR_CONFIRM_WORD, CLEAR_FLAG_KEY, CLEAR_OFFLINE, CLEAR_UPDATE_NEEDED,
  clearAllLocalData, clearGate, clearWarnings, defaultClearDeps, hasUnsynced, isClearPending, reloadPage, requestClearLocalData,
  type ClearRisk,
} from '../lib/clear-local-data';
import { useOutboxContext } from '../lib/outbox-context';
import { readPluginContractVersion } from '../lib/plugin-contract';
import { useReceiptEmailQueue } from '../lib/receipt-email-queue';
import { useRegister } from '../lib/register-context';
import { defaultStorage } from '../lib/session';
import { useSession } from '../lib/session-context';
import { useNetworkOnline } from '../lib/use-network-online';
import { SettingsFlatContext, SettingsStackedContext } from '../lib/settings-layout';
import { ApprovalDialog } from './register-close';

/** Above SessionProvider: with the clear flag set (web), wipes local data before the app renders, then reloads. */
export function ClearLocalDataGate({ children }: { children: ReactNode }) {
  // Read once: the wipe removes the flag, and nothing below may render before the reload.
  const [pending] = useState(() => Platform.OS === 'web' && isClearPending(defaultStorage()));
  const [failed, setFailed] = useState(false);
  // StrictMode runs the effect twice; one wipe only.
  const started = useRef(false);
  useEffect(() => {
    if (!pending || started.current) return;
    started.current = true;
    clearAllLocalData(defaultClearDeps()).then(() => reloadPage(), (error: unknown) => {
      console.warn('Could not clear local data:', error);
      setFailed(true);
    });
  }, [pending]);
  if (!pending) return <>{children}</>;
  return <View className="flex-1 items-center justify-center gap-4 bg-background px-6">
    {failed ? <>
      <Text testID="clear-local-data-failed" accessibilityRole="header" className="text-lg font-semibold text-foreground">Reset didn't finish</Text>
      <Text className="text-foreground">Close every other tab of this app, then reload and retry.</Text>
      <Text className="text-foreground">Some local data may already be deleted.</Text>
      {/* The flag is still set, so the reload retries the wipe. */}
      <Button testID="clear-local-data-retry" className="min-h-11" onPress={() => reloadPage()}><Text>Reload and retry</Text></Button>
      {/* A wipe that always fails is never a dead end: without the flag the app opens with what is left. */}
      <Button variant="outline" testID="clear-local-data-cancel-reset" className="min-h-11"
        onPress={() => { defaultStorage()?.removeItem(CLEAR_FLAG_KEY); reloadPage(); }}><Text>Cancel reset</Text></Button>
    </> : <Text testID="clear-local-data-progress" className="text-foreground">Clearing local data…</Text>}
  </View>;
}

// v2's General note; the dialog keeps CLEAR_BODY.
const CLEAR_ROW_NOTE = 'Everything stored on this device is deleted and downloaded again from your server.';

/** Settings › General's last row, as v2's (web only: native storage is in memory). */
export function ClearLocalDataRow() {
  const flat = useContext(SettingsFlatContext);
  const stacked = useContext(SettingsStackedContext);
  const horizontal = flat && !stacked;
  const [open, setOpen] = useState(false);
  if (Platform.OS !== 'web') return null;
  return <View testID="settings-clear-local-data" className={flat ? '-mx-4 -mt-3' : 'rounded-lg border border-border bg-card p-4'}>
    {flat ? <View testID="settings-group-divider" aria-hidden className="mx-4 mb-2 h-px bg-border" /> : null}
    <View className={`${horizontal ? 'items-center' : 'items-start'} gap-3${flat ? ' px-4 py-3' : ''}`}
      style={horizontal ? { flexDirection: 'row' } : undefined}>
      <Text testID="settings-clear-local-data-note" className={`text-sm text-muted-foreground${horizontal ? ' min-w-0 flex-1' : ''}`}>{CLEAR_ROW_NOTE}</Text>
      <Button variant="outline" testID="clear-local-data" className="min-h-11 border-destructive" onPress={() => setOpen(true)}>
        <Text>Clear All Local Data</Text>
      </Button>
    </View>
    {open ? <ClearLocalDataDialog onClose={() => setOpen(false)} /> : null}
  </View>;
}

const EVERY = {};
const NOT_APPLIED = { syncStatus: { $ne: 'applied' } };
// The order outbox's own count selectors (TallyUI 3.8.0 order-outbox.ts), read live instead of its initial zero state.
const PENDING = { syncStatus: 'pending' };
const REJECTED = { syncStatus: 'rejected' };

/** Live, read only: null with no collection or before its first result (find().$, as count() needs a full index). */
function useLiveCount(collection: RxCollection | undefined, selector: MangoQuerySelector<any>): number | null {
  const [count, setCount] = useState<{ of: RxCollection; n: number } | null>(null);
  useEffect(() => {
    if (!collection) return;
    const subscription = collection.find({ selector }).$.subscribe((docs) => setCount({ of: collection, n: docs.length }));
    return () => subscription.unsubscribe();
  }, [collection, selector]);
  return collection && count?.of === collection ? count.n : null;
}

const unreadDrafts = { parked: null, unfinished: null };
function useDraftRisk(drafts: RxCollection | undefined, orders: RxCollection | null | undefined) {
  const [result, setResult] = useState<{ drafts: RxCollection; orders: typeof orders; counts: Pick<ClearRisk, 'parked' | 'unfinished'> }>();
  useEffect(() => {
    if (!drafts) return;
    // A discarded sale stays on the device for the register's report; it is no longer a parked one.
    const subscription = drafts.find().$.pipe(map((docs) => docs.filter((doc) => !discardedRecord(doc.data))), switchMap((docs) => {
      const ids = docs.filter((doc) => {
        try { return Object.hasOwn(JSON.parse(doc.data), 'live'); } catch { return false; }
      }).map((doc) => doc.id);
      const parked = docs.length - ids.length;
      if (!ids.length || !orders) return of(ids.length ? unreadDrafts : { parked, unfinished: 0 });
      return orders.find({ selector: { saleId: { $in: ids } } }).$.pipe(
        map((rows) => ({ parked, unfinished: ids.length - new Set(rows.map((row) => row.saleId)).size })), startWith(unreadDrafts));
    })).subscribe((counts) => setResult({ drafts, orders, counts }));
    return () => subscription.unsubscribe();
  }, [drafts, orders]);
  return result && result.drafts === drafts && result.orders === orders ? result.counts : unreadDrafts;
}

function ClearLocalDataDialog({ onClose }: { onClose: () => void }) {
  // Read live: a sale or till entry queued while the dialog is open updates the lines and the gate.
  const { savesInFlight, orders } = useOutboxContext();
  const { register } = useRegister();
  const { session } = useSession();
  const online = useNetworkOnline();
  const [word, setWord] = useState('');
  const [approval, setApproval] = useState<{ approvedByName: string } | null>(null);
  const [approving, setApproving] = useState(false);
  const [routeMissing, setRouteMissing] = useState(false);
  const [pluginContract, setPluginContract] = useState<number | null>(null);
  const status = register.session?.status;
  const registerContract = session?.capabilities?.register ?? 0;
  const collections = orders?.database.collections as Record<string, RxCollection> | undefined;
  // Count parked drafts and autosaved live sales not yet stored as orders.
  const { parked, unfinished } = useDraftRisk(collections?.drafts, orders);
  // Pending and refused: the register outbox (TallyUI 3.8.0) counts only pending.
  const tillEntries = useLiveCount(collections?.register_commands, NOT_APPLIED);
  const closures = useLiveCount(registerContract === 0 ? collections?.closures : undefined, EVERY);
  const pending = useLiveCount(orders ?? undefined, PENDING);
  const rejected = useLiveCount(orders ?? undefined, REJECTED);
  // Waiting and failed for good: Store health lists both, and the wipe deletes both.
  const receiptEmails = useReceiptEmailQueue(defaultStorage(), session?.baseUrl ?? '').length;
  const risk: ClearRisk = {
    unfinished,
    sales: pending === null || rejected === null ? null : pending + rejected + savesInFlight,
    parked, tillEntries, localClosures: registerContract === 0 ? closures : 0,
    tillOpen: status === 'open' || status === 'counting',
    registerContract, receiptEmails,
  };
  const { lines, atRisk } = clearWarnings(risk);
  const gate = clearGate(risk, { online, pluginContract, routeMissing });
  // Whether the plugin has the approval route: read once per open, and only while it matters.
  const contractRead = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const readContract = hasUnsynced(risk) && online && session !== null;
  useEffect(() => {
    if (!readContract || !session || contractRead.current) return;
    contractRead.current = true;
    void readPluginContractVersion(session).then((version) => { if (mounted.current) setPluginContract(version); });
  }, [readContract, session]);
  const matches = word.trim().toUpperCase() === CLEAR_CONFIRM_WORD;
  const locked = atRisk && !matches;
  const canClear = gate === 'confirm' ? !locked : gate === 'approve' && approval !== null && matches;
  const prompt = `Type ${CLEAR_CONFIRM_WORD} to confirm`;
  // Swapped in for the clear dialog, never nested in it; the typed word stays in this component's state.
  if (approving && session) {
    return <ApprovalDialog baseUrl={session.baseUrl} online={online} context={CLEAR_APPROVE_CONTEXT} offlineText={CLEAR_APPROVE_OFFLINE}
      remember={false} request={async (email, password, signal) => {
        try {
          const { approvedBy, approvedByName } = await requestDeviceClearApproval(session.baseUrl, session.token, { email, password },
            { signal, timeoutMs: APPROVAL_TIMEOUT_MS });
          return { approvedBy, approvedByName };
        } catch (error) {
          // A plugin without the route: back to the clear dialog, which then asks for the update.
          if (error instanceof ApprovalError && error.code === 'unsupported') { setRouteMissing(true); setApproving(false); }
          throw error;
        }
      }} onResult={(result) => { setApproving(false); if (result) setApproval({ approvedByName: result.approvedByName }); }} />;
  }
  return <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}><DialogContent testID="clear-local-data-dialog">
    <DialogTitle>Clear all local data?</DialogTitle>
    {/* Only this part scrolls: in a low window the buttons under it stay on screen. */}
    <DialogBody testID="clear-local-data-body" keyboardShouldPersistTaps="handled">
      {lines.map((line, i) => <Text key={i} testID={i === 0 ? 'clear-local-data-warning' : `clear-local-data-warning-${i}`}>{line}</Text>)}
      <Text>{CLEAR_BODY}</Text>
      {gate === 'offline' || gate === 'update' ? <Text testID="clear-local-data-refused" accessibilityRole="alert">
        {gate === 'offline' ? CLEAR_OFFLINE : CLEAR_UPDATE_NEEDED}</Text> : null}
      {gate === 'approve' ? approval
        ? <Text testID="clear-local-data-approved">{`Approved by ${approval.approvedByName}`}</Text>
        : <Button variant="outline" testID="clear-local-data-approve" className="min-h-11" onPress={() => setApproving(true)}>
          <Text>Manager approval</Text>
        </Button> : null}
      {(gate === 'confirm' && atRisk) || gate === 'approve' ? <>
        <Label nativeID="clear-local-data-word-label">{prompt}</Label>
        <Input><Input.Field testID="clear-local-data-word" value={word} onChangeText={setWord} autoCapitalize="characters" autoComplete="off"
          accessibilityLabel={prompt} accessibilityLabelledBy="clear-local-data-word-label" /></Input>
      </> : null}
    </DialogBody>
    <Button variant="destructive" testID="clear-local-data-confirm" className="min-h-11" disabled={!canClear}
      onPress={() => { if (canClear) requestClearLocalData(localStorage); }}>
      <Text>Clear all local data</Text>
    </Button>
    <Button variant="outline" testID="clear-local-data-cancel" className="min-h-11" onPress={onClose}>
      <Text>Cancel</Text>
    </Button>
  </DialogContent></Dialog>;
}
