import { useEffect, useMemo, useRef, useState } from 'react';
import { View } from 'react-native';
import { Badge, Button, Notice, Toast, ToastTitle } from '@tallyui/components';
import { AppText } from './app-text';
import { useCatalogueSnapshot } from '../lib/catalogue-snapshot';
import { useOutboxContext } from '../lib/outbox-context';
import { authHeaders, createPosConnector } from '../lib/pos-connector';
import { removeQueuedReceiptEmail, retryQueuedReceiptEmail, useReceiptEmailQueue, useReceiptEmailQueueDrain,
  type QueuedReceiptEmail } from '../lib/receipt-email-queue';
import { defaultStorage, type Session } from '../lib/session';
import { useNetworkOnline } from '../lib/use-network-online';

function ago(now: number, queuedAt: number) {
  const seconds = Math.max(0, now - queuedAt) / 1000;
  if (seconds < 60) return Math.round(seconds) < 5 ? 'just now' : `${Math.round(seconds)} seconds`;
  return seconds < 3600 ? `${Math.round(seconds / 60)} min` : `${Math.round(seconds / 3600)} h`;
}

function useQueueToast() {
  const [message, setMessage] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clear = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    setMessage(null);
  };
  const show = (next: string) => {
    if (timer.current !== null) clearTimeout(timer.current);
    setMessage(next);
    timer.current = setTimeout(clear, 3000);
  };
  useEffect(() => () => { if (timer.current !== null) clearTimeout(timer.current); }, []);
  return { message, show, clear };
}

export function QueuedEmailsPanel({ session, onUnauthorized }: { session: Session; onUnauthorized?: () => void }) {
  const storage = defaultStorage();
  const rows = useReceiptEmailQueue(storage, session.baseUrl);
  const outbox = useOutboxContext();
  const recent = outbox.recent ?? [], localOrders = outbox.orders ?? null;
  const snapshot = useCatalogueSnapshot();
  const storeOffline = snapshot?.pullState === 'offline' && snapshot.baseUrl === session.baseUrl;
  const storeOnline = useNetworkOnline() && !storeOffline;
  const connector = useMemo(() => createPosConnector(), []);
  const context = useMemo(() => ({ connectorId: connector.id, baseUrl: session.baseUrl, headers: authHeaders(session.token) }),
    [connector.id, session.baseUrl, session.token]);
  const send = (orderId: string, email: string, clientEmailId?: string) => connector.emailReceipt!(context, orderId, email, { clientEmailId });
  const drain = useReceiptEmailQueueDrain(storeOnline && !!connector.emailReceipt, recent.filter(order => order.serverRefs?.orderId).length,
    rows.some(row => row.status === 'pending'), { storage, baseUrl: session.baseUrl, now: Date.now, onUnauthorized, send,
      resolveOrderId: async id => (await localOrders?.findOne(id).exec())?.serverRefs?.orderId });
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  const [busy, setBusy] = useState<QueuedReceiptEmail | null>(null);
  const toast = useQueueToast();
  const press = (row: QueuedReceiptEmail, action: 'retry' | 'remove') => {
    setBusy(row);
    try {
      if (action === 'retry') {
        if (retryQueuedReceiptEmail(storage, session.baseUrl, row)) drain();
        else toast.show('Couldn’t send that email.');
      } else {
        const result = removeQueuedReceiptEmail(storage, session.baseUrl, row);
        toast.show(result === 'removed' ? 'Removed from the queue.' : result === 'in-flight'
          ? 'Delivery has already started and can’t be cancelled. The customer may still receive this email.' : 'Couldn’t remove that email.');
      }
    } catch { toast.show(action === 'retry' ? 'Couldn’t send that email.' : 'Couldn’t remove that email.'); }
    finally { setBusy(null); }
  };
  const failed = rows.filter(row => row.status === 'failed').length;
  return <>
    {rows.length > 0 && <View testID="db-queued-emails" className="gap-2">
      <Notice testID="db-queued-emails-callout" tone={failed ? 'bad' : 'warning'}
        title={`${rows.length} receipt email${rows.length === 1 ? '' : 's'} waiting to go out`}>
        <AppText className="text-sm text-foreground">{failed === 0
          ? 'These are waiting for another send attempt. They may be retried automatically while this device can reach your store, but delivery is not guaranteed.'
          : failed === 1 ? '1 of these could not be sent and has stopped trying. Review the reason below, then remove it or send it again.'
          : `${failed} of these could not be sent and have stopped trying. Review the reasons below, then remove them or send them again.`}</AppText>
      </Notice>
      {[...rows].sort((first, second) => first.queuedAt - second.queuedAt).map(row => {
        const key = `${row.saleId}-${row.queuedAt}`;
        const displayId = recent.find(order => order.id === row.saleId)?.serverRefs?.displayId;
        const isFailed = row.status === 'failed';
        return <View key={`${key}-${row.email}`} testID={`db-queued-email-row-${key}`} className="gap-1 border-b border-border py-3">
          <AppText className="text-foreground">{`${row.email} · ${typeof displayId === 'string' && displayId ? `#${displayId}` : `order ${row.saleId.slice(-8)}`}`}</AppText>
          <Badge className="self-start" testID={`db-queued-email-${row.status}-${key}`} variant={isFailed ? 'destructive' : 'warning'} label={isFailed ? 'failed' : 'waiting'} />
          <AppText className="text-sm text-muted-foreground">{`queued ${ago(now, row.queuedAt)}${row.attempts ? ` · ${row.attempts} ${row.attempts === 1 ? 'try' : 'tries'}` : ''}`}</AppText>
          {row.lastError ? <AppText className="text-xs text-muted-foreground">{row.lastError}</AppText> : null}
          <View className="flex-row flex-wrap gap-2">
            {isFailed && <Button variant="outline" size="sm" className="min-h-11" disabled={busy === row}
              testID={`db-queued-email-retry-${key}`} onPress={() => press(row, 'retry')}><AppText className="text-sm text-foreground">Send again</AppText></Button>}
            <Button variant="destructive" size="sm" className="min-h-11" disabled={busy === row}
              testID={`db-queued-email-remove-${key}`} onPress={() => press(row, 'remove')}><AppText className="text-sm text-destructive-foreground">Remove</AppText></Button>
          </View>
        </View>;
      })}
    </View>}
    {toast.message && <Toast testID="db-queued-emails-toast" accessibilityLiveRegion="polite"><ToastTitle>{toast.message}</ToastTitle></Toast>}
  </>;
}
