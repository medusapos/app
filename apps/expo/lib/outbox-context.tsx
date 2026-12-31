import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { RxCollection } from 'rxdb';
import {
  createHttpCommandTransport, getDeviceId, PosOrderOpenClosedError, useOrderOutbox, type PosOrder, type UseOrderOutboxResult,
} from '@tallyui/pos';
import { markBusy, reportStorageStartFailure, storageStartFailureOf } from './live-tab';
import { openOrderStore } from './order-store';
import { OutstandingSalesProvider } from './outstanding-sales';
import { authHeaders, createPosConnector } from './pos-connector';
import { refusedForPosAccess } from './pos-access';
import { RegisterProvider } from './register-context';
import { useRequestMetricsPersistence } from './request-metrics';
import { defaultStorage, REGISTER_ID_KEY, type Session } from './session';
import { useSession } from './session-context';
import { clearOrderStoreOpenFailure, reportOrderStoreOpenFailure } from './storage-health';
import { useNetworkOnline } from './use-network-online';

/** TallyUI's outbox, wired to this app: one order store per backend, the HTTP transport with the session's current token. */
export function useSessionOutbox(session: Session | null, registerId: string): UseOrderOutboxResult {
  const tokenRef = useRef(session?.token);
  tokenRef.current = session?.token;
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const outbox = useOrderOutbox({
    storeKey: session?.baseUrl ?? null,
    open: openOrderStore,
    // Headers are read per request, so a token refresh keeps the open store and its outbox.
    transport: (baseUrl) => createHttpCommandTransport({ baseUrl, getHeaders: () => authHeaders(tokenRef.current ?? '') }),
    deviceId: registerId,
    getMaxOrderCreateVersion: () => sessionRef.current?.capabilities?.orderCreate,
    // How undecided card payments ended. `undefined`: this store doesn't offer it, so TallyUI never asks.
    paymentOutcomes: (storeKey) => {
      const current = sessionRef.current;
      if (!current?.capabilities?.paymentOutcomes || current.baseUrl !== storeKey) return undefined;
      const { id: connectorId, paymentOutcomes } = createPosConnector();
      return paymentOutcomes && ((payments) =>
        paymentOutcomes({ connectorId, baseUrl: storeKey, headers: authHeaders(tokenRef.current ?? '') }, payments));
    },
    onBusy: (busy) => markBusy('outbox', busy),
    onOpenError: (error) => {
      const failure = storageStartFailureOf(error);
      if (failure) reportStorageStartFailure(failure);
      // Defensive: a close during the open, or (TallyUI #155) a close that gives up waiting on a stuck
      // migration. Either way no order is lost; the outbox has no store until the store key changes or the
      // app reloads, and that open retries. This app doesn't do that today:
      // openOrderStore hands out close() only once the open resolves, and closeOrderStores waits on the open.
      else if (error instanceof PosOrderOpenClosedError) return;
      else reportOrderStoreOpenFailure(error);
    },
  });
  useEffect(() => { if (outbox.orders) clearOrderStoreOpenFailure(); }, [outbox.orders]);
  return outbox;
}

const OutboxContext = createContext<UseOrderOutboxResult | null>(null);

export function OutboxProvider({ children }: { children: ReactNode }) {
  const { session, setSavesHold, reportNoPosAccess } = useSession();
  const [registerId] = useState(() => getDeviceId(defaultStorage(), REGISTER_ID_KEY));
  const outbox = useSessionOutbox(session, registerId);
  useRequestMetricsPersistence(session?.baseUrl, outbox.orders);
  // Back online, ask at once about undecided card payments. The refs keep a new outbox object from asking again.
  const online = useNetworkOnline();
  const wasOnline = useRef(online);
  const askRef = useRef(outbox.askPaymentOutcomes);
  askRef.current = outbox.askPaymentOutcomes;
  useEffect(() => {
    // A failed ask is not lost. TallyUI asks again every 15 minutes while a sale under 7 days old is undecided, and
    // about an older sale at the next start, sign-in or reconnect.
    if (online && !wasOnline.current) askRef.current().catch(() => {});
    wasOnline.current = online;
  }, [online]);
  // The session's saves hold (ADR 0015): a save abandoned by Continue can still hang in its insert, and RxDB's close
  // waits on that write, so every sign-out waits while TallyUI counts a save in flight (#163). Held at the outbox, so a
  // settings screen that unmounts the sale can't release it (#85 re-review). The unmount (a park, the #80 prompt)
  // releases without signing out: that would tear down under LiveTabGate's close.
  const saving = outbox.savesInFlight > 0;
  useEffect(() => setSavesHold(saving), [saving, setSavesHold]);
  useEffect(() => () => setSavesHold(false, false), [setSavesHold]);
  const noPosAccess = refusedForPosAccess(outbox.state);
  useEffect(() => { if (noPosAccess) reportNoPosAccess(); }, [noPosAccess, reportNoPosAccess]);
  // The register (ADR 0017) lives in this outbox's order store, so its one useRegisterSession sits here too.
  return <OutboxContext.Provider value={outbox}>
    <OutstandingSalesProvider orders={outbox.orders}>
      <RegisterProvider orders={outbox.orders} deviceId={registerId}>{children}</RegisterProvider>
    </OutstandingSalesProvider>
  </OutboxContext.Provider>;
}

export function useOutboxContext() {
  const outbox = useContext(OutboxContext);
  if (!outbox) throw new Error('useOutboxContext must be used inside OutboxProvider');
  return outbox;
}

/** Never throws: a settings test mounts without an OutboxProvider. */
export function useOutboxState(): UseOrderOutboxResult['state'] | null {
  return useContext(OutboxContext)?.state ?? null;
}

/** The outbox's order collection, or null outside an OutboxProvider (a settings test mounts none); never throws.
 * What a dialog or sheet draws sits at the root PortalHost, outside the provider, and gets null: its owner reads this
 * outside the dialog and hands it down. */
export function useOutboxOrders(): RxCollection<PosOrder> | null {
  return useContext(OutboxContext)?.orders ?? null;
}
